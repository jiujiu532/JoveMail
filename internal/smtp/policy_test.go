package smtpserver

import (
	"errors"
	"strings"
	"testing"
	"time"

	gosmtp "github.com/emersion/go-smtp"
	"jovemail/internal/batchreview"
	"jovemail/internal/config"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/spool"
)

func TestRecipientPolicyFrozenAcrossSpoolAndBatchReview(t *testing.T) {
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	session, db := newSMTPTestSession(t, config.Config{MaxMessageBytes: 3 << 20, MaxAttachmentBytes: 2 << 20, MessageRetention: 7 * 24 * time.Hour})
	check(db.AutoMigrate(
		&models.InboundSpoolItem{}, &models.ExtractorRule{}, &models.ExtractionResult{},
		&models.APIKey{}, &models.BatchTask{}, &models.BatchRound{}, &models.BatchTarget{}, &models.BatchCorrection{},
		&models.PlanBenefitVersion{}, &models.CDKIssueSpec{}, &models.RootAssignment{},
		&models.MembershipGrant{}, &models.MembershipSchedule{}, &models.MembershipRevocation{},
	))
	freePlan := models.Plan{Code: "free", IsActive: true, QuotaJSON: `{"mailbox_retention_days":2,"message_size_mb":1}`}
	check(db.Create(&freePlan).Error)
	_, err := quota.CreateInitialPlanBenefitVersion(db, &freePlan, 0, time.Now().UTC())
	check(err)
	first := session.recipients[0]
	otherPlan := models.Plan{Code: "other", IsActive: true, QuotaJSON: `{"mailbox_retention_days":9,"message_size_mb":2}`}
	check(db.Create(&otherPlan).Error)
	_, err = quota.CreateInitialPlanBenefitVersion(db, &otherPlan, 0, time.Now().UTC())
	check(err)
	other := models.User{Role: models.UserRoleUser, Email: "two@example.test", Enabled: true}
	check(db.Create(&other).Error)
	days := int64(30)
	_, err = quota.GrantEntitlement(db, nil, quota.GrantRequest{
		UserID: other.ID, PlanID: otherPlan.ID, BenefitID: *otherPlan.CurrentBenefitID,
		SourceKind: models.EntitlementSourceRootAssignment, SourceID: "smtp-policy-other",
		TermKind: models.EntitlementTermFinite, DurationDays: &days, DurationPolicy: models.DurationPolicyCalendarDays,
		GrantedAt: time.Now().UTC(),
	})
	check(err)
	expiry := time.Now().UTC().Add(5 * 24 * time.Hour)
	second := models.Mailbox{DomainID: first.Domain.ID, OwnerID: other.ID, Host: first.Domain.Domain, LocalPart: "two", Email: other.Email, ExpiresAt: &expiry}
	check(db.Create(&second).Error)
	check(session.Rcpt(second.Email, nil))
	store := &batchStore{raw: make(map[string][]byte)}
	session.service.MailStore = store
	const headers = "From: sender@example.test\r\nSubject: parcel PO-711\r\n\r\n"
	var smtpErr *gosmtp.SMTPError
	if err := session.Data(strings.NewReader(headers + strings.Repeat("x", 1<<20))); !errors.As(err, &smtpErr) || smtpErr.Code != 552 || len(store.raw) != 0 {
		t.Fatalf("oversized delivery: %v, objects %d", err, len(store.raw))
	}
	now := time.Now().UTC()
	svc := batchreview.Service{DB: db, Grace: time.Minute}
	id, err := svc.Create(first.OwnerID, batchreview.CreateInput{Name: "parcel", Mode: "precise", DurationMinutes: 1, Targets: []batchreview.TargetInput{{Email: first.Parts.Recipient, Expected: "PO-711"}}}, now)
	check(err)
	check(svc.Start(first.OwnerID, id, batchreview.StartInput{}, now))
	check(session.Data(strings.NewReader(headers + "ok\r\n")))
	check(svc.Refresh(first.OwnerID, id, now.Add(61*time.Second)))
	d, err := svc.Detail(first.OwnerID, id, now.Add(61*time.Second), false)
	check(err)
	if d.Status != "checking" {
		t.Fatalf("pending mail state %s", d.Status)
	}
	check(db.Model(&models.Plan{}).Where("id = ?", freePlan.ID).Update("quota_json", `{"mailbox_retention_days":1}`).Error)
	freePlan.QuotaJSON = `{"mailbox_retention_days":1}`
	_, _, err = quota.PublishPlanBenefitVersionIfChanged(db, &freePlan, 0, time.Now().UTC())
	check(err)
	p := spool.Processor{DB: db, Store: store, Retention: 24 * time.Hour, MaxMessageBytes: 3 << 20}
	for range 2 {
		processed, err := p.ProcessOne(t.Context())
		check(err)
		if !processed {
			t.Fatal("missing queued item")
		}
	}
	var m1, m2 models.Message
	check(db.Where("owner_id = ?", first.OwnerID).First(&m1).Error)
	check(db.Where("owner_id = ?", other.ID).First(&m2).Error)
	if m1.AcceptedAt == nil || m2.AcceptedAt == nil || !m1.AcceptedAt.Equal(*m2.AcceptedAt) || !m1.ExpiresAt.Equal(m1.AcceptedAt.Add(48*time.Hour)) || !m2.ExpiresAt.Equal(expiry) {
		t.Fatal("received time or expiry changed across plan switch")
	}
	check(svc.Refresh(first.OwnerID, id, now.Add(70*time.Second)))
	d, err = svc.Detail(first.OwnerID, id, now.Add(70*time.Second), false)
	check(err)
	if d.Status != "completed" || d.Confirmed != 1 || !d.Targets[0].MessageAvailable {
		t.Fatalf("review result %#v", d)
	}
}

func TestExpiredQueueDoesNotRepublishMail(t *testing.T) {
	session, db := newSMTPTestSession(t, config.Config{MaxMessageBytes: 4096, MessageRetention: time.Hour})
	if err := db.AutoMigrate(&models.InboundSpoolItem{}); err != nil {
		t.Fatal(err)
	}
	store := &batchStore{raw: make(map[string][]byte)}
	session.service.MailStore = store
	if err := session.Data(strings.NewReader("From: sender@example.test\r\nSubject: delayed\r\n\r\nbody\r\n")); err != nil {
		t.Fatal(err)
	}
	now := time.Now().Add(2 * time.Hour)
	db.NowFunc = func() time.Time { return now }
	p := spool.Processor{DB: db, Store: store, Retention: 30 * 24 * time.Hour, MaxMessageBytes: 4096}
	processed, err := p.ProcessOne(t.Context())
	if err != nil || !processed {
		t.Fatalf("expired task: %v %v", processed, err)
	}
	var count int64
	if err := db.Model(&models.Message{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("republished %d: %v", count, err)
	}
}
