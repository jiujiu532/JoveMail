package httpapi

import (
	"net/http"
	"testing"
	"time"

	"jovemail/internal/models"
)

func TestPublicPurchaseConsumesPublicBoxDailyNotPublicMailboxDaily(t *testing.T) {
	db := httpTestDB(t)
	user := publicTestUser(t, db, "public-box-daily@example.test", models.UserRoleUser)
	if err := db.Model(&user).Updates(map[string]any{
		"public_mailbox_today": 7,
		"public_mailbox_date":  time.Now().Local().Format("2006-01-02"),
	}).Error; err != nil {
		t.Fatal(err)
	}
	handler, engine := publicTestHandler(t, db)
	headers := purchaseSessionHeaders(t, handler, user)
	srv := guerrillaMock(t, nil)
	defer srv.Close()
	setPublicSourceBaseURL(t, db, models.PublicSourceGuerrilla, srv.URL)

	resp := perform(engine, http.MethodPost, "/api/public-catalog/purchase", map[string]any{
		"source_id": models.PublicSourceGuerrilla, "count": 2, "ttl_hours": 0, "credential": "none",
	}, headers)
	if resp.Code != http.StatusCreated {
		t.Fatalf("purchase = %d %s", resp.Code, resp.Body.String())
	}
	var reloaded models.User
	if err := db.First(&reloaded, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.PublicMailboxToday != 7 {
		t.Fatalf("PublicMailboxToday = %d, want 7", reloaded.PublicMailboxToday)
	}
	if reloaded.PublicBoxToday != 2 {
		t.Fatalf("PublicBoxToday = %d, want 2", reloaded.PublicBoxToday)
	}
}

func TestPublicPurchaseOverRemainingCreatesZero(t *testing.T) {
	db := httpTestDB(t)
	user := publicTestUser(t, db, "public-over@example.test", models.UserRoleUser)
	plan := models.Plan{Code: "wallet-public", Name: "wallet-public", IsActive: true, QuotaJSON: `{"public_box_total":1,"public_box_daily":10}`}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	expires := time.Now().Add(24 * time.Hour)
	if err := db.Model(&user).Updates(map[string]any{"plan_id": plan.ID, "plan_expires_at": expires}).Error; err != nil {
		t.Fatal(err)
	}
	handler, engine := publicTestHandler(t, db)
	headers := purchaseSessionHeaders(t, handler, user)
	srv := guerrillaMock(t, nil)
	defer srv.Close()
	setPublicSourceBaseURL(t, db, models.PublicSourceGuerrilla, srv.URL)

	first := perform(engine, http.MethodPost, "/api/public-catalog/purchase", map[string]any{
		"source_id": models.PublicSourceGuerrilla, "count": 1, "ttl_hours": 0, "credential": "none",
	}, headers)
	if first.Code != http.StatusCreated {
		t.Fatalf("first purchase = %d %s", first.Code, first.Body.String())
	}
	over := perform(engine, http.MethodPost, "/api/public-catalog/purchase", map[string]any{
		"source_id": models.PublicSourceGuerrilla, "count": 1, "ttl_hours": 0, "credential": "none",
	}, headers)
	assertQuotaExhausted(t, over, "public_box_total")
	if countPublicMailboxes(t, db) != 1 {
		t.Fatalf("public mailbox rows = %d, want 1", countPublicMailboxes(t, db))
	}
}
