package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	appdb "jovemail/internal/db"
	"jovemail/internal/emaildelivery"
	"jovemail/internal/jobs"
	"jovemail/internal/models"
	"jovemail/internal/ratelimit"
	"jovemail/internal/secret"

	"gorm.io/gorm"
)

func t07SettingsRouter(t *testing.T, db *gorm.DB) (*Handler, http.Handler, map[string]string) {
	t.Helper()
	if err := db.AutoMigrate(&models.DomainCheckSettings{}, &models.DomainCheckRun{}); err != nil {
		t.Fatal(err)
	}
	ciph, err := secret.New("t07-secret-encryption-key-0123456789")
	if err != nil {
		t.Fatal(err)
	}
	createInstalledAdmin(t, db)
	cal, _, err := appdb.LoadSiteCalendar(db)
	if err != nil {
		t.Fatal(err)
	}
	h := &Handler{
		Config: config.Config{
			DevMode:             false,
			PublicBaseURL:       "https://mail.example.test",
			MailHostname:        "mail.example.test",
			ExpectedMX:          "mail.example.test",
			SessionSecret:       "t07-session-secret-0123456789",
			SecretEncryptionKey: "t07-secret-encryption-key-0123456789",
			FrontendDist:        t.TempDir(),
		},
		DB:          db,
		APIKeys:     auth.APIKeyService{DB: db, Calendar: cal},
		Sessions:    auth.NewSessionService("t07-session-secret-0123456789", db),
		Secrets:     ciph,
		RateLimiter: ratelimit.NewWithOptions(ratelimit.Options{}),
	}
	h.SetCalendar(cal)
	rawRouter := NewRouter(h)
	router := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.RateLimiter = ratelimit.NewWithOptions(ratelimit.Options{})
		rawRouter.ServeHTTP(w, r)
	})
	headers := adminLoginHeaders(t, router)
	return h, router, headers
}

func decodeConflict409(t *testing.T, res *httptest.ResponseRecorder) (int64, map[string]any) {
	t.Helper()
	if res.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409: %s", res.Code, res.Body.String())
	}
	var env struct {
		Success bool   `json:"success"`
		Code    string `json:"code"`
		Error   string `json:"error"`
		Data    struct {
			CurrentVersion int64          `json:"current_version"`
			Latest         map[string]any `json:"latest"`
		} `json:"data"`
	}
	if err := json.Unmarshal(res.Body.Bytes(), &env); err != nil {
		t.Fatalf("unmarshal 409 body failed: %v body=%s", err, res.Body.String())
	}
	if env.Success || env.Code != ErrorCodeVersionConflict {
		t.Fatalf("unexpected 409 envelope: %+v body=%s", env, res.Body.String())
	}
	if env.Data.Latest == nil {
		t.Fatalf("409 VERSION_CONFLICT missing data.latest: %s", res.Body.String())
	}
	return env.Data.CurrentVersion, env.Data.Latest
}

func assertNoT07SecretLeak(t *testing.T, label, body string, secrets ...string) {
	t.Helper()
	for _, s := range secrets {
		if s != "" && strings.Contains(body, s) {
			t.Fatalf("%s leaked secret %q in body: %s", label, s, body)
		}
	}
}

