package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"jovemail/internal/domain"
	"jovemail/internal/domainpool"
	"jovemail/internal/jobs"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
)

type manualMXProbe func(string) domain.CheckResult

func (p manualMXProbe) CheckMX(_ context.Context, host, _ string, _ domain.CheckOptions) (domain.CheckResult, error) {
	return p(host), nil
}

func invokeManualMX(t *testing.T, h *Handler, d models.Domain, admin bool) domain.CheckResult {
	t.Helper()
	var rec *httptest.ResponseRecorder
	if admin {
		id := strconv.FormatUint(uint64(d.ID), 10)
		req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/admin/domains/"+id+"/check-mx", nil)
		rec = serveMatchedRoute(http.MethodPost, "/api/admin/domains/:id/check-mx", &models.User{ID: 99, Role: models.UserRoleAdmin, IsRoot: true, Enabled: true}, h.adminCheckDomainMX, req)
	} else {
		rec = httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/domains/check-mx", strings.NewReader(`{"domain":"`+d.Domain+`"}`))
		c.Set(userContext, &models.User{ID: *d.OwnerID, Role: models.UserRoleUser, Enabled: true})
		h.checkMX(c)
	}
	var body struct {
		Data domain.CheckResult `json:"data"`
	}
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &body) != nil || body.Data.Domain != d.Domain {
		t.Fatalf("admin=%t status=%d body=%s", admin, rec.Code, rec.Body.String())
	}
	return body.Data
}

func TestManualMXDonationHealthAcrossOwnerAndAdmin(t *testing.T) {
	db := donateHTTPDB(t)
	if err := db.AutoMigrate(&models.DomainCheckSettings{}); err != nil {
		t.Fatal(err)
	}
	if _, err := jobs.SaveDomainCheckSettings(db, models.DomainCheckSettings{FailureThreshold: 2, RecoveryThreshold: 2}); err != nil {
		t.Fatal(err)
	}
	const day = 24 * time.Hour
	entry := time.Date(2026, 3, 1, 9, 0, 0, 0, time.UTC)
	eligible, commitment := entry.Add(7*day), entry.Add(30*day)
	now := eligible
	db.NowFunc = func() time.Time { return now }
	owner := uint(7)
	prior := models.DomainCheckRun{StartedAt: entry, Status: jobs.DomainCheckStatusSuccess, Trigger: jobs.DomainCheckTriggerSchedule}
	if err := db.Create(&prior).Error; err != nil {
		t.Fatal(err)
	}
	d := models.Domain{Domain: "donated.test", OwnerID: &owner, Active: true, Mode: models.DomainModePublic,
		PoolOrigin: models.PoolOriginUser, PoolMembership: models.PoolMembershipIn, DonatedAt: &entry,
		MXVerified: true, WildcardEnabled: true, LastHealthStatus: jobs.DomainHealthStatusHealthy, LastHealthRunID: &prior.ID}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	ledger := models.DonateDomainLedger{Domain: d.Domain, DomainID: &d.ID, UserID: owner, Status: models.DonateLedgerActive,
		EligibleFrom: eligible, CommitUntil: &commitment, RepairDays: 7, ViolationDays: 90, RewardEligible: true, RewardDraws: 3}
	if err := db.Create(&ledger).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.DonateAccount{UserID: owner, GrowingSince: &eligible}).Error; err != nil {
		t.Fatal(err)
	}
	good := domain.CheckResult{DNSStatus: domain.DNSStatusVerified, MXVerified: true, MXRecords: []string{"mx.example.test"}}
	bad := domain.CheckResult{DNSStatus: domain.DNSStatusMisconfigured, MXRecords: []string{"wrong.example.test"}}
	timeout := domain.CheckResult{DNSStatus: domain.DNSStatusNotFound, DNSChecks: []domain.DNSProbe{{Error: "timeout"}}}
	var wild domain.CheckResult
	checker := domain.DNSChecker{DB: db, ProbeRunner: manualMXProbe(func(host string) domain.CheckResult {
		if host == d.Domain {
			return good
		}
		return wild
	})}
	h := &Handler{DB: db, DNSChecker: checker, DomainHealth: jobs.NewDomainHealthJob(db, checker, nil)}
	check := func(days int, admin bool, result domain.CheckResult, failures, recoveries int, membership string, growth int64, growing bool) models.DonateDomainLedger {
		t.Helper()
		now, wild = eligible.Add(time.Duration(days)*day), result
		if got := invokeManualMX(t, h, d, admin); !got.WildcardChecked {
			t.Fatal("donation check omitted wildcard")
		}
		var saved models.Domain
		if err := db.First(&saved, d.ID).Error; err != nil {
			t.Fatal(err)
		}
		if saved.PoolMembership != membership || saved.HealthFailureCount != failures || saved.HealthRecoveryCount != recoveries ||
			!saved.MXVerified || saved.WildcardEnabled != (membership == models.PoolMembershipIn) || saved.LastHealthRunID == nil || *saved.LastHealthRunID != prior.ID {
			t.Fatalf("day %d admin=%t membership=%s failures=%d recoveries=%d root=%t wildcard=%t run=%v", days, admin, saved.PoolMembership, saved.HealthFailureCount, saved.HealthRecoveryCount, saved.MXVerified, saved.WildcardEnabled, saved.LastHealthRunID)
		}
		got, err := domainpool.ReadSummary(db, owner, domainpool.MachineConfig{}, now)
		if err != nil || got.Growing != growing || got.GrowthDays != growth {
			t.Fatalf("day %d growth=%+v err=%v", days, got, err)
		}
		var current models.DonateDomainLedger
		if err := db.First(&current, ledger.ID).Error; err != nil {
			t.Fatal(err)
		}
		return current
	}
	check(0, true, timeout, 0, 0, "in", 0, true)
	warning := check(1, false, bad, 1, 0, "suspended", 1, true)
	if warning.SuspendedAt == nil || warning.PausedAt != nil || warning.QualifiedAt == nil {
		t.Fatalf("wrong warning or qualification: %+v", warning)
	}
	check(2, false, timeout, 1, 0, "suspended", 2, true)
	paused := check(3, true, bad, 2, 0, "suspended", 3, false)
	if paused.PausedAt == nil || !paused.PausedAt.Equal(now) || paused.RepairUntil == nil || !paused.RepairUntil.Equal(now.Add(7*day)) {
		t.Fatalf("wrong pause: %+v", paused)
	}
	check(4, true, good, 0, 1, "suspended", 3, false)
	check(5, false, timeout, 0, 1, "suspended", 3, false)
	resumed := check(6, false, good, 0, 2, "in", 3, true)
	if resumed.PausedAt != nil || resumed.CommitUntil == nil || !resumed.CommitUntil.Equal(commitment.Add(3*day)) {
		t.Fatalf("wrong recovery: %+v", resumed)
	}
	check(7, true, bad, 1, 0, "suspended", 4, true)
	check(8, false, bad, 2, 0, "suspended", 5, false)
	check(15, true, timeout, 2, 0, "suspended", 5, false)
	exited := check(16, false, bad, 3, 0, "none", 5, false)
	if exited.Status != models.DonateLedgerExitedMX || exited.QualifiedAt == nil || !exited.QualifiedAt.Equal(eligible) {
		t.Fatalf("wrong exit or lost qualification: %+v", exited)
	}
	if err := jobs.RunDonateGrowth(db, now); err != nil {
		t.Fatal(err)
	}
	got, err := domainpool.ReadSummary(db, owner, domainpool.MachineConfig{}, now)
	if err != nil || got.DrawsAvailable != 3 {
		t.Fatalf("qualified reward after exit: %+v err=%v", got, err)
	}
	var strikes int64
	if err := domainpool.ActiveViolations(db, owner, now).Count(&strikes).Error; err != nil || strikes != 1 {
		t.Fatalf("violations=%d err=%v", strikes, err)
	}
	for kind, want := range map[string]int64{"DONATE_MX_WARNING": 2, "DONATE_PAUSED": 2, "MX_RECOVERED": 1, "DONATE_EXITED_MX": 1} {
		var count int64
		if err := db.Model(&models.Notification{}).Where("user_id = ? AND type = ?", owner, kind).Count(&count).Error; err != nil || count != want {
			t.Fatalf("%s notifications=%d want=%d err=%v", kind, count, want, err)
		}
	}
}

