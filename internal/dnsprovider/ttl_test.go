package dnsprovider

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strconv"
	"testing"
)

func TestDiffRecordsTTLReachesProviderUpdate(t *testing.T) {
	for _, tc := range []struct {
		provider string
		priority int
		path     string
		body     string
	}{
		{"cloudflare", 10, "/zones/example.test/dns_records/mx1", `{"type":"MX","name":"@","content":"mx.example.test","ttl":600,"priority":10}`},
		{"spaceship", 10, "/v1/dns/records/example.test", `{"force":false,"items":[{"type":"MX","name":"@","exchange":"mx.example.test","ttl":600,"preference":10}]}`},
		{"cloudflare", 0, "/zones/example.test/dns_records/mx1", `{"type":"MX","name":"@","content":"mx.example.test","ttl":600,"priority":0}`},
		{"spaceship", 0, "/v1/dns/records/example.test", `{"force":false,"items":[{"type":"MX","name":"@","exchange":"mx.example.test","ttl":600,"preference":0}]}`},
	} {
		t.Run(tc.provider+"/priority="+strconv.Itoa(tc.priority), func(t *testing.T) {
			before := Record{ID: "mx1", Type: "MX", Name: "@", Content: "mx.example.test", TTL: 300, Priority: tc.priority}
			after := before
			after.ID, after.TTL = "", 600
			changes := DiffRecords([]Record{before}, []Record{after}, "example.test")
			if len(changes) != 1 || changes[0].Operation != "update" {
				t.Fatalf("expected one TTL update, got %+v", changes)
			}
			var want map[string]any
			if err := json.Unmarshal([]byte(tc.body), &want); err != nil {
				t.Fatal(err)
			}
			var requests int
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requests++
				if r.Method != http.MethodPut || r.URL.Path != tc.path {
					t.Errorf("unexpected update %s %s", r.Method, r.URL.Path)
				}
				var got map[string]any
				if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
					t.Error(err)
				} else if !reflect.DeepEqual(got, want) {
					t.Errorf("update body = %v, want %s", got, tc.body)
				}
				_, _ = w.Write([]byte(`{"success":true}`))
			}))
			var client Adapter = &CloudflareClient{BaseURL: srv.URL, HTTPClient: srv.Client(), Token: t.Name()}
			if tc.provider == "spaceship" {
				client = &SpaceshipClient{BaseURL: srv.URL, HTTPClient: srv.Client()}
			}
			err := client.ApplyChanges(context.Background(), "example.test", changes)
			srv.Close()
			if err != nil {
				t.Fatal(err)
			}
			if requests != 1 {
				t.Fatalf("sent %d requests, want one PUT", requests)
			}
		})
	}
}

func TestNewMXPayloadDefaults(t *testing.T) {
	r := Record{Type: "MX", Name: "@", Content: "mail.example.test"}
	if cf := cloudflarePayload(r, nil); cf["ttl"] != 300 || cf["priority"] != 10 {
		t.Fatalf("unexpected Cloudflare defaults: %v", cf)
	}
	if ss := spaceshipPayload("example.test", r, nil); ss["ttl"] != 300 || ss["preference"] != 10 {
		t.Fatalf("unexpected Spaceship defaults: %v", ss)
	}
}

func TestDiffRecordsExplicitTTL(t *testing.T) {
	current := Record{ID: "mx", Type: "MX", Name: "@", Content: "mail.example.test", Priority: 10, TTL: 300}
	for _, tc := range []struct {
		name          string
		ttl, priority int
		wantTTL       int
	}{
		{"unchanged", 300, 10, 0},
		{"omitted", 0, 10, 0},
		{"ttl only", 600, 10, 600},
		{"automatic", 1, 10, 1},
		{"priority only", 300, 20, 300},
		{"priority with omitted ttl", 0, 20, 300},
		{"priority and ttl", 600, 20, 600},
	} {
		t.Run(tc.name, func(t *testing.T) {
			desired := Record{Type: "MX", Name: "example.test", Content: current.Content, Priority: tc.priority, TTL: tc.ttl}
			changes := DiffRecords([]Record{current}, []Record{desired}, "example.test")
			if tc.wantTTL == 0 {
				if len(changes) != 0 {
					t.Fatalf("unexpected changes: %+v", changes)
				}
				return
			}
			if len(changes) != 1 || changes[0].Operation != "update" || changes[0].Before == nil || changes[0].After == nil {
				t.Fatalf("want one update, got %+v", changes)
			}
			before, after := *changes[0].Before, *changes[0].After
			if before != current || after.ID != current.ID || after.TTL != tc.wantTTL || after.Priority != tc.priority {
				t.Fatalf("before=%+v after=%+v", before, after)
			}
			if len(DiffRecords([]Record{after}, []Record{desired}, "example.test")) != 0 {
				t.Fatal("applying the TTL should make the next preview empty")
			}
		})
	}
}

func TestDiffRecordsTTLMatchesRightMXBeforePairingLeftovers(t *testing.T) {
	current := []Record{
		{ID: "other", Type: "MX", Name: "@", Content: "a.example.test", Priority: 10, TTL: 300},
		{ID: "target", Type: "MX", Name: "@", Content: "z.example.test", Priority: 10, TTL: 300},
		{ID: "txt", Type: "TXT", Name: "@", Content: "untouched", TTL: 300},
	}
	desired := []Record{{Type: "MX", Name: "@", Content: "Z.example.test.", TTL: 600}}
	for _, allowDeletes := range []bool{false, true} {
		changes := DiffRecordsWithOptions(current, desired, "example.test", DiffOptions{AllowDeletes: allowDeletes, RestrictCurrentTypes: []string{"MX"}})
		if len(changes) == 0 || changes[0].Operation != "update" || changes[0].Before.ID != "target" || changes[0].After.ID != "target" || changes[0].After.TTL != 600 {
			t.Fatalf("TTL update must match the same MX, got %+v", changes)
		}
		if !allowDeletes && len(changes) != 1 {
			t.Fatalf("unexpected delete: %+v", changes)
		}
		if allowDeletes && (len(changes) != 2 || changes[1].Operation != "delete" || changes[1].Before.ID != "other") {
			t.Fatalf("only the unmatched MX can be deleted: %+v", changes)
		}
	}
}
