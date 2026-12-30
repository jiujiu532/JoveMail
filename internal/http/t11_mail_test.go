package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	jovedb "jovemail/internal/db"
	"jovemail/internal/models"
	"jovemail/internal/ratelimit"
	"jovemail/internal/remotepool"
	"jovemail/internal/secret"

	"gorm.io/gorm"
)

func waitRefreshJobTerminal(t *testing.T, db *gorm.DB, jobID uint) {
	t.Helper()
	if jobID == 0 {
		return
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		var job models.RemoteRefreshJob
		if err := db.Select("id", "status").First(&job, jobID).Error; err != nil {
			return
		}
		if job.Status != "running" && job.Status != "pending" {
			return
		}
		if time.Now().After(deadline) {
			t.Errorf("refresh job %d did not reach terminal status within 5s (status=%s)", jobID, job.Status)
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
}

func t11SessionHeaders(t *testing.T, h *Handler, user models.User) map[string]string {
	t.Helper()
	tok, err := h.Sessions.Create(user.ID, user.Role, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	return map[string]string{
		"Cookie":              sessionCookieName + "=" + tok,
		"Sec-Fetch-Site":      "same-origin",
		ConsoleContractHeader: ConsoleContractVersion,
	}
}

func TestT11_1_SupplyVsInventoryStrictSeparationAndThreeGroupSettings(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	ciph, err := secret.New("t11-mail-test-secret-0123456789ab")
	if err != nil {
		t.Fatal(err)
	}
	h := &Handler{
		Config: config.Config{
			DevMode:             false,
			PublicBaseURL:       "https://mail.example.test",
			SessionSecret:       "t11-session-secret",
			SecretEncryptionKey: "t11-mail-test-secret-0123456789ab",
			FrontendDist:        t.TempDir(),
		},
		DB:       db,
		Sessions: auth.NewSessionService("t11-session-secret", db),
		APIKeys:  auth.APIKeyService{DB: db},
		Secrets:  ciph,
	}
	router := NewRouter(h)

	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	supplyAdmin := models.User{
		Email:            "t11-supply@example.test",
		PasswordHash:     hash,
		Role:             models.UserRoleAdmin,
		AdminPermissions: models.AdminPermissions{models.AdminSupply},
		Enabled:          true,
		EmailVerified:    true,
	}
	invAdmin := models.User{
		Email:            "t11-inventory@example.test",
		PasswordHash:     hash,
		Role:             models.UserRoleAdmin,
		AdminPermissions: models.AdminPermissions{models.AdminInventory},
		Enabled:          true,
		EmailVerified:    true,
	}
	user := models.User{
		Email:         "t11-buyer@example.test",
		PasswordHash:  hash,
		Role:          models.UserRoleUser,
		Enabled:       true,
		EmailVerified: true,
	}
	for _, u := range []*models.User{&supplyAdmin, &invAdmin, &user} {
		if err := db.Create(u).Error; err != nil {
			t.Fatal(err)
		}
	}

	supplyHeaders := t11SessionHeaders(t, h, supplyAdmin)
	invHeaders := t11SessionHeaders(t, h, invAdmin)
	userHeaders := t11SessionHeaders(t, h, user)

	// 1. supply 与 inventory 权限严格互斥（越界一律 404 隐匿）。
	for _, path := range []string{"/api/admin/remote-pools", "/api/admin/remote-inventory"} {
		if res := perform(router, http.MethodGet, path, nil, supplyHeaders); res.Code != http.StatusNotFound {
			t.Fatalf("supply-only GET %s = %d, want 404: %s", path, res.Code, res.Body.String())
		}
	}
	for _, path := range []string{"/api/admin/mail-planes", "/api/admin/mail-planes/history"} {
		if res := perform(router, http.MethodGet, path, nil, invHeaders); res.Code != http.StatusNotFound {
			t.Fatalf("inventory-only GET %s = %d, want 404: %s", path, res.Code, res.Body.String())
		}
	}
	if res := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{"expected_version": 1, "domain_enabled": false}, invHeaders); res.Code != http.StatusNotFound {
		t.Fatalf("inventory-only PATCH /api/admin/mail-planes = %d, want 404", res.Code)
	}

	// 2. 初始读与首次合法保存（三组同版修订号 1 -> 2）。
	initRes := perform(router, http.MethodGet, "/api/admin/mail-planes", nil, supplyHeaders)
	if initRes.Code != http.StatusOK {
		t.Fatalf("GET /api/admin/mail-planes = %d: %s", initRes.Code, initRes.Body.String())
	}
	var initEnv testEnvelope[adminMailPlaneSettingsDTO]
	if err := json.Unmarshal(initRes.Body.Bytes(), &initEnv); err != nil {
		t.Fatal(err)
	}
	if initEnv.Data.Version != 1 {
		t.Fatalf("initial version = %d, want 1", initEnv.Data.Version)
	}

	saveV2 := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"expected_version": 1,
		"domain_buy_min":   2,
		"domain_buy_max":   15,
		"families": []map[string]any{
			{"family": "outlook", "sell_enabled": true, "bind_enabled": true, "reclaim_hours": 36},
		},
	}, supplyHeaders)
	if saveV2.Code != http.StatusOK {
		t.Fatalf("save v2 = %d: %s", saveV2.Code, saveV2.Body.String())
	}
	var v2Env testEnvelope[adminMailPlaneSettingsDTO]
	if err := json.Unmarshal(saveV2.Body.Bytes(), &v2Env); err != nil {
		t.Fatal(err)
	}
	if v2Env.Data.Version != 2 {
		t.Fatalf("v2 version = %d, want 2", v2Env.Data.Version)
	}

	// 3. 仅改自绑开关（bind_enabled）不得改变已保存的 sell_enabled 与 reclaim_hours。
	bindOnly := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"expected_version": 2,
		"families": []map[string]any{
			{"family": "outlook", "bind_enabled": false},
		},
	}, supplyHeaders)
	if bindOnly.Code != http.StatusOK {
		t.Fatalf("bind-only patch = %d: %s", bindOnly.Code, bindOnly.Body.String())
	}
	var v3Env testEnvelope[adminMailPlaneSettingsDTO]
	if err := json.Unmarshal(bindOnly.Body.Bytes(), &v3Env); err != nil {
		t.Fatal(err)
	}
	if v3Env.Data.Version != 3 {
		t.Fatalf("v3 version = %d, want 3", v3Env.Data.Version)
	}
	var foundOutlook bool
	for _, f := range v3Env.Data.Families {
		if f.Family == models.RemoteFamilyOutlook {
			foundOutlook = true
			if !f.SellEnabled || f.ReclaimHours != 36 || f.BindEnabled == nil || *f.BindEnabled {
				t.Fatalf("bind-only patch altered sell/reclaim: %+v", f)
			}
		}
	}
	if !foundOutlook {
		t.Fatal("outlook family missing from v3 response")
	}

	// 4. 任一配置错误（含非 Outlook 开售或坏区间）三组均不发布且版本号不变。
	badNonOutlook := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"expected_version": 3,
		"domain_enabled":   false,
		"advanced_buy_min": 5,
		"families": []map[string]any{
			{"family": "gmail", "sell_enabled": true, "reclaim_hours": 12},
		},
	}, supplyHeaders)
	if badNonOutlook.Code != http.StatusBadRequest {
		t.Fatalf("gmail sell_enabled=true = %d, want 400: %s", badNonOutlook.Code, badNonOutlook.Body.String())
	}
	badRange := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"expected_version": 3,
		"domain_enabled":   false,
		"domain_buy_min":   20,
		"domain_buy_max":   5,
		"families": []map[string]any{
			{"family": "outlook", "reclaim_hours": 48},
		},
	}, supplyHeaders)
	if badRange.Code != http.StatusBadRequest {
		t.Fatalf("invalid domain buy range = %d, want 400: %s", badRange.Code, badRange.Body.String())
	}

	// 验证三组全部回滚、版本号仍为 3。
	afterBad := perform(router, http.MethodGet, "/api/admin/mail-planes", nil, supplyHeaders)
	if afterBad.Code != http.StatusOK {
		t.Fatalf("GET after bad = %d: %s", afterBad.Code, afterBad.Body.String())
	}
	var afterEnv testEnvelope[adminMailPlaneSettingsDTO]
	if err := json.Unmarshal(afterBad.Body.Bytes(), &afterEnv); err != nil {
		t.Fatal(err)
	}
	if afterEnv.Data.Version != 3 || !afterEnv.Data.DomainEnabled || afterEnv.Data.DomainBuyMin != 2 || afterEnv.Data.DomainBuyMax != 15 {
		t.Fatalf("failed patches leaked mutations: %+v", afterEnv.Data)
	}

	// 5. 历史接口仅只读预览，不改变当前版本。
	histList := perform(router, http.MethodGet, "/api/admin/mail-planes/history", nil, supplyHeaders)
	if histList.Code != http.StatusOK {
		t.Fatalf("GET history = %d: %s", histList.Code, histList.Body.String())
	}
	histV1 := perform(router, http.MethodGet, "/api/admin/mail-planes/history/1", nil, supplyHeaders)
	if histV1.Code != http.StatusOK {
		t.Fatalf("GET history/1 = %d: %s", histV1.Code, histV1.Body.String())
	}
	afterHist := perform(router, http.MethodGet, "/api/admin/mail-planes", nil, supplyHeaders)
	var afterHistEnv testEnvelope[adminMailPlaneSettingsDTO]
	if err := json.Unmarshal(afterHist.Body.Bytes(), &afterHistEnv); err != nil {
		t.Fatal(err)
	}
	if afterHistEnv.Data.Version != 3 {
		t.Fatalf("reading history mutated current version: got %d, want 3", afterHistEnv.Data.Version)
	}

	// 6. 即使底层存量行被手工置入 gmail sell_enabled=true，GET /api/advanced-catalog 仍只暴露 outlook。
	encodedLegacy, err := jovedb.EncodeMailPlaneFamilySettings([]models.MailPlaneFamilySetting{
		{Family: models.RemoteFamilyOutlook, SellEnabled: true, ReclaimHours: 36},
		{Family: models.RemoteFamilyGmail, SellEnabled: true, ReclaimHours: 24},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&models.SystemMailPlaneSettings{}).Where("id = ?", 1).Update("family_settings_json", encodedLegacy).Error; err != nil {
		t.Fatal(err)
	}
	catRes := perform(router, http.MethodGet, "/api/advanced-catalog", nil, userHeaders)
	if catRes.Code != http.StatusOK {
		t.Fatalf("GET /api/advanced-catalog = %d: %s", catRes.Code, catRes.Body.String())
	}
	var catEnv testEnvelope[advancedCatalogDTO]
	if err := json.Unmarshal(catRes.Body.Bytes(), &catEnv); err != nil {
		t.Fatal(err)
	}
	for _, item := range catEnv.Data.Items {
		if item.Family != models.RemoteFamilyOutlook {
			t.Fatalf("non-outlook family leaked into advanced catalog: %+v", item)
		}
	}
}

