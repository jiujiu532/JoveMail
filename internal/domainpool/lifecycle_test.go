package domainpool

import (
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"gorm.io/gorm"
	"jovemail/internal/models"
	"jovemail/internal/quota"
)

var start = time.Date(2026, 3, 1, 11, 30, 0, 0, time.UTC)

func admit(t *testing.T, db *gorm.DB, u models.User, d models.Domain, at time.Time) models.DonateDomainLedger {
	t.Helper()
	var l models.DonateDomainLedger
	if err := db.Transaction(func(tx *gorm.DB) error { var err error; l, err = DonateAt(tx, u.ID, d.ID, nil, at); return err }); err != nil {
		t.Fatal(err)
	}
	return l
}
func health(t *testing.T, db *gorm.DB, d models.Domain, pass, confirm bool, at time.Time) string {
	t.Helper()
	var event string
	if err := db.Transaction(func(tx *gorm.DB) error {
		fresh, err := lockDomain(tx, d.ID)
		if err != nil {
			return err
		}
		event, err = ApplyDonationHealth(tx, fresh, pass, confirm, at)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	return event
}
func exit(t *testing.T, db *gorm.DB, d models.Domain, at time.Time) {
	t.Helper()
	if err := db.Transaction(func(tx *gorm.DB) error { return ExitAt(tx, d, models.DonateWipeReasonUserLeave, at) }); err != nil {
		t.Fatal(err)
	}
}
func summary(t *testing.T, db *gorm.DB, id uint, now time.Time) Summary {
	t.Helper()
	m, _ := ParseMachine(testMachine)
	s, err := ReadSummary(db, id, m, now)
	if err != nil {
		t.Fatal(err)
	}
	return s
}
func countStrikes(t *testing.T, db *gorm.DB, id uint, now time.Time, want int64) {
	t.Helper()
	var n int64
	if err := ActiveViolations(db, id, now).Count(&n).Error; err != nil || n != want {
		t.Fatalf("strikes %d want %d err %v", n, want, err)
	}
}
func TestAccountGrowthUnionPausesAndCommitment(t *testing.T) {
	db := donateTestDB(t)
	u := newDonor(t, db, "a@example.test")
	a := newDonationDomain(t, db, u.ID, "example.com")
	b := newDonationDomain(t, db, u.ID, "example.cn")
	la := admit(t, db, u, a, start)
	admit(t, db, u, b, start.Add(5*day))
	if got := health(t, db, a, false, false, start.Add(2*day)); got != "DONATE_MX_WARNING" {
		t.Fatal(got)
	}
	health(t, db, a, false, true, start.Add(3*day))
	health(t, db, a, false, true, start.Add(4*day))
	health(t, db, a, true, true, start.Add(5*day))
	if err := db.First(&la, la.ID).Error; err != nil {
		t.Fatal(err)
	}
	if !la.EligibleFrom.Equal(start.Add(9*day)) || la.CommitUntil == nil || !la.CommitUntil.Equal(start.Add(32*day)) {
		t.Fatalf("double pause %+v", la)
	}
	if got := summary(t, db, u.ID, start.Add(20*day)); got.GrowthDays != 11 || got.Stage != "next" {
		t.Fatalf("growth %+v", got)
	}
	health(t, db, a, false, true, start.Add(22*day))
	health(t, db, b, false, true, start.Add(22*day))
	health(t, db, a, true, true, start.Add(24*day))
	if got := summary(t, db, u.ID, start.Add(32*day)); got.GrowthDays != 21 {
		t.Fatalf("paused growth %+v", got)
	}
	exit(t, db, a, start.Add(32*day))
	countStrikes(t, db, u.ID, start.Add(32*day), 1)
	countStrikes(t, db, u.ID, start.Add(122*day), 0)
}
func TestAwardLockedRoundingOnceAndSameNameAfterTransfer(t *testing.T) {
	db := donateTestDB(t)
	u := newDonor(t, db, "a@example.test")
	v := newDonor(t, db, "b@example.test")
	a := newDonationDomain(t, db, u.ID, "example.com")
	b := newDonationDomain(t, db, u.ID, "example.cn")
	admit(t, db, u, a, start)
	l := admit(t, db, u, b, start.Add(18*day))
	if l.RewardCents != 155 || l.RewardAPICalls != 151 || l.RewardDraws != 4 {
		t.Fatalf("wrong rounding %+v", l)
	}
	exit(t, db, b, start.Add(26*day))
	countStrikes(t, db, u.ID, start.Add(26*day), 1)
	if err := db.Model(&b).Update("owner_id", v.ID).Error; err != nil {
		t.Fatal(err)
	}
	second := admit(t, db, v, b, start.Add(27*day))
	if second.RewardEligible || second.CommitUntil != nil || second.RewardDraws != 0 {
		t.Fatalf("second entitlement %+v", second)
	}
	if err := db.Model(&models.DonateRewardSettings{}).Where("id = 1").Update("machine_json", DefaultMachineJSON()).Error; err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err := ProcessDue(db, start.Add(40*day)); err != nil {
			t.Fatal(err)
		}
	}
	if s := summary(t, db, u.ID, start.Add(40*day)); s.DrawsAvailable != 7 {
		t.Fatalf("draws %+v", s)
	}
	var posts []models.CreditLedger
	if err := db.Order("id").Find(&posts).Error; err != nil || len(posts) != 2 || posts[1].DeltaCents != 155 || posts[1].DeltaCalls != 151 || posts[1].UserID != u.ID {
		t.Fatalf("posts %+v err=%v", posts, err)
	}
	if s := summary(t, db, v.ID, start.Add(40*day)); s.GrowthDays != 6 || s.DrawsAvailable != 0 {
		t.Fatalf("second growth %+v", s)
	}
	exit(t, db, b, start.Add(40*day))
	countStrikes(t, db, v.ID, start.Add(40*day), 0)
}
func TestWithdrawalBeforeQualificationAndMXExit(t *testing.T) {
	db := donateTestDB(t)
	u := newDonor(t, db, "a@example.test")
	a := newDonationDomain(t, db, u.ID, "example.com")
	admit(t, db, u, a, start)
	exit(t, db, a, start.Add(7*day-time.Second))
	l := admit(t, db, u, a, start.Add(8*day))
	if !l.RewardEligible || !l.EligibleFrom.Equal(start.Add(15*day)) {
		t.Fatal(l)
	}
	health(t, db, a, false, true, start.Add(10*day))
	health(t, db, a, false, true, start.Add(16*day))
	countStrikes(t, db, u.ID, start.Add(16*day), 0)
	if got := health(t, db, a, false, true, start.Add(17*day)); got != "DONATE_EXITED_MX" {
		t.Fatal(got)
	}
	countStrikes(t, db, u.ID, start.Add(17*day), 1)
	if err := ProcessDue(db, start.Add(20*day)); err != nil {
		t.Fatal(err)
	}
	if s := summary(t, db, u.ID, start.Add(20*day)); s.DrawsAvailable != 0 || s.GrowthDays != 0 {
		t.Fatal(s)
	}
}
func TestViolationsExpireAndReleaseWithoutForfeiture(t *testing.T) {
	db := donateTestDB(t)
	u := newDonor(t, db, "a@example.test")
	var domains []models.Domain
	for i := 0; i < 20; i++ {
		d := newDonationDomain(t, db, u.ID, fmt.Sprintf("example%d.com", i))
		admit(t, db, u, d, start)
		domains = append(domains, d)
	}
	for _, d := range domains {
		health(t, db, d, false, true, start.Add(day))
		health(t, db, d, false, true, start.Add(8*day))
	}
	countStrikes(t, db, u.ID, start.Add(9*day), 20)
	d := newDonationDomain(t, db, u.ID, "other.com")
	if _, err := Preview(db, d, u.ID, start.Add(9*day)); !errors.Is(err, ErrDonateBlocked) {
		t.Fatal(err)
	}
	if _, err := Preview(db, d, u.ID, start.Add(98*day)); err != nil {
		t.Fatal(err)
	}
	if err := db.Transaction(func(tx *gorm.DB) error { return ReleaseViolations(tx, u.ID, 98, start.Add(9*day)) }); err != nil {
		t.Fatal(err)
	}
	countStrikes(t, db, u.ID, start.Add(9*day), 0)
	var n int64
	db.Model(&models.DonateViolation{}).Where("released_by = ?", 98).Count(&n)
	if n != 20 {
		t.Fatal(n)
	}
}
func setPool(t *testing.T, db *gorm.DB, p ...PrizeSpec) {
	t.Helper()
	m, _ := ParseMachine(testMachine)
	m.Prizes = p
	raw, _ := json.Marshal(m)
	if err := ValidateMachineJSON(string(raw), db); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&models.DonateRewardSettings{}).Where("id = 1").Update("machine_json", string(raw)).Error; err != nil {
		t.Fatal(err)
	}
}
func TestDrawAfterExitAndLastDrawConcurrent(t *testing.T) {
	db := donateTestDB(t)
	u := newDonor(t, db, "a@example.test")
	d := newDonationDomain(t, db, u.ID, "example.com")
	admit(t, db, u, d, start)
	exit(t, db, d, start.Add(7*day))
	if err := ProcessDue(db, start.Add(9*day)); err != nil {
		t.Fatal(err)
	}
	setPool(t, db, PrizeSpec{ID: "boost", Kind: models.DonatePrizeGrowthBoost, Days: 99, Weight: 1})
	for i := 0; i < 2; i++ {
		if err := db.Transaction(func(tx *gorm.DB) error { _, err := DrawOnce(tx, u.ID, start.Add(10*day)); return err }); err != nil {
			t.Fatal(err)
		}
	}
	setPool(t, db, PrizeSpec{ID: "api", Kind: models.DonatePrizeAPICalls, APICalls: 200, Weight: 1})
	var wg sync.WaitGroup
	errs := make(chan error, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs <- db.Transaction(func(tx *gorm.DB) error { _, err := DrawOnce(tx, u.ID, start.Add(10*day)); return err })
		}()
	}
	wg.Wait()
	close(errs)
	ok, denied := 0, 0
	for err := range errs {
		if err == nil {
			ok++
		} else if errors.Is(err, ErrDrawUnavailable) {
			denied++
		} else {
			t.Fatal(err)
		}
	}
	if ok != 1 || denied != 1 {
		t.Fatal(ok, denied)
	}
	if s := summary(t, db, u.ID, start.Add(10*day)); s.BonusDays != 198 || s.FactorBPS != 15000 || s.DrawsAvailable != 0 {
		t.Fatal(s)
	}
	var final models.CreditLedger
	if err := db.Last(&final).Error; err != nil || final.DeltaCalls != 200 {
		t.Fatal(final, err)
	}
}
func TestGrantPrizePlanExtendsSameTier(t *testing.T) {
	db := donateTestDB(t)
	u := newDonor(t, db, "a@example.test")
	plan := models.Plan{Code: models.PlanCodePlus, Name: "plus", IsActive: true, QuotaJSON: "{}"}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := quota.CreateInitialPlanBenefitVersion(db, &plan, 0, time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.DonateAccount{UserID: u.ID, DrawsAvailable: 2}).Error; err != nil {
		t.Fatal(err)
	}
	setPool(t, db, PrizeSpec{ID: "week", Kind: models.DonatePrizePlan, PlanID: plan.ID, PlanDays: 7, Weight: 1})
	now := time.Now().UTC()
	for i := 0; i < 2; i++ {
		if err := db.Transaction(func(tx *gorm.DB) error { _, err := DrawOnce(tx, u.ID, now); return err }); err != nil {
			t.Fatal(err)
		}
	}
	activePlan, expiresAt, err := quota.MembershipAt(db, &u, now)
	if err != nil || activePlan == nil || activePlan.ID != plan.ID || expiresAt == nil || expiresAt.Before(now.AddDate(0, 0, 14).Add(-2*time.Hour)) {
		t.Fatalf("membership plan=%v exp=%v err=%v", activePlan, expiresAt, err)
	}
	var grants []models.MembershipGrant
	if err := db.Where("user_id = ? AND source_kind = ?", u.ID, models.EntitlementSourceDonationDraw).Find(&grants).Error; err != nil || len(grants) != 2 {
		t.Fatalf("donation_draw grants = %d err=%v, want 2", len(grants), err)
	}
	var legacy int64
	if err := db.Model(&models.UserPlanGrant{}).Count(&legacy).Error; err != nil || legacy != 0 {
		t.Fatalf("legacy user_plan_grants = %d err=%v, want 0", legacy, err)
	}
	if err := validatePool([]PrizeSpec{{ID: "permanent", Kind: models.DonatePrizePlan, Weight: 1, PlanID: plan.ID}}, db); err == nil {
		t.Fatal("unlimited plan accepted")
	}
}
