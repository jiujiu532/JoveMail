package httpapi

import (
	"net/http"
	"strconv"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	appdb "jovemail/internal/db"
	"jovemail/internal/models"
	"jovemail/internal/ratelimit"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func walletRPSTestHandler(t *testing.T, db *gorm.DB) (*Handler, http.Handler) {
	t.Helper()
	if err := appdb.EnsurePublicSourceSettings(db); err != nil {
		t.Fatal(err)
	}
	if _, err := appdb.EnsureSystemMailPlaneSettings(db); err != nil {
		t.Fatal(err)
	}
	handler := &Handler{
		Config: config.Config{
			DevMode:       true,
			SessionSecret: "test-session",
		},
		DB:          db,
		Sessions:    auth.NewSessionService("test-session", db),
		RateLimiter: ratelimit.New(),
	}
	gin.SetMode(gin.TestMode)
	engine := gin.New()
	engine.Use(handler.loadSession())
	engine.POST("/api/generate-email", handler.generateEmail)
	engine.POST("/api/public-catalog/purchase", handler.purchasePublicCatalog)
	engine.GET("/api/remote-mail", handler.listRemoteMail)
	engine.GET("/api/remote-connections/:id/messages", handler.listRemoteMessages)
	return handler, engine
}

func TestWalletRPSDomainDoesNotBlockPublic(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	user := models.User{Email: "wallet-rps@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true, DailyLimit: 1000}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	plan := models.Plan{Code: "rps", Name: "rps", IsActive: true, QuotaJSON: `{"domain_rps":1,"public_rps":10,"public_box_daily":10,"public_box_total":10}`}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	expires := time.Now().Add(24 * time.Hour)
	if err := db.Model(&user).Updates(map[string]any{"plan_id": plan.ID, "plan_expires_at": expires}).Error; err != nil {
		t.Fatal(err)
	}
	domain := models.Domain{Domain: "wallet-rps.test", Mode: models.DomainModePrivate, OwnerID: &user.ID, Active: true, MXVerified: true}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	handler, engine := walletRPSTestHandler(t, db)
	headers := purchaseSessionHeaders(t, handler, user)
	first := perform(engine, http.MethodPost, "/api/generate-email", map[string]any{
		"prefix": "one", "domain": "wallet-rps.test",
	}, headers)
	if first.Code != http.StatusCreated {
		t.Fatalf("first generate = %d %s", first.Code, first.Body.String())
	}
	second := perform(engine, http.MethodPost, "/api/generate-email", map[string]any{
		"prefix": "two", "domain": "wallet-rps.test",
	}, headers)
	assertQuotaExhausted(t, second, "domain_rps")

	srv := guerrillaMock(t, nil)
	defer srv.Close()
	setPublicSourceBaseURL(t, db, models.PublicSourceGuerrilla, srv.URL)
	pub := perform(engine, http.MethodPost, "/api/public-catalog/purchase", map[string]any{
		"source_id": models.PublicSourceGuerrilla, "count": 1, "ttl_hours": 0, "credential": "none",
	}, headers)
	if pub.Code != http.StatusCreated {
		t.Fatalf("public purchase after domain RPS = %d %s", pub.Code, pub.Body.String())
	}
}

func TestWalletRPSAdvancedSiteAndMineShareBucket(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	user := models.User{Email: "wallet-adv-rps@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true, DailyLimit: 1000}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	plan := models.Plan{Code: "adv-rps", Name: "adv-rps", IsActive: true, QuotaJSON: `{"advanced_rps":1}`}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	expires := time.Now().Add(24 * time.Hour)
	if err := db.Model(&user).Updates(map[string]any{"plan_id": plan.ID, "plan_expires_at": expires}).Error; err != nil {
		t.Fatal(err)
	}
	conn := models.RemoteConnection{
		OwnerID: user.ID, ProviderKind: "microsoft_graph", Address: "mine@outlook.com",
		AccessMode: models.RemoteAccessModeSelfBound, Status: "ready",
	}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	handler, engine := walletRPSTestHandler(t, db)
	headers := purchaseSessionHeaders(t, handler, user)
	path := "/api/remote-connections/" + strconv.FormatUint(uint64(conn.ID), 10) + "/messages?family=outlook"
	first := perform(engine, http.MethodGet, path, nil, headers)
	if first.Code != http.StatusOK && first.Code != http.StatusNotFound && first.Code != http.StatusBadRequest {
		t.Fatalf("first advanced read = %d %s", first.Code, first.Body.String())
	}
	second := perform(engine, http.MethodGet, "/api/remote-mail?email=mine@outlook.com", nil, headers)
	assertQuotaExhausted(t, second, "advanced_rps")
}
