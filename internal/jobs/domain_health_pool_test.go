package jobs

import (
	"context"
	"testing"
	"time"

	"jovemail/internal/config"
	"jovemail/internal/domain"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

func TestDomainHealthPoolPausesUserOriginAndSkipsSiteAndNone(t *testing.T) {
	db := domainHealthPoolTestDB(t)
	owner := models.User{Email: "pool-owner@example.test", Role: models.UserRoleUser, Enabled: true}
	admin := models.User{Email: "pool-admin@example.test", Role: models.UserRoleAdmin, Enabled: true}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	userDomain := models.Domain{
		Domain: "user-pool.example.test", Mode: models.DomainModePublic, OwnerID: &owner.ID,
		Active: true, MXVerified: true, PoolMembership: models.PoolMembershipIn, PoolOrigin: models.PoolOriginUser, DonatedAt: &now,
	}
	siteDomain := models.Domain{
		Domain: "site-pool.example.test", Mode: models.DomainModePublic, OwnerID: &admin.ID,
		Active: true, MXVerified: true, PoolMembership: models.PoolMembershipIn, PoolOrigin: models.PoolOriginSite,
	}
	noneDomain := models.Domain{
		Domain: "none-pool.example.test", Mode: models.DomainModePrivate, OwnerID: &owner.ID,
		Active: true, MXVerified: true, PoolMembership: models.PoolMembershipNone,
	}
	if err := db.Create(&userDomain).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&siteDomain).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&noneDomain).Error; err != nil {
		t.Fatal(err)
	}
	box := models.Mailbox{OwnerID: owner.ID, Email: "a@user-pool.example.test", LocalPart: "a", Host: "user-pool.example.test", DomainID: userDomain.ID}
	if err := db.Create(&box).Error; err != nil {
		t.Fatal(err)
	}
	l := models.DonateDomainLedger{UserID: owner.ID, Domain: userDomain.Domain, DomainID: &userDomain.ID, Status: models.DonateLedgerActive, EligibleFrom: now.Add(7 * 24 * time.Hour), RepairDays: 7, ViolationDays: 90}
	if err := db.Create(&l).Error; err != nil {
		t.Fatal(err)
	}
	settings, err := EnsureDomainCheckSettings(db)
	if err != nil {
		t.Fatal(err)
	}
	settings.FailureThreshold = 1
	if _, err := SaveDomainCheckSettings(db, settings); err != nil {
		t.Fatal(err)
	}
	checker := domain.DNSChecker{
		DB:          db,
		Config:      config.Config{ExpectedMX: "mail.example.test"},
		ProbeRunner: fakeDNSProbeRunner{verified: false, records: []string{"wrong.example.test"}},
	}
	job := NewDomainHealthJob(db, checker, nil)
	run, err := job.StartRun(context.Background(), DomainCheckTriggerManual)
	if err != nil {
		t.Fatal(err)
	}
	waitForDomainCheckRun(t, db, run.ID)

	var paused models.Domain
	if err := db.First(&paused, userDomain.ID).Error; err != nil || paused.PoolMembership != models.PoolMembershipSuspended {
		t.Fatal(paused, err)
	}
	if err := db.First(&box, box.ID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(&l, l.ID).Error; err != nil || l.PausedAt == nil || l.RepairUntil == nil {
		t.Fatal(l, err)
	}
	var remainingSite models.Domain
	if err := db.First(&remainingSite, "id = ?", siteDomain.ID).Error; err != nil {
		t.Fatalf("site-owned domain must remain: %v", err)
	}
	var remainingNone models.Domain
	if err := db.First(&remainingNone, "id = ?", noneDomain.ID).Error; err != nil {
		t.Fatalf("membership=none domain must remain: %v", err)
	}
	var updatedOwner models.User
	if err := db.First(&updatedOwner, owner.ID).Error; err != nil {
		t.Fatal(err)
	}
	if updatedOwner.DonateExitCount != 0 {
		t.Fatalf("initial pause must not penalize, got %d", updatedOwner.DonateExitCount)
	}
}

func domainHealthPoolTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	db := domainHealthTestDB(t)
	if err := db.AutoMigrate(
		&models.Mailbox{},
		&models.Message{},
		&models.InboundSpoolItem{},
		&models.ShareLink{},
		&models.ShareLinkAccessLog{},
		&models.WebhookEndpoint{},
		&models.WebhookDelivery{},
		&models.DonateDomainLedger{}, &models.DonateAccount{}, &models.DonateViolation{},
		&models.DonateRewardGrant{},
		&models.DonateRewardSettings{},
	); err != nil {
		t.Fatal(err)
	}
	return db
}
