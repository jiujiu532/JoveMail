package jobs

import (
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"jovemail/internal/models"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func openStorageJobDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "storage-jobs.db")), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := sqlDB.Close(); err != nil {
			t.Fatal(err)
		}
	})
	if err := db.AutoMigrate(
		&models.User{},
		&models.Plan{},
		&models.UserQuotaOverride{},
		&models.SystemQuotaSettings{},
		&models.RemoteConnection{},
		&models.Message{},
		&models.MessageAttachment{},
		&models.Notification{},
	); err != nil {
		t.Fatal(err)
	}
	return db
}

func storageJobMessage(id string, ownerID uint, ready bool) models.Message {
	return models.Message{
		ID:                 id,
		Recipient:          id + "@example.test",
		RecipientLocal:     id,
		RecipientDomain:    "example.test",
		RootDomain:         "example.test",
		OwnerID:            &ownerID,
		FromAddress:        "from@example.test",
		Subject:            id,
		OccupiedBytesReady: ready,
		ExpiresAt:          time.Now().Add(24 * time.Hour),
	}
}

type recordingBlobStore struct {
	files map[string][]byte
	errs  map[string]error
}

func (s *recordingBlobStore) Delete(string) error { return nil }

func (s *recordingBlobStore) DeleteOrphans(time.Time, time.Duration, map[string]struct{}) (int, error) {
	return 0, nil
}

func (s *recordingBlobStore) PruneStaleTempFiles(time.Time, time.Duration) (int, error) {
	return 0, nil
}

func (s *recordingBlobStore) Read(key string) ([]byte, error) {
	if s == nil {
		return nil, errors.New("nil blob store")
	}
	if err, ok := s.errs[key]; ok {
		return nil, err
	}
	data, ok := s.files[key]
	if !ok {
		return nil, errors.New("missing blob")
	}
	return data, nil
}

type muteBlobStore struct{}

func (muteBlobStore) Delete(string) error { return nil }

func (muteBlobStore) DeleteOrphans(time.Time, time.Duration, map[string]struct{}) (int, error) {
	return 0, nil
}

func (muteBlobStore) PruneStaleTempFiles(time.Time, time.Duration) (int, error) {
	return 0, nil
}

