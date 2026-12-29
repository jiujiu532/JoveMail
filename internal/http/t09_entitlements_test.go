package httpapi

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/billing"
	"jovemail/internal/config"
	appdb "jovemail/internal/db"
	"jovemail/internal/domainpool"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/secret"

	"gorm.io/gorm"
)

func newT09HTTPFixture(t *testing.T, start time.Time) (*gorm.DB, *localday.FixedClock, *Handler, http.Handler, models.User, map[string]string) {
	t.Helper()
	db, err := appdb.Open(config.Config{
		DatabaseDriver: "sqlite",
		DatabaseURL:    filepath.Join(t.TempDir(), "t09-e2e.db"),
	})
	if err != nil {
		t.Fatalf("open sqlite db: %v", err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := appdb.AutoMigrate(db); err != nil {
		t.Fatalf("AutoMigrate: %v", err)
	}
	if err := appdb.CheckLegacyEntitlementCompatibility(db); err != nil {
		t.Fatalf("fresh DB failed legacy compatibility check: %v", err)
	}
	shanghai := seedConfirmedSiteCalendar(t, db, "Asia/Shanghai", start)
	clock := localday.NewFixedClock(start)

	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	root := models.User{
		Email: "t09-root@example.test", PasswordHash: hash,
		Role: models.UserRoleAdmin, IsRoot: true, Enabled: true, EmailVerified: true,
	}
	if err := db.Create(&root).Error; err != nil {
		t.Fatal(err)
	}
	ciph, err := secret.New("t09-test-encryption-key-0123456789")
	if err != nil {
		t.Fatal(err)
	}
	h := &Handler{
		Config: config.Config{
			DevMode:       true,
			SessionSecret: "t09-session-secret-0123456789abcdef",
			PublicBaseURL: "https://mail.example.test",
		},
		DB:       db,
		Sessions: auth.NewSessionService("t09-session-secret-0123456789abcdef", db),
		Secrets:  ciph,
		Clock:    clock,
	}
	h.SetCalendar(shanghai)
	rawRouter := NewRouter(h)
	// 用原子递增 RemoteAddr 规避登录接口按 IP 突发 5 次限流，避免修改 h.RateLimiter 引发 -race。
	var ipSeq atomic.Uint64
	wrap := func(base http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			n := ipSeq.Add(1)
			cloned := r.Clone(r.Context())
			cloned.RemoteAddr = fmt.Sprintf("10.1.%d.%d:12345", (n/250)%250, (n%250)+1)
			base.ServeHTTP(w, cloned)
		})
	}
	router := wrap(rawRouter)
	rootHeaders := quotaLogin(t, router, root.Email)
	return db, clock, h, router, root, rootHeaders
}

func t09FreshRouter(h *Handler) http.Handler {
	clone := &Handler{
		Config:   h.Config,
		DB:       h.DB,
		Sessions: h.Sessions,
		Secrets:  h.Secrets,
		Clock:    h.Clock,
	}
	clone.SetCalendar(h.calendar())
	return NewRouter(clone)
}

func t09CreateUser(t *testing.T, db *gorm.DB, email string, role string, perms models.AdminPermissions, dailyLimit int64) models.User {
	t.Helper()
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	u := models.User{
		Email:            email,
		PasswordHash:     hash,
		Role:             role,
		AdminPermissions: perms,
		Enabled:          true,
		EmailVerified:    true,
		DailyLimit:       dailyLimit,
	}
	if err := db.Create(&u).Error; err != nil {
		t.Fatal(err)
	}
	return u
}

func t09QuotaUsageByDim(t *testing.T, router http.Handler, headers map[string]string) map[string]quota.UsageItem {
	t.Helper()
	rec := perform(router, http.MethodGet, "/api/quota/usage", nil, headers)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/quota/usage = %d %s", rec.Code, rec.Body.String())
	}
	var env testEnvelope[[]quota.UsageItem]
	if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode usage: %v", err)
	}
	out := make(map[string]quota.UsageItem, len(env.Data))
	for _, item := range env.Data {
		out[item.Name] = item
	}
	return out
}

