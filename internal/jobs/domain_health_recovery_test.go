package jobs

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"jovemail/internal/config"
	"jovemail/internal/domain"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

func TestDomainHealthStartupClosesInterruptedRunAndAllowsNext(t *testing.T) {
	db := domainHealthTestDB(t)
	old := models.DomainCheckRun{Trigger: DomainCheckTriggerSchedule, Status: DomainCheckStatusRunning, StartedAt: domainHealthProcessStart.Add(-time.Hour), Total: 3, Checked: 1, Passed: 1}
	if err := db.Create(&old).Error; err != nil {
		t.Fatal(err)
	}
	d := models.Domain{Domain: "paused.example.test", Mode: models.DomainModePrivate, Active: false}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	record := models.DomainCheckResultRecord{DomainID: d.ID, Domain: d.Domain, RunID: old.ID, Status: DomainHealthStatusHealthy}
	if err := db.Create(&record).Error; err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	StartCleanupWithStore(ctx, db, config.Config{}, nil)
	var recovered models.DomainCheckRun
	if err := db.First(&recovered, old.ID).Error; err != nil {
		t.Fatal(err)
	}
	if recovered.Status != DomainCheckStatusFailed || recovered.FinishedAt == nil || !strings.Contains(recovered.ErrorMessage, "interrupted") || recovered.Checked != 1 || recovered.Passed != 1 || recovered.Total != 3 {
		t.Fatalf("unexpected interrupted run: %+v", recovered)
	}
	if err := db.First(&models.DomainCheckResultRecord{}, "id = ? AND run_id = ?", record.ID, old.ID).Error; err != nil {
		t.Fatal("partial record was lost", err)
	}
	job := NewDomainHealthJob(db, domain.DNSChecker{ProbeRunner: fakeDNSProbeRunner{verified: true}}, nil)
	next, err := job.StartRun(ctx, DomainCheckTriggerManual)
	if err != nil || next.ID == old.ID {
		t.Fatalf("next run id=%d err=%v", next.ID, err)
	}
	waitForDomainCheckRun(t, db, next.ID)
}

func TestDomainHealthRecoveryKeepsCurrentAndCompletedRuns(t *testing.T) {
	db := domainHealthTestDB(t)
	start := time.Now()
	before := start.Add(-time.Minute)
	runs := []models.DomainCheckRun{
		{Status: DomainCheckStatusRunning, StartedAt: before},
		{Status: DomainCheckStatusRunning, StartedAt: start},
		{Status: DomainCheckStatusRunning, StartedAt: start.Add(time.Second)},
		{Status: DomainCheckStatusSuccess, StartedAt: before, FinishedAt: &before},
		{Status: DomainCheckStatusFailed, StartedAt: before, FinishedAt: &before, ErrorMessage: "original"},
	}
	if err := db.Create(&runs).Error; err != nil {
		t.Fatal(err)
	}
	for _, want := range []int64{1, 0} {
		if n, err := recoverInterruptedDomainChecks(db, start); err != nil || n != want {
			t.Fatalf("recovered = %d want %d, err = %v", n, want, err)
		}
	}
	for _, run := range runs[1:] {
		var after models.DomainCheckRun
		if err := db.First(&after, run.ID).Error; err != nil || after.Status != run.Status || after.ErrorMessage != run.ErrorMessage {
			t.Fatalf("unexpected change to run %d: %+v / %v", run.ID, after, err)
		}
	}
	job := NewDomainHealthJob(db, domain.DNSChecker{ProbeRunner: fakeDNSProbeRunner{}}, nil)
	if existing, err := job.StartRun(context.Background(), DomainCheckTriggerManual); !errors.Is(err, ErrDomainCheckAlreadyRunning) || existing.ID != runs[2].ID {
		t.Fatalf("current run should still be active, got %d, %v", existing.ID, err)
	}
}

type heldHealthProbe struct{ release <-chan struct{} }

func (p heldHealthProbe) CheckMX(ctx context.Context, host, mx string, opts domain.CheckOptions) (domain.CheckResult, error) {
	<-p.release
	return fakeDNSProbeRunner{records: []string{"wrong.example.test"}}.CheckMX(ctx, host, mx, opts)
}

