package jobs

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
	"jovemail/internal/domain"
	"jovemail/internal/domainpool"
	"jovemail/internal/models"
)

type donationProbe struct{ root, wild domain.CheckResult }

func (p donationProbe) CheckMX(_ context.Context, host, _ string, _ domain.CheckOptions) (domain.CheckResult, error) {
	if strings.HasPrefix(host, "probe-") {
		return p.wild, nil
	}
	return p.root, nil
}

func TestDomainHealthDonationDualMXAndUncertainResults(t *testing.T) {
	good := domain.CheckResult{DNSStatus: domain.DNSStatusVerified, MXVerified: true}
	wrong := domain.CheckResult{DNSStatus: domain.DNSStatusMisconfigured, MXRecords: []string{"other.example.test"}}
	timeout := domain.CheckResult{DNSStatus: domain.DNSStatusNotFound, DNSChecks: []domain.DNSProbe{{Error: "timeout"}}}
	pending := domain.CheckResult{DNSStatus: domain.DNSStatusPropagating, MXVerified: true}
	noProbes := domain.CheckResult{DNSStatus: domain.DNSStatusNotFound}
	missing := domain.CheckResult{DNSStatus: domain.DNSStatusNotFound, DNSChecks: []domain.DNSProbe{{Source: "fake"}}}
	d := models.Domain{Domain: "example.test", PoolMembership: models.PoolMembershipIn, PoolOrigin: models.PoolOriginUser}
	for _, c := range []struct {
		root, wild        domain.CheckResult
		passed, uncertain bool
	}{
		{good, good, true, false}, {good, wrong, false, false}, {wrong, good, false, false},
		{good, timeout, false, true}, {timeout, timeout, false, true}, {pending, good, false, true},
		{wrong, timeout, false, false}, {timeout, wrong, false, false}, {missing, good, false, false},
		{noProbes, good, false, true},
	} {
		checker := domain.DNSChecker{ProbeRunner: donationProbe{c.root, c.wild}}
		result, pass, err := probeHealth(context.Background(), checker, d, domain.CheckOptions{})
		if !result.WildcardChecked || pass != c.passed || errors.Is(err, errMXUncertain) != c.uncertain {
			t.Fatalf("root=%s wild=%s pass=%v err=%v", c.root.DNSStatus, c.wild.DNSStatus, pass, err)
		}
	}
}

func TestDomainHealthDonationPreservesInconclusiveSide(t *testing.T) {
	wrong := domain.CheckResult{DNSStatus: domain.DNSStatusMisconfigured, MXRecords: []string{"wrong.example.test"}}
	timeout := domain.CheckResult{DNSStatus: domain.DNSStatusNotFound, DNSChecks: []domain.DNSProbe{{Error: "timeout"}}}
	pending := domain.CheckResult{DNSStatus: domain.DNSStatusPropagating, MXVerified: true}
	for _, tc := range []struct {
		name                                       string
		root, wild                                 domain.CheckResult
		beforeRoot, beforeWild, wantRoot, wantWild bool
	}{
		{"root timeout", timeout, wrong, true, true, true, false},
		{"wildcard timeout", wrong, timeout, true, true, false, true},
		{"propagating does not restore", pending, wrong, false, true, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := models.Domain{Domain: "example.test", PoolMembership: models.PoolMembershipIn, PoolOrigin: models.PoolOriginUser,
				MXVerified: tc.beforeRoot, WildcardEnabled: tc.beforeWild, LastMXRecords: "mx.example.test"}
			j := NewDomainHealthJob(nil, domain.DNSChecker{ProbeRunner: donationProbe{tc.root, tc.wild}}, nil)
			out := j.checkOne(context.Background(), d, 1, domain.CheckOptions{})
			update := out.result.forUpdate(d)
			if out.err != nil || out.passed || update.MXVerified != tc.wantRoot || update.WildcardEnabled != tc.wantWild {
				t.Fatalf("mixed probes: %+v", out)
			}
			if out.record.MXVerified != tc.root.MXVerified || out.record.WildcardOK != tc.wild.MXVerified {
				t.Fatal("raw probe was changed")
			}
			if !definiteMX(tc.root, nil) && strings.Join(update.MXRecords, ", ") != d.LastMXRecords {
				t.Fatal("lost last confirmed MX records")
			}
		})
	}
}

