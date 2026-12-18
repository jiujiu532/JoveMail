package httpapi

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
)

func scopeRequest(t *testing.T, router http.Handler, method, path string, payload any, headers map[string]string, want int) []byte {
	t.Helper()
	res := perform(router, method, path, payload, headers)
	if res.Code != want {
		var result struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(res.Body.Bytes(), &result)
		t.Fatalf("%s %s = %d, want %d (%s)", method, path, res.Code, want, result.Error)
	}
	return res.Body.Bytes()
}

func createScopedTestKey(t *testing.T, router http.Handler, session map[string]string, scope models.APIKeyScope) (uint, map[string]string) {
	t.Helper()
	body := scopeRequest(t, router, "POST", "/api/api-keys", map[string]any{"name": "automated-reader", "scope": scope}, session, 201)
	var result struct {
		Data struct {
			Key   models.APIKey `json:"api_key"`
			Plain string        `json:"plain_key"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &result); err != nil || result.Data.Key.ID == 0 || result.Data.Plain == "" {
		t.Fatal("missing key creation receipt")
	}
	return result.Data.Key.ID, map[string]string{"X-API-Key": result.Data.Plain}
}

func TestPersonalKeyScopeAtReservation(t *testing.T) {
	for _, revoke := range []bool{true, false} {
		name := "narrow"
		if revoke {
			name = "revoke"
		}
		t.Run(name, func(t *testing.T) {
			db := httpTestDB(t)
			user := createShareTestUser(t, db, "owner@example.test")
			d := createShareTestDomain(t, db, "shared.test", models.DomainModePublic, nil)
			first := createShareTestMailbox(t, db, user, d, "first@shared.test")
			second := createShareTestMailbox(t, db, user, d, "second@shared.test")
			h := Handler{DB: db, APIKeys: auth.APIKeyService{DB: db}}
			key, plain, err := h.APIKeys.CreateScoped(user.ID, "reader", 0, 0, nil, models.APIKeyScope{Operations: []string{"listMailboxes"}, AllResources: true})
			if err != nil {
				t.Fatal(err)
			}
			r := gin.New()
			r.GET("/api/mailboxes", func(c *gin.Context) {
				if !h.authenticateAPIKeyRequest(c, c.GetHeader("X-API-Key")) {
					t.Fatal("initial authorization failed")
				}
				// 模拟本人在认证完成后、业务取得账号锁之前提交的新授权。
				key.Scope = models.APIKeyScope{Operations: []string{"listMailboxes"}, MailboxIDs: []uint{second.ID}}
				if revoke {
					key.Scope.Operations = []string{"getEmail"}
				}
				if err := db.Model(key).Select("scope").Updates(key).Error; err != nil {
					t.Fatal(err)
				}
				h.meteredRequest(c)
			}, h.listMailboxes)
			res := perform(r, http.MethodGet, "/api/mailboxes", nil, map[string]string{"X-API-Key": plain})
			var charged int64
			if revoke {
				if res.Code != http.StatusForbidden {
					t.Fatalf("revoked operation returned %d", res.Code)
				}
			} else {
				charged = 1
				if res.Code != http.StatusOK || strings.Contains(res.Body.String(), first.Email) || !strings.Contains(res.Body.String(), second.Email) {
					t.Fatalf("updated scope not applied, status=%d", res.Code)
				}
			}
			var active int64
			if err := db.Model(&models.APICallHold{}).Where("api_key_id = ?", key.ID).Count(&active).Error; err != nil || active != 0 {
				t.Fatalf("pending calls=%d err=%v", active, err)
			}
			var updated models.APIKey
			if err := db.First(&updated, key.ID).Error; err != nil || updated.TotalUsed != charged {
				t.Fatalf("charged=%d, want %d, err=%v", updated.TotalUsed, charged, err)
			}
		})
	}
}

func TestPersonalKeyScopeAndSingleConnectionClear(t *testing.T) {
	db := httpTestDB(t)
	user := createShareTestUser(t, db, "user@example.test")
	other := createShareTestUser(t, db, "other@example.test")
	d := createShareTestDomain(t, db, "shared.test", models.DomainModePublic, nil)
	a := createShareTestMailbox(t, db, user, d, "a@shared.test")
	b := createShareTestMailbox(t, db, user, d, "b@shared.test")
	c := createShareTestMailbox(t, db, other, d, "c@shared.test")
	for _, box := range []models.Mailbox{a, b, c} {
		createShareTestMessage(t, db, "message-"+box.LocalPart, box.Email, d, false)
	}
	router := testRouter(t, db)
	session := cookieHeaders(loginShareTestUser(t, router, user.Email).Result().Cookies())
	otherSession := cookieHeaders(loginShareTestUser(t, router, other.Email).Result().Cookies())
	const resources = "/api/api-keys/resources?kind=mailbox&q="
	body := scopeRequest(t, router, "GET", resources+"SHARED", nil, session, 200)
	if !strings.Contains(string(body), a.Email) || !strings.Contains(string(body), b.Email) || strings.Contains(string(body), c.Email) {
		t.Fatal("resource picker did not select owned mailboxes")
	}
	if body := scopeRequest(t, router, "GET", resources+"%25", nil, session, 200); strings.Contains(string(body), a.Email) {
		t.Fatal("literal search treated percent as a wildcard")
	}
	scope := models.APIKeyScope{Operations: []string{"listMailboxes", "listEmails", "getEmail", "clearEmails"}, MailboxIDs: []uint{a.ID}}
	id, key := createScopedTestKey(t, router, session, scope)
	path := "/api/api-keys/" + uintPath(id)
	otherSession["X-API-Key"] = key["X-API-Key"]
	body = scopeRequest(t, router, "GET", "/api/mailboxes?page=1&per_page=1", nil, otherSession, 200)
	page := decodeShareEnvelope[paginatedResponse[mailboxWithCount]](t, body).Data
	if page.Total != 1 || len(page.Items) != 1 || page.Items[0].ID != a.ID || page.Items[0].MessageCount != 1 {
		t.Fatalf("wrong scoped mailbox page: %+v", page)
	}
	scopeRequest(t, router, "GET", "/api/email/message-a", nil, key, 200)
	scopeRequest(t, router, "GET", "/api/email/message-b", nil, key, 403)
	scopeRequest(t, router, "GET", "/api/emails?email="+c.Email, nil, otherSession, 403)
	scopeRequest(t, router, "GET", "/api/emails/next?email="+a.Email, nil, key, 403)
	scopeRequest(t, router, "GET", "/api/mailboxes/stats", nil, key, 403)
	scopeRequest(t, router, "GET", resources, nil, key, 401)
	scopeRequest(t, router, "DELETE", "/api/emails/clear?email="+b.Email, nil, key, 403)
	scopeRequest(t, router, "DELETE", "/api/emails/clear?email="+a.Email, nil, key, 200)
	var remaining []string
	if err := db.Unscoped().Model(&models.Message{}).Order("id").Pluck("id", &remaining).Error; err != nil || strings.Join(remaining, ",") != "message-b,message-c" {
		t.Fatalf("remaining messages = %v: %v", remaining, err)
	}
	scope.Operations = []string{"listEmails"}
	scope.MailboxIDs = []uint{b.ID}
	scopeRequest(t, router, "PATCH", path, map[string]any{"scope": scope}, session, 200)
	scopeRequest(t, router, "GET", "/api/emails?email="+a.Email, nil, key, 403)
	scopeRequest(t, router, "GET", "/api/email/message-b", nil, key, 403)
	scopeRequest(t, router, "GET", "/api/emails?email="+b.Email, nil, key, 200)
	var stored models.APIKey
	if err := db.First(&stored, id).Error; err != nil || stored.TotalUsed != 4 || stored.Scope.Allows("clearEmails") || !stored.Scope.AllowsMailbox(&b.ID, d.ID) {
		t.Fatalf("unexpected key persistence or charge: total=%d scope=%v err=%v", stored.TotalUsed, stored.Scope, err)
	}
	var pending int64
	if err := db.Model(&models.APICallHold{}).Where("api_key_id = ?", id).Count(&pending).Error; err != nil || pending != 0 {
		t.Fatalf("pending calls = %d, %v", pending, err)
	}
}

func TestPersonalKeyValidateScopeAndSeparateSharing(t *testing.T) {
	db := httpTestDB(t)
	user := createShareTestUser(t, db, "owner@example.test")
	other := createShareTestUser(t, db, "another@example.test")
	d := createShareTestDomain(t, db, "owner.test", models.DomainModePrivate, &user.ID)
	foreign := createShareTestDomain(t, db, "another.test", models.DomainModePrivate, &other.ID)
	box := createShareTestMailbox(t, db, other, foreign, "hidden@another.test")
	router := testRouter(t, db)
	session := cookieHeaders(loginShareTestUser(t, router, user.Email).Result().Cookies())
	id, key := createScopedTestKey(t, router, session, models.APIKeyScope{Operations: []string{"generateEmail"}, DomainIDs: []uint{d.ID}})
	for _, invalid := range []models.APIKeyScope{
		{Operations: []string{"newOperation"}, AllResources: true},
		{Operations: []string{"listEmails"}, DomainIDs: []uint{foreign.ID}},
		{Operations: []string{"listEmails"}, MailboxIDs: []uint{box.ID}},
		{Operations: []string{"generateShare"}, DomainIDs: []uint{d.ID}},
		{Operations: []string{"stats"}, DomainIDs: []uint{d.ID}},
	} {
		scopeRequest(t, testRouter(t, db), "PATCH", "/api/api-keys/"+uintPath(id), map[string]any{"scope": invalid}, session, 400)
	}
	scopeRequest(t, router, "POST", "/api/generate-email", map[string]any{"domain": d.Domain, "share": true}, key, 403)
	var stored models.APIKey
	if err := db.First(&stored, id).Error; err != nil || stored.TotalUsed != 0 || !stored.Scope.Allows("generateEmail") || stored.Scope.AllResources {
		t.Fatalf("refusal changed key usage or scope: %d, %v", stored.TotalUsed, err)
	}
}

func TestPersonalKeyBindsOnlyOneLease(t *testing.T) {
	db := httpTestDB(t)
	user := createShareTestUser(t, db, "tenant@example.test")
	inventory := createShareTestUser(t, db, "inventory@example.test")
	conn, lease := seedAssignedPoolConnection(t, &Handler{DB: db}, &inventory, &user, models.RemoteConnection{ProviderKind: "microsoft_graph", Address: "rental@example.test", Status: "healthy"}, 1)
	self := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "microsoft_graph", Address: "self@example.test", Status: "healthy", AccessMode: models.RemoteAccessModeSelfBound}
	if err := db.Create(&self).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	session := cookieHeaders(loginShareTestUser(t, router, user.Email).Result().Cookies())
	items := scopeRequest(t, router, "GET", "/api/api-keys/resources?kind=assignment", nil, session, 200)
	if !strings.Contains(string(items), conn.Address) || strings.Contains(string(items), self.Address) {
		t.Fatal("unexpected lease options")
	}
	id, key := createScopedTestKey(t, router, session, models.APIKeyScope{Operations: []string{"listRemoteMailAccounts", "listRemoteMail"}, AssignmentIDs: []uint{lease.ID}})
	const path = "/api/remote-mail/accounts"
	accounts := scopeRequest(t, router, "GET", path, nil, key, 200)
	if !strings.Contains(string(accounts), conn.Address) || strings.Contains(string(accounts), self.Address) {
		t.Fatal("unexpected delegated account list")
	}
	now := time.Now().UTC()
	if err := db.Model(&lease).Updates(map[string]any{"status": "returned", "returned_at": now}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&conn).Update("access_generation", 2).Error; err != nil {
		t.Fatal(err)
	}
	next := models.RemotePoolAssignment{UserID: user.ID, PoolID: lease.PoolID, RemoteConnectionID: conn.ID, Status: models.RemoteAssignmentStatusActive, Generation: 2, AssignedAt: now, ExpiresAt: lease.ExpiresAt}
	if err := db.Create(&next).Error; err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(scopeRequest(t, router, "GET", path, nil, session, 200)), conn.Address) {
		t.Fatal("new lease missing from session")
	}
	if strings.Contains(string(scopeRequest(t, router, "GET", path, nil, key, 200)), conn.Address) {
		t.Fatal("delegation followed address to a new lease")
	}
	scopeRequest(t, router, "GET", "/api/remote-mail?email="+conn.Address, nil, key, 404)
	var stored models.APIKey
	if err := db.First(&stored, id).Error; err != nil || stored.TotalUsed != 2 {
		t.Fatalf("account list and empty list should each cost one call: %d %v", stored.TotalUsed, err)
	}
}
