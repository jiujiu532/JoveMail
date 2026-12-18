package batchreview

import (
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"jovemail/internal/models"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func fixture(t *testing.T) (Service, time.Time, models.Mailbox) {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	must(t, err)
	sqlDB, err := db.DB()
	must(t, err)
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { sqlDB.Close() })
	must(t, db.AutoMigrate(&models.User{}, &models.Domain{}, &models.Mailbox{}, &models.Message{}, &models.DeliveryEvidence{}, &models.InboundSpoolItem{}, &models.APIKey{}, &models.BatchTask{}, &models.BatchTarget{}, &models.BatchRound{}, &models.BatchCorrection{}))
	owner := models.User{Email: "owner@example.test", Enabled: true, Role: models.UserRoleUser}
	must(t, db.Create(&owner).Error)
	domain := models.Domain{Domain: "example.test", Active: true, Mode: models.DomainModePublic, MXVerified: true}
	must(t, db.Create(&domain).Error)
	box := models.Mailbox{OwnerID: owner.ID, DomainID: domain.ID, Email: "aa@example.test", LocalPart: "aa", Host: domain.Domain}
	must(t, db.Create(&box).Error)
	return Service{DB: db, Grace: time.Minute}, time.Date(2026, 12, 18, 8, 0, 0, 0, time.UTC), box
}
func deliver(t *testing.T, s Service, box models.Mailbox, received time.Time, id, subject string) {
	t.Helper()
	m := models.Message{ID: id, Recipient: box.Email, RootDomain: box.Host, RecipientDomain: box.Host, RecipientLocal: box.LocalPart, MailboxID: &box.ID, OwnerID: &box.OwnerID, DomainID: &box.DomainID, FromAddress: "orders@example.test", Subject: subject, TextContent: "body", AcceptedAt: &received, CreatedAt: received.Add(2 * time.Minute), ExpiresAt: received.Add(24 * time.Hour)}
	must(t, s.DB.Create(&m).Error)
}
func TestSplitAndCatchup(t *testing.T) {
	for _, mode := range []string{"precise", "quick"} {
		t.Run(mode, func(t *testing.T) {
			s, now, b := fixture(t)
			input := CreateInput{Name: "orders", Mode: mode, DurationMinutes: 5, Targets: []TargetInput{{Email: b.Email, Expected: "PO-7"}, {Email: "bb@example.test", Expected: "PO-8"}}}
			id, err := s.Create(b.OwnerID, input, now)
			must(t, err)
			if err = s.Start(b.OwnerID, id, StartInput{}, now); !errors.Is(err, ErrNotReady) {
				t.Fatalf("strict: %v", err)
			}
			must(t, s.Start(b.OwnerID, id, StartInput{Split: true}, now))
			deliver(t, s, b, now.Add(-time.Minute), "old", "PO-7")
			must(t, s.Refresh(b.OwnerID, id, now.Add(time.Second)))
			d, err := s.Detail(b.OwnerID, id, now.Add(time.Second), false)
			must(t, err)
			if d.Confirmed != 0 || d.Pending != 1 || len(d.Rounds) != 1 {
				t.Fatalf("draft %+v", d)
			}
			b2 := models.Mailbox{OwnerID: b.OwnerID, DomainID: b.DomainID, Email: "bb@example.test", LocalPart: "bb", Host: b.Host}
			must(t, s.DB.Create(&b2).Error)
			deliver(t, s, b2, now.Add(2*time.Second), "late-start", "PO-8")
			deliver(t, s, b, now.Add(3*time.Second), "first", "PO-7")
			must(t, s.Refresh(b.OwnerID, id, now.Add(time.Minute)))
			must(t, s.Start(b.OwnerID, id, StartInput{}, now.Add(2*time.Minute)))
			must(t, s.Refresh(b.OwnerID, id, now.Add(3*time.Minute)))
			d, err = s.Detail(b.OwnerID, id, now.Add(3*time.Minute), false)
			must(t, err)
			want := 1
			if mode == "precise" {
				want = 2
			}
			if d.Confirmed != want || len(d.Rounds) != 2 {
				t.Fatalf("catchup: %+v", d)
			}
			if _, err = s.Detail(b.OwnerID+1, id, now, false); !errors.Is(err, gorm.ErrRecordNotFound) {
				t.Fatalf("wrong owner: %v", err)
			}
		})
	}
}
func TestFollowUpRequiresExpectedAcrossRounds(t *testing.T) {
	s, now, a := fixture(t)
	b := models.Mailbox{OwnerID: a.OwnerID, DomainID: a.DomainID, Email: "bb@example.test", LocalPart: "bb", Host: a.Host}
	id, err := s.Create(a.OwnerID, CreateInput{Name: "follow-up", Mode: "precise", DurationMinutes: 1, Targets: []TargetInput{{Email: a.Email, Expected: "P-01"}, {Email: b.Email}}}, now)
	must(t, err)
	must(t, s.Start(a.OwnerID, id, StartInput{Split: true}, now))
	deliver(t, s, a, now, "first", "Parcel P-01")
	at := now.Add(time.Second)
	must(t, s.Refresh(a.OwnerID, id, at))
	must(t, s.DB.Create(&b).Error)
	d, err := s.Detail(a.OwnerID, id, at, false)
	must(t, err)
	if d.Status != "partial" || d.Targets[1].Problem != "missing_expected" {
		t.Fatalf("unexpected follow-up preview: %+v", d)
	}
	if err := s.Start(a.OwnerID, id, StartInput{}, at); !errors.Is(err, ErrNotReady) {
		t.Fatalf("started despite missing expected: %v", err)
	}
	must(t, s.Start(a.OwnerID, id, StartInput{Targets: []TargetInput{{Email: b.Email, Expected: "P-02"}}}, at))
}

