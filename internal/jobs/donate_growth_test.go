package jobs

import (
	"testing"
	"time"

	"jovemail/internal/localday"
	"jovemail/internal/models"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func donateGrowthTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	if err := db.AutoMigrate(&models.User{}, &models.DonateDomainLedger{}, &models.DonateRewardSettings{}); err != nil {
		t.Fatal(err)
	}
	return db
}

func TestGrowthSkipsBeforeEligibleAndCapsCatchUp(t *testing.T) {
	db := donateGrowthTestDB(t)
	user := models.User{Email: "grow@example.test", Role: models.UserRoleUser, Enabled: true, DonateBlocked: true}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	early := models.DonateDomainLedger{
		UserID: user.ID, Domain: "early.example.test", Stage: models.DonateStageJunior,
		Status: models.DonateLedgerActive, EligibleFrom: now.AddDate(0, 0, 3),
	}
	catch := models.DonateDomainLedger{
		UserID: user.ID, Domain: "catch.example.test", Stage: models.DonateStageJunior,
		Status: models.DonateLedgerActive, EligibleFrom: localday.StartOf(now).AddDate(0, 0, -20),
	}
	if err := db.Create(&early).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&catch).Error; err != nil {
		t.Fatal(err)
	}
	if err := RunDonateGrowth(db, now); err != nil {
		t.Fatal(err)
	}
	var updatedEarly, updatedCatch models.DonateDomainLedger
	if err := db.First(&updatedEarly, early.ID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(&updatedCatch, catch.ID).Error; err != nil {
		t.Fatal(err)
	}
	if updatedEarly.GrowthDays != 0 || updatedEarly.DrawsAvailable != 0 {
		t.Fatalf("early ledger grew: %+v", updatedEarly)
	}
	if updatedCatch.GrowthDays != donateGrowthMaxCatchUpDays {
		t.Fatalf("catch-up days = %d", updatedCatch.GrowthDays)
	}
	if updatedCatch.DrawsAvailable != 1 {
		t.Fatalf("draws = %d want 1 for 7 days / every 7", updatedCatch.DrawsAvailable)
	}
}

func TestGrowthPromotesAndIsIdempotent(t *testing.T) {
	db := donateGrowthTestDB(t)
	user := models.User{Email: "promo@example.test", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	ledger := models.DonateDomainLedger{
		UserID: user.ID, Domain: "promo.example.test", Stage: models.DonateStageJunior,
		GrowthDays: 13, LastAccountedDay: localday.StartOf(now).AddDate(0, 0, -1).Format("2006-01-02"),
		Status: models.DonateLedgerActive, EligibleFrom: localday.StartOf(now).AddDate(0, 0, -20),
	}
	if err := db.Create(&ledger).Error; err != nil {
		t.Fatal(err)
	}
	if err := RunDonateGrowth(db, now); err != nil {
		t.Fatal(err)
	}
	if err := RunDonateGrowth(db, now); err != nil {
		t.Fatal(err)
	}
	var updated models.DonateDomainLedger
	if err := db.First(&updated, ledger.ID).Error; err != nil {
		t.Fatal(err)
	}
	if updated.GrowthDays != 14 {
		t.Fatalf("growth_days = %d", updated.GrowthDays)
	}
	if updated.Stage != models.DonateStageMiddle {
		t.Fatalf("stage = %s", updated.Stage)
	}
	if updated.LastAccountedDay != localday.StartOf(now).Format("2006-01-02") {
		t.Fatalf("last day = %s", updated.LastAccountedDay)
	}
}