// TestT07ConcurrencyConflictsAndMissingVersions 覆盖全部受版本保护设置的缺版 400、同版成功、
// 两人改同范围不同字段后提交者整单 409 VERSION_CONFLICT 并返回安全最新基线且零写入。
func TestT07ConcurrencyConflictsAndMissingVersions(t *testing.T) {
	db := httpTestDB(t)
	_, router, headers := t07SettingsRouter(t, db)

	validMachine := `{"base_cents":100,"base_api_calls":50,"base_draws":1,"levels":[{"name":"junior","days":0,"factor_bps":10000}],"prizes":[{"id":"p1","kind":"empty","weight":1}]}`

	// 1) 奖励配置：缺版/<=0 -> 400；两人基于 v1 改不同字段 -> 前者成功 v2，后者 409 且保留前者修改。
	for _, badVer := range []any{nil, 0, -3} {
		body := map[string]any{
			"min_stay_days": 7, "commitment_days": 30, "repair_days": 7, "violation_days": 90, "exit_limit": 3,
			"machine_json": validMachine,
		}
		if badVer != nil {
			body["expected_version"] = badVer
		}
		res := perform(router, http.MethodPut, "/api/admin/donate-rewards/settings", body, headers)
		if res.Code != http.StatusBadRequest {
			t.Fatalf("donate bad expected_version=%v -> %d, want 400: %s", badVer, res.Code, res.Body.String())
		}
	}
	firstDonate := perform(router, http.MethodPut, "/api/admin/donate-rewards/settings", map[string]any{
		"expected_version": 1, "min_stay_days": 10, "commitment_days": 30, "repair_days": 7, "violation_days": 90, "exit_limit": 3,
		"machine_json": validMachine,
	}, headers)
	if firstDonate.Code != http.StatusOK {
		t.Fatalf("donate v1->v2 failed: %d %s", firstDonate.Code, firstDonate.Body.String())
	}
	staleDonate := perform(router, http.MethodPut, "/api/admin/donate-rewards/settings", map[string]any{
		"expected_version": 1, "min_stay_days": 7, "commitment_days": 45, "repair_days": 7, "violation_days": 90, "exit_limit": 5,
		"machine_json": validMachine,
	}, headers)
	curVer, latest := decodeConflict409(t, staleDonate)
	if curVer != 2 || latest["min_stay_days"] != float64(10) || latest["commitment_days"] != float64(30) || latest["version"] != float64(2) {
		t.Fatalf("donate 409 latest mismatch: curVer=%d latest=%v", curVer, latest)
	}

	// 2) 邮箱渠道配置：GET 管理读 + 缺版 400 + 并发 409 + 自绑修改不连带改开售与租期。
	getMP := perform(router, http.MethodGet, "/api/admin/mail-planes", nil, headers)
	if getMP.Code != http.StatusOK || decodeEnvelope(t, getMP.Body.Bytes())["version"] != float64(1) {
		t.Fatalf("GET /api/admin/mail-planes unexpected: %d %s", getMP.Code, getMP.Body.String())
	}
	if res := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{"domain_enabled": false}, headers); res.Code != http.StatusBadRequest {
		t.Fatalf("mail-planes missing version = %d, want 400", res.Code)
	}
	mpA := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"expected_version": 1,
		"families":         []map[string]any{{"family": "outlook", "sell_enabled": true, "reclaim_hours": 36}},
	}, headers)
	if mpA.Code != http.StatusOK {
		t.Fatalf("mail-planes A = %d %s", mpA.Code, mpA.Body.String())
	}
	mpStale := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"expected_version": 1,
		"domain_enabled":   false,
	}, headers)
	curVer, latest = decodeConflict409(t, mpStale)
	if curVer != 2 || latest["domain_enabled"] != true {
		t.Fatalf("mail-planes 409 mismatch: curVer=%d latest=%v", curVer, latest)
	}
	// 仅改 outlook 自绑开关，不得连带改变已保存的 sell_enabled=true 与 reclaim_hours=36。
	bindOnly := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"expected_version": 2,
		"families":         []map[string]any{{"family": "outlook", "bind_enabled": false}},
	}, headers)
	if bindOnly.Code != http.StatusOK {
		t.Fatalf("mail-planes bind_only = %d %s", bindOnly.Code, bindOnly.Body.String())
	}
	var mpDTO testEnvelope[adminMailPlaneSettingsDTO]
	if err := json.Unmarshal(bindOnly.Body.Bytes(), &mpDTO); err != nil {
		t.Fatal(err)
	}
	for _, f := range mpDTO.Data.Families {
		if f.Family == models.RemoteFamilyOutlook {
			if !f.SellEnabled || f.ReclaimHours != 36 || f.BindEnabled == nil || *f.BindEnabled {
				t.Fatalf("bind_enabled patch clobbered sell/lease: %+v", f)
			}
		}
	}

	// 3) 单套餐配置：创建 v1 + GET /api/admin/plans/:id + 缺版 400 + 并发 409。
	createPlan := perform(router, http.MethodPost, "/api/admin/plans", map[string]any{
		"code": "t07_tier", "name": "T07 Tier", "price_monthly_cents": 1500, "quota_json": `{"mailboxes_total":20}`,
	}, headers)
	if createPlan.Code != http.StatusOK {
		t.Fatalf("create plan = %d %s", createPlan.Code, createPlan.Body.String())
	}
	createdPlan := decodeEnvelope(t, createPlan.Body.Bytes())
	planID := uint(createdPlan["id"].(float64))
	if createdPlan["version"] != float64(1) {
		t.Fatalf("created plan version = %v, want 1", createdPlan["version"])
	}
	getPlan := perform(router, http.MethodGet, fmt.Sprintf("/api/admin/plans/%d", planID), nil, headers)
	if getPlan.Code != http.StatusOK || decodeEnvelope(t, getPlan.Body.Bytes())["version"] != float64(1) {
		t.Fatalf("GET plan = %d %s", getPlan.Code, getPlan.Body.String())
	}
	if res := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", planID), map[string]any{"name": "NoVer"}, headers); res.Code != http.StatusBadRequest {
		t.Fatalf("plan missing version = %d, want 400", res.Code)
	}
	planA := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", planID), map[string]any{
		"expected_version": 1, "name": "T07 Tier V2",
	}, headers)
	if planA.Code != http.StatusOK {
		t.Fatalf("plan A = %d %s", planA.Code, planA.Body.String())
	}
	planStale := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", planID), map[string]any{
		"expected_version": 1, "price_monthly_cents": 9999,
	}, headers)
	curVer, latest = decodeConflict409(t, planStale)
	if curVer != 2 || latest["name"] != "T07 Tier V2" || latest["price_monthly_cents"] != float64(1500) {
		t.Fatalf("plan 409 mismatch: curVer=%d latest=%v", curVer, latest)
	}

	// 4) OAuth 提供商首存 expected_version=0 与后续并发保护。
	oauthList := perform(router, http.MethodGet, "/api/admin/oauth/providers", nil, headers)
	if oauthList.Code != http.StatusOK {
		t.Fatalf("GET oauth providers = %d %s", oauthList.Code, oauthList.Body.String())
	}
	var oauthItems testEnvelope[[]oauthProviderDTO]
	if err := json.Unmarshal(oauthList.Body.Bytes(), &oauthItems); err != nil {
		t.Fatal(err)
	}
	for _, item := range oauthItems.Data {
		if item.Version == nil || *item.Version != 0 {
			t.Fatalf("unpersisted oauth provider %s version = %v, want 0", item.Provider, item.Version)
		}
	}
	if res := perform(router, http.MethodPatch, "/api/admin/oauth/providers/github", map[string]any{"client_id": "no-ver"}, headers); res.Code != http.StatusBadRequest {
		t.Fatalf("oauth missing version = %d, want 400", res.Code)
	}
	oauthFirst := perform(router, http.MethodPatch, "/api/admin/oauth/providers/github", map[string]any{
		"expected_version": 0, "client_id": "gh-cid-1", "client_secret": "gh-secret-sentinel-111", "enabled": true,
	}, headers)
	if oauthFirst.Code != http.StatusOK {
		t.Fatalf("oauth first save = %d %s", oauthFirst.Code, oauthFirst.Body.String())
	}
	assertNoT07SecretLeak(t, "oauth first save", oauthFirst.Body.String(), "gh-secret-sentinel-111")
	oauthStaleFirst := perform(router, http.MethodPatch, "/api/admin/oauth/providers/github", map[string]any{
		"expected_version": 0, "client_id": "gh-cid-overwrite",
	}, headers)
	curVer, latest = decodeConflict409(t, oauthStaleFirst)
	if curVer != 1 || latest["client_id"] != "gh-cid-1" || latest["client_secret_set"] != true {
		t.Fatalf("oauth 409 mismatch: curVer=%d latest=%v", curVer, latest)
	}
	assertNoT07SecretLeak(t, "oauth 409", oauthStaleFirst.Body.String(), "gh-secret-sentinel-111")

	// 5) 全局策略 /api/admin/quota-settings：缺版 400、同版更新、并发 409。
	if res := perform(router, http.MethodPatch, "/api/admin/quota-settings", map[string]any{"storage_warn_percent": 75}, headers); res.Code != http.StatusBadRequest {
		t.Fatalf("quota missing version = %d, want 400", res.Code)
	}
	qA := perform(router, http.MethodPatch, "/api/admin/quota-settings", map[string]any{"expected_version": 1, "storage_warn_percent": 75}, headers)
	if qA.Code != http.StatusOK {
		t.Fatalf("quota A = %d %s", qA.Code, qA.Body.String())
	}
	qStale := perform(router, http.MethodPatch, "/api/admin/quota-settings", map[string]any{"expected_version": 1, "enable_user_onboarding": true}, headers)
	curVer, latest = decodeConflict409(t, qStale)
	if curVer != 2 || latest["storage_warn_percent"] != float64(75) || latest["enable_user_onboarding"] != false {
		t.Fatalf("quota 409 mismatch: curVer=%d latest=%v", curVer, latest)
	}

	// 6) 域名巡检配置 /api/admin/domain-check-settings：缺版 400、并发 409、且绝不覆盖后台刚刷新的 last_run_at / next_run_at。
	lastRun := time.Date(2026, 5, 1, 10, 0, 0, 0, time.UTC)
	nextRun := time.Date(2026, 5, 1, 10, 30, 0, 0, time.UTC)
	if _, err := jobs.EnsureDomainCheckSettings(db); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&models.DomainCheckSettings{}).Where("id = ?", 1).Updates(map[string]any{
		"last_run_at": &lastRun, "next_run_at": &nextRun,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if res := perform(router, http.MethodPatch, "/api/admin/domain-check-settings", map[string]any{"failure_threshold": 4}, headers); res.Code != http.StatusBadRequest {
		t.Fatalf("domain-check missing version = %d, want 400", res.Code)
	}
	dcA := perform(router, http.MethodPatch, "/api/admin/domain-check-settings", map[string]any{
		"expected_version": 1, "failure_threshold": 4, "interval_minutes": 15,
	}, headers)
	if dcA.Code != http.StatusOK {
		t.Fatalf("domain-check A = %d %s", dcA.Code, dcA.Body.String())
	}
	var dcStored models.DomainCheckSettings
	if err := db.First(&dcStored, 1).Error; err != nil {
		t.Fatal(err)
	}
	if dcStored.LastRunAt == nil || !dcStored.LastRunAt.Equal(lastRun) || dcStored.NextRunAt == nil || !dcStored.NextRunAt.Equal(nextRun) {
		t.Fatalf("domain-check patch clobbered background timestamps: last=%v next=%v", dcStored.LastRunAt, dcStored.NextRunAt)
	}
	dcStale := perform(router, http.MethodPatch, "/api/admin/domain-check-settings", map[string]any{
		"expected_version": 1, "recovery_threshold": 5,
	}, headers)
	curVer, latest = decodeConflict409(t, dcStale)
	if curVer != 2 || latest["failure_threshold"] != float64(4) || latest["recovery_threshold"] != float64(1) {
		t.Fatalf("domain-check 409 mismatch: curVer=%d latest=%v", curVer, latest)
	}
}

// TestT07IndependentSplitScopesSecretsAndHiddenWriters 验证：
// 1. billing-rules 与 payment-settings 独立版本并行不覆盖 + 拒绝跨页字段 + epay_key 留空不清空/显式 clear 才清空/零泄漏；
// 2. registration-settings 与 login-security 独立版本并行不覆盖 + 拒绝跨页字段 + smtp_password/turnstile_secret_key 脱敏铁律；
// 3. EmailDeliverySuccessCallback 回调不覆盖并发保存的 registration_rev/security_rev 或其他列；
// 4. 过渡兼容旧端点 billing-settings / login-settings 双版本透出与限定列条件更新。
func TestT07IndependentSplitScopesSecretsAndHiddenWriters(t *testing.T) {
	db := httpTestDB(t)
	h, router, headers := t07SettingsRouter(t, db)

	// --- A. 计费规则 vs 支付配置 ---
	// 跨页字段拒绝（400）
	if res := perform(router, http.MethodPatch, "/api/admin/billing-rules", map[string]any{
		"expected_version": 1, "epay_pid": "cross-page-blocked",
	}, headers); res.Code != http.StatusBadRequest {
		t.Fatalf("billing-rules accepted cross-page epay_pid: %d", res.Code)
	}
	if res := perform(router, http.MethodPatch, "/api/admin/payment-settings", map[string]any{
		"expected_version": 1, "domain_unit_cents": 999,
	}, headers); res.Code != http.StatusBadRequest {
		t.Fatalf("payment-settings accepted cross-page domain_unit_cents: %d", res.Code)
	}

	// 同读 v1，两独立范围先后保存均成功，互不覆盖对方列与版本。
	rulesRes := perform(router, http.MethodPatch, "/api/admin/billing-rules", map[string]any{
		"expected_version": 1, "domain_unit_cents": 120, "outlook_unit_cents": 250, "topup_cents": 1000,
	}, headers)
	if rulesRes.Code != http.StatusOK {
		t.Fatalf("patch billing-rules = %d %s", rulesRes.Code, rulesRes.Body.String())
	}
	epaySecret := "epay-super-secret-sentinel-777"
	payRes := perform(router, http.MethodPatch, "/api/admin/payment-settings", map[string]any{
		"expected_version": 1, "epay_gateway_url": "https://pay.example.test", "epay_pid": "pid-99",
		"epay_key": epaySecret, "epay_channel": "wepay", "manual_claim_note": "manual note",
	}, headers)
	if payRes.Code != http.StatusOK {
		t.Fatalf("patch payment-settings = %d %s", payRes.Code, payRes.Body.String())
	}
	var billingRow models.SystemBillingSettings
	if err := db.First(&billingRow, 1).Error; err != nil {
		t.Fatal(err)
	}
	if billingRow.PricingRev != 2 || billingRow.PaymentRev != 2 || billingRow.DomainUnitCents != 120 || billingRow.EpayPID != "pid-99" {
		t.Fatalf("split billing scopes clobbered each other: %+v", billingRow)
	}
	assertNoT07SecretLeak(t, "payment-settings PATCH", payRes.Body.String(), epaySecret, billingRow.EpayKey)

	// 409 冲突响应与 GET 均不得泄漏明文或密文。
	payStale := perform(router, http.MethodPatch, "/api/admin/payment-settings", map[string]any{
		"expected_version": 1, "epay_pid": "stale-pid",
	}, headers)
	curVer, latest := decodeConflict409(t, payStale)
	if curVer != 2 || latest["epay_key_set"] != true || latest["epay_pid"] != "pid-99" {
		t.Fatalf("payment-settings 409 mismatch: curVer=%d latest=%v", curVer, latest)
	}
	assertNoT07SecretLeak(t, "payment-settings 409", payStale.Body.String(), epaySecret, billingRow.EpayKey)

	// 留空 epay_key 不隐式清除；同时传值与 clear 报 400；显式 clear_epay_key=true 才清空。
	keepSecret := perform(router, http.MethodPatch, "/api/admin/payment-settings", map[string]any{
		"expected_version": 2, "epay_key": "", "manual_claim_note": "updated note",
	}, headers)
	if keepSecret.Code != http.StatusOK || decodeEnvelope(t, keepSecret.Body.Bytes())["epay_key_set"] != true {
		t.Fatalf("blank epay_key cleared secret: %d %s", keepSecret.Code, keepSecret.Body.String())
	}
	if badBoth := perform(router, http.MethodPatch, "/api/admin/payment-settings", map[string]any{
		"expected_version": 3, "epay_key": "new-val", "clear_epay_key": true,
	}, headers); badBoth.Code != http.StatusBadRequest {
		t.Fatalf("set+clear epay_key = %d, want 400", badBoth.Code)
	}
	clearSecret := perform(router, http.MethodPatch, "/api/admin/payment-settings", map[string]any{
		"expected_version": 3, "clear_epay_key": true,
	}, headers)
	if clearSecret.Code != http.StatusOK || decodeEnvelope(t, clearSecret.Body.Bytes())["epay_key_set"] != false {
		t.Fatalf("clear_epay_key failed: %d %s", clearSecret.Code, clearSecret.Body.String())
	}

	// --- B. 注册发信 vs 登录安全 + EmailDeliverySuccessCallback ---
	if res := perform(router, http.MethodPatch, "/api/admin/registration-settings", map[string]any{
		"expected_version": 1, "turnstile_enabled": true,
	}, headers); res.Code != http.StatusBadRequest {
		t.Fatalf("registration-settings accepted cross-page turnstile_enabled: %d", res.Code)
	}
	if res := perform(router, http.MethodPatch, "/api/admin/login-security", map[string]any{
		"expected_version": 1, "registration_open": true,
	}, headers); res.Code != http.StatusBadRequest {
		t.Fatalf("login-security accepted cross-page registration_open: %d", res.Code)
	}

	smtpPass := "smtp-secret-sentinel-888"
	tsSecret := "turnstile-secret-sentinel-999"

	// 未通过测试发信前禁止启用邮箱注册。
	blockedEmailReg := perform(router, http.MethodPatch, "/api/admin/registration-settings", map[string]any{
		"expected_version":           1,
		"registration_open":          true,
		"email_registration_enabled": true,
		"email_verification_mode":    models.EmailVerificationModeSMTP,
		"smtp_host":                  "smtp.example.test",
		"smtp_port":                  587,
		"smtp_password":              smtpPass,
		"smtp_from_email":            "noreply@example.test",
	}, headers)
	if blockedEmailReg.Code != http.StatusBadRequest {
		t.Fatalf("enabling email registration before test = %d, want 400", blockedEmailReg.Code)
	}

	// 独立保存注册设置（先不开启邮箱注册）与登录安全设置（同基于 v1 并行互不覆盖）。
	regRes := perform(router, http.MethodPatch, "/api/admin/registration-settings", map[string]any{
		"expected_version":        1,
		"registration_open":       true,
		"email_verification_mode": models.EmailVerificationModeSMTP,
		"smtp_host":               "smtp.example.test",
		"smtp_port":               587,
		"smtp_username":           "mailer",
		"smtp_password":           smtpPass,
		"smtp_from_email":         "noreply@example.test",
	}, headers)
	if regRes.Code != http.StatusOK {
		t.Fatalf("patch registration-settings = %d %s", regRes.Code, regRes.Body.String())
	}
	secRes := perform(router, http.MethodPatch, "/api/admin/login-security", map[string]any{
		"expected_version":     1,
		"turnstile_enabled":    true,
		"turnstile_site_key":   "ts-site-key",
		"turnstile_secret_key": tsSecret,
		"passkey_enabled":      true,
	}, headers)
	if secRes.Code != http.StatusOK {
		t.Fatalf("patch login-security = %d %s", secRes.Code, secRes.Body.String())
	}
	var loginRow models.LoginSettings
	if err := db.First(&loginRow, 1).Error; err != nil {
		t.Fatal(err)
	}
	if loginRow.RegistrationRev != 2 || loginRow.SecurityRev != 2 || !loginRow.RegistrationOpen || !loginRow.PasskeyEnabled || !loginRow.TurnstileEnabled {
		t.Fatalf("split login scopes clobbered each other: %+v", loginRow)
	}
	assertNoT07SecretLeak(t, "registration-settings PATCH", regRes.Body.String(), smtpPass, loginRow.SMTPPassword, tsSecret, loginRow.TurnstileSecretKey)
	assertNoT07SecretLeak(t, "login-security PATCH", secRes.Body.String(), smtpPass, loginRow.SMTPPassword, tsSecret, loginRow.TurnstileSecretKey)

	// 留空密钥不清空、409 冲突零泄漏。
	keepReg := perform(router, http.MethodPatch, "/api/admin/registration-settings", map[string]any{
		"expected_version": 2, "smtp_password": "", "smtp_from_name": "JoveMail",
	}, headers)
	if keepReg.Code != http.StatusOK || decodeEnvelope(t, keepReg.Body.Bytes())["smtp_password_set"] != true {
		t.Fatalf("blank smtp_password cleared secret: %d %s", keepReg.Code, keepReg.Body.String())
	}
	regStale := perform(router, http.MethodPatch, "/api/admin/registration-settings", map[string]any{
		"expected_version": 2, "smtp_from_name": "Stale",
	}, headers)
	curVer, latest = decodeConflict409(t, regStale)
	if curVer != 3 || latest["smtp_from_name"] != "JoveMail" || latest["smtp_password_set"] != true {
		t.Fatalf("registration-settings 409 mismatch: curVer=%d latest=%v", curVer, latest)
	}
	assertNoT07SecretLeak(t, "registration-settings 409", regStale.Body.String(), smtpPass, loginRow.SMTPPassword)

	// 触发 EmailDeliverySuccessCallback，验证仅更新回执 3 列，不覆盖已保存的 registration_rev / security_rev / passkey_enabled。
	testedAt := time.Date(2026, 5, 2, 8, 0, 0, 0, time.UTC)
	cb := EmailDeliverySuccessCallback(h.Config)
	fingerprint := loginEmailSettingsFingerprint(h.Config, h.decryptLoginSettings(&loginRow))
	if err := cb(context.Background(), db, models.EmailDelivery{
		Purpose:      models.EmailDeliveryPurposeLoginSettingsTest,
		Recipient:    "verify@example.test",
		SettingsHash: fingerprint,
	}, testedAt); err != nil {
		t.Fatalf("EmailDeliverySuccessCallback failed: %v", err)
	}
	var afterCB models.LoginSettings
	if err := db.First(&afterCB, 1).Error; err != nil {
		t.Fatal(err)
	}
	if afterCB.RegistrationRev != 3 || afterCB.SecurityRev != 2 || !afterCB.PasskeyEnabled || afterCB.EmailDeliveryTestRecipient != "verify@example.test" {
		t.Fatalf("EmailDeliverySuccessCallback clobbered login settings: %+v", afterCB)
	}

	// 测试发信端点不发布草稿、不递增版本。
	sender := noopMailer{}
	h.Mailer = sender
	h.EmailWorker = emaildelivery.NewWorker(db, sender)
	h.EmailWorker.OnSuccess = EmailDeliverySuccessCallback(h.Config)
	testMailRes := perform(router, http.MethodPost, "/api/admin/registration-settings/test-email", map[string]any{
		"recipient": "owner@example.test",
		"settings": map[string]any{
			"email_verification_mode": models.EmailVerificationModeSMTP,
			"smtp_host":               "draft-smtp.example.test",
			"smtp_port":               587,
			"smtp_from_email":         "draft@example.test",
		},
	}, headers)
	if testMailRes.Code != http.StatusOK {
		t.Fatalf("registration test-email = %d %s", testMailRes.Code, testMailRes.Body.String())
	}
	var afterTestMail models.LoginSettings
	if err := db.First(&afterTestMail, 1).Error; err != nil {
		t.Fatal(err)
	}
	if afterTestMail.SMTPHost != "smtp.example.test" || afterTestMail.RegistrationRev != 3 || afterTestMail.SecurityRev != 2 {
		t.Fatalf("test-email published draft or mutated version: %+v", afterTestMail)
	}

	// 显式清空 Turnstile 密钥（需先关闭 Turnstile）。
	clearTS := perform(router, http.MethodPatch, "/api/admin/login-security", map[string]any{
		"expected_version": 2, "turnstile_enabled": false, "clear_turnstile_secret_key": true,
	}, headers)
	if clearTS.Code != http.StatusOK || decodeEnvelope(t, clearTS.Body.Bytes())["turnstile_secret_key_set"] != false {
		t.Fatalf("clear_turnstile_secret_key failed: %d %s", clearTS.Code, clearTS.Body.String())
	}

	// --- C. 旧混写端点过渡兼容：透出双版本、支持条件校验且不覆盖未触达分组 ---
	legacyBillingGet := perform(router, http.MethodGet, "/api/admin/billing-settings", nil, headers)
	if legacyBillingGet.Code != http.StatusOK {
		t.Fatalf("legacy billing-settings GET = %d %s", legacyBillingGet.Code, legacyBillingGet.Body.String())
	}
	legacyBillingData := decodeEnvelope(t, legacyBillingGet.Body.Bytes())
	if legacyBillingData["pricing_version"] != float64(2) || legacyBillingData["payment_version"] != float64(4) {
		t.Fatalf("legacy billing-settings dual versions = %v", legacyBillingData)
	}
	legacyStale := perform(router, http.MethodPatch, "/api/admin/billing-settings", map[string]any{
		"expected_pricing_version": 1, "topup_cents": 2000,
	}, headers)
	decodeConflict409(t, legacyStale)
}

// TestT07WhitelistConfigHistoryRestoreAndRollback 验证白名单三类（奖励、渠道、套餐）历史读取、
// 差异计算、载入草稿不改变线上版本、以当前基线保存生成新版本、并发冲突阻断、事务全回滚以及白名单外 404。
func TestT07WhitelistConfigHistoryRestoreAndRollback(t *testing.T) {
	db := httpTestDB(t)
	_, router, headers := t07SettingsRouter(t, db)

	machineV1 := `{"base_cents":100,"base_api_calls":50,"base_draws":1,"levels":[{"name":"junior","days":0,"factor_bps":10000}],"prizes":[{"id":"p1","kind":"empty","weight":1}]}`
	machineV2 := `{"base_cents":250,"base_api_calls":50,"base_draws":2,"levels":[{"name":"junior","days":0,"factor_bps":10000}],"prizes":[{"id":"p1","kind":"empty","weight":1}]}`

	// 1) 奖励配置 v1 -> v2 -> v3。
	saveDonate := func(expectedVer int64, minStay, commit int, machine string, restoredFrom *int64) *httptest.ResponseRecorder {
		body := map[string]any{
			"expected_version": expectedVer,
			"min_stay_days":    minStay,
			"commitment_days":  commit,
			"repair_days":      7,
			"violation_days":   90,
			"exit_limit":       3,
			"machine_json":     machine,
		}
		if restoredFrom != nil {
			body["restored_from_version"] = *restoredFrom
		}
		return perform(router, http.MethodPut, "/api/admin/donate-rewards/settings", body, headers)
	}
	if res := saveDonate(1, 7, 30, machineV1, nil); res.Code != http.StatusOK {
		t.Fatalf("donate v1->v2 = %d %s", res.Code, res.Body.String())
	}
	if res := saveDonate(2, 14, 60, machineV2, nil); res.Code != http.StatusOK {
		t.Fatalf("donate v2->v3 = %d %s", res.Code, res.Body.String())
	}

	// 读取历史列表与 v1 快照：只读不改变线上 v3。
	histList := perform(router, http.MethodGet, "/api/admin/donate-rewards/settings/history", nil, headers)
	if histList.Code != http.StatusOK {
		t.Fatalf("donate history list = %d %s", histList.Code, histList.Body.String())
	}
	var listPayload testEnvelope[struct {
		Items []configHistorySummaryDTO `json:"items"`
	}]
	if err := json.Unmarshal(histList.Body.Bytes(), &listPayload); err != nil {
		t.Fatal(err)
	}
	if len(listPayload.Data.Items) != 3 || listPayload.Data.Items[0].Version != 3 || listPayload.Data.Items[2].Version != 1 {
		t.Fatalf("donate history versions = %+v, want [3,2,1]", listPayload.Data.Items)
	}
	if listPayload.Data.Items[0].ChangeCount == 0 || listPayload.Data.Items[0].ActorEmail != "admin@example.com" {
		t.Fatalf("v3 history summary missing diff/actor: %+v", listPayload.Data.Items[0])
	}

	histV1 := perform(router, http.MethodGet, "/api/admin/donate-rewards/settings/history/1", nil, headers)
	if histV1.Code != http.StatusOK {
		t.Fatalf("donate history v1 = %d %s", histV1.Code, histV1.Body.String())
	}
	// 线上仍保持 v3。
	curOnlineRes := perform(router, http.MethodGet, "/api/admin/donate-rewards/settings", nil, headers)
	if curOnlineRes.Code != http.StatusOK {
		t.Fatalf("donate settings GET = %d %s", curOnlineRes.Code, curOnlineRes.Body.String())
	}
	curOnline := decodeEnvelope(t, curOnlineRes.Body.Bytes())
	if curOnline["version"] != float64(3) || curOnline["commitment_days"] != float64(60) {
		t.Fatalf("reading history mutated live donate settings: %v", curOnline)
	}
	if _, hasRevision := curOnline["revision"]; hasRevision {
		t.Fatalf("admin donate settings leaked raw revision field: %v", curOnline)
	}

	// 模拟恢复 v2 快照到草稿，以当前基线 expected_version=3 + restored_from_version=2 保存 -> 生成 v4。
	fromV2 := int64(2)
	restoredV4 := saveDonate(3, 7, 30, machineV1, &fromV2)
	if restoredV4.Code != http.StatusOK {
		t.Fatalf("restore donate v2->v4 = %d %s", restoredV4.Code, restoredV4.Body.String())
	}
	if decodeEnvelope(t, restoredV4.Body.Bytes())["version"] != float64(4) {
		t.Fatalf("restored donate version != 4: %s", restoredV4.Body.String())
	}
	histV4 := perform(router, http.MethodGet, "/api/admin/donate-rewards/settings/history/4", nil, headers)
	if histV4.Code != http.StatusOK {
		t.Fatalf("donate history v4 = %d %s", histV4.Code, histV4.Body.String())
	}
	var v4Detail testEnvelope[configHistoryDetailDTO]
	if err := json.Unmarshal(histV4.Body.Bytes(), &v4Detail); err != nil {
		t.Fatal(err)
	}
	if v4Detail.Data.RestoredFromVersion == nil || *v4Detail.Data.RestoredFromVersion != 2 {
		t.Fatalf("v4 restored_from_version = %v, want 2", v4Detail.Data.RestoredFromVersion)
	}
	// 若别窗仍以旧基线 expected_version=3 提交恢复草稿，则必须 409 拒绝。
	staleRestore := saveDonate(3, 7, 30, machineV1, &fromV2)
	curVer, _ := decodeConflict409(t, staleRestore)
	if curVer != 4 {
		t.Fatalf("stale restore current_version = %d, want 4", curVer)
	}

	// 2) 邮箱渠道历史 + 写历史失败整笔事务回滚（无孤立历史行，主表不变）。
	if res := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"expected_version": 1, "domain_buy_max": 35,
	}, headers); res.Code != http.StatusOK {
		t.Fatalf("mail-planes v1->v2 = %d %s", res.Code, res.Body.String())
	}
	mpHist := perform(router, http.MethodGet, "/api/admin/mail-planes/history/2", nil, headers)
	if mpHist.Code != http.StatusOK || !strings.Contains(mpHist.Body.String(), `"domain_buy_max"`) {
		t.Fatalf("mail-planes history v2 = %d %s", mpHist.Code, mpHist.Body.String())
	}
	// 注入写历史表失败，验证事务原子回滚。
	const failHistCB = "test:fail_mail_planes_history_create"
	if err := db.Callback().Create().Before("gorm:create").Register(failHistCB, func(tx *gorm.DB) {
		if tx.Statement != nil && tx.Statement.Table == "settings_config_histories" {
			tx.AddError(errors.New("injected history insert failure"))
		}
	}); err != nil {
		t.Fatal(err)
	}
	failedMP := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"expected_version": 2, "domain_buy_max": 99,
	}, headers)
	_ = db.Callback().Create().Remove(failHistCB)
	if failedMP.Code != http.StatusInternalServerError {
		t.Fatalf("injected history failure status = %d, want 500", failedMP.Code)
	}
	var mpAfterFail models.SystemMailPlaneSettings
	if err := db.First(&mpAfterFail, 1).Error; err != nil {
		t.Fatal(err)
	}
	if mpAfterFail.Revision != 2 || mpAfterFail.DomainBuyMax != 35 {
		t.Fatalf("mail-planes did not roll back on history failure: %+v", mpAfterFail)
	}

	// 3) 单套餐历史 + 注入失败全回滚。
	createdPlanRes := perform(router, http.MethodPost, "/api/admin/plans", map[string]any{
		"code": "hist_plan", "name": "Hist Plan", "price_monthly_cents": 1000, "quota_json": `{"mailboxes_total":10}`,
	}, headers)
	if createdPlanRes.Code != http.StatusOK {
		t.Fatalf("create hist_plan = %d %s", createdPlanRes.Code, createdPlanRes.Body.String())
	}
	planID := uint(decodeEnvelope(t, createdPlanRes.Body.Bytes())["id"].(float64))
	if res := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", planID), map[string]any{
		"expected_version": 1, "price_monthly_cents": 2000,
	}, headers); res.Code != http.StatusOK {
		t.Fatalf("patch hist_plan v1->v2 = %d %s", res.Code, res.Body.String())
	}
	planHist := perform(router, http.MethodGet, fmt.Sprintf("/api/admin/plans/%d/history", planID), nil, headers)
	if planHist.Code != http.StatusOK {
		t.Fatalf("plan history list = %d %s", planHist.Code, planHist.Body.String())
	}
	var planListPayload testEnvelope[struct {
		Items []configHistorySummaryDTO `json:"items"`
	}]
	if err := json.Unmarshal(planHist.Body.Bytes(), &planListPayload); err != nil {
		t.Fatal(err)
	}
	if len(planListPayload.Data.Items) != 2 || planListPayload.Data.Items[0].Version != 2 || planListPayload.Data.Items[1].Version != 1 {
		t.Fatalf("plan history items = %+v", planListPayload.Data.Items)
	}
	planHistV2 := perform(router, http.MethodGet, fmt.Sprintf("/api/admin/plans/%d/history/2", planID), nil, headers)
	if planHistV2.Code != http.StatusOK || !strings.Contains(planHistV2.Body.String(), `"price_monthly_cents"`) {
		t.Fatalf("plan history v2 = %d %s", planHistV2.Code, planHistV2.Body.String())
	}
	// 注入 plan_config_history 写入失败，验证 plans 事务回滚。
	const failPlanHistCB = "test:fail_plan_history_create"
	if err := db.Callback().Create().Before("gorm:create").Register(failPlanHistCB, func(tx *gorm.DB) {
		if tx.Statement != nil && tx.Statement.Table == "plan_config_history" {
			tx.AddError(errors.New("injected plan history insert failure"))
		}
	}); err != nil {
		t.Fatal(err)
	}
	failedPlan := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", planID), map[string]any{
		"expected_version": 2, "price_monthly_cents": 8888,
	}, headers)
	_ = db.Callback().Create().Remove(failPlanHistCB)
	if failedPlan.Code != http.StatusInternalServerError {
		t.Fatalf("injected plan history failure status = %d, want 500", failedPlan.Code)
	}
	var planAfterFail models.Plan
	if err := db.First(&planAfterFail, planID).Error; err != nil {
		t.Fatal(err)
	}
	if planAfterFail.ConfigRev != 2 || planAfterFail.PriceMonthlyCents != 2000 {
		t.Fatalf("plan did not roll back on history failure: %+v", planAfterFail)
	}

	// 4) 白名单之外的设置严禁提供历史接口（一律 404）。
	for _, nonWhitelistPath := range []string{
		"/api/admin/billing-rules/history",
		"/api/admin/payment-settings/history",
		"/api/admin/registration-settings/history",
		"/api/admin/login-security/history",
		"/api/admin/quota-settings/history",
		"/api/admin/domain-check-settings/history",
		"/api/admin/oauth/providers/github/history",
		"/api/admin/billing-settings/history",
		"/api/admin/login-settings/history",
	} {
		res := perform(router, http.MethodGet, nonWhitelistPath, nil, headers)
		if res.Code != http.StatusNotFound {
			t.Fatalf("non-whitelist history endpoint %s = %d, want 404", nonWhitelistPath, res.Code)
		}
	}
	// 同步校验 DB 层也禁止非白名单写入。
	if err := appdb.RecordSettingsHistory(db, models.SettingsConfigHistory{
		Scope: "billing_rules", ObjectID: 1, Version: 1, SafeSnapshot: `{}`, SavedAt: time.Now().UTC(),
	}); err == nil {
		t.Fatal("expected non-whitelist scope error")
	}
}