func TestCorrectionAndDeletion(t *testing.T) {
	s, now, b := fixture(t)
	id, err := s.Create(b.OwnerID, CreateInput{Name: "manual", Mode: "precise", DurationMinutes: 1, Targets: []TargetInput{{Email: b.Email}}}, now)
	must(t, err)
	must(t, s.Start(b.OwnerID, id, StartInput{}, now))
	deliver(t, s, b, now.Add(time.Second), "ambiguous", "Shipment")
	deliver(t, s, b, now.Add(2*time.Minute), "too-late", "Shipment")
	must(t, s.Refresh(b.OwnerID, id, now.Add(3*time.Minute)))
	d, err := s.Detail(b.OwnerID, id, now.Add(3*time.Minute), false)
	must(t, err)
	if len(d.Targets) != 1 || d.Targets[0].Status != "review" {
		t.Fatalf("manual %+v", d)
	}
	input := CorrectionInput{TargetID: d.Targets[0].ID, Revision: d.Targets[0].Revision, MessageID: "too-late", Reason: "check"}
	if s.Correct(b.OwnerID, id, input, now.Add(4*time.Minute)) == nil {
		t.Fatal("accepted late mail")
	}
	input.MessageID = "ambiguous"
	must(t, s.Correct(b.OwnerID, id, input, now.Add(4*time.Minute)))
	must(t, s.DB.Where("id = ?", input.MessageID).Delete(&models.Message{}).Error)
	d, err = s.Detail(b.OwnerID, id, now.Add(5*time.Minute), false)
	must(t, err)
	if d.Confirmed != 1 || d.Targets[0].MessageAvailable || d.Targets[0].OriginalStatus != "review" || len(d.Corrections) != 1 {
		t.Fatalf("snapshot %+v", d)
	}
	input.MessageID = ""
	if err := s.Correct(b.OwnerID, id, input, now.Add(6*time.Minute)); !errors.Is(err, ErrConflict) {
		t.Fatalf("stale withdrawal: %v", err)
	}
	input.Revision = d.Targets[0].Revision
	must(t, s.Correct(b.OwnerID, id, input, now.Add(6*time.Minute)))
	d, err = s.Detail(b.OwnerID, id, now.Add(6*time.Minute), false)
	must(t, err)
	if d.Confirmed != 0 {
		t.Fatal("withdrawal not applied")
	}
	must(t, s.Remove(b.OwnerID, id))
	if _, err = s.Detail(b.OwnerID, id, now, false); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("deleted: %v", err)
	}
}
func TestStaleStopDoesNotStopFollowup(t *testing.T) {
	s, now, b := fixture(t)
	id, err := s.Create(b.OwnerID, CreateInput{Name: "delivery", Mode: "precise", DurationMinutes: 1,
		Targets: []TargetInput{{Email: b.Email, Expected: "P-01"}, {Email: "bb@example.test", Expected: "P-02"}}}, now)
	must(t, err)
	must(t, s.Start(b.OwnerID, id, StartInput{Split: true}, now))
	d, err := s.Detail(b.OwnerID, id, now, false)
	must(t, err)
	first := d.Rounds[0].ID
	must(t, s.Stop(b.OwnerID, id, first, now.Add(time.Second)))
	must(t, s.DB.Create(&models.Mailbox{OwnerID: b.OwnerID, DomainID: b.DomainID, Email: "bb@example.test", LocalPart: "bb", Host: b.Host}).Error)
	must(t, s.Start(b.OwnerID, id, StartInput{}, now.Add(2*time.Second)))
	if err := s.Stop(b.OwnerID, id, first, now.Add(3*time.Second)); !errors.Is(err, ErrConflict) {
		t.Fatalf("stale stop: %v", err)
	}
	d, err = s.Detail(b.OwnerID, id, now.Add(4*time.Second), false)
	must(t, err)
	if len(d.Rounds) != 2 || d.Rounds[1].Status != "running" || d.Targets[1].Status != "waiting" {
		t.Fatal("stale stop changed follow-up")
	}
	must(t, s.Stop(b.OwnerID, id, d.Rounds[1].ID, now.Add(5*time.Second)))
}

