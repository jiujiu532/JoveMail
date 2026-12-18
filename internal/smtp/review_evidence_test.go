package smtpserver

import (
	"strings"
	"testing"
	"time"

	"jovemail/internal/batchreview"
	"jovemail/internal/config"
	"jovemail/internal/jobs"
	"jovemail/internal/models"
	"jovemail/internal/spool"
)

func TestReviewUsesAcceptedMailBeforeMaterialization(t *testing.T) {
	for _, scenario := range []string{"retry-first", "failed-queue-cleanup"} {
		t.Run(scenario, func(t *testing.T) {
			check := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			session, db := newSMTPTestSession(t, config.Config{MaxMessageBytes: 4096, MessageRetention: 24 * time.Hour})
			check(db.AutoMigrate(&models.InboundSpoolItem{}, &models.ExtractorRule{}, &models.ExtractionResult{}, &models.APIKey{}, &models.BatchTask{}, &models.BatchRound{}, &models.BatchTarget{}, &models.BatchCorrection{}))
			store := &batchStore{raw: make(map[string][]byte)}
			session.service.MailStore = store
			owner := session.recipients[0].OwnerID
			start := time.Now().UTC().Truncate(time.Second)
			now := start.Add(-time.Minute)
			db.NowFunc = func() time.Time { return now }
			const raw = "From: sender@example.test\r\nSubject: P-02\r\nMessage-ID: <delivery@example.test>\r\n\r\nbody\r\n"
			minutes := 1
			if scenario == "retry-first" {
				check(session.Data(strings.NewReader(raw)))
				check(db.Model(&models.InboundSpoolItem{}).Where("owner_id = ?", owner).Update("next_attempt_at", start.Add(time.Hour)).Error)
			} else {
				minutes = 31 * 24 * 60
			}
			now = start
			svc := batchreview.Service{DB: db, Grace: time.Minute}
			id, err := svc.Create(owner, batchreview.CreateInput{Name: "arrival", Mode: "precise", DurationMinutes: minutes,
				Targets: []batchreview.TargetInput{{Email: session.recipients[0].Parts.Recipient, Expected: "P-02"}}}, now)
			check(err)
			check(svc.Start(owner, id, batchreview.StartInput{}, now))
			now = start.Add(time.Second)
			check(session.Data(strings.NewReader(raw)))
			worker := spool.Processor{DB: db, Store: store, Retention: time.Hour}
			want := "review"
			if scenario == "retry-first" {
				processed, err := worker.ProcessOne(t.Context())
				check(err)
				if !processed {
					t.Fatal("expected newer retry to materialize")
				}
			} else {
				want = "incomplete"
				check(db.Model(&models.InboundSpoolItem{}).Where("owner_id = ?", owner).Update("max_attempts", 1).Error)
				check(db.Exec(`CREATE TRIGGER fail_materialization BEFORE INSERT ON messages BEGIN SELECT RAISE(FAIL, 'reject message'); END`).Error)
				if processed, err := worker.ProcessOne(t.Context()); !processed || err == nil {
					t.Fatal("expected terminal failure")
				}
				check(jobs.RunInboundSpoolCleanup(db, start.Add(31*24*time.Hour), 30))
				var count int64
				check(db.Model(&models.InboundSpoolItem{}).Count(&count).Error)
				if count != 0 {
					t.Fatal("failed row was not collected")
				}
			}
			now = start.Add(time.Duration(minutes) * time.Minute)
			check(svc.Refresh(owner, id, now))
			detail, err := svc.Detail(owner, id, now, false)
			check(err)
			if got := detail.Targets[0].Status; got != want {
				t.Fatalf("status=%s, want %s", got, want)
			}
		})
	}
}