func TestT11_1_InventoryT06QuerySummaryAndRecycleLeaseIsolation(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	ciph, err := secret.New("t11-inv-test-secret-0123456789abc")
	if err != nil {
		t.Fatal(err)
	}
	h := &Handler{
		Config: config.Config{
			DevMode:             false,
			PublicBaseURL:       "https://mail.example.test",
			SessionSecret:       "t11-inv-session-secret",
			SecretEncryptionKey: "t11-inv-test-secret-0123456789abc",
			FrontendDist:        t.TempDir(),
		},
		DB:       db,
		Sessions: auth.NewSessionService("t11-inv-session-secret", db),
		APIKeys:  auth.APIKeyService{DB: db},
		Secrets:  ciph,
	}
	router := NewRouter(h)

	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	invAdmin := models.User{
		Email:            "t11-inv-admin@example.test",
		PasswordHash:     hash,
		Role:             models.UserRoleAdmin,
		AdminPermissions: models.AdminPermissions{models.AdminInventory},
		Enabled:          true,
		EmailVerified:    true,
	}
	tenantA := models.User{Email: "t11-tenant-a@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
	tenantB := models.User{Email: "t11-tenant-b@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
	for _, u := range []*models.User{&invAdmin, &tenantA, &tenantB} {
		if err := db.Create(u).Error; err != nil {
			t.Fatal(err)
		}
	}

	// 配置固定租期 24h，供 assign 使用。
	if _, err := jovedb.EnsureSystemMailPlaneSettings(db); err != nil {
		t.Fatal(err)
	}
	famJSON, err := jovedb.EncodeMailPlaneFamilySettings([]models.MailPlaneFamilySetting{
		{Family: models.RemoteFamilyOutlook, SellEnabled: true, ReclaimHours: 24},
		{Family: models.RemoteFamilyGmail, SellEnabled: false, ReclaimHours: 24},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&models.SystemMailPlaneSettings{}).Where("id = ?", 1).Update("family_settings_json", famJSON).Error; err != nil {
		t.Fatal(err)
	}

	outlookPool := models.RemotePool{Family: models.RemoteFamilyOutlook, Name: "AlphaPool", Enabled: true}
	gmailPool := models.RemotePool{Family: models.RemoteFamilyGmail, Name: "BetaPool", Enabled: true}
	if err := db.Create(&outlookPool).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&gmailPool).Error; err != nil {
		t.Fatal(err)
	}

	baseTime := time.Date(2026, 3, 1, 10, 0, 0, 0, time.UTC)
	conns := []models.RemoteConnection{
		{
			OwnerID: invAdmin.ID, AccessMode: models.RemoteAccessModePool, PoolID: &outlookPool.ID,
			ProviderKind: "microsoft_graph", Address: "a-avail@outlook.com", DisplayName: "Box Alpha",
			Status: "healthy", InventoryStatus: models.RemotePoolInventoryAvailable, SecretCipher: "sealed-1",
			AccessGeneration: 0, CreatedAt: baseTime,
		},
		{
			OwnerID: invAdmin.ID, AccessMode: models.RemoteAccessModePool, PoolID: &outlookPool.ID,
			ProviderKind: "microsoft_graph", Address: "b-quar@outlook.com", DisplayName: "Box Beta",
			Status: "healthy", InventoryStatus: models.RemotePoolInventoryQuarantine, SecretCipher: "sealed-2",
			AccessGeneration: 2, CreatedAt: baseTime.Add(time.Hour),
		},
		{
			OwnerID: invAdmin.ID, AccessMode: models.RemoteAccessModePool, PoolID: &gmailPool.ID,
			ProviderKind: "gmail_imap", Address: "c-retired@gmail.com", DisplayName: "Box Gamma",
			Status: "healthy", InventoryStatus: models.RemotePoolInventoryRetired, SecretCipher: "sealed-3",
			AccessGeneration: 1, CreatedAt: baseTime.Add(2 * time.Hour),
		},
	}
	for i := range conns {
		if err := db.Create(&conns[i]).Error; err != nil {
			t.Fatal(err)
		}
	}

	invHeaders := t11SessionHeaders(t, h, invAdmin)

	// 1. T06 默认分页（per_page=50）与全量 summary。
	listAll := perform(router, http.MethodGet, "/api/admin/remote-inventory", nil, invHeaders)
	if listAll.Code != http.StatusOK {
		t.Fatalf("GET /api/admin/remote-inventory = %d: %s", listAll.Code, listAll.Body.String())
	}
	var allEnv testEnvelope[adminRemoteInventoryListResponse]
	if err := json.Unmarshal(listAll.Body.Bytes(), &allEnv); err != nil {
		t.Fatal(err)
	}
	if allEnv.Data.PerPage != 50 || allEnv.Data.Total != 3 ||
		allEnv.Data.Summary.Total != 3 || allEnv.Data.Summary.Available != 1 ||
		allEnv.Data.Summary.Quarantined != 1 || allEnv.Data.Summary.Disabled != 1 ||
		allEnv.Data.Summary.Assigned != 0 {
		t.Fatalf("unexpected T06 inventory response: %+v", allEnv.Data)
	}

	// 2. 非法 per_page=501 / 0 / 非法 sort / 非法 inventory_status 返回 400。
	for _, badQuery := range []string{
		"per_page=0",
		"per_page=501",
		"sort=secret",
		"direction=sideways",
		"inventory_status=bogus",
		"created_from=not-rfc3339",
	} {
		h.RateLimiter = ratelimit.New()
		res := perform(router, http.MethodGet, "/api/admin/remote-inventory?"+badQuery, nil, invHeaders)
		if res.Code != http.StatusBadRequest {
			t.Fatalf("GET ?%s = %d, want 400: %s", badQuery, res.Code, res.Body.String())
		}
	}
	h.RateLimiter = ratelimit.New()

	// 3. 标准档位 200/500、排序 email asc、q 搜索号池名、inventory_status=quarantined、时间范围筛选。
	qPool := perform(router, http.MethodGet, "/api/admin/remote-inventory?per_page=200&q=AlphaPool&sort=email&direction=asc", nil, invHeaders)
	if qPool.Code != http.StatusOK {
		t.Fatalf("GET q=AlphaPool = %d: %s", qPool.Code, qPool.Body.String())
	}
	var qPoolEnv testEnvelope[adminRemoteInventoryListResponse]
	if err := json.Unmarshal(qPool.Body.Bytes(), &qPoolEnv); err != nil {
		t.Fatal(err)
	}
	if qPoolEnv.Data.Total != 2 || len(qPoolEnv.Data.Items) != 2 ||
		qPoolEnv.Data.Items[0].Address != "a-avail@outlook.com" || qPoolEnv.Data.Items[1].Address != "b-quar@outlook.com" {
		t.Fatalf("q=AlphaPool sort=email asc got: %+v", qPoolEnv.Data)
	}

	qQuar := perform(router, http.MethodGet, "/api/admin/remote-inventory?per_page=500&inventory_status=quarantined", nil, invHeaders)
	if qQuar.Code != http.StatusOK {
		t.Fatalf("GET inventory_status=quarantined = %d: %s", qQuar.Code, qQuar.Body.String())
	}
	var qQuarEnv testEnvelope[adminRemoteInventoryListResponse]
	if err := json.Unmarshal(qQuar.Body.Bytes(), &qQuarEnv); err != nil {
		t.Fatal(err)
	}
	if qQuarEnv.Data.Total != 1 || qQuarEnv.Data.Items[0].ID != conns[1].ID {
		t.Fatalf("quarantined filter got: %+v", qQuarEnv.Data)
	}

	// 4. 分配给租户 A -> 写入旧信 -> 回收（return）保留信件供管理审核 -> 清退隔离并分配给租户 B -> 租户 B 不得读到租户 A 的旧信。
	connID := conns[0].ID
	assignA := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/remote-inventory/%d/assign", connID), map[string]any{"user_id": tenantA.ID}, invHeaders)
	if assignA.Code != http.StatusOK {
		t.Fatalf("assign tenantA = %d: %s", assignA.Code, assignA.Body.String())
	}
	var assignAEnv testEnvelope[adminRemoteInventoryItem]
	if err := json.Unmarshal(assignA.Body.Bytes(), &assignAEnv); err != nil {
		t.Fatal(err)
	}
	gen1 := assignAEnv.Data.AccessGeneration
	if gen1 != 1 {
		t.Fatalf("tenantA generation = %d, want 1", gen1)
	}

	oldMsg := models.Message{
		ID:                 "t11-old-gen1-msg",
		OwnerID:            &tenantA.ID,
		RemoteConnectionID: &connID,
		RemoteAssignmentID: assignAEnv.Data.AssignmentID,
		AccessGeneration:   gen1,
		ProviderMessageKey: "prov-gen1-001",
		Recipient:          conns[0].Address,
		RecipientLocal:     "a-avail",
		RecipientDomain:    "outlook.com",
		RootDomain:         "outlook.com",
		FromAddress:        "bank@example.test",
		Subject:            "Tenant A Secret OTP",
		TextContent:        "code=998877",
		CreatedAt:          time.Now().UTC(),
		ExpiresAt:          time.Now().UTC().Add(24 * time.Hour),
	}
	if err := db.Create(&oldMsg).Error; err != nil {
		t.Fatal(err)
	}

	// 回收租约（return）：邮件保留在库中，管理端跨租期列表可见。
	retA := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/remote-inventory/%d/return", connID), map[string]any{
		"access_generation": gen1,
		"reason":            "lease ended",
	}, invHeaders)
	if retA.Code != http.StatusOK {
		t.Fatalf("return tenantA = %d: %s", retA.Code, retA.Body.String())
	}
	var retainedCount int64
	if err := db.Model(&models.Message{}).Where("id = ?", oldMsg.ID).Count(&retainedCount).Error; err != nil {
		t.Fatal(err)
	}
	if retainedCount != 1 {
		t.Fatalf("recycle must retain message for audit, count=%d", retainedCount)
	}
	adminMsgs := perform(router, http.MethodGet, fmt.Sprintf("/api/admin/remote-inventory/%d/messages", connID), nil, invHeaders)
	if adminMsgs.Code != http.StatusOK || !strings.Contains(adminMsgs.Body.String(), "Tenant A Secret OTP") {
		t.Fatalf("admin inventory messages should retain old message: %d %s", adminMsgs.Code, adminMsgs.Body.String())
	}

	// 模拟下一任租户 B 获得新代次（gen=2）分配；校验租户 B 访问该连接邮件列表看不到 gen=1 的旧信。
	if err := db.Model(&models.RemoteConnection{}).Where("id = ?", connID).Update("inventory_status", models.RemotePoolInventoryAvailable).Error; err != nil {
		t.Fatal(err)
	}
	svc := remotepool.NewService(db)
	assignB, err := svc.Assign(outlookPool.ID, connID, tenantB.ID, 24*time.Hour)
	if err != nil {
		t.Fatalf("assign tenantB failed: %v", err)
	}
	if assignB.Generation <= gen1 {
		t.Fatalf("tenantB generation = %d, want > %d", assignB.Generation, gen1)
	}

	tenantBHeaders := t11SessionHeaders(t, h, tenantB)
	tenantBMsgList := perform(router, http.MethodGet, fmt.Sprintf("/api/remote-connections/%d/messages?family=outlook", connID), nil, tenantBHeaders)
	if tenantBMsgList.Code != http.StatusOK {
		t.Fatalf("tenantB list messages = %d: %s", tenantBMsgList.Code, tenantBMsgList.Body.String())
	}
	if strings.Contains(tenantBMsgList.Body.String(), "Tenant A Secret OTP") || strings.Contains(tenantBMsgList.Body.String(), oldMsg.ID) {
		t.Fatalf("tenantB leaked previous tenant message: %s", tenantBMsgList.Body.String())
	}
	// 租户 B 直接按旧消息 ID 读取也必须被拒绝（404）。
	tenantBOldDetail := perform(router, http.MethodGet, fmt.Sprintf("/api/remote-connections/%d/messages/%s?family=outlook", connID, oldMsg.ID), nil, tenantBHeaders)
	if tenantBOldDetail.Code != http.StatusNotFound {
		t.Fatalf("tenantB direct read old message = %d, want 404: %s", tenantBOldDetail.Code, tenantBOldDetail.Body.String())
	}
}

