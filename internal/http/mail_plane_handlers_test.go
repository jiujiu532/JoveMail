package httpapi

import (
	"encoding/json"
	"errors"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"jovemail/internal/auth"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

func TestRemovedMailboxRoutesDoNotConsumeQuota(t *testing.T) {
	db := httpTestDB(t)
	owner := createShareTestUser(t, db, "removed-routes@example.test")
	service := auth.APIKeyService{DB: db}
	key, plain, err := service.CreateFor(&owner.ID, "route-test", 20, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	router := NewRouter(&Handler{DB: db, APIKeys: service})
	for _, route := range router.Routes() {
		for _, prefix := range []string{"/api/public-sources", "/api/admin/public-sources", "/api/public-catalog", "/api/public-mail"} {
			if strings.HasPrefix(route.Path, prefix) {
				t.Errorf("unexpected route %s %s", route.Method, route.Path)
			}
		}
	}
	for _, req := range []struct{ method, path string }{
		{http.MethodGet, "/api/public-sources"},
		{http.MethodPut, "/api/public-sources/test/credential"},
		{http.MethodPatch, "/api/admin/public-sources/test"},
		{http.MethodPost, "/api/public-catalog/purchase"},
		{http.MethodGet, "/api/public-mailboxes"},
		{http.MethodDelete, "/api/public-mailboxes/1"},
		{http.MethodGet, "/api/public-mail"},
		{http.MethodGet, "/api/public-mail/next"},
		{http.MethodGet, "/api/public-mail/messages/test"},
	} {
		resp := perform(router, req.method, req.path, nil, map[string]string{"X-API-Key": plain})
		if resp.Code != http.StatusNotFound {
			t.Errorf("%s %s = %d, want 404", req.method, req.path, resp.Code)
		}
	}
	if n := countFirstPartyMailboxes(t, db); n != 0 {
		t.Errorf("removed routes created %d domain mailboxes", n)
	}
	if err := db.First(key, key.ID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(&owner, owner.ID).Error; err != nil {
		t.Fatal(err)
	}
	if key.TotalUsed != 0 || key.UsedToday != 0 || owner.MonthUsed != 0 || owner.UsedToday != 0 {
		t.Errorf("removed routes consumed quota: key=%d/%d owner=%d/%d", key.TotalUsed, key.UsedToday, owner.MonthUsed, owner.UsedToday)
	}
	var logs int64
	if err := db.Model(&models.APIUsageLog{}).Where("api_key_id = ?", key.ID).Count(&logs).Error; err != nil {
		t.Fatal(err)
	}
	if logs != 0 {
		t.Errorf("removed routes wrote %d usage logs", logs)
	}
}

func mailPlaneAdminSession(t *testing.T, db *gorm.DB) (http.Handler, map[string]string) {
	t.Helper()
	admin := models.User{Email: "supply@example.test", Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminSupply}, Enabled: true, EmailVerified: true}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	h, _ := domainPurchaseTestHandler(t, db)
	headers := purchaseSessionHeaders(t, h, admin)
	headers["Sec-Fetch-Site"] = "same-origin"
	return NewRouter(h), headers
}

func TestMailPlanesRejectUnrepresentableRanges(t *testing.T) {
	db := httpTestDB(t)
	router, headers := mailPlaneAdminSession(t, db)
	const maxCount, maxHours = 2147483647, 2562047
	read := func() mailPlaneSettingsDTO {
		t.Helper()
		res := perform(router, http.MethodGet, "/api/mail-planes", nil, headers)
		var out testEnvelope[mailPlaneSettingsDTO]
		if res.Code != 200 || json.Unmarshal(res.Body.Bytes(), &out) != nil {
			t.Fatalf("get settings = %d", res.Code)
		}
		return out.Data
	}
	before := read()
	for _, body := range []map[string]any{
		{"expected_version": 1, "domain_ttl_min_hours": maxHours + 1, "domain_ttl_max_hours": maxHours + 1},
		{"expected_version": 1, "domain_buy_min": int64(maxCount + 1), "domain_buy_max": int64(maxCount + 1)},
		{"expected_version": 1, "advanced_buy_max": int64(maxCount + 1)},
		{"expected_version": 1, "families": []mailPlaneFamilyDTO{{Family: "outlook", ReclaimHours: maxHours + 1}}},
	} {
		body["domain_enabled"] = false
		res := perform(router, http.MethodPatch, "/api/admin/mail-planes", body, headers)
		if res.Code != 400 || !reflect.DeepEqual(read(), before) {
			t.Errorf("invalid range %v: status=%d, want 400 with no changes", body, res.Code)
		}
	}
	valid := map[string]any{"expected_version": 1, "domain_buy_max": maxCount, "advanced_buy_max": maxCount, "domain_ttl_max_hours": maxHours,
		"families": []mailPlaneFamilyDTO{{Family: "outlook", ReclaimHours: maxHours}}}
	res := perform(router, http.MethodPatch, "/api/admin/mail-planes", valid, headers)
	got := read()
	if res.Code != 200 || got.DomainBuyMax != maxCount || got.AdvancedBuyMax != maxCount || got.DomainTTLMaxHours != maxHours {
		t.Fatalf("legal upper bounds: status=%d settings=%+v", res.Code, got)
	}
	for _, row := range got.Families {
		if row.Family == "outlook" && row.ReclaimHours == maxHours {
			return
		}
	}
	t.Fatal("legal lease duration not saved")
}

func TestMailPlanesPatchReturnsDomainPrice(t *testing.T) {
	db := httpTestDB(t)
	router, headers := mailPlaneAdminSession(t, db)
	request := func(method, path string, body any) mailPlaneSettingsDTO {
		t.Helper()
		resp := perform(router, method, path, body, headers)
		var result testEnvelope[mailPlaneSettingsDTO]
		if resp.Code != http.StatusOK || json.Unmarshal(resp.Body.Bytes(), &result) != nil || !result.Success {
			t.Fatalf("%s %s = %d %s", method, path, resp.Code, resp.Body.String())
		}
		return result.Data
	}
	version := int64(1)
	check := func(buyMax int, cents int64) {
		t.Helper()
		patched := request(http.MethodPatch, "/api/admin/mail-planes", map[string]any{"expected_version": version, "domain_buy_max": buyMax, "domain_unit_cents": 99})
		version++
		got := request(http.MethodGet, "/api/mail-planes", nil)
		if patched.DomainUnitCents != cents || got.DomainUnitCents != cents {
			t.Fatalf("domain_unit_cents: PATCH=%d GET=%d, want %d", patched.DomainUnitCents, got.DomainUnitCents, cents)
		}
		if got.DomainBuyMax != buyMax || !reflect.DeepEqual(patched, got) {
			t.Fatalf("want matching settings with domain_buy_max=%d, PATCH=%+v GET=%+v", buyMax, patched, got)
		}
	}
	check(8, 0)
	if err := db.Create(&models.SystemBillingSettings{ID: 1, DomainUnitCents: 37}).Error; err != nil {
		t.Fatal(err)
	}
	check(9, 37)
}

func TestMailPlanesPricingFailureDoesNotSave(t *testing.T) {
	db := httpTestDB(t)
	router, headers := mailPlaneAdminSession(t, db)
	if err := db.Callback().Query().Before("gorm:query").Register("test:pricing_failure", func(tx *gorm.DB) {
		if _, ok := tx.Statement.Dest.(*models.SystemBillingSettings); ok {
			tx.AddError(errors.New("pricing read failed"))
		}
	}); err != nil {
		t.Fatal(err)
	}
	get := perform(router, http.MethodGet, "/api/mail-planes", nil, headers)
	patch := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{"expected_version": 1, "domain_enabled": false}, headers)
	if get.Code != http.StatusInternalServerError || patch.Code != http.StatusInternalServerError {
		t.Errorf("pricing failure: GET=%d PATCH=%d, want 500 for both", get.Code, patch.Code)
	}
	var saved models.SystemMailPlaneSettings
	if err := db.First(&saved).Error; err != nil {
		t.Fatal(err)
	}
	if !saved.DomainEnabled {
		t.Error("PATCH disabled the domain plane despite pricing failure")
	}
}

func TestMailPlanesDefaultOpenAndCatalogHidesUnsoldInventory(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "planes-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminSupply}, Enabled: true, EmailVerified: true}
	user := models.User{Email: "planes-user@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true, DailyLimit: 1000}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	outlookPool := models.RemotePool{Family: models.RemoteFamilyOutlook, Name: "outlook-pool", Enabled: true}
	gmailPool := models.RemotePool{Family: models.RemoteFamilyGmail, Name: "gmail-pool", Enabled: true}
	disabledPool := models.RemotePool{Family: models.RemoteFamilyOutlook, Name: "outlook-off", Enabled: false}
	if err := db.Create(&outlookPool).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&gmailPool).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&disabledPool).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&disabledPool).Update("enabled", false).Error; err != nil {
		t.Fatal(err)
	}
	graphAvailable := models.RemoteConnection{
		OwnerID: admin.ID, ProviderKind: "microsoft_graph", Address: "graph-a@outlook.com",
		AccessMode: models.RemoteAccessModePool, PoolID: &outlookPool.ID,
		InventoryStatus: models.RemotePoolInventoryAvailable, Status: "ready",
	}
	imapAvailable := models.RemoteConnection{
		OwnerID: admin.ID, ProviderKind: "microsoft_imap", Address: "imap-a@outlook.com",
		AccessMode: models.RemoteAccessModePool, PoolID: &outlookPool.ID,
		InventoryStatus: models.RemotePoolInventoryAvailable, Status: "ready",
	}
	assigned := models.RemoteConnection{
		OwnerID: admin.ID, ProviderKind: "microsoft_graph", Address: "graph-assigned@outlook.com",
		AccessMode: models.RemoteAccessModePool, PoolID: &outlookPool.ID,
		InventoryStatus: models.RemotePoolInventoryAssigned, Status: "ready",
	}
	disabledPoolConn := models.RemoteConnection{
		OwnerID: admin.ID, ProviderKind: "microsoft_graph", Address: "graph-off@outlook.com",
		AccessMode: models.RemoteAccessModePool, PoolID: &disabledPool.ID,
		InventoryStatus: models.RemotePoolInventoryAvailable, Status: "ready",
	}
	gmailAvailable := models.RemoteConnection{
		OwnerID: admin.ID, ProviderKind: "gmail_imap", Address: "gmail-a@gmail.com",
		AccessMode: models.RemoteAccessModePool, PoolID: &gmailPool.ID,
		InventoryStatus: models.RemotePoolInventoryAvailable, Status: "ready",
	}
	selfBound := models.RemoteConnection{
		OwnerID: user.ID, ProviderKind: "microsoft_graph", Address: "mine@outlook.com",
		AccessMode: models.RemoteAccessModeSelfBound, Status: "ready",
	}
	for _, row := range []models.RemoteConnection{graphAvailable, imapAvailable, assigned, disabledPoolConn, gmailAvailable, selfBound} {
		if err := db.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
	}

	router := testRouter(t, db)
	adminLogin := perform(router, http.MethodPost, "/api/auth/login", map[string]any{"email": admin.Email, "password": "password123"}, nil)
	if adminLogin.Code != http.StatusOK {
		t.Fatalf("admin login = %d %s", adminLogin.Code, adminLogin.Body.String())
	}
	userLogin := perform(router, http.MethodPost, "/api/auth/login", map[string]any{"email": user.Email, "password": "password123"}, nil)
	if userLogin.Code != http.StatusOK {
		t.Fatalf("user login = %d %s", userLogin.Code, userLogin.Body.String())
	}
	adminHeaders := sessionHeaders(adminLogin)
	userHeaders := sessionHeaders(userLogin)

	unauth := perform(router, http.MethodGet, "/api/mail-planes", nil, nil)
	if unauth.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous mail-planes = %d, want 401", unauth.Code)
	}

	status := perform(router, http.MethodGet, "/api/mail-planes", nil, userHeaders)
	if status.Code != http.StatusOK {
		t.Fatalf("get mail-planes = %d: %s", status.Code, status.Body.String())
	}
	var planes testEnvelope[mailPlaneSettingsDTO]
	if err := json.Unmarshal(status.Body.Bytes(), &planes); err != nil {
		t.Fatal(err)
	}
	if !planes.Data.DomainEnabled || !planes.Data.AdvancedEnabled {
		t.Fatalf("default planes = %+v, want all enabled", planes.Data)
	}
	for _, field := range []string{"public_enabled", "public_buy_", "public_ttl_"} {
		if strings.Contains(status.Body.String(), field) {
			t.Errorf("mail-planes still returns %q", field)
		}
	}
	if planes.Data.AdvancedBuyMin != 1 || planes.Data.AdvancedBuyMax != 20 {
		t.Fatalf("default buy range = %d-%d, want 1-20", planes.Data.AdvancedBuyMin, planes.Data.AdvancedBuyMax)
	}
	if strings.Contains(status.Body.String(), "secret") || strings.Contains(status.Body.String(), "@outlook.com") {
		t.Fatalf("mail-planes leaked inventory: %s", status.Body.String())
	}
	outlookOnSale := false
	for _, family := range planes.Data.Families {
		if family.SellEnabled {
			t.Fatalf("family %s sell_enabled = true by default", family.Family)
		}
		if family.Family == models.RemoteFamilyOutlook {
			outlookOnSale = true
		}
	}
	if !outlookOnSale {
		t.Fatal("outlook family missing from mail-planes")
	}

	emptyCatalog := perform(router, http.MethodGet, "/api/advanced-catalog", nil, userHeaders)
	if emptyCatalog.Code != http.StatusOK {
		t.Fatalf("empty catalog = %d: %s", emptyCatalog.Code, emptyCatalog.Body.String())
	}
	var catalog testEnvelope[advancedCatalogDTO]
	if err := json.Unmarshal(emptyCatalog.Body.Bytes(), &catalog); err != nil {
		t.Fatal(err)
	}
	if len(catalog.Data.Items) != 0 {
		t.Fatalf("unsold catalog = %+v, want empty items", catalog.Data)
	}
	if strings.Contains(emptyCatalog.Body.String(), "@outlook.com") || strings.Contains(emptyCatalog.Body.String(), "secret") {
		t.Fatalf("catalog leaked addresses: %s", emptyCatalog.Body.String())
	}

	userPatch := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"families": []map[string]any{{"family": "outlook", "sell_enabled": true, "reclaim_hours": 24}},
	}, userHeaders)
	if userPatch.Code != http.StatusNotFound {
		t.Fatalf("user patch mail-planes = %d, want 404", userPatch.Code)
	}

	patched := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"expected_version": 1,
		"families":         []map[string]any{{"family": "outlook", "sell_enabled": true, "reclaim_hours": 24}},
	}, adminHeaders)
	if patched.Code != http.StatusOK {
		t.Fatalf("admin patch mail-planes = %d: %s", patched.Code, patched.Body.String())
	}

	noRate := perform(router, http.MethodGet, "/api/advanced-catalog", nil, userHeaders)
	if err := json.Unmarshal(noRate.Body.Bytes(), &catalog); err != nil || len(catalog.Data.Items) != 1 || catalog.Data.Items[0].SellEnabled || catalog.Data.Items[0].Available != 0 {
		t.Fatalf("unpriced rental offered: %s", noRate.Body.String())
	}
	setRentalPrice(t, db, 50)
	sold := perform(router, http.MethodGet, "/api/advanced-catalog", nil, userHeaders)
	if sold.Code != http.StatusOK {
		t.Fatalf("sold catalog = %d: %s", sold.Code, sold.Body.String())
	}
	if err := json.Unmarshal(sold.Body.Bytes(), &catalog); err != nil {
		t.Fatal(err)
	}
	if len(catalog.Data.Items) != 1 || catalog.Data.Items[0].Family != models.RemoteFamilyOutlook || catalog.Data.Items[0].Available != 2 {
		t.Fatalf("sold catalog = %+v, want outlook available=2 (graph+imap)", catalog.Data)
	}
	if strings.Contains(sold.Body.String(), "gmail") {
		t.Fatalf("unsold gmail leaked into catalog: %s", sold.Body.String())
	}
	if strings.Contains(sold.Body.String(), "@outlook.com") || strings.Contains(sold.Body.String(), "client_id") {
		t.Fatalf("catalog leaked mailbox identity: %s", sold.Body.String())
	}

	// 非 Outlook 禁止开启库存开售，整笔保存必须 400 且版本号不变。
	gmailSellRejected := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"expected_version": 2,
		"families":         []map[string]any{{"family": "gmail", "sell_enabled": true, "reclaim_hours": 12}},
	}, adminHeaders)
	if gmailSellRejected.Code != http.StatusBadRequest {
		t.Fatalf("enable gmail sell_enabled = %d, want 400: %s", gmailSellRejected.Code, gmailSellRejected.Body.String())
	}

	gmailBindUpdated := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"expected_version": 2,
		"families":         []map[string]any{{"family": "gmail", "bind_enabled": false, "reclaim_hours": 12}},
	}, adminHeaders)
	if gmailBindUpdated.Code != http.StatusOK {
		t.Fatalf("update gmail bind_enabled = %d: %s", gmailBindUpdated.Code, gmailBindUpdated.Body.String())
	}
	partial := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"expected_version": 3,
		"families":         []map[string]any{{"family": "outlook", "sell_enabled": true, "reclaim_hours": 48}},
	}, adminHeaders)
	if partial.Code != http.StatusOK {
		t.Fatalf("partial patch = %d: %s", partial.Code, partial.Body.String())
	}
	var patchedPlanes testEnvelope[mailPlaneSettingsDTO]
	if err := json.Unmarshal(partial.Body.Bytes(), &patchedPlanes); err != nil {
		t.Fatal(err)
	}
	gmailKept, outlookHours := false, 0
	for _, family := range patchedPlanes.Data.Families {
		if family.Family == models.RemoteFamilyGmail {
			gmailKept = !family.SellEnabled && family.BindEnabled != nil && !*family.BindEnabled && family.ReclaimHours == 12
		}
		if family.Family == models.RemoteFamilyOutlook {
			outlookHours = family.ReclaimHours
		}
	}
	if !gmailKept || outlookHours != 48 {
		t.Fatalf("partial family patch = %+v, want gmail bind=false sell=false reclaim=12 and outlook reclaim=48", patchedPlanes.Data.Families)
	}

	// 关闭 advanced 平面后，目录返回空列表以隐藏库存。
	disableAdv := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"expected_version": 4,
		"advanced_enabled": false,
	}, adminHeaders)
	if disableAdv.Code != http.StatusOK {
		t.Fatalf("disable advanced = %d: %s", disableAdv.Code, disableAdv.Body.String())
	}
	closedCatalog := perform(router, http.MethodGet, "/api/advanced-catalog", nil, userHeaders)
	if closedCatalog.Code != http.StatusOK {
		t.Fatalf("closed catalog = %d: %s", closedCatalog.Code, closedCatalog.Body.String())
	}
	var closedPayload testEnvelope[advancedCatalogDTO]
	if err := json.Unmarshal(closedCatalog.Body.Bytes(), &closedPayload); err != nil {
		t.Fatal(err)
	}
	if len(closedPayload.Data.Items) != 0 {
		t.Fatalf("closed advanced catalog = %+v, want empty items", closedPayload.Data)
	}
}

