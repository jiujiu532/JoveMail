package httpapi

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	"jovemail/internal/domain"
	"jovemail/internal/events"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/ratelimit"

	"gorm.io/gorm"
)

func TestWebSessionOnlyRoutesRejectAPIKeyAndDoNotConsumeQuota(t *testing.T) {
	db := httpTestDB(t)
	migrateCDKHTTPTables(t, db)
	owner := createShareTestUser(t, db, "web-session-owner@example.test")
	domain := models.Domain{
		Domain:     "web-session.test",
		Mode:       models.DomainModePrivate,
		OwnerID:    &owner.ID,
		Active:     true,
		MXVerified: true,
	}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	announcement := models.Announcement{
		Title:   "Session only",
		Content: "Only the web console should read this.",
		AdminID: owner.ID,
	}
	if err := db.Create(&announcement).Error; err != nil {
		t.Fatal(err)
	}
	key, plain, err := (auth.APIKeyService{DB: db}).CreateFor(&owner.ID, "web-session-key", 1, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)

	for _, request := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/stats/timeseries?days=7"},
		{http.MethodGet, "/api/domains"},
		{http.MethodGet, "/api/domains/" + uintPath(domain.ID)},
		{http.MethodGet, "/api/announcements"},
		{http.MethodGet, "/api/announcements/unread-count"},
		{http.MethodPatch, "/api/announcements/" + uintPath(announcement.ID) + "/read"},
		{http.MethodGet, "/api/mail-planes"},
		{http.MethodGet, "/api/advanced-catalog"},
		{http.MethodPost, "/api/advanced-catalog/purchase"},
		{http.MethodPost, "/api/cdk/redeem"},
		{http.MethodGet, "/api/cdk/redemptions"},
	} {
		response := perform(router, request.method, request.path, nil, map[string]string{"X-API-Key": plain})
		if response.Code != http.StatusUnauthorized {
			t.Fatalf("%s %s with API key only = %d, want 401: %s", request.method, request.path, response.Code, response.Body.String())
		}
		if !strings.Contains(response.Body.String(), "login required") {
			t.Fatalf("%s %s response did not require login: %s", request.method, request.path, response.Body.String())
		}
	}

	var refreshed models.APIKey
	if err := db.First(&refreshed, key.ID).Error; err != nil {
		t.Fatal(err)
	}
	if refreshed.UsedToday != 0 || refreshed.TotalUsed != 0 || refreshed.LastUsedAt != nil {
		t.Fatalf("web-session-only API key requests consumed quota: used_today=%d total_used=%d last_used_at=%v", refreshed.UsedToday, refreshed.TotalUsed, refreshed.LastUsedAt)
	}
	var usageLogs int64
	if err := db.Model(&models.APIUsageLog{}).Where("api_key_id = ?", key.ID).Count(&usageLogs).Error; err != nil {
		t.Fatal(err)
	}
	if usageLogs != 0 {
		t.Fatalf("web-session-only API key requests wrote %d APIUsageLog rows", usageLogs)
	}

	login := loginShareTestUser(t, router, owner.Email)
	headers := cookieHeaders(login.Result().Cookies())
	headers["X-API-Key"] = "definitely-wrong"
	headers["Origin"] = "http://example.com"
	for _, request := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/stats/timeseries?days=7"},
		{http.MethodGet, "/api/domains"},
		{http.MethodGet, "/api/domains/" + uintPath(domain.ID)},
		{http.MethodGet, "/api/announcements"},
		{http.MethodGet, "/api/announcements/unread-count"},
		{http.MethodPatch, "/api/announcements/" + uintPath(announcement.ID) + "/read"},
		{http.MethodGet, "/api/mail-planes"},
		{http.MethodGet, "/api/advanced-catalog"},
		{http.MethodGet, "/api/cdk/redemptions"},
	} {
		response := perform(router, request.method, request.path, nil, headers)
		if response.Code != http.StatusOK {
			t.Fatalf("%s %s with session and bad API key = %d, want 200: %s", request.method, request.path, response.Code, response.Body.String())
		}
	}

	available := perform(router, http.MethodGet, "/api/domains/available", nil, map[string]string{"X-API-Key": plain})
	if available.Code != http.StatusOK {
		t.Fatalf("domains/available should remain API-key accessible, got %d: %s", available.Code, available.Body.String())
	}
}

