package httpapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

// Batch 3 数量维度执法测试：每维度覆盖「未超限放行 + 超限结构化 429 信封」，
// API Key 钳制覆盖三态（普通用户传 0 被钳 / 传超限值被钳 / admin 传 0 放行）。

func quotaSeedPlan(t *testing.T, db *gorm.DB, code, quotaJSON string) models.Plan {
	t.Helper()
	plan := models.Plan{Code: code, Name: code, IsActive: true, QuotaJSON: quotaJSON}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	return plan
}

func quotaEnforcementUser(t *testing.T, db *gorm.DB, email string, plan *models.Plan, role string) models.User {
	t.Helper()
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	// 登录受安装门禁约束（需存在启用 admin），每个测试库补一个引导管理员。
	var adminCount int64
	db.Model(&models.User{}).Where("role = ? AND enabled = ?", models.UserRoleAdmin, true).Count(&adminCount)
	if adminCount == 0 {
		bootstrap := models.User{
			Email:        "install-admin@example.com",
			PasswordHash: hash,
			Role:         models.UserRoleAdmin,
			Enabled:      true,
		}
		if err := db.Create(&bootstrap).Error; err != nil {
			t.Fatal(err)
		}
	}
	user := models.User{
		Email:        email,
		PasswordHash: hash,
		Role:         role,
		Enabled:      true,
	}
	if plan != nil {
		planID := plan.ID
		expires := time.Now().Add(24 * time.Hour).UTC()
		user.PlanID = &planID
		user.PlanExpiresAt = &expires
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	return user
}

func quotaLogin(t *testing.T, router http.Handler, email string) map[string]string {
	t.Helper()
	login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email": email, "password": "password123",
	}, nil)
	if login.Code != http.StatusOK {
		t.Fatalf("login %s = %d: %s", email, login.Code, login.Body.String())
	}
	return sessionHeaders(login)
}

// assertQuotaExhausted 断言结构化 429 信封：code + 正确的维度名。
func assertQuotaExhausted(t *testing.T, resp *httptest.ResponseRecorder, dimension string) {
	t.Helper()
	if resp.Code != http.StatusTooManyRequests {
		t.Fatalf("status = %d, want 429: %s", resp.Code, resp.Body.String())
	}
	if !strings.Contains(resp.Body.String(), `"code":"QUOTA_EXHAUSTED"`) {
		t.Fatalf("expected QUOTA_EXHAUSTED code, got %s", resp.Body.String())
	}
	if !strings.Contains(resp.Body.String(), `"name":"`+dimension+`"`) {
		t.Fatalf("expected quota dimension %q, got %s", dimension, resp.Body.String())
	}
}

func TestMailboxTotalQuotaBlocksGenerateEmailButAllowsReuse(t *testing.T) {
	db := httpTestDB(t)
	plan := quotaSeedPlan(t, db, models.PlanCodeFree, `{"mailboxes_total":1,"api_call_daily":0,"public_mailbox_daily":0}`)
	owner := quotaEnforcementUser(t, db, "mailbox-cap@example.com", &plan, models.UserRoleUser)
	domain := models.Domain{Domain: "mailbox-cap.test", Mode: models.DomainModePrivate, OwnerID: &owner.ID, Active: true, MXVerified: true}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	headers := quotaLogin(t, router, owner.Email)

	first := perform(router, http.MethodPost, "/api/generate-email", map[string]any{
		"prefix": "alpha", "domain": "mailbox-cap.test",
	}, headers)
	if first.Code != http.StatusCreated {
		t.Fatalf("first generate = %d: %s", first.Code, first.Body.String())
	}
	second := perform(router, http.MethodPost, "/api/generate-email", map[string]any{
		"prefix": "beta", "domain": "mailbox-cap.test",
	}, headers)
	assertQuotaExhausted(t, second, "mailboxes_total")
	var count int64
	db.Model(&models.Mailbox{}).Where("owner_id = ?", owner.ID).Count(&count)
	if count != 1 {
		t.Fatalf("mailbox rows = %d, want 1 (reject must not create)", count)
	}
	// 重用已有地址不新增行，不受数量额度约束。
	reuse := perform(router, http.MethodPost, "/api/generate-email", map[string]any{
		"prefix": "alpha", "domain": "mailbox-cap.test",
	}, headers)
	if reuse.Code != http.StatusOK || !strings.Contains(reuse.Body.String(), `"reuse":true`) {
		t.Fatalf("reuse = %d: %s", reuse.Code, reuse.Body.String())
	}
}

