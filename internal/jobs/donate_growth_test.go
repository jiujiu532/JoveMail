package jobs

import (
	"testing"
	"time"

	"jovemail/internal/models"
)

func TestGrowthMaintenanceSettlesDueLedgerOnce(t *testing.T) {
	db := openBlobCleanupDB(t)
	if err := db.AutoMigrate(&models.DonateDomainLedger{}, &models.DonateAccount{}); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 1, 3, 18, 20, 0, 0, time.UTC)
	ledger := models.DonateDomainLedger{UserID: 7, Domain: "example.com", Status: models.DonateLedgerActive, EligibleFrom: now, RewardEligible: true, RewardDraws: 3}
	if err := db.Create(&ledger).Error; err != nil {
		t.Fatal(err)
	}
	for _, tick := range []time.Time{now, now.Add(cleanupInterval)} {
		if err := RunCleanup(db, tick); err != nil {
			t.Fatal(err)
		}
	}
	var account models.DonateAccount
	if err := db.First(&account, "user_id = ?", ledger.UserID).Error; err != nil || account.DrawsAvailable != 3 || account.GrowingSince == nil || !account.GrowingSince.Equal(now) {
		t.Fatalf("scheduled settlement: %+v err=%v", account, err)
	}
}

func TestGrowthUsesExactEligibilityAndGrantsOnce(t *testing.T) {
	db := domainHealthPoolTestDB(t)
	now := time.Date(2026, 1, 3, 18, 20, 0, 0, time.UTC)
	u := models.User{Email: "grow@example.test", Enabled: true, Role: models.UserRoleUser}
	if err := db.Create(&u).Error; err != nil {
		t.Fatal(err)
	}
	l := models.DonateDomainLedger{UserID: u.ID, Domain: "example.com", EligibleFrom: now, Status: models.DonateLedgerActive, RewardEligible: true, RewardDraws: 3}
	if err := db.Create(&l).Error; err != nil {
		t.Fatal(err)
	}
	if err := RunDonateGrowth(db, now.Add(-time.Second)); err != nil {
		t.Fatal(err)
	}
	if err := db.First(&l, l.ID).Error; err != nil || l.QualifiedAt != nil {
		t.Fatal("early qualification", err)
	}
	for _, at := range []time.Time{now, now, now.Add(90 * 24 * time.Hour)} {
		if err := RunDonateGrowth(db, at); err != nil {
			t.Fatal(err)
		}
	}
	var a models.DonateAccount
	if err := db.First(&a, "user_id = ?", u.ID).Error; err != nil || a.DrawsAvailable != 3 {
		t.Fatal(a, err)
	}
	if err := db.First(&l, l.ID).Error; err != nil || l.QualifiedAt == nil || !l.QualifiedAt.Equal(now) || l.GrantedAt == nil {
		t.Fatal(l, err)
	}
}

func TestGrowthDefersDuringWarningButPreservesQualifiedExit(t *testing.T) {
	db := domainHealthPoolTestDB(t)
	now := time.Date(2026, 1, 3, 18, 20, 0, 0, time.UTC)
	warning := now.Add(-time.Minute)
	l := models.DonateDomainLedger{UserID: 12, Domain: "example.com", EligibleFrom: now, Status: models.DonateLedgerActive, RewardEligible: true, RewardDraws: 3, SuspendedAt: &warning}
	if err := db.Create(&l).Error; err != nil {
		t.Fatal(err)
	}
	if err := RunDonateGrowth(db, now); err != nil {
		t.Fatal(err)
	}
	if err := db.First(&l, l.ID).Error; err != nil || l.GrantedAt != nil || l.QualifiedAt == nil {
		t.Fatal(l, err)
	}
	if err := db.Model(&l).Update("status", models.DonateLedgerExitedUser).Error; err != nil {
		t.Fatal(err)
	}
	if err := RunDonateGrowth(db, now.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if err := db.First(&l, l.ID).Error; err != nil || l.GrantedAt == nil {
		t.Fatal(l, err)
	}
}
