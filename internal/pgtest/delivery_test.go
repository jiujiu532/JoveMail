package pgtest

import (
	"errors"
	"fmt"
	"io/fs"
	"strings"
	"sync"
	"testing"
	"time"

	"jovemail/internal/batchreview"
	"jovemail/internal/config"
	"jovemail/internal/domain"
	"jovemail/internal/jobs"
	"jovemail/internal/mailstore"
	"jovemail/internal/models"
	"jovemail/internal/smtp"
	"jovemail/internal/spool"

	gosmtp "github.com/emersion/go-smtp"
	"gorm.io/gorm"
)

type deliveryFixture struct {
	db    *gorm.DB
	store *mailstore.Store
	now   time.Time
	boxes []models.Mailbox
}

func newDelivery(t *testing.T, names ...string) *deliveryFixture {
	t.Helper()
	store, err := mailstore.New(t.TempDir())
	requirePG(t, err)
	f := &deliveryFixture{store: store, now: time.Now().UTC().Truncate(time.Second)}
	f.db = openPostgres(t).Session(&gorm.Session{NowFunc: func() time.Time { return f.now }})
	d := models.Domain{Domain: "delivery.test", Mode: models.DomainModePublic, Active: true, MXVerified: true, PoolMembership: models.PoolMembershipIn}
	requirePG(t, f.db.Create(&d).Error)
	for _, name := range names {
		u := models.User{Email: name + "@example.test", Role: models.UserRoleUser, Enabled: true}
		requirePG(t, f.db.Create(&u).Error)
		box := models.Mailbox{OwnerID: u.ID, DomainID: d.ID, Host: d.Domain, LocalPart: name, Email: name + "@" + d.Domain}
		requirePG(t, f.db.Create(&box).Error)
		f.boxes = append(f.boxes, box)
	}
	return f
}

func (f *deliveryFixture) deliver(t *testing.T, subject string, boxes ...models.Mailbox) error {
	t.Helper()
	backend := smtpserver.Backend{Service: smtpserver.Service{
		DB: f.db, Resolver: domain.Resolver{DB: f.db}, MailStore: f.store,
		Config: config.Config{MaxMessageBytes: 4096, MessageRetention: 24 * time.Hour},
	}}
	session, err := backend.NewSession(nil)
	requirePG(t, err)
	requirePG(t, session.Mail("sender@example.test", nil))
	for _, box := range boxes {
		requirePG(t, session.Rcpt(box.Email, nil))
	}
	raw := fmt.Sprintf("From: sender@example.test\r\nSubject: %s\r\nMessage-ID: <%s@example.test>\r\n", subject, subject) +
		"MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=parts\r\n\r\n" +
		"--parts\r\nContent-Type: text/plain\r\n\r\nbody\r\n" +
		"--parts\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=report.tmp\r\n\r\nreport\r\n--parts--\r\n"
	return session.Data(strings.NewReader(raw))
}

func (f *deliveryFixture) process(t *testing.T, count int) {
	t.Helper()
	worker := spool.Processor{DB: f.db, Store: f.store}
	for i := range count {
		ok, err := worker.ProcessOne(t.Context())
		requirePG(t, err)
		if !ok {
			t.Fatalf("spool empty after %d of %d deliveries", i, count)
		}
	}
}

