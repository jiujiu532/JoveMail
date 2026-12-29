package httpapi

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/billing"
	"jovemail/internal/config"
	appdb "jovemail/internal/db"
	"jovemail/internal/localday"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func countFirstPartyMailboxes(t *testing.T, db *gorm.DB) int64 {
	t.Helper()
	var n int64
	if err := db.Model(&models.Mailbox{}).Count(&n).Error; err != nil {
		t.Fatal(err)
	}
	return n
}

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
	if cal, _, err := appdb.LoadSiteCalendar(db); err == nil && cal != nil {
		handler.SetCalendar(cal)
	} else {
		handler.SetCalendar(localday.SystemLocal())
	}
	gin.SetMode(gin.TestMode)
	engine := gin.New()
	engine.Use(handler.loadSession(), handler.optionalAPIKey())
	engine.POST("/api/generate-email", handler.generateEmail)
	engine.POST("/api/domain-catalog/purchase", handler.purchaseDomainCatalog)
	return handler, engine
}

func TestDomainCatalogBatchPrefixConflict(t *testing.T) {
	for _, tc := range []struct {
		name     string
		occupied bool
	}{
		{"available", false},
		{"occupied", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db, user, router, session := domainQuoteFixture(t)
			domain := quotePoolDomain("prefix.test", 0)
			if err := db.Create(&domain).Error; err != nil {
				t.Fatal(err)
			}
			const email = "chosen@prefix.test"
			if tc.occupied {
				other := quotaEnforcementUser(t, db, "holder@example.test", nil, models.UserRoleUser)
				if err := db.Create(&models.Mailbox{OwnerID: other.ID, DomainID: domain.ID, Email: email, LocalPart: "chosen", Host: domain.Domain}).Error; err != nil {
					t.Fatal(err)
				}
			}
			// SQLite 允许在唯一键错误后继续执行，故同时核对每次插入，避免掩盖 PostgreSQL 的事务中止。
			var attempts []string
			if err := db.Callback().Create().After("gorm:create").Register("test:mailbox_attempts", func(tx *gorm.DB) {
				if box, ok := tx.Statement.Dest.(*models.Mailbox); ok {
					attempts = append(attempts, box.Email)
					if tx.Error != nil {
						t.Errorf("mailbox insert failed: %v", tx.Error)
					}
				}
			}); err != nil {
				t.Fatal(err)
			}
			body := map[string]any{"domain": domain.Domain, "count": 2, "prefix": "chosen", "terms_version": domainTermsVersion, "payment_mode": "balance", "expected_cents": 50, "request_id": "batch"}
			res := perform(router, http.MethodPost, "/api/domain-catalog/purchase", body, session)
			var reply testEnvelope[domainPurchaseDTO]
			if err := json.Unmarshal(res.Body.Bytes(), &reply); err != nil || res.Code != http.StatusCreated || len(reply.Data.Items) != 2 {
				t.Fatalf("purchase = %d %q, decode error %v", res.Code, reply.Error, err)
			}
			first, second := reply.Data.Items[0], reply.Data.Items[1]
			if first.ID == second.ID || first.Email == second.Email || (first.Email == email) == tc.occupied || second.Email == email {
				t.Fatalf("unexpected delivery: %+v", reply.Data.Items)
			}
			want := 2
			if tc.occupied {
				want++
			}
			if len(attempts) != want || attempts[0] != email || attempts[want-2] != first.Email || attempts[want-1] != second.Email {
				t.Fatalf("unexpected mailbox attempts %v", attempts)
			}
			if balance, err := billing.WalletBalance(db, user.ID); err != nil || balance.Cents != 50 {
				t.Fatalf("balance = %+v, err %v", balance, err)
			}
			if err := db.First(&domain, domain.ID).Error; err != nil || domain.MailboxCreatedCount != 2 {
				t.Fatalf("created = %d, err %v", domain.MailboxCreatedCount, err)
			}
		})
	}
}

func TestDomainCatalogBatchRollsBackOnOtherConstraint(t *testing.T) {
	db, user, router, session := domainQuoteFixture(t)
	domain := quotePoolDomain("rollback.test", 0)
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	// 仅在内存库给第二箱制造非地址唯一冲突，不能换随机地址重试或当作成功。
	if err := db.Exec("CREATE UNIQUE INDEX test_one_box_per_domain ON mailboxes(domain_id)").Error; err != nil {
		t.Fatal(err)
	}
	body := map[string]any{"domain": domain.Domain, "count": 2, "prefix": "rollback", "terms_version": domainTermsVersion, "request_id": "rollback", "payment_mode": "combined", "expected_cents": 25, "expected_covered": 1, "expected_unit_cents": 25}
	res := perform(router, http.MethodPost, "/api/domain-catalog/purchase", body, session)
	if res.Code != http.StatusInternalServerError || countFirstPartyMailboxes(t, db) != 0 {
		t.Fatalf("failed batch = %d, want no delivery", res.Code)
	}
	if err := db.First(&domain, domain.ID).Error; err != nil || domain.MailboxCreatedCount != 0 {
		t.Fatalf("created = %d, err %v", domain.MailboxCreatedCount, err)
	}
	if err := db.First(&user, user.ID).Error; err != nil || user.DomainMailboxToday != 0 {
		t.Fatalf("daily = %d, err %v", user.DomainMailboxToday, err)
	}
	if balance, err := billing.WalletBalance(db, user.ID); err != nil || balance.Cents != 100 {
		t.Fatalf("balance = %+v, err %v", balance, err)
	}
	var operations int64
	if err := db.Model(&models.WalletOperation{}).Where("user_id = ?", user.ID).Count(&operations).Error; err != nil || operations != 0 {
		t.Fatalf("operations = %d, err %v", operations, err)
	}
}