func TestGenerateEmailRejectedWhenDomainPlaneDisabled(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "domplane-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminSupply}, Enabled: true, EmailVerified: true}
	user := models.User{Email: "domplane-user@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true, DailyLimit: 1000}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	domain := models.Domain{
		Domain:         "plane-guard.test",
		Mode:           models.DomainModePublic,
		Active:         true,
		MXVerified:     true,
		PoolMembership: models.PoolMembershipIn,
		PoolOrigin:     models.PoolOriginSite,
	}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	adminLogin := perform(router, http.MethodPost, "/api/auth/login", map[string]any{"email": admin.Email, "password": "password123"}, nil)
	userLogin := perform(router, http.MethodPost, "/api/auth/login", map[string]any{"email": user.Email, "password": "password123"}, nil)
	adminHeaders := sessionHeaders(adminLogin)
	userHeaders := sessionHeaders(userLogin)

	// 默认 domain_enabled = true 时正常生成。
	first := perform(router, http.MethodPost, "/api/generate-email", map[string]any{"terms_version": domainTermsVersion, "domain": "plane-guard.test"}, userHeaders)
	if first.Code != http.StatusCreated {
		t.Fatalf("enabled generate-email = %d: %s", first.Code, first.Body.String())
	}

	// 关闭 domain 平面后返回 409。
	disable := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{"expected_version": 1, "domain_enabled": false}, adminHeaders)
	if disable.Code != http.StatusOK {
		t.Fatalf("disable domain plane = %d: %s", disable.Code, disable.Body.String())
	}
	blocked := perform(router, http.MethodPost, "/api/generate-email", map[string]any{"terms_version": domainTermsVersion, "domain": "plane-guard.test"}, userHeaders)
	if blocked.Code != http.StatusConflict {
		t.Fatalf("disabled generate-email = %d: %s, want 409", blocked.Code, blocked.Body.String())
	}
	if !strings.Contains(blocked.Body.String(), "domain plane is disabled") {
		t.Fatalf("disabled generate-email body = %s", blocked.Body.String())
	}
}
