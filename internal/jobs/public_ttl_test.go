package jobs

import (
	"os"
	"testing"
	"time"

	"jovemail/internal/mailstore"
	"jovemail/internal/models"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func TestPublicRunExpiredMailboxCleanupDeletesBoxAndBlobs(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(
		&models.User{},
		&models.PublicMailbox{},
		&models.Message{},
		&models.MessageAttachment{},
		&models.ExtractionResult{},
		&models.RemoteConnection{},
	); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	owner := models.User{Email: "public-ttl@example.test", PasswordHash: "hash", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	expiredAt := now.Add(-time.Hour)
	freshAt := now.Add(time.Hour)
	expiredBox := models.PublicMailbox{
		OwnerID: owner.ID, SourceID: models.PublicSourceGuerrilla, Address: "old@guerrillamail.com",
		CredentialOrigin: models.PublicCredentialOriginNone, ExpiresAt: &expiredAt,
	}
	freshBox := models.PublicMailbox{
		OwnerID: owner.ID, SourceID: models.PublicSourceGuerrilla, Address: "fresh@guerrillamail.com",
		CredentialOrigin: models.PublicCredentialOriginNone, ExpiresAt: &freshAt,
	}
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
	expiredMsgID := "public-expired"
	freshMsgID := "public-fresh"
	remoteMsgID := "remote-keep"
	expiredKey, err := store.StoreEML(expiredMsgID, []byte("From: a\r\n\r\nexpired"))
	if err != nil {
		t.Fatal(err)
	}
	freshKey, err := store.StoreEML(freshMsgID, []byte("From: a\r\n\r\nfresh"))
	if err != nil {
		t.Fatal(err)
	}
	remoteKey, err := store.StoreEML(remoteMsgID, []byte("From: a\r\n\r\nremote"))
	if err != nil {
		t.Fatal(err)
	}

	conn := models.RemoteConnection{OwnerID: owner.ID, ProviderKind: "microsoft_graph", Address: "keep@outlook.com", Status: "ready"}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	ownerID := owner.ID
	expiredBoxID := expiredBox.ID
	freshBoxID := freshBox.ID
	connID := conn.ID
	if err := db.Create(&[]models.Message{
		{
			ID: expiredMsgID, Recipient: expiredBox.Address, RecipientLocal: "old", RecipientDomain: "guerrillamail.com",
			RootDomain: "guerrillamail.com", OwnerID: &ownerID, PublicMailboxID: &expiredBoxID, FromAddress: "a@b.test",
			Subject: "old", RawStorageKey: expiredKey, OccupiedBytes: 20, OccupiedBytesReady: true, ExpiresAt: expiredAt,
		},
		{
			ID: freshMsgID, Recipient: freshBox.Address, RecipientLocal: "fresh", RecipientDomain: "guerrillamail.com",
			RootDomain: "guerrillamail.com", OwnerID: &ownerID, PublicMailboxID: &freshBoxID, FromAddress: "a@b.test",
			Subject: "fresh", RawStorageKey: freshKey, OccupiedBytes: 20, OccupiedBytesReady: true, ExpiresAt: freshAt,
		},
		{
			ID: remoteMsgID, Recipient: conn.Address, RecipientLocal: "keep", RecipientDomain: "outlook.com",
			RootDomain: "outlook.com", OwnerID: &ownerID, RemoteConnectionID: &connID, FromAddress: "a@b.test",
			Subject: "remote", RawStorageKey: remoteKey, OccupiedBytes: 20, OccupiedBytesReady: true, ExpiresAt: expiredAt,
		},
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&[]models.MessageAttachment{
		{ID: "00000000-0000-0000-0000-000000000401", MessageID: expiredMsgID, Sequence: 1, SizeBytes: 3, SHA256: "aaa"},
		{ID: "00000000-0000-0000-0000-000000000402", MessageID: freshMsgID, Sequence: 1, SizeBytes: 3, SHA256: "bbb"},
	}).Error; err != nil {
		t.Fatal(err)
	}

	if err := RunExpiredPublicMailboxCleanup(db, now, store); err != nil {
		t.Fatal(err)
	}

	var leftoverBoxes int64
	if err := db.Model(&models.PublicMailbox{}).Count(&leftoverBoxes).Error; err != nil {
		t.Fatal(err)
	}
	if leftoverBoxes != 1 {
		t.Fatalf("public mailboxes = %d, want 1", leftoverBoxes)
	}
	var leftoverExpired int64
	if err := db.Model(&models.PublicMailbox{}).Where("id = ?", expiredBox.ID).Count(&leftoverExpired).Error; err != nil {
		t.Fatal(err)
	}
	if leftoverExpired != 0 {
		t.Fatal("expired public mailbox still present")
	}
	var leftoverMsgs int64
	if err := db.Model(&models.Message{}).Where("id = ?", expiredMsgID).Count(&leftoverMsgs).Error; err != nil {
		t.Fatal(err)
	}
	if leftoverMsgs != 0 {
		t.Fatal("expired public message still present")
	}
	var keepFresh int64
	if err := db.Model(&models.Message{}).Where("id = ?", freshMsgID).Count(&keepFresh).Error; err != nil {
		t.Fatal(err)
	}
	if keepFresh != 1 {
		t.Fatal("fresh public message deleted")
	}
	var keepRemote int64
	if err := db.Model(&models.Message{}).Where("id = ?", remoteMsgID).Count(&keepRemote).Error; err != nil {
		t.Fatal(err)
	}
	if keepRemote != 1 {
		t.Fatal("remote message deleted")
	}
	if _, err := store.Read(expiredKey); !os.IsNotExist(err) {
		t.Fatalf("expired blob should be deleted: %v", err)
	}
	if _, err := store.Read(freshKey); err != nil {
		t.Fatalf("fresh blob deleted: %v", err)
	}
	if _, err := store.Read(remoteKey); err != nil {
		t.Fatalf("remote blob deleted: %v", err)
	}
}
