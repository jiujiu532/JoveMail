package httpapi

import (
	"net/http"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/models"
)

func TestPurchaseAdvancedCatalogOverLeaseRemainingDoesNotAssign(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "purchase-admin-wallet@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, Enabled: true, EmailVerified: true}
	user := models.User{Email: "purchase-user-wallet@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true, DailyLimit: 1000}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	plan := models.Plan{Code: "wallet-adv", Name: "wallet-adv", IsActive: true, QuotaJSON: `{"advanced_lease_total":1,"advanced_lease_daily":10}`}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	expires := time.Now().Add(24 * time.Hour)
	if err := db.Model(&user).Updates(map[string]any{"plan_id": plan.ID, "plan_expires_at": expires}).Error; err != nil {
		t.Fatal(err)
	}
	seedPurchaseOutlookInventory(t, db, admin.ID, user.ID)
	enableFamilySale(t, db, models.RemoteFamilyOutlook, 24)
	handler, engine := purchaseTestHandler(t, db)
	headers := purchaseSessionHeaders(t, handler, user)
	setRentalPrice(t, db, 50)
	over := perform(engine, http.MethodPost, "/api/advanced-catalog/purchase", map[string]any{
		"terms_version": inventoryTermsVersion, "request_id": "lease-quota", "expected_cents": 100, "expected_hours": 24,
		"family": "outlook", "count": 2,
	}, headers)
	assertQuotaExhausted(t, over, "advanced_lease_total")
	if countAssignments(t, db) != 0 {
		t.Fatalf("over-lease purchase created assignments")
	}
}