func TestDomainCatalogReplaysLastRandomSlot(t *testing.T) {
	db := httpTestDB(t)
	user := quotaEnforcementUser(t, db, "last@example.test", nil, models.UserRoleUser)
	d := models.Domain{Domain: "last.test", Active: true, MXVerified: true, Mode: models.DomainModePublic, PoolMembership: models.PoolMembershipIn, PoolOrigin: models.PoolOriginSite}
	for _, row := range []any{&d, &models.SystemQuotaSettings{ID: 1, PublicDomainMailboxLimit: 1}} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	h, router := domainPurchaseTestHandler(t, db)
	session := purchaseSessionHeaders(t, h, user)
	input := map[string]any{"count": 1, "request_id": "last-slot", "terms_version": domainTermsVersion}
	purchase := func(want int) string {
		t.Helper()
		res := perform(router, http.MethodPost, "/api/domain-catalog/purchase", input, session)
		if res.Code != want {
			t.Fatalf("purchase = %d, want %d", res.Code, want)
		}
		if want != http.StatusCreated {
			return ""
		}
		items, _ := json.Marshal(decodeEnvelope(t, res.Body.Bytes())["items"])
		return string(items)
	}
	first := purchase(201)
	if next := purchase(201); first != next || countFirstPartyMailboxes(t, db) != 1 {
		t.Fatal("replay created or returned different mailboxes")
	}
	input["prefix"] = "changed"
	purchase(409)
	delete(input, "prefix")
	input["request_id"] = "new-slot"
	purchase(400)
	input["request_id"] = "last-slot"
	if err := db.Model(&models.Mailbox{}).Where("owner_id = ?", user.ID).Update("expires_at", time.Now().Add(-time.Hour)).Error; err != nil {
		t.Fatal(err)
	}
	purchase(409)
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
		"terms_version": domainTermsVersion,
		"prefix":        "alpha", "domain": "wallet-private.test",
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
		"terms_version": domainTermsVersion,
		"prefix":        "alpha", "domain": "wallet-count.test", "count": 5,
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
		"terms_version": domainTermsVersion,
		"prefix":        "pub", "domain": "wallet-public.test",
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
		"terms_version": domainTermsVersion,
		"domain":        "wallet-batch.test", "count": 3, "ttl_hours": 0,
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

func TestDomainCatalogPurchasePublicDomainConsumesSharedDaily(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	user := models.User{Email: "wallet-batch-public@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true, DailyLimit: 1000}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	plan := models.Plan{Code: "wallet-public-mx", Name: "wallet-public-mx", IsActive: true, QuotaJSON: `{"mailboxes_total":10,"domain_mailbox_daily":2,"public_mailbox_daily":1}`}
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
		"terms_version": domainTermsVersion,
		"domain":        "wallet-batch-public.test", "count": 2, "ttl_hours": 0,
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
		"terms_version": domainTermsVersion,
		"domain":        "wallet-batch-public.test", "count": 1, "ttl_hours": 0,
	}, headers)
	assertQuotaExhausted(t, over, "domain_mailbox_daily")
	if countFirstPartyMailboxes(t, db) != 2 {
		t.Fatalf("over shared daily created extra rows: %d", countFirstPartyMailboxes(t, db))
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
		"terms_version": domainTermsVersion,
		"domain":        "wallet-over.test", "count": 2, "ttl_hours": 0,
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
	admin := models.User{Email: "planes-domain@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminSupply}, Enabled: true, EmailVerified: true}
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
		"expected_version": 1, "domain_buy_min": 0, "domain_buy_max": 10,
	}, headers)
	if bad.Code != http.StatusBadRequest {
		t.Fatalf("min=0 patch = %d %s, want 400", bad.Code, bad.Body.String())
	}
	okRange := perform(router, http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"expected_version": 1, "domain_buy_min": 2, "domain_buy_max": 8, "domain_ttl_min_hours": 1, "domain_ttl_max_hours": 12,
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
