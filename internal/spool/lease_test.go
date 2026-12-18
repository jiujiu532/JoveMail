package spool

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"jovemail/internal/events"
	"jovemail/internal/models"

	"github.com/glebarez/sqlite"
	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

const sampleEML = "From: sender@example.test\r\nSubject: hello\r\nMIME-Version: 1.0\r\n" +
	"Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nbody\r\n" +
	"--b\r\nContent-Type: text/plain; name=a.txt\r\nContent-Disposition: attachment; filename=a.txt\r\n\r\nfile\r\n--b--\r\n"

type memoryMail struct {
	beforeRead  func() error
	beforeWrite func()
	writes      map[string]int
}

func (m *memoryMail) Read(string) ([]byte, error) {
	if m.beforeRead != nil {
		if err := m.beforeRead(); err != nil {
			return nil, err
		}
	}
	return []byte(sampleEML), nil
}

func (m *memoryMail) StoreAttachment(id string, _ int, filename string, _ []byte) (string, error) {
	if m.beforeWrite != nil {
		m.beforeWrite()
	}
	key := id + "/" + filename
	m.writes[key]++
	return key, nil
}

func seedRecipient(t *testing.T, db *gorm.DB, item *models.InboundSpoolItem) {
	t.Helper()
	if err := db.AutoMigrate(&models.DeliveryEvidence{}); err != nil {
		t.Fatal(err)
	}
	owner := models.User{Email: "owner@example.test", Role: models.UserRoleUser, Enabled: true}
	d := models.Domain{Domain: "example.test", Mode: models.DomainModePublic, Active: true, MXVerified: true}
	box := models.Mailbox{Email: item.Recipient, LocalPart: "demo", Host: d.Domain}
	if !item.CreatedAt.IsZero() {
		box.CreatedAt = item.CreatedAt.Add(-time.Hour)
	}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	box.OwnerID, box.DomainID = owner.ID, d.ID
	if err := db.Create(&box).Error; err != nil {
		t.Fatal(err)
	}
	item.OwnerID, item.DomainID, item.MailboxID = &owner.ID, &d.ID, &box.ID
}

func queuedMessage(t *testing.T) (*Processor, *memoryMail, models.InboundSpoolItem, <-chan events.MessageEvent) {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	pool, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	pool.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = pool.Close() })
	if err := db.AutoMigrate(&models.InboundSpoolItem{}, &models.Message{}, &models.MessageAttachment{}, &models.MessageDailyStat{}, &models.ExtractorRule{}, &models.ExtractionResult{}); err != nil {
		t.Fatal(err)
	}
	item := models.InboundSpoolItem{
		MessageID: uuid.NewString(), Recipient: "demo@example.test", RawStorageKey: "eml/demo.eml",
		Status: models.SpoolStatusPending, CreatedAt: time.Now().UTC().Add(-20 * time.Minute),
	}
	seedRecipient(t, db, &item)
	if err := db.Create(&item).Error; err != nil {
		t.Fatal(err)
	}
	hub := events.NewHub()
	notices, cancel := hub.Subscribe(item.Recipient)
	t.Cleanup(cancel)
	store := &memoryMail{writes: make(map[string]int)}
	return &Processor{DB: db, Store: store, Hub: hub, Retention: time.Hour, WorkerID: "worker"}, store, item, notices
}

func requireNoDelivery(t *testing.T, db *gorm.DB, notices <-chan events.MessageEvent) {
	t.Helper()
	for _, model := range []any{&models.Message{}, &models.MessageAttachment{}, &models.MessageDailyStat{}, &models.DeliveryEvidence{}, &models.ExtractionResult{}} {
		var count int64
		if err := db.Model(model).Count(&count).Error; err != nil || count != 0 {
			t.Errorf("%T count = %d, want 0, err = %v", model, count, err)
		}
	}
	if len(notices) != 0 {
		t.Errorf("published %d events without a committed delivery", len(notices))
	}
}

// 在业务回调成功后拦截真正的 Commit，保留底层事务的回滚行为。
type rejectCommit struct {
	gorm.Tx
	cause error
}

func (r rejectCommit) Commit() error { return r.cause }

