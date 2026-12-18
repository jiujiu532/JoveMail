package jobs

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"jovemail/internal/models"

	"gorm.io/gorm"
)

func TestRunCleanupContinuesAfterIndependentFailures(t *testing.T) {
	db := openBlobCleanupDB(t)
	now := time.Now()
	pendingErr := errors.New("pending cleanup failed")
	auditErr := errors.New("audit cleanup failed")
	if err := db.Callback().Delete().Before("gorm:delete").Register("test:cleanup_failures", func(tx *gorm.DB) {
		switch tx.Statement.Table {
		case "domains":
			tx.AddError(pendingErr)
		case "audit_logs":
			tx.AddError(auditErr)
		}
	}); err != nil {
		t.Fatal(err)
	}
	expired := models.Message{ID: "expired", Recipient: "a@example.test", ExpiresAt: now.Add(-time.Hour)}
	fresh := models.Message{ID: "fresh", Recipient: "b@example.test", ExpiresAt: now.Add(time.Hour), TextContent: "hello"}
	if err := db.Create(&[]models.Message{expired, fresh}).Error; err != nil {
		t.Fatal(err)
	}
	err := RunCleanup(db, now)
	if !errors.Is(err, pendingErr) || !errors.Is(err, auditErr) || !strings.Contains(err.Error(), "pending_domains") || !strings.Contains(err.Error(), "audit_logs") {
		t.Fatalf("expected both named failures, got %v", err)
	}
	var remaining []models.Message
	if err := db.Unscoped().Find(&remaining).Error; err != nil {
		t.Fatal(err)
	}
	if len(remaining) != 1 || remaining[0].ID != fresh.ID || !remaining[0].OccupiedBytesReady || remaining[0].OccupiedBytes != 5 {
		t.Fatal("expected message expiration and later accounting to both run")
	}
}

func TestScheduledBackfillResumesAndRetriesRepairedRows(t *testing.T) {
	db := openStorageJobDB(t)
	store := &recordingBlobStore{files: map[string][]byte{"c": []byte("third")}}
	now := time.Now()
	for _, id := range []string{"a", "b", "c"} {
		msg := storageJobMessage(id, 1, false)
		msg.CreatedAt, msg.RawStorageKey = now, id
		if err := db.Create(&msg).Error; err != nil {
			t.Fatal(err)
		}
	}
	var cursor backfillCursor
	if n, err := backfillOccupiedBytes(db, store, 1, &cursor); err != nil || n != 0 || cursor.id != "b" {
		t.Fatalf("first tick updated=%d cursor=%s err=%v", n, cursor.id, err)
	}
	store.files["a"] = []byte("repaired")
	if n, err := backfillOccupiedBytes(db, store, 1, &cursor); err != nil || n != 1 || cursor.id != "c" {
		t.Fatalf("next tick updated=%d cursor=%s err=%v", n, cursor.id, err)
	}
	if _, err := backfillOccupiedBytes(db, store, 1, &cursor); err != nil || cursor.id != "" {
		t.Fatalf("expected cursor reset after last row, got %s, %v", cursor.id, err)
	}
	if n, err := backfillOccupiedBytes(db, store, 1, &cursor); err != nil || n != 1 || cursor.id != "a" {
		t.Fatalf("expected retry of repaired file, got %d, %s, %v", n, cursor.id, err)
	}
}

func TestOccupiedBytesBackfillAdvancesPastUnreadableBatch(t *testing.T) {
	db := openStorageJobDB(t)
	now := time.Now()
	// 所有记录同一时间，下一页必须用 ID 区分。前 200 封有文件键，但文件都不可读。
	messages := make([]models.Message, 201)
	for i := range messages {
		id := fmt.Sprintf("mail-%03d", i)
		messages[i] = storageJobMessage(id, 1, false)
		messages[i].CreatedAt = now
		messages[i].RawStorageKey = id
		messages[i].TextContent = "must not substitute for missing raw mail"
	}
	if err := db.CreateInBatches(messages, 20).Error; err != nil {
		t.Fatal(err)
	}
	store := &recordingBlobStore{files: map[string][]byte{"mail-200": []byte("readable")}}
	updated, err := RunOccupiedBytesBackfill(db, store, now, 0)
	if err != nil || updated != 1 {
		t.Fatalf("updated = %d, err = %v, want the 201st row", updated, err)
	}
	var ready []models.Message
	if err := db.Where("occupied_bytes_ready = ?", true).Find(&ready).Error; err != nil {
		t.Fatal(err)
	}
	if len(ready) != 1 || ready[0].ID != "mail-200" || ready[0].OccupiedBytes != 8 {
		t.Fatal("only the readable raw message should be accounted for")
	}
	store.files["mail-000"] = []byte("recovered")
	store.files["mail-001"] = []byte("recovered")
	updated, err = RunOccupiedBytesBackfill(db, store, now, 1)
	if err != nil || updated != 1 {
		t.Fatalf("retry with batch=1 updated = %d, err = %v", updated, err)
	}
	var first models.Message
	if err := db.First(&first, "id = ?", "mail-000").Error; err != nil || !first.OccupiedBytesReady || first.OccupiedBytes != 9 {
		t.Fatalf("oldest repaired file not accounted for: %v", err)
	}
}