func TestDomainHealthManualAndScheduledStartShareRun(t *testing.T) {
	db := domainHealthTestDB(t)
	if _, err := EnsureDomainCheckSettings(db); err != nil {
		t.Fatal(err)
	}
	d := models.Domain{Domain: "example.test", Mode: models.DomainModePrivate, Active: true, MXVerified: true}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	// 将定时任务停在查无运行记录与创建记录之间，让手动入口同时尝试启动。
	missing := make(chan struct{}, 2)
	resume := make(chan struct{})
	if err := db.Callback().Query().After("gorm:query").Register("test:before_run_create", func(tx *gorm.DB) {
		if _, ok := tx.Statement.Dest.(*models.DomainCheckRun); ok && errors.Is(tx.Error, gorm.ErrRecordNotFound) {
			missing <- struct{}{}
			<-resume
		}
	}); err != nil {
		t.Fatal(err)
	}
	release := make(chan struct{})
	job := NewDomainHealthJob(db, domain.DNSChecker{ProbeRunner: heldHealthProbe{release}}, nil)
	scheduled := make(chan error, 1)
	go func() { scheduled <- job.RunDue(context.Background()) }()
	select {
	case <-missing:
	case err := <-scheduled:
		t.Fatalf("schedule did not try to start: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatal("schedule did not reach run lookup")
	}
	go func() {
		// 正常情况下第二次查询必须等待第一次创建完成。
		select {
		case <-missing:
		case <-time.After(100 * time.Millisecond):
		}
		close(resume)
	}()
	run, err := job.StartRun(context.Background(), DomainCheckTriggerManual)
	scheduleErr := <-scheduled
	close(release)
	var runs []models.DomainCheckRun
	if queryErr := db.Find(&runs).Error; queryErr != nil {
		t.Fatal(queryErr)
	}
	for _, r := range runs {
		waitForDomainCheckRun(t, db, r.ID)
	}
	if scheduleErr != nil || !errors.Is(err, ErrDomainCheckAlreadyRunning) || len(runs) != 1 || runs[0].ID != run.ID || run.Trigger != DomainCheckTriggerSchedule {
		t.Fatalf("scheduled=%v manual=%v returned=%d runs=%d", scheduleErr, err, run.ID, len(runs))
	}
	if err := db.First(&d, d.ID).Error; err != nil || d.HealthFailureCount != 1 || !d.MXVerified {
		t.Fatalf("one observation counted multiple times: failures=%d mx=%v err=%v", d.HealthFailureCount, d.MXVerified, err)
	}
}

func TestDomainHealthThresholdsOnlyNotifyOnTransition(t *testing.T) {
	db := domainHealthTestDB(t)
	d := models.Domain{Domain: "site.example.test", Mode: models.DomainModePublic, Active: true, MXVerified: true, LastHealthStatus: DomainHealthStatusHealthy}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	job := NewDomainHealthJob(db, domain.DNSChecker{ProbeRunner: fakeDNSProbeRunner{}}, nil)
	settings := models.DomainCheckSettings{FailureThreshold: 2, RecoveryThreshold: 2}
	for i, step := range []struct {
		pass, healthy bool
		notices       int64
	}{
		{false, true, 0}, {true, true, 0},
		{false, true, 0}, {false, false, 1}, {false, false, 1},
		{true, false, 1}, {true, true, 2}, {true, true, 2},
	} {
		probe := healthProbe{CheckResult: domain.CheckResult{MXVerified: step.pass}, rootKnown: true}
		if err := job.applyHealthResult(d, probe, step.pass, uint(i+1), settings); err != nil {
			t.Fatal(err)
		}
		var saved models.Domain
		var notices int64
		if err := db.First(&saved, d.ID).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Model(&models.Notification{}).Where("domain_id = ? AND type IN ?", d.ID, []string{"MX_FAILED", "MX_RECOVERED"}).Count(&notices).Error; err != nil {
			t.Fatal(err)
		}
		if (saved.LastHealthStatus == DomainHealthStatusHealthy) != step.healthy || saved.MXVerified != step.healthy || notices != step.notices {
			t.Fatalf("step %d status=%s mx=%t notices=%d", i, saved.LastHealthStatus, saved.MXVerified, notices)
		}
	}
}
