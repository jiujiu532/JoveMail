package httpapi

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	appdb "jovemail/internal/db"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func purchaseTestHandler(t *testing.T, db *gorm.DB) (*Handler, http.Handler) {
	t.Helper()
	cfg := config.Config{
		DevMode:       true,
		SessionSecret: "test-session",
	}
	handler := &Handler{
		Config:   cfg,
		DB:       db,
		Sessions: auth.NewSessionService(cfg.SessionSecret, db),
	}
	gin.SetMode(gin.TestMode)
	engine := gin.New()
	engine.Use(handler.loadSession())
	engine.POST("/api/advanced-catalog/purchase", handler.purchaseAdvancedCatalog)
	return handler, engine
}

func purchaseSessionHeaders(t *testing.T, handler *Handler, user models.User) map[string]string {
	t.Helper()
	token, err := handler.Sessions.Create(user.ID, user.Role, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	return map[string]string{
		"Cookie":              sessionCookieName + "=" + token,
		ConsoleContractHeader: ConsoleContractVersion,
	}
}

func seedPurchaseOutlookInventory(t *testing.T, db *gorm.DB, adminID, userID uint) {
	t.Helper()
	outlookPool := models.RemotePool{Family: models.RemoteFamilyOutlook, Name: "outlook-pool", Enabled: true}
	gmailPool := models.RemotePool{Family: models.RemoteFamilyGmail, Name: "gmail-pool", Enabled: true}
	if err := db.Create(&outlookPool).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&gmailPool).Error; err != nil {
		t.Fatal(err)
	}
	rows := []models.RemoteConnection{
		{
			OwnerID: adminID, ProviderKind: "microsoft_graph", Address: "graph-a@outlook.com",
			AccessMode: models.RemoteAccessModePool, PoolID: &outlookPool.ID,
			InventoryStatus: models.RemotePoolInventoryAvailable, Status: "ready",
			SecretCipher: "sealed-refresh", ClientID: "client-id",
		},
		{
			OwnerID: adminID, ProviderKind: "microsoft_imap", Address: "imap-a@outlook.com",
			AccessMode: models.RemoteAccessModePool, PoolID: &outlookPool.ID,
			InventoryStatus: models.RemotePoolInventoryAvailable, Status: "ready",
		},
		{
			OwnerID: adminID, ProviderKind: "gmail_imap", Address: "gmail-a@gmail.com",
			AccessMode: models.RemoteAccessModePool, PoolID: &gmailPool.ID,
			InventoryStatus: models.RemotePoolInventoryAvailable, Status: "ready",
		},
		{
			OwnerID: userID, ProviderKind: "microsoft_graph", Address: "mine@outlook.com",
			AccessMode: models.RemoteAccessModeSelfBound, Status: "ready",
		},
	}
	for i := range rows {
		if err := db.Create(&rows[i]).Error; err != nil {
			t.Fatal(err)
		}
	}
}

func enableFamilySale(t *testing.T, db *gorm.DB, family string, hours int) {
	t.Helper()
	settings, err := appdb.EnsureSystemMailPlaneSettings(db)
	if err != nil {
		t.Fatal(err)
	}
	families, err := appdb.DecodeMailPlaneFamilySettings(settings.FamilySettingsJSON)
	if err != nil {
		t.Fatal(err)
	}
	for i := range families {
		if families[i].Family != family {
			continue
		}
		families[i].SellEnabled = true
		families[i].ReclaimHours = hours
	}
	encoded, err := appdb.EncodeMailPlaneFamilySettings(families)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(settings).Update("family_settings_json", encoded).Error; err != nil {
		t.Fatal(err)
	}
}

func setRentalPrice(t *testing.T, db *gorm.DB, cents int64) {
	t.Helper()
	settings, err := appdb.EnsureBillingSettings(db)
	if err != nil {
		t.Fatal(err)
	}
	if err = db.Model(settings).Update("outlook_unit_cents", cents).Error; err != nil {
		t.Fatal(err)
	}
}

func countAssignments(t *testing.T, db *gorm.DB) int64 {
	t.Helper()
	var n int64
	if err := db.Model(&models.RemotePoolAssignment{}).Count(&n).Error; err != nil {
		t.Fatal(err)
	}
	return n
}