func TestProcessOneCommitFailurePublishesNothing(t *testing.T) {
	p, _, item, notices := queuedMessage(t)
	commitErr := errors.New("simulated commit failure")
	p.EnqueueWebhook = func(tx *gorm.DB, msg models.Message) error {
		var count int64
		if err := tx.Model(&models.MessageAttachment{}).Where("message_id = ?", msg.ID).Count(&count).Error; err != nil || count != 1 {
			t.Fatalf("attachment not visible inside webhook transaction: count = %d, err = %v", count, err)
		}
		tx.Statement.ConnPool = &rejectCommit{Tx: tx.Statement.ConnPool.(gorm.Tx), cause: commitErr}
		return nil
	}
	if ok, err := p.ProcessOne(t.Context()); !ok || !errors.Is(err, commitErr) {
		t.Fatalf("expected commit failure after claim, got %t, %v", ok, err)
	}
	requireNoDelivery(t, p.DB, notices)
	var retry models.InboundSpoolItem
	if err := p.DB.First(&retry, item.ID).Error; err != nil {
		t.Fatal(err)
	}
	if retry.Status != models.SpoolStatusPending || retry.NextAttemptAt == nil || retry.AttemptCount != 1 || retry.LockedAt != nil || retry.LockedBy != "" || retry.RawStorageKey != item.RawStorageKey {
		t.Fatalf("failed commit did not leave a retryable job: %+v", retry)
	}

	// 模拟独立 Worker 到期重试。HTTP 进程的 Hub 没有提示，但提交后首次读库即可见。
	p.DB.NowFunc = func() time.Time { return retry.NextAttemptAt.Add(time.Second) }
	worker := &Processor{DB: p.DB, Store: p.Store, Hub: events.NewHub(), WorkerID: "separate"}
	if ok, err := worker.ProcessOne(t.Context()); !ok || err != nil {
		t.Fatalf("retry after commit failure: ok = %t, err = %v", ok, err)
	}
	var msg models.Message
	if err := p.DB.First(&msg, "id = ?", item.MessageID).Error; err != nil {
		t.Fatal(err)
	}
	if len(notices) != 0 || msg.AcceptedAt == nil || !msg.AcceptedAt.Equal(item.CreatedAt) {
		t.Fatalf("independent delivery: local events = %d, accepted = %v, want %v", len(notices), msg.AcceptedAt, item.CreatedAt)
	}
}

func TestProcessOneLateWorkerCannotOverwriteReclaim(t *testing.T) {
	for _, outcome := range []string{"new success", "new failure", "old failure"} {
		t.Run(outcome, func(t *testing.T) {
			p, old, item, notices := queuedMessage(t)
			// 通过存储回调模拟挂起，另一处理器复用同名 Worker，真实重领过期租约。
			reclaim := func() {
				if err := p.DB.Model(&item).Update("locked_at", time.Now().UTC().Add(-3*time.Minute)).Error; err != nil {
					t.Fatal(err)
				}
				fresh := &memoryMail{writes: old.writes}
				if outcome == "new failure" {
					fresh.beforeRead = func() error { return errors.New("new read failed") }
				}
				next := &Processor{DB: p.DB, Store: fresh, Hub: p.Hub, WorkerID: p.WorkerID}
				if ok, err := next.ProcessOne(t.Context()); !ok || (err != nil) != (outcome == "new failure") {
					t.Fatalf("reclaim: ok = %t, err = %v", ok, err)
				}
			}
			if outcome == "old failure" {
				old.beforeRead = func() error {
					reclaim()
					return errors.New("old read failed")
				}
			} else {
				old.beforeWrite = reclaim
			}
			if _, err := p.ProcessOne(t.Context()); err == nil {
				t.Error("old claim reported success")
			}
			var final models.InboundSpoolItem
			if err := p.DB.First(&final, item.ID).Error; err != nil {
				t.Fatal(err)
			}
			if final.AttemptCount != 2 || !final.CreatedAt.Equal(item.CreatedAt) {
				t.Errorf("old worker replaced claim: attempts = %d, want 2, created = %v", final.AttemptCount, final.CreatedAt)
			}
			if outcome == "new failure" {
				requireNoDelivery(t, p.DB, notices)
				if final.Status != models.SpoolStatusPending || final.NextAttemptAt == nil || !strings.Contains(final.LastError, "new read failed") {
					t.Errorf("new worker retry lost: status = %s, next = %v", final.Status, final.NextAttemptAt)
				}
				return
			}
			if final.Status != models.SpoolStatusCompleted || final.NextAttemptAt != nil || final.LastError != "" || len(notices) != 1 {
				t.Errorf("new completion overwritten: status = %s, notices = %d", final.Status, len(notices))
			}
			var att models.MessageAttachment
			if err := p.DB.First(&att, "message_id = ?", item.MessageID).Error; err != nil || old.writes[att.StorageKey] != 1 {
				t.Errorf("committed attachment writes = %d, want 1, err = %v", old.writes[att.StorageKey], err)
			}
		})
	}
}

