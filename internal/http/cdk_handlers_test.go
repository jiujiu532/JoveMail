package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"jovemail/internal/auth"
	"jovemail/internal/cdk"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func migrateCDKHTTPTables(t *testing.T, db *gorm.DB) {
	t.Helper()
	if err := db.AutoMigrate(
		&models.CDKIssueSpec{},
		&models.CDK{},
		&models.CDKRedemption{},
		&models.UserPlanGrant{},
		&models.UserAddonGrant{},
	); err != nil {
		t.Fatal(err)
	}
}

func TestRedeemCDKAlreadyVersusFull(t *testing.T) {
	db := httpTestDB(t)
	migrateCDKHTTPTables(t, db)
	restore := auth.SetHashCostForTesting(4)
	t.Cleanup(restore)

	userA := models.User{Email: "a@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	userB := models.User{Email: "b@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	userC := models.User{Email: "c@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&userA).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&userB).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&userC).Error; err != nil {
		t.Fatal(err)
	}
	issued, err := cdk.Issue(db, cdk.IssueSpec{
		Type:    models.CDKTypeBalance,
		Payload: json.RawMessage(`{"cents":100}`),
		MaxUses: 2,
	})
	if err != nil {
		t.Fatal(err)
	}
	h := &Handler{DB: db}
	gin.SetMode(gin.ReleaseMode)

	redeem := func(user *models.User, code string) *httptest.ResponseRecorder {
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		body, _ := json.Marshal(map[string]string{"code": code})
		c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/cdk/redeem", bytes.NewReader(body))
		c.Request.Header.Set("Content-Type", "application/json")
		c.Set(userContext, user)
		h.redeemCDK(c)
		return recorder
	}

	first := redeem(&userA, issued.Plain)
	if first.Code != http.StatusOK {
		t.Fatalf("A first = %d %s", first.Code, first.Body.String())
	}
	if strings.Contains(first.Body.String(), issued.Plain) {
		t.Fatal("response leaked full code")
	}
	second := redeem(&userB, issued.Plain)
	if second.Code != http.StatusOK {
		t.Fatalf("B first = %d %s", second.Code, second.Body.String())
	}
	already := redeem(&userA, issued.Plain)
	if already.Code != http.StatusConflict || !strings.Contains(already.Body.String(), "already redeemed") {
		t.Fatalf("already = %d %s", already.Code, already.Body.String())
	}
	full := redeem(&userC, issued.Plain)
	if full.Code != http.StatusConflict || !strings.Contains(full.Body.String(), "code fully redeemed") {
		t.Fatalf("full = %d %s", full.Code, full.Body.String())
	}
	unknown := redeem(&userC, "cdk-jovemail-not-real")
	if unknown.Code != http.StatusBadRequest || !strings.Contains(unknown.Body.String(), "invalid code") {
		t.Fatalf("unknown = %d %s", unknown.Code, unknown.Body.String())
	}

	list := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(list)
	c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/cdk/redemptions", nil)
	c.Set(userContext, &userA)
	h.listCDKRedemptions(c)
	if list.Code != http.StatusOK {
		t.Fatalf("list = %d %s", list.Code, list.Body.String())
	}
	if strings.Contains(list.Body.String(), issued.Plain) {
		t.Fatal("history leaked full code")
	}
	if strings.Contains(list.Body.String(), `"code"`) && strings.Contains(list.Body.String(), issued.Plain) {
		t.Fatal("history contained full code field")
	}
}

func TestRedeemCDKRequiresLogin(t *testing.T) {
	db := httpTestDB(t)
	h := &Handler{DB: db}
	gin.SetMode(gin.ReleaseMode)
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/cdk/redeem", bytes.NewReader([]byte(`{"code":"x"}`)))
	c.Request.Header.Set("Content-Type", "application/json")
	h.redeemCDK(c)
	if recorder.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", recorder.Code)
	}
}