func TestCorrectionRevisionGuardsReplacement(t *testing.T) {
	s, now, b, id := singleRound(t, "precise", "")
	for _, ref := range []string{"first", "second", "expired"} {
		deliver(t, s, b, now.Add(time.Second), ref, "parcel")
	}
	at := now.Add(time.Minute)
	must(t, s.DB.Model(&models.Message{}).Where("id = ?", "expired").Update("expires_at", at.In(time.FixedZone("east", 8*3600))).Error)
	v := checkedTarget(t, s, b, id, at)
	candidates, err := s.Candidates(b.OwnerID, id, v.ID, at)
	must(t, err)
	if len(candidates) != 2 {
		t.Fatalf("candidate count %d", len(candidates))
	}
	input := CorrectionInput{TargetID: v.ID, Revision: v.Revision, MessageID: "expired", Reason: "review"}
	if err := s.Correct(b.OwnerID, id, input, at); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("expired candidate: %v", err)
	}
	input.MessageID = "first"
	must(t, s.Correct(b.OwnerID, id, input, at))
	input.MessageID = "second"
	if err := s.Correct(b.OwnerID, id, input, at); !errors.Is(err, ErrConflict) {
		t.Fatalf("stale replacement: %v", err)
	}
	input.Revision++
	must(t, s.Correct(b.OwnerID, id, input, at))
	d, err := s.Detail(b.OwnerID, id, at, false)
	must(t, err)
	if v.Status != "incomplete" || d.Confirmed != 1 || len(d.Corrections) != 2 || d.Corrections[1].Action != "replace" || d.Targets[0].OriginalStatus != v.Status || d.Targets[0].Revision != v.Revision+2 {
		t.Fatalf("replacement did not preserve the original outcome: %+v", d)
	}
}

func TestRecoveryDeadlineAndStop(t *testing.T) {
	for n, want := range []string{"confirmed", "incomplete", "stopped", "missed"} {
		t.Run(want, func(t *testing.T) {
			s, now, b := fixture(t)
			id, err := s.Create(b.OwnerID, CreateInput{Name: "deadline", Mode: "quick", DurationMinutes: 1, Targets: []TargetInput{{Email: b.Email}}}, now)
			must(t, err)
			must(t, s.Start(b.OwnerID, id, StartInput{}, now))
			if n < 2 {
				item := models.InboundSpoolItem{MessageID: fmt.Sprint(n), MailboxID: &b.ID, OwnerID: &b.OwnerID, Recipient: b.Email, Status: models.SpoolStatusPending, CreatedAt: now.Add(time.Second)}
				must(t, s.DB.Create(&item).Error)
			}
			if n == 2 {
				d, err := s.Detail(b.OwnerID, id, now, false)
				must(t, err)
				must(t, s.Stop(b.OwnerID, id, d.Rounds[0].ID, now.Add(15*time.Second)))
			}
			if n != 2 {
				must(t, s.Refresh(b.OwnerID, id, now.Add(61*time.Second)))
			}
			if n == 0 || n == 2 {
				deliver(t, s, b, now.Add(time.Second), "before-deadline", "accepted before deadline")
			}
			if n == 3 {
				deliver(t, s, b, now.Add(61*time.Second), "late", "late")
			}
			recovered := Service{DB: s.DB, Grace: time.Minute}
			must(t, recovered.Refresh(b.OwnerID, id, now.Add(90*time.Second)))
			must(t, recovered.Refresh(b.OwnerID, id, now.Add(3*time.Minute)))
			d, err := s.Detail(b.OwnerID, id, now.Add(3*time.Minute), false)
			must(t, err)
			if len(d.Targets) != 1 || d.Targets[0].Status != want || !d.Rounds[0].Deadline.Equal(now.Add(time.Minute)) {
				t.Fatalf("want %s: %+v", want, d)
			}
		})
	}
}