func TestDomainQuotaBlocksRequestDomainButAllowsSelfUpdate(t *testing.T) {
	db := httpTestDB(t)
	plan := quotaSeedPlan(t, db, models.PlanCodeFree, `{"domains":1}`)
	owner := quotaEnforcementUser(t, db, "domain-cap@example.com", &plan, models.UserRoleUser)
	router := testRouter(t, db)
	headers := quotaLogin(t, router, owner.Email)

	first := perform(router, http.MethodPost, "/api/domains/request", map[string]any{
		"domain": "dom-one.test", "mode": "private",
	}, headers)
	if first.Code != http.StatusCreated {
		t.Fatalf("first domain = %d: %s", first.Code, first.Body.String())
	}
	second := perform(router, http.MethodPost, "/api/domains/request", map[string]any{
		"domain": "dom-two.test", "mode": "private",
	}, headers)
	assertQuotaExhausted(t, second, "domains")
	// 重复申请自己名下域名是更新语义，不受数量额度约束。
	selfUpdate := perform(router, http.MethodPost, "/api/domains/request", map[string]any{
		"domain": "dom-one.test", "mode": "private",
	}, headers)
	if selfUpdate.Code != http.StatusCreated {
		t.Fatalf("self update = %d: %s", selfUpdate.Code, selfUpdate.Body.String())
	}
}

func TestAPIKeyQuotaBlocksCreate(t *testing.T) {
	db := httpTestDB(t)
	plan := quotaSeedPlan(t, db, models.PlanCodeFree, `{"api_keys":1,"api_call_daily":0}`)
	owner := quotaEnforcementUser(t, db, "key-cap@example.com", &plan, models.UserRoleUser)
	router := testRouter(t, db)
	headers := quotaLogin(t, router, owner.Email)

	first := perform(router, http.MethodPost, "/api/api-keys", map[string]any{"name": "first"}, headers)
	if first.Code != http.StatusCreated {
		t.Fatalf("first key = %d: %s", first.Code, first.Body.String())
	}
	second := perform(router, http.MethodPost, "/api/api-keys", map[string]any{"name": "second"}, headers)
	assertQuotaExhausted(t, second, "api_keys")
}

func TestAPIKeyCountQuotaExemptsAdmin(t *testing.T) {
	db := httpTestDB(t)
	plan := quotaSeedPlan(t, db, models.PlanCodeFree, `{"api_keys":1,"api_call_daily":0}`)
	admin := quotaEnforcementUser(t, db, "key-admin@example.com", &plan, models.UserRoleAdmin)
	router := testRouter(t, db)
	headers := quotaLogin(t, router, admin.Email)

	for _, name := range []string{"one", "two"} {
		resp := perform(router, http.MethodPost, "/api/api-keys", map[string]any{"name": name}, headers)
		if resp.Code != http.StatusCreated {
			t.Fatalf("admin key %s = %d: %s", name, resp.Code, resp.Body.String())
		}
	}
}

func TestWebhookQuotaBlocksCreate(t *testing.T) {
	db := httpTestDB(t)
	plan := quotaSeedPlan(t, db, models.PlanCodeFree, `{"webhooks":1,"webhook_deliveries_daily":0}`)
	owner := quotaEnforcementUser(t, db, "webhook-cap@example.com", &plan, models.UserRoleUser)
	router := testRouter(t, db)
	headers := quotaLogin(t, router, owner.Email)

	first := perform(router, http.MethodPost, "/api/webhooks", map[string]any{
		"name": "w1", "url": "https://hook.example.test/one",
	}, headers)
	if first.Code != http.StatusCreated {
		t.Fatalf("first webhook = %d: %s", first.Code, first.Body.String())
	}
	second := perform(router, http.MethodPost, "/api/webhooks", map[string]any{
		"name": "w2", "url": "https://hook.example.test/two",
	}, headers)
	assertQuotaExhausted(t, second, "webhooks")
}