func TestRemoteConnectionManagementRejectsAPIKeyAndDoesNotConsumeQuota(t *testing.T) {
	db := httpTestDB(t)
	owner := createShareTestUser(t, db, "remote-mgmt-owner@example.test")
	key, plain, err := (auth.APIKeyService{DB: db}).CreateFor(&owner.ID, "remote-mgmt-key", 10, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)

	for _, request := range []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodPost, "/api/remote-connections/1/sync?family=gmail", nil},
		{http.MethodPost, "/api/remote-connections/1/pull-all?family=gmail", nil},
		{http.MethodPost, "/api/remote-connections/bulk-sync?family=gmail", map[string]any{"connection_ids": []uint{1}}},
		{http.MethodPost, "/api/remote-connections/refresh-jobs", map[string]any{"family": "gmail"}},
	} {
		response := perform(router, request.method, request.path, request.body, map[string]string{"X-API-Key": plain})
		if response.Code != http.StatusUnauthorized {
			t.Fatalf("%s %s with API key only = %d, want 401: %s", request.method, request.path, response.Code, response.Body.String())
		}
		if !strings.Contains(response.Body.String(), "login required") {
			t.Fatalf("%s %s response did not require login: %s", request.method, request.path, response.Body.String())
		}
	}

	var refreshed models.APIKey
	if err := db.First(&refreshed, key.ID).Error; err != nil {
		t.Fatal(err)
	}
	if refreshed.UsedToday != 0 || refreshed.TotalUsed != 0 || refreshed.LastUsedAt != nil {
		t.Fatalf("remote-connection management consumed API key quota: used_today=%d total_used=%d last_used_at=%v", refreshed.UsedToday, refreshed.TotalUsed, refreshed.LastUsedAt)
	}
	var usageLogs int64
	if err := db.Model(&models.APIUsageLog{}).Where("api_key_id = ?", key.ID).Count(&usageLogs).Error; err != nil {
		t.Fatal(err)
	}
	if usageLogs != 0 {
		t.Fatalf("remote-connection management wrote %d APIUsageLog rows", usageLogs)
	}

	// 找不到本人连接的请求不扣次，成功返回空账户列表才计一次。
	mail := perform(router, http.MethodGet, "/api/remote-mail?email=demo@gmail.com", nil, map[string]string{"X-API-Key": plain})
	if mail.Code != http.StatusNotFound {
		t.Fatalf("unknown remote status %d", mail.Code)
	}
	if err := db.First(&refreshed, key.ID).Error; err != nil || refreshed.TotalUsed != 0 {
		t.Fatalf("unsuccessful remote read charged: %v", err)
	}
	accounts := perform(router, http.MethodGet, "/api/remote-mail/accounts", nil, map[string]string{"X-API-Key": plain})
	if accounts.Code != http.StatusOK {
		t.Fatalf("remote account list status %d", accounts.Code)
	}
	if err := db.First(&refreshed, key.ID).Error; err != nil {
		t.Fatal(err)
	}
	if refreshed.UsedToday != 1 || refreshed.TotalUsed != 1 || refreshed.LastUsedAt == nil {
		t.Fatalf("remote-mail should consume API key quota: used_today=%d total_used=%d last_used_at=%v", refreshed.UsedToday, refreshed.TotalUsed, refreshed.LastUsedAt)
	}
}