// TestT09_1_RootManualGrantRevokePatchRejectAndRBAC 验证：
// 1. 非 Root 管理员（即便同时持有 users/plans/codes 权限）调用全部 5 个新 Root 权益路由均隐匿返回 404；
// 2. 旧 PATCH /api/admin/users/:id 携带 plan_id 或 plan_expires_at（含 0/null/""）一律 400 且零副作用；
// 3. 候选版本预演零落库、版本漂移返回 409 VERSION_CONFLICT、同 request_id 严格幂等、异参数 409；
// 4. 仅 Root 人工来源允许撤销，订单/CDK 来源拒撤；撤销支持同 request_id 幂等与重撤拒绝。
func TestT09_1_RootManualGrantRevokePatchRejectAndRBAC(t *testing.T) {
	t0 := time.Date(2026, 6, 1, 2, 0, 0, 0, time.UTC) // 2026-06-01 10:00:00+08:00
	db, _, h, router, _, rootHeaders := newT09HTTPFixture(t, t0)

	nonRootAdmin := t09CreateUser(t, db, "t09-admin@example.test", models.UserRoleAdmin,
		models.AdminPermissions{models.AdminUsers, models.AdminPlans, models.AdminCodes}, 0)
	target := t09CreateUser(t, db, "t09-target@example.test", models.UserRoleUser, nil, 1000)

	nonRootHeaders := quotaLogin(t, router, nonRootAdmin.Email)

	var plus models.Plan
	if err := db.First(&plus, "code = ?", models.PlanCodePlus).Error; err != nil {
		t.Fatal(err)
	}
	v1BenefitID := *plus.CurrentBenefitID

	// 1) 非 Root 管理员访问 5 条 Root 专属权益接口必须 404 隐匿。
	for _, tc := range []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodGet, fmt.Sprintf("/api/admin/users/%d/entitlements", target.ID), nil},
		{http.MethodPost, fmt.Sprintf("/api/admin/users/%d/manual-grants/preview", target.ID), map[string]any{
			"plan_id": plus.ID, "expected_benefit_id": v1BenefitID, "term_kind": "finite", "duration_days": 30,
		}},
		{http.MethodPost, fmt.Sprintf("/api/admin/users/%d/manual-grants", target.ID), map[string]any{
			"request_id": "non-root-1", "plan_id": plus.ID, "expected_benefit_id": v1BenefitID, "term_kind": "finite", "duration_days": 30,
		}},
		{http.MethodPost, fmt.Sprintf("/api/admin/users/%d/manual-grants/1/revoke-preview", target.ID), nil},
		{http.MethodPost, fmt.Sprintf("/api/admin/users/%d/manual-grants/1/revoke", target.ID), map[string]any{
			"request_id": "non-root-rev-1", "reason": "nope",
		}},
	} {
		rec := perform(router, tc.method, tc.path, tc.body, nonRootHeaders)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("non-root %s %s = %d %s, want 404", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}

	// 1b) 4 条新 POST 路由缺少或错误 X-Console-Contract 头均必须返回 409 CLIENT_VERSION_MISMATCH。
	missingContractHeaders := map[string]string{
		"Cookie":         rootHeaders["Cookie"],
		"Sec-Fetch-Site": rootHeaders["Sec-Fetch-Site"],
	}
	wrongContractHeaders := map[string]string{
		"Cookie":              rootHeaders["Cookie"],
		"Sec-Fetch-Site":      rootHeaders["Sec-Fetch-Site"],
		ConsoleContractHeader: "1999.0",
	}
	contractRouter := t09FreshRouter(h)
	for _, tc := range []struct {
		path string
		body any
	}{
		{fmt.Sprintf("/api/admin/users/%d/manual-grants/preview", target.ID), map[string]any{
			"plan_id": plus.ID, "expected_benefit_id": v1BenefitID, "term_kind": "finite", "duration_days": 30,
		}},
		{fmt.Sprintf("/api/admin/users/%d/manual-grants", target.ID), map[string]any{
			"request_id": "no-contract-1", "plan_id": plus.ID, "expected_benefit_id": v1BenefitID, "term_kind": "finite", "duration_days": 30,
		}},
		{fmt.Sprintf("/api/admin/users/%d/manual-grants/1/revoke-preview", target.ID), nil},
		{fmt.Sprintf("/api/admin/users/%d/manual-grants/1/revoke", target.ID), map[string]any{
			"request_id": "no-contract-rev-1", "reason": "test",
		}},
	} {
		for label, hdrs := range map[string]map[string]string{
			"missing": missingContractHeaders,
			"wrong":   wrongContractHeaders,
		} {
			rec := perform(contractRouter, http.MethodPost, tc.path, tc.body, hdrs)
			if rec.Code != http.StatusConflict {
				t.Fatalf("%s contract header POST %s = %d %s, want 409", label, tc.path, rec.Code, rec.Body.String())
			}
			var errEnv struct {
				Code string `json:"code"`
			}
			_ = json.Unmarshal(rec.Body.Bytes(), &errEnv)
			if errEnv.Code != ErrorCodeClientVersionMismatch {
				t.Fatalf("%s contract header POST %s code = %q, want %q", label, tc.path, errEnv.Code, ErrorCodeClientVersionMismatch)
			}
		}
	}

	// 1c) GET /api/admin/users/:id/entitlements 200 载荷校验（含非空空数组 projection.source_summary、grants、candidate_plans、daily_limit）。
	getEntEmptyRec := perform(router, http.MethodGet, fmt.Sprintf("/api/admin/users/%d/entitlements", target.ID), nil, rootHeaders)
	if getEntEmptyRec.Code != http.StatusOK {
		t.Fatalf("GET entitlements (empty) = %d %s", getEntEmptyRec.Code, getEntEmptyRec.Body.String())
	}
	var entRawEnv testEnvelope[struct {
		UserID         uint  `json:"user_id"`
		DailyLimit     int64 `json:"daily_limit"`
		EntitlementRev int64 `json:"entitlement_rev"`
		Projection     struct {
			PlanCode      string          `json:"plan_code"`
			SourceSummary json.RawMessage `json:"source_summary"`
		} `json:"projection"`
		Grants         []adminUserEntitlementGrantDTO `json:"grants"`
		CandidatePlans []adminCandidatePlanBenefitDTO `json:"candidate_plans"`
	}]
	if err := json.Unmarshal(getEntEmptyRec.Body.Bytes(), &entRawEnv); err != nil {
		t.Fatalf("decode entitlements: %v", err)
	}
	if entRawEnv.Data.UserID != target.ID || entRawEnv.Data.DailyLimit != 1000 ||
		string(entRawEnv.Data.Projection.SourceSummary) != "[]" ||
		len(entRawEnv.Data.Grants) != 0 || len(entRawEnv.Data.CandidatePlans) == 0 {
		t.Fatalf("unexpected initial entitlements payload: %+v raw=%s", entRawEnv.Data, getEntEmptyRec.Body.String())
	}
	for _, cand := range entRawEnv.Data.CandidatePlans {
		if cand.Code == models.PlanCodeFree || cand.BenefitID == 0 || cand.VersionNo < 1 {
			t.Fatalf("invalid candidate plan in entitlements: %+v", cand)
		}
	}

	// 2) 旧 PATCH 携带 plan_id / plan_expires_at（含 0/null/""）一律 400 且零副作用。
	patchRouter := t09FreshRouter(h)
	for i, badPatch := range []map[string]any{
		{"plan_id": plus.ID, "nickname": "mutated-1"},
		{"plan_id": 0, "nickname": "mutated-2"},
		{"plan_id": nil, "nickname": "mutated-3"},
		{"plan_expires_at": "", "nickname": "mutated-4"},
		{"plan_expires_at": nil, "nickname": "mutated-5"},
		{"plan_expires_at": t0.Add(24 * time.Hour).Format(time.RFC3339), "nickname": "mutated-6"},
	} {
		targetRouter := router
		if i >= 3 {
			targetRouter = patchRouter
		}
		rec := perform(targetRouter, http.MethodPatch, fmt.Sprintf("/api/admin/users/%d", target.ID), badPatch, rootHeaders)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("bad patch #%d = %d %s, want 400", i, rec.Code, rec.Body.String())
		}
	}
	var reloadedTarget models.User
	if err := db.First(&reloadedTarget, target.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloadedTarget.DailyLimit != 1000 || reloadedTarget.Nickname != "" {
		t.Fatalf("rejected PATCH mutated user: %+v", reloadedTarget)
	}

	// 3) 预演只读不落库，且如实提示将清除旧正数 daily_limit=1000。
	previewRec := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/users/%d/manual-grants/preview", target.ID), map[string]any{
		"plan_id": plus.ID, "expected_benefit_id": v1BenefitID, "term_kind": "finite", "duration_days": 30,
	}, rootHeaders)
	if previewRec.Code != http.StatusOK {
		t.Fatalf("preview = %d %s", previewRec.Code, previewRec.Body.String())
	}
	var prevEnv testEnvelope[struct {
		BenefitID           uint   `json:"benefit_id"`
		Effect              string `json:"effect"`
		WillClearDailyLimit bool   `json:"will_clear_daily_limit"`
		CurrentDailyLimit   int64  `json:"current_daily_limit"`
	}]
	if err := json.Unmarshal(previewRec.Body.Bytes(), &prevEnv); err != nil {
		t.Fatal(err)
	}
	if prevEnv.Data.BenefitID != v1BenefitID || !prevEnv.Data.WillClearDailyLimit || prevEnv.Data.CurrentDailyLimit != 1000 {
		t.Fatalf("unexpected preview: %+v", prevEnv.Data)
	}
	var grantCount int64
	db.Model(&models.MembershipGrant{}).Where("user_id = ?", target.ID).Count(&grantCount)
	if grantCount != 0 {
		t.Fatalf("preview wrote %d grants, want 0", grantCount)
	}

	// 4) 升级套餐配额发布 V2 后，拿过期 V1 expected_benefit_id 预演与授予必须 409 VERSION_CONFLICT。
	patchPlanRec := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", plus.ID), map[string]any{
		"expected_version": plus.ConfigRev,
		"quota_json":       `{"mailboxes_total":400,"api_call_daily":12000}`,
	}, rootHeaders)
	if patchPlanRec.Code != http.StatusOK {
		t.Fatalf("patch plus to v2 = %d %s", patchPlanRec.Code, patchPlanRec.Body.String())
	}
	var patchedPlan testEnvelope[adminPlanDTO]
	if err := json.Unmarshal(patchPlanRec.Body.Bytes(), &patchedPlan); err != nil {
		t.Fatal(err)
	}
	v2BenefitID := *patchedPlan.Data.CurrentBenefitID
	if v2BenefitID == v1BenefitID || patchedPlan.Data.CurrentBenefitVersionNo != 2 {
		t.Fatalf("expected new v2 benefit, got id=%d ver=%d", v2BenefitID, patchedPlan.Data.CurrentBenefitVersionNo)
	}

	// 4b) adminPatchPlan 过期 expected_version 409 冲突响应必须带准确的 data.latest.current_benefit_id 与 current_benefit_version_no。
	stalePlanPatchRec := perform(t09FreshRouter(h), http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", plus.ID), map[string]any{
		"expected_version": plus.ConfigRev,
		"tagline":          "stale patch conflict",
	}, rootHeaders)
	if stalePlanPatchRec.Code != http.StatusConflict {
		t.Fatalf("stale plan patch = %d %s, want 409", stalePlanPatchRec.Code, stalePlanPatchRec.Body.String())
	}
	var planConflictEnv struct {
		Code string `json:"code"`
		Data struct {
			CurrentVersion int64        `json:"current_version"`
			Latest         adminPlanDTO `json:"latest"`
		} `json:"data"`
	}
	if err := json.Unmarshal(stalePlanPatchRec.Body.Bytes(), &planConflictEnv); err != nil {
		t.Fatalf("decode plan conflict: %v", err)
	}
	if planConflictEnv.Code != ErrorCodeVersionConflict ||
		planConflictEnv.Data.CurrentVersion != patchedPlan.Data.Version ||
		planConflictEnv.Data.Latest.CurrentBenefitID == nil ||
		*planConflictEnv.Data.Latest.CurrentBenefitID != v2BenefitID ||
		planConflictEnv.Data.Latest.CurrentBenefitVersionNo != 2 {
		t.Fatalf("plan 409 latest missing/wrong benefit metadata: %+v", planConflictEnv)
	}

	// 4c) 过期 V1 expected_benefit_id 调用 manual-grants/preview 返回 409 VERSION_CONFLICT 且 data.latest 含最新 v2BenefitID 与 version_no=2。
	stalePreviewRec := perform(t09FreshRouter(h), http.MethodPost, fmt.Sprintf("/api/admin/users/%d/manual-grants/preview", target.ID), map[string]any{
		"plan_id": plus.ID, "expected_benefit_id": v1BenefitID,
		"term_kind": "finite", "duration_days": 30,
	}, rootHeaders)
	if stalePreviewRec.Code != http.StatusConflict {
		t.Fatalf("stale preview = %d %s, want 409", stalePreviewRec.Code, stalePreviewRec.Body.String())
	}
	var previewConflictEnv struct {
		Code string `json:"code"`
		Data struct {
			CurrentVersion int64                        `json:"current_version"`
			Latest         adminCandidatePlanBenefitDTO `json:"latest"`
		} `json:"data"`
	}
	if err := json.Unmarshal(stalePreviewRec.Body.Bytes(), &previewConflictEnv); err != nil {
		t.Fatalf("decode stale preview conflict: %v", err)
	}
	if previewConflictEnv.Code != ErrorCodeVersionConflict ||
		previewConflictEnv.Data.CurrentVersion != 2 ||
		previewConflictEnv.Data.Latest.BenefitID != v2BenefitID ||
		previewConflictEnv.Data.Latest.VersionNo != 2 ||
		previewConflictEnv.Data.Latest.Name == "" {
		t.Fatalf("stale preview 409 latest mismatch: %+v", previewConflictEnv)
	}

	staleGrantRec := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/users/%d/manual-grants", target.ID), map[string]any{
		"request_id": "grant-stale-v1", "plan_id": plus.ID, "expected_benefit_id": v1BenefitID,
		"term_kind": "finite", "duration_days": 30, "reason": "stale",
	}, rootHeaders)
	if staleGrantRec.Code != http.StatusConflict {
		t.Fatalf("stale grant = %d %s, want 409", staleGrantRec.Code, staleGrantRec.Body.String())
	}
	var conflictErr struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(staleGrantRec.Body.Bytes(), &conflictErr)
	if conflictErr.Code != ErrorCodeVersionConflict {
		t.Fatalf("stale grant code = %q, want %q", conflictErr.Code, ErrorCodeVersionConflict)
	}

	// 5) 正确 V2 授予 + 同 request_id 幂等重放 + 同 request_id 异参数 409。
	grantBody := map[string]any{
		"request_id": "grant-ok-v2", "plan_id": plus.ID, "expected_benefit_id": v2BenefitID,
		"term_kind": "finite", "duration_days": 30, "reason": "initial grant",
	}
	g1Rec := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/users/%d/manual-grants", target.ID), grantBody, rootHeaders)
	if g1Rec.Code != http.StatusOK {
		t.Fatalf("grant v2 = %d %s", g1Rec.Code, g1Rec.Body.String())
	}
	var g1Env testEnvelope[struct {
		AssignmentID      uint `json:"assignment_id"`
		GrantID           uint `json:"grant_id"`
		ClearedDailyLimit bool `json:"cleared_daily_limit"`
		Idempotent        bool `json:"idempotent"`
	}]
	if err := json.Unmarshal(g1Rec.Body.Bytes(), &g1Env); err != nil {
		t.Fatal(err)
	}
	if !g1Env.Data.ClearedDailyLimit || g1Env.Data.Idempotent || g1Env.Data.GrantID == 0 {
		t.Fatalf("unexpected g1: %+v", g1Env.Data)
	}

	// 重放相同 request_id，应命中幂等且不增段。
	g1ReplayRec := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/users/%d/manual-grants", target.ID), grantBody, rootHeaders)
	if g1ReplayRec.Code != http.StatusOK {
		t.Fatalf("grant replay = %d %s", g1ReplayRec.Code, g1ReplayRec.Body.String())
	}
	var g1ReplayEnv testEnvelope[struct {
		GrantID    uint `json:"grant_id"`
		Idempotent bool `json:"idempotent"`
	}]
	if err := json.Unmarshal(g1ReplayRec.Body.Bytes(), &g1ReplayEnv); err != nil {
		t.Fatal(err)
	}
	if !g1ReplayEnv.Data.Idempotent || g1ReplayEnv.Data.GrantID != g1Env.Data.GrantID {
		t.Fatalf("replay mismatch: %+v vs %+v", g1ReplayEnv.Data, g1Env.Data)
	}

	// 同 request_id 异参数必须 409。
	badReplayRec := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/users/%d/manual-grants", target.ID), map[string]any{
		"request_id": "grant-ok-v2", "plan_id": plus.ID, "expected_benefit_id": v2BenefitID,
		"term_kind": "finite", "duration_days": 60, "reason": "tampered",
	}, rootHeaders)
	if badReplayRec.Code != http.StatusConflict {
		t.Fatalf("tampered request_id replay = %d %s, want 409", badReplayRec.Code, badReplayRec.Body.String())
	}

	// 6) 非人工来源（例如订单来源）禁止撤销（返回 400）。
	orderDays := int64(30)
	orderGrant, err := quota.GrantEntitlement(db, nil, quota.GrantRequest{
		UserID: target.ID, PlanID: plus.ID, BenefitID: v2BenefitID,
		SourceKind: models.EntitlementSourceOrder, SourceID: "order-99999",
		TermKind: models.EntitlementTermFinite, DurationDays: &orderDays, DurationPolicy: models.DurationPolicyCalendarDays,
		GrantedAt: t0,
	})
	if err != nil {
		t.Fatal(err)
	}
	revokeOrderRec := perform(router, http.MethodPost,
		fmt.Sprintf("/api/admin/users/%d/manual-grants/%d/revoke", target.ID, orderGrant.Grant.ID),
		map[string]any{"request_id": "rev-order-1", "reason": "cannot revoke order"}, rootHeaders)
	if revokeOrderRec.Code != http.StatusBadRequest {
		t.Fatalf("revoke order grant = %d %s, want 400", revokeOrderRec.Code, revokeOrderRec.Body.String())
	}

	// 6b) 授予后 GET /api/admin/users/:id/entitlements 与 POST .../revoke-preview 200 载荷校验（且 revoke-preview 不写库）。
	getEntAfterRec := perform(router, http.MethodGet, fmt.Sprintf("/api/admin/users/%d/entitlements", target.ID), nil, rootHeaders)
	if getEntAfterRec.Code != http.StatusOK {
		t.Fatalf("GET entitlements (after grant) = %d %s", getEntAfterRec.Code, getEntAfterRec.Body.String())
	}
	var entAfterEnv testEnvelope[adminUserEntitlementsDTO]
	if err := json.Unmarshal(getEntAfterRec.Body.Bytes(), &entAfterEnv); err != nil {
		t.Fatalf("decode entitlements after grant: %v", err)
	}
	if entAfterEnv.Data.DailyLimit != 0 || len(entAfterEnv.Data.Projection.SourceSummary) != 2 || len(entAfterEnv.Data.Grants) != 2 {
		t.Fatalf("unexpected entitlements after grants: %+v", entAfterEnv.Data)
	}
	revPreviewRec := perform(router, http.MethodPost,
		fmt.Sprintf("/api/admin/users/%d/manual-grants/%d/revoke-preview", target.ID, g1Env.Data.GrantID),
		nil, rootHeaders)
	if revPreviewRec.Code != http.StatusOK {
		t.Fatalf("revoke-preview = %d %s", revPreviewRec.Code, revPreviewRec.Body.String())
	}
	var revPrevEnv testEnvelope[quota.RevokePreview]
	if err := json.Unmarshal(revPreviewRec.Body.Bytes(), &revPrevEnv); err != nil {
		t.Fatalf("decode revoke-preview: %v", err)
	}
	if revPrevEnv.Data.GrantID != g1Env.Data.GrantID || revPrevEnv.Data.PlanID != plus.ID ||
		revPrevEnv.Data.BenefitID != v2BenefitID || revPrevEnv.Data.RemovedDurationSeconds <= 0 ||
		len(revPrevEnv.Data.Affected) != 2 {
		t.Fatalf("unexpected revoke-preview payload: %+v", revPrevEnv.Data)
	}
	var revCountBefore int64
	db.Model(&models.MembershipRevocation{}).Count(&revCountBefore)
	if revCountBefore != 0 {
		t.Fatalf("revoke-preview wrote %d revocations, want 0", revCountBefore)
	}

	// 7) 合法撤销人工授予 + 同 request_id 幂等重放 + 新 request_id 重复撤销 409。
	revBody := map[string]any{"request_id": "rev-manual-1", "reason": "ops rollback"}
	revRec := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/users/%d/manual-grants/%d/revoke", target.ID, g1Env.Data.GrantID), revBody, rootHeaders)
	if revRec.Code != http.StatusOK {
		t.Fatalf("revoke manual = %d %s", revRec.Code, revRec.Body.String())
	}
	revReplayRec := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/users/%d/manual-grants/%d/revoke", target.ID, g1Env.Data.GrantID), revBody, rootHeaders)
	if revReplayRec.Code != http.StatusOK {
		t.Fatalf("revoke replay = %d %s", revReplayRec.Code, revReplayRec.Body.String())
	}
	var revReplayEnv testEnvelope[struct {
		Idempotent bool `json:"idempotent"`
	}]
	_ = json.Unmarshal(revReplayRec.Body.Bytes(), &revReplayEnv)
	if !revReplayEnv.Data.Idempotent {
		t.Fatalf("expected idempotent revoke replay, got %s", revReplayRec.Body.String())
	}
	revAgainRec := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/users/%d/manual-grants/%d/revoke", target.ID, g1Env.Data.GrantID),
		map[string]any{"request_id": "rev-manual-2", "reason": "second attempt"}, rootHeaders)
	if revAgainRec.Code != http.StatusConflict {
		t.Fatalf("second revoke with new request_id = %d %s, want 409", revAgainRec.Code, revAgainRec.Body.String())
	}

	// 8) 同一 Root 将同一 request_id 跨目标用户复用于 manual-grants 与 revoke 均返回 409（绝不返回 500）。
	target2 := t09CreateUser(t, db, "t09-target2@example.test", models.UserRoleUser, nil, 0)
	crossRouter := t09FreshRouter(h)
	crossGrantRec := perform(crossRouter, http.MethodPost, fmt.Sprintf("/api/admin/users/%d/manual-grants", target2.ID), map[string]any{
		"request_id": "grant-ok-v2", "plan_id": plus.ID, "expected_benefit_id": v2BenefitID,
		"term_kind": "finite", "duration_days": 30, "reason": "cross-target reuse",
	}, rootHeaders)
	if crossGrantRec.Code != http.StatusConflict {
		t.Fatalf("cross-target manual-grant request_id reuse = %d %s, want 409", crossGrantRec.Code, crossGrantRec.Body.String())
	}
	gTarget2Rec := perform(crossRouter, http.MethodPost, fmt.Sprintf("/api/admin/users/%d/manual-grants", target2.ID), map[string]any{
		"request_id": "grant-target2-ok", "plan_id": plus.ID, "expected_benefit_id": v2BenefitID,
		"term_kind": "finite", "duration_days": 30, "reason": "for revoke cross-target test",
	}, rootHeaders)
	if gTarget2Rec.Code != http.StatusOK {
		t.Fatalf("grant target2 = %d %s", gTarget2Rec.Code, gTarget2Rec.Body.String())
	}
	var gTarget2Env testEnvelope[struct {
		GrantID uint `json:"grant_id"`
	}]
	_ = json.Unmarshal(gTarget2Rec.Body.Bytes(), &gTarget2Env)
	crossRevokeRec := perform(crossRouter, http.MethodPost, fmt.Sprintf("/api/admin/users/%d/manual-grants/%d/revoke", target2.ID, gTarget2Env.Data.GrantID), map[string]any{
		"request_id": "rev-manual-1", "reason": "cross-target revoke reuse",
	}, rootHeaders)
	if crossRevokeRec.Code != http.StatusConflict {
		t.Fatalf("cross-target revoke request_id reuse = %d %s, want 409", crossRevokeRec.Code, crossRevokeRec.Body.String())
	}
}

