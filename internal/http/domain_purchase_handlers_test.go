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

func domainPurchaseTestHandler(t *testing.T, db *gorm.DB) (*Handler, http.Handler) {
	t.Helper()
	if _, err := appdb.EnsureSystemMailPlaneSettings(db); err != nil {
		t.Fatal(err)
	}
	handler := &Handler{
		Config: config.Config{
			DevMode:       true,
			SessionSecret: "test-session",
		},
		DB:       db,
		Sessions: auth.NewSessionService("test-session", db),
		APIKeys:  auth.APIKeyService{DB: db},
	}
	gin.SetMode(gin.TestMode)
	engine := gin.New()
	engine.Use(handler.loadSession(), handler.optionalAPIKey())
	engine.POST("/api/generate-email", handler.generateEmail)
	engine.POST("/api/domain-catalog/purchase", handler.purchaseDomainCatalog)
	return handler, engine
}

func TestGenerateEmailStillCreatesOneRow(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	user := models.User{Email: "wallet-gen@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true, DailyLimit: 1000}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	domain := models.Domain{Domain: "wallet-private.test", Mode: models.DomainModePrivate, OwnerID: &user.ID, Active: true, MXVerified: true}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	handler, engine := domainPurchaseTestHandler(t, db)
	headers := purchaseSessionHeaders(t, handler, user)
	resp := perform(engine, http.MethodPost, "/api/generate-email", map[string]any{
		"prefix": "alpha", "domain": "wallet-private.test",
	}, headers)
	if resp.Code != http.StatusCreated {
		t.Fatalf("generate = %d %s", resp.Code, resp.Body.String())
	}
	if countFirstPartyMailboxes(t, db) != 1 {
		t.Fatalf("mailbox rows = %d, want 1", countFirstPartyMailboxes(t, db))
	}
	var reloaded models.User
	if err := db.First(&reloaded, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.DomainMailboxToday != 1 {
		t.Fatalf("DomainMailboxToday = %d, want 1", reloaded.DomainMailboxToday)
	}
	if reloaded.PublicMailboxToday != 0 {
		t.Fatalf("PublicMailboxToday = %d, want 0 on private domain", reloaded.PublicMailboxToday)
	}
}

func TestGenerateEmailIgnoresCountField(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	user := models.User{Email: "wallet-gen-count@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true, DailyLimit: 1000}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	domain := models.Domain{Domain: "wallet-count.test", Mode: models.DomainModePrivate, OwnerID: &user.ID, Active: true, MXVerified: true}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	handler, engine := domainPurchaseTestHandler(t, db)
	headers := purchaseSessionHeaders(t, handler, user)
	resp := perform(engine, http.MethodPost, "/api/generate-email", map[string]any{
		"prefix": "alpha", "domain": "wallet-count.test", "count": 5,
	}, headers)
	if resp.Code != http.StatusCreated {
		t.Fatalf("generate = %d %s", resp.Code, resp.Body.String())
	}
	if countFirstPartyMailboxes(t, db) != 1 {
		t.Fatalf("mailbox rows = %d, want 1 when count is ignored", countFirstPartyMailboxes(t, db))
	}
	var reloaded models.User
	if err := db.First(&reloaded, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.DomainMailboxToday != 1 {
		t.Fatalf("DomainMailboxToday = %d, want 1", reloaded.DomainMailboxToday)
	}
}

func TestGenerateEmailPublicDomainStillCountsPublicMailboxDaily(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	user := models.User{Email: "wallet-public-mx@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true, DailyLimit: 1000}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	domain := models.Domain{
		Domain: "wallet-public.test", Mode: models.DomainModePublic, Active: true, MXVerified: true,
		PoolMembership: models.PoolMembershipIn, PoolOrigin: models.PoolOriginSite,
	}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	handler, engine := domainPurchaseTestHandler(t, db)
	headers := purchaseSessionHeaders(t, handler, user)
	resp := perform(engine, http.MethodPost, "/api/generate-email", map[string]any{
		"prefix": "pub", "domain": "wallet-public.test",
	}, headers)
	if resp.Code != http.StatusCreated {
		t.Fatalf("generate = %d %s", resp.Code, resp.Body.String())
	}
	var reloaded models.User
	if err := db.First(&reloaded, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.PublicMailboxToday != 1 {
		t.Fatalf("PublicMailboxToday = %d, want 1", reloaded.PublicMailboxToday)
	}
	if reloaded.DomainMailboxToday != 1 {
		t.Fatalf("DomainMailboxToday = %d, want 1", reloaded.DomainMailboxToday)
	}
}

func TestDomainCatalogPurchaseCreatesNAndConsumesDaily(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	user := models.User{Email: "wallet-batch@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true, DailyLimit: 1000}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	domain := models.Domain{Domain: "wallet-batch.test", Mode: models.DomainModePrivate, OwnerID: &user.ID, Active: true, MXVerified: true}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	handler, engine := domainPurchaseTestHandler(t, db)
	headers := purchaseSessionHeaders(t, handler, user)
	resp := perform(engine, http.MethodPost, "/api/domain-catalog/purchase", map[string]any{
		"domain": "wallet-batch.test", "count": 3, "ttl_hours": 0,
	}, headers)
	if resp.Code != http.StatusCreated {
		t.Fatalf("batch = %d %s", resp.Code, resp.Body.String())
	}
	var payload testEnvelope[domainPurchaseDTO]
	if err := json.Unmarshal(resp.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if len(payload.Data.Items) != 3 {
		t.Fatalf("items = %d, want 3", len(payload.Data.Items))
	}
	for _, item := range payload.Data.Items {
		if item.ExpiresAt != nil {
			t.Fatalf("ttl 0 should not set expires_at: %+v", item)
		}
	}
	if countFirstPartyMailboxes(t, db) != 3 {
		t.Fatalf("mailbox rows = %d, want 3", countFirstPartyMailboxes(t, db))
	}
	var reloaded models.User
	if err := db.First(&reloaded, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.DomainMailboxToday != 3 {
		t.Fatalf("DomainMailboxToday = %d, want 3", reloaded.DomainMailboxToday)
	}
}

func TestDomainCatalogPurchasePublicDomainConsumesPublicMailboxDaily(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	user := models.User{Email: "wallet-batch-public@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true, DailyLimit: 1000}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	plan := models.Plan{Code: "wallet-public-mx", Name: "wallet-public-mx", IsActive: true, QuotaJSON: `{"mailboxes_total":10,"domain_mailbox_daily":10,"public_mailbox_daily":2}`}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	expires := time.Now().Add(24 * time.Hour)
	if err := db.Model(&user).Updates(map[string]any{"plan_id": plan.ID, "plan_expires_at": expires}).Error; err != nil {
		t.Fatal(err)
	}
	domain := models.Domain{
		Domain: "wallet-batch-public.test", Mode: models.DomainModePublic, Active: true, MXVerified: true,
		PoolMembership: models.PoolMembershipIn, PoolOrigin: models.PoolOriginSite,
	}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	handler, engine := domainPurchaseTestHandler(t, db)
	headers := purchaseSessionHeaders(t, handler, user)
	okResp := perform(engine, http.MethodPost, "/api/domain-catalog/purchase", map[string]any{
		"domain": "wallet-batch-public.test", "count": 2, "ttl_hours": 0,
	}, headers)
	if okResp.Code != http.StatusCreated {
		t.Fatalf("public batch = %d %s", okResp.Code, okResp.Body.String())
	}
	var reloaded models.User
	if err := db.First(&reloaded, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.PublicMailboxToday != 2 {
		t.Fatalf("PublicMailboxToday = %d, want 2", reloaded.PublicMailboxToday)
	}
	if reloaded.DomainMailboxToday != 2 {
		t.Fatalf("DomainMailboxToday = %d, want 2", reloaded.DomainMailboxToday)
	}
	over := perform(engine, http.MethodPost, "/api/domain-catalog/purchase", map[string]any{
		"domain": "wallet-batch-public.test", "count": 1, "ttl_hours": 0,
	}, headers)
	assertQuotaExhausted(t, over, "public_mailbox_daily")
	if countFirstPartyMailboxes(t, db) != 2 {
		t.Fatalf("over public daily created extra rows: %d", countFirstPartyMailboxes(t, db))
	}
}

func TestDomainCatalogPurchaseOverRemainingCreatesZero(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	user := models.User{Email: "wallet-over@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true, DailyLimit: 1000}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	plan := models.Plan{Code: "wallet-domain", Name: "wallet-domain", IsActive: true, QuotaJSON: `{"mailboxes_total":1,"domain_mailbox_daily":10}`}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	expires := time.Now().Add(24 * time.Hour)
	if err := db.Model(&user).Updates(map[string]any{"plan_id": plan.ID, "plan_expires_at": expires}).Error; err != nil {
		t.Fatal(err)
	}
	domain := models.Domain{Domain: "wallet-over.test", Mode: models.DomainModePrivate, OwnerID: &user.ID, Active: true, MXVerified: true}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	handler, engine := domainPurchaseTestHandler(t, db)
	headers := purchaseSessionHeaders(t, handler, user)
	resp := perform(engine, http.MethodPost, "/api/domain-catalog/purchase", map[string]any{
		"domain": "wallet-over.test", "count": 2, "ttl_hours": 0,
	}, headers)
	assertQuotaExhausted(t, resp, "mailboxes_total")
	if countFirstPartyMailboxes(t, db) != 0 {
		t.Fatalf("over-remaining created %d rows", countFirstPartyMailboxes(t, db))
	}
}

func TestDomainCatalogPurchaseCountOutOfRange(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	user := models.User{Email: "wallet-range@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true, DailyLimit: 1000}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	handler, engine := domainPurchaseTestHandler(t, db)
	headers := purchaseSessionHeaders(t, handler, user)
	resp := perform(engine, http.MethodPost, "/api/domain-catalog/purchase", map[string]any{
		"domain": "wallet-range.test", "count": 99, "ttl_hours": 0,
	}, headers)
	if resp.Code != http.StatusConflict {
		t.Fatalf("over max = %d %s, want 409", resp.Code, resp.Body.String())
	}
	if !strings.Contains(resp.Body.String(), "count is outside the allowed range") {
		t.Fatalf("body = %s", resp.Body.String())
	}
}

func TestMailPlanesPatchDomainBuyAndTTLRange(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "planes-domain@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, Enabled: true, EmailVerified: true}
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
	if planes.Data.DomainBuyMin != 1 || planes.Data.DomainBuyMax != 20 {
		t.Fatalf("default domain buy = %d-%d, want 1-20", planes.Data.DomainBuyMin, planes.Data.DomainBuyMax)
	}
	if planes.Data.DomainTTLMinHours != 0 || planes.Data.DomainTTLMaxHours != 72 {
		t.Fatalf("default domain ttl = %d-%d, want 0-72", planes.Data.DomainTTLMinHours, planes.Data.DomainTTLMaxHours)
	}
	bad := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"domain_buy_min": 0, "domain_buy_max": 10,
	}, headers)
	if bad.Code != http.StatusBadRequest {
		t.Fatalf("min=0 patch = %d %s, want 400", bad.Code, bad.Body.String())
	}
	okRange := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"domain_buy_min": 2, "domain_buy_max": 8, "domain_ttl_min_hours": 1, "domain_ttl_max_hours": 12,
	}, headers)
	if okRange.Code != http.StatusOK {
		t.Fatalf("valid domain range patch = %d %s", okRange.Code, okRange.Body.String())
	}
	if err := json.Unmarshal(okRange.Body.Bytes(), &planes); err != nil {
		t.Fatal(err)
	}
	if planes.Data.DomainBuyMin != 2 || planes.Data.DomainBuyMax != 8 {
		t.Fatalf("patched domain buy = %d-%d, want 2-8", planes.Data.DomainBuyMin, planes.Data.DomainBuyMax)
	}
	if planes.Data.DomainTTLMinHours != 1 || planes.Data.DomainTTLMaxHours != 12 {
		t.Fatalf("patched domain ttl = %d-%d, want 1-12", planes.Data.DomainTTLMinHours, planes.Data.DomainTTLMaxHours)
	}
}
