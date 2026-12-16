package httpapi

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"jovemail/internal/auth"
	"jovemail/internal/models"
)

func TestMailPlanesDefaultOpenAndCatalogHidesUnsoldInventory(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "planes-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, Enabled: true, EmailVerified: true}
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
	if !planes.Data.DomainEnabled || !planes.Data.AdvancedEnabled || !planes.Data.PublicEnabled {
		t.Fatalf("default planes = %+v, want all enabled", planes.Data)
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
		"families": []map[string]any{{"family": "outlook", "sell_enabled": true, "reclaim_hours": 24}},
	}, adminHeaders)
	if patched.Code != http.StatusOK {
		t.Fatalf("admin patch mail-planes = %d: %s", patched.Code, patched.Body.String())
	}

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

	gmailOn := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"families": []map[string]any{{"family": "gmail", "sell_enabled": true, "reclaim_hours": 12}},
	}, adminHeaders)
	if gmailOn.Code != http.StatusOK {
		t.Fatalf("enable gmail = %d: %s", gmailOn.Code, gmailOn.Body.String())
	}
	partial := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"families": []map[string]any{{"family": "outlook", "sell_enabled": true, "reclaim_hours": 48}},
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
			gmailKept = family.SellEnabled && family.ReclaimHours == 12
		}
		if family.Family == models.RemoteFamilyOutlook {
			outlookHours = family.ReclaimHours
		}
	}
	if !gmailKept || outlookHours != 48 {
		t.Fatalf("partial family patch = %+v, want gmail still on sale and outlook reclaim=48", patchedPlanes.Data.Families)
	}

	// 关闭 advanced 平面后，目录返回空列表以隐藏库存。
	disableAdv := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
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
	admin := models.User{Email: "domplane-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, Enabled: true, EmailVerified: true}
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
	first := perform(router, http.MethodPost, "/api/generate-email", map[string]any{"domain": "plane-guard.test"}, userHeaders)
	if first.Code != http.StatusCreated {
		t.Fatalf("enabled generate-email = %d: %s", first.Code, first.Body.String())
	}

	// 关闭 domain 平面后返回 409。
	disable := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{"domain_enabled": false}, adminHeaders)
	if disable.Code != http.StatusOK {
		t.Fatalf("disable domain plane = %d: %s", disable.Code, disable.Body.String())
	}
	blocked := perform(router, http.MethodPost, "/api/generate-email", map[string]any{"domain": "plane-guard.test"}, userHeaders)
	if blocked.Code != http.StatusConflict {
		t.Fatalf("disabled generate-email = %d: %s, want 409", blocked.Code, blocked.Body.String())
	}
	if !strings.Contains(blocked.Body.String(), "domain plane is disabled") {
		t.Fatalf("disabled generate-email body = %s", blocked.Body.String())
	}
}
