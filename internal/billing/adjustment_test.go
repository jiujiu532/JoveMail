package billing

import (
	"errors"
	"math"
	"sync"
	"testing"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/quota"

	"gorm.io/gorm"
)

func TestRentalWholePlanRoundingAndRollback(t *testing.T) {
	db, u := walletDB(t)
	pro := seedPlan(t, db, "pro", 2990, true)
	plus := seedPlan(t, db, "plus", 990, true)
	pro.RentalDiscountBPS = 1500
	if err := db.Model(&pro).Update("rental_discount_bps", 1500).Error; err != nil {
		t.Fatal(err)
	}
	if _, _, err := quota.PublishPlanBenefitVersionIfChanged(db, &pro, 0, time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	plus.RentalDiscountBPS = 9000
	if err := db.Model(&plus).Update("rental_discount_bps", 9000).Error; err != nil {
		t.Fatal(err)
	}
	if _, _, err := quota.PublishPlanBenefitVersionIfChanged(db, &plus, 0, time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	if err := db.Transaction(func(tx *gorm.DB) error {
		if _, err := quota.GrantEntitlement(tx, nil, quota.GrantRequest{
			UserID: u.ID, PlanID: pro.ID, BenefitID: *pro.CurrentBenefitID,
			SourceKind: models.EntitlementSourceRootAssignment, SourceID: "rent-pro",
			TermKind: models.EntitlementTermPermanent, DurationPolicy: models.DurationPolicyPermanent, GrantedAt: now,
		}); err != nil {
			return err
		}
		_, err := quota.GrantEntitlement(tx, nil, quota.GrantRequest{
			UserID: u.ID, PlanID: plus.ID, BenefitID: *plus.CurrentBenefitID,
			SourceKind: models.EntitlementSourceRootAssignment, SourceID: "rent-plus",
			TermKind: models.EntitlementTermPermanent, DurationPolicy: models.DurationPolicyPermanent, GrantedAt: now,
		})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	quote := func(count int, want int64) {
		t.Helper()
		q, err := QuoteRental(db, u.ID, models.RemoteFamilyOutlook, count)
		if err != nil || q.AmountCents != want || q.DiscountBPS != 1500 {
			t.Fatalf("quote=%+v err=%v want %d", q, err, want)
		}
	}
	quote(2, 0)
	price := models.SystemBillingSettings{ID: 1, OutlookUnitCents: 110}
	if err := db.Create(&price).Error; err != nil {
		t.Fatal(err)
	}
	quote(2, 188)
	seedBalance(t, db, u.ID, 188, 0)
	interrupted := errors.New("inventory unavailable")
	if err := db.Transaction(func(tx *gorm.DB) error {
		fresh, err := ChargeRental(tx, u.ID, "rent", 188)
		if !fresh || err != nil {
			t.Fatalf("charge %v %v", fresh, err)
		}
		return interrupted
	}); !errors.Is(err, interrupted) {
		t.Fatal(err)
	}
	checkBalance(t, db, u.ID, 188, 0)
	for i := range 2 {
		if err := db.Transaction(func(tx *gorm.DB) error {
			fresh, err := ChargeRental(tx, u.ID, "rent", 188)
			if fresh != (i == 0) {
				t.Fatalf("fresh=%v round=%d", fresh, i)
			}
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}
	checkBalance(t, db, u.ID, 0, 0)
	if _, err := QuoteRental(db, u.ID, models.RemoteFamilyGmail, 1); !errors.Is(err, ErrInvalidAmount) {
		t.Fatal(err)
	}
	if _, err := QuoteRental(db, u.ID, models.RemoteFamilyOutlook, 0); !errors.Is(err, ErrInvalidAmount) {
		t.Fatal(err)
	}
	// 目录更新到 9999 bps 并发布新版本后，老用户保持锁定的 1500 bps，新版本持有者按 9999 bps 计价且保底 1 分/个。
	pro.RentalDiscountBPS = 9999
	if err := db.Model(&pro).Update("rental_discount_bps", 9999).Error; err != nil {
		t.Fatal(err)
	}
	if _, _, err := quota.PublishPlanBenefitVersionIfChanged(db, &pro, 0, now); err != nil {
		t.Fatal(err)
	}
	quote(2, 188)
	u2 := seedUser(t, db, "member-v2@example.test")
	if err := db.Transaction(func(tx *gorm.DB) error {
		_, err := quota.GrantEntitlement(tx, nil, quota.GrantRequest{
			UserID: u2.ID, PlanID: pro.ID, BenefitID: *pro.CurrentBenefitID,
			SourceKind: models.EntitlementSourceRootAssignment, SourceID: "rent-pro-v2",
			TermKind: models.EntitlementTermPermanent, DurationPolicy: models.DurationPolicyPermanent, GrantedAt: now,
		})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	q, err := QuoteRental(db, u2.ID, models.RemoteFamilyOutlook, 2)
	if err != nil || q.AmountCents != 2 {
		t.Fatalf("minimum positive amount %+v err %v", q, err)
	}
	if err := db.Model(&price).Update("outlook_unit_cents", int64(math.MaxInt64)).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := QuoteRental(db, u.ID, models.RemoteFamilyOutlook, 2); !errors.Is(err, ErrInvalidAmount) {
		t.Fatal(err)
	}
}

func TestCompensationBoundedByPaidServiceOrder(t *testing.T) {
	db, u := walletDB(t)
	p := seedPlan(t, db, "plus", 990, true)
	order := seedOrder(t, db, u.ID, p.ID, models.OrderStatusPending)
	pay := func(ref string, amount int64) (models.WalletOperation, error) {
		return CompensateOrder(db, order.ID, 34, ref, amount, "service interruption")
	}
	if _, err := pay("unpaid", 200); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatal(err)
	}
	if _, _, err := FulfillOrder(db, order.OrderNo, ""); err != nil {
		t.Fatal(err)
	}
	first, fresh, err := CompensateOrderWithStatus(db, order.ID, 34, "case-1", 200, "service interruption")
	if err != nil || first.ID == 0 || !fresh {
		t.Fatalf("first compensate op=%+v fresh=%v err=%v", first, fresh, err)
	}
	if dup, dupFresh, err := CompensateOrderWithStatus(db, order.ID, 34, "case-1", 200, "service interruption"); err != nil || dup.ID != first.ID || dupFresh {
		t.Fatalf("duplicate %d fresh=%v err %v", dup.ID, dupFresh, err)
	}
	if _, err := pay("case-1", 201); !errors.Is(err, ErrReplayConflict) {
		t.Fatal(err)
	}
	if _, err := pay("case-2", 791); !errors.Is(err, ErrInvalidAmount) {
		t.Fatal(err)
	}
	checkBalance(t, db, u.ID, 200, 0)
	if _, err := pay("case-2", 790); err != nil {
		t.Fatal(err)
	}
	if _, err := pay("case-3", 1); !errors.Is(err, ErrInvalidAmount) {
		t.Fatal(err)
	}
	var row models.CreditLedger
	if err := db.Where("operation_id = ?", first.ID).First(&row).Error; err != nil || row.OrderID != order.ID || row.ActorID != 34 || row.Note != "service interruption" || row.DeltaCents != 200 {
		t.Fatalf("missing compensation trace: %v", err)
	}
	order = models.Order{OrderNo: "deposit", Kind: "topup", AmountCents: 500, UserID: u.ID, Status: models.OrderStatusPaid}
	if err := db.Create(&order).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := pay("not-a-refund", 100); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatal(err)
	}
	checkBalance(t, db, u.ID, 990, 0)
}

func TestExchangeUsageLocalWindowsAndIsolation(t *testing.T) {
	db, u := walletDB(t)
	if err := db.Create(&models.SystemBillingSettings{ID: 1, APIPackCalls: 10, APIPackCents: 50}).Error; err != nil {
		t.Fatal(err)
	}
	policy := models.APIKeyBilling{AutoExchange: true, AllowAPIWallet: true, ExchangeDailyCents: 100, ExchangeMonthlyCents: 100}
	keys := []models.APIKey{{ID: 1, APIKeyBilling: policy}, {ID: 2, APIKeyBilling: policy}, {ID: 3, APIKeyBilling: policy}}
	day := time.Date(2026, 12, 31, 0, 0, 0, 0, time.Local)
	month := day.AddDate(0, 0, -30)
	for _, row := range []models.CreditLedger{
		{UserID: u.ID, APIKeyID: 1, Reason: sourceAuto, RefID: "previous", CreatedAt: month.Add(-time.Second), DeltaCents: -50},
		{UserID: u.ID, APIKeyID: 1, Reason: sourceAuto, RefID: "first", CreatedAt: month, DeltaCents: -50},
		{UserID: u.ID, APIKeyID: 1, Reason: sourceAuto, RefID: "second", CreatedAt: day, DeltaCents: -50},
		{UserID: u.ID, APIKeyID: 1, Reason: sourceAuto, RefID: "next", CreatedAt: day.AddDate(0, 0, 1), DeltaCents: -50},
		{UserID: u.ID, APIKeyID: 2, Reason: sourceAuto, RefID: "other-key", CreatedAt: day, DeltaCents: -50},
		{UserID: u.ID + 1, APIKeyID: 2, Reason: sourceAuto, RefID: "other-user", CreatedAt: day, DeltaCents: -50},
		{UserID: u.ID, APIKeyID: 2, Reason: "exchange", RefID: "manual", CreatedAt: day, DeltaCents: -50},
	} {
		if err := db.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := PopulateExchangeUsage(db, u.ID, keys, day); err != nil {
		t.Fatal(err)
	}
	for i, want := range [][2]int64{{50, 100}, {50, 50}, {0, 0}} {
		k := keys[i]
		d, m, err := ExchangeSpend(db, u.ID, k.ID, day)
		if err != nil || d != want[0] || m != want[1] || k.ExchangeUsedTodayCents != d || k.ExchangeUsedMonthCents != m || k.ExchangeBudgetLow != (i == 0) {
			t.Fatalf("key %d usage %d/%d low %v err %v", i, d, m, k.ExchangeBudgetLow, err)
		}
	}
}

func TestPendingRequestReplayCannotCancelLaterOrder(t *testing.T) {
	db, user := walletDB(t)
	settings := models.SystemBillingSettings{ID: 1, TopupCents: 500}
	if err := db.Create(&settings).Error; err != nil {
		t.Fatal(err)
	}
	order := models.Order{UserID: user.ID, Kind: "topup", Provider: models.PaymentProviderManual, OrderNo: "first", AmountCents: 500, Status: models.OrderStatusPending, ExpireAt: time.Now().Add(time.Hour)}
	if _, err := ReplacePending(db, &order, "first"); err != nil {
		t.Fatal(err)
	}
	second := order
	second.ID, second.OrderNo = 0, "second"
	if err := db.Model(&settings).Update("topup_cents", 600).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := ReplacePending(db, &second, "second"); !errors.Is(err, ErrPriceChanged) {
		t.Fatalf("stale topup quote = %v", err)
	}
	second.AmountCents = 600
	if previous, err := ReplacePending(db, &second, "second"); err != nil || len(previous) != 1 || previous[0] != order.OrderNo {
		t.Fatalf("replace %v %v", previous, err)
	}
	replay := order
	replay.ID, replay.OrderNo = 0, "replay"
	if previous, err := ReplacePending(db, &replay, "first"); err != nil || len(previous) != 0 || replay.ID != order.ID || replay.Status != models.OrderStatusCancelled {
		t.Fatalf("replay %v %v %v", replay.Status, previous, err)
	}
	replay.ID, replay.AmountCents = 0, 501
	if _, err := ReplacePending(db, &replay, "first"); !errors.Is(err, ErrReplayConflict) {
		t.Fatal(err)
	}
	var count int64
	if err := db.Model(&models.Order{}).Count(&count).Error; err != nil || count != 2 {
		t.Fatalf("orders %d %v", count, err)
	}
	if err := db.First(&second, second.ID).Error; err != nil || second.Status != models.OrderStatusPending {
		t.Fatalf("replacement %s %v", second.Status, err)
	}
}

func TestFulfillmentClockAndIndependentRenewals(t *testing.T) {
	db, user := walletDB(t)
	p := seedPlan(t, db, models.PlanCodePlus, 990, true)
	now := time.Date(2031, 1, 1, 12, 0, 0, 0, time.Local)
	for _, state := range []string{models.OrderStatusExpired, models.OrderStatusPending, models.OrderStatusCancelled, models.OrderStatusManualReview} {
		order := seedOrder(t, db, user.ID, p.ID, state)
		expiry := now.Add(-lateCallbackGrace)
		if state == models.OrderStatusCancelled || state == models.OrderStatusManualReview {
			expiry = now.Add(time.Hour)
		}
		if err := db.Model(&order).Update("expire_at", expiry).Error; err != nil {
			t.Fatal(err)
		}
		if _, result, err := fulfillAt(db, models.PaymentProviderEpay, order.OrderNo, "", now); err != nil || result != FulfillSkipped {
			t.Fatalf("state=%s at cutoff result=%v err=%v", state, result, err)
		}
	}
	orders := []models.Order{seedOrder(t, db, user.ID, p.ID, models.OrderStatusExpired), seedOrder(t, db, user.ID, p.ID, models.OrderStatusPending)}
	for _, o := range orders {
		if err := db.Model(&o).Update("expire_at", now.Add(-29*time.Hour)).Error; err != nil {
			t.Fatal(err)
		}
	}
	start := make(chan struct{})
	var wg sync.WaitGroup
	for _, o := range orders {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			for _, want := range []FulfillResult{FulfillNew, FulfillAlready} {
				if _, result, err := fulfillAt(db, models.PaymentProviderEpay, o.OrderNo, "", now); err != nil || result != want {
					t.Errorf("result %v want %v err %v", result, want, err)
				}
			}
		}()
	}
	close(start)
	wg.Wait()
	activePlan, until, err := quota.MembershipAt(db, &user, now)
	if err != nil || activePlan == nil || activePlan.ID != p.ID || until == nil || !until.Equal(now.AddDate(0, 0, 60)) {
		t.Fatalf("plan=%v expiry=%v err=%v", activePlan, until, err)
	}
	var legacyGrants int64
	if err := db.Model(&models.UserPlanGrant{}).Count(&legacyGrants).Error; err != nil || legacyGrants != 0 {
		t.Fatalf("legacy user_plan_grants = %d err=%v, want 0", legacyGrants, err)
	}
	var count int64
	if err := db.Model(&models.CreditLedger{}).Where("reason = ? AND order_id IN ?", models.CreditReasonOrderPaid, []uint{orders[0].ID, orders[1].ID}).Count(&count).Error; err != nil || count != 2 {
		t.Fatalf("order receipts=%d err=%v", count, err)
	}
	checkBalance(t, db, user.ID, 0, 0)
}
