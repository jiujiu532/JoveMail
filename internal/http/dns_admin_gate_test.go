package httpapi

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"jovemail/internal/auth"
	"jovemail/internal/models"
)

func TestDNSProviderRoutesRequireAdminSession(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "dns-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, Enabled: true, EmailVerified: true}
	user := models.User{Email: "dns-user@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true, DailyLimit: 1000}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)

	paths := []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodGet, "/api/dns-providers", nil},
		{http.MethodPost, "/api/dns-providers", map[string]any{"provider": "cloudflare", "display_name": "x", "secret": "tok"}},
		{http.MethodPost, "/api/dns-providers/1/validate", nil},
		{http.MethodGet, "/api/dns-providers/1/zones", nil},
		{http.MethodGet, "/api/dns-providers/1/records", nil},
		{http.MethodPost, "/api/dns-providers/1/change-sets", map[string]any{"zone_id": "z"}},
		{http.MethodGet, "/api/dns-change-sets", nil},
		{http.MethodPost, "/api/dns-change-sets/1/apply", nil},
	}

	assertNotFound := func(rec *http.Response, label string, raw string) {
		t.Helper()
		if rec.StatusCode != http.StatusNotFound {
			t.Fatalf("%s status=%d %s", label, rec.StatusCode, raw)
		}
		var payload struct {
			Error string `json:"error"`
		}
		if err := json.Unmarshal([]byte(raw), &payload); err != nil {
			t.Fatalf("%s decode: %v %s", label, err, raw)
		}
		if payload.Error != "api route not found" {
			t.Fatalf("%s error=%q", label, payload.Error)
		}
	}

	for _, tc := range paths {
		anon := perform(router, tc.method, tc.path, tc.body, nil)
		assertNotFound(anon.Result(), "anon "+tc.method+" "+tc.path, anon.Body.String())
	}

	userLogin := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email":    user.Email,
		"password": "password123",
	}, nil)
	if userLogin.Code != http.StatusOK {
		t.Fatalf("user login = %d: %s", userLogin.Code, userLogin.Body.String())
	}
	userHeaders := sessionHeaders(userLogin)
	for _, tc := range paths {
		rec := perform(router, tc.method, tc.path, tc.body, userHeaders)
		assertNotFound(rec.Result(), "user "+tc.method+" "+tc.path, rec.Body.String())
	}

	adminLogin := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email":    admin.Email,
		"password": "password123",
	}, nil)
	if adminLogin.Code != http.StatusOK {
		t.Fatalf("admin login = %d: %s", adminLogin.Code, adminLogin.Body.String())
	}
	adminHeaders := sessionHeaders(adminLogin)
	list := perform(router, http.MethodGet, "/api/dns-providers", nil, adminHeaders)
	if list.Code != http.StatusOK {
		t.Fatalf("admin list = %d: %s", list.Code, list.Body.String())
	}

	key, plain, err := (auth.APIKeyService{DB: db}).CreateFor(&user.ID, "dns-user-key", 10, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range paths {
		rec := perform(router, tc.method, tc.path, tc.body, map[string]string{"X-API-Key": plain})
		assertNotFound(rec.Result(), "api key "+tc.method+" "+tc.path, rec.Body.String())
	}
	var refreshed models.APIKey
	if err := db.First(&refreshed, key.ID).Error; err != nil {
		t.Fatal(err)
	}
	if refreshed.UsedToday != 0 || refreshed.TotalUsed != 0 || refreshed.LastUsedAt != nil {
		t.Fatalf("dns API key consumed quota: used_today=%d total_used=%d last_used_at=%v", refreshed.UsedToday, refreshed.TotalUsed, refreshed.LastUsedAt)
	}
	var usageLogs int64
	if err := db.Model(&models.APIUsageLog{}).Where("api_key_id = ?", key.ID).Count(&usageLogs).Error; err != nil {
		t.Fatal(err)
	}
	if usageLogs != 0 {
		t.Fatalf("dns API key wrote %d APIUsageLog rows", usageLogs)
	}

	other := models.User{Email: "dns-admin-b@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, Enabled: true, EmailVerified: true}
	if err := db.Create(&other).Error; err != nil {
		t.Fatal(err)
	}
	ownerID := admin.ID
	account := models.DNSProviderAccount{
		OwnerID:     &ownerID,
		Provider:    "cloudflare",
		DisplayName: "admin-a",
		Enabled:     true,
	}
	if err := db.Create(&account).Error; err != nil {
		t.Fatal(err)
	}
	otherLogin := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email":    other.Email,
		"password": "password123",
	}, nil)
	if otherLogin.Code != http.StatusOK {
		t.Fatalf("other admin login = %d: %s", otherLogin.Code, otherLogin.Body.String())
	}
	otherHeaders := sessionHeaders(otherLogin)
	otherList := perform(router, http.MethodGet, "/api/dns-providers", nil, otherHeaders)
	if otherList.Code != http.StatusOK {
		t.Fatalf("other admin list = %d: %s", otherList.Code, otherList.Body.String())
	}
	if strings.Contains(otherList.Body.String(), "admin-a") {
		t.Fatalf("other admin listed foreign DNS account: %s", otherList.Body.String())
	}
	foreign := perform(router, http.MethodGet, "/api/dns-providers/"+uintPath(account.ID)+"/zones", nil, otherHeaders)
	if foreign.Code != http.StatusNotFound {
		t.Fatalf("foreign zones = %d: %s", foreign.Code, foreign.Body.String())
	}
	if !strings.Contains(foreign.Body.String(), "provider not found") {
		t.Fatalf("foreign zones body = %s", foreign.Body.String())
	}
}