func TestT11_2_RefreshPreviewScopeAndIsolation(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	h := &Handler{
		Config:   config.Config{DevMode: false, SessionSecret: "t11-preview-secret", FrontendDist: t.TempDir()},
		DB:       db,
		Sessions: auth.NewSessionService("t11-preview-secret", db),
		APIKeys:  auth.APIKeyService{DB: db},
	}
	router := NewRouter(h)

	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	owner := models.User{Email: "t11-owner@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
	other := models.User{Email: "t11-other@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&other).Error; err != nil {
		t.Fatal(err)
	}

	// 100 个本人自绑 Outlook + 50 个本人自绑 Gmail = 150 个。
	outlookIDs := make([]uint, 0, 100)
	for i := 0; i < 100; i++ {
		row := models.RemoteConnection{
			OwnerID: owner.ID, AccessMode: models.RemoteAccessModeSelfBound,
			ProviderKind: "microsoft_graph", Address: fmt.Sprintf("out-%03d@outlook.com", i),
			Status: "healthy", SecretCipher: "sealed",
		}
		if err := db.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
		outlookIDs = append(outlookIDs, row.ID)
	}
	gmailIDs := make([]uint, 0, 50)
	for i := 0; i < 50; i++ {
		row := models.RemoteConnection{
			OwnerID: owner.ID, AccessMode: models.RemoteAccessModeSelfBound,
			ProviderKind: "gmail_imap", Address: fmt.Sprintf("gm-%03d@gmail.com", i),
			Status: "healthy", SecretCipher: "sealed",
		}
		if err := db.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
		gmailIDs = append(gmailIDs, row.ID)
	}

	// 额外插入 1 个号池分配给 owner 的连接 + 1 个他人自绑连接，均不得进入预览或泄露。
	pool := models.RemotePool{Family: models.RemoteFamilyOutlook, Name: "PreviewPool", Enabled: true}
	if err := db.Create(&pool).Error; err != nil {
		t.Fatal(err)
	}
	poolConn := models.RemoteConnection{
		OwnerID: owner.ID, AccessMode: models.RemoteAccessModePool, PoolID: &pool.ID,
		InventoryStatus: models.RemotePoolInventoryAssigned, AccessGeneration: 1,
		ProviderKind: "microsoft_graph", Address: "pool-assigned@outlook.com",
		Status: "healthy", SecretCipher: "sealed",
	}
	foreignConn := models.RemoteConnection{
		OwnerID: other.ID, AccessMode: models.RemoteAccessModeSelfBound,
		ProviderKind: "gmail_imap", Address: "foreign@gmail.com",
		Status: "healthy", SecretCipher: "sealed",
	}
	if err := db.Create(&poolConn).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&foreignConn).Error; err != nil {
		t.Fatal(err)
	}

	headers := t11SessionHeaders(t, h, owner)

	// 1. matching 模式：命中 150（T15 开启跨页执行：cross_page_execution_supported=true 且签发 preview_token 与 target_hash；
	// Outlook 100 仍标记 exceeds_single_batch=true 提示超旧单批上限，因 <= 500 保留兼容 connection_ids；Gmail 50 未超限）。
	matchRes := perform(router, http.MethodPost, "/api/app/external-accounts/refresh-preview", map[string]any{
		"scope_mode": "matching",
		"family":     "all",
	}, headers)
	if matchRes.Code != http.StatusOK {
		t.Fatalf("matching preview = %d: %s", matchRes.Code, matchRes.Body.String())
	}
	var matchEnv testEnvelope[externalAccountsRefreshPreviewResponse]
	if err := json.Unmarshal(matchRes.Body.Bytes(), &matchEnv); err != nil {
		t.Fatal(err)
	}
	if matchEnv.Data.TotalMatched != 150 || matchEnv.Data.EligibleCount != 150 || matchEnv.Data.RejectedCount != 0 ||
		!matchEnv.Data.CrossPageExecutionSupported || matchEnv.Data.PreviewToken == "" ||
		matchEnv.Data.MaxBatchSize != 50 || len(matchEnv.Data.Groups) != 2 {
		t.Fatalf("unexpected matching preview: %+v", matchEnv.Data)
	}
	outGroup := matchEnv.Data.Groups[0]
	gmGroup := matchEnv.Data.Groups[1]
	if outGroup.Family != models.RemoteFamilyOutlook || outGroup.EligibleCount != 100 || !outGroup.ExceedsSingleBatch ||
		len(outGroup.ConnectionIDs) != 100 || outGroup.TargetHash == "" {
		t.Fatalf("unexpected outlook group: %+v", outGroup)
	}
	if gmGroup.Family != models.RemoteFamilyGmail || gmGroup.EligibleCount != 50 || gmGroup.ExceedsSingleBatch ||
		len(gmGroup.ConnectionIDs) != 50 || gmGroup.TargetHash == "" {
		t.Fatalf("unexpected gmail group: %+v", gmGroup)
	}

	// 2. selected 模式：选 5 个本人自绑（3 Outlook + 2 Gmail）+ 1 个号池连接 + 1 个他人连接 -> eligible=5, rejected=2，零泄露。
	selectedInput := []uint{outlookIDs[0], outlookIDs[1], outlookIDs[2], gmailIDs[0], gmailIDs[1], poolConn.ID, foreignConn.ID}
	selRes := perform(router, http.MethodPost, "/api/app/external-accounts/refresh-preview", map[string]any{
		"scope_mode":     "selected",
		"connection_ids": selectedInput,
	}, headers)
	if selRes.Code != http.StatusOK {
		t.Fatalf("selected preview = %d: %s", selRes.Code, selRes.Body.String())
	}
	var selEnv testEnvelope[externalAccountsRefreshPreviewResponse]
	if err := json.Unmarshal(selRes.Body.Bytes(), &selEnv); err != nil {
		t.Fatal(err)
	}
	if selEnv.Data.EligibleCount != 5 || selEnv.Data.RejectedCount != 2 || len(selEnv.Data.Groups) != 2 {
		t.Fatalf("unexpected selected preview: %+v", selEnv.Data)
	}
	if strings.Contains(selRes.Body.String(), "foreign@gmail.com") || strings.Contains(selRes.Body.String(), "pool-assigned@outlook.com") {
		t.Fatalf("selected preview leaked rejected connection info: %s", selRes.Body.String())
	}

	// 3. 契约参数拒绝：matching 带 connection_ids / selected 空列表 / 未知字段 -> 400。
	for _, bad := range []map[string]any{
		{"scope_mode": "matching", "connection_ids": []uint{outlookIDs[0]}},
		{"scope_mode": "selected", "connection_ids": []uint{}},
		{"scope_mode": "all"},
		{"scope_mode": "matching", "family": "icloud"},
		{"scope_mode": "matching", "status": "unknown_status"},
		{"scope_mode": "matching", "unknown_field": 1},
	} {
		h.RateLimiter = ratelimit.New()
		res := perform(router, http.MethodPost, "/api/app/external-accounts/refresh-preview", bad, headers)
		if res.Code != http.StatusBadRequest {
			t.Fatalf("bad preview %+v = %d, want 400: %s", bad, res.Code, res.Body.String())
		}
	}
}

