package smtpserver

import (
	"errors"
	"strings"
	"testing"
	"time"

	"jovemail/internal/config"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/spool"

	gosmtp "github.com/emersion/go-smtp"
	"gorm.io/gorm"
)

func TestAcceptedSpoolStorageAndSuspension(t *testing.T) {
	for _, scenario := range []string{"backlog", "suspend", "retry", "expired", "during_store"} {
		t.Run(scenario, func(t *testing.T) {
			check := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			s, db := newSMTPTestSession(t, config.Config{MaxMessageBytes: 4096, MessageRetention: time.Hour})
			check(db.AutoMigrate(&models.InboundSpoolItem{}, &models.ExtractorRule{}, &models.ExtractionResult{}))
			check(db.Create(&models.Plan{Code: "free", Name: "Free", IsActive: true, QuotaJSON: `{"storage_bytes":120}`}).Error)
			now := time.Now().UTC()
			db.NowFunc = func() time.Time { return now }
			owner := s.recipients[0].OwnerID
			store := &batchStore{raw: make(map[string][]byte)}
			s.service.MailStore = store
			worker := spool.Processor{DB: db, Store: store}
			used := func(want int64) {
				t.Helper()
				q, err := quota.ResolveDimension(db, owner, quota.DimStorageBytes)
				check(err)
				if q.Used != want {
					t.Fatalf("occupied=%d want=%d", q.Used, want)
				}
			}
			raw := "From: sender@example.test\r\nSubject: test\r\n\r\n" + strings.Repeat("x", 50)
			if scenario == "during_store" {
				store.raw["prior"] = nil
				store.beforeSecond = func() {
					check(db.Create(&models.Message{ID: "prior", OwnerID: &owner, OccupiedBytes: 95, OccupiedBytesReady: true, ExpiresAt: now.Add(time.Hour)}).Error)
				}
			}
			first := s.Data(strings.NewReader(raw))
			if scenario == "during_store" || scenario == "backlog" {
				if scenario == "backlog" {
					check(first)
					s.Reset()
					check(s.Mail("sender@example.test", nil))
					check(s.Rcpt("demo@example.test", nil))
					first = s.Data(strings.NewReader(raw + "2"))
				}
				var reject *gosmtp.SMTPError
				if !errors.As(first, &reject) || reject.Code != 452 {
					t.Fatalf("expected storage rejection for 189 > 120, got %v", first)
				}
				if scenario == "during_store" {
					used(95)
					return
				}
			} else {
				check(first)
			}
			process := func() {
				t.Helper()
				if ok, err := worker.ProcessOne(t.Context()); !ok || err != nil {
					t.Fatalf("process: %t %v", ok, err)
				}
			}
			switch scenario {
			case "suspend":
				setEnabled := func(v bool) { check(db.Model(&models.User{}).Where("id = ?", owner).Update("enabled", v).Error) }
				setEnabled(false)
				process()
				var saved models.InboundSpoolItem
				check(db.First(&saved).Error)
				if saved.Status != models.SpoolStatusPending {
					t.Fatalf("disabled owner lost accepted item: %s", saved.Status)
				}
				if ok, err := worker.ProcessOne(t.Context()); ok || err != nil {
					t.Fatalf("suspended job reclaimed: %v %v", ok, err)
				}
				setEnabled(true)
			case "expired":
				now = now.Add(2 * time.Hour)
				process()
				used(0)
				return
			case "retry":
				check(db.Model(&models.InboundSpoolItem{}).Where("owner_id = ?", owner).Update("max_attempts", 2).Error)
				worker.EnqueueWebhook = func(*gorm.DB, models.Message) error { return errors.New("temporary failure") }
				for attempt := 1; attempt <= 2; attempt++ {
					if ok, err := worker.ProcessOne(t.Context()); !ok || err == nil {
						t.Fatal("expected materialization rollback")
					}
					if attempt == 1 {
						used(int64(len(raw)))
					}
					now = now.Add(time.Minute)
				}
				used(0)
				return
			}
			used(int64(len(raw)))
			process()
			used(int64(len(raw)))
			var m models.Message
			check(db.First(&m).Error)
			if m.OwnerID == nil || *m.OwnerID != owner || m.AcceptedAt == nil || !m.AcceptedAt.Equal(now) {
				t.Fatal("changed original grant or acceptance")
			}
		})
	}
}

func TestConcurrentSMTPRechecksStorageAfterBothPreflights(t *testing.T) {
	first, db := newSMTPTestSession(t, config.Config{MaxMessageBytes: 4096, MessageRetention: time.Hour})
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	// 内存 SQLite 只有一条物理连接。两次预检都结束后才允许各自开始写事务。
	sqlDB.SetMaxOpenConns(1)
	if err := db.AutoMigrate(&models.InboundSpoolItem{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.Plan{Code: "free", Name: "Free", IsActive: true, QuotaJSON: `{"storage_bytes":120}`}).Error; err != nil {
		t.Fatal(err)
	}
	second := &Session{service: first.service, recipients: append([]acceptedRecipient(nil), first.recipients...)}
	ready := make(chan struct{}, 2)
	release := make(chan struct{})
	outcomes := make(chan error, 2)
	for i, session := range []*Session{first, second} {
		session.service.MailStore = &batchStore{raw: map[string][]byte{"prior": nil}, beforeSecond: func() { ready <- struct{}{}; <-release }}
		go func() {
			raw := "From: sender@example.test\r\nSubject: test\r\n\r\n" + strings.Repeat("x", 50+i)
			outcomes <- session.Data(strings.NewReader(raw))
		}()
	}
	for range 2 {
		select {
		case <-ready:
		case err := <-outcomes:
			close(release)
			t.Fatalf("preflight returned early: %v", err)
		case <-time.After(5 * time.Second):
			close(release)
			t.Fatal("preflight timed out")
		}
	}
	close(release)
	accepted, rejected := 0, 0
	for range 2 {
		err := <-outcomes
		var smtpErr *gosmtp.SMTPError
		if err == nil {
			accepted++
		} else if errors.As(err, &smtpErr) && smtpErr.Code == 452 {
			rejected++
		} else {
			t.Fatal(err)
		}
	}
	if accepted != 1 || rejected != 1 {
		t.Fatalf("accepted=%d rejected=%d", accepted, rejected)
	}
	var jobs []models.InboundSpoolItem
	if err := db.Find(&jobs).Error; err != nil || len(jobs) != 1 || jobs[0].ReservedBytes < 94 || jobs[0].ReservedBytes > 95 {
		t.Fatalf("missing or duplicate reservation: jobs=%d err=%v", len(jobs), err)
	}
}