func TestShareLinkQuotaBlocksCreate(t *testing.T) {
	db := httpTestDB(t)
	plan := quotaSeedPlan(t, db, models.PlanCodeFree, `{"share_links":1}`)
	owner := quotaEnforcementUser(t, db, "share-cap@example.com", &plan, models.UserRoleUser)
	domain := models.Domain{Domain: "share-cap.test", Mode: models.DomainModePrivate, OwnerID: &owner.ID, Active: true, MXVerified: true}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	mailbox := models.Mailbox{OwnerID: owner.ID, Email: "demo@share-cap.test", LocalPart: "demo", Host: "share-cap.test", DomainID: domain.ID}
	if err := db.Create(&mailbox).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	headers := quotaLogin(t, router, owner.Email)

	first := perform(router, http.MethodPost, "/api/share-links", map[string]any{
		"resource_type": "mailbox", "mailbox_id": mailbox.ID,
	}, headers)
	if first.Code != http.StatusCreated {
		t.Fatalf("first share = %d: %s", first.Code, first.Body.String())
	}
	second := perform(router, http.MethodPost, "/api/share-links", map[string]any{
		"resource_type": "mailbox", "mailbox_id": mailbox.ID,
	}, headers)
	assertQuotaExhausted(t, second, "share_links")
}

func TestRemoteConnectionQuotaBlocksCreate(t *testing.T) {
	db := httpTestDB(t)
	plan := quotaSeedPlan(t, db, models.PlanCodeFree, `{"remote_connections":1}`)
	owner := quotaEnforcementUser(t, db, "remote-cap@example.com", &plan, models.UserRoleUser)
	router := testRouter(t, db)
	headers := quotaLogin(t, router, owner.Email)

	first := perform(router, http.MethodPost, "/api/remote-connections?family=gmail", map[string]any{
		"provider_kind": "gmail_imap", "address": "one@gmail.test", "secret": "app-pass",
	}, headers)
	if first.Code != http.StatusCreated {
		t.Fatalf("first remote connection = %d: %s", first.Code, first.Body.String())
	}
	second := perform(router, http.MethodPost, "/api/remote-connections?family=gmail", map[string]any{
		"provider_kind": "gmail_imap", "address": "two@gmail.test", "secret": "app-pass",
	}, headers)
	assertQuotaExhausted(t, second, "remote_connections")
}

func TestWebhookDeliveriesDailyQuotaBlocksTestDelivery(t *testing.T) {
	db := httpTestDB(t)
	plan := quotaSeedPlan(t, db, models.PlanCodeFree, `{"webhook_deliveries_daily":1}`)
	owner := quotaEnforcementUser(t, db, "delivery-cap@example.com", &plan, models.UserRoleUser)
	endpoint := models.WebhookEndpoint{
		OwnerID: owner.ID, Name: "hook", URL: "https://hook.example.test/x",
		Secret: "secret", SecretPreview: "preview", Enabled: true,
		EventsJSON: `["message.received"]`, Scope: models.WebhookScopeAll,
	}
	if err := db.Create(&endpoint).Error; err != nil {
		t.Fatal(err)
	}
	preExisting := models.WebhookDelivery{
		ID: "00000000-0000-0000-0000-00000000d001", EndpointID: endpoint.ID, OwnerID: owner.ID,
		EventType: models.WebhookEventMessageReceived, PayloadJSON: "{}",
		DedupKey: "pre-existing", Status: models.WebhookDeliveryStatusPending, MaxAttempts: 8,
	}
	if err := db.Create(&preExisting).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	headers := quotaLogin(t, router, owner.Email)

	denied := perform(router, http.MethodPost, "/api/webhooks/"+strconv.FormatUint(uint64(endpoint.ID), 10)+"/test", nil, headers)
	assertQuotaExhausted(t, denied, "webhook_deliveries_daily")
	if !strings.Contains(denied.Body.String(), "reset_at") {
		t.Fatalf("daily dimension should expose reset_at, got %s", denied.Body.String())
	}

	// 释放当日额度后放行。
	if err := db.Delete(&preExisting).Error; err != nil {
		t.Fatal(err)
	}
	allowed := perform(router, http.MethodPost, "/api/webhooks/"+strconv.FormatUint(uint64(endpoint.ID), 10)+"/test", nil, headers)
	if allowed.Code != http.StatusOK {
		t.Fatalf("test delivery after freeing quota = %d: %s", allowed.Code, allowed.Body.String())
	}
}