func TestSessionCookieWritesRequireSameOriginWhenBrowserSendsOrigin(t *testing.T) {
	db := httpTestDB(t)
	owner := createShareTestUser(t, db, "csrf-owner@example.test")
	router := testRouterWithConfig(t, db, func(cfg *config.Config) {
		cfg.PublicBaseURL = "https://console.example.test/app"
	})
	login := loginShareTestUser(t, router, owner.Email)
	headers := cookieHeaders(login.Result().Cookies())

	crossSiteAnnouncement := createCSRFTestAnnouncement(t, db, owner.ID, "cross-site")
	headers["Origin"] = "https://evil.example.test"
	blocked := perform(router, http.MethodPatch, "/api/announcements/"+uintPath(crossSiteAnnouncement.ID)+"/read", nil, headers)
	if blocked.Code != http.StatusForbidden {
		t.Fatalf("cross-site session write = %d, want 403: %s", blocked.Code, blocked.Body.String())
	}
	var reads int64
	if err := db.Model(&models.AnnouncementRead{}).Where("announcement_id = ?", crossSiteAnnouncement.ID).Count(&reads).Error; err != nil {
		t.Fatal(err)
	}
	if reads != 0 {
		t.Fatalf("cross-site session write created %d announcement reads", reads)
	}

	samePublicBaseHeaders := cookieHeaders(login.Result().Cookies())
	samePublicBaseHeaders["Origin"] = "https://console.example.test"
	publicBaseAnnouncement := createCSRFTestAnnouncement(t, db, owner.ID, "public-base")
	allowed := perform(router, http.MethodPatch, "/api/announcements/"+uintPath(publicBaseAnnouncement.ID)+"/read", nil, samePublicBaseHeaders)
	if allowed.Code != http.StatusOK {
		t.Fatalf("same PublicBaseURL origin session write = %d: %s", allowed.Code, allowed.Body.String())
	}

	sameHostRefererHeaders := cookieHeaders(login.Result().Cookies())
	sameHostRefererHeaders["Referer"] = "http://example.com/settings"
	hostAnnouncement := createCSRFTestAnnouncement(t, db, owner.ID, "host-referer")
	hostAllowed := perform(router, http.MethodPatch, "/api/announcements/"+uintPath(hostAnnouncement.ID)+"/read", nil, sameHostRefererHeaders)
	if hostAllowed.Code != http.StatusOK {
		t.Fatalf("same Host referer session write = %d: %s", hostAllowed.Code, hostAllowed.Body.String())
	}

	schemeMismatchHeaders := cookieHeaders(login.Result().Cookies())
	schemeMismatchHeaders["Origin"] = "http://example.com"
	schemeMismatchHeaders["X-Forwarded-Proto"] = "https"
	schemeMismatchAnnouncement := createCSRFTestAnnouncement(t, db, owner.ID, "scheme-mismatch")
	schemeMismatchBlocked := perform(router, http.MethodPatch, "/api/announcements/"+uintPath(schemeMismatchAnnouncement.ID)+"/read", nil, schemeMismatchHeaders)
	if schemeMismatchBlocked.Code != http.StatusForbidden {
		t.Fatalf("scheme-mismatched same-host session write = %d, want 403: %s", schemeMismatchBlocked.Code, schemeMismatchBlocked.Body.String())
	}

	noBrowserOriginHeaders := cookieHeaders(login.Result().Cookies())
	delete(noBrowserOriginHeaders, "Sec-Fetch-Site")
	noOriginAnnouncement := createCSRFTestAnnouncement(t, db, owner.ID, "no-origin")
	noOriginBlocked := perform(router, http.MethodPatch, "/api/announcements/"+uintPath(noOriginAnnouncement.ID)+"/read", nil, noBrowserOriginHeaders)
	if noOriginBlocked.Code != http.StatusForbidden {
		t.Fatalf("session write without browser origin = %d, want 403: %s", noOriginBlocked.Code, noOriginBlocked.Body.String())
	}
}