func TestOccupiedBytesBackfillUsesBodyAndAttachmentsWithoutEML(t *testing.T) {
	db := openStorageJobDB(t)
	owner := models.User{Email: "backfill@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	msg := storageJobMessage("no-eml", owner.ID, false)
	msg.TextContent = "ab"
	msg.HTMLContent = "cd"
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	att := models.MessageAttachment{
		ID:        "00000000-0000-0000-0000-000000000901",
		MessageID: msg.ID,
		Sequence:  1,
		SizeBytes: 10,
		SHA256:    strings.Repeat("a", 64),
	}
	if err := db.Create(&att).Error; err != nil {
		t.Fatal(err)
	}

	updated, err := RunOccupiedBytesBackfill(db, nil, time.Now(), 0)
	if err != nil {
		t.Fatal(err)
	}
	if updated != 1 {
		t.Fatalf("updated = %d, want 1", updated)
	}

	var reloaded models.Message
	if err := db.First(&reloaded, "id = ?", msg.ID).Error; err != nil {
		t.Fatal(err)
	}
	if !reloaded.OccupiedBytesReady {
		t.Fatal("expected occupied_bytes_ready")
	}
	if reloaded.OccupiedBytes != 14 {
		t.Fatalf("occupied_bytes = %d, want 14", reloaded.OccupiedBytes)
	}
}

func TestOccupiedBytesBackfillSkipsWhenReaderFails(t *testing.T) {
	db := openStorageJobDB(t)
	owner := models.User{Email: "reader-fail@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	msg := storageJobMessage("eml-missing", owner.ID, false)
	msg.RawStorageKey = "eml/missing.eml"
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}

	store := &recordingBlobStore{errs: map[string]error{"eml/missing.eml": errors.New("stat failed")}}
	updated, err := RunOccupiedBytesBackfill(db, store, time.Now(), 10)
	if err != nil {
		t.Fatal(err)
	}
	if updated != 0 {
		t.Fatalf("updated = %d, want 0", updated)
	}
	var reloaded models.Message
	if err := db.First(&reloaded, "id = ?", msg.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.OccupiedBytesReady {
		t.Fatal("reader failure must leave occupied_bytes_ready=false")
	}
}

func TestOccupiedBytesBackfillUsesRawLength(t *testing.T) {
	db := openStorageJobDB(t)
	owner := models.User{Email: "reader-ok@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	raw := []byte("raw-eml-bytes")
	msg := storageJobMessage("eml-ok", owner.ID, false)
	msg.RawStorageKey = "eml/ok.eml"
	msg.TextContent = "ignored"
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.MessageAttachment{
		ID:        "00000000-0000-0000-0000-000000000902",
		MessageID: msg.ID,
		Sequence:  1,
		SizeBytes: 99,
		SHA256:    strings.Repeat("b", 64),
	}).Error; err != nil {
		t.Fatal(err)
	}

	store := &recordingBlobStore{files: map[string][]byte{"eml/ok.eml": raw}}
	updated, err := RunOccupiedBytesBackfill(db, store, time.Now(), 10)
	if err != nil {
		t.Fatal(err)
	}
	if updated != 1 {
		t.Fatalf("updated = %d, want 1", updated)
	}
	var reloaded models.Message
	if err := db.First(&reloaded, "id = ?", msg.ID).Error; err != nil {
		t.Fatal(err)
	}
	if !reloaded.OccupiedBytesReady {
		t.Fatal("expected occupied_bytes_ready")
	}
	if reloaded.OccupiedBytes != int64(len(raw)) {
		t.Fatalf("occupied_bytes = %d, want %d", reloaded.OccupiedBytes, len(raw))
	}
}

func TestOccupiedBytesBackfillSkipsKeyedRowsWithoutReader(t *testing.T) {
	db := openStorageJobDB(t)
	owner := models.User{Email: "no-reader@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	msg := storageJobMessage("eml-mute", owner.ID, false)
	msg.RawStorageKey = "eml/mute.eml"
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}

	updated, err := RunOccupiedBytesBackfill(db, muteBlobStore{}, time.Now(), 10)
	if err != nil {
		t.Fatal(err)
	}
	if updated != 0 {
		t.Fatalf("updated = %d, want 0", updated)
	}
	var reloaded models.Message
	if err := db.First(&reloaded, "id = ?", msg.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.OccupiedBytesReady {
		t.Fatal("store without BlobReader must skip keyed rows")
	}
}

func TestStorageWarnInsertsWhenReadyAndOverPercent(t *testing.T) {
	db := openStorageJobDB(t)
	now := time.Date(2026, 4, 2, 12, 0, 0, 0, time.Local)
	plan := models.Plan{Code: models.PlanCodeFree, Name: "Free", IsActive: true, QuotaJSON: `{"storage_bytes":100}`}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	owner := models.User{Email: "warn@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true, PlanID: &plan.ID}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.SystemQuotaSettings{ID: 1, StorageWarnPercent: 80}).Error; err != nil {
		t.Fatal(err)
	}
	msg := storageJobMessage("ready-over", owner.ID, true)
	msg.OccupiedBytes = 80
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}

	if err := RunStorageWarnNotifications(db, now); err != nil {
		t.Fatal(err)
	}
	var notes []models.Notification
	if err := db.Where("user_id = ? AND type = ?", owner.ID, storageWarnNotificationType).Find(&notes).Error; err != nil {
		t.Fatal(err)
	}
	if len(notes) != 1 {
		t.Fatalf("notifications = %d, want 1", len(notes))
	}
	if notes[0].Message != "存储已超过 80%" {
		t.Fatalf("message = %q", notes[0].Message)
	}
	if notes[0].Read {
		t.Fatal("new STORAGE_WARN should be unread")
	}
}

func TestStorageWarnSkipsPendingAccounting(t *testing.T) {
	db := openStorageJobDB(t)
	now := time.Date(2026, 4, 2, 12, 0, 0, 0, time.Local)
	plan := models.Plan{Code: models.PlanCodeFree, Name: "Free", IsActive: true, QuotaJSON: `{"storage_bytes":100}`}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	owner := models.User{Email: "pending-warn@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true, PlanID: &plan.ID}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.SystemQuotaSettings{ID: 1, StorageWarnPercent: 80}).Error; err != nil {
		t.Fatal(err)
	}
	msg := storageJobMessage("pending-over", owner.ID, false)
	msg.OccupiedBytes = 90
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}

	if err := RunStorageWarnNotifications(db, now); err != nil {
		t.Fatal(err)
	}
	var count int64
	if err := db.Model(&models.Notification{}).Where("user_id = ? AND type = ?", owner.ID, storageWarnNotificationType).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("pending accounting inserted %d STORAGE_WARN rows", count)
	}
}

func TestStorageWarnDoesNotRepeatWithin24h(t *testing.T) {
	db := openStorageJobDB(t)
	now := time.Date(2026, 4, 2, 12, 0, 0, 0, time.Local)
	plan := models.Plan{Code: models.PlanCodeFree, Name: "Free", IsActive: true, QuotaJSON: `{"storage_bytes":100}`}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	owner := models.User{Email: "repeat-warn@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true, PlanID: &plan.ID}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.SystemQuotaSettings{
		ID:                 1,
		StorageWarnPercent: 80,
		StorageWarnMessage: "已用超 {percent}% 请清理",
	}).Error; err != nil {
		t.Fatal(err)
	}
	msg := storageJobMessage("ready-repeat", owner.ID, true)
	msg.OccupiedBytes = 95
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	existing := models.Notification{
		UserID:    &owner.ID,
		Type:      storageWarnNotificationType,
		Message:   "old",
		Read:      true,
		CreatedAt: now.Add(-time.Hour),
	}
	if err := db.Create(&existing).Error; err != nil {
		t.Fatal(err)
	}

	if err := RunStorageWarnNotifications(db, now); err != nil {
		t.Fatal(err)
	}
	var count int64
	if err := db.Model(&models.Notification{}).Where("user_id = ? AND type = ?", owner.ID, storageWarnNotificationType).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("notifications = %d, want 1 (24h cooldown includes read)", count)
	}
}