func TestProcessOneCannotFailNewAttemptBySameWorker(t *testing.T) {
	p, store, item, notices := queuedMessage(t)
	store.beforeRead = func() error {
		// 旧读取返回时，新领取仍在处理，状态和 Worker 名称都相同。
		if err := p.DB.Model(&item).Updates(map[string]any{
			"attempt_count": 2, "locked_at": time.Now().UTC(),
		}).Error; err != nil {
			t.Fatal(err)
		}
		return errors.New("late failure")
	}
	if _, err := p.ProcessOne(t.Context()); !errors.Is(err, errClaimLost) {
		t.Fatalf("late failure did not report lease loss: %v", err)
	}
	requireNoDelivery(t, p.DB, notices)
	var current models.InboundSpoolItem
	if err := p.DB.First(&current, item.ID).Error; err != nil {
		t.Fatal(err)
	}
	if current.Status != models.SpoolStatusProcessing || current.AttemptCount != 2 || current.LockedBy != p.WorkerID || current.LastError != "" {
		t.Fatalf("new claim overwritten: %+v", current)
	}
}

func TestProcessOneExpiredWorkerCannotFinishWithoutReclaim(t *testing.T) {
	p, store, item, notices := queuedMessage(t)
	now := time.Now().UTC()
	p.DB.NowFunc = func() time.Time { return now }
	store.beforeWrite = func() { now = now.Add(3 * time.Minute) }
	if _, err := p.ProcessOne(t.Context()); err == nil {
		t.Error("expired claim reported success")
	}
	requireNoDelivery(t, p.DB, notices)
	var stale models.InboundSpoolItem
	if err := p.DB.First(&stale, item.ID).Error; err != nil || stale.Status != models.SpoolStatusProcessing || stale.LockedAt == nil {
		t.Fatalf("expired worker changed state to %s, err = %v", stale.Status, err)
	}
	store.beforeWrite = nil
	if ok, err := p.ProcessOne(t.Context()); !ok || err != nil || len(notices) != 1 {
		t.Fatalf("fresh claim: ok = %t, events = %d, err = %v", ok, len(notices), err)
	}
}

func TestProcessOneDoesNotInferMissingAcceptanceTime(t *testing.T) {
	p, _, item, _ := queuedMessage(t)
	if err := p.DB.Model(&item).UpdateColumn("created_at", nil).Error; err != nil {
		t.Fatal(err)
	}
	if ok, err := p.ProcessOne(t.Context()); !ok || err != nil {
		t.Fatalf("materialize: ok = %t, err = %v", ok, err)
	}
	var msg models.Message
	if err := p.DB.First(&msg, "id = ?", item.MessageID).Error; err != nil {
		t.Fatal(err)
	}
	if msg.AcceptedAt != nil || msg.CreatedAt.IsZero() || msg.ExpiresAt.IsZero() {
		t.Fatalf("missing evidence: accepted = %v, created = %v, expires = %v", msg.AcceptedAt, msg.CreatedAt, msg.ExpiresAt)
	}
}

func TestProcessOneRestoresAcceptanceTime(t *testing.T) {
	p, _, item, notices := queuedMessage(t)
	if ok, err := p.ProcessOne(t.Context()); !ok || err != nil {
		t.Fatalf("materialize: ok = %t, err = %v", ok, err)
	}
	var msg models.Message
	if err := p.DB.First(&msg, "id = ?", item.MessageID).Error; err != nil {
		t.Fatal(err)
	}
	if msg.AcceptedAt == nil || !msg.AcceptedAt.Equal(item.CreatedAt) || !msg.CreatedAt.After(item.CreatedAt) || !msg.ExpiresAt.Equal(item.CreatedAt.Add(p.Retention)) {
		t.Fatalf("accepted = %v, queued = %v, materialized = %v, expiry = %v", msg.AcceptedAt, item.CreatedAt, msg.CreatedAt, msg.ExpiresAt)
	}
	raw, err := json.Marshal(msg)
	if err != nil || strings.Contains(string(raw), "accepted_at") || strings.Contains(string(raw), "AcceptedAt") {
		t.Fatalf("unexpected acceptance time in JSON or marshal error: %v", err)
	}
	if len(notices) != 1 || (<-notices).ID != msg.ID {
		t.Fatal("expected a single notice for the committed message")
	}
}