func TestT11_2_Step5_LostReceiptIdempotencyAndFamilyIsolation(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	h := &Handler{
		Config:   config.Config{DevMode: false, SessionSecret: "t11-step5-secret", FrontendDist: t.TempDir()},
		DB:       db,
		Sessions: auth.NewSessionService("t11-step5-secret", db),
		APIKeys:  auth.APIKeyService{DB: db},
	}
	router := NewRouter(h)

	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	user := models.User{Email: "t11-step5@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}

	// 仅创建 2 个 Gmail 自绑连接；故意不创建 Outlook 连接，使 Outlook 侧提交被服务端拒绝（400 no connections matched）。
	gm1 := models.RemoteConnection{OwnerID: user.ID, AccessMode: models.RemoteAccessModeSelfBound, ProviderKind: "gmail_imap", Address: "step5-gm1@gmail.com", Status: "healthy", SecretCipher: "sealed"}
	gm2 := models.RemoteConnection{OwnerID: user.ID, AccessMode: models.RemoteAccessModeSelfBound, ProviderKind: "gmail_imap", Address: "step5-gm2@gmail.com", Status: "healthy", SecretCipher: "sealed"}
	if err := db.Create(&gm1).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&gm2).Error; err != nil {
		t.Fatal(err)
	}

	headers := t11SessionHeaders(t, h, user)
	intentID := "t11-step5-intent-001"

	// 1. 同一意图号分别发往 Gmail（服务端成功 201，客户端模拟丢回执）与 Outlook（服务端拒绝 400，零落库）。
	gmailFirst := perform(router, http.MethodPost, "/api/remote-connections/refresh-jobs", map[string]any{
		"family":         "gmail",
		"connection_ids": []uint{gm1.ID, gm2.ID},
		"only_failed":    false,
		"concurrency":    10,
		"request_id":     intentID,
	}, headers)
	if gmailFirst.Code != http.StatusCreated {
		t.Fatalf("gmail first submit = %d, want 201: %s", gmailFirst.Code, gmailFirst.Body.String())
	}
	var firstEnv testEnvelope[models.RemoteRefreshJob]
	if err := json.Unmarshal(gmailFirst.Body.Bytes(), &firstEnv); err != nil {
		t.Fatal(err)
	}
	if firstEnv.Data.ID == 0 || firstEnv.Data.RequestID != intentID || firstEnv.Data.Family != models.RemoteFamilyGmail {
		t.Fatalf("unexpected gmail first job: %+v", firstEnv.Data)
	}
	t.Cleanup(func() {
		waitRefreshJobTerminal(t, db, firstEnv.Data.ID)
	})

	outlookRejected := perform(router, http.MethodPost, "/api/remote-connections/refresh-jobs", map[string]any{
		"family":      "outlook",
		"only_failed": false,
		"concurrency": 10,
		"request_id":  intentID,
	}, headers)
	if outlookRejected.Code != http.StatusBadRequest {
		t.Fatalf("outlook rejected submit = %d, want 400: %s", outlookRejected.Code, outlookRejected.Body.String())
	}

	// 2. 客户端按厂商 + 同一意图号复核：Gmail 查到唯一 1 条，Outlook 查到 0 条（不串厂、无幽灵记录）。
	reconcileGmail := perform(router, http.MethodGet, "/api/remote-connections/refresh-jobs?family=gmail&request_id="+intentID, nil, headers)
	if reconcileGmail.Code != http.StatusOK {
		t.Fatalf("reconcile gmail = %d: %s", reconcileGmail.Code, reconcileGmail.Body.String())
	}
	var gmListEnv testEnvelope[[]models.RemoteRefreshJob]
	if err := json.Unmarshal(reconcileGmail.Body.Bytes(), &gmListEnv); err != nil {
		t.Fatal(err)
	}
	if len(gmListEnv.Data) != 1 || gmListEnv.Data[0].ID != firstEnv.Data.ID {
		t.Fatalf("reconcile gmail got %+v, want 1 job id=%d", gmListEnv.Data, firstEnv.Data.ID)
	}

	reconcileOutlook := perform(router, http.MethodGet, "/api/remote-connections/refresh-jobs?family=outlook&request_id="+intentID, nil, headers)
	if reconcileOutlook.Code != http.StatusOK {
		t.Fatalf("reconcile outlook = %d: %s", reconcileOutlook.Code, reconcileOutlook.Body.String())
	}
	var outListEnv testEnvelope[[]models.RemoteRefreshJob]
	if err := json.Unmarshal(reconcileOutlook.Body.Bytes(), &outListEnv); err != nil {
		t.Fatal(err)
	}
	if len(outListEnv.Data) != 0 {
		t.Fatalf("reconcile outlook leaked/persisted job: %+v", outListEnv.Data)
	}

	// 3. 相同参数重放 Gmail（含乱序重复 connection_ids 归一化为同指纹）-> 202 Accepted + idempotent=true + 仍只建 1 项。
	gmailReplay := perform(router, http.MethodPost, "/api/remote-connections/refresh-jobs", map[string]any{
		"family":         "gmail",
		"connection_ids": []uint{gm2.ID, gm1.ID, gm1.ID},
		"only_failed":    false,
		"concurrency":    10,
		"request_id":     intentID,
	}, headers)
	if gmailReplay.Code != http.StatusAccepted {
		t.Fatalf("gmail idempotent replay = %d, want 202: %s", gmailReplay.Code, gmailReplay.Body.String())
	}
	var replayEnv testEnvelope[struct {
		Job        models.RemoteRefreshJob `json:"job"`
		Idempotent bool                    `json:"idempotent"`
	}]
	if err := json.Unmarshal(gmailReplay.Body.Bytes(), &replayEnv); err != nil {
		t.Fatal(err)
	}
	if !replayEnv.Data.Idempotent || replayEnv.Data.Job.ID != firstEnv.Data.ID {
		t.Fatalf("unexpected replay payload: %+v", replayEnv.Data)
	}

	// 4. 异参重放 Gmail（改 connection_ids 或 concurrency 或 only_failed）-> 409 IDEMPOTENCY_CONFLICT。
	for _, altered := range []map[string]any{
		{"family": "gmail", "connection_ids": []uint{gm1.ID}, "only_failed": false, "concurrency": 10, "request_id": intentID},
		{"family": "gmail", "connection_ids": []uint{gm1.ID, gm2.ID}, "only_failed": false, "concurrency": 20, "request_id": intentID},
		{"family": "gmail", "connection_ids": []uint{gm1.ID, gm2.ID}, "only_failed": true, "concurrency": 10, "request_id": intentID},
	} {
		h.RateLimiter = ratelimit.New()
		conflict := perform(router, http.MethodPost, "/api/remote-connections/refresh-jobs", altered, headers)
		if conflict.Code != http.StatusConflict {
			t.Fatalf("altered replay %+v = %d, want 409: %s", altered, conflict.Code, conflict.Body.String())
		}
		var errEnv struct {
			Code string `json:"code"`
		}
		if err := json.Unmarshal(conflict.Body.Bytes(), &errEnv); err != nil {
			t.Fatal(err)
		}
		if errEnv.Code != ErrorCodeIdempotencyConflict {
			t.Fatalf("altered replay code = %q, want %q", errEnv.Code, ErrorCodeIdempotencyConflict)
		}
	}

	// 校验数据库里仅存 1 条 Gmail 任务、0 条 Outlook 任务。
	var gmailCount, outlookCount int64
	if err := db.Model(&models.RemoteRefreshJob{}).Where("owner_id = ? AND family = ?", user.ID, models.RemoteFamilyGmail).Count(&gmailCount).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&models.RemoteRefreshJob{}).Where("owner_id = ? AND family = ?", user.ID, models.RemoteFamilyOutlook).Count(&outlookCount).Error; err != nil {
		t.Fatal(err)
	}
	if gmailCount != 1 || outlookCount != 0 {
		t.Fatalf("db job counts gmail=%d outlook=%d, want 1/0", gmailCount, outlookCount)
	}

	// 5. 错 family 访问任务详情/停止/日志/流均返回 404 不泄露。
	jobID := firstEnv.Data.ID
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, fmt.Sprintf("/api/remote-connections/refresh-jobs/%d?family=outlook", jobID)},
		{http.MethodPost, fmt.Sprintf("/api/remote-connections/refresh-jobs/%d/stop?family=outlook", jobID)},
		{http.MethodGet, fmt.Sprintf("/api/remote-connections/refresh-logs?family=outlook&job_id=%d", jobID)},
		{http.MethodGet, fmt.Sprintf("/api/remote-connections/refresh-jobs/%d/stream?family=outlook", jobID)},
	} {
		req := httptest.NewRequestWithContext(context.Background(), tc.method, tc.path, nil)
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("wrong family %s %s = %d, want 404: %s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}

	// 6. 非法 request_id 格式返回 400。
	h.RateLimiter = ratelimit.New()
	badReqID := perform(router, http.MethodPost, "/api/remote-connections/refresh-jobs", map[string]any{
		"family":     "gmail",
		"request_id": "bad id with spaces!",
	}, headers)
	if badReqID.Code != http.StatusBadRequest {
		t.Fatalf("invalid request_id = %d, want 400: %s", badReqID.Code, badReqID.Body.String())
	}
}

func TestT11_2_RefreshPreviewFiltersAndInventorySubstates(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	h := &Handler{
		Config:   config.Config{DevMode: false, SessionSecret: "t11-filters-secret", FrontendDist: t.TempDir()},
		DB:       db,
		Sessions: auth.NewSessionService("t11-filters-secret", db),
		APIKeys:  auth.APIKeyService{DB: db},
	}
	router := NewRouter(h)

	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	owner := models.User{Email: "t11-filter-owner@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
	invAdmin := models.User{
		Email:            "t11-filter-inv@example.test",
		PasswordHash:     hash,
		Role:             models.UserRoleAdmin,
		AdminPermissions: models.AdminPermissions{models.AdminInventory},
		Enabled:          true,
		EmailVerified:    true,
	}
	for _, u := range []*models.User{&owner, &invAdmin} {
		if err := db.Create(u).Error; err != nil {
			t.Fatal(err)
		}
	}

	// 1. refresh-preview: status=healthy|reauth|error 互斥划分 + ungrouped + q 按分组/标签名搜索。
	grp := models.RemoteConnectionGroup{OwnerID: owner.ID, Family: models.RemoteFamilyOutlook, Name: "VIP-Team-Alpha"}
	if err := db.Create(&grp).Error; err != nil {
		t.Fatal(err)
	}
	tag := models.RemoteConnectionTag{OwnerID: owner.ID, Name: "PriorityTag99"}
	if err := db.Create(&tag).Error; err != nil {
		t.Fatal(err)
	}

	cHealthy := models.RemoteConnection{
		OwnerID: owner.ID, AccessMode: models.RemoteAccessModeSelfBound,
		ProviderKind: "microsoft_graph", Address: "h1@outlook.com",
		GroupID: &grp.ID, Status: "synced", SecretCipher: "sealed",
	}
	cReauth := models.RemoteConnection{
		OwnerID: owner.ID, AccessMode: models.RemoteAccessModeSelfBound,
		ProviderKind: "microsoft_graph", Address: "r1@outlook.com",
		Status: "reauthorization_required", SecretCipher: "sealed",
	}
	cError := models.RemoteConnection{
		OwnerID: owner.ID, AccessMode: models.RemoteAccessModeSelfBound,
		ProviderKind: "gmail_imap", Address: "e1@gmail.com",
		Status: "degraded", SecretCipher: "sealed",
	}
	cInitial := models.RemoteConnection{
		OwnerID: owner.ID, AccessMode: models.RemoteAccessModeSelfBound,
		ProviderKind: "gmail_imap", Address: "i1@gmail.com",
		Status: "initial", SecretCipher: "sealed",
	}
	for _, c := range []*models.RemoteConnection{&cHealthy, &cReauth, &cError, &cInitial} {
		if err := db.Create(c).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Create(&models.RemoteConnectionTagJoin{
		RemoteConnectionID:    cError.ID,
		RemoteConnectionTagID: tag.ID,
	}).Error; err != nil {
		t.Fatal(err)
	}

	ownerHeaders := t11SessionHeaders(t, h, owner)

	assertPreviewIDs := func(name string, payload map[string]any, wantIDs ...uint) {
		t.Helper()
		h.RateLimiter = ratelimit.New()
		res := perform(router, http.MethodPost, "/api/app/external-accounts/refresh-preview", payload, ownerHeaders)
		if res.Code != http.StatusOK {
			t.Fatalf("%s = %d: %s", name, res.Code, res.Body.String())
		}
		var env testEnvelope[externalAccountsRefreshPreviewResponse]
		if err := json.Unmarshal(res.Body.Bytes(), &env); err != nil {
			t.Fatal(err)
		}
		var got []uint
		for _, g := range env.Data.Groups {
			got = append(got, g.ConnectionIDs...)
		}
		if len(got) != len(wantIDs) {
			t.Fatalf("%s matched ids=%v, want %v", name, got, wantIDs)
		}
		wantSet := make(map[uint]bool, len(wantIDs))
		for _, id := range wantIDs {
			wantSet[id] = true
		}
		for _, id := range got {
			if !wantSet[id] {
				t.Fatalf("%s matched unexpected id=%d (got=%v want=%v)", name, id, got, wantIDs)
			}
		}
	}

	assertPreviewIDs("status=healthy", map[string]any{"scope_mode": "matching", "status": "healthy"}, cHealthy.ID)
	assertPreviewIDs("status=reauth", map[string]any{"scope_mode": "matching", "status": "reauth"}, cReauth.ID)
	assertPreviewIDs("status=error", map[string]any{"scope_mode": "matching", "status": "error"}, cError.ID, cInitial.ID)
	assertPreviewIDs("ungrouped=true", map[string]any{"scope_mode": "matching", "ungrouped": true}, cReauth.ID, cError.ID, cInitial.ID)
	assertPreviewIDs("q=group name", map[string]any{"scope_mode": "matching", "q": "vip-team-alpha"}, cHealthy.ID)
	assertPreviewIDs("q=tag name", map[string]any{"scope_mode": "matching", "q": "prioritytag99"}, cError.ID)

	// ungrouped + group_id 互斥 -> 400。
	h.RateLimiter = ratelimit.New()
	badCombo := perform(router, http.MethodPost, "/api/app/external-accounts/refresh-preview", map[string]any{
		"scope_mode": "matching",
		"ungrouped":  true,
		"group_id":   grp.ID,
	}, ownerHeaders)
	if badCombo.Code != http.StatusBadRequest {
		t.Fatalf("ungrouped+group_id = %d, want 400: %s", badCombo.Code, badCombo.Body.String())
	}

	// 2. GET /api/admin/remote-inventory 支持 reading / handover / revoking 精确筛选。
	pool := models.RemotePool{Family: models.RemoteFamilyOutlook, Name: "SubstatePool", Enabled: true}
	if err := db.Create(&pool).Error; err != nil {
		t.Fatal(err)
	}
	substates := []string{
		models.RemotePoolInventoryReading,
		models.RemotePoolInventoryHandover,
		models.RemotePoolInventoryRevoking,
	}
	byState := make(map[string]uint, len(substates))
	for _, st := range substates {
		row := models.RemoteConnection{
			OwnerID: invAdmin.ID, AccessMode: models.RemoteAccessModePool, PoolID: &pool.ID,
			ProviderKind: "microsoft_graph", Address: st + "@outlook.com",
			Status: "healthy", InventoryStatus: st, SecretCipher: "sealed",
		}
		if err := db.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
		byState[st] = row.ID
	}

	invHeaders := t11SessionHeaders(t, h, invAdmin)
	for _, st := range substates {
		h.RateLimiter = ratelimit.New()
		res := perform(router, http.MethodGet, "/api/admin/remote-inventory?inventory_status="+st, nil, invHeaders)
		if res.Code != http.StatusOK {
			t.Fatalf("inventory_status=%s -> %d: %s", st, res.Code, res.Body.String())
		}
		var env testEnvelope[adminRemoteInventoryListResponse]
		if err := json.Unmarshal(res.Body.Bytes(), &env); err != nil {
			t.Fatal(err)
		}
		if env.Data.Total != 1 || len(env.Data.Items) != 1 || env.Data.Items[0].ID != byState[st] {
			t.Fatalf("inventory_status=%s got %+v, want id=%d", st, env.Data.Items, byState[st])
		}
	}
}
