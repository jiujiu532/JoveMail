package httpapi

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/billing"
	"jovemail/internal/config"
	appdb "jovemail/internal/db"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/secret"
)

func TestDNSProviderRoutesRequireAdminSession(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "dns-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminDNS}, Enabled: true, EmailVerified: true}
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
		{http.MethodGet, "/api/dns-providers/1", nil},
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

	other := models.User{Email: "dns-admin-b@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminDNS}, Enabled: true, EmailVerified: true}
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

	// 管理员自身 API Key 同样不得绕过 admin 会话门禁，且不消耗额度。
	adminKey, adminPlain, err := (auth.APIKeyService{DB: db}).CreateFor(&admin.ID, "dns-admin-key", 10, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range paths {
		rec := perform(router, tc.method, tc.path, tc.body, map[string]string{"X-API-Key": adminPlain})
		assertNotFound(rec.Result(), "admin api key "+tc.method+" "+tc.path, rec.Body.String())
	}
	var refreshedAdminKey models.APIKey
	if err := db.First(&refreshedAdminKey, adminKey.ID).Error; err != nil {
		t.Fatal(err)
	}
	if refreshedAdminKey.UsedToday != 0 || refreshedAdminKey.TotalUsed != 0 {
		t.Fatalf("admin api key consumed quota on dns route: used_today=%d total_used=%d", refreshedAdminKey.UsedToday, refreshedAdminKey.TotalUsed)
	}
}

func TestEpayCallbackStrictlyRejectsUnsignedAndInvalidSignatures(t *testing.T) {
	db := billingHTTPTestDB(t)
	billingSeedAccount(t, db, "epay-admin@example.test", models.UserRoleAdmin)
	buyer := billingSeedAccount(t, db, "epay-buyer@example.test", models.UserRoleUser)
	plan := billingSeedPlan(t, db, "plus", 990, true)

	ciph, err := secret.New("epay-test-encryption-key")
	if err != nil {
		t.Fatal(err)
	}
	sealedKey, err := ciph.Seal("strict-epay-secret")
	if err != nil {
		t.Fatal(err)
	}
	settings, err := appdb.EnsureBillingSettings(db)
	if err != nil {
		t.Fatal(err)
	}
	settings.EpayGatewayURL = "https://pay.example.test/submit.php"
	settings.EpayPID = "1001"
	settings.EpayKey = sealedKey
	settings.EpayChannel = models.EpayChannelAlipay
	if err := db.Save(settings).Error; err != nil {
		t.Fatal(err)
	}

	order := models.Order{
		OrderNo:               "ORD-EPAY-STRICT-1",
		ExpireAt:              time.Now().Add(billingOrderTTL),
		UserID:                buyer.ID,
		PlanID:                plan.ID,
		BenefitID:             plan.CurrentBenefitID,
		ConfirmedDurationDays: 30,
		DurationPolicy:        models.DurationPolicyCalendarDays,
		Duration:              models.OrderDurationMonthly,
		AmountCents:           990,
		Status:                models.OrderStatusPending,
		Provider:              models.PaymentProviderEpay,
	}
	if err := db.Create(&order).Error; err != nil {
		t.Fatal(err)
	}

	handler := &Handler{
		Config:   config.Config{DevMode: false, SessionSecret: "strict-session-secret-0123456789"},
		DB:       db,
		Sessions: auth.NewSessionService("strict-session-secret-0123456789", db),
		Secrets:  ciph,
	}
	handler.SetCalendar(localday.SystemLocal())
	router := NewRouter(handler)

	validParams := map[string]string{
		"pid":          "1001",
		"type":         "alipay",
		"out_trade_no": order.OrderNo,
		"trade_no":     "EXT-STRICT-1",
		"trade_status": "TRADE_SUCCESS",
		"money":        "9.90",
	}
	validSign := billing.SignParams(validParams, "strict-epay-secret")

	badCases := []struct {
		name   string
		params map[string]string
	}{
		{
			name: "missing sign",
			params: map[string]string{
				"pid": "1001", "type": "alipay", "out_trade_no": order.OrderNo,
				"trade_no": "EXT-1", "trade_status": "TRADE_SUCCESS", "money": "9.90", "sign_type": "MD5",
			},
		},
		{
			name: "empty sign",
			params: map[string]string{
				"pid": "1001", "type": "alipay", "out_trade_no": order.OrderNo,
				"trade_no": "EXT-2", "trade_status": "TRADE_SUCCESS", "money": "9.90", "sign": "", "sign_type": "MD5",
			},
		},
		{
			name: "bad sign",
			params: map[string]string{
				"pid": "1001", "type": "alipay", "out_trade_no": order.OrderNo,
				"trade_no": "EXT-3", "trade_status": "TRADE_SUCCESS", "money": "9.90",
				"sign": strings.Repeat("a", 32), "sign_type": "MD5",
			},
		},
		{
			name: "tampered money with valid signature",
			params: map[string]string{
				"pid": "1001", "type": "alipay", "out_trade_no": order.OrderNo,
				"trade_no": "EXT-STRICT-1", "trade_status": "TRADE_SUCCESS", "money": "0.01",
				"sign": validSign, "sign_type": "MD5",
			},
		},
		{
			name:   "empty query",
			params: map[string]string{},
		},
	}

	encode := func(m map[string]string) string {
		values := url.Values{}
		for k, v := range m {
			values.Set(k, v)
		}
		return values.Encode()
	}

	for _, tc := range badCases {
		rec := perform(router, http.MethodGet, "/api/callbacks/payments/epay?"+encode(tc.params), nil, nil)
		if rec.Code != http.StatusBadRequest || strings.TrimSpace(rec.Body.String()) != "fail" {
			t.Fatalf("%s: status=%d body=%q, want 400 fail", tc.name, rec.Code, rec.Body.String())
		}
	}

	var stillPending models.Order
	if err := db.First(&stillPending, "order_no = ?", order.OrderNo).Error; err != nil {
		t.Fatal(err)
	}
	if stillPending.Status != models.OrderStatusPending {
		t.Fatalf("order status = %q after invalid callbacks, want pending", stillPending.Status)
	}

	// 正确签名应通过并履约订单。
	validParams["sign"] = validSign
	validParams["sign_type"] = "MD5"
	okRec := perform(router, http.MethodGet, "/api/callbacks/payments/epay?"+encode(validParams), nil, nil)
	if okRec.Code != http.StatusOK || strings.TrimSpace(okRec.Body.String()) != "success" {
		t.Fatalf("valid callback: status=%d body=%q, want 200 success", okRec.Code, okRec.Body.String())
	}
}

func TestDNSChangeSetSanitizesAdapterError(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "dns-sanitize-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminDNS}, Enabled: true, EmailVerified: true}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	// 无有效密文（非 DevMode 下 enc: 会被拒绝），触发 dnsAdapter 错误并验证返回不包含 secret 原文。
	ownerID := admin.ID
	account := models.DNSProviderAccount{
		OwnerID:      &ownerID,
		Provider:     "cloudflare",
		DisplayName:  "cf-broken",
		SecretCipher: "enc:cf_live_token_must_not_leak",
		Enabled:      true,
	}
	if err := db.Create(&account).Error; err != nil {
		t.Fatal(err)
	}
	expiresAt := time.Now().UTC().Add(10 * time.Minute)
	confirmToken := "test-sanitize-confirm-token"
	cs := models.DNSChangeSet{
		ProviderAccountID: account.ID,
		ZoneID:            "zone-sanitize-1",
		ZoneName:          "example.com",
		Status:            "previewed",
		RequestedByUserID: admin.ID,
		PreviewExpiresAt:  &expiresAt,
		ConfirmTokenHash:  hashDNSConfirmToken(confirmToken),
	}
	if err := db.Create(&cs).Error; err != nil {
		t.Fatal(err)
	}

	ciph, err := secret.New("dns-sanitize-key")
	if err != nil {
		t.Fatal(err)
	}
	handler := &Handler{
		Config:   config.Config{DevMode: false, SessionSecret: "dns-sanitize-session-0123456789"},
		DB:       db,
		Sessions: auth.NewSessionService("dns-sanitize-session-0123456789", db),
		Secrets:  ciph,
	}
	handler.SetCalendar(localday.SystemLocal())
	router := NewRouter(handler)
	login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{"email": admin.Email, "password": "password123"}, nil)
	if login.Code != http.StatusOK {
		t.Fatalf("login = %d %s", login.Code, login.Body.String())
	}
	headers := sessionHeaders(login)

	preview := perform(router, http.MethodPost, "/api/dns-providers/"+uintPath(account.ID)+"/change-sets", map[string]any{
		"zone_name": "example.com",
	}, headers)
	if preview.Code != http.StatusBadRequest {
		t.Fatalf("preview = %d %s, want 400", preview.Code, preview.Body.String())
	}
	if strings.Contains(preview.Body.String(), "cf_live_token_must_not_leak") || strings.Contains(strings.ToLower(preview.Body.String()), "secret") {
		t.Fatalf("createDNSChangeSet leaked unsanitized adapter error: %s", preview.Body.String())
	}

	applied := perform(router, http.MethodPost, "/api/dns-change-sets/"+uintPath(cs.ID)+"/apply", map[string]any{
		"confirm_token": confirmToken,
	}, headers)
	if applied.Code != http.StatusBadRequest {
		t.Fatalf("apply = %d %s, want 400", applied.Code, applied.Body.String())
	}
	if strings.Contains(applied.Body.String(), "cf_live_token_must_not_leak") || strings.Contains(strings.ToLower(applied.Body.String()), "secret") {
		t.Fatalf("applyDNSChangeSet leaked unsanitized adapter error: %s", applied.Body.String())
	}
}
