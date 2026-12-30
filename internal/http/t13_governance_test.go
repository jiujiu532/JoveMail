package httpapi

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"jovemail/internal/auth"
	appdb "jovemail/internal/db"
	"jovemail/internal/models"
	"jovemail/internal/quota"
)

func TestT13DatasetRegistryAndExportColumnSafety(t *testing.T) {
	expected := []string{
		"admin_users",
		"admin_feedback_tickets",
		"admin_announcements",
		"admin_share_links",
		"admin_webhooks",
		"admin_audit_logs",
	}
	for _, name := range expected {
		spec, ok := consoleDatasetSpec(name)
		if !ok {
			t.Fatalf("dataset %q not registered", name)
		}
		if spec.DefaultPerPage != 50 || spec.MaxPerPage != 500 || !spec.SupportsTimeRange || spec.TimeField != "created_at" {
			t.Fatalf("dataset %q unexpected pagination/time spec: %+v", name, spec)
		}
	}

	usersSpec, _ := consoleDatasetSpec("admin_users")
	for _, forbidden := range []string{"password", "password_hash", "secret", "token"} {
		if slices.Contains(usersSpec.CandidateExportColumns, forbidden) {
			t.Fatalf("admin_users export columns leaked sensitive column %q", forbidden)
		}
	}
	auditSpec, _ := consoleDatasetSpec("admin_audit_logs")
	if slices.Contains(auditSpec.CandidateExportColumns, "metadata") {
		t.Fatalf("admin_audit_logs export columns must never contain metadata: %v", auditSpec.CandidateExportColumns)
	}
	for _, col := range []string{"id", "actor", "action", "category", "severity", "target_type", "target", "created_at"} {
		if !slices.Contains(auditSpec.CandidateExportColumns, col) {
			t.Fatalf("admin_audit_logs missing safe export column %q", col)
		}
	}
}

func TestT13GovernanceAuthorizationAndIsolation(t *testing.T) {
	db := httpTestDB(t)
	root := t06SeedUserWithPerms(t, db, "t13-root@example.test", models.UserRoleAdmin, true, nil)
	feedbackAdmin := t06SeedUserWithPerms(t, db, "t13-feedback@example.test", models.UserRoleAdmin, false, models.AdminPermissions{models.AdminFeedback})
	sharesAdmin := t06SeedUserWithPerms(t, db, "t13-shares@example.test", models.UserRoleAdmin, false, models.AdminPermissions{models.AdminShares})
	usersAdmin := t06SeedUserWithPerms(t, db, "t13-users@example.test", models.UserRoleAdmin, false, models.AdminPermissions{models.AdminUsers})
	member := t06SeedUserWithPerms(t, db, "t13-member@example.test", models.UserRoleUser, false, nil)

	// 为普通用户创建域名、邮箱、个人邮件与分享链接，用于验证分享治理权限不得读信或取凭据。
	dom := models.Domain{Domain: "t13-share.test", Mode: models.DomainModePublic, Active: true, MXVerified: true}
	if err := db.Create(&dom).Error; err != nil {
		t.Fatal(err)
	}
	mb := models.Mailbox{
		OwnerID:   member.ID,
		DomainID:  dom.ID,
		LocalPart: "box1",
		Host:      dom.Domain,
		Email:     "box1@t13-share.test",
	}
	if err := db.Create(&mb).Error; err != nil {
		t.Fatal(err)
	}
	msg := models.Message{
		ID:          "t13-private-msg-1",
		OwnerID:     &member.ID,
		MailboxID:   &mb.ID,
		Recipient:   mb.Email,
		FromAddress: "sender@external.test",
		Subject:     "Private Verification Code 987654",
		TextContent: "Secret body content",
	}
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	h, router := t06TestRouter(t, db)
	link, plainToken, plainKey, err := h.createMailboxShareWithOptions(mb, shareLinkCreateOpts{
		Note:          "绝密备注不应被管理员搜出",
		AccessKey:     "ABCD1234",
		AccessKeyHash: mustHashSecretForTest(t, "ABCD1234"),
	})
	if err != nil {
		t.Fatal(err)
	}
	_ = link

	feedbackHeaders := t06Login(t, router, feedbackAdmin.Email)
	sharesHeaders := t06Login(t, router, sharesAdmin.Email)
	usersHeaders := t06Login(t, router, usersAdmin.Email)

	// 1) T13.1：仅 feedback 权只能访问工单，访问用户/设置/分享/Webhook/审计/公告等一律 404。
	if res := perform(router, http.MethodGet, "/api/admin/feedback/tickets", nil, feedbackHeaders); res.Code != http.StatusOK {
		t.Fatalf("feedback admin GET tickets = %d: %s", res.Code, res.Body.String())
	}
	for _, blockedPath := range []string{
		"/api/admin/users",
		"/api/admin/registration-settings",
		"/api/admin/login-security",
		"/api/admin/oauth/providers",
		"/api/admin/quota-settings",
		"/api/admin/share-links",
		"/api/admin/webhooks",
		"/api/admin/audit-logs",
		"/api/admin/announcements",
		"/api/admin/orders",
		"/api/admin/stats",
	} {
		if res := perform(router, http.MethodGet, blockedPath, nil, feedbackHeaders); res.Code != http.StatusNotFound {
			t.Fatalf("feedback-only admin GET %s = %d, want 404", blockedPath, res.Code)
		}
	}

	// 2) T13.1：shares 治理权限不能取得明文 token/提取码，也不能调用他人读信接口。
	shareList := perform(router, http.MethodGet, "/api/admin/share-links", nil, sharesHeaders)
	if shareList.Code != http.StatusOK {
		t.Fatalf("shares admin GET share-links = %d: %s", shareList.Code, shareList.Body.String())
	}
	bodyText := shareList.Body.String()
	if strings.Contains(bodyText, plainToken) || strings.Contains(bodyText, plainKey) || strings.Contains(bodyText, "ABCD1234") {
		t.Fatalf("admin share-links leaked plain token or access key: %s", bodyText)
	}
	if res := perform(router, http.MethodGet, "/api/email/"+msg.ID, nil, sharesHeaders); res.Code != http.StatusForbidden && res.Code != http.StatusNotFound {
		t.Fatalf("shares admin read other user's email = %d, want 403/404: %s", res.Code, res.Body.String())
	}
	if res := perform(router, http.MethodGet, "/api/emails?email="+url.QueryEscape(mb.Email), nil, sharesHeaders); res.Code != http.StatusForbidden {
		t.Fatalf("shares admin read other user's /api/emails = %d, want 403: %s", res.Code, res.Body.String())
	}

	// 3) T13.1：非 Root（即使拥有 users 权限）调用 PUT /api/admin/users/:id/authorization 必须拒绝（404）且零副作用。
	nonRootAuthz := perform(router, http.MethodPut, fmt.Sprintf("/api/admin/users/%d/authorization", member.ID), map[string]any{
		"role":                    models.UserRoleAdmin,
		"admin_permissions":       []string{models.AdminFeedback},
		"expected_authz_revision": 1,
	}, usersHeaders)
	if nonRootAuthz.Code != http.StatusNotFound {
		t.Fatalf("non-root PUT authorization = %d, want 404: %s", nonRootAuthz.Code, nonRootAuthz.Body.String())
	}
	var stillMember models.User
	if err := db.First(&stillMember, member.ID).Error; err != nil || stillMember.Role != models.UserRoleUser || len(stillMember.AdminPermissions) != 0 {
		t.Fatalf("non-root authorization call mutated target: %+v err=%v", stillMember, err)
	}

	// 验证非 Root users 管理员仍看不到管理员/Root 账号。
	usersListNonRoot := perform(router, http.MethodGet, "/api/admin/users", nil, usersHeaders)
	if usersListNonRoot.Code != http.StatusOK {
		t.Fatalf("users admin GET users = %d: %s", usersListNonRoot.Code, usersListNonRoot.Body.String())
	}
	if strings.Contains(usersListNonRoot.Body.String(), root.Email) || strings.Contains(usersListNonRoot.Body.String(), feedbackAdmin.Email) {
		t.Fatalf("non-root users admin saw admin/root accounts: %s", usersListNonRoot.Body.String())
	}
}

