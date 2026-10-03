package jobs

import (
	"testing"
	"time"

	"jovemail/internal/mailstore"
	"jovemail/internal/models"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func TestExpiredMailboxCleanupDropsHoldingNotDaily(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(
		&models.User{},
		&models.Domain{},
		&models.Mailbox{},
		&models.Message{},
		&models.MessageAttachment{},
		&models.ShareLink{},
		&models.ShareLinkAccessLog{},
		&models.WebhookDelivery{},
		&models.ExtractionResult{},
	); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	owner := models.User{
		Email: "mailbox-ttl@example.test", PasswordHash: "hash", Role: models.UserRoleUser, Enabled: true,
		DomainMailboxToday: 4, DomainMailboxDate: now.Local().Format("2006-01-02"),
	}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	domain := models.Domain{Domain: "ttl.test", Mode: models.DomainModePrivate, OwnerID: &owner.ID, Active: true, MXVerified: true}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	expiredAt := now.Add(-time.Hour)
	freshAt := now.Add(time.Hour)
	expiredBox := models.Mailbox{OwnerID: owner.ID, Email: "old@ttl.test", LocalPart: "old", Host: "ttl.test", DomainID: domain.ID, ExpiresAt: &expiredAt}
	freshBox := models.Mailbox{OwnerID: owner.ID, Email: "fresh@ttl.test", LocalPart: "fresh", Host: "ttl.test", DomainID: domain.ID, ExpiresAt: &freshAt}
	if err := db.Create(&expiredBox).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&freshBox).Error; err != nil {
		t.Fatal(err)
	}
	store, err := mailstore.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	expiredMsgID := "mailbox-expired"
	key, err := store.StoreEML(expiredMsgID, []byte("From: a\r\n\r\nexpired"))
	if err != nil {
		t.Fatal(err)
	}
	ownerID := owner.ID
	if err := db.Create(&models.Message{
		ID: expiredMsgID, Recipient: expiredBox.Email, RecipientLocal: "old", RecipientDomain: "ttl.test",
		RootDomain: "ttl.test", OwnerID: &ownerID, MailboxID: &expiredBox.ID, FromAddress: "a@b.test",
		Subject: "old", RawStorageKey: key, OccupiedBytes: 20, OccupiedBytesReady: true, ExpiresAt: expiredAt,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := RunExpiredMailboxCleanup(db, now, store); err != nil {
		t.Fatal(err)
	}
	var leftover int64
	if err := db.Model(&models.Mailbox{}).Count(&leftover).Error; err != nil {
		t.Fatal(err)
	}
	if leftover != 1 {
		t.Fatalf("mailboxes = %d, want 1 unexpired", leftover)
	}
	var reloaded models.User
	if err := db.First(&reloaded, owner.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.DomainMailboxToday != 4 {
		t.Fatalf("DomainMailboxToday = %d, want 4 (TTL must not refund daily)", reloaded.DomainMailboxToday)
	}
}