func TestDomainHealthMixedProbeKeepsLatestKnownSide(t *testing.T) {
	db := domainHealthPoolTestDB(t)
	owner := uint(1)
	d := models.Domain{Domain: "example.com", OwnerID: &owner, Mode: models.DomainModePublic, Active: true,
		MXVerified: true, WildcardEnabled: true, LastMXRecords: "mx.example.test", LastHealthStatus: DomainHealthStatusHealthy,
		PoolMembership: models.PoolMembershipIn, PoolOrigin: models.PoolOriginUser}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	l := models.DonateDomainLedger{UserID: owner, DomainID: &d.ID, Domain: d.Domain, Status: models.DonateLedgerActive, EligibleFrom: time.Now().Add(time.Hour)}
	if err := db.Create(&l).Error; err != nil {
		t.Fatal(err)
	}
	timeout := domain.CheckResult{DNSStatus: domain.DNSStatusError}
	wrong := domain.CheckResult{DNSStatus: domain.DNSStatusMisconfigured, MXRecords: []string{"other.example.test"}}
	job := NewDomainHealthJob(db, domain.DNSChecker{ProbeRunner: donationProbe{timeout, wrong}}, nil)
	out := job.checkOne(context.Background(), d, 1, domain.CheckOptions{})
	if out.err != nil || out.passed {
		t.Fatal("expected a definite wildcard failure")
	}
	// 在巡检读取域名和应用结果之间，已有较新的主域检测结果写入。
	if err := db.Model(&d).Updates(map[string]any{"mx_verified": false, "last_mx_records": "new.example.test"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := job.applyHealthResult(out.domain, out.result, out.passed, 1, models.DomainCheckSettings{}); err != nil {
		t.Fatal(err)
	}
	var saved models.Domain
	if err := db.First(&saved, d.ID).Error; err != nil || saved.MXVerified || saved.WildcardEnabled || saved.LastMXRecords != "new.example.test" || saved.PoolMembership != models.PoolMembershipSuspended {
		t.Fatalf("late probe overwrote newer evidence: root=%t wildcard=%t records=%q membership=%s err=%v", saved.MXVerified, saved.WildcardEnabled, saved.LastMXRecords, saved.PoolMembership, err)
	}
}

func TestDomainHealthWaitForAccountDoesNotRecountGrowth(t *testing.T) {
	db := domainHealthPoolTestDB(t)
	owner := uint(7)
	d := models.Domain{Domain: "example.com", OwnerID: &owner, Mode: models.DomainModePublic, Active: true,
		MXVerified: true, WildcardEnabled: true, LastHealthStatus: DomainHealthStatusHealthy,
		PoolMembership: models.PoolMembershipIn, PoolOrigin: models.PoolOriginUser}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	settled := time.Date(2026, 3, 10, 9, 0, 0, 0, time.UTC)
	l := models.DonateDomainLedger{UserID: owner, DomainID: &d.ID, Domain: d.Domain, Status: models.DonateLedgerActive, EligibleFrom: settled.Add(-time.Hour)}
	if err := db.Create(&l).Error; err != nil {
		t.Fatal(err)
	}
	// 另一域的供给变更已把成长结算到 settled，本次等待账号锁的时间不能重复累计。
	a := models.DonateAccount{UserID: owner, NaturalNanos: int64(time.Hour), GrowingSince: &settled}
	if err := db.Create(&a).Error; err != nil {
		t.Fatal(err)
	}
	now := settled.Add(-time.Second)
	db.Config.NowFunc = func() time.Time { return now }
	if err := db.Callback().Query().After("gorm:query").Register("test:account_locked", func(tx *gorm.DB) {
		if _, ok := tx.Statement.Dest.(*models.DonateAccount); ok {
			now = settled
		}
	}); err != nil {
		t.Fatal(err)
	}
	job := NewDomainHealthJob(db, domain.DNSChecker{}, nil)
	probe := healthProbe{CheckResult: domain.CheckResult{MXVerified: true, WildcardChecked: true}, rootKnown: true, wildcardKnown: true}
	if err := job.applyHealthResult(d, probe, false, 1, models.DomainCheckSettings{FailureThreshold: 2}); err != nil {
		t.Fatal(err)
	}
	got, err := domainpool.ReadSummary(db, owner, domainpool.MachineConfig{}, settled.Add(23*time.Hour-time.Second))
	if err != nil || got.GrowthDays != 0 || !got.Growing {
		t.Fatalf("repeated one second of growth while waiting: %+v err=%v", got, err)
	}
}

func TestDomainHealthMixedFailureAndRecoveryClocks(t *testing.T) {
	good := domain.CheckResult{DNSStatus: domain.DNSStatusVerified, MXVerified: true, MXRecords: []string{"mx.example.test"}}
	bad := domain.CheckResult{DNSStatus: domain.DNSStatusMisconfigured, MXRecords: []string{"other.example.test"}}
	timeout := domain.CheckResult{DNSStatus: domain.DNSStatusNotFound, DNSChecks: []domain.DNSProbe{{Error: "timeout"}}}
	for _, tc := range []struct {
		name   string
		mixed  donationProbe
		rootOK bool
	}{
		{"root fails", donationProbe{bad, timeout}, false},
		{"wildcard fails", donationProbe{timeout, bad}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := domainHealthPoolTestDB(t)
			const day = 24 * time.Hour
			entry := time.Date(2026, 3, 1, 9, 0, 0, 0, time.UTC)
			now := entry
			db.Config.NowFunc = func() time.Time { return now }
			owner := uint(7)
			d := models.Domain{Domain: "example.com", OwnerID: &owner, Mode: models.DomainModePublic, Active: true,
				MXVerified: true, WildcardEnabled: true, LastMXRecords: "mx.example.test", LastHealthStatus: DomainHealthStatusHealthy,
				PoolMembership: models.PoolMembershipIn, PoolOrigin: models.PoolOriginUser, DonatedAt: &entry}
			if err := db.Create(&d).Error; err != nil {
				t.Fatal(err)
			}
			eligible, commitment := entry.Add(7*day), entry.Add(30*day)
			l := models.DonateDomainLedger{UserID: owner, DomainID: &d.ID, Domain: d.Domain, Status: models.DonateLedgerActive,
				EligibleFrom: eligible, CommitUntil: &commitment, RepairDays: 7, RewardEligible: true, RewardDraws: 3}
			if err := db.Create(&l).Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Create(&models.DonateAccount{UserID: owner, GrowingSince: &eligible}).Error; err != nil {
				t.Fatal(err)
			}
			check := func(at time.Time, probe donationProbe, failures, recoveries int, membership string, days int64, growing bool) models.DonateDomainLedger {
				t.Helper()
				now = at
				run := models.DomainCheckRun{StartedAt: now, Status: DomainCheckStatusRunning, Trigger: DomainCheckTriggerSchedule}
				if err := db.Create(&run).Error; err != nil {
					t.Fatal(err)
				}
				job := NewDomainHealthJob(db, domain.DNSChecker{ProbeRunner: probe}, nil)
				job.executeRun(context.Background(), run.ID, models.DomainCheckSettings{FailureThreshold: 2, RecoveryThreshold: 2, MaxConcurrency: 1})
				if err := db.First(&run, run.ID).Error; err != nil || run.Status != DomainCheckStatusSuccess || run.Checked != 1 {
					t.Fatal(run, err)
				}
				var saved models.Domain
				if err := db.First(&saved, d.ID).Error; err != nil || saved.PoolMembership != membership || saved.HealthFailureCount != failures || saved.HealthRecoveryCount != recoveries {
					t.Fatalf("run %d: membership=%s failures=%d recoveries=%d err=%v", run.ID, saved.PoolMembership, saved.HealthFailureCount, saved.HealthRecoveryCount, err)
				}
				if membership == models.PoolMembershipSuspended && (saved.MXVerified != tc.rootOK || saved.WildcardEnabled == tc.rootOK) {
					t.Fatalf("run %d: root=%t wildcard=%t before confirmed recovery", run.ID, saved.MXVerified, saved.WildcardEnabled)
				}
				if membership == models.PoolMembershipIn && (!saved.MXVerified || !saved.WildcardEnabled) {
					t.Fatal("reopened without both MX records")
				}
				got, err := domainpool.ReadSummary(db, owner, domainpool.MachineConfig{}, now)
				if err != nil || got.GrowthDays != days || got.Growing != growing {
					t.Fatalf("run %d: growth %+v err=%v", run.ID, got, err)
				}
				var ledger models.DonateDomainLedger
				if err := db.First(&ledger, l.ID).Error; err != nil {
					t.Fatal(err)
				}
				return ledger
			}
			pass, uncertain := donationProbe{good, good}, donationProbe{good, timeout}
			warning := check(eligible.Add(day), tc.mixed, 1, 0, "suspended", 1, true)
			if warning.SuspendedAt == nil || warning.PausedAt != nil || warning.RepairUntil != nil {
				t.Fatalf("first failure paused clocks: %+v", warning)
			}
			check(eligible.Add(2*day), pass, 0, 1, "suspended", 2, true)
			check(eligible.Add(3*day), uncertain, 0, 1, "suspended", 3, true)
			recovered := check(eligible.Add(4*day), pass, 0, 2, "in", 4, true)
			if recovered.SuspendedAt != nil || !recovered.CommitUntil.Equal(commitment) {
				t.Fatal("warning changed commitment")
			}
			check(eligible.Add(5*day), tc.mixed, 1, 0, "suspended", 5, true)
			check(eligible.Add(6*day), uncertain, 1, 0, "suspended", 6, true)
			pause := eligible.Add(7 * day)
			paused := check(pause, tc.mixed, 2, 0, "suspended", 7, false)
			if paused.PausedAt == nil || !paused.PausedAt.Equal(pause) || paused.RepairUntil == nil || !paused.RepairUntil.Equal(pause.Add(7*day)) {
				t.Fatal("incorrect pause or repair deadline")
			}
			check(pause.Add(day), pass, 0, 1, "suspended", 7, false)
			check(pause.Add(2*day), uncertain, 0, 1, "suspended", 7, false)
			check(pause.Add(3*day), pass, 0, 2, "in", 7, true)
			resumed := check(pause.Add(4*day), pass, 0, 3, "in", 8, true)
			if resumed.PausedAt != nil || !resumed.EligibleFrom.Equal(eligible) || !resumed.CommitUntil.Equal(commitment.Add(3*day)) {
				t.Fatalf("wrong recovered clocks: %+v", resumed)
			}
			for kind, want := range map[string]int64{"DONATE_MX_WARNING": 2, "DONATE_PAUSED": 1, "MX_RECOVERED": 2} {
				var count int64
				if err := db.Model(&models.Notification{}).Where("user_id = ? AND type = ?", owner, kind).Count(&count).Error; err != nil || count != want {
					t.Fatalf("%s notifications=%d want=%d err=%v", kind, count, want, err)
				}
			}
		})
	}
}

func TestDomainHealthManualAndScheduledIgnoreSupersededDonation(t *testing.T) {
	db := domainHealthPoolTestDB(t)
	// 写入时间按数据库精度可能相同，也要识别不同轮次的结果。
	now := time.Date(2026, 3, 5, 9, 0, 0, 0, time.UTC)
	db.Config.NowFunc = func() time.Time { return now }
	owner := uint(7)
	d := models.Domain{Domain: "overlap.test", OwnerID: &owner, Active: true, Mode: models.DomainModePublic,
		MXVerified: true, WildcardEnabled: true, LastHealthStatus: DomainHealthStatusHealthy,
		PoolMembership: models.PoolMembershipIn, PoolOrigin: models.PoolOriginUser}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	l := models.DonateDomainLedger{DomainID: &d.ID, Domain: d.Domain, UserID: owner, Status: models.DonateLedgerActive, EligibleFrom: now.Add(time.Hour)}
	if err := db.Create(&l).Error; err != nil {
		t.Fatal(err)
	}
	good := domain.CheckResult{DNSStatus: domain.DNSStatusVerified, MXVerified: true}
	bad := domain.CheckResult{DNSStatus: domain.DNSStatusMisconfigured, MXRecords: []string{"wrong.example.test"}}
	job := NewDomainHealthJob(db, domain.DNSChecker{ProbeRunner: donationProbe{good, bad}}, nil)
	ctx := context.Background()
	late := job.checkOne(ctx, d, 1, domain.CheckOptions{})
	if _, err := job.CheckDonationMX(ctx, d); err != nil {
		t.Fatal(err)
	}
	if err := job.applyHealthResult(d, late.result, late.passed, 1, models.DomainCheckSettings{}); err != nil {
		t.Fatal(err)
	}
	var saved models.Domain
	if err := db.First(&saved, d.ID).Error; err != nil || saved.HealthFailureCount != 1 || saved.LastHealthRunID != nil || saved.PoolMembership != models.PoolMembershipSuspended {
		t.Fatalf("late scheduled check counted a second failure: %+v err=%v", saved, err)
	}
	// 最新巡检已恢复供给，按旧快照完成的手动检查不能再次暂停。
	pass := healthProbe{CheckResult: domain.CheckResult{MXVerified: true, WildcardEnabled: true}, rootKnown: true, wildcardKnown: true}
	if err := job.applyHealthResult(saved, pass, true, 2, models.DomainCheckSettings{}); err != nil {
		t.Fatal(err)
	}
	if _, err := job.CheckDonationMX(ctx, saved); err != nil {
		t.Fatal(err)
	}
	var recovered models.Domain
	if err := db.First(&recovered, d.ID).Error; err != nil || recovered.PoolMembership != models.PoolMembershipIn || recovered.HealthFailureCount != 0 || recovered.LastHealthRunID == nil || *recovered.LastHealthRunID != 2 {
		t.Fatalf("late manual check undid scheduled recovery: %+v err=%v", recovered, err)
	}
}

func TestDomainHealthThresholdRecoveryNoDuplicateAndGrace(t *testing.T) {
	db := domainHealthPoolTestDB(t)
	now := time.Date(2026, 5, 15, 9, 0, 0, 0, time.UTC)
	entry := now.Add(-24 * time.Hour)
	db.Config.NowFunc = func() time.Time { return now }
	user := models.User{Email: "u@example.test", Enabled: true, Role: models.UserRoleUser}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	d := models.Domain{Domain: "donate.example.test", Mode: models.DomainModePublic, OwnerID: &user.ID, Active: true, MXVerified: true, WildcardEnabled: true, DonatedAt: &entry, PoolOrigin: models.PoolOriginUser, PoolMembership: models.PoolMembershipIn, LastHealthStatus: DomainHealthStatusHealthy}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	l := models.DonateDomainLedger{UserID: user.ID, DomainID: &d.ID, Domain: d.Domain, EligibleFrom: entry.Add(7 * 24 * time.Hour), RewardEligible: true, RewardDraws: 3, RepairDays: 7, ViolationDays: 90, Status: models.DonateLedgerActive}
	if err := db.Create(&l).Error; err != nil {
		t.Fatal(err)
	}
	j := NewDomainHealthJob(db, domain.DNSChecker{}, nil)
	config := models.DomainCheckSettings{FailureThreshold: 2, RecoveryThreshold: 2}
	apply := func(run uint, pass bool, wantState, membership string) {
		t.Helper()
		r := domain.CheckResult{MXVerified: true, WildcardChecked: true, WildcardEnabled: pass}
		probe := healthProbe{CheckResult: r, rootKnown: true, wildcardKnown: true}
		if err := j.applyHealthResult(d, probe, pass, run, config); err != nil {
			t.Fatal(err)
		}
		var fresh models.Domain
		if err := db.First(&fresh, d.ID).Error; err != nil || fresh.LastHealthStatus != wantState || fresh.PoolMembership != membership {
			t.Fatalf("run %d state %s membership %s err %v", run, fresh.LastHealthStatus, fresh.PoolMembership, err)
		}
		// 每轮巡检都从最新域名快照开始；重复的 run ID 仍须去重。
		d = fresh
	}
	apply(1, false, "healthy", "suspended")
	apply(1, false, "healthy", "suspended")
	apply(2, false, "unhealthy", "suspended")
	apply(3, false, "unhealthy", "suspended")
	now = now.Add(time.Hour)
	apply(4, true, "unhealthy", "suspended")
	apply(5, true, "healthy", "in")
	apply(6, true, "healthy", "in")
	if err := db.First(&l, l.ID).Error; err != nil || !l.EligibleFrom.Equal(entry.Add(7*24*time.Hour+time.Hour)) {
		t.Fatal(l, err)
	}
	apply(7, false, "healthy", "suspended")
	apply(8, false, "unhealthy", "suspended")
	now = now.Add(7 * 24 * time.Hour)
	apply(9, false, "unhealthy", "none")
	apply(9, false, "unhealthy", "none")
	for kind, want := range map[string]int64{"DONATE_MX_WARNING": 2, "DONATE_PAUSED": 2, "MX_RECOVERED": 1, "DONATE_EXITED_MX": 1} {
		var n int64
		if err := db.Model(&models.Notification{}).Where("user_id = ? AND type = ?", user.ID, kind).Count(&n).Error; err != nil || n != want {
			t.Fatalf("%s count=%d expected=%d err=%v", kind, n, want, err)
		}
	}
	var strikes int64
	if err := db.Model(&models.DonateViolation{}).Count(&strikes).Error; err != nil || strikes != 1 {
		t.Fatal(strikes, err)
	}
}

// 覆盖两个批次的边界，只核对每个目标的调用和记录，不测吞吐。
func TestDomainHealthSecondBatchKeepsEveryResult(t *testing.T) {
	db := domainHealthTestDB(t)
	rows := make([]models.Domain, 101)
	for i := range rows {
		rows[i] = models.Domain{Domain: fmt.Sprintf("d%03d.example.test", i), Mode: models.DomainModePublic, Active: true}
	}
	if err := db.Create(&rows).Error; err != nil {
		t.Fatal(err)
	}
	run := models.DomainCheckRun{StartedAt: time.Now(), Status: DomainCheckStatusRunning, Trigger: DomainCheckTriggerManual}
	if err := db.Create(&run).Error; err != nil {
		t.Fatal(err)
	}
	checker := domain.DNSChecker{DB: db, ProbeRunner: fakeDNSProbeRunner{verified: true, records: []string{"mx.example.test"}}}
	job := NewDomainHealthJob(db, checker, nil)
	job.executeRun(context.Background(), run.ID, models.DomainCheckSettings{MaxConcurrency: 2, TimeoutMS: 1000})
	if err := db.First(&run, run.ID).Error; err != nil || run.Checked != 101 || run.Passed != 101 || run.Total != 101 || run.Status != DomainCheckStatusSuccess {
		t.Fatal(run, err)
	}
	var n int64
	if err := db.Model(&models.DomainCheckResultRecord{}).Where("run_id = ?", run.ID).Distinct("domain_id").Count(&n).Error; err != nil || n != 101 {
		t.Fatal(n, err)
	}
}

func TestDomainHealthTimeoutNeverReleasesOrPenalizes(t *testing.T) {
	db := domainHealthPoolTestDB(t)
	owner := models.User{Email: "owner@example.test", Enabled: true, Role: models.UserRoleUser}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	d := models.Domain{Domain: "example.test", Mode: models.DomainModePublic, OwnerID: &owner.ID, Active: true, WildcardRequested: true, PoolMembership: models.PoolMembershipSuspended, PoolOrigin: models.PoolOriginUser, HealthFailureCount: 2, LastHealthStatus: DomainHealthStatusUnhealthy}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	expired := now.Add(-time.Hour)
	paused := expired.Add(-7 * 24 * time.Hour)
	l := models.DonateDomainLedger{UserID: owner.ID, DomainID: &d.ID, Domain: d.Domain, Status: models.DonateLedgerActive, PausedAt: &paused, RepairUntil: &expired, SuspendedAt: &paused}
	if err := db.Create(&l).Error; err != nil {
		t.Fatal(err)
	}
	r := models.DomainCheckRun{StartedAt: now, Status: DomainCheckStatusRunning, Trigger: DomainCheckTriggerManual}
	if err := db.Create(&r).Error; err != nil {
		t.Fatal(err)
	}
	timeout := domain.CheckResult{DNSStatus: domain.DNSStatusNotFound, DNSChecks: []domain.DNSProbe{{Error: "timeout"}}}
	j := NewDomainHealthJob(db, domain.DNSChecker{DB: db, ProbeRunner: donationProbe{root: timeout, wild: timeout}}, nil)
	j.executeRun(context.Background(), r.ID, models.DomainCheckSettings{MaxConcurrency: 1})
	if err := db.First(&r, r.ID).Error; err != nil || r.Checked != 1 || r.Failed != 0 || r.Passed != 0 {
		t.Fatal(r, err)
	}
	if err := db.First(&d, d.ID).Error; err != nil || d.PoolMembership != models.PoolMembershipSuspended || d.HealthFailureCount != 2 {
		t.Fatal(d, err)
	}
	var n int64
	if err := db.Model(&models.DonateViolation{}).Count(&n).Error; err != nil || n != 0 {
		t.Fatal(n, err)
	}
}
