package jobs

import (
	"testing"
	"time"

	"jovemail/internal/mailstore"
	"jovemail/internal/models"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func TestExpiredMailboxCleanupSkipsRecreatedAddress(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&models.Mailbox{}, &models.Message{}, &models.MessageAttachment{}); err != nil {
		t.Fatal(err)
	}
	// 模拟上一轮扫描到的旧行已由另一处理器清理，原属主随后再次建箱。
	end := time.Now().Add(-time.Hour)
	old := models.Mailbox{ID: 1, Email: "reuse@example.test", OwnerID: 5, ExpiresAt: &end}
	fresh := models.Mailbox{ID: 2, Email: old.Email, OwnerID: old.OwnerID}
	if err := db.Create(&fresh).Error; err != nil {
		t.Fatal(err)
	}
	msg := models.Message{ID: "new-delivery", Recipient: fresh.Email, MailboxID: &fresh.ID, OwnerID: &fresh.OwnerID}
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	if err := deleteExpiredMailbox(db, old, time.Now(), nil); err != nil {
		t.Fatal(err)
	}
	if err := db.First(&msg, "id = ?", msg.ID).Error; err != nil {
		t.Fatalf("message of recreated mailbox lost: %v", err)
	}
}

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
	now := time.Date(2026, 7, 1, 12, 0, 0, 0, time.UTC)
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
	expiredAt := now.Add(-time.Hour).In(time.FixedZone("east", 8*3600))
	freshAt := now.Add(time.Hour).In(time.FixedZone("west", -6*3600))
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
	var survivor models.Mailbox
	if err := db.First(&survivor).Error; err != nil || survivor.ID != freshBox.ID {
		t.Fatalf("kept mailbox %d, want %d: %v", survivor.ID, freshBox.ID, err)
	}
	var reloaded models.User
	if err := db.First(&reloaded, owner.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.DomainMailboxToday != 4 {
		t.Fatalf("DomainMailboxToday = %d, want 4 (TTL must not refund daily)", reloaded.DomainMailboxToday)
	}
}
