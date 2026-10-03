package httpapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	appdb "jovemail/internal/db"
	"jovemail/internal/models"
	"jovemail/internal/secret"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

const (
	publicFixtureSiteKey = "test-key"
	publicFixtureUserKey = "AC-test"
	publicFixtureLolKey  = "tempmail.test.fixture"
)

func publicTestHandler(t *testing.T, db *gorm.DB) (*Handler, http.Handler) {
	t.Helper()
	cipher, err := secret.New("test-encryption-key-please-ok")
	if err != nil {
		t.Fatal(err)
	}
	handler := &Handler{
		Config: config.Config{
			DevMode:       true,
			SessionSecret: "test-session",
		},
		DB:       db,
		Sessions: auth.NewSessionService("test-session", db),
		Secrets:  cipher,
	}
	if err := appdb.EnsurePublicSourceSettings(db); err != nil {
		t.Fatal(err)
	}
	if _, err := appdb.EnsureSystemMailPlaneSettings(db); err != nil {
		t.Fatal(err)
	}
	gin.SetMode(gin.TestMode)
	engine := gin.New()
	engine.Use(handler.loadSession())
	engine.GET("/api/public-sources", handler.listPublicSources)
	engine.PUT("/api/public-sources/:id/credential", handler.putPublicSourceCredential)
	engine.PATCH("/api/admin/public-sources/:id", handler.patchAdminPublicSource)
	engine.POST("/api/public-catalog/purchase", handler.purchasePublicCatalog)
	engine.GET("/api/public-mailboxes", handler.listPublicMailboxes)
	engine.DELETE("/api/public-mailboxes/:id", handler.deletePublicMailbox)
	engine.GET("/api/public-mail", handler.listPublicMail)
	engine.GET("/api/public-mail/next", handler.nextPublicMail)
	engine.GET("/api/public-mail/messages/:id", handler.getPublicMailMessage)
	return handler, engine
}

func publicTestUser(t *testing.T, db *gorm.DB, email, role string) models.User {
	t.Helper()
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	user := models.User{Email: email, PasswordHash: hash, Role: role, Enabled: true, EmailVerified: true, DailyLimit: 1000}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	return user
}

func setPublicSourceBaseURL(t *testing.T, db *gorm.DB, sourceID, baseURL string) {
	t.Helper()
	if err := db.Model(&models.PublicSourceSetting{}).Where("source_id = ?", sourceID).Update("base_url", baseURL).Error; err != nil {
		t.Fatal(err)
	}
}

func countPublicMailboxes(t *testing.T, db *gorm.DB) int64 {
	t.Helper()
	var n int64
	if err := db.Model(&models.PublicMailbox{}).Count(&n).Error; err != nil {
		t.Fatal(err)
	}
	return n
}

func countFirstPartyMailboxes(t *testing.T, db *gorm.DB) int64 {
	t.Helper()
	var n int64
	if err := db.Model(&models.Mailbox{}).Count(&n).Error; err != nil {
		t.Fatal(err)
	}
	return n
}

func guerrillaMock(t *testing.T, deletes *[]string) *httptest.Server {
	t.Helper()
	n := 0
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Query().Get("f") {
		case "get_email_address":
			n++
			_ = json.NewEncoder(w).Encode(map[string]any{
				"email_addr": "user" + strconv.Itoa(n) + "@guerrillamail.com",
				"sid_token":  "sid-fixture",
			})
		case "check_email":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"list": []any{
					map[string]any{"mail_id": "9", "mail_from": "a@b.test", "mail_subject": "hi"},
				},
			})
		case "fetch_email":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"mail_id":      "9",
				"mail_from":    "a@b.test",
				"mail_subject": "hi",
				"mail_body":    "<b>body</b>",
			})
		case "forget_me":
			if deletes != nil {
				*deletes = append(*deletes, r.URL.Query().Get("email_addr"))
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok"})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
}