func TestT13SettingsSplitOAuthQuotaAndRetireLegacy(t *testing.T) {
	db := httpTestDB(t)
	root := t06SeedUserWithPerms(t, db, "t13-settings-root@example.test", models.UserRoleAdmin, true, nil)
	now := time.Date(2026, 5, 1, 10, 0, 0, 0, time.UTC)
	cal, calRow, err := appdb.ConfirmSiteCalendar(db, "Asia/Shanghai", &root.ID, models.SiteCalendarSourceInstall, now)
	if err != nil {
		t.Fatal(err)
	}
	h, router := t06TestRouter(t, db)
	h.SetCalendarWithRecord(cal, calRow)
	rootHeaders := t06Login(t, router, root.Email)

	// 1) T13.2：3 条旧 /api/admin/login-settings* 过渡路由全部返回 404。
	for _, tc := range []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodGet, "/api/admin/login-settings", nil},
		{http.MethodPatch, "/api/admin/login-settings", map[string]any{"registration_open": true}},
		{http.MethodPost, "/api/admin/login-settings/test-email", map[string]any{"recipient": "a@example.test"}},
	} {
		if res := perform(router, tc.method, tc.path, tc.body, rootHeaders); res.Code != http.StatusNotFound {
			t.Fatalf("retired %s %s = %d, want 404", tc.method, tc.path, res.Code)
		}
	}

	// 2) T13.2：OAuth PATCH 拒绝未知/跨页字段（decodeStrictJSON）。
	badOAuth := perform(router, http.MethodPatch, "/api/admin/oauth/providers/github", map[string]any{
		"expected_version": 0,
		"client_id":        "gh-client-1",
		"client_secret":    "gh-secret-1",
		"passkey_enabled":  true,
	}, rootHeaders)
	if badOAuth.Code != http.StatusBadRequest {
		t.Fatalf("OAuth PATCH with cross-page field = %d, want 400: %s", badOAuth.Code, badOAuth.Body.String())
	}
	var oauthCount int64
	if err := db.Model(&models.OAuthProviderSetting{}).Count(&oauthCount).Error; err != nil || oauthCount != 0 {
		t.Fatalf("rejected OAuth PATCH wrote row: count=%d err=%v", oauthCount, err)
	}

	// 3) T13.2：关闭注册禁止新建第三方账号，但允许已绑定账号继续登录。
	if res := perform(router, http.MethodPatch, "/api/admin/registration-settings", map[string]any{
		"expected_version":  1,
		"registration_open": false,
	}, rootHeaders); res.Code != http.StatusOK {
		t.Fatalf("close registration = %d: %s", res.Code, res.Body.String())
	}
	boundUser := t06SeedUserWithPerms(t, db, "bound-oauth@example.test", models.UserRoleUser, false, nil)
	if err := db.Create(&models.OAuthIdentity{
		UserID:      boundUser.ID,
		Provider:    oauthProviderGitHub,
		ProviderUID: "gh-bound-uid-1",
	}).Error; err != nil {
		t.Fatal(err)
	}
	loggedIn, isNew, err := h.loginOAuthUser(oauthProviderGitHub, OAuthUserInfo{
		ProviderUID: "gh-bound-uid-1",
		Email:       boundUser.Email,
		Name:        "Bound",
	}, oauthToken{})
	if err != nil || isNew || loggedIn == nil || loggedIn.ID != boundUser.ID {
		t.Fatalf("bound OAuth login failed while registration closed: user=%+v isNew=%v err=%v", loggedIn, isNew, err)
	}
	_, _, newErr := h.loginOAuthUser(oauthProviderGitHub, OAuthUserInfo{
		ProviderUID: "gh-brand-new-uid-2",
		Email:       "brand-new-oauth@example.test",
		Name:        "NewUser",
	}, oauthToken{})
	if newErr != errOAuthRegistrationDisabled {
		t.Fatalf("new OAuth user when registration closed got err=%v, want errOAuthRegistrationDisabled", newErr)
	}
	var createdNew int64
	db.Model(&models.User{}).Where("email = ?", "brand-new-oauth@example.test").Count(&createdNew)
	if createdNew != 0 {
		t.Fatalf("closed registration created new OAuth user: count=%d", createdNew)
	}

	// 4) T13.2：全局策略默认 export_retention_hours=24；拒绝 0、-1、169 及修改 business_timezone；接受 1 和 168。
	getQuota := perform(router, http.MethodGet, "/api/admin/quota-settings", nil, rootHeaders)
	if getQuota.Code != http.StatusOK {
		t.Fatalf("GET quota-settings = %d: %s", getQuota.Code, getQuota.Body.String())
	}
	qData := decodeEnvelope(t, getQuota.Body.Bytes())
	if qData["export_retention_hours"] != float64(24) || qData["business_timezone"] != "Asia/Shanghai" {
		t.Fatalf("initial quota-settings unexpected: %v", qData)
	}

	for _, badBody := range []map[string]any{
		{"expected_version": 1, "export_retention_hours": 0},
		{"expected_version": 1, "export_retention_hours": -5},
		{"expected_version": 1, "export_retention_hours": 169},
		{"expected_version": 1, "business_timezone": "UTC"},
		{"expected_version": 1, "export_retention_hours": 48, "timezone": "UTC"},
	} {
		res := perform(router, http.MethodPatch, "/api/admin/quota-settings", badBody, rootHeaders)
		if res.Code != http.StatusBadRequest {
			t.Fatalf("PATCH quota-settings %v = %d, want 400: %s", badBody, res.Code, res.Body.String())
		}
	}
	// 确认全部 400 零写入：版本仍为 1、保留小时数仍为 24。
	afterBad := decodeEnvelope(t, perform(router, http.MethodGet, "/api/admin/quota-settings", nil, rootHeaders).Body.Bytes())
	if afterBad["version"] != float64(1) || afterBad["export_retention_hours"] != float64(24) {
		t.Fatalf("rejected quota-settings mutated DB: %v", afterBad)
	}

	for _, tc := range []struct {
		ver   int
		hours int
	}{
		{1, 1},
		{2, 168},
	} {
		res := perform(router, http.MethodPatch, "/api/admin/quota-settings", map[string]any{
			"expected_version":       tc.ver,
			"export_retention_hours": tc.hours,
		}, rootHeaders)
		if res.Code != http.StatusOK {
			t.Fatalf("PATCH export_retention_hours=%d = %d: %s", tc.hours, res.Code, res.Body.String())
		}
		got := decodeEnvelope(t, res.Body.Bytes())
		if got["export_retention_hours"] != float64(tc.hours) || got["version"] != float64(tc.ver+1) {
			t.Fatalf("updated quota-settings mismatch: %v", got)
		}
	}
}