func TestAPIKeyDailyLimitClampedToPlanDimension(t *testing.T) {
	db := httpTestDB(t)
	plan := quotaSeedPlan(t, db, models.PlanCodeFree, `{"api_keys":0,"api_call_daily":200}`)
	owner := quotaEnforcementUser(t, db, "key-clamp@example.com", &plan, models.UserRoleUser)
	admin := quotaEnforcementUser(t, db, "key-clamp-admin@example.com", &plan, models.UserRoleAdmin)
	router := testRouter(t, db)
	userHeaders := quotaLogin(t, router, owner.Email)
	adminHeaders := quotaLogin(t, router, admin.Email)

	assertDailyLimit := func(resp *httptest.ResponseRecorder, want int64) models.APIKey {
		t.Helper()
		if resp.Code != http.StatusCreated {
			t.Fatalf("create key = %d: %s", resp.Code, resp.Body.String())
		}
		var payload struct {
			Data struct {
				APIKey models.APIKey `json:"api_key"`
			} `json:"data"`
		}
		if err := json.Unmarshal(resp.Body.Bytes(), &payload); err != nil {
			t.Fatal(err)
		}
		if payload.Data.APIKey.DailyLimit != want {
			t.Fatalf("daily_limit = %d, want %d", payload.Data.APIKey.DailyLimit, want)
		}
		return payload.Data.APIKey
	}

	// 普通用户传 0（无限）被钳到 plan api_call_daily。
	clamped := assertDailyLimit(perform(router, http.MethodPost, "/api/api-keys", map[string]any{
		"name": "zero", "daily_limit": 0,
	}, userHeaders), 200)
	// 传超限值被钳。
	assertDailyLimit(perform(router, http.MethodPost, "/api/api-keys", map[string]any{
		"name": "over", "daily_limit": 5000,
	}, userHeaders), 200)
	// 低于上限的值保持。
	assertDailyLimit(perform(router, http.MethodPost, "/api/api-keys", map[string]any{
		"name": "under", "daily_limit": 50,
	}, userHeaders), 50)
	// admin 传 0 放行（不钳制）。
	assertDailyLimit(perform(router, http.MethodPost, "/api/api-keys", map[string]any{
		"name": "admin-zero", "daily_limit": 0,
	}, adminHeaders), 0)

	// patch 路径同款钳制：普通用户把上限改回 0 也被钳到 plan 值。
	patched := perform(router, http.MethodPatch, "/api/api-keys/"+strconv.FormatUint(uint64(clamped.ID), 10), map[string]any{
		"daily_limit": 0,
	}, userHeaders)
	if patched.Code != http.StatusOK {
		t.Fatalf("patch key = %d: %s", patched.Code, patched.Body.String())
	}
	var refreshed models.APIKey
	if err := db.First(&refreshed, "id = ?", clamped.ID).Error; err != nil {
		t.Fatal(err)
	}
	if refreshed.DailyLimit != 200 {
		t.Fatalf("patched daily_limit = %d, want 200 (clamped)", refreshed.DailyLimit)
	}
}
