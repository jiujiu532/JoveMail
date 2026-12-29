package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/domainpool"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func TestPublicReadyPoolExcludesMembershipNone(t *testing.T) {
	db := donateHTTPDB(t)
	inPool := models.Domain{Domain: "in.example.test", Mode: models.DomainModePublic, Active: true, MXVerified: true, PoolMembership: models.PoolMembershipIn, PoolOrigin: models.PoolOriginSite}
	outPool := models.Domain{Domain: "out.example.test", Mode: models.DomainModePublic, Active: true, MXVerified: true, PoolMembership: models.PoolMembershipNone}
	if err := db.Create(&inPool).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&outPool).Error; err != nil {
		t.Fatal(err)
	}
	var found []models.Domain
	if err := publicReadyDomainQuery(db).Find(&found).Error; err != nil {
		t.Fatal(err)
	}
	if len(found) != 1 || found[0].Domain != "in.example.test" {
		t.Fatalf("publicReady = %+v", found)
	}
}

func TestDonateBlockedReturns409(t *testing.T) {
	db := donateHTTPDB(t)
	user := models.User{Email: "blocked@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 3; i++ {
		if err := db.Create(&models.DonateViolation{UserID: user.ID, LedgerID: uint(i), Reason: models.DonateLedgerExitedMX, ExpiresAt: time.Now().Add(time.Hour)}).Error; err != nil {
			t.Fatal(err)
		}
	}
	d := models.Domain{Domain: "blocked.com", WildcardEnabled: true, Mode: models.DomainModePrivate, OwnerID: &user.ID, Active: true, MXVerified: true, PoolMembership: models.PoolMembershipNone}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	rec := invokeDonate(t, db, &user, d.ID)
	if rec.Code != http.StatusConflict {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestDonateWrongUserIsNotFound(t *testing.T) {
	db := donateHTTPDB(t)
	owner := models.User{Email: "owner@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	other := models.User{Email: "other@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&other).Error; err != nil {
		t.Fatal(err)
	}
	d := models.Domain{Domain: "owned.example.test", Mode: models.DomainModePublic, OwnerID: &owner.ID, Active: true, MXVerified: true, PoolMembership: models.PoolMembershipNone}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	rec := invokeDonate(t, db, &other, d.ID)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestDonateDrawRejectsClientPrizeAndNoDraws(t *testing.T) {
	db := donateHTTPDB(t)
	user := models.User{Email: "draw@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	ledger := models.DonateDomainLedger{
		UserID: user.ID, Domain: "draw.example.test", Stage: models.DonateStageJunior,
		Status: models.DonateLedgerActive, EligibleFrom: now,
	}
	if err := db.Create(&ledger).Error; err != nil {
		t.Fatal(err)
	}
	handler := &Handler{DB: db}
	gin.SetMode(gin.ReleaseMode)
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	body := []byte(`{"ledger_id":` + strconv.FormatUint(uint64(ledger.ID), 10) + `,"prize_id":"credit_100"}`)
	c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/donate-rewards/draws", bytes.NewReader(body))
	c.Request.Header.Set("Content-Type", "application/json")
	c.Set(userContext, &user)
	handler.donateRewardDraw(c)
	if rec.Code != http.StatusConflict {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	if bytes.Contains(rec.Body.Bytes(), []byte("credit_100")) && bytes.Contains(rec.Body.Bytes(), []byte(`"prize_id":"credit_100"`)) && rec.Code == http.StatusOK {
		t.Fatal("client prize_id must not decide the result")
	}
}

func TestSiteDomainKickDoesNotIncrementExitCount(t *testing.T) {
	db := donateHTTPDB(t)
	admin := models.User{Email: "admin-kick@example.test", PasswordHash: "x", Role: models.UserRoleAdmin, IsRoot: true, Enabled: true}
	owner := models.User{Email: "kick-user@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true, DonateExitCount: 1}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	d := models.Domain{Domain: "kick-http.example.test", Mode: models.DomainModePublic, OwnerID: &owner.ID, Active: true, MXVerified: true, PoolMembership: models.PoolMembershipIn, PoolOrigin: models.PoolOriginUser, DonatedAt: &now}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	handler := &Handler{DB: db}
	gin.SetMode(gin.ReleaseMode)
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/admin/site-domains/1/kick", nil)
	c.Params = gin.Params{{Key: "id", Value: strconv.FormatUint(uint64(d.ID), 10)}}
	c.Set(userContext, &admin)
	r := gin.New()
	r.POST("/api/admin/site-domains/:id/kick", func(c *gin.Context) { c.Set(userContext, &admin); handler.kickAdminSiteDomain(c) })
	c.Request.URL.Path = "/api/admin/site-domains/" + strconv.Itoa(int(d.ID)) + "/kick"
	r.ServeHTTP(rec, c.Request)
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	var updated models.User
	if err := db.First(&updated, owner.ID).Error; err != nil {
		t.Fatal(err)
	}
	if updated.DonateExitCount != 1 {
		t.Fatalf("kick +1 leaked: %d", updated.DonateExitCount)
	}
	if bytes.Contains(rec.Body.Bytes(), []byte("cipher")) || bytes.Contains(rec.Body.Bytes(), []byte("secret")) {
		t.Fatalf("kick response leaked secret: %s", rec.Body.String())
	}
}

func TestPutDonateSettingsRejectsIllegalPrize(t *testing.T) {
	db := donateHTTPDB(t)
	admin := models.User{Email: "admin-settings@example.test", PasswordHash: "x", Role: models.UserRoleAdmin, IsRoot: true, Enabled: true}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := domainpool.LoadSettings(db); err != nil {
		t.Fatal(err)
	}
	handler := &Handler{DB: db}
	gin.SetMode(gin.ReleaseMode)
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	payload := map[string]any{
		"min_stay_days": 7, "commitment_days": 30, "repair_days": 7, "violation_days": 90, "exit_limit": 3, "expected_version": 1,
		"machine_json": `{"base_draws":1,"levels":[{"name":"one","days":0,"factor_bps":10000}],"prizes":[{"id":"admin","kind":"role","weight":10}]}`,
	}
	raw, _ := json.Marshal(payload)
	c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodPut, "/api/admin/donate-rewards/settings", bytes.NewReader(raw))
	c.Request.Header.Set("Content-Type", "application/json")
	c.Set(userContext, &admin)
	r := gin.New()
	r.PUT("/api/admin/donate-rewards/settings", func(c *gin.Context) { c.Set(userContext, &admin); handler.putAdminDonateRewardSettings(c) })
	r.ServeHTTP(rec, c.Request)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestPatchInPoolPrivateRejected(t *testing.T) {
	db := donateHTTPDB(t)
	user := models.User{Email: "patch@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	d := models.Domain{Domain: "patch.example.test", Mode: models.DomainModePublic, OwnerID: &user.ID, Active: true, MXVerified: true, PoolMembership: models.PoolMembershipIn, PoolOrigin: models.PoolOriginUser, DonatedAt: &now}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	handler := &Handler{DB: db}
	gin.SetMode(gin.ReleaseMode)
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodPatch, "/api/domains/1", bytes.NewReader([]byte(`{"mode":"private"}`)))
	c.Request.Header.Set("Content-Type", "application/json")
	c.Params = gin.Params{{Key: "id", Value: strconv.FormatUint(uint64(d.ID), 10)}}
	c.Set(userContext, &user)
	handler.patchDomain(c)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestKeepPrivatePublicDomainIsMineNotSite(t *testing.T) {
	db := donateHTTPDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "keep-admin@example.com", PasswordHash: hash, Role: models.UserRoleAdmin, Enabled: true}
	owner := models.User{Email: "keep-owner@example.com", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, DailyLimit: 1000}
	other := models.User{Email: "keep-other@example.com", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, DailyLimit: 1000}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&other).Error; err != nil {
		t.Fatal(err)
	}
	keep := models.Domain{
		Domain: "keep-private.example.test", Mode: models.DomainModePublic, OwnerID: &owner.ID,
		Active: true, MXVerified: true, WildcardEnabled: true, WildcardRequested: true,
		PoolMembership: models.PoolMembershipNone,
	}
	site := models.Domain{
		Domain: "site-pool.example.test", Mode: models.DomainModePublic, OwnerID: &other.ID,
		Active: true, MXVerified: true, PoolMembership: models.PoolMembershipIn, PoolOrigin: models.PoolOriginSite,
	}
	if err := db.Create(&keep).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&site).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)

	loginOwner := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email": "keep-owner@example.com", "password": "password123",
	}, nil)
	if loginOwner.Code != http.StatusOK {
		t.Fatalf("owner login = %d: %s", loginOwner.Code, loginOwner.Body.String())
	}
	loginOther := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email": "keep-other@example.com", "password": "password123",
	}, nil)
	if loginOther.Code != http.StatusOK {
		t.Fatalf("other login = %d: %s", loginOther.Code, loginOther.Body.String())
	}

	ownerAvail := perform(router, http.MethodGet, "/api/domains/available", nil, sessionHeaders(loginOwner))
	if ownerAvail.Code != http.StatusOK {
		t.Fatalf("owner available = %d: %s", ownerAvail.Code, ownerAvail.Body.String())
	}
	publicNames, privateNames := decodeAvailableDomainNames(t, ownerAvail.Body.Bytes())
	if publicNames["keep-private.example.test"] || !publicNames["site-pool.example.test"] {
		t.Fatalf("keep-private must not enter site catalog: public=%v", publicNames)
	}
	if !privateNames["keep-private.example.test"] {
		t.Fatalf("keep-private must appear in mine: private=%v", privateNames)
	}

	otherAvail := perform(router, http.MethodGet, "/api/domains/available", nil, sessionHeaders(loginOther))
	if otherAvail.Code != http.StatusOK {
		t.Fatalf("other available = %d: %s", otherAvail.Code, otherAvail.Body.String())
	}
	otherPublic, otherPrivate := decodeAvailableDomainNames(t, otherAvail.Body.Bytes())
	if otherPublic["keep-private.example.test"] || otherPrivate["keep-private.example.test"] {
		t.Fatalf("other user must not see keep-private: public=%v private=%v", otherPublic, otherPrivate)
	}

	ownerCreate := perform(router, http.MethodPost, "/api/generate-email", map[string]any{
		"terms_version": domainTermsVersion,
		"prefix":        "mine",
		"domain":        "keep-private.example.test",
	}, sessionHeaders(loginOwner))
	if ownerCreate.Code != http.StatusCreated {
		t.Fatalf("owner generate keep-private = %d: %s", ownerCreate.Code, ownerCreate.Body.String())
	}
	otherCreate := perform(router, http.MethodPost, "/api/generate-email", map[string]any{
		"terms_version": domainTermsVersion,
		"prefix":        "stolen",
		"domain":        "keep-private.example.test",
	}, sessionHeaders(loginOther))
	if otherCreate.Code != http.StatusBadRequest {
		t.Fatalf("other generate keep-private = %d: %s", otherCreate.Code, otherCreate.Body.String())
	}
}

func invokeDonate(t *testing.T, db *gorm.DB, user *models.User, domainID uint) *httptest.ResponseRecorder {
	t.Helper()
	handler := &Handler{DB: db}
	gin.SetMode(gin.ReleaseMode)
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/domains/1/donate", bytes.NewBufferString(`{"offer":{}}`))
	c.Params = gin.Params{{Key: "id", Value: strconv.FormatUint(uint64(domainID), 10)}}
	c.Set(userContext, user)
	handler.donateDomain(c)
	return rec
}

func donateHTTPDB(t *testing.T) *gorm.DB {
	t.Helper()
	db := httpTestDB(t)
	if err := db.AutoMigrate(&models.DonateAccount{}, &models.DonateViolation{}); err != nil {
		t.Fatal(err)
	}
	return db
}
