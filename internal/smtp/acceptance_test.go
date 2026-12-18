package smtpserver

import (
	"errors"
	"strings"
	"testing"
	"time"

	"jovemail/internal/config"
	"jovemail/internal/events"
	"jovemail/internal/models"
	"jovemail/internal/spool"

	gosmtp "github.com/emersion/go-smtp"
	"gorm.io/gorm"
)

type batchStore struct {
	raw          map[string][]byte
	failSecond   bool
	lastWrite    time.Time
	beforeSecond func()
}

func (s *batchStore) StoreEML(id string, raw []byte) (string, error) {
	if s.beforeSecond != nil && len(s.raw) == 1 {
		s.beforeSecond()
	}
	if s.failSecond && len(s.raw) == 1 {
		return "", errors.New("second EML write failed")
	}
	key := "eml/" + id
	s.raw[key] = raw
	s.lastWrite = time.Now()
	return key, nil
}

func (s *batchStore) Read(key string) ([]byte, error) {
	return s.raw[key], nil
}

func (*batchStore) StoreAttachment(string, int, string, []byte) (string, error) {
	return "", errors.New("unexpected attachment")
}

func TestDataRechecksAllRecipientsAfterStoringEML(t *testing.T) {
	session, db := newSMTPTestSession(t, config.Config{MaxMessageBytes: 4096})
	if err := db.AutoMigrate(&models.InboundSpoolItem{}); err != nil {
		t.Fatal(err)
	}
	first := session.recipients[0]
	second := models.Mailbox{Email: "other@example.test", OwnerID: first.OwnerID, DomainID: first.Domain.ID, Host: first.Domain.Domain, LocalPart: "other"}
	if err := db.Create(&second).Error; err != nil {
		t.Fatal(err)
	}
	if err := session.Rcpt(second.Email, nil); err != nil {
		t.Fatal(err)
	}
	store := &batchStore{raw: make(map[string][]byte), beforeSecond: func() {
		if err := db.Model(&second).Update("owner_id", first.OwnerID+1).Error; err != nil {
			t.Fatal(err)
		}
	}}
	session.service.MailStore = store
	var smtpErr *gosmtp.SMTPError
	if err := session.Data(strings.NewReader("From: sender@example.test\r\nSubject: batch\r\n\r\nbody")); len(store.raw) != 2 || !errors.As(err, &smtpErr) || smtpErr.Code != 451 {
		t.Fatalf("raw = %d, DATA = %v, want two writes and 451", len(store.raw), err)
	}
	var count int64
	if err := db.Model(&models.InboundSpoolItem{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("queued jobs = %d, err = %v", count, err)
	}
}

func TestDataSamplesAcceptanceAfterSpoolWrite(t *testing.T) {
	session, db := newSMTPTestSession(t, config.Config{MaxMessageBytes: 4096})
	if err := db.AutoMigrate(&models.InboundSpoolItem{}); err != nil {
		t.Fatal(err)
	}
	session.service.MailStore = &batchStore{raw: make(map[string][]byte)}
	// 模拟 INSERT 等待写锁，跨过本轮截止时间才完成。
	deadline := time.Date(2026, 12, 18, 10, 0, 0, 0, time.UTC)
	now := deadline.Add(-time.Second)
	db.NowFunc = func() time.Time { return now }
	if err := db.Callback().Create().After("gorm:create").Register("test:spool_written", func(tx *gorm.DB) {
		if tx.Statement.Table == "inbound_spool_items" {
			now = deadline.Add(time.Second)
		}
	}); err != nil {
		t.Fatal(err)
	}
	if err := session.Data(strings.NewReader("From: sender@example.test\r\nSubject: delayed\r\n\r\nbody\r\n")); err != nil {
		t.Fatal(err)
	}
	var item models.InboundSpoolItem
	if err := db.First(&item).Error; err != nil {
		t.Fatal(err)
	}
	if !item.CreatedAt.After(deadline) || !item.CreatedAt.Equal(now) {
		t.Fatalf("job accepted at %v, write finished at %v", item.CreatedAt, now)
	}
}

func TestDataAcceptsAllRecipientsOrNone(t *testing.T) {
	const raw = "From: sender@example.test\r\nSubject: Batch\r\n\r\nbody\r\n"
	for _, failure := range []string{"second EML", "second spool row", "batch acceptance time", "delivery evidence", "second synchronous message"} {
		t.Run(failure, func(t *testing.T) {
			session, db := newSMTPTestSession(t, config.Config{MaxMessageBytes: 4096, MessageRetention: time.Hour})
			if err := db.AutoMigrate(&models.InboundSpoolItem{}, &models.ExtractorRule{}, &models.ExtractionResult{}); err != nil {
				t.Fatal(err)
			}
			first := session.recipients[0]
			second := models.Mailbox{OwnerID: first.OwnerID, DomainID: first.Domain.ID, Email: "second@example.test", LocalPart: "second", Host: "example.test"}
			if err := db.Create(&second).Error; err != nil {
				t.Fatal(err)
			}
			if err := session.Rcpt(second.Email, nil); err != nil {
				t.Fatal(err)
			}
			hub := events.NewHub()
			session.service.Hub = hub
			notices, unsubscribe := hub.Subscribe(first.Parts.Recipient)
			defer unsubscribe()
			store := &batchStore{raw: make(map[string][]byte), failSecond: failure == "second EML"}
			syncDelivery := failure == "second synchronous message"
			if !syncDelivery {
				session.service.MailStore = store
			}
			if !store.failSecond {
				action := "INSERT ON inbound_spool_items"
				if syncDelivery {
					action = "INSERT ON messages"
				} else if failure == "batch acceptance time" {
					action = "UPDATE OF created_at ON inbound_spool_items"
				}
				// 仅在本用例的内存库中拒绝第二位收件人，第一行须由外层事务回滚。
				condition := "NEW.recipient = 'second@example.test'"
				if failure == "delivery evidence" {
					action = "INSERT ON delivery_evidences"
					condition = "NEW.mailbox_id = (SELECT id FROM mailboxes WHERE email = 'second@example.test')"
				}
				if err := db.Exec(`CREATE TRIGGER reject_second BEFORE ` + action + `
					WHEN ` + condition + ` BEGIN SELECT RAISE(FAIL, 'second write failed'); END`).Error; err != nil {
					t.Fatal(err)
				}
			}
			var smtpErr *gosmtp.SMTPError
			if err := session.Data(strings.NewReader(raw)); !errors.As(err, &smtpErr) || smtpErr.Code != 451 {
				t.Fatalf("DATA error = %v, want 451", err)
			}
			for _, model := range []any{&models.InboundSpoolItem{}, &models.DeliveryEvidence{}, &models.Message{}, &models.MessageDailyStat{}} {
				var count int64
				if err := db.Model(model).Count(&count).Error; err != nil || count != 0 {
					t.Fatalf("after 451: %T count = %d, want 0, err = %v", model, count, err)
				}
			}
			if len(notices) != 0 {
				t.Fatal("first recipient notified before batch commit")
			}
			if store.failSecond {
				store.failSecond = false
			} else if err := db.Exec("DROP TRIGGER reject_second").Error; err != nil {
				t.Fatal(err)
			}
			before := time.Now()
			if err := session.Data(strings.NewReader(raw)); err != nil {
				t.Fatal(err)
			}
			after := time.Now()
			var queue []models.InboundSpoolItem
			if err := db.Order("id").Find(&queue).Error; err != nil {
				t.Fatal(err)
			}
			if !syncDelivery {
				if len(queue) != 2 || queue[0].MessageID == queue[1].MessageID || len(notices) != 0 {
					t.Fatalf("queued = %d, notices = %d, want two independent jobs and no notices", len(queue), len(notices))
				}
				worker := spool.Processor{DB: db, Store: store, Hub: hub}
				for _, item := range queue {
					if item.Status != models.SpoolStatusPending || item.CreatedAt.Before(store.lastWrite) || !item.CreatedAt.Equal(queue[0].CreatedAt) {
						t.Fatalf("job %d status = %s, accepted = %s, last EML = %s", item.ID, item.Status, item.CreatedAt, store.lastWrite)
					}
					if ok, err := worker.ProcessOne(t.Context()); err != nil || !ok {
						t.Fatalf("process: ok = %v, err = %v", ok, err)
					}
				}
			} else if len(queue) != 0 {
				t.Fatalf("synchronous delivery queued %d rows", len(queue))
			}
			var messages []models.Message
			if err := db.Order("recipient").Find(&messages).Error; err != nil {
				t.Fatal(err)
			}
			if len(messages) != 2 || len(notices) != 1 {
				t.Fatalf("after retry: messages = %d, first recipient notices = %d", len(messages), len(notices))
			}
			for i, msg := range messages {
				recipient := session.recipients[i]
				if msg.Recipient != recipient.Parts.Recipient || msg.MailboxID == nil || *msg.MailboxID != *recipient.MailboxID {
					t.Fatalf("unexpected delivery %d for %s", i, msg.Recipient)
				}
				if msg.AcceptedAt == nil || msg.AcceptedAt.Before(before) || msg.AcceptedAt.After(after) || !msg.AcceptedAt.Equal(*messages[0].AcceptedAt) {
					t.Fatalf("delivery %d acceptance time = %v, want shared time of successful retry", i, msg.AcceptedAt)
				}
				if !syncDelivery && (msg.ID != queue[i].MessageID || !msg.AcceptedAt.Equal(queue[i].CreatedAt) || msg.RawStorageKey != queue[i].RawStorageKey) {
					t.Fatalf("delivery %d does not match accepted job", i)
				}
			}
		})
	}
}