func TestT13Implement5ManualGrantOverridesAndDemoteExportsLinkage(t *testing.T) {
	db := httpTestDB(t)
	now := time.Date(2026, 5, 1, 12, 0, 0, 0, time.UTC)
	root := t06SeedUserWithPerms(t, db, "t13-imp5-root@example.test", models.UserRoleAdmin, true, nil)
	target := t06SeedUserWithPerms(t, db, "t13-imp5-user@example.test", models.UserRoleUser, false, nil)

	// 准备免费档与付费档（pro 档同时作为管理员保底基准）。
	freePlan := models.Plan{
		Code:      models.PlanCodeFree,
		Name:      "Free",
		IsActive:  true,
		Listed:    true,
		Tier:      0,
		QuotaJSON: `{"domain_mailbox_daily":5,"domain_mailbox_batch":2,"api_call_daily":100}`,
	}
	proPlan := models.Plan{
		Code:         models.PlanCodePlus,
		Name:         "Plus T13",
		IsActive:     true,
		Listed:       true,
		Tier:         2,
		DurationDays: 30,
		QuotaJSON:    `{"domain_mailbox_daily":50,"domain_mailbox_batch":10,"api_call_daily":5000}`,
	}
	if err := db.Create(&freePlan).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := quota.CreateInitialPlanBenefitVersion(db, &freePlan, 0, now); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&proPlan).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := quota.CreateInitialPlanBenefitVersion(db, &proPlan, 0, now); err != nil {
		t.Fatal(err)
	}
	if err := db.First(&proPlan, proPlan.ID).Error; err != nil {
		t.Fatal(err)
	}

	h, router := t06TestRouter(t, db)
	h.Clock = staticClockForTest(now)
	cal, calRow, err := appdb.ConfirmSiteCalendar(db, "UTC", &root.ID, models.SiteCalendarSourceInstall, now)
	if err != nil {
		t.Fatal(err)
	}
	h.SetCalendarWithRecord(cal, calRow)
	rootHeaders := t06Login(t, router, root.Email)

	// 1) implement #5：单维个人覆盖独立生效且不覆写其他维。
	overrideRes := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/users/%d", target.ID), map[string]any{
		"quota_overrides": []map[string]any{
			{"dimension": quota.DimDomainMailboxDaily, "limit": 9, "note": "vip-daily"},
		},
	}, rootHeaders)
	if overrideRes.Code != http.StatusOK {
		t.Fatalf("set single-dim override = %d: %s", overrideRes.Code, overrideRes.Body.String())
	}
	dailyRes, err := quota.ResolveDimensionWithCalendar(db, cal, target.ID, quota.DimDomainMailboxDaily, now)
	if err != nil || dailyRes.Limit != 9 {
		t.Fatalf("single-dim override domain_mailbox_daily = %+v err=%v, want 9", dailyRes, err)
	}
	batchRes, err := quota.ResolveDimensionWithCalendar(db, cal, target.ID, quota.DimDomainMailboxBatch, now)
	if err != nil || batchRes.Limit != 2 {
		t.Fatalf("untouched dim domain_mailbox_batch = %+v err=%v, want free plan 2", batchRes, err)
	}

	// 2) implement #5：人工指派套餐（T09 /manual-grants）不污染旧日限（target.DailyLimit=0 保持 0），单维覆盖仍独立生效。
	if err := db.Model(&models.User{}).Where("id = ?", target.ID).Update("daily_limit", 0).Error; err != nil {
		t.Fatal(err)
	}
	grantRes := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/users/%d/manual-grants", target.ID), map[string]any{
		"request_id":          "t13-imp5-grant-1",
		"plan_id":             proPlan.ID,
		"expected_benefit_id": *proPlan.CurrentBenefitID,
		"term_kind":           models.EntitlementTermFinite,
		"duration_days":       30,
		"reason":              "t13 verify",
	}, rootHeaders)
	if grantRes.Code != http.StatusOK {
		t.Fatalf("manual grant = %d: %s", grantRes.Code, grantRes.Body.String())
	}
	var afterGrant models.User
	if err := db.First(&afterGrant, target.ID).Error; err != nil || afterGrant.DailyLimit != 0 {
		t.Fatalf("manual grant polluted legacy daily_limit: %+v err=%v", afterGrant, err)
	}
	// 单维个人覆盖仍独立生效（domain_mailbox_daily=9），未覆盖维度按 Pro 生效（domain_mailbox_batch=10）。
	dailyAfterGrant, err := quota.ResolveDimensionWithCalendar(db, cal, target.ID, quota.DimDomainMailboxDaily, now)
	if err != nil || dailyAfterGrant.Limit != 9 {
		t.Fatalf("override lost after manual grant: %+v err=%v", dailyAfterGrant, err)
	}
	batchAfterGrant, err := quota.ResolveDimensionWithCalendar(db, cal, target.ID, quota.DimDomainMailboxBatch, now)
	if err != nil || batchAfterGrant.Limit != 10 {
		t.Fatalf("pro plan dim not applied: %+v err=%v", batchAfterGrant, err)
	}

	// 3) implement #5：移除最后业务权联动清除 exports，核验确认前后状态与管理员保底立即失效。
	// 先授予 target 管理员权限（feedback + exports），其处于普通免费档（先把测试用新账号单独测保底，避免 Pro 档干扰）。
	demoteTarget := t06SeedUserWithPerms(t, db, "t13-demote-admin@example.test", models.UserRoleUser, false, nil)
	if res := perform(router, http.MethodPut, fmt.Sprintf("/api/admin/users/%d/authorization", demoteTarget.ID), map[string]any{
		"role":                    models.UserRoleAdmin,
		"admin_permissions":       []string{models.AdminFeedback, models.AdminExports},
		"expected_authz_revision": 1,
	}, rootHeaders); res.Code != http.StatusOK {
		t.Fatalf("promote admin with exports = %d: %s", res.Code, res.Body.String())
	}

	demoteHeaders := t06Login(t, router, demoteTarget.Email)
	if res := perform(router, http.MethodGet, "/api/admin/feedback/tickets", nil, demoteHeaders); res.Code != http.StatusOK {
		t.Fatalf("promoted admin cannot access feedback = %d", res.Code)
	}
	// 验证管理员在免费档下享有管理员保底（免费档 api_call_daily=100，管理员保底高于免费档）。
	adminQuota, err := quota.ResolveDimensionWithCalendar(db, cal, demoteTarget.ID, quota.DimAPICallDaily, now)
	if err != nil {
		t.Fatal(err)
	}
	if adminQuota.Limit <= 100 {
		t.Fatalf("expected admin fallback quota > free limit 100, got %+v", adminQuota)
	}

	// 3a) 拒绝仅 exports 持久化。
	onlyExports := perform(router, http.MethodPut, fmt.Sprintf("/api/admin/users/%d/authorization", demoteTarget.ID), map[string]any{
		"role":                    models.UserRoleAdmin,
		"admin_permissions":       []string{models.AdminExports},
		"expected_authz_revision": 2,
	}, rootHeaders)
	if onlyExports.Code != http.StatusBadRequest {
		t.Fatalf("exports-only admin = %d, want 400: %s", onlyExports.Code, onlyExports.Body.String())
	}

	// 3b) 移除最后业务权但 confirm_demote=false：拒绝且确认前不降级、权限与保底保持原样。
	unconfirmed := perform(router, http.MethodPut, fmt.Sprintf("/api/admin/users/%d/authorization", demoteTarget.ID), map[string]any{
		"role":                    models.UserRoleUser,
		"admin_permissions":       []string{},
		"expected_authz_revision": 2,
		"confirm_demote":          false,
	}, rootHeaders)
	if unconfirmed.Code != http.StatusBadRequest {
		t.Fatalf("unconfirmed demote = %d, want 400: %s", unconfirmed.Code, unconfirmed.Body.String())
	}
	var beforeConfirm models.User
	if err := db.First(&beforeConfirm, demoteTarget.ID).Error; err != nil || beforeConfirm.Role != models.UserRoleAdmin || !beforeConfirm.HasAdminPermission(models.AdminExports) || !beforeConfirm.HasAdminPermission(models.AdminFeedback) {
		t.Fatalf("unconfirmed demote mutated user: %+v err=%v", beforeConfirm, err)
	}

	// 3c) 确认降级 confirm_demote=true：同事务降为普通用户、清空 exports、管理员保底立即失效、管理入口拒绝。
	confirmed := perform(router, http.MethodPut, fmt.Sprintf("/api/admin/users/%d/authorization", demoteTarget.ID), map[string]any{
		"role":                    models.UserRoleUser,
		"admin_permissions":       []string{},
		"expected_authz_revision": 2,
		"confirm_demote":          true,
	}, rootHeaders)
	if confirmed.Code != http.StatusOK {
		t.Fatalf("confirmed demote = %d: %s", confirmed.Code, confirmed.Body.String())
	}
	var afterDemote models.User
	if err := db.First(&afterDemote, demoteTarget.ID).Error; err != nil {
		t.Fatal(err)
	}
	if afterDemote.Role != models.UserRoleUser || len(afterDemote.AdminPermissions) != 0 || afterDemote.HasAdminPermission(models.AdminExports) || afterDemote.AuthzRevision != 3 {
		t.Fatalf("demoted user state invalid: %+v", afterDemote)
	}
	// 管理员保底立即失效，回归免费档 100。
	demotedQuota, err := quota.ResolveDimensionWithCalendar(db, cal, demoteTarget.ID, quota.DimAPICallDaily, now)
	if err != nil || demotedQuota.Limit != 100 {
		t.Fatalf("demoted user quota = %+v err=%v, want free limit 100", demotedQuota, err)
	}
	// 原管理入口立即返回 404，且原会话调用 GET /api/auth/me 立即看到降级后的角色、空权限集与递增的 authz_revision。
	if res := perform(router, http.MethodGet, "/api/admin/feedback/tickets", nil, demoteHeaders); res.Code != http.StatusNotFound {
		t.Fatalf("demoted user still accessed admin endpoint: %d", res.Code)
	}
	meRes := perform(router, http.MethodGet, "/api/auth/me", nil, demoteHeaders)
	if meRes.Code != http.StatusOK {
		t.Fatalf("demoted user GET /api/auth/me = %d: %s", meRes.Code, meRes.Body.String())
	}
	var meEnv struct {
		Data struct {
			User struct {
				Role             string   `json:"role"`
				AdminPermissions []string `json:"admin_permissions"`
				AuthzRevision    int64    `json:"authz_revision"`
			} `json:"user"`
		} `json:"data"`
	}
	if err := json.Unmarshal(meRes.Body.Bytes(), &meEnv); err != nil {
		t.Fatal(err)
	}
	if meEnv.Data.User.Role != models.UserRoleUser || len(meEnv.Data.User.AdminPermissions) != 0 || meEnv.Data.User.AuthzRevision != 3 {
		t.Fatalf("demoted /api/auth/me mismatch: %+v raw=%s", meEnv.Data.User, meRes.Body.String())
	}
}