// PG04 在队列写入后模拟接收证据写失败，随后重投并让多个处理器竞争同一批作业。
func TestPostgresSMTPMultiRecipientWorkers(t *testing.T) {
	f := newDelivery(t, "alpha", "beta")
	injected := false
	requirePG(t, f.db.Callback().Create().After("gorm:create").Register("pgtest:reject_evidence_once", func(tx *gorm.DB) {
		if tx.Statement.Table == "delivery_evidences" && !injected {
			injected = true
			tx.AddError(errors.New("injected evidence failure"))
		}
	}))
	var smtpErr *gosmtp.SMTPError
	if err := f.deliver(t, "P-04", f.boxes...); !injected || !errors.As(err, &smtpErr) || smtpErr.Code != 451 {
		t.Fatalf("expected 451 on evidence failure, injected=%v err=%v", injected, err)
	}
	for _, model := range []any{&models.InboundSpoolItem{}, &models.DeliveryEvidence{}, &models.Message{}} {
		var n int64
		requirePG(t, f.db.Model(model).Count(&n).Error)
		if n != 0 {
			t.Fatalf("rollback left %d rows in %T", n, model)
		}
	}
	requirePG(t, f.deliver(t, "P-04", f.boxes...))
	var items []models.InboundSpoolItem
	requirePG(t, f.db.Order("recipient").Find(&items).Error)
	if len(items) != len(f.boxes) {
		t.Fatalf("queued %d deliveries", len(items))
	}
	for i, item := range items {
		var evidence models.DeliveryEvidence
		requirePG(t, f.db.Where("message_id = ?", item.MessageID).First(&evidence).Error)
		box := f.boxes[i]
		if item.Status != models.SpoolStatusPending || item.Recipient != box.Email || !item.CreatedAt.Equal(f.now) ||
			evidence.OwnerID != box.OwnerID || evidence.MailboxID != box.ID || !evidence.AcceptedAt.Equal(f.now) {
			t.Fatalf("incorrect acceptance for %s", box.Email)
		}
	}
	f.now = f.now.Add(time.Minute)
	const workerCount = 4
	var ready, workers sync.WaitGroup
	ready.Add(workerCount)
	for i := range workerCount {
		workers.Go(func() {
			p := spool.Processor{DB: f.db, Store: f.store, WorkerID: fmt.Sprintf("worker-%d", i)}
			ready.Done()
			ready.Wait()
			for range items {
				ok, err := p.ProcessOne(t.Context())
				if err != nil {
					t.Errorf("%s: %v", p.WorkerID, err)
					return
				}
				if !ok {
					return
				}
			}
		})
	}
	workers.Wait()
	var messages []models.Message
	requirePG(t, f.db.Order("recipient").Find(&messages).Error)
	if len(messages) != len(items) {
		t.Fatalf("materialized %d messages for %d recipients", len(messages), len(items))
	}
	for i, msg := range messages {
		box, item := f.boxes[i], items[i]
		var done models.InboundSpoolItem
		requirePG(t, f.db.First(&done, item.ID).Error)
		if done.Status != models.SpoolStatusCompleted || done.AttemptCount != 1 || done.LockedAt != nil || done.LockedBy != "" {
			t.Fatalf("spool %d status=%s attempts=%d lock=%q", item.ID, done.Status, done.AttemptCount, done.LockedBy)
		}
		if msg.ID != item.MessageID || msg.Recipient != box.Email || msg.OwnerID == nil || *msg.OwnerID != box.OwnerID ||
			msg.MailboxID == nil || *msg.MailboxID != box.ID || msg.AcceptedAt == nil || !msg.AcceptedAt.Equal(item.CreatedAt) || msg.RawStorageKey != item.RawStorageKey {
			t.Fatalf("wrong delivery identity or arrival time for %s", box.Email)
		}
	}
}

// PG05 旧箱还有一封在途信，清理后同一用户用相同地址重建。
func TestPostgresMailboxExpiryAndRecreation(t *testing.T) {
	f := newDelivery(t, "old", "other")
	old, other := f.boxes[0], f.boxes[1]
	requirePG(t, f.deliver(t, "original", old, other))
	f.process(t, 2)
	var original models.Message
	requirePG(t, f.db.Where("mailbox_id = ?", old.ID).First(&original).Error)
	var attachment models.MessageAttachment
	requirePG(t, f.db.Where("message_id = ?", original.ID).First(&attachment).Error)
	for _, key := range []string{original.RawStorageKey, attachment.StorageKey} {
		_, err := f.store.Read(key)
		requirePG(t, err)
	}
	requirePG(t, f.deliver(t, "queued", old))
	f.now = f.now.Add(time.Minute)
	requirePG(t, f.db.Model(&old).Update("expires_at", f.now).Error)
	requirePG(t, jobs.RunExpiredMailboxCleanup(f.db, f.now, f.store))
	for _, key := range []string{original.RawStorageKey, attachment.StorageKey} {
		if _, err := f.store.Read(key); !errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("expected expired blob %s to be removed, got %v", key, err)
		}
	}
	fresh := models.Mailbox{OwnerID: old.OwnerID, DomainID: old.DomainID, Host: old.Host, LocalPart: old.LocalPart, Email: old.Email}
	requirePG(t, f.db.Create(&fresh).Error)
	if fresh.ID == old.ID {
		t.Fatal("mailbox identity reused")
	}
	f.process(t, 1)
	requirePG(t, f.deliver(t, "fresh", fresh))
	f.process(t, 1)
	requirePG(t, jobs.RunExpiredMailboxCleanup(f.db, f.now, f.store))
	var messages []models.Message
	requirePG(t, f.db.Unscoped().Find(&messages).Error)
	want := map[uint]string{fresh.ID: "fresh", other.ID: "original"}
	for _, msg := range messages {
		if msg.MailboxID == nil || want[*msg.MailboxID] != msg.Subject {
			t.Fatalf("unexpected message after address reuse: %s", msg.ID)
		}
		var kept models.MessageAttachment
		requirePG(t, f.db.Where("message_id = ?", msg.ID).First(&kept).Error)
		for _, key := range []string{msg.RawStorageKey, kept.StorageKey} {
			_, err := f.store.Read(key)
			requirePG(t, err)
		}
		delete(want, *msg.MailboxID)
	}
	if len(want) != 0 {
		t.Fatalf("missing messages: %v", want)
	}
}

