package db

import (
	"testing"
	"time"

	"jovemail/internal/domainpool"
	"jovemail/internal/models"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func TestBackfillPoolMembershipAndOrigin(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	if err := db.AutoMigrate(&models.User{}, &models.Domain{}, &models.DonateDomainLedger{}, &models.DonateRewardSettings{}); err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "admin@example.test", Role: models.UserRoleAdmin, Enabled: true}
	user := models.User{Email: "user@example.test", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	domains := []models.Domain{
		{Domain: "public-user.example.test", Mode: models.DomainModePublic, OwnerID: &user.ID, Active: true, MXVerified: true, PoolMembership: ""},
		{Domain: "private-user.example.test", Mode: models.DomainModePrivate, OwnerID: &user.ID, Active: true, MXVerified: true, PoolMembership: ""},
		{Domain: "public-admin.example.test", Mode: models.DomainModePublic, OwnerID: &admin.ID, Active: true, MXVerified: true, PoolMembership: ""},
	}
	if err := db.Create(&domains).Error; err != nil {
		t.Fatal(err)
	}
	// GORM default:none 会在 Create 时填上，回填测的是存量空值。
	if err := db.Exec(`UPDATE domains SET pool_membership = '', pool_origin = '', donated_at = NULL`).Error; err != nil {
		t.Fatal(err)
	}
	if err := EnsureDonatePoolSchema(db); err != nil {
		t.Fatal(err)
	}
	var publicUser, privateUser, publicAdmin models.Domain
	if err := db.First(&publicUser, "domain = ?", "public-user.example.test").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(&privateUser, "domain = ?", "private-user.example.test").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(&publicAdmin, "domain = ?", "public-admin.example.test").Error; err != nil {
		t.Fatal(err)
	}
	if publicUser.PoolMembership != models.PoolMembershipIn || publicUser.PoolOrigin != models.PoolOriginUser || publicUser.DonatedAt == nil {
		t.Fatalf("public user = %+v", publicUser)
	}
	if privateUser.PoolMembership != models.PoolMembershipNone || privateUser.PoolOrigin != "" || privateUser.DonatedAt != nil {
		t.Fatalf("private user = %+v", privateUser)
	}
	if publicAdmin.PoolMembership != models.PoolMembershipIn || publicAdmin.PoolOrigin != models.PoolOriginSite {
		t.Fatalf("public admin = %+v", publicAdmin)
	}
	settings, err := domainpool.LoadSettings(db)
	if err != nil {
		t.Fatal(err)
	}
	if settings.MinStayDays != 7 || settings.ExitLimit != 3 || settings.MachineJSON == "" {
		t.Fatalf("settings = %+v", settings)
	}
}

func TestDonateIndexesReserveEachNameOnceAcrossRebinding(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(&models.Domain{}, &models.User{}, &models.DonateDomainLedger{}, &models.DonateRewardSettings{}, &models.DonateAccount{}, &models.DonateViolation{}); err != nil {
		t.Fatal(err)
	}
	if err := EnsureDonatePoolSchema(db); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	a := models.DonateDomainLedger{UserID: 1, Domain: "example.com", Status: models.DonateLedgerExitedUser, RewardEligible: true, QualifiedAt: &now}
	if err := db.Create(&a).Error; err != nil {
		t.Fatal(err)
	}
	if err := EnsureDonatePoolSchema(db); err != nil {
		t.Fatal(err)
	}
	b := models.DonateDomainLedger{UserID: 2, Domain: a.Domain, Status: models.DonateLedgerActive, RewardEligible: true, QualifiedAt: &now}
	if err := db.Create(&b).Error; err == nil {
		t.Fatal("second qualification accepted")
	}
	b.RewardEligible = false
	if err := db.Create(&b).Error; err != nil {
		t.Fatalf("growth-only entry rejected: %v", err)
	}
	c := models.DonateDomainLedger{UserID: 3, Domain: a.Domain, Status: models.DonateLedgerActive}
	if err := db.Create(&c).Error; err == nil {
		t.Fatal("overlapping active donation accepted")
	}
}
