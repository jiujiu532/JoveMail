package httpapi

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"

	"jovemail/internal/dnsprovider"
	"jovemail/internal/models"
)

func TestDNSChangeSetTTL(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	var admin models.User
	if err := db.First(&admin).Error; err != nil {
		t.Fatal(err)
	}
	cf := models.DNSProviderAccount{OwnerID: &admin.ID, Provider: "cloudflare", Enabled: true, SecretCipher: "enc:" + dnsprovider.EncodeCloudflareToken(t.Name())}
	ss := models.DNSProviderAccount{OwnerID: &admin.ID, Provider: "spaceship", Enabled: true, SecretCipher: "enc:" + dnsprovider.EncodeSpaceship(t.Name(), t.Name())}
	for _, account := range []*models.DNSProviderAccount{&cf, &ss} {
		if err := db.Create(account).Error; err != nil {
			t.Fatal(err)
		}
	}
	zoneID := strings.Repeat("a", 32)
	path := "/client/v4/zones/" + zoneID + "/dns_records"
	const records = `{"success":true,"result":[
		{"id":"mx1","type":"MX","name":"example.test","content":"mail.example.test","ttl":900,"priority":10},
		{"id":"a1","type":"A","name":"example.test","content":"192.0.2.1","proxied":true,"ttl":1}
	]}`
	mx := func(ttl int) []dnsDesiredRecord {
		return []dnsDesiredRecord{{Type: "MX", Name: "@", Content: "mail.example.test", Priority: 10, TTL: ttl}}
	}
	for _, tc := range []struct {
		name       string
		providerID uint
		desired    []dnsDesiredRecord
		wantLists  int
		wantTTL    int
		wantError  string
	}{
		{"explicit", cf.ID, mx(600), 1, 600, ""},
		{"automatic", cf.ID, mx(1), 1, 1, ""},
		{"default preset keeps existing TTL", cf.ID, nil, 1, 0, ""},
		{"negative", cf.ID, mx(-1), 0, 0, "TTL cannot be negative"},
		{"unsupported automatic", ss.ID, mx(1), 0, 0, "automatic TTL is only supported by Cloudflare"},
		{"proxied", cf.ID, []dnsDesiredRecord{{Type: "A", Name: "@", Content: "192.0.2.1", TTL: 600}}, 1, 0, "proxied Cloudflare records require automatic TTL"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// 每个用例独立计入路由限流，重复应用仅测试同一变更集的幂等性。
			router := testRouter(t, db)
			headers := adminLoginHeaders(t, router)
			// 适配器使用默认传输层。这里串行拦截全部出站请求，不做真实解析或网络访问。
			original := http.DefaultTransport
			t.Cleanup(func() { http.DefaultTransport = original })
			lists, writes := 0, 0
			http.DefaultTransport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.Body != nil {
					defer r.Body.Close()
				}
				body := `{"success":true}`
				switch r.Method + " " + r.URL.Host + r.URL.Path {
				case "GET api.cloudflare.com" + path:
					lists++
					body = records
				case "PUT api.cloudflare.com" + path + "/mx1":
					writes++
					var record dnsprovider.Record
					if err := json.NewDecoder(r.Body).Decode(&record); err != nil {
						return nil, err
					}
					if record.TTL != tc.wantTTL || record.Content != "mail.example.test" || record.Priority != 10 {
						t.Errorf("applied MX = %+v, want TTL %d and unchanged target and priority", record, tc.wantTTL)
					}
				default:
					err := fmt.Errorf("unexpected DNS request %s %s%s", r.Method, r.URL.Host, r.URL.Path)
					t.Error(err)
					return nil, err
				}
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body))}, nil
			})

			request := dnsChangeSetRequest{ZoneName: "example.test", ZoneID: zoneID, Desired: tc.desired}
			preview := perform(router, http.MethodPost, "/api/dns-providers/"+uintPath(tc.providerID)+"/change-sets", request, headers)
			if lists != tc.wantLists || writes != 0 {
				t.Fatalf("preview lists=%d writes=%d, want %d lists and no writes", lists, writes, tc.wantLists)
			}
			if tc.wantError != "" {
				if preview.Code != http.StatusBadRequest || !strings.Contains(preview.Body.String(), tc.wantError) {
					t.Fatalf("preview = %d %s, want 400 %q", preview.Code, preview.Body.String(), tc.wantError)
				}
				return
			}
			var response struct {
				Data struct {
					ChangeSet    models.DNSChangeSet  `json:"change_set"`
					Changes      []dnsprovider.Change `json:"changes"`
					ConfirmToken string               `json:"confirm_token"`
				} `json:"data"`
			}
			if preview.Code != http.StatusCreated || json.Unmarshal(preview.Body.Bytes(), &response) != nil || response.Data.ChangeSet.ID == 0 || response.Data.ConfirmToken == "" {
				t.Fatalf("preview = %d %s", preview.Code, preview.Body.String())
			}
			changes := response.Data.Changes
			wantWrites := 0
			if tc.wantTTL != 0 {
				wantWrites = 1
				if len(changes) != 1 || changes[0].Operation != "update" || changes[0].Before == nil || changes[0].Before.TTL != 900 || changes[0].After == nil || changes[0].After.TTL != tc.wantTTL {
					t.Fatalf("expected one MX TTL update, got %s", preview.Body.String())
				}
			} else if len(changes) != 0 {
				t.Fatalf("unexpected preset changes: %s", preview.Body.String())
			}
			applyPath := "/api/dns-change-sets/" + uintPath(response.Data.ChangeSet.ID) + "/apply"
			applyBody := map[string]any{
				"confirm_token":       response.Data.ConfirmToken,
				"provider_account_id": tc.providerID,
				"zone_id":             zoneID,
				"zone_name":           "example.test",
			}
			applied := perform(router, http.MethodPost, applyPath, applyBody, headers)
			if applied.Code != http.StatusOK || writes != wantWrites {
				t.Fatalf("apply = %d %s, writes=%d, want %d", applied.Code, applied.Body.String(), writes, wantWrites)
			}
			// 已应用的历史记录禁止重复应用或静默返回 200，必须返回 409 且不产生额外上游写。
			replayed := perform(router, http.MethodPost, applyPath, applyBody, headers)
			if replayed.Code != http.StatusConflict || writes != wantWrites {
				t.Fatalf("replay apply = %d %s, writes=%d, want 409 and %d writes", replayed.Code, replayed.Body.String(), writes, wantWrites)
			}
		})
	}
}