// TestT09_1_VersionZeroDriftMiddleRevokeAndPermanentFallback 端到端覆盖 PRD T09.1：
// 1. V1 剩 30 天续 V2 90 天后再发 V3：整段按 V1 -> V2 -> free 切换，绝不混拼也不漂移到 V3；
// 2. 仅改套餐展示名/标语/价格不新建权益版且历史表记录 benefit_id；内置 free/plus code 禁止修改；
// 3. Root 赠 V2 30 天用 10 天后有已付 V3 90 天，撤销 V2 保留已用 10 天且 V3 立即接续走满 90 天；
// 4. 永久 V1 叠加异版限时 V2，限时结束后自动回落永久 V1（而非最新 V3）；同版有限 CDK 仅记 noop。
func TestT09_1_VersionZeroDriftMiddleRevokeAndPermanentFallback(t *testing.T) {
	t0 := time.Date(2026, 7, 1, 2, 0, 0, 0, time.UTC)
	db, clock, h, router, _, rootHeaders := newT09HTTPFixture(t, t0)

	var freePlan, plusPlan models.Plan
	if err := db.First(&freePlan, "code = ?", models.PlanCodeFree).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(&plusPlan, "code = ?", models.PlanCodePlus).Error; err != nil {
		t.Fatal(err)
	}

	// 内置 free / plus code 不可改名。
	for _, builtin := range []models.Plan{freePlan, plusPlan} {
		rec := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", builtin.ID), map[string]any{
			"expected_version": builtin.ConfigRev,
			"code":             builtin.Code + "_renamed",
		}, rootHeaders)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("rename built-in %s = %d %s, want 400", builtin.Code, rec.Code, rec.Body.String())
		}
	}

	// 发布 V1: mailboxes_total=500, api_call_daily=10000
	patchV1 := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", plusPlan.ID), map[string]any{
		"expected_version":    plusPlan.ConfigRev,
		"quota_json":          `{"mailboxes_total":500,"api_call_daily":10000}`,
		"price_monthly_cents": 1000, "price_quarterly_cents": 2700,
	}, rootHeaders)
	if patchV1.Code != http.StatusOK {
		t.Fatalf("patch V1 = %d %s", patchV1.Code, patchV1.Body.String())
	}
	var pV1 testEnvelope[adminPlanDTO]
	_ = json.Unmarshal(patchV1.Body.Bytes(), &pV1)
	v1BenefitID := *pV1.Data.CurrentBenefitID

	// 仅改非权益展示字段（tagline），current_benefit_id 必须保持不变且配置历史带 benefit_id。
	patchCopy := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", plusPlan.ID), map[string]any{
		"expected_version": pV1.Data.Version,
		"tagline":          "pure copy update",
	}, rootHeaders)
	if patchCopy.Code != http.StatusOK {
		t.Fatalf("patch copy = %d %s", patchCopy.Code, patchCopy.Body.String())
	}
	var pCopy testEnvelope[adminPlanDTO]
	_ = json.Unmarshal(patchCopy.Body.Bytes(), &pCopy)
	if pCopy.Data.CurrentBenefitID == nil || *pCopy.Data.CurrentBenefitID != v1BenefitID {
		t.Fatalf("non-benefit edit changed benefit_id: got %v, want %d", pCopy.Data.CurrentBenefitID, v1BenefitID)
	}
	histRec := perform(router, http.MethodGet, fmt.Sprintf("/api/admin/plans/%d/history", plusPlan.ID), nil, rootHeaders)
	if histRec.Code != http.StatusOK {
		t.Fatalf("plan history = %d %s", histRec.Code, histRec.Body.String())
	}
	var histEnv testEnvelope[struct {
		Items []struct {
			Version   int64 `json:"version"`
			BenefitID *uint `json:"benefit_id"`
		} `json:"items"`
	}]
	_ = json.Unmarshal(histRec.Body.Bytes(), &histEnv)
	if len(histEnv.Data.Items) == 0 || histEnv.Data.Items[0].BenefitID == nil || *histEnv.Data.Items[0].BenefitID != v1BenefitID {
		t.Fatalf("plan history missing benefit_id=%d: %+v", v1BenefitID, histEnv.Data.Items)
	}

	// 用户 A：获得 V1 30 天。
	userA := t09CreateUser(t, db, "t09-vdrift@example.test", models.UserRoleUser, nil, 0)
	userAHeaders := quotaLogin(t, router, userA.Email)
	gV1 := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/users/%d/manual-grants", userA.ID), map[string]any{
		"request_id": "ua-v1-30d", "plan_id": plusPlan.ID, "expected_benefit_id": v1BenefitID,
		"term_kind": "finite", "duration_days": 30, "reason": "v1 30d",
	}, rootHeaders)
	if gV1.Code != http.StatusOK {
		t.Fatalf("grant ua V1 = %d %s", gV1.Code, gV1.Body.String())
	}

	// 发布 V2: mailboxes_total=300, api_call_daily=20000
	patchV2 := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", plusPlan.ID), map[string]any{
		"expected_version": pCopy.Data.Version,
		"quota_json":       `{"mailboxes_total":300,"api_call_daily":20000}`,
	}, rootHeaders)
	if patchV2.Code != http.StatusOK {
		t.Fatalf("patch V2 = %d %s", patchV2.Code, patchV2.Body.String())
	}
	var pV2 testEnvelope[adminPlanDTO]
	_ = json.Unmarshal(patchV2.Body.Bytes(), &pV2)
	v2BenefitID := *pV2.Data.CurrentBenefitID

	// 用户 A 余额购入 V2 季度（90 天），排在 V1 之后。
	if err := db.Create(&models.CreditLedger{UserID: userA.ID, Reason: models.CreditReasonCdkRedeem, RefID: "ua-wallet-fund", DeltaCents: 10000}).Error; err != nil {
		t.Fatal(err)
	}
	buyV2 := perform(router, http.MethodPost, "/api/billing/checkout", map[string]any{
		"kind": "plan", "request_id": "ua-buy-v2-q", "plan_id": plusPlan.ID,
		"duration": "quarterly", "provider": "wallet", "expected_cents": 2700, "expected_benefit_id": v2BenefitID,
	}, userAHeaders)
	if buyV2.Code != http.StatusCreated {
		t.Fatalf("buy V2 = %d %s", buyV2.Code, buyV2.Body.String())
	}

	// 中间赠段撤销准备（仍在 V2 期间）：用户 B 真正获 Root V2（300/20000）30 天，随后发布 V3 后再买已付 V3（100/50000）90 天。
	userB := t09CreateUser(t, db, "t09-midrev@example.test", models.UserRoleUser, nil, 0)
	userBHeaders := quotaLogin(t, router, userB.Email)
	gMid := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/users/%d/manual-grants", userB.ID), map[string]any{
		"request_id": "ub-v2-30d", "plan_id": plusPlan.ID, "expected_benefit_id": v2BenefitID,
		"term_kind": "finite", "duration_days": 30, "reason": "promo v2 30d",
	}, rootHeaders)
	if gMid.Code != http.StatusOK {
		t.Fatalf("grant ub manual v2 = %d %s", gMid.Code, gMid.Body.String())
	}
	var gMidEnv testEnvelope[struct {
		GrantID uint `json:"grant_id"`
	}]
	_ = json.Unmarshal(gMid.Body.Bytes(), &gMidEnv)

	// 发布 V3: mailboxes_total=100, api_call_daily=50000（新 router 避开单用户 5 次突发限流）
	patchV3 := perform(t09FreshRouter(h), http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", plusPlan.ID), map[string]any{
		"expected_version": pV2.Data.Version,
		"quota_json":       `{"mailboxes_total":100,"api_call_daily":50000}`,
	}, rootHeaders)
	if patchV3.Code != http.StatusOK {
		t.Fatalf("patch V3 = %d %s", patchV3.Code, patchV3.Body.String())
	}
	var pV3 testEnvelope[adminPlanDTO]
	_ = json.Unmarshal(patchV3.Body.Bytes(), &pV3)
	v3BenefitID := *pV3.Data.CurrentBenefitID

	// 用户 B 钱包已付购入 V3 季度（90 天），排在 V2 30 天之后。
	if err := db.Create(&models.CreditLedger{UserID: userB.ID, Reason: models.CreditReasonCdkRedeem, RefID: "ub-wallet-fund", DeltaCents: 10000}).Error; err != nil {
		t.Fatal(err)
	}
	buyPaid := perform(router, http.MethodPost, "/api/billing/checkout", map[string]any{
		"kind": "plan", "request_id": "ub-buy-v3-q", "plan_id": plusPlan.ID,
		"duration": "quarterly", "provider": "wallet", "expected_cents": 2700, "expected_benefit_id": v3BenefitID,
	}, userBHeaders)
	if buyPaid.Code != http.StatusCreated {
		t.Fatalf("ub buy paid v3 = %d %s", buyPaid.Code, buyPaid.Body.String())
	}

	// V1 期间（t0+15d）：严格 V1 (500 / 10000)，不混拼。
	clock.Set(t0.AddDate(0, 0, 15))
	u15 := t09QuotaUsageByDim(t, router, userAHeaders)
	if u15["mailboxes_total"].Limit != 500 || u15["api_call_daily"].Limit != 10000 {
		t.Fatalf("at +15d want V1 (500/10000), got %d/%d", u15["mailboxes_total"].Limit, u15["api_call_daily"].Limit)
	}

	// 界点（t0+30d）：严格切换完整 V2 (300 / 20000)。
	clock.Set(t0.AddDate(0, 0, 30))
	u30 := t09QuotaUsageByDim(t, router, userAHeaders)
	if u30["mailboxes_total"].Limit != 300 || u30["api_call_daily"].Limit != 20000 {
		t.Fatalf("at +30d want V2 (300/20000), got %d/%d", u30["mailboxes_total"].Limit, u30["api_call_daily"].Limit)
	}

	// 90 天结束（t0+120d）：回落 free（绝不漂移到 V3 100/50000）。
	clock.Set(t0.AddDate(0, 0, 120))
	u120 := t09QuotaUsageByDim(t, router, userAHeaders)
	if u120["mailboxes_total"].Limit == 100 || u120["api_call_daily"].Limit == 50000 {
		t.Fatalf("at +120d drifted to V3: %d/%d", u120["mailboxes_total"].Limit, u120["api_call_daily"].Limit)
	}

	// 中间赠段撤销验证：第 5 天用户 B 处于 V2（300/20000），第 10 天撤 V2 后配额立刻切到 V3（100/50000）且走满 90 天。
	clock.Set(t0.AddDate(0, 0, 5))
	uB5 := t09QuotaUsageByDim(t, router, userBHeaders)
	if uB5["mailboxes_total"].Limit != 300 || uB5["api_call_daily"].Limit != 20000 {
		t.Fatalf("userB at +5d before revoke want V2 (300/20000), got %d/%d", uB5["mailboxes_total"].Limit, uB5["api_call_daily"].Limit)
	}

	// 第 10 天撤销人工段 V2。
	tDay10 := t0.AddDate(0, 0, 10)
	clock.Set(tDay10)
	revMid := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/users/%d/manual-grants/%d/revoke", userB.ID, gMidEnv.Data.GrantID), map[string]any{
		"request_id": "ub-rev-mid", "reason": "revoke promo",
	}, rootHeaders)
	if revMid.Code != http.StatusOK {
		t.Fatalf("revoke middle = %d %s", revMid.Code, revMid.Body.String())
	}
	var revMidEnv testEnvelope[struct {
		Affected     []quota.RescheduleDiffItem `json:"affected"`
		Entitlements struct {
			Projection quota.MembershipProjection `json:"projection"`
		} `json:"entitlements"`
	}]
	if err := json.Unmarshal(revMid.Body.Bytes(), &revMidEnv); err != nil {
		t.Fatal(err)
	}
	if len(revMidEnv.Data.Affected) != 2 || revMidEnv.Data.Affected[0].Action != "truncated" || revMidEnv.Data.Affected[1].Action != "shifted" {
		t.Fatalf("expected [truncated, shifted] diff, got %+v", revMidEnv.Data.Affected)
	}
	wantNewEnd := tDay10.AddDate(0, 0, 90)
	if !revMidEnv.Data.Affected[0].NewEnd.Equal(tDay10) ||
		!revMidEnv.Data.Affected[1].NewStart.Equal(tDay10) ||
		!revMidEnv.Data.Affected[1].NewEnd.Equal(wantNewEnd) {
		t.Fatalf("reschedule diff = %+v, want truncated->%s and shifted=[%s, %s)",
			revMidEnv.Data.Affected, tDay10, tDay10, wantNewEnd)
	}
	if revMidEnv.Data.Entitlements.Projection.BenefitID == nil || *revMidEnv.Data.Entitlements.Projection.BenefitID != v3BenefitID {
		t.Fatalf("after revoking V2 projection benefit = %v, want V3(%d)", revMidEnv.Data.Entitlements.Projection.BenefitID, v3BenefitID)
	}
	uBAfterRevoke := t09QuotaUsageByDim(t, router, userBHeaders)
	if uBAfterRevoke["mailboxes_total"].Limit != 100 || uBAfterRevoke["api_call_daily"].Limit != 50000 {
		t.Fatalf("userB right after revoking V2 want V3 (100/50000), got %d/%d",
			uBAfterRevoke["mailboxes_total"].Limit, uBAfterRevoke["api_call_daily"].Limit)
	}

	// 永久异版限时回落：用户 C 持有永久 V1 底座，再获异版限时 V3 10 天；10 天内为 V3，第 10 天回落永久 V1。
	clock.Set(t0)
	userC := t09CreateUser(t, db, "t09-permfall@example.test", models.UserRoleUser, nil, 0)
	userCHeaders := quotaLogin(t, router, userC.Email)
	if _, err := quota.GrantEntitlement(db, nil, quota.GrantRequest{
		UserID: userC.ID, PlanID: plusPlan.ID, BenefitID: v1BenefitID,
		SourceKind: models.EntitlementSourceRootAssignment, SourceID: "uc-perm-v1",
		TermKind: models.EntitlementTermPermanent, DurationPolicy: models.DurationPolicyPermanent,
		GrantedAt: t0,
	}); err != nil {
		t.Fatal(err)
	}
	// 同版有限授予记 noop_covered_by_permanent，不插入 timed 段。
	sameDays := int64(7)
	noopRes, err := quota.GrantEntitlement(db, nil, quota.GrantRequest{
		UserID: userC.ID, PlanID: plusPlan.ID, BenefitID: v1BenefitID,
		SourceKind: models.EntitlementSourceCDKRedemption, SourceID: "uc-same-cdk",
		TermKind: models.EntitlementTermFinite, DurationDays: &sameDays, DurationPolicy: models.DurationPolicyCalendarDays,
		GrantedAt: t0,
	})
	if err != nil || noopRes.Grant.Effect != models.EntitlementEffectNoopCoveredByPermanent || noopRes.Schedule != nil {
		t.Fatalf("same-version finite over permanent = %+v err=%v", noopRes, err)
	}
	// 异版限时 V3 10 天。
	diffRec := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/users/%d/manual-grants", userC.ID), map[string]any{
		"request_id": "uc-diff-v3-10d", "plan_id": plusPlan.ID, "expected_benefit_id": v3BenefitID,
		"term_kind": "finite", "duration_days": 10, "reason": "trial v3",
	}, rootHeaders)
	if diffRec.Code != http.StatusOK {
		t.Fatalf("diff v3 over perm v1 = %d %s", diffRec.Code, diffRec.Body.String())
	}
	uCDuring := t09QuotaUsageByDim(t, router, userCHeaders)
	if uCDuring["mailboxes_total"].Limit != 100 || uCDuring["api_call_daily"].Limit != 50000 {
		t.Fatalf("during diff timed want V3 (100/50000), got %d/%d", uCDuring["mailboxes_total"].Limit, uCDuring["api_call_daily"].Limit)
	}
	clock.Set(t0.AddDate(0, 0, 10))
	uCAfter := t09QuotaUsageByDim(t, router, userCHeaders)
	if uCAfter["mailboxes_total"].Limit != 500 || uCAfter["api_call_daily"].Limit != 10000 {
		t.Fatalf("after diff timed expired want fallback to permanent V1 (500/10000), got %d/%d",
			uCAfter["mailboxes_total"].Limit, uCAfter["api_call_daily"].Limit)
	}
}

