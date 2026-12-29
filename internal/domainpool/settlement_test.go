package domainpool

import (
	"errors"
	"fmt"
	"math"
	"sync"
	"testing"
	"time"

	"gorm.io/gorm"
	"jovemail/internal/billing"
	"jovemail/internal/models"
)

func TestPostingFailureLeavesQualificationAndDrawBalance(t *testing.T) {
	db := donateTestDB(t)
	u := newDonor(t, db, "first@example.test")
	v := newDonor(t, db, "second@example.test")
	a := newDonationDomain(t, db, u.ID, "example.com")
	b := newDonationDomain(t, db, v.ID, "example.cn")
	l := admit(t, db, u, a, start)
	admit(t, db, v, b, start)
	failing := true
	if err := db.Callback().Create().Before("gorm:create").Register("test:rewards", func(tx *gorm.DB) {
		if row, ok := tx.Statement.Dest.(*models.CreditLedger); ok && row.UserID == u.ID && failing {
			tx.AddError(errors.New("simulated failure"))
		}
	}); err != nil {
		t.Fatal(err)
	}
	now := start.Add(7 * day)
	if err := ProcessDue(db, now); err == nil {
		t.Fatal("expected wallet posting failure")
	}
	if err := db.First(&l, l.ID).Error; err != nil || l.QualifiedAt == nil || l.GrantedAt != nil {
		t.Fatal(l, err)
	}
	if summary(t, db, u.ID, now).DrawsAvailable != 0 || summary(t, db, v.ID, now).DrawsAvailable != 3 {
		t.Fatal("failed reward credited or healthy ledger starved")
	}
	exit(t, db, a, now)
	countStrikes(t, db, u.ID, now, 1)
	failing = false
	if err := ProcessDue(db, now.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if err := ProcessDue(db, now.Add(day)); err != nil {
		t.Fatal(err)
	}
	if summary(t, db, u.ID, now).DrawsAvailable != 3 {
		t.Fatal("missing or repeated credit")
	}
	setPool(t, db, PrizeSpec{ID: "money", Kind: models.DonatePrizeBalance, Cents: 27, Weight: 1})
	failing = true
	if err := db.Transaction(func(tx *gorm.DB) error { _, err := DrawOnce(tx, u.ID, now); return err }); err == nil {
		t.Fatal("failed draw posted")
	}
	var n int64
	if err := db.Model(&models.DonateDomainDraw{}).Count(&n).Error; err != nil || n != 0 || summary(t, db, u.ID, now).DrawsAvailable != 3 {
		t.Fatal(n, err)
	}
}

func TestRewardAndDrawWalletReconcileAfterRetry(t *testing.T) {
	db := donateTestDB(t)
	u := newDonor(t, db, "reconcile@example.test")
	d := newDonationDomain(t, db, u.ID, "example.com")
	l := admit(t, db, u, d, start)
	exit(t, db, d, l.EligibleFrom.Add(day))
	// 维护任务可能在退出前取时，不能把之后才满期的奖励记到账期以前。
	if err := ProcessDue(db, l.EligibleFrom.Add(-time.Second)); err != nil {
		t.Fatal(err)
	}
	if got := summary(t, db, u.ID, l.EligibleFrom); got.DrawsAvailable != 0 {
		t.Fatalf("maintenance backdated a future award: %+v", got)
	}
	now := l.EligibleFrom.Add(2 * day)
	for range 2 {
		if err := ProcessDue(db, now); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.First(&l, l.ID).Error; err != nil || l.GrantedAt == nil || !l.GrantedAt.Equal(now) {
		t.Fatal(l, err)
	}
	base := fmt.Sprintf("donate-base-%d", l.ID)
	want := map[string]billing.Balance{base: {Cents: 103, Calls: 101}}
	for i, prize := range []PrizeSpec{
		{ID: "money", Kind: models.DonatePrizeBalance, Cents: 27, Weight: 1},
		{ID: "calls", Kind: models.DonatePrizeAPICalls, APICalls: 123, Weight: 1},
	} {
		setPool(t, db, prize)
		var result DrawResult
		if err := db.Transaction(func(tx *gorm.DB) error {
			var err error
			result, err = DrawOnce(tx, u.ID, now)
			return err
		}); err != nil || !result.Granted || result.Prize != prize || result.DrawsAvailable != int64(2-i) {
			t.Fatal(result, err)
		}
		want[fmt.Sprintf("donate-draw-%d", result.DrawID)] = billing.Balance{Cents: prize.Cents, Calls: prize.APICalls}
	}
	if err := ProcessDue(db, now.Add(10*day)); err != nil {
		t.Fatal(err)
	}
	if got := summary(t, db, u.ID, now.Add(10*day)); got.Growing || got.GrowthDays != 1 || got.DrawsAvailable != 1 {
		t.Fatalf("wrong account after another settlement: %+v", got)
	}
	balance, err := billing.WalletBalance(db, u.ID)
	if err != nil || balance.Cents != 130 || balance.Calls != 224 {
		t.Fatal(balance, err)
	}
	var postings []models.CreditLedger
	if err := billing.WalletEntries(db, u.ID).Find(&postings).Error; err != nil || len(postings) != len(want) {
		t.Fatal(postings, err)
	}
	for _, post := range postings {
		values, ok := want[post.RefID]
		if !ok || post.Reason != models.CreditReasonDonateReward || post.DeltaCents != values.Cents || post.DeltaCalls != values.Calls {
			t.Fatal("unexpected credit", post)
		}
		var op models.WalletOperation
		if err := db.First(&op, post.OperationID).Error; err != nil || op.UserID != u.ID || op.Ref != post.RefID || op.Kind != post.Reason || op.Cents != values.Cents || op.Calls != values.Calls || op.Status != "delivered" {
			t.Fatalf("posting %d disagrees with operation %d: %v", post.ID, post.OperationID, err)
		}
		delete(want, post.RefID)
	}
}

func TestPoolValidationAndOverflow(t *testing.T) {
	m, _ := ParseMachine(testMachine)
	for _, raw := range []string{`{"levels":[],"prizes":[]}`, testMachine + `{}`, `{"base_draws":1,"levels":[{"name":"a","days":0,"factor_bps":10000}],"prizes":[{"id":"x","kind":"quota_delta","weight":1}]}`} {
		if ValidateMachineJSON(raw, nil) == nil {
			t.Fatal("invalid rules accepted")
		}
	}
	for _, prizes := range [][]PrizeSpec{
		{{ID: "a", Kind: models.DonatePrizeRedraw, Weight: 10}},
		{{ID: "a", Kind: models.DonatePrizeEmpty, Weight: 1, Disabled: true}},
		{{ID: "a", Kind: models.DonatePrizeEmpty, Weight: math.MaxInt64}, {ID: "b", Kind: models.DonatePrizeEmpty, Weight: 1}},
		{{ID: "a", Kind: models.DonatePrizeAPICalls, Weight: 1, APICalls: 10, Cents: 40}},
	} {
		if err := validatePool(prizes, nil); err == nil {
			t.Fatal(prizes)
		}
	}
	m.BaseCents = math.MaxInt64
	if _, _, _, err := m.award(m.Levels[1]); err == nil {
		t.Fatal("overflow accepted")
	}
	if value, _, _, err := m.award(m.Levels[0]); err != nil || value != math.MaxInt64 {
		t.Fatal("intermediate product overflow")
	}
}

func TestWithdrawalAndOverdueMXHaveOneExit(t *testing.T) {
	db := donateTestDB(t)
	u := newDonor(t, db, "donor@example.test")
	d := newDonationDomain(t, db, u.ID, "example.com")
	l := admit(t, db, u, d, start)
	health(t, db, d, false, true, start.Add(8*day))
	now := start.Add(15 * day)
	outcomes := make(chan error, 2)
	var group sync.WaitGroup
	for _, manual := range []bool{true, false} {
		group.Add(1)
		go func() {
			defer group.Done()
			outcomes <- db.Transaction(func(tx *gorm.DB) error {
				if manual {
					return ExitAt(tx, d, models.DonateWipeReasonUserLeave, now)
				}
				current, err := lockDomain(tx, d.ID)
				if err != nil {
					return err
				}
				_, err = ApplyDonationHealth(tx, current, false, true, now)
				return err
			})
		}()
	}
	group.Wait()
	close(outcomes)
	accepted := 0
	for err := range outcomes {
		if err == nil {
			accepted++
		} else if !errors.Is(err, ErrNotInPool) {
			t.Fatal(err)
		}
	}
	if accepted != 1 {
		t.Fatalf("exit committed %d times", accepted)
	}
	if err := db.First(&l, l.ID).Error; err != nil || l.ExitedAt == nil || l.QualifiedAt == nil {
		t.Fatal(l, err)
	}
	countStrikes(t, db, u.ID, now, 1)
	if err := ProcessDue(db, now); err != nil {
		t.Fatal(err)
	}
	if got := summary(t, db, u.ID, now); got.DrawsAvailable != 3 || got.GrowthDays != 1 {
		t.Fatal(got)
	}
}

func TestNewEntryRejectsDelayedWithdrawalAndUsesLivePool(t *testing.T) {
	db := donateTestDB(t)
	u := newDonor(t, db, "a@example.test")
	d := newDonationDomain(t, db, u.ID, "example.com")
	admit(t, db, u, d, start)
	var old models.Domain
	if err := db.First(&old, d.ID).Error; err != nil {
		t.Fatal(err)
	}
	exit(t, db, old, start.Add(day))
	admit(t, db, u, d, start.Add(2*day))
	if err := db.Transaction(func(tx *gorm.DB) error { return ExitAt(tx, old, models.DonateWipeReasonUserLeave, start.Add(3*day)) }); !errors.Is(err, ErrOfferChanged) {
		t.Fatal(err)
	}
	now := start.Add(9 * day)
	if err := ProcessDue(db, now); err != nil {
		t.Fatal(err)
	}
	setPool(t, db, PrizeSpec{ID: "next", Kind: models.DonatePrizeEmpty, Weight: 1}, PrizeSpec{ID: "old", Kind: models.DonatePrizeBalance, Cents: 20, Weight: 1, Disabled: true})
	var result DrawResult
	if err := db.Transaction(func(tx *gorm.DB) error { var err error; result, err = DrawOnce(tx, u.ID, now); return err }); err != nil || result.Granted || result.Prize.ID != "next" || result.DrawsAvailable != 2 {
		t.Fatal(result, err)
	}
	setPool(t, db, PrizeSpec{ID: "next", Kind: models.DonatePrizeBalance, Cents: 20, Weight: 1})
	var first models.DonateDomainDraw
	if err := db.First(&first, result.DrawID).Error; err != nil || first.PrizeKind != models.DonatePrizeEmpty {
		t.Fatal(first, err)
	}
	if err := db.Transaction(func(tx *gorm.DB) error { var err error; result, err = DrawOnce(tx, u.ID, now); return err }); err != nil || !result.Granted || result.Prize.Cents != 20 || result.DrawsAvailable != 1 {
		t.Fatal(result, err)
	}
}

func TestPreviouslyQualifiedAwardDoesNotWaitForRecovery(t *testing.T) {
	db := donateTestDB(t)
	u := newDonor(t, db, "before@example.test")
	d := newDonationDomain(t, db, u.ID, "example.cn")
	admit(t, db, u, d, start)
	health(t, db, d, false, false, start.Add(8*day))
	health(t, db, d, false, true, start.Add(9*day))
	if err := ProcessDue(db, start.Add(10*day)); err != nil {
		t.Fatal(err)
	}
	if s := summary(t, db, u.ID, start.Add(10*day)); s.DrawsAvailable != 3 || s.GrowthDays != 2 {
		t.Fatal(s)
	}
}

func TestRedrawReturnsExactlyOneAndDoesNotReapplyMultiplier(t *testing.T) {
	db := donateTestDB(t)
	u := newDonor(t, db, "redraw@example.test")
	if err := db.Create(&models.DonateAccount{UserID: u.ID, DrawsAvailable: 1, BonusDays: 15}).Error; err != nil {
		t.Fatal(err)
	}
	setPool(t, db, PrizeSpec{ID: "again", Kind: models.DonatePrizeRedraw, Weight: 1}, PrizeSpec{ID: "empty", Kind: models.DonatePrizeEmpty, Weight: 1})
	var result DrawResult
	if err := db.Transaction(func(tx *gorm.DB) error {
		var err error
		result, err = drawOnce(tx, u.ID, "", start, func(pool []PrizeSpec) (PrizeSpec, error) { return pool[0], nil })
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if result.Prize.Kind != models.DonatePrizeRedraw || result.DrawsAvailable != 1 || summary(t, db, u.ID, start).DrawsAvailable != 1 {
		t.Fatal(result)
	}
	var n int64
	if err := db.Model(&models.DonateDomainDraw{}).Count(&n).Error; err != nil || n != 1 {
		t.Fatal(n, err)
	}
}