func TestT13SixAdminListsQueryScopePrivacyAndSummary(t *testing.T) {
	db := httpTestDB(t)
	t0 := time.Date(2026, 5, 1, 12, 0, 0, 0, time.UTC)
	root := t06SeedUserWithPerms(t, db, "t13-lists-root@example.test", models.UserRoleAdmin, true, nil)
	alice := t06SeedUserWithPerms(t, db, "Alice-Upper@example.test", models.UserRoleUser, false, nil)
	bob := t06SeedUserWithPerms(t, db, "bob@example.test", models.UserRoleUser, false, nil)
	if err := db.Model(&models.User{}).Where("id = ?", bob.ID).Updates(map[string]any{"enabled": false, "nickname": "BobNick"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&models.User{}).Where("id = ?", alice.ID).Updates(map[string]any{"created_at": t0, "nickname": "AliceNick"}).Error; err != nil {
		t.Fatal(err)
	}

	// API Key 前缀检索样本。
	keyRow := models.APIKey{
		OwnerID:   &alice.ID,
		Name:      "DeployKey",
		KeyPrefix: "key-jovemail-t13pref",
		KeyHash:   "hash-t13-only",
		Enabled:   true,
	}
	if err := db.Create(&keyRow).Error; err != nil {
		t.Fatal(err)
	}

	// 1. Feedback 工单（正文包含敏感词 BODY_ONLY_SECRET_TOKEN，主题不含；另附一条 last_message_at IS NULL 检验置底排序）。
	t0Prev := t0.Add(-time.Hour)
	ticketOpen := models.FeedbackTicket{
		UserID:         alice.ID,
		Subject:        "Billing Invoice Help",
		Status:         models.FeedbackStatusOpen,
		LastAuthorRole: models.FeedbackAuthorUser,
		LastMessageAt:  &t0,
		CreatedAt:      t0,
	}
	ticketClosed := models.FeedbackTicket{
		UserID:         bob.ID,
		Subject:        "Closed Ticket",
		Status:         models.FeedbackStatusClosed,
		LastAuthorRole: models.FeedbackAuthorAdmin,
		LastMessageAt:  &t0Prev,
		CreatedAt:      t0Prev,
	}
	ticketNoReplyTime := models.FeedbackTicket{
		UserID:         bob.ID,
		Subject:        "Null Reply Timestamp Ticket",
		Status:         models.FeedbackStatusClosed,
		LastAuthorRole: models.FeedbackAuthorAdmin,
		LastMessageAt:  nil,
		CreatedAt:      t0.Add(-2 * time.Hour),
	}
	if err := db.Create(&ticketOpen).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&ticketClosed).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&ticketNoReplyTime).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.FeedbackMessage{
		TicketID:   ticketOpen.ID,
		AuthorID:   alice.ID,
		AuthorRole: models.FeedbackAuthorUser,
		Body:       "BODY_ONLY_SECRET_TOKEN",
	}).Error; err != nil {
		t.Fatal(err)
	}

	// 2. 公告与阅读记录（正文包含 ANN_BODY_ONLY_SECRET，标题不含；另附一条已软删公告检验不泄露 deleted_at 且被排除）。
	ann1 := models.Announcement{Title: "Maintenance Notice Alpha", Content: "ANN_BODY_ONLY_SECRET", AdminID: root.ID, CreatedAt: t0}
	ann2 := models.Announcement{Title: "Release Beta", Content: "Beta body", AdminID: root.ID, CreatedAt: t0.Add(-2 * time.Hour)}
	annDeleted := models.Announcement{Title: "Deleted Gamma", Content: "Gamma body", AdminID: root.ID, CreatedAt: t0.Add(-3 * time.Hour)}
	if err := db.Create(&ann1).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&ann2).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&annDeleted).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Delete(&annDeleted).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.AnnouncementRead{UserID: alice.ID, AnnouncementID: ann1.ID, ReadAt: t0}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.AnnouncementRead{UserID: bob.ID, AnnouncementID: ann1.ID, ReadAt: t0}).Error; err != nil {
		t.Fatal(err)
	}

	// 3. 分享链接（活跃、已吊销、已过期 + 远程资源）。
	dom := models.Domain{Domain: "t13-lists.test", Mode: models.DomainModePublic, Active: true, MXVerified: true}
	if err := db.Create(&dom).Error; err != nil {
		t.Fatal(err)
	}
	mb := models.Mailbox{OwnerID: alice.ID, DomainID: dom.ID, LocalPart: "sharebox", Host: dom.Domain, Email: "sharebox@t13-lists.test"}
	if err := db.Create(&mb).Error; err != nil {
		t.Fatal(err)
	}
	rc := models.RemoteConnection{OwnerID: alice.ID, AccessMode: models.RemoteAccessModeSelfBound, ProviderKind: "gmail_imap", Address: "remote-share@gmail.com", Status: "healthy"}
	if err := db.Create(&rc).Error; err != nil {
		t.Fatal(err)
	}
	revokedAt := t0
	expiredAt := t0.Add(-time.Hour)
	futureAt := t0.Add(24 * time.Hour)
	shareActive := models.ShareLink{OwnerID: alice.ID, TokenHash: "h1", TokenPrefix: "share-jovemail-act", ResourceType: models.ShareResourceTypeMailbox, MailboxID: &mb.ID, Note: "PRIVATE_NOTE_DO_NOT_SEARCH", ExpiresAt: &futureAt, CreatedAt: t0}
	shareRevoked := models.ShareLink{OwnerID: alice.ID, TokenHash: "h2", TokenPrefix: "share-jovemail-rev", ResourceType: models.ShareResourceTypeRemoteConnection, RemoteConnectionID: &rc.ID, RevokedAt: &revokedAt, CreatedAt: t0.Add(-time.Minute)}
	shareExpired := models.ShareLink{OwnerID: bob.ID, TokenHash: "h3", TokenPrefix: "share-jovemail-exp", ResourceType: models.ShareResourceTypeMailbox, MailboxID: &mb.ID, ExpiresAt: &expiredAt, CreatedAt: t0.Add(-2 * time.Minute)}
	for _, s := range []*models.ShareLink{&shareActive, &shareRevoked, &shareExpired} {
		if err := db.Create(s).Error; err != nil {
			t.Fatal(err)
		}
	}

	// 4. Webhooks（启用且正常、启用但失败、已停用，不同 scope；含敏感路径/Query/userinfo URL 验证防盲注侧信道）。
	whAll := models.WebhookEndpoint{OwnerID: alice.ID, Name: "HookAll", URL: "https://user:pass@hooks.example.com/services/T000/B000/owner-secret?token=secret-xyz", Secret: "whsec_secret_do_not_search", SecretPreview: "whsec_1...9", Enabled: true, EventsJSON: `["message.received"]`, Scope: models.WebhookScopeAll, FailureCount: 0, CreatedAt: t0}
	whDomainFail := models.WebhookEndpoint{OwnerID: alice.ID, Name: "HookDomainFail", URL: "https://noslash-dom.example.test?token=dom-query-secret", Secret: "whsec_secret_2", SecretPreview: "whsec_2...9", Enabled: true, EventsJSON: `["message.received"]`, Scope: models.WebhookScopeDomain, DomainID: &dom.ID, FailureCount: 3, CreatedAt: t0.Add(-time.Minute)}
	whDisabled := models.WebhookEndpoint{OwnerID: bob.ID, Name: "HookMailboxOff", URL: "https://hooks.example.test/mb", Secret: "whsec_secret_3", SecretPreview: "whsec_3...9", Enabled: false, EventsJSON: `["message.received"]`, Scope: models.WebhookScopeMailbox, MailboxID: &mb.ID, FailureCount: 0, CreatedAt: t0.Add(-2 * time.Minute)}
	for _, wh := range []*models.WebhookEndpoint{&whAll, &whDomainFail, &whDisabled} {
		if err := db.Create(wh).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Model(&whDisabled).Update("enabled", false).Error; err != nil {
		t.Fatal(err)
	}

	// 5. 审计日志（metadata 含敏感词 META_ONLY_SECRET_PAYLOAD）。
	auditSec := models.AuditLog{Category: auditCategorySecurity, Severity: auditSeverityWarning, Action: "user.authorization", Actor: root.Email, TargetType: "user", TargetID: alice.Email, Target: alice.Email, Metadata: "META_ONLY_SECRET_PAYLOAD", CreatedAt: t0}
	auditAct := models.AuditLog{Category: auditCategoryActivity, Severity: auditSeverityInfo, Action: "mailbox.create", Actor: alice.Email, TargetType: "mailbox", TargetID: mb.Email, Target: mb.Email, Metadata: "ok", CreatedAt: t0.Add(-time.Minute)}
	if err := db.Create(&auditSec).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&auditAct).Error; err != nil {
		t.Fatal(err)
	}

	h, router := t06TestRouter(t, db)
	h.Clock = staticClockForTest(t0)
	rootHeaders := t06Login(t, router, root.Email)

	// 统一检查 6 个列表拒绝 per_page=501 / page=0。
	for _, ep := range []string{
		"/api/admin/users",
		"/api/admin/feedback/tickets",
		"/api/admin/announcements",
		"/api/admin/share-links",
		"/api/admin/webhooks",
		"/api/admin/audit-logs",
	} {
		if res := perform(router, http.MethodGet, ep+"?per_page=501", nil, rootHeaders); res.Code != http.StatusBadRequest {
			t.Errorf("%s per_page=501 = %d, want 400", ep, res.Code)
		}
		if res := perform(router, http.MethodGet, ep+"?page=0", nil, rootHeaders); res.Code != http.StatusBadRequest {
			t.Errorf("%s page=0 = %d, want 400", ep, res.Code)
		}
	}

	// A12 users：summary + 精确 ID + API key 前缀搜索 + 大小写不敏感。
	uRes := perform(router, http.MethodGet, "/api/admin/users?per_page=50", nil, rootHeaders)
	if uRes.Code != http.StatusOK {
		t.Fatalf("GET users = %d: %s", uRes.Code, uRes.Body.String())
	}
	var uEnv struct {
		Data struct {
			Total   int64                `json:"total"`
			Summary adminUsersSummaryDTO `json:"summary"`
		} `json:"data"`
	}
	if err := json.Unmarshal(uRes.Body.Bytes(), &uEnv); err != nil {
		t.Fatal(err)
	}
	if uEnv.Data.Total != 3 || uEnv.Data.Summary.Enabled != 2 || uEnv.Data.Summary.Disabled != 1 || uEnv.Data.Summary.Admin != 1 || uEnv.Data.Summary.User != 2 {
		t.Fatalf("users summary mismatch: %+v", uEnv.Data)
	}
	for _, q := range []string{fmt.Sprintf("%d", alice.ID), "alice-upper", "key-jovemail-t13pref"} {
		res := perform(router, http.MethodGet, "/api/admin/users?q="+url.QueryEscape(q), nil, rootHeaders)
		if res.Code != http.StatusOK || !strings.Contains(res.Body.String(), alice.Email) {
			t.Fatalf("users q=%q failed: %d %s", q, res.Code, res.Body.String())
		}
	}

	// A20 feedback：summary + 搜主题/ID 命中、搜正文 0 命中 + last_message_at IS NULL 恒置底 + 响应不含 updated_at。
	fbRes := perform(router, http.MethodGet, "/api/admin/feedback/tickets", nil, rootHeaders)
	if fbRes.Code != http.StatusOK {
		t.Fatalf("GET feedback = %d: %s", fbRes.Code, fbRes.Body.String())
	}
	var fbEnv struct {
		Data adminFeedbackTicketListResponse `json:"data"`
	}
	if err := json.Unmarshal(fbRes.Body.Bytes(), &fbEnv); err != nil {
		t.Fatal(err)
	}
	if fbEnv.Data.Summary.Total != 3 || fbEnv.Data.Summary.Open != 1 || fbEnv.Data.Summary.Closed != 2 || fbEnv.Data.Summary.WaitingAdmin != 1 {
		t.Fatalf("feedback summary mismatch: %+v", fbEnv.Data.Summary)
	}
	if len(fbEnv.Data.Items) != 3 || fbEnv.Data.Items[2].ID != ticketNoReplyTime.ID {
		t.Fatalf("feedback default DESC order must place NULL last_message_at last: %+v", fbEnv.Data.Items)
	}
	if strings.Contains(fbRes.Body.String(), `"updated_at"`) {
		t.Fatalf("feedback response unexpectedly contained updated_at: %s", fbRes.Body.String())
	}
	fbAscRes := perform(router, http.MethodGet, "/api/admin/feedback/tickets?sort=last_message_at&direction=asc", nil, rootHeaders)
	if fbAscRes.Code != http.StatusOK {
		t.Fatalf("GET feedback asc = %d: %s", fbAscRes.Code, fbAscRes.Body.String())
	}
	var fbAscEnv struct {
		Data adminFeedbackTicketListResponse `json:"data"`
	}
	if err := json.Unmarshal(fbAscRes.Body.Bytes(), &fbAscEnv); err != nil {
		t.Fatal(err)
	}
	if len(fbAscEnv.Data.Items) != 3 || fbAscEnv.Data.Items[2].ID != ticketNoReplyTime.ID {
		t.Fatalf("feedback ASC order must also place NULL last_message_at last: %+v", fbAscEnv.Data.Items)
	}
	fbBodySearch := perform(router, http.MethodGet, "/api/admin/feedback/tickets?q=BODY_ONLY_SECRET_TOKEN", nil, rootHeaders)
	if fbBodySearch.Code != http.StatusOK || !strings.Contains(fbBodySearch.Body.String(), `"total":0`) {
		t.Fatalf("feedback search must not match body: %d %s", fbBodySearch.Code, fbBodySearch.Body.String())
	}
	fbSubjectSearch := perform(router, http.MethodGet, "/api/admin/feedback/tickets?q=invoice", nil, rootHeaders)
	if fbSubjectSearch.Code != http.StatusOK || !strings.Contains(fbSubjectSearch.Body.String(), `"total":1`) {
		t.Fatalf("feedback subject search failed: %d %s", fbSubjectSearch.Code, fbSubjectSearch.Body.String())
	}

	// A21 announcements：分页信封 + summary.read_records + 不搜正文 + 显式 DTO 不含 deleted_at 且排除软删行。
	annRes := perform(router, http.MethodGet, "/api/admin/announcements?per_page=1&page=1", nil, rootHeaders)
	if annRes.Code != http.StatusOK {
		t.Fatalf("GET announcements = %d: %s", annRes.Code, annRes.Body.String())
	}
	if strings.Contains(annRes.Body.String(), `"deleted_at"`) {
		t.Fatalf("admin announcements DTO leaked deleted_at: %s", annRes.Body.String())
	}
	if !strings.Contains(annRes.Body.String(), `"updated_at"`) {
		t.Fatalf("admin announcements DTO missing updated_at: %s", annRes.Body.String())
	}
	var annEnv struct {
		Data adminAnnouncementListResponse `json:"data"`
	}
	if err := json.Unmarshal(annRes.Body.Bytes(), &annEnv); err != nil {
		t.Fatal(err)
	}
	if annEnv.Data.Total != 2 || annEnv.Data.TotalPages != 2 || len(annEnv.Data.Items) != 1 || annEnv.Data.Summary.Total != 2 || annEnv.Data.Summary.ReadRecords != 2 {
		t.Fatalf("announcements page/summary mismatch: %+v", annEnv.Data)
	}
	annBodySearch := perform(router, http.MethodGet, "/api/admin/announcements?q=ANN_BODY_ONLY_SECRET", nil, rootHeaders)
	if annBodySearch.Code != http.StatusOK || !strings.Contains(annBodySearch.Body.String(), `"total":0`) {
		t.Fatalf("announcements search must not match content body: %d %s", annBodySearch.Code, annBodySearch.Body.String())
	}

	// A22 share-links：summary + resource_type 筛选 + 不搜备注。
	shRes := perform(router, http.MethodGet, "/api/admin/share-links", nil, rootHeaders)
	if shRes.Code != http.StatusOK {
		t.Fatalf("GET share-links = %d: %s", shRes.Code, shRes.Body.String())
	}
	var shEnv struct {
		Data adminShareLinksListResponse `json:"data"`
	}
	if err := json.Unmarshal(shRes.Body.Bytes(), &shEnv); err != nil {
		t.Fatal(err)
	}
	if shEnv.Data.Summary.Total != 3 || shEnv.Data.Summary.Active != 1 || shEnv.Data.Summary.Revoked != 1 || shEnv.Data.Summary.Expired != 1 {
		t.Fatalf("share-links summary mismatch: %+v", shEnv.Data.Summary)
	}
	shRemote := perform(router, http.MethodGet, "/api/admin/share-links?resource_type=remote_connection", nil, rootHeaders)
	if shRemote.Code != http.StatusOK || !strings.Contains(shRemote.Body.String(), `"total":1`) {
		t.Fatalf("share-links resource_type filter failed: %d %s", shRemote.Code, shRemote.Body.String())
	}
	shNote := perform(router, http.MethodGet, "/api/admin/share-links?q=PRIVATE_NOTE_DO_NOT_SEARCH", nil, rootHeaders)
	if shNote.Code != http.StatusOK || !strings.Contains(shNote.Body.String(), `"total":0`) {
		t.Fatalf("share-links search must not match note: %d %s", shNote.Code, shNote.Body.String())
	}

	// A23 webhooks：summary + scope=all 精确筛选 + status=failing + 不搜密钥。
	whRes := perform(router, http.MethodGet, "/api/admin/webhooks", nil, rootHeaders)
	if whRes.Code != http.StatusOK {
		t.Fatalf("GET webhooks = %d: %s", whRes.Code, whRes.Body.String())
	}
	var whEnv struct {
		Data adminWebhooksListResponse `json:"data"`
	}
	if err := json.Unmarshal(whRes.Body.Bytes(), &whEnv); err != nil {
		t.Fatal(err)
	}
	if whEnv.Data.Summary.Total != 3 || whEnv.Data.Summary.Enabled != 2 || whEnv.Data.Summary.Disabled != 1 || whEnv.Data.Summary.Failing != 1 {
		t.Fatalf("webhooks summary mismatch: %+v", whEnv.Data.Summary)
	}
	whScopeAll := perform(router, http.MethodGet, "/api/admin/webhooks?scope=all", nil, rootHeaders)
	if whScopeAll.Code != http.StatusOK || !strings.Contains(whScopeAll.Body.String(), `"total":1`) {
		t.Fatalf("webhooks scope=all filter failed: %d %s", whScopeAll.Code, whScopeAll.Body.String())
	}
	whFailing := perform(router, http.MethodGet, "/api/admin/webhooks?status=failing", nil, rootHeaders)
	if whFailing.Code != http.StatusOK || !strings.Contains(whFailing.Body.String(), `"total":1`) {
		t.Fatalf("webhooks status=failing filter failed: %d %s", whFailing.Code, whFailing.Body.String())
	}
	whSecret := perform(router, http.MethodGet, "/api/admin/webhooks?q=whsec_secret_do_not_search", nil, rootHeaders)
	if whSecret.Code != http.StatusOK || !strings.Contains(whSecret.Body.String(), `"total":0`) {
		t.Fatalf("webhooks search must not match secret: %d %s", whSecret.Code, whSecret.Body.String())
	}
	// R1-H1 隐私侧信道：Webhook URL 仅按脱敏 scheme://host 匹配，严禁命中 userinfo/path/query 中的凭据或令牌（含无斜杠直带 ?query 形态），同时核验 domain/mailbox 关联列绑定参数未移位。
	for _, tc := range []struct {
		term      string
		wantTotal string
	}{
		{"hooks.example.com", `"total":1`},
		{"noslash-dom.example.test", `"total":1`},
		{dom.Domain, `"total":2`}, // 同时命中 domain_name 与 mailbox_email 含该域名
		{mb.Email, `"total":1`},
	} {
		hit := perform(router, http.MethodGet, "/api/admin/webhooks?q="+url.QueryEscape(tc.term), nil, rootHeaders)
		if hit.Code != http.StatusOK || !strings.Contains(hit.Body.String(), tc.wantTotal) {
			t.Fatalf("webhooks search %q want %s: %d %s", tc.term, tc.wantTotal, hit.Code, hit.Body.String())
		}
	}
	for _, secretTerm := range []string{"owner-secret", "token=secret-xyz", "dom-query-secret", "user:pass", "services/T000"} {
		res := perform(router, http.MethodGet, "/api/admin/webhooks?q="+url.QueryEscape(secretTerm), nil, rootHeaders)
		if res.Code != http.StatusOK || !strings.Contains(res.Body.String(), `"total":0`) {
			t.Fatalf("webhooks search leaked URL secret %q: %d %s", secretTerm, res.Code, res.Body.String())
		}
	}

	// A24 audit-logs：summary + 彻底禁止搜 metadata 载荷 + 过渡参数 from==to 精确闭区间命中 + actor/target 参数报错带真实字段名。
	auRes := perform(router, http.MethodGet, "/api/admin/audit-logs?category=all", nil, rootHeaders)
	if auRes.Code != http.StatusOK {
		t.Fatalf("GET audit-logs = %d: %s", auRes.Code, auRes.Body.String())
	}
	var auEnv struct {
		Data auditLogListResponse `json:"data"`
	}
	if err := json.Unmarshal(auRes.Body.Bytes(), &auEnv); err != nil {
		t.Fatal(err)
	}
	if auEnv.Data.Summary.Total < 2 || auEnv.Data.Summary.Security < 1 || auEnv.Data.Summary.Activity < 1 {
		t.Fatalf("audit summary mismatch: %+v", auEnv.Data.Summary)
	}
	auMeta := perform(router, http.MethodGet, "/api/admin/audit-logs?category=all&q=META_ONLY_SECRET_PAYLOAD", nil, rootHeaders)
	if auMeta.Code != http.StatusOK || !strings.Contains(auMeta.Body.String(), `"total":0`) {
		t.Fatalf("audit-logs search must NOT match metadata payload: %d %s", auMeta.Code, auMeta.Body.String())
	}
	auAction := perform(router, http.MethodGet, "/api/admin/audit-logs?category=all&q=user.authorization", nil, rootHeaders)
	if auAction.Code != http.StatusOK || !strings.Contains(auAction.Body.String(), `"total":1`) {
		t.Fatalf("audit-logs action search failed: %d %s", auAction.Code, auAction.Body.String())
	}
	exactTS := t0.Format(time.RFC3339)
	auExact := perform(router, http.MethodGet, "/api/admin/audit-logs?category=all&from="+url.QueryEscape(exactTS)+"&to="+url.QueryEscape(exactTS), nil, rootHeaders)
	if auExact.Code != http.StatusOK || !strings.Contains(auExact.Body.String(), `"total":1`) {
		t.Fatalf("audit-logs legacy from==to exact endpoint miss: %d %s", auExact.Code, auExact.Body.String())
	}
	auInverted := perform(router, http.MethodGet, "/api/admin/audit-logs?category=all&from="+url.QueryEscape(t0.Add(time.Second).Format(time.RFC3339))+"&to="+url.QueryEscape(exactTS), nil, rootHeaders)
	if auInverted.Code != http.StatusBadRequest {
		t.Fatalf("audit-logs legacy from>to = %d, want 400: %s", auInverted.Code, auInverted.Body.String())
	}
	tooLong := strings.Repeat("a", 201)
	for _, field := range []string{"actor", "target"} {
		badFieldRes := perform(router, http.MethodGet, "/api/admin/audit-logs?category=all&"+field+"="+tooLong, nil, rootHeaders)
		if badFieldRes.Code != http.StatusBadRequest || !strings.Contains(badFieldRes.Body.String(), field+" must be at most") {
			t.Fatalf("audit-logs %s length validation error mismatch: %d %s", field, badFieldRes.Code, badFieldRes.Body.String())
		}
	}
}

func mustHashSecretForTest(t *testing.T, plain string) string {
	t.Helper()
	h, err := auth.HashSecret(plain)
	if err != nil {
		t.Fatal(err)
	}
	return h
}

type fixedTestClock time.Time

func (c fixedTestClock) Now() time.Time { return time.Time(c) }

func staticClockForTest(now time.Time) fixedTestClock { return fixedTestClock(now) }