// TestT09_2_ConcurrentCDKLastSlotDuplicateEpayAndCrossTierMonthlyAllowance 端到端覆盖 PRD T09.2：
// 1. 无 AdminCodes 权限的管理员即便有 AdminPlans 也不可发码；CDK 签发冻结版本，改版后旧码仍兑旧版；多人并发抢最后一格仅 1 人成功；
// 2. Checkout 锁版校验与重复 epay 回调幂等不重发；
// 3. 跨档独立走时（Pro 180 天 + Max 30 天，第 10 天撤 Max 后 Pro 余 170 天）与同月域名抵扣不因换档重置。
func TestT09_2_ConcurrentCDKLastSlotDuplicateEpayAndCrossTierMonthlyAllowance(t *testing.T) {
	t0 := time.Date(2026, 8, 5, 2, 0, 0, 0, time.UTC)
	db, clock, h, router, _, rootHeaders := newT09HTTPFixture(t, t0)

	var plusPlan, proPlan, maxPlan models.Plan
	if err := db.First(&plusPlan, "code = ?", models.PlanCodePlus).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(&proPlan, "code = ?", models.PlanCodePro).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(&maxPlan, "code = ?", models.PlanCodeMax).Error; err != nil {
		t.Fatal(err)
	}

	// 1) 仅有 AdminPlans 无 AdminCodes 不可发码（404 隐匿）。
	plansOnlyAdmin := t09CreateUser(t, db, "t09-plans-only@example.test", models.UserRoleAdmin,
		models.AdminPermissions{models.AdminPlans}, 0)
	plansOnlyHeaders := quotaLogin(t, router, plansOnlyAdmin.Email)
	noCodeRec := perform(router, http.MethodPost, "/api/admin/cdks", map[string]any{
		"type": "plan", "payload": map[string]any{"plan_id": plusPlan.ID, "duration_days": 30},
		"max_uses": 1, "count": 1, "expected_benefit_id": *plusPlan.CurrentBenefitID,
	}, plansOnlyHeaders)
	if noCodeRec.Code != http.StatusNotFound {
		t.Fatalf("plans-only admin create cdk = %d %s, want 404", noCodeRec.Code, noCodeRec.Body.String())
	}

	// 2) Root 签发 1 张 max_uses=1 的 Plus V1 码，随后升级 Plus 到 V2；2 人并发兑最后一格仅 1 人成功且锁定 V1。
	v1BenefitID := *plusPlan.CurrentBenefitID
	issueRec := perform(router, http.MethodPost, "/api/admin/cdks", map[string]any{
		"type": "plan", "payload": map[string]any{"plan_id": plusPlan.ID, "duration_days": 30},
		"max_uses": 1, "count": 1, "expected_benefit_id": v1BenefitID,
	}, rootHeaders)
	if issueRec.Code != http.StatusCreated {
		t.Fatalf("issue cdk = %d %s", issueRec.Code, issueRec.Body.String())
	}
	var issueEnv testEnvelope[struct {
		Items []struct {
			Code        string `json:"code"`
			IssueSpecID *uint  `json:"issue_spec_id"`
			BenefitID   *uint  `json:"benefit_id"`
		} `json:"items"`
	}]
	_ = json.Unmarshal(issueRec.Body.Bytes(), &issueEnv)
	if len(issueEnv.Data.Items) != 1 || issueEnv.Data.Items[0].IssueSpecID == nil || *issueEnv.Data.Items[0].BenefitID != v1BenefitID {
		t.Fatalf("unexpected issued cdk: %+v", issueEnv.Data.Items)
	}
	plainCode := issueEnv.Data.Items[0].Code

	// 改版 Plus -> V2 后，拿旧 V1 expected_benefit_id 发码必须 409 VERSION_CONFLICT。
	patchPlus := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", plusPlan.ID), map[string]any{
		"expected_version": plusPlan.ConfigRev,
		"quota_json":       `{"mailboxes_total":999,"api_call_daily":99999}`,
	}, rootHeaders)
	if patchPlus.Code != http.StatusOK {
		t.Fatalf("patch plus v2 = %d %s", patchPlus.Code, patchPlus.Body.String())
	}
	staleIssue := perform(router, http.MethodPost, "/api/admin/cdks", map[string]any{
		"type": "plan", "payload": map[string]any{"plan_id": plusPlan.ID, "duration_days": 30},
		"max_uses": 1, "count": 1, "expected_benefit_id": v1BenefitID,
	}, rootHeaders)
	if staleIssue.Code != http.StatusConflict {
		t.Fatalf("stale cdk issue = %d %s, want 409", staleIssue.Code, staleIssue.Body.String())
	}

	// 两人并发抢兑最后一格（复用 rawRouter 避免并发改 RateLimiter）。
	u1 := t09CreateUser(t, db, "t09-race-1@example.test", models.UserRoleUser, nil, 0)
	u2 := t09CreateUser(t, db, "t09-race-2@example.test", models.UserRoleUser, nil, 0)
	h1 := quotaLogin(t, router, u1.Email)
	h2 := quotaLogin(t, router, u2.Email)
	rawRouter := NewRouter(h)

	codes := [2]int{}
	startGate := make(chan struct{})
	var wg sync.WaitGroup
	for idx, hdrs := range []map[string]string{h1, h2} {
		wg.Add(1)
		go func(i int, headers map[string]string) {
			defer wg.Done()
			<-startGate
			rec := perform(rawRouter, http.MethodPost, "/api/cdk/redeem", map[string]any{"code": plainCode}, headers)
			codes[i] = rec.Code
		}(idx, hdrs)
	}
	close(startGate)
	wg.Wait()

	okCount, rejectCount := 0, 0
	for _, code := range codes {
		switch code {
		case http.StatusOK:
			okCount++
		case http.StatusConflict, http.StatusBadRequest:
			rejectCount++
		default:
			t.Fatalf("concurrent last-slot redeem unexpected status %d (all=%v), want 200 or 409/400", code, codes)
		}
	}
	if okCount != 1 || rejectCount != 1 {
		t.Fatalf("concurrent last-slot redeem statuses = %v, want one 200 and one 409/400", codes)
	}
	var cdkGrants []models.MembershipGrant
	if err := db.Where("source_kind = ?", models.EntitlementSourceCDKRedemption).Find(&cdkGrants).Error; err != nil {
		t.Fatal(err)
	}
	if len(cdkGrants) != 1 || cdkGrants[0].BenefitID != v1BenefitID {
		t.Fatalf("expected 1 CDK grant locked to V1(%d), got %+v", v1BenefitID, cdkGrants)
	}

	// 3) Checkout expected_benefit_id 校验与重复 epay 回调幂等不重发。
	sealedKey, err := h.Secrets.Seal("t09-epay-secret")
	if err != nil {
		t.Fatal(err)
	}
	bs, err := appdb.EnsureBillingSettings(db)
	if err != nil {
		t.Fatal(err)
	}
	bs.EpayGatewayURL = "https://pay.example.test/submit.php"
	bs.EpayPID = "2002"
	bs.EpayKey = sealedKey
	bs.EpayChannel = models.EpayChannelAlipay
	if err := db.Save(bs).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(&plusPlan, plusPlan.ID).Error; err != nil {
		t.Fatal(err)
	}
	v2BenefitID := *plusPlan.CurrentBenefitID
	buyer := t09CreateUser(t, db, "t09-epay-buyer@example.test", models.UserRoleUser, nil, 0)
	buyerHeaders := quotaLogin(t, router, buyer.Email)

	// 过期 expected_benefit_id 下单必须 409。
	staleCheckout := perform(router, http.MethodPost, "/api/billing/checkout", map[string]any{
		"kind": "plan", "request_id": "epay-stale-1", "plan_id": plusPlan.ID,
		"duration": "monthly", "provider": "epay", "expected_cents": plusPlan.PriceMonthlyCents,
		"expected_benefit_id": v1BenefitID,
	}, buyerHeaders)
	if staleCheckout.Code != http.StatusConflict {
		t.Fatalf("stale checkout = %d %s, want 409", staleCheckout.Code, staleCheckout.Body.String())
	}

	// 现行 V2 下单成功，锁死 V2 权益版。
	okCheckout := perform(router, http.MethodPost, "/api/billing/checkout", map[string]any{
		"kind": "plan", "request_id": "epay-ok-1", "plan_id": plusPlan.ID,
		"duration": "monthly", "provider": "epay", "expected_cents": plusPlan.PriceMonthlyCents,
		"expected_benefit_id": v2BenefitID,
	}, buyerHeaders)
	if okCheckout.Code != http.StatusCreated {
		t.Fatalf("epay checkout = %d %s", okCheckout.Code, okCheckout.Body.String())
	}
	var chkEnv testEnvelope[struct {
		Order struct {
			ID        uint   `json:"id"`
			OrderNo   string `json:"order_no"`
			BenefitID *uint  `json:"benefit_id"`
		} `json:"order"`
	}]
	_ = json.Unmarshal(okCheckout.Body.Bytes(), &chkEnv)
	if chkEnv.Data.Order.BenefitID == nil || *chkEnv.Data.Order.BenefitID != v2BenefitID {
		t.Fatalf("order did not lock benefit_id=%d: %+v", v2BenefitID, chkEnv.Data.Order)
	}

	// 下单后再改版 Plus -> V3；两次相同 epay 回调只发 1 段 V2 且幂等返回 success。
	if rec := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", plusPlan.ID), map[string]any{
		"expected_version": plusPlan.ConfigRev,
		"quota_json":       `{"mailboxes_total":123,"api_call_daily":12345}`,
	}, rootHeaders); rec.Code != http.StatusOK {
		t.Fatalf("patch plus v3 = %d %s", rec.Code, rec.Body.String())
	}
	moneyStr := fmt.Sprintf("%.2f", float64(plusPlan.PriceMonthlyCents)/100.0)
	cbParams := map[string]string{
		"pid": "2002", "type": "alipay", "out_trade_no": chkEnv.Data.Order.OrderNo,
		"trade_no": "T09-TRADE-1", "trade_status": "TRADE_SUCCESS", "money": moneyStr,
	}
	cbParams["sign"] = billing.SignParams(cbParams, "t09-epay-secret")
	cbParams["sign_type"] = "MD5"
	qvals := url.Values{}
	for k, v := range cbParams {
		qvals.Set(k, v)
	}
	for attempt := 1; attempt <= 2; attempt++ {
		cbRec := perform(router, http.MethodGet, "/api/callbacks/payments/epay?"+qvals.Encode(), nil, nil)
		if cbRec.Code != http.StatusOK || cbRec.Body.String() != "success" {
			t.Fatalf("epay callback #%d = %d %q", attempt, cbRec.Code, cbRec.Body.String())
		}
	}
	var orderGrants []models.MembershipGrant
	if err := db.Where("user_id = ? AND source_kind = ?", buyer.ID, models.EntitlementSourceOrder).Find(&orderGrants).Error; err != nil {
		t.Fatal(err)
	}
	if len(orderGrants) != 1 || orderGrants[0].BenefitID != v2BenefitID {
		t.Fatalf("expected 1 order grant locked to V2(%d), got %+v", v2BenefitID, orderGrants)
	}

	// 4) 跨档独立走时 + 同月域名抵扣不重置（26 已用：Max 500 -> 474；撤 Max 后 Pro 100 -> 74 且 Pro 剩 170 天）。
	if rec := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", proPlan.ID), map[string]any{
		"expected_version": proPlan.ConfigRev, "domain_free_monthly": 100,
	}, rootHeaders); rec.Code != http.StatusOK {
		t.Fatalf("patch pro allowance = %d %s", rec.Code, rec.Body.String())
	}
	if rec := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", maxPlan.ID), map[string]any{
		"expected_version": maxPlan.ConfigRev, "domain_free_monthly": 500,
	}, rootHeaders); rec.Code != http.StatusOK {
		t.Fatalf("patch max allowance = %d %s", rec.Code, rec.Body.String())
	}
	_ = db.First(&proPlan, proPlan.ID).Error
	_ = db.First(&maxPlan, maxPlan.ID).Error

	uCross := t09CreateUser(t, db, "t09-crosstier@example.test", models.UserRoleUser, nil, 0)
	uCrossHeaders := quotaLogin(t, router, uCross.Email)
	proDays := int64(180)
	if _, err := quota.GrantEntitlement(db, nil, quota.GrantRequest{
		UserID: uCross.ID, PlanID: proPlan.ID, BenefitID: *proPlan.CurrentBenefitID,
		SourceKind: models.EntitlementSourceOrder, SourceID: "cross-pro-180",
		TermKind: models.EntitlementTermFinite, DurationDays: &proDays, DurationPolicy: models.DurationPolicyCalendarDays,
		GrantedAt: t0,
	}); err != nil {
		t.Fatal(err)
	}
	maxGrantRec := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/users/%d/manual-grants", uCross.ID), map[string]any{
		"request_id": "cross-max-30", "plan_id": maxPlan.ID, "expected_benefit_id": *maxPlan.CurrentBenefitID,
		"term_kind": "finite", "duration_days": 30, "reason": "max trial",
	}, rootHeaders)
	if maxGrantRec.Code != http.StatusOK {
		t.Fatalf("grant cross max = %d %s", maxGrantRec.Code, maxGrantRec.Body.String())
	}
	var maxGrantEnv testEnvelope[struct {
		GrantID uint `json:"grant_id"`
	}]
	_ = json.Unmarshal(maxGrantRec.Body.Bytes(), &maxGrantEnv)

	// 本月已使用 26 个域名抵扣（按站点业务月桶 2026-08 记账）。
	if err := db.Create(&models.WalletOperation{
		UserID: uCross.ID, Kind: "domain_purchase", Ref: "cross-used-26", Fingerprint: "fp26",
		Status: "delivered", MonthKey: h.calendar().MonthKey(t0), Quantity: 26, Covered: 26, CreatedAt: t0.Add(time.Hour),
	}).Error; err != nil {
		t.Fatal(err)
	}

	// 第 10 天：当前为 Max（500 - 26 = 474）。
	t10 := t0.AddDate(0, 0, 10)
	clock.Set(t10)
	balMax := perform(router, http.MethodGet, "/api/billing/balance", nil, uCrossHeaders)
	if balMax.Code != http.StatusOK {
		t.Fatalf("balance max = %d %s", balMax.Code, balMax.Body.String())
	}
	var balEnv testEnvelope[struct {
		DomainFreeRemaining int64 `json:"domain_free_remaining"`
		EffectivePlan       *struct {
			ID uint `json:"id"`
		} `json:"effective_plan"`
		PlanExpiresAt *time.Time `json:"plan_expires_at"`
	}]
	_ = json.Unmarshal(balMax.Body.Bytes(), &balEnv)
	if balEnv.Data.EffectivePlan == nil || balEnv.Data.EffectivePlan.ID != maxPlan.ID || balEnv.Data.DomainFreeRemaining != 474 {
		t.Fatalf("during Max want plan=%d remaining=474, got %+v", maxPlan.ID, balEnv.Data)
	}

	// 撤销 Max 后立刻回到 Pro：余量 100 - 26 = 74（未重置），且 Pro 截止仍为 t0+180d（即剩 170 天，未因 Max 覆盖停表）。
	if rec := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/users/%d/manual-grants/%d/revoke", uCross.ID, maxGrantEnv.Data.GrantID), map[string]any{
		"request_id": "cross-rev-max", "reason": "end max trial",
	}, rootHeaders); rec.Code != http.StatusOK {
		t.Fatalf("revoke cross max = %d %s", rec.Code, rec.Body.String())
	}
	balPro := perform(router, http.MethodGet, "/api/billing/balance", nil, uCrossHeaders)
	if balPro.Code != http.StatusOK {
		t.Fatalf("balance pro = %d %s", balPro.Code, balPro.Body.String())
	}
	_ = json.Unmarshal(balPro.Body.Bytes(), &balEnv)
	wantProEnd := t0.AddDate(0, 0, 180)
	if balEnv.Data.EffectivePlan == nil || balEnv.Data.EffectivePlan.ID != proPlan.ID ||
		balEnv.Data.DomainFreeRemaining != 74 || balEnv.Data.PlanExpiresAt == nil || !balEnv.Data.PlanExpiresAt.Equal(wantProEnd) {
		t.Fatalf("after Max revoke want Pro(%d) remaining=74 end=%s, got %+v", proPlan.ID, wantProEnd, balEnv.Data)
	}
}