func TestManualMXLateOrdinaryResultCannotChangeNewDonation(t *testing.T) {
	db := httpTestDB(t)
	owner := uint(7)
	d := models.Domain{Domain: "joined.test", OwnerID: &owner, Active: true, Mode: models.DomainModePublic,
		MXVerified: true, WildcardEnabled: true, LastHealthStatus: jobs.DomainHealthStatusHealthy}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	checker := domain.DNSChecker{DB: db, ProbeRunner: manualMXProbe(func(host string) domain.CheckResult {
		if host == d.Domain {
			// 旧验证请求仍在等 DNS，另一请求已将该域名捐入池。
			if err := db.Model(&d).Updates(map[string]any{"pool_origin": models.PoolOriginUser, "pool_membership": models.PoolMembershipIn, "donated_at": time.Now()}).Error; err != nil {
				t.Fatal(err)
			}
		}
		return domain.CheckResult{DNSStatus: domain.DNSStatusMisconfigured, MXRecords: []string{"wrong.example.test"}}
	})}
	invokeManualMX(t, &Handler{DB: db, DNSChecker: checker}, d, true)
	var saved models.Domain
	if err := db.First(&saved, d.ID).Error; err != nil || !domainpool.IsDonation(saved) || !saved.MXVerified || !saved.WildcardEnabled || saved.LastMXCheckAt != nil {
		t.Fatalf("late ordinary check overwrote new donation: %+v err=%v", saved, err)
	}
}

func TestManualMXInitialBindingKeepsSingleSideVerification(t *testing.T) {
	db := httpTestDB(t)
	owner := uint(7)
	deadline := time.Now().Add(time.Hour)
	d := models.Domain{Domain: "initial.test", OwnerID: &owner, Active: true, Mode: models.DomainModePrivate,
		PendingDeleteAt: &deadline, WildcardRequested: true, MXAutoRetryEnabled: true}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	h := &Handler{DB: db, DNSChecker: domain.DNSChecker{DB: db, ProbeRunner: manualMXProbe(func(host string) domain.CheckResult {
		if host == d.Domain {
			return domain.CheckResult{DNSStatus: domain.DNSStatusMisconfigured, MXRecords: []string{"wrong.example.test"}}
		}
		return domain.CheckResult{DNSStatus: domain.DNSStatusVerified, MXVerified: true}
	})}}
	invokeManualMX(t, h, d, false)
	var saved models.Domain
	if err := db.First(&saved, d.ID).Error; err != nil || saved.MXVerified || !saved.WildcardEnabled || saved.PendingDeleteAt != nil || saved.FirstVerifiedAt == nil || saved.MXAutoRetryEnabled || saved.HealthRecoveryCount != 0 {
		t.Fatalf("ordinary verification changed: %+v err=%v", saved, err)
	}
}