// TestT07BoundaryMatrixSecretsRestoreAndLegacyPartialVersions 覆盖 Review 1 全部正反边界：
// 1. 拆分四范围缺版/<=0 返 400、OAuth 负版本返 400、billing-rules/login-security 409；
// 2. 全部密钥（smtp_password/turnstile_secret_key/client_secret）留空保留、设值+清空返 400、显式 clear_* 清空；
// 3. mail-planes 与 plans/:id 的 restored_from_version 合法恢复与非法值（0/不存在/>expected_version）返 400；
// 4. 旧过渡端点 billing-settings / login-settings 的分项漏传 400、no-op 过期 409 与互不覆盖；
// 5. DomainCheckSettings revision=0 兼容回填升级、OAuth 环境变量默认密钥无法加密时返 503。
func TestT07BoundaryMatrixSecretsRestoreAndLegacyPartialVersions(t *testing.T) {
	db := httpTestDB(t)
	h, router, headers := t07SettingsRouter(t, db)

	// 1) 拆分 4 范围缺 expected_version / <=0 均返 400。
	splitEndpoints := []struct {
		name  string
		path  string
		field string
		val   any
	}{
		{"billing-rules", "/api/admin/billing-rules", "topup_cents", 100},
		{"payment-settings", "/api/admin/payment-settings", "manual_claim_note", "n"},
		{"registration-settings", "/api/admin/registration-settings", "registration_open", true},
		{"login-security", "/api/admin/login-security", "passkey_enabled", true},
	}
	for _, ep := range splitEndpoints {
		for _, verCase := range []struct {
			label string
			body  map[string]any
		}{
			{"missing", map[string]any{ep.field: ep.val}},
			{"zero", map[string]any{"expected_version": 0, ep.field: ep.val}},
			{"negative", map[string]any{"expected_version": -1, ep.field: ep.val}},
		} {
			res := perform(router, http.MethodPatch, ep.path, verCase.body, headers)
			if res.Code != http.StatusBadRequest {
				t.Fatalf("%s (%s) = %d, want 400: %s", ep.name, verCase.label, res.Code, res.Body.String())
			}
		}
	}
	if res := perform(router, http.MethodPatch, "/api/admin/oauth/providers/github", map[string]any{
		"expected_version": -1, "client_id": "bad",
	}, headers); res.Code != http.StatusBadRequest {
		t.Fatalf("oauth expected_version=-1 = %d, want 400", res.Code)
	}

	// 2) billing-rules 与 login-security 409 VERSION_CONFLICT。
	if res := perform(router, http.MethodPatch, "/api/admin/billing-rules", map[string]any{
		"expected_version": 1, "topup_cents": 500,
	}, headers); res.Code != http.StatusOK {
		t.Fatalf("billing-rules v1->v2 = %d %s", res.Code, res.Body.String())
	}
	brConflict := perform(router, http.MethodPatch, "/api/admin/billing-rules", map[string]any{
		"expected_version": 1, "topup_cents": 999,
	}, headers)
	curVer, latest := decodeConflict409(t, brConflict)
	if curVer != 2 || latest["topup_cents"] != float64(500) {
		t.Fatalf("billing-rules 409 mismatch: curVer=%d latest=%v", curVer, latest)
	}

	const tsSecret = "ts-sentinel-matrix-777"
	if res := perform(router, http.MethodPatch, "/api/admin/login-security", map[string]any{
		"expected_version": 1, "turnstile_enabled": true, "turnstile_site_key": "site-1", "turnstile_secret_key": tsSecret,
	}, headers); res.Code != http.StatusOK {
		t.Fatalf("login-security v1->v2 = %d %s", res.Code, res.Body.String())
	}
	lsConflict := perform(router, http.MethodPatch, "/api/admin/login-security", map[string]any{
		"expected_version": 1, "passkey_enabled": true,
	}, headers)
	curVer, latest = decodeConflict409(t, lsConflict)
	if curVer != 2 || latest["turnstile_secret_key_set"] != true {
		t.Fatalf("login-security 409 mismatch: curVer=%d latest=%v", curVer, latest)
	}
	assertNoT07SecretLeak(t, "login-security 409", lsConflict.Body.String(), tsSecret)

	// 3) 密钥矩阵：turnstile_secret_key / smtp_password / client_secret 留空不清空、设值+清空返 400、显式 clear_* 清空。
	if res := perform(router, http.MethodPatch, "/api/admin/login-security", map[string]any{
		"expected_version": 2, "turnstile_secret_key": "", "passkey_enabled": true,
	}, headers); res.Code != http.StatusOK || decodeEnvelope(t, res.Body.Bytes())["turnstile_secret_key_set"] != true {
		t.Fatalf("blank turnstile_secret_key cleared secret: %d %s", res.Code, res.Body.String())
	}
	if res := perform(router, http.MethodPatch, "/api/admin/login-security", map[string]any{
		"expected_version": 3, "turnstile_secret_key": "new", "clear_turnstile_secret_key": true,
	}, headers); res.Code != http.StatusBadRequest {
		t.Fatalf("turnstile set+clear = %d, want 400", res.Code)
	}

	const smtpSecret = "smtp-sentinel-matrix-555"
	if res := perform(router, http.MethodPatch, "/api/admin/registration-settings", map[string]any{
		"expected_version": 1, "smtp_password": smtpSecret,
	}, headers); res.Code != http.StatusOK {
		t.Fatalf("set smtp_password = %d %s", res.Code, res.Body.String())
	}
	if res := perform(router, http.MethodPatch, "/api/admin/registration-settings", map[string]any{
		"expected_version": 2, "smtp_password": "new", "clear_smtp_password": true,
	}, headers); res.Code != http.StatusBadRequest {
		t.Fatalf("smtp set+clear = %d, want 400", res.Code)
	}
	if res := perform(router, http.MethodPatch, "/api/admin/registration-settings", map[string]any{
		"expected_version": 2, "clear_smtp_password": true,
	}, headers); res.Code != http.StatusOK || decodeEnvelope(t, res.Body.Bytes())["smtp_password_set"] != false {
		t.Fatalf("clear_smtp_password failed: %d %s", res.Code, res.Body.String())
	}

	const oauthSecret = "oauth-sentinel-matrix-333"
	if res := perform(router, http.MethodPatch, "/api/admin/oauth/providers/github", map[string]any{
		"expected_version": 0, "client_id": "gh-m1", "client_secret": oauthSecret, "enabled": true,
	}, headers); res.Code != http.StatusOK {
		t.Fatalf("oauth init = %d %s", res.Code, res.Body.String())
	}
	if res := perform(router, http.MethodPatch, "/api/admin/oauth/providers/github", map[string]any{
		"expected_version": 1, "client_secret": "", "client_id": "gh-m2",
	}, headers); res.Code != http.StatusOK || decodeEnvelope(t, res.Body.Bytes())["client_secret_set"] != true {
		t.Fatalf("blank client_secret cleared secret: %d %s", res.Code, res.Body.String())
	}
	if res := perform(router, http.MethodPatch, "/api/admin/oauth/providers/github", map[string]any{
		"expected_version": 2, "client_secret": "new", "clear_client_secret": true,
	}, headers); res.Code != http.StatusBadRequest {
		t.Fatalf("oauth set+clear = %d, want 400", res.Code)
	}
	if res := perform(router, http.MethodPatch, "/api/admin/oauth/providers/github", map[string]any{
		"expected_version": 2, "enabled": false, "clear_client_secret": true,
	}, headers); res.Code != http.StatusOK || decodeEnvelope(t, res.Body.Bytes())["client_secret_set"] != false {
		t.Fatalf("clear_client_secret failed: %d %s", res.Code, res.Body.String())
	}

	// 4) mail-planes 与 plans/:id 的 restored_from_version 合法恢复与非法来源（0 / 不存在 / > expected_version）返 400。
	if res := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"expected_version": 1, "domain_buy_max": 30,
	}, headers); res.Code != http.StatusOK {
		t.Fatalf("mail-planes v1->v2 = %d %s", res.Code, res.Body.String())
	}
	for _, badRestore := range []int64{0, 99, 5} {
		if res := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
			"expected_version": 2, "restored_from_version": badRestore, "domain_buy_max": 20,
		}, headers); res.Code != http.StatusBadRequest {
			t.Fatalf("mail-planes bad restored_from_version=%d -> %d, want 400", badRestore, res.Code)
		}
	}
	if res := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"expected_version": 2, "restored_from_version": 1, "domain_buy_max": 20,
	}, headers); res.Code != http.StatusOK {
		t.Fatalf("mail-planes restore v1->v3 = %d %s", res.Code, res.Body.String())
	}
	mpHistV3 := perform(router, http.MethodGet, "/api/admin/mail-planes/history/3", nil, headers)
	if mpHistV3.Code != http.StatusOK || !strings.Contains(mpHistV3.Body.String(), `"restored_from_version":1`) {
		t.Fatalf("mail-planes v3 restored_from_version missing: %d %s", mpHistV3.Code, mpHistV3.Body.String())
	}

	createdPlan := perform(router, http.MethodPost, "/api/admin/plans", map[string]any{
		"code": "restore_plan", "name": "Restore Plan", "price_monthly_cents": 1000, "quota_json": `{"mailboxes_total":10}`,
	}, headers)
	if createdPlan.Code != http.StatusOK {
		t.Fatalf("create restore_plan = %d %s", createdPlan.Code, createdPlan.Body.String())
	}
	planID := uint(decodeEnvelope(t, createdPlan.Body.Bytes())["id"].(float64))
	if res := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", planID), map[string]any{
		"expected_version": 1, "price_monthly_cents": 1800,
	}, headers); res.Code != http.StatusOK {
		t.Fatalf("plan v1->v2 = %d %s", res.Code, res.Body.String())
	}
	for _, badRestore := range []int64{0, 99, 5} {
		if res := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", planID), map[string]any{
			"expected_version": 2, "restored_from_version": badRestore, "price_monthly_cents": 1000,
		}, headers); res.Code != http.StatusBadRequest {
			t.Fatalf("plan bad restored_from_version=%d -> %d, want 400", badRestore, res.Code)
		}
	}
	if res := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", planID), map[string]any{
		"expected_version": 2, "restored_from_version": 1, "price_monthly_cents": 1000,
	}, headers); res.Code != http.StatusOK {
		t.Fatalf("plan restore v1->v3 = %d %s", res.Code, res.Body.String())
	}
	planHistV3 := perform(router, http.MethodGet, fmt.Sprintf("/api/admin/plans/%d/history/3", planID), nil, headers)
	if planHistV3.Code != http.StatusOK || !strings.Contains(planHistV3.Body.String(), `"restored_from_version":1`) {
		t.Fatalf("plan v3 restored_from_version missing: %d %s", planHistV3.Code, planHistV3.Body.String())
	}

	// 5) 旧过渡端点 billing-settings / login-settings：部分版本漏传 400、no-op 过期 409、单组不覆盖另一组。
	if res := perform(router, http.MethodPatch, "/api/admin/billing-settings", map[string]any{
		"expected_pricing_version": 2, "topup_cents": 600, "manual_claim_note": "missing-pay-ver",
	}, headers); res.Code != http.StatusBadRequest {
		t.Fatalf("legacy billing-settings partial version = %d, want 400: %s", res.Code, res.Body.String())
	}
	decodeConflict409(t, perform(router, http.MethodPatch, "/api/admin/billing-settings", map[string]any{
		"expected_version": 1,
	}, headers))

	legacyLoginGet := perform(router, http.MethodGet, "/api/admin/login-settings", nil, headers)
	if legacyLoginGet.Code != http.StatusOK {
		t.Fatalf("legacy login-settings GET = %d %s", legacyLoginGet.Code, legacyLoginGet.Body.String())
	}
	llData := decodeEnvelope(t, legacyLoginGet.Body.Bytes())
	if llData["registration_version"] != float64(3) || llData["security_version"] != float64(3) {
		t.Fatalf("legacy login-settings versions = %v", llData)
	}
	if res := perform(router, http.MethodPatch, "/api/admin/login-settings", map[string]any{
		"expected_registration_version": 3, "registration_open": false, "passkey_enabled": false,
	}, headers); res.Code != http.StatusBadRequest {
		t.Fatalf("legacy login-settings partial version = %d, want 400: %s", res.Code, res.Body.String())
	}
	decodeConflict409(t, perform(router, http.MethodPatch, "/api/admin/login-settings", map[string]any{
		"expected_version": 1,
	}, headers))
	decodeConflict409(t, perform(router, http.MethodPatch, "/api/admin/login-settings", map[string]any{
		"expected_registration_version": 2, "registration_open": true,
	}, headers))
	if res := perform(router, http.MethodPatch, "/api/admin/login-settings", map[string]any{
		"expected_registration_version": 3, "registration_open": true, "smtp_from_name": "LegacyReg",
	}, headers); res.Code != http.StatusOK {
		t.Fatalf("legacy login-settings single-group patch = %d %s", res.Code, res.Body.String())
	}
	afterLegacyLogin := decodeEnvelope(t, perform(router, http.MethodGet, "/api/admin/login-settings", nil, headers).Body.Bytes())
	if afterLegacyLogin["registration_version"] != float64(4) || afterLegacyLogin["security_version"] != float64(3) || afterLegacyLogin["passkey_enabled"] != true {
		t.Fatalf("legacy login-settings clobbered security group: %v", afterLegacyLogin)
	}

	// 6) DomainCheckSettings 异常 revision=0 行兼容 expected_version=1 推进至 2。
	if _, err := jobs.EnsureDomainCheckSettings(db); err != nil {
		t.Fatal(err)
	}
	if err := db.Exec("UPDATE domain_check_settings SET revision = 0 WHERE id = 1").Error; err != nil {
		t.Fatal(err)
	}
	if res := perform(router, http.MethodPatch, "/api/admin/domain-check-settings", map[string]any{
		"expected_version": 1, "interval_minutes": 25,
	}, headers); res.Code != http.StatusOK || decodeEnvelope(t, res.Body.Bytes())["version"] != float64(2) {
		t.Fatalf("domain-check-settings revision=0 recovery failed: %d %s", res.Code, res.Body.String())
	}

	// 7) OAuth 首次落库带环境变量默认密钥且密钥加密器不可用时必须返回 503，绝不静默丢密钥。
	h.Config.LinuxDoOAuth.ClientID = "env-ld-id"
	h.Config.LinuxDoOAuth.ClientSecret = "env-ld-secret"
	h.Secrets = nil
	if res := perform(router, http.MethodPatch, "/api/admin/oauth/providers/linuxdo", map[string]any{
		"expected_version": 0, "enabled": true,
	}, headers); res.Code != http.StatusServiceUnavailable {
		t.Fatalf("oauth env secret seal unavailable = %d, want 503: %s", res.Code, res.Body.String())
	}
}