func TestPurchaseAdvancedCatalogRejectsGmailEvenWhenSellEnabled(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "purchase-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, Enabled: true, EmailVerified: true}
	user := models.User{Email: "purchase-user@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true, DailyLimit: 1000}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	seedPurchaseOutlookInventory(t, db, admin.ID, user.ID)
	enableFamilySale(t, db, models.RemoteFamilyGmail, 12)
	enableFamilySale(t, db, models.RemoteFamilyOutlook, 24)

	handler, engine := purchaseTestHandler(t, db)
	headers := purchaseSessionHeaders(t, handler, user)
	resp := perform(engine, http.MethodPost, "/api/advanced-catalog/purchase", map[string]any{
		"family": "gmail", "count": 1,
	}, headers)
	if resp.Code != http.StatusBadRequest {
		t.Fatalf("gmail purchase = %d %s, want 400", resp.Code, resp.Body.String())
	}
	if !strings.Contains(resp.Body.String(), "outlook is the only purchasable family in this period") {
		t.Fatalf("gmail purchase body = %s", resp.Body.String())
	}
	if countAssignments(t, db) != 0 {
		t.Fatalf("gmail purchase created assignments")
	}
}

func TestPurchaseAdvancedCatalogAllOrNothingOverAvailableOrMax(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "purchase-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, Enabled: true, EmailVerified: true}
	user := models.User{Email: "purchase-user@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true, DailyLimit: 1000}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	seedPurchaseOutlookInventory(t, db, admin.ID, user.ID)
	enableFamilySale(t, db, models.RemoteFamilyOutlook, 24)

	handler, engine := purchaseTestHandler(t, db)
	headers := purchaseSessionHeaders(t, handler, user)

	setRentalPrice(t, db, 50)
	overAvailable := perform(engine, http.MethodPost, "/api/advanced-catalog/purchase", map[string]any{
		"terms_version": inventoryTermsVersion, "request_id": "inventory-short", "expected_hours": 24, "expected_cents": 150,
		"family": "outlook", "count": 3,
	}, headers)
	if overAvailable.Code != http.StatusConflict {
		t.Fatalf("over available = %d %s, want 409", overAvailable.Code, overAvailable.Body.String())
	}
	if countAssignments(t, db) != 0 {
		t.Fatalf("over-available purchase created assignments")
	}

	if err := db.Model(&models.SystemMailPlaneSettings{}).Where("id = ?", 1).
		Updates(map[string]any{"advanced_buy_min": 1, "advanced_buy_max": 1}).Error; err != nil {
		t.Fatal(err)
	}
	overMax := perform(engine, http.MethodPost, "/api/advanced-catalog/purchase", map[string]any{
		"family": "outlook", "count": 2,
	}, headers)
	if overMax.Code != http.StatusConflict {
		t.Fatalf("over max = %d %s, want 409", overMax.Code, overMax.Body.String())
	}
	if countAssignments(t, db) != 0 {
		t.Fatalf("over-max purchase created assignments")
	}
}

func TestPurchaseAdvancedCatalogOutlookGraphAndIMAPNoSecrets(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "purchase-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, Enabled: true, EmailVerified: true}
	user := models.User{Email: "purchase-user@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true, DailyLimit: 1000}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	seedPurchaseOutlookInventory(t, db, admin.ID, user.ID)
	enableFamilySale(t, db, models.RemoteFamilyOutlook, 24)

	handler, engine := purchaseTestHandler(t, db)
	headers := purchaseSessionHeaders(t, handler, user)
	setRentalPrice(t, db, 50)
	if err := db.Create(&models.CreditLedger{UserID: user.ID, Reason: models.CreditReasonCdkRedeem, RefID: "rental-fixture", DeltaCents: 100}).Error; err != nil {
		t.Fatal(err)
	}
	input := map[string]any{"terms_version": inventoryTermsVersion, "family": "outlook", "count": 2,
		"request_id": "lease-two", "expected_cents": 100, "expected_hours": 24}
	resp := perform(engine, http.MethodPost, "/api/advanced-catalog/purchase", input, headers)
	replay := perform(engine, http.MethodPost, "/api/advanced-catalog/purchase", input, headers)
	if replay.Code != http.StatusOK {
		t.Fatalf("repeated rental %d %s", replay.Code, replay.Body.String())
	}
	var paid []models.CreditLedger
	if err := db.Where("user_id = ? AND reason = ?", user.ID, "rental").Find(&paid).Error; err != nil || len(paid) != 1 || paid[0].DeltaCents != -100 {
		t.Fatalf("payment %v %v", paid, err)
	}
	if resp.Code != http.StatusOK {
		t.Fatalf("purchase = %d %s", resp.Code, resp.Body.String())
	}
	body := resp.Body.String()
	for _, leaked := range []string{"secret", "client_id", "cipher", "refresh", "sealed-refresh"} {
		if strings.Contains(strings.ToLower(body), leaked) {
			t.Fatalf("purchase leaked %q: %s", leaked, body)
		}
	}
	var payload testEnvelope[advancedPurchaseDTO]
	if err := json.Unmarshal(resp.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if len(payload.Data.Items) != 2 {
		t.Fatalf("items = %+v, want 2", payload.Data.Items)
	}
	kinds := map[string]bool{}
	for _, item := range payload.Data.Items {
		if item.ID == 0 || item.Address == "" || item.Family != models.RemoteFamilyOutlook || item.ExpiresAt == nil {
			t.Fatalf("item = %+v", item)
		}
		kinds[item.ProviderKind] = true
	}
	if !kinds["microsoft_graph"] || !kinds["microsoft_imap"] {
		t.Fatalf("kinds = %v, want graph+imap", kinds)
	}
	if countAssignments(t, db) != 2 {
		t.Fatalf("assignment rows = %d, want 2", countAssignments(t, db))
	}
}

func TestPurchaseAdvancedCatalogRequiresLogin(t *testing.T) {
	db := httpTestDB(t)
	_, engine := purchaseTestHandler(t, db)
	resp := perform(engine, http.MethodPost, "/api/advanced-catalog/purchase", map[string]any{
		"family": "outlook", "count": 1,
	}, nil)
	if resp.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous purchase = %d, want 401", resp.Code)
	}
}

func TestMailPlanesPatchBuyRangeValidation(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "planes-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminSupply}, Enabled: true, EmailVerified: true}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{"email": admin.Email, "password": "password123"}, nil)
	if login.Code != http.StatusOK {
		t.Fatalf("login = %d %s", login.Code, login.Body.String())
	}
	headers := sessionHeaders(login)

	got := perform(router, http.MethodGet, "/api/mail-planes", nil, headers)
	if got.Code != http.StatusOK {
		t.Fatalf("get mail-planes = %d %s", got.Code, got.Body.String())
	}
	var planes testEnvelope[mailPlaneSettingsDTO]
	if err := json.Unmarshal(got.Body.Bytes(), &planes); err != nil {
		t.Fatal(err)
	}
	if planes.Data.AdvancedBuyMin != 1 || planes.Data.AdvancedBuyMax != 20 {
		t.Fatalf("default buy range = %d-%d, want 1-20", planes.Data.AdvancedBuyMin, planes.Data.AdvancedBuyMax)
	}

	bad := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"expected_version": 1, "advanced_buy_min": 0, "advanced_buy_max": 10,
	}, headers)
	if bad.Code != http.StatusBadRequest {
		t.Fatalf("min=0 patch = %d %s, want 400", bad.Code, bad.Body.String())
	}
	inverted := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"expected_version": 1, "advanced_buy_min": 5, "advanced_buy_max": 2,
	}, headers)
	if inverted.Code != http.StatusBadRequest {
		t.Fatalf("max<min patch = %d %s, want 400", inverted.Code, inverted.Body.String())
	}
	okRange := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"expected_version": 1, "advanced_buy_min": 2, "advanced_buy_max": 8,
	}, headers)
	if okRange.Code != http.StatusOK {
		t.Fatalf("valid range patch = %d %s", okRange.Code, okRange.Body.String())
	}
	if err := json.Unmarshal(okRange.Body.Bytes(), &planes); err != nil {
		t.Fatal(err)
	}
	if planes.Data.AdvancedBuyMin != 2 || planes.Data.AdvancedBuyMax != 8 {
		t.Fatalf("patched range = %d-%d, want 2-8", planes.Data.AdvancedBuyMin, planes.Data.AdvancedBuyMax)
	}
}

