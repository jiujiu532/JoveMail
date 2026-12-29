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
	"jovemail/internal/quota"

	"gorm.io/gorm"
)

// Batch 3 数量维度执法测试：每维度覆盖「未超限放行 + 超限结构化 429 信封」，

func quotaSeedPlan(t *testing.T, db *gorm.DB, code, quotaJSON string) models.Plan {
	t.Helper()
	plan := models.Plan{Code: code, Name: code, IsActive: true, QuotaJSON: quotaJSON}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := quota.CreateInitialPlanBenefitVersion(db, &plan, 0, time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	return plan
}

func grantHTTPTestMembership(t *testing.T, db *gorm.DB, userID uint, plan models.Plan, sourceKind, sourceID string, days int64, at time.Time) quota.GrantResult {
	t.Helper()
	if plan.CurrentBenefitID == nil || *plan.CurrentBenefitID == 0 {
		if _, err := quota.CreateInitialPlanBenefitVersion(db, &plan, 0, at); err != nil {
			t.Fatal(err)
		}
	}
	var res quota.GrantResult
	var err error
	if days <= 0 {
		res, err = quota.GrantEntitlement(db, nil, quota.GrantRequest{
			UserID: userID, PlanID: plan.ID, BenefitID: *plan.CurrentBenefitID,
			SourceKind: sourceKind, SourceID: sourceID,
			TermKind: models.EntitlementTermPermanent, DurationPolicy: models.DurationPolicyPermanent,
			GrantedAt: at,
		})
	} else {
		d := days
		res, err = quota.GrantEntitlement(db, nil, quota.GrantRequest{
			UserID: userID, PlanID: plan.ID, BenefitID: *plan.CurrentBenefitID,
			SourceKind: sourceKind, SourceID: sourceID,
			TermKind: models.EntitlementTermFinite, DurationDays: &d, DurationPolicy: models.DurationPolicyCalendarDays,
			GrantedAt: at,
		})
	}
	if err != nil {
		t.Fatalf("grantHTTPTestMembership(%s/%s): %v", sourceKind, sourceID, err)
	}
	return res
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
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	if plan != nil && plan.Code != models.PlanCodeFree {
		grantHTTPTestMembership(t, db, user.ID, *plan, models.EntitlementSourceRootAssignment, "qtest-"+email, 1, time.Now().UTC())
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
	plan := quotaSeedPlan(t, db, models.PlanCodeFree, `{"mailboxes_total":1,"api_call_daily":0}`)
	owner := quotaEnforcementUser(t, db, "mailbox-cap@example.com", &plan, models.UserRoleUser)
	domain := models.Domain{Domain: "mailbox-cap.test", Mode: models.DomainModePrivate, OwnerID: &owner.ID, Active: true, MXVerified: true}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	headers := quotaLogin(t, router, owner.Email)

	first := perform(router, http.MethodPost, "/api/generate-email", map[string]any{
		"terms_version": domainTermsVersion,
		"prefix":        "alpha", "domain": "mailbox-cap.test",
	}, headers)
	if first.Code != http.StatusCreated {
		t.Fatalf("first generate = %d: %s", first.Code, first.Body.String())
	}
	second := perform(router, http.MethodPost, "/api/generate-email", map[string]any{
		"terms_version": domainTermsVersion,
		"prefix":        "beta", "domain": "mailbox-cap.test",
	}, headers)
	assertQuotaExhausted(t, second, "mailboxes_total")
	var count int64
	db.Model(&models.Mailbox{}).Where("owner_id = ?", owner.ID).Count(&count)
	if count != 1 {
		t.Fatalf("mailbox rows = %d, want 1 (reject must not create)", count)
	}
	// 重用已有地址不新增行，不受数量额度约束。
	reuse := perform(router, http.MethodPost, "/api/generate-email", map[string]any{
		"terms_version": domainTermsVersion,
		"prefix":        "alpha", "domain": "mailbox-cap.test",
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

func TestAPIKeyCreateRejectsEmptyName(t *testing.T) {
	db := httpTestDB(t)
	plan := quotaSeedPlan(t, db, models.PlanCodeFree, `{"api_keys":0,"api_call_daily":0}`)
	owner := quotaEnforcementUser(t, db, "key-empty@example.com", &plan, models.UserRoleUser)
	router := testRouter(t, db)
	headers := quotaLogin(t, router, owner.Email)

	empty := perform(router, http.MethodPost, "/api/api-keys", map[string]any{"name": "   "}, headers)
	if empty.Code != http.StatusBadRequest || !strings.Contains(empty.Body.String(), "name is required") {
		t.Fatalf("empty name = %d %s", empty.Code, empty.Body.String())
	}
	missing := perform(router, http.MethodPost, "/api/api-keys", map[string]any{}, headers)
	if missing.Code != http.StatusBadRequest || !strings.Contains(missing.Body.String(), "name is required") {
		t.Fatalf("missing name = %d %s", missing.Code, missing.Body.String())
	}
	var count int64
	if err := db.Model(&models.APIKey{}).Where("owner_id = ?", owner.ID).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("empty name still created %d keys", count)
	}
}

func TestAPIKeyCountQuotaExemptsRoot(t *testing.T) {
	db := httpTestDB(t)
	quotaSeedPlan(t, db, models.PlanCodeFree, `{"api_keys":1,"api_call_daily":0}`)
	admin := billingSeedAccount(t, db, "key-admin@example.com", models.UserRoleAdmin)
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
	// 吊销释放额度后可再建（F5：revoked 行不计入 share_links 存量）。
	if err := db.Model(&models.ShareLink{}).Where("owner_id = ?", owner.ID).
		Update("revoked_at", time.Now()).Error; err != nil {
		t.Fatal(err)
	}
	third := perform(router, http.MethodPost, "/api/share-links", map[string]any{
		"resource_type": "mailbox", "mailbox_id": mailbox.ID,
	}, headers)
	if third.Code != http.StatusCreated {
		t.Fatalf("share after revoking old one = %d: %s", third.Code, third.Body.String())
	}
}

func TestAPIKeyTotalLimitIndependentFromPlanDaily(t *testing.T) {
	db := httpTestDB(t)
	plan := quotaSeedPlan(t, db, models.PlanCodeFree, `{"api_keys":0,"api_call_daily":200}`)
	owner := quotaEnforcementUser(t, db, "key-total-clamp@example.com", &plan, models.UserRoleUser)
	admin := quotaEnforcementUser(t, db, "key-total-admin@example.com", &plan, models.UserRoleAdmin)
	router := testRouter(t, db)
	userHeaders := quotaLogin(t, router, owner.Email)
	adminHeaders := quotaLogin(t, router, admin.Email)

	created := perform(router, http.MethodPost, "/api/api-keys", map[string]any{
		"name": "zero-total", "daily_limit": 100, "total_limit": 0,
	}, userHeaders)
	if created.Code != http.StatusCreated {
		t.Fatalf("create key = %d: %s", created.Code, created.Body.String())
	}
	var createdPayload struct {
		Data struct {
			APIKey models.APIKey `json:"api_key"`
		} `json:"data"`
	}
	if err := json.Unmarshal(created.Body.Bytes(), &createdPayload); err != nil {
		t.Fatal(err)
	}
	if createdPayload.Data.APIKey.TotalLimit != 0 {
		t.Fatalf("created total_limit = %d, want 0", createdPayload.Data.APIKey.TotalLimit)
	}

	patched := perform(router, http.MethodPatch, "/api/api-keys/"+strconv.FormatUint(uint64(createdPayload.Data.APIKey.ID), 10), map[string]any{
		"total_limit": 0,
	}, userHeaders)
	if patched.Code != http.StatusOK {
		t.Fatalf("patch key = %d: %s", patched.Code, patched.Body.String())
	}
	var refreshed models.APIKey
	if err := db.First(&refreshed, createdPayload.Data.APIKey.ID).Error; err != nil {
		t.Fatal(err)
	}
	if refreshed.TotalLimit != 0 {
		t.Fatalf("patched total_limit = %d, want 0", refreshed.TotalLimit)
	}

	adminKey := perform(router, http.MethodPost, "/api/api-keys", map[string]any{
		"name": "admin-zero-total", "total_limit": 0,
	}, adminHeaders)
	if adminKey.Code != http.StatusCreated {
		t.Fatalf("admin create key = %d: %s", adminKey.Code, adminKey.Body.String())
	}
	var adminPayload struct {
		Data struct {
			APIKey models.APIKey `json:"api_key"`
		} `json:"data"`
	}
	if err := json.Unmarshal(adminKey.Body.Bytes(), &adminPayload); err != nil {
		t.Fatal(err)
	}
	if adminPayload.Data.APIKey.TotalLimit != 0 {
		t.Fatalf("admin total_limit = %d, want 0 (unclamped)", adminPayload.Data.APIKey.TotalLimit)
	}
}

// TestAPIKeyRequestsConsumeUserMonthlyBucket 断言 F7：Key 通道请求原子累加
// 用户级月桶；月桶耗尽后 Key 请求收到结构化 429（QUOTA_EXHAUSTED +
// api_call_monthly），且拒绝路径不再记账。
func TestAPIKeyRequestsConsumeUserMonthlyBucket(t *testing.T) {
	db := httpTestDB(t)
	plan := quotaSeedPlan(t, db, models.PlanCodeFree, `{"api_call_monthly":2}`)
	owner := quotaEnforcementUser(t, db, "key-monthly@example.com", &plan, models.UserRoleUser)
	domain := models.Domain{Domain: "key-monthly.test", Mode: models.DomainModePrivate, OwnerID: &owner.ID, Active: true, MXVerified: true}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	mailbox := models.Mailbox{OwnerID: owner.ID, Email: "demo@key-monthly.test", LocalPart: "demo", Host: "key-monthly.test", DomainID: domain.ID}
	if err := db.Create(&mailbox).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.Message{
		ID: "monthly-message", Recipient: mailbox.Email, RecipientLocal: "demo", RecipientDomain: "key-monthly.test",
		RootDomain: "key-monthly.test", DomainID: &domain.ID, OwnerID: &owner.ID, MailboxID: &mailbox.ID,
		FromAddress: "sender@example.com", Subject: "monthly",
	}).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	key, plain, err := (auth.APIKeyService{DB: db}).CreateFor(&owner.ID, "monthly-key", 0, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	headers := map[string]string{"X-API-Key": plain}
	for i := 0; i < 2; i++ {
		resp := perform(router, http.MethodGet, "/api/emails?email=demo@key-monthly.test", nil, headers)
		if resp.Code != http.StatusOK {
			t.Fatalf("key request %d = %d: %s", i+1, resp.Code, resp.Body.String())
		}
	}
	var fresh models.User
	if err := db.First(&fresh, owner.ID).Error; err != nil {
		t.Fatal(err)
	}
	if fresh.MonthUsed != 2 || fresh.MonthKey != quota.MonthKey(time.Now()) {
		t.Fatalf("month bucket = %d/%s, want 2/%s", fresh.MonthUsed, fresh.MonthKey, quota.MonthKey(time.Now()))
	}

	exhausted := perform(router, http.MethodGet, "/api/emails?email=demo@key-monthly.test", nil, headers)
	if exhausted.Code != http.StatusTooManyRequests {
		t.Fatalf("exhausted key request = %d: %s", exhausted.Code, exhausted.Body.String())
	}
	if !strings.Contains(exhausted.Body.String(), `"code":"QUOTA_EXHAUSTED"`) || !strings.Contains(exhausted.Body.String(), `"name":"api_call_monthly"`) {
		t.Fatalf("expected structured monthly envelope, got %s", exhausted.Body.String())
	}
	if err := db.First(&fresh, owner.ID).Error; err != nil {
		t.Fatal(err)
	}
	if fresh.MonthUsed != 2 {
		t.Fatalf("month bucket after reject = %d, want 2 (no accounting on reject)", fresh.MonthUsed)
	}

	// 健康检查属于公开元数据，不消费月桶。
	admin := quotaEnforcementUser(t, db, "key-monthly-admin@example.com", &plan, models.UserRoleAdmin)
	_, adminPlain, err := (auth.APIKeyService{DB: db}).CreateFor(&admin.ID, "admin-monthly-key", 0, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 3; i++ {
		adminResp := perform(router, http.MethodGet, "/api/health", nil, map[string]string{"X-API-Key": adminPlain})
		if adminResp.Code != http.StatusOK {
			t.Fatalf("admin key health %d = %d: %s", i+1, adminResp.Code, adminResp.Body.String())
		}
	}
	var adminRow models.User
	if err := db.First(&adminRow, admin.ID).Error; err != nil {
		t.Fatal(err)
	}
	if adminRow.MonthUsed != 0 {
		t.Fatalf("admin month bucket = %d, want 0 (exempt)", adminRow.MonthUsed)
	}
	_ = key
}

// TestShareQuotaExhaustedGenerateEmailDegrades 断言 F5 降级语义：share 额度耗尽时
// generate-email 照常 201 创建邮箱（响应不含 share 字段），不再整体 429。
func TestShareQuotaExhaustedGenerateEmailDegrades(t *testing.T) {
	db := httpTestDB(t)
	plan := quotaSeedPlan(t, db, models.PlanCodeFree, `{"share_links":1,"mailboxes_total":0,"api_call_daily":0}`)
	owner := quotaEnforcementUser(t, db, "share-degrade@example.com", &plan, models.UserRoleUser)
	domain := models.Domain{Domain: "share-degrade.test", Mode: models.DomainModePrivate, OwnerID: &owner.ID, Active: true, MXVerified: true}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	mailbox := models.Mailbox{OwnerID: owner.ID, Email: "demo@share-degrade.test", LocalPart: "demo", Host: "share-degrade.test", DomainID: domain.ID}
	if err := db.Create(&mailbox).Error; err != nil {
		t.Fatal(err)
	}
	// 占满 share 额度的既有分享行。
	link := models.ShareLink{OwnerID: owner.ID, TokenHash: "hash", TokenPrefix: "prefix", ResourceType: models.ShareResourceTypeMailbox, MailboxID: &mailbox.ID}
	if err := db.Create(&link).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	headers := quotaLogin(t, router, owner.Email)

	// 新建路径：邮箱照常生成，仅跳过分享创建。
	fresh := perform(router, http.MethodPost, "/api/generate-email", map[string]any{
		"terms_version": domainTermsVersion,
		"prefix":        "degrade", "domain": "share-degrade.test", "share": true,
	}, headers)
	if fresh.Code != http.StatusCreated {
		t.Fatalf("generate with exhausted share quota = %d: %s", fresh.Code, fresh.Body.String())
	}
	if strings.Contains(fresh.Body.String(), `"share"`) {
		t.Fatalf("degraded generate must not include share: %s", fresh.Body.String())
	}
	if !strings.Contains(fresh.Body.String(), `"email":"degrade@share-degrade.test"`) {
		t.Fatalf("mailbox should be created: %s", fresh.Body.String())
	}

	// 复用路径：既有邮箱照常返回，仅不带分享。
	reuse := perform(router, http.MethodPost, "/api/generate-email", map[string]any{
		"terms_version": domainTermsVersion,
		"prefix":        "demo", "domain": "share-degrade.test", "share": true,
	}, headers)
	if reuse.Code != http.StatusOK || !strings.Contains(reuse.Body.String(), `"reuse":true`) {
		t.Fatalf("reuse with exhausted share quota = %d: %s", reuse.Code, reuse.Body.String())
	}
	if strings.Contains(reuse.Body.String(), `"share"`) {
		t.Fatalf("degraded reuse must not include share: %s", reuse.Body.String())
	}

	// 吊销占位分享后额度释放，generate-email 重新带上分享。
	if err := db.Model(&models.ShareLink{}).Where("id = ?", link.ID).Update("revoked_at", time.Now()).Error; err != nil {
		t.Fatal(err)
	}
	afterRelease := perform(router, http.MethodPost, "/api/generate-email", map[string]any{
		"terms_version": domainTermsVersion,
		"prefix":        "demo", "domain": "share-degrade.test", "share": true,
	}, headers)
	if afterRelease.Code != http.StatusOK || !strings.Contains(afterRelease.Body.String(), `"share"`) {
		t.Fatalf("reuse after revoking placeholder = %d: %s", afterRelease.Code, afterRelease.Body.String())
	}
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

	// 停用的端点即使当日已满，也应返回可直接纠正的停用原因。
	if err := db.Model(&endpoint).Update("enabled", false).Error; err != nil {
		t.Fatal(err)
	}
	disabled := perform(router, http.MethodPost, "/api/webhooks/"+uintPath(endpoint.ID)+"/test", nil, headers)
	if disabled.Code != http.StatusConflict || !strings.Contains(disabled.Body.String(), "endpoint disabled") {
		t.Fatalf("disabled endpoint = %d: %s", disabled.Code, disabled.Body.String())
	}
	if err := db.Model(&endpoint).Update("enabled", true).Error; err != nil {
		t.Fatal(err)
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

func TestAPIKeyDailyLimitIndependentFromPlanDaily(t *testing.T) {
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

	createdKey := assertDailyLimit(perform(router, http.MethodPost, "/api/api-keys", map[string]any{
		"name": "zero", "daily_limit": 0,
	}, userHeaders), 0)
	assertDailyLimit(perform(router, http.MethodPost, "/api/api-keys", map[string]any{
		"name": "over", "daily_limit": 5000,
	}, userHeaders), 5000)
	// 低于上限的值保持。
	assertDailyLimit(perform(router, http.MethodPost, "/api/api-keys", map[string]any{
		"name": "under", "daily_limit": 50,
	}, userHeaders), 50)
	assertDailyLimit(perform(router, http.MethodPost, "/api/api-keys", map[string]any{
		"name": "admin-zero", "daily_limit": 0,
	}, adminHeaders), 0)

	patched := perform(router, http.MethodPatch, "/api/api-keys/"+strconv.FormatUint(uint64(createdKey.ID), 10), map[string]any{
		"daily_limit": 0,
	}, userHeaders)
	if patched.Code != http.StatusOK {
		t.Fatalf("patch key = %d: %s", patched.Code, patched.Body.String())
	}
	var refreshed models.APIKey
	if err := db.First(&refreshed, "id = ?", createdKey.ID).Error; err != nil {
		t.Fatal(err)
	}
	if refreshed.DailyLimit != 0 {
		t.Fatalf("patched daily_limit = %d, want 0", refreshed.DailyLimit)
	}
}