// TestT07GeneratedInternalClientAgainstRealHandler 落实 T07/implement.md 第 5 项：
// 启动真实 httptest.NewServer(router) + 真实 SQLite + 真实 Root 登录会话，
// 使用前端 openapi-typescript 生成的 internalOpenapiClient 直连真实 Go 处理器验证：
// expected_version 同版成功、省略键/0 返 400、陈旧返 409 VERSION_CONFLICT、底层 revision 不泄漏及历史 diff。
func TestT07GeneratedInternalClientAgainstRealHandler(t *testing.T) {
	nodePath, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not available; skipping generated internalOpenapiClient live handler test")
	}
	webDir, err := filepath.Abs(filepath.Join("..", "..", "web"))
	if err != nil {
		t.Fatal(err)
	}
	vitestBin := filepath.Join(webDir, "node_modules", "vitest", "vitest.mjs")
	if _, statErr := os.Stat(vitestBin); statErr != nil {
		t.Skipf("vitest not installed at %s; skipping live handler test", vitestBin)
	}

	db := httpTestDB(t)
	h, _, headers := t07SettingsRouter(t, db)
	// httptest.NewServer 并发服务请求，直接挂载 NewRouter(h) 避免重置 h.RateLimiter 引发 -race 竞争。
	srv := httptest.NewServer(NewRouter(h))
	defer srv.Close()

	cmd := exec.CommandContext(
		t.Context(),
		nodePath,
		vitestBin,
		"run",
		"src/lib/openapiClient.test.ts",
		"-t",
		"real Go handler",
	)
	cmd.Dir = webDir
	cmd.Env = append(
		os.Environ(),
		"JOVEMAIL_LIVE_API_BASE="+srv.URL,
		"JOVEMAIL_LIVE_COOKIE="+headers["Cookie"],
		"JOVEMAIL_LIVE_ORIGIN="+srv.URL,
	)
	out, runErr := cmd.CombinedOutput()
	if runErr != nil {
		t.Fatalf("generated internalOpenapiClient real Go handler test failed: %v\n%s", runErr, string(out))
	}
}