func TestPurchaseAdvancedCatalogRejectedWhenAdvancedPlaneDisabled(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "purchase-off-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, Enabled: true, EmailVerified: true}
	user := models.User{Email: "purchase-off-user@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true, DailyLimit: 1000}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	seedPurchaseOutlookInventory(t, db, admin.ID, user.ID)
	enableFamilySale(t, db, models.RemoteFamilyOutlook, 24)
	if err := db.Model(&models.SystemMailPlaneSettings{}).Where("id = ?", 1).Update("advanced_enabled", false).Error; err != nil {
		t.Fatal(err)
	}

	handler, engine := purchaseTestHandler(t, db)
	headers := purchaseSessionHeaders(t, handler, user)
	resp := perform(engine, http.MethodPost, "/api/advanced-catalog/purchase", map[string]any{
		"family": "outlook", "count": 1,
	}, headers)
	if resp.Code != http.StatusConflict {
		t.Fatalf("disabled advanced purchase = %d %s, want 409", resp.Code, resp.Body.String())
	}
	if !strings.Contains(resp.Body.String(), "advanced plane is disabled") {
		t.Fatalf("disabled advanced purchase body = %s", resp.Body.String())
	}
	if countAssignments(t, db) != 0 {
		t.Fatalf("disabled advanced purchase created assignments")
	}
}

func TestPurchaseAdvancedCatalogNoTargetOrUnboundedLease(t *testing.T) {
	db := httpTestDB(t)
	user := models.User{Email: "purchase-lease@example.test", Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	h, engine := purchaseTestHandler(t, db)
	headers := purchaseSessionHeaders(t, h, user)
	enableFamilySale(t, db, models.RemoteFamilyOutlook, 0)
	request := func(field string) int {
		data := map[string]any{"family": "outlook", "count": 1, "terms_version": inventoryTermsVersion}
		if field != "" {
			data[field] = 1
		}
		return perform(engine, http.MethodPost, "/api/advanced-catalog/purchase", data, headers).Code
	}
	for _, field := range []string{"pool_id", "address", "remote_connection_id", "order_id", "reclaim_hours", "assignment_id"} {
		if got := request(field); got != http.StatusBadRequest {
			t.Errorf("target %s status=%d", field, got)
		}
	}
	if got := request(""); got != http.StatusConflict || countAssignments(t, db) != 0 {
		t.Errorf("missing duration status=%d", got)
	}
}