func TestAPIKeyWritesIgnoreBrowserOriginCSRFCheck(t *testing.T) {
	db := httpTestDB(t)
	owner := createShareTestUser(t, db, "csrf-api-key-owner@example.test")
	createShareTestDomain(t, db, "csrf-api-key.test", models.DomainModePrivate, &owner.ID)
	seedDomainConsent(t, db, owner.ID)
	_, plain, err := (auth.APIKeyService{DB: db}).CreateFor(&owner.ID, "csrf-api-key", 20, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	router := testRouterWithConfig(t, db, func(cfg *config.Config) {
		cfg.PublicBaseURL = "https://console.example.test"
	})

	response := perform(router, http.MethodPost, "/api/generate-email", map[string]any{
		"prefix": "allowed",
		"domain": "csrf-api-key.test",
	}, map[string]string{
		"X-API-Key": plain,
		"Origin":    "https://evil.example.test",
	})
	if response.Code != http.StatusCreated {
		t.Fatalf("api key write with cross-site origin = %d: %s", response.Code, response.Body.String())
	}
}

func createCSRFTestAnnouncement(t *testing.T, db *gorm.DB, adminID uint, title string) models.Announcement {
	t.Helper()
	announcement := models.Announcement{
		Title:   title,
		Content: "csrf boundary test",
		AdminID: adminID,
	}
	if err := db.Create(&announcement).Error; err != nil {
		t.Fatal(err)
	}
	return announcement
}

func TestInvalidAPIKeyAttemptsArePreAuthRateLimited(t *testing.T) {
	db := httpTestDB(t)
	fixedNow := time.Date(2026, 6, 12, 10, 0, 0, 0, time.UTC)
	cfg := config.Config{
		DevMode:               true,
		ExpectedMX:            "mail.example.com",
		MailHostname:          "mail.example.com",
		InboxTokenSecret:      "test-secret",
		SessionSecret:         "test-session",
		APIKeyDefaultDailyCap: 200000,
		WebhooksEnabled:       true,
		FrontendDist:          t.TempDir(),
		DatabaseDriver:        "sqlite",
		DatabaseURL:           ":memory:",
		EnvPath:               t.TempDir() + "/.env",
	}
	handler := &Handler{
		Config:     cfg,
		DB:         db,
		Resolver:   domain.Resolver{DB: db},
		DNSChecker: domain.DNSChecker{DB: db, Config: cfg},
		APIKeys:    auth.APIKeyService{DB: db},
		Sessions:   auth.NewSessionService(cfg.SessionSecret, db),
		Hub:        events.NewHub(),
		Mailer:     noopMailer{},
		RateLimiter: ratelimit.NewWithOptions(ratelimit.Options{
			Now: func() time.Time { return fixedNow },
		}),
	}
	handler.SetCalendar(localday.SystemLocal())
	router := NewRouter(handler)

	var response *httptestResponse
	for i := 0; i < 21; i++ {
		recorder := perform(router, http.MethodGet, "/api/stats", nil, map[string]string{"X-API-Key": "not-a-real-key"})
		response = &httptestResponse{code: recorder.Code, body: recorder.Body.String()}
		if i < 20 && recorder.Code != http.StatusUnauthorized {
			t.Fatalf("invalid API key attempt %d = %d, want 401: %s", i+1, recorder.Code, recorder.Body.String())
		}
	}
	if response == nil || response.code != http.StatusTooManyRequests {
		t.Fatalf("expected the 21st invalid API key attempt to be 429, got %+v", response)
	}
	if !strings.Contains(response.body, "rate limit exceeded") {
		t.Fatalf("rate limited response did not stay generic: %s", response.body)
	}
}

func TestAPIKeyAttemptFingerprintDoesNotExposeSecret(t *testing.T) {
	secret := "key-jovemail-this-is-a-test-secret"
	fingerprint := apiKeyAttemptFingerprint(secret)
	if fingerprint == "" || len(fingerprint) >= len(secret) {
		t.Fatalf("unexpected fingerprint length %q", fingerprint)
	}
	if strings.Contains(fingerprint, secret) || strings.Contains(secret, fingerprint) {
		t.Fatalf("fingerprint exposes raw secret: %q", fingerprint)
	}
}

type httptestResponse struct {
	code int
	body string
}