func TestPublicSourcesHideSiteWhenCipherEmpty(t *testing.T) {
	db := httpTestDB(t)
	admin := publicTestUser(t, db, "public-admin@example.test", models.UserRoleAdmin)
	user := publicTestUser(t, db, "public-user@example.test", models.UserRoleUser)
	handler, engine := publicTestHandler(t, db)
	userHeaders := purchaseSessionHeaders(t, handler, user)
	adminHeaders := purchaseSessionHeaders(t, handler, admin)

	listed := perform(engine, http.MethodGet, "/api/public-sources", nil, userHeaders)
	if listed.Code != http.StatusOK {
		t.Fatalf("list sources = %d %s", listed.Code, listed.Body.String())
	}
	assertNoPublicLeak(t, listed.Body.String())
	var payload testEnvelope[publicSourcesDTO]
	if err := json.Unmarshal(listed.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	var gptmail publicSourceItemDTO
	for _, item := range payload.Data.Items {
		if item.SourceID == models.PublicSourceGPTMail {
			gptmail = item
		}
		if item.SourceID == "cloudflare" || item.SourceID == "duckmail" {
			t.Fatalf("unexpected source %s", item.SourceID)
		}
	}
	if gptmail.CredentialMode != models.PublicCredentialModeUserOnly {
		t.Fatalf("gptmail mode = %s, want user_only", gptmail.CredentialMode)
	}
	if gptmail.SiteConfigured {
		t.Fatal("gptmail site_configured = true, want false")
	}

	modeOnly := perform(engine, http.MethodPatch, "/api/admin/public-sources/gptmail", map[string]any{
		"credential_mode": models.PublicCredentialModeSiteOrUser,
	}, adminHeaders)
	if modeOnly.Code != http.StatusOK {
		t.Fatalf("admin patch mode = %d %s", modeOnly.Code, modeOnly.Body.String())
	}
	listedMode := perform(engine, http.MethodGet, "/api/public-sources", nil, userHeaders)
	if listedMode.Code != http.StatusOK {
		t.Fatalf("list after mode patch = %d %s", listedMode.Code, listedMode.Body.String())
	}
	var payloadMode testEnvelope[publicSourcesDTO]
	if err := json.Unmarshal(listedMode.Body.Bytes(), &payloadMode); err != nil {
		t.Fatal(err)
	}
	for _, item := range payloadMode.Data.Items {
		if item.SourceID != models.PublicSourceGPTMail {
			continue
		}
		if item.CredentialMode != models.PublicCredentialModeSiteOrUser {
			t.Fatalf("gptmail empty-site mode = %s, want site_or_user", item.CredentialMode)
		}
		if item.SiteConfigured {
			t.Fatal("gptmail empty-site still reports site_configured")
		}
	}

	patched := perform(engine, http.MethodPatch, "/api/admin/public-sources/gptmail", map[string]any{
		"credential_mode": models.PublicCredentialModeSiteOrUser,
		"site_secret":     publicFixtureSiteKey,
	}, adminHeaders)
	if patched.Code != http.StatusOK {
		t.Fatalf("admin patch = %d %s", patched.Code, patched.Body.String())
	}
	assertNoPublicLeak(t, patched.Body.String())

	listed2 := perform(engine, http.MethodGet, "/api/public-sources", nil, userHeaders)
	if listed2.Code != http.StatusOK {
		t.Fatalf("list sources after patch = %d %s", listed2.Code, listed2.Body.String())
	}
	var payload2 testEnvelope[publicSourcesDTO]
	if err := json.Unmarshal(listed2.Body.Bytes(), &payload2); err != nil {
		t.Fatal(err)
	}
	for _, item := range payload2.Data.Items {
		if item.SourceID != models.PublicSourceGPTMail {
			continue
		}
		if item.CredentialMode != models.PublicCredentialModeSiteOrUser {
			t.Fatalf("gptmail mode after site secret = %s", item.CredentialMode)
		}
		if !item.SiteConfigured {
			t.Fatal("gptmail site_configured = false after site secret")
		}
	}
}

func TestPublicDTOsNeverLeakCipher(t *testing.T) {
	db := httpTestDB(t)
	admin := publicTestUser(t, db, "public-admin@example.test", models.UserRoleAdmin)
	user := publicTestUser(t, db, "public-user@example.test", models.UserRoleUser)
	handler, engine := publicTestHandler(t, db)
	userHeaders := purchaseSessionHeaders(t, handler, user)
	adminHeaders := purchaseSessionHeaders(t, handler, admin)

	srv := guerrillaMock(t, nil)
	defer srv.Close()
	setPublicSourceBaseURL(t, db, models.PublicSourceGuerrilla, srv.URL)

	sources := perform(engine, http.MethodGet, "/api/public-sources", nil, userHeaders)
	assertNoPublicLeak(t, sources.Body.String())

	patched := perform(engine, http.MethodPatch, "/api/admin/public-sources/gptmail", map[string]any{
		"site_secret": publicFixtureSiteKey,
	}, adminHeaders)
	assertNoPublicLeak(t, patched.Body.String())

	put := perform(engine, http.MethodPut, "/api/public-sources/gptmail/credential", map[string]any{
		"secret": publicFixtureUserKey,
	}, userHeaders)
	if put.Code != http.StatusOK {
		t.Fatalf("put credential = %d %s", put.Code, put.Body.String())
	}
	assertNoPublicLeak(t, put.Body.String())

	bought := perform(engine, http.MethodPost, "/api/public-catalog/purchase", map[string]any{
		"source_id": models.PublicSourceGuerrilla, "count": 1, "ttl_hours": 1, "credential": "none",
	}, userHeaders)
	if bought.Code != http.StatusCreated {
		t.Fatalf("purchase = %d %s", bought.Code, bought.Body.String())
	}
	assertNoPublicLeak(t, bought.Body.String())

	listed := perform(engine, http.MethodGet, "/api/public-mailboxes", nil, userHeaders)
	if listed.Code != http.StatusOK {
		t.Fatalf("list mailboxes = %d %s", listed.Code, listed.Body.String())
	}
	assertNoPublicLeak(t, listed.Body.String())
}

func assertNoPublicLeak(t *testing.T, body string) {
	t.Helper()
	lower := strings.ToLower(body)
	for _, leaked := range []string{"cipher", "sid_token", "temptoken", "v1:", publicFixtureSiteKey, publicFixtureUserKey, publicFixtureLolKey} {
		if strings.Contains(lower, strings.ToLower(leaked)) {
			t.Fatalf("response leaked %q: %s", leaked, body)
		}
	}
}

func TestPublicSourcesUnknownAdminPatchNotFound(t *testing.T) {
	db := httpTestDB(t)
	admin := publicTestUser(t, db, "public-admin@example.test", models.UserRoleAdmin)
	handler, engine := publicTestHandler(t, db)
	resp := perform(engine, http.MethodPatch, "/api/admin/public-sources/cloudflare", map[string]any{
		"enabled": false,
	}, purchaseSessionHeaders(t, handler, admin))
	if resp.Code != http.StatusNotFound {
		t.Fatalf("unknown source = %d %s", resp.Code, resp.Body.String())
	}
}