// PG11 两个任务可独立使用同一封截止前到站的信，主动终止的第三个任务不能恢复。
func TestPostgresBatchReviewStopAndRecovery(t *testing.T) {
	f := newDelivery(t, "review")
	box := f.boxes[0]
	svc := batchreview.Service{DB: f.db, Grace: time.Minute}
	deadline := f.now.Add(time.Minute)
	var tasks [3]uint
	for i := range tasks {
		id, err := svc.Create(box.OwnerID, batchreview.CreateInput{
			Name: fmt.Sprintf("review-%d", i), Mode: "precise", DurationMinutes: 1,
			Targets: []batchreview.TargetInput{{Email: box.Email, Expected: "P-11"}},
		}, f.now)
		requirePG(t, err)
		requirePG(t, svc.Start(box.OwnerID, id, batchreview.StartInput{}, f.now))
		tasks[i] = id
	}
	f.now = deadline.Add(-time.Second)
	requirePG(t, f.deliver(t, "P-11", box))
	stopped, err := svc.Detail(box.OwnerID, tasks[2], f.now, false)
	requirePG(t, err)
	if len(stopped.Rounds) != 1 {
		t.Fatal("missing active round")
	}
	requirePG(t, svc.Stop(box.OwnerID, tasks[2], stopped.Rounds[0].ID, f.now.Add(time.Millisecond)))
	f.now = deadline
	requirePG(t, svc.Refresh(box.OwnerID, tasks[0], f.now))
	pending, err := svc.Detail(box.OwnerID, tasks[0], f.now, false)
	requirePG(t, err)
	if pending.Status != "checking" || pending.Confirmed != 0 {
		t.Fatalf("queued at deadline: status=%s confirmed=%d", pending.Status, pending.Confirmed)
	}
	f.now = deadline.Add(time.Second)
	f.process(t, 1)
	recovered := batchreview.Service{DB: f.db.Session(&gorm.Session{})}
	for _, id := range tasks {
		requirePG(t, recovered.Refresh(box.OwnerID, id, f.now))
		requirePG(t, recovered.Refresh(box.OwnerID, id, f.now.Add(time.Minute)))
		status, target, count := "completed", "confirmed", 1
		if id == tasks[2] {
			status, target, count = "stopped", "stopped", 0
		}
		for _, delegated := range []bool{false, true} {
			result, err := recovered.Detail(box.OwnerID, id, f.now.Add(time.Minute), delegated)
			requirePG(t, err)
			if result.Status != status || result.Confirmed != count || len(result.Rounds) != 1 || !result.Rounds[0].Deadline.Equal(deadline) ||
				len(result.Targets) != 1 || result.Targets[0].Status != target || result.Targets[0].OriginalStatus != target || result.Targets[0].MessageAvailable != (count == 1) {
				t.Fatalf("task %d delegated=%v status=%s confirmed=%d targets=%v", id, delegated, result.Status, result.Confirmed, result.Targets)
			}
		}
	}
}