// TestT09_Compat9_DailyLimit1000VsPlan10000AcrossFourSources 逐项对照兼容提案 §9.3：
// 旧日限 1000 与套餐 10000 下，四类来源（支付、人工、CDK、中奖）的排队、生效、回滚、撤销与单维覆盖行为矩阵。
func TestT09_Compat9_DailyLimit1000VsPlan10000AcrossFourSources(t *testing.T) {
	t0 := time.Date(2026, 9, 1, 2, 0, 0, 0, time.UTC)
	db, _, _, router, _, rootHeaders := newT09HTTPFixture(t, t0)

	var plusPlan models.Plan
	if err := db.First(&plusPlan, "code = ?", models.PlanCodePlus).Error; err != nil {
		t.Fatal(err)
	}
	if rec := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", plusPlan.ID), map[string]any{
		"expected_version":    plusPlan.ConfigRev,
		"quota_json":          `{"api_call_daily":10000,"mailboxes_total":100}`,
		"price_monthly_cents": 990,
	}, rootHeaders); rec.Code != http.StatusOK {
		t.Fatalf("configure plus 10000 = %d %s", rec.Code, rec.Body.String())
	}
	if err := db.First(&plusPlan, plusPlan.ID).Error; err != nil {
		t.Fatal(err)
	}
	benefitID := *plusPlan.CurrentBenefitID

	reloadUser := func(id uint) models.User {
		t.Helper()
		var u models.User
		if err := db.First(&u, id).Error; err != nil {
			t.Fatalf("reload user %d: %v", id, err)
		}
		return u
	}

	// 1) 支付来源：失败/回滚保留 1000；成功购买清零 daily_limit，生效 10000。
	uOrder := t09CreateUser(t, db, "compat-order@example.test", models.UserRoleUser, nil, 1000)
	hOrder := quotaLogin(t, router, uOrder.Email)
	failBuy := perform(router, http.MethodPost, "/api/billing/checkout", map[string]any{
		"kind": "plan", "request_id": "compat-order-fail", "plan_id": plusPlan.ID,
		"duration": "monthly", "provider": "wallet", "expected_cents": 990, "expected_benefit_id": benefitID,
	}, hOrder)
	if failBuy.Code != http.StatusConflict {
		t.Fatalf("insufficient wallet buy = %d %s, want 409", failBuy.Code, failBuy.Body.String())
	}
	if checkUser := reloadUser(uOrder.ID); checkUser.DailyLimit != 1000 {
		t.Fatalf("rolled-back order cleared daily_limit: %d", checkUser.DailyLimit)
	}
	if err := db.Create(&models.CreditLedger{UserID: uOrder.ID, Reason: models.CreditReasonCdkRedeem, RefID: "compat-order-fund", DeltaCents: 2000}).Error; err != nil {
		t.Fatal(err)
	}
	okBuy := perform(router, http.MethodPost, "/api/billing/checkout", map[string]any{
		"kind": "plan", "request_id": "compat-order-ok", "plan_id": plusPlan.ID,
		"duration": "monthly", "provider": "wallet", "expected_cents": 990, "expected_benefit_id": benefitID,
	}, hOrder)
	if okBuy.Code != http.StatusCreated {
		t.Fatalf("wallet buy = %d %s", okBuy.Code, okBuy.Body.String())
	}
	if checkUser := reloadUser(uOrder.ID); checkUser.DailyLimit != 0 {
		t.Fatalf("successful order did not clear daily_limit: %d", checkUser.DailyLimit)
	}
	if got := t09QuotaUsageByDim(t, router, hOrder)["api_call_daily"].Limit; got != 10000 {
		t.Fatalf("order user effective api_call_daily = %d, want 10000", got)
	}

	// 2) Root 人工来源：含单维覆盖（不被清）、排队授予当场清旧 daily_limit=1000、撤销不恢复 1000。
	uRoot := t09CreateUser(t, db, "compat-root@example.test", models.UserRoleUser, nil, 1000)
	hRootUser := quotaLogin(t, router, uRoot.Email)
	if err := db.Create(&models.UserQuotaOverride{
		UserID: uRoot.ID, Dimension: string(quota.DimAPICallDaily), Limit: 3333,
	}).Error; err != nil {
		t.Fatal(err)
	}
	// 先放一段 CDK 让后续人工授予处于 queued 状态，验证排队成功授予同样按 §9.3 清旧 daily_limit。
	cdkDays := int64(7)
	if _, err := quota.GrantEntitlement(db, nil, quota.GrantRequest{
		UserID: uRoot.ID, PlanID: plusPlan.ID, BenefitID: benefitID,
		SourceKind: models.EntitlementSourceCDKRedemption, SourceID: "compat-root-pre-cdk",
		TermKind: models.EntitlementTermFinite, DurationDays: &cdkDays, DurationPolicy: models.DurationPolicyCalendarDays,
		GrantedAt: t0,
	}); err != nil {
		t.Fatal(err)
	}
	if checkUser := reloadUser(uRoot.ID); checkUser.DailyLimit != 1000 {
		t.Fatalf("pre-CDK unexpectedly cleared daily_limit: %d", checkUser.DailyLimit)
	}
	gQueued := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/users/%d/manual-grants", uRoot.ID), map[string]any{
		"request_id": "compat-root-queued", "plan_id": plusPlan.ID, "expected_benefit_id": benefitID,
		"term_kind": "finite", "duration_days": 30, "reason": "queued manual",
	}, rootHeaders)
	if gQueued.Code != http.StatusOK {
		t.Fatalf("queued manual grant = %d %s", gQueued.Code, gQueued.Body.String())
	}
	var gqEnv testEnvelope[struct {
		GrantID           uint `json:"grant_id"`
		ClearedDailyLimit bool `json:"cleared_daily_limit"`
	}]
	_ = json.Unmarshal(gQueued.Body.Bytes(), &gqEnv)
	if checkUser := reloadUser(uRoot.ID); !gqEnv.Data.ClearedDailyLimit || checkUser.DailyLimit != 0 {
		t.Fatalf("queued manual grant did not clear daily_limit: env=%+v db=%d", gqEnv.Data, checkUser.DailyLimit)
	}
	// 单维覆盖 3333 必须保留并独立生效。
	if got := t09QuotaUsageByDim(t, router, hRootUser)["api_call_daily"].Limit; got != 3333 {
		t.Fatalf("single-dimension override lost after manual grant: got %d, want 3333", got)
	}
	// 撤销排队人工授予不恢复旧 daily_limit=1000。
	if rec := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/users/%d/manual-grants/%d/revoke", uRoot.ID, gqEnv.Data.GrantID), map[string]any{
		"request_id": "compat-root-rev", "reason": "cancel queued",
	}, rootHeaders); rec.Code != http.StatusOK {
		t.Fatalf("revoke queued = %d %s", rec.Code, rec.Body.String())
	}
	if checkUser := reloadUser(uRoot.ID); checkUser.DailyLimit != 0 {
		t.Fatalf("revoke restored daily_limit=%d, want 0", checkUser.DailyLimit)
	}

	// 3) CDK 核销来源：不清除旧 daily_limit=1000，解析取 min(1000, 10000) = 1000。
	uCDK := t09CreateUser(t, db, "compat-cdk@example.test", models.UserRoleUser, nil, 1000)
	hCDK := quotaLogin(t, router, uCDK.Email)
	issueCDK := perform(router, http.MethodPost, "/api/admin/cdks", map[string]any{
		"type": "plan", "payload": map[string]any{"plan_id": plusPlan.ID, "duration_days": 30},
		"max_uses": 1, "count": 1, "expected_benefit_id": benefitID,
	}, rootHeaders)
	if issueCDK.Code != http.StatusCreated {
		t.Fatalf("issue compat cdk = %d %s", issueCDK.Code, issueCDK.Body.String())
	}
	var icEnv testEnvelope[struct {
		Items []struct {
			Code string `json:"code"`
		} `json:"items"`
	}]
	_ = json.Unmarshal(issueCDK.Body.Bytes(), &icEnv)
	if rec := perform(router, http.MethodPost, "/api/cdk/redeem", map[string]any{"code": icEnv.Data.Items[0].Code}, hCDK); rec.Code != http.StatusOK {
		t.Fatalf("redeem compat cdk = %d %s", rec.Code, rec.Body.String())
	}
	if checkUser := reloadUser(uCDK.ID); checkUser.DailyLimit != 1000 {
		t.Fatalf("CDK cleared daily_limit: %d, want 1000", checkUser.DailyLimit)
	}
	if got := t09QuotaUsageByDim(t, router, hCDK)["api_call_daily"].Limit; got != 1000 {
		t.Fatalf("CDK user with daily_limit=1000 effective api_call_daily = %d, want 1000", got)
	}

	// 4) 捐域中奖来源：不清除旧 daily_limit=1000，且带 request_id 重放幂等不重抽/不重发。
	uDonate := t09CreateUser(t, db, "compat-donate@example.test", models.UserRoleUser, nil, 1000)
	hDonate := quotaLogin(t, router, uDonate.Email)
	machineJSON := fmt.Sprintf(`{"base_cents":0,"base_api_calls":0,"base_draws":1,"levels":[{"name":"L1","days":0,"factor_bps":10000}],"prizes":[{"id":"p-plus","kind":"plan","weight":100,"plan_id":%d,"plan_days":15}]}`, plusPlan.ID)
	settingsRow := models.DonateRewardSettings{
		ID: 1, Revision: 1, MinStayDays: 7, CommitmentDays: 30, RepairDays: 7, ViolationDays: 90, ExitLimit: 3,
		MachineJSON: machineJSON,
	}
	if err := domainpool.ValidateSettings(settingsRow, db); err != nil {
		t.Fatalf("validate donate settings: %v", err)
	}
	if err := db.Save(&settingsRow).Error; err != nil {
		t.Fatalf("save donate settings: %v", err)
	}
	if err := db.Create(&models.DonateAccount{UserID: uDonate.ID, DrawsAvailable: 2}).Error; err != nil {
		t.Fatal(err)
	}
	draw1 := perform(router, http.MethodPost, "/api/donate-rewards/draws", map[string]any{"request_id": "donate-req-1"}, hDonate)
	if draw1.Code != http.StatusOK {
		t.Fatalf("donate draw 1 = %d %s", draw1.Code, draw1.Body.String())
	}
	var d1Env testEnvelope[struct {
		DrawID         uint `json:"draw_id"`
		DrawsAvailable int  `json:"draws_available"`
	}]
	_ = json.Unmarshal(draw1.Body.Bytes(), &d1Env)

	drawReplay := perform(router, http.MethodPost, "/api/donate-rewards/draws", map[string]any{"request_id": "donate-req-1"}, hDonate)
	if drawReplay.Code != http.StatusOK {
		t.Fatalf("donate draw replay = %d %s", drawReplay.Code, drawReplay.Body.String())
	}
	var dReplayEnv testEnvelope[struct {
		DrawID         uint `json:"draw_id"`
		DrawsAvailable int  `json:"draws_available"`
	}]
	_ = json.Unmarshal(drawReplay.Body.Bytes(), &dReplayEnv)
	if dReplayEnv.Data.DrawID != d1Env.Data.DrawID || dReplayEnv.Data.DrawsAvailable != 1 {
		t.Fatalf("donate replay mismatch: first=%+v replay=%+v", d1Env.Data, dReplayEnv.Data)
	}
	if checkUser := reloadUser(uDonate.ID); checkUser.DailyLimit != 1000 {
		t.Fatalf("donation draw cleared daily_limit: %d, want 1000", checkUser.DailyLimit)
	}
	if got := t09QuotaUsageByDim(t, router, hDonate)["api_call_daily"].Limit; got != 1000 {
		t.Fatalf("donation user with daily_limit=1000 effective api_call_daily = %d, want 1000", got)
	}
	var drawGrantCount int64
	db.Model(&models.MembershipGrant{}).Where("user_id = ? AND source_kind = ? AND source_id = ?",
		uDonate.ID, models.EntitlementSourceDonationDraw, strconv.FormatUint(uint64(d1Env.Data.DrawID), 10)).Count(&drawGrantCount)
	if drawGrantCount != 1 {
		t.Fatalf("donation draw grant count = %d, want 1", drawGrantCount)
	}
}
