package billing

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/models"
	"jovemail/internal/quota"

	"gorm.io/gorm"
)

func walletDB(t *testing.T) (*gorm.DB, models.User) {
	t.Helper()
	db := openTestDB(t)
	if err := db.AutoMigrate(&models.UserQuotaOverride{}, &models.SystemQuotaSettings{}, &models.APIKey{}, &models.APIUsageLog{}, &models.Mailbox{}, &models.Domain{}); err != nil {
		t.Fatal(err)
	}
	user := seedUser(t, db, "member@example.test")
	return db, user
}

func checkBalance(t *testing.T, db *gorm.DB, id uint, cents, calls int64) {
	t.Helper()
	b, err := WalletBalance(db, id)
	if err != nil || b.Cents != cents || b.Calls != calls {
		t.Fatalf("balance=%+v err=%v want %d/%d", b, err, cents, calls)
	}
}

func seedBalance(t *testing.T, db *gorm.DB, id uint, cents, calls int64) {
	t.Helper()
	if err := db.Transaction(func(tx *gorm.DB) error { _, err := GrantReward(tx, id, "award-1", cents, calls, 0, 0); return err }); err != nil {
		t.Fatal(err)
	}
}

func TestSubscriptionPaymentAndWalletAreSeparate(t *testing.T) {
	db, u := walletDB(t)
	p := seedPlan(t, db, "plus", 990, true)
	o := seedOrder(t, db, u.ID, p.ID, models.OrderStatusPending)
	for _, want := range []FulfillResult{FulfillNew, FulfillAlready} {
		if _, got, err := FulfillOrder(db, o.OrderNo, "A"); err != nil || got != want {
			t.Fatalf("fulfill %v %v", got, err)
		}
	}
	checkBalance(t, db, u.ID, 0, 0)
	if err := db.Create(&models.CreditLedger{UserID: u.ID, Reason: models.CreditReasonCdkRedeem, DeltaCents: 500, RefID: "code-1"}).Error; err != nil {
		t.Fatal(err)
	}
	checkBalance(t, db, u.ID, 500, 0)
	if _, err := PurchasePlan(db, u.ID, p.ID, "monthly", "purchase", 990); !errors.Is(err, ErrInsufficientFunds) {
		t.Fatal(err)
	}
	if err := db.Create(&models.Order{UserID: u.ID, Kind: "topup", OrderNo: "deposit", AmountCents: 1000, Provider: models.PaymentProviderEpay, ExpireAt: time.Now().Add(time.Hour)}).Error; err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, _, err := FulfillOrder(db, "deposit", "B"); err != nil {
			t.Fatal(err)
		}
	}
	checkBalance(t, db, u.ID, 1500, 0)
	for range 2 {
		if _, err := PurchasePlan(db, u.ID, p.ID, "monthly", "purchase", 990); err != nil {
			t.Fatal(err)
		}
	}
	checkBalance(t, db, u.ID, 510, 0)
	var debit models.CreditLedger
	if err := db.First(&debit, "user_id = ? AND reason = ? AND ref_id = ?", u.ID, "plan_purchase", "purchase").Error; err != nil || debit.DeltaCents != -990 || debit.OrderID == 0 || debit.OperationID == 0 {
		t.Fatalf("missing wallet plan debit or references: %v", err)
	}
	if _, err := PurchasePlan(db, u.ID, p.ID, "yearly", "purchase", 990); !errors.Is(err, ErrReplayConflict) {
		t.Fatalf("conflicting replay: %v", err)
	}
	activePlan, expiresAt, err := quota.MembershipAt(db, &u, time.Now())
	if err != nil || activePlan == nil || activePlan.ID != p.ID || expiresAt == nil || time.Until(*expiresAt) < 59*24*time.Hour || time.Until(*expiresAt) > 61*24*time.Hour {
		t.Fatalf("plan=%v term=%v err=%v", activePlan, expiresAt, err)
	}
	var legacyCount int64
	if err := db.Model(&models.UserPlanGrant{}).Count(&legacyCount).Error; err != nil || legacyCount != 0 {
		t.Fatalf("legacy user_plan_grants must stay empty, got %d err=%v", legacyCount, err)
	}
}

func TestRewardRentExchangeAndPartialRefund(t *testing.T) {
	db, u := walletDB(t)
	p := seedPlan(t, db, "pro", 2990, true)
	if err := db.Create(&models.SystemBillingSettings{ID: 1, APIPackCents: 100, APIPackCalls: 25}).Error; err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		err := db.Transaction(func(tx *gorm.DB) error {
			fresh, err := GrantReward(tx, u.ID, "donation-42", 1500, 3, p.ID, 7)
			if err != nil || fresh != (i == 0) {
				return fmt.Errorf("grant fresh %v err %v", fresh, err)
			}
			fresh, err = ChargeRental(tx, u.ID, "lease-1", 200)
			if err != nil || fresh != (i == 0) {
				return fmt.Errorf("rental fresh %v err %v", fresh, err)
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := Exchange(db, u.ID, "manual", 100, 25); err != nil {
			t.Fatal(err)
		}
	}
	checkBalance(t, db, u.ID, 1200, 28)
	if _, err := Exchange(db, u.ID, "stale", 99, 25); !errors.Is(err, ErrPriceChanged) {
		t.Fatal(err)
	}
	var op models.WalletOperation
	if err := db.Transaction(func(tx *gorm.DB) error {
		var err error
		op, _, err = PendingDelivery(tx, u.ID, "partial", 500, true)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if err := SettleDelivery(db, u.ID, op.ID, nil, 0, "unknown"); !errors.Is(err, ErrUnconfirmed) {
		t.Fatal(err)
	}
	checkBalance(t, db, u.ID, 700, 28)
	due := int64(300)
	for _, actor := range []uint{0, 23} {
		if err := SettleDelivery(db, u.ID, op.ID, &due, actor, "partial"); err != nil {
			t.Fatal(err)
		}
	}
	due = 0
	if err := SettleDelivery(db, u.ID, op.ID, &due, 23, "duplicate"); !errors.Is(err, ErrReplayConflict) {
		t.Fatal(err)
	}
	checkBalance(t, db, u.ID, 900, 28)
	if err := db.Transaction(func(tx *gorm.DB) error {
		var err error
		op, _, err = PendingDelivery(tx, u.ID, "whole", 200, false)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	due = 100
	if err := SettleDelivery(db, u.ID, op.ID, &due, 0, "partial"); !errors.Is(err, ErrInvalidAmount) {
		t.Fatal(err)
	}
	due = 0
	if err := SettleDelivery(db, u.ID, op.ID, &due, 0, "not delivered"); err != nil {
		t.Fatal(err)
	}
	checkBalance(t, db, u.ID, 900, 28)
}

func TestWholeTierAndIndependentTerms(t *testing.T) {
	db, u := walletDB(t)
	plus := seedPlan(t, db, "plus", 990, true)
	pro := seedPlan(t, db, "pro", 2990, true)
	now := time.Date(2026, 3, 1, 12, 0, 0, 0, time.Local)
	for i, grant := range []struct {
		plan models.Plan
		days int64
	}{{plus, 10}, {pro, 7}, {plus, 10}} {
		if err := db.Transaction(func(tx *gorm.DB) error {
			d := grant.days
			_, err := quota.GrantEntitlement(tx, nil, quota.GrantRequest{
				UserID:         u.ID,
				PlanID:         grant.plan.ID,
				BenefitID:      *grant.plan.CurrentBenefitID,
				SourceKind:     models.EntitlementSourceOrder,
				SourceID:       fmt.Sprintf("whole-tier-%d", i),
				TermKind:       models.EntitlementTermFinite,
				DurationDays:   &d,
				DurationPolicy: models.DurationPolicyCalendarDays,
				GrantedAt:      now,
			})
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		day  int
		plan uint
		end  int
	}{{0, pro.ID, 7}, {7, plus.ID, 20}, {19, plus.ID, 20}} {
		p, until, err := quota.MembershipAt(db, &u, now.AddDate(0, 0, tc.day))
		if err != nil || p == nil || p.ID != tc.plan || until == nil || !until.Equal(now.AddDate(0, 0, tc.end)) {
			t.Fatalf("day %d plan %v expiry %v error %v", tc.day, p, until, err)
		}
	}
}

func TestCallReservationBudgetAndLastSharedUnit(t *testing.T) {
	db, u := walletDB(t)
	free := models.Plan{Code: "free", QuotaJSON: `{"api_call_daily":1,"api_call_monthly":2}`}
	if err := db.Create(&free).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := quota.CreateInitialPlanBenefitVersion(db, &free, 0, time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.SystemBillingSettings{ID: 1, APIPackCents: 100, APIPackCalls: 2}).Error; err != nil {
		t.Fatal(err)
	}
	seedBalance(t, db, u.ID, 500, 0)
	keys := []models.APIKey{{OwnerID: &u.ID, Enabled: true}, {OwnerID: &u.ID, Enabled: true}}
	if err := db.Create(&keys).Error; err != nil {
		t.Fatal(err)
	}
	start := make(chan struct{})
	var wg sync.WaitGroup
	var results [2]models.APICallHold
	var errs [2]error
	for i := range keys {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			results[i], errs[i] = ReserveCall(db, u.ID, keys[i].ID, "/api/emails", "GET")
		}()
	}
	close(start)
	wg.Wait()
	if (errs[0] == nil) == (errs[1] == nil) {
		t.Fatalf("both or neither reserved %v", errs)
	}
	for i, err := range errs {
		if err == nil {
			for range 2 {
				if err := FinishCall(db, results[i], true); err != nil {
					t.Fatal(err)
				}
			}
		} else if !quota.IsQuotaExhausted(err) {
			t.Fatal(err)
		}
	}
	for _, k := range keys {
		if _, err := ReserveCall(db, u.ID, k.ID, "/api/emails", "GET"); !quota.IsQuotaExhausted(err) {
			t.Fatalf("unauthorized wallet %v", err)
		}
	}
	if err := db.Model(&keys[0]).Updates(map[string]any{"allow_api_wallet": true, "auto_exchange": true, "exchange_daily_cents": 100, "exchange_monthly_cents": 100}).Error; err != nil {
		t.Fatal(err)
	}
	reserve := func(k models.APIKey) models.APICallHold {
		t.Helper()
		h, err := ReserveCall(db, u.ID, k.ID, "/api/emails", "GET")
		if err != nil {
			t.Fatal(err)
		}
		return h
	}
	h := reserve(keys[0])
	checkBalance(t, db, u.ID, 500, 0)
	if err := FinishCall(db, h, false); err != nil {
		t.Fatal(err)
	}
	checkBalance(t, db, u.ID, 500, 0)
	h = reserve(keys[0])
	if err := FinishCall(db, h, true); err != nil {
		t.Fatal(err)
	}
	checkBalance(t, db, u.ID, 400, 1)
	if _, err := ReserveCall(db, u.ID, keys[1].ID, "/api/emails", "GET"); !quota.IsQuotaExhausted(err) {
		t.Fatal(err)
	}
	if err := db.Model(&keys[1]).Update("allow_api_wallet", true).Error; err != nil {
		t.Fatal(err)
	}
	if err := FinishCall(db, reserve(keys[1]), true); err != nil {
		t.Fatal(err)
	}
	checkBalance(t, db, u.ID, 400, 0)
	if _, err := ReserveCall(db, u.ID, keys[0].ID, "/api/emails", "GET"); !quota.IsQuotaExhausted(err) {
		t.Fatalf("budget should be exhausted %v", err)
	}
	if err := db.Model(&keys[0]).Update("total_limit", 1).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := ReserveCall(db, u.ID, keys[0].ID, "/api/emails", "GET"); !errors.Is(err, auth.ErrAPITotalQuota) {
		t.Fatal(err)
	}
	if err := db.First(&u, u.ID).Error; err != nil {
		t.Fatal(err)
	}
	if u.TotalUsed != 3 || u.MonthUsed != 1 || u.UsedToday != 1 {
		t.Fatalf("user usage %d/%d/%d", u.TotalUsed, u.MonthUsed, u.UsedToday)
	}
	var logs int64
	if err := db.Model(&models.APIUsageLog{}).Count(&logs).Error; err != nil || logs != 3 {
		t.Fatalf("logs=%d err=%v", logs, err)
	}
}

func TestReplacePendingChecksImplicitPlanPrice(t *testing.T) {
	db, u := walletDB(t)
	p := seedPlan(t, db, "plus", 990, true)
	pending := seedOrder(t, db, u.ID, p.ID, models.OrderStatusPending)
	// 空 kind 与订单模型默认值相同，也应走套餐复价。
	order := models.Order{UserID: u.ID, OrderNo: "stale", Provider: pending.Provider, PlanID: p.ID, Duration: "monthly", AmountCents: 1}
	if _, err := ReplacePending(db, &order, "stale"); !errors.Is(err, ErrPriceChanged) {
		t.Fatalf("implicit plan quote: %v", err)
	}
	if err := db.First(&pending, pending.ID).Error; err != nil || pending.Status != models.OrderStatusPending {
		t.Fatalf("old order not preserved: %v", err)
	}
}

func TestReplacePendingRollsBackAndReconcileRotatesExpired(t *testing.T) {
	db, u := walletDB(t)
	p := seedPlan(t, db, "plus", 990, true)
	pending := seedOrder(t, db, u.ID, p.ID, models.OrderStatusPending)
	duplicate := pending
	duplicate.ID = 0
	if _, err := ReplacePending(db, &duplicate, "failed-replacement"); err == nil {
		t.Fatal("expected duplicate order")
	}
	if err := db.First(&pending, pending.ID).Error; err != nil || pending.Status != models.OrderStatusPending {
		t.Fatalf("old order not preserved: %v", err)
	}
	now := time.Now()
	for i := range 51 {
		order := models.Order{
			Kind:                  "plan",
			OrderNo:               fmt.Sprintf("batch%02d", i),
			PlanID:                p.ID,
			BenefitID:             p.CurrentBenefitID,
			ConfirmedDurationDays: 30,
			DurationPolicy:        models.DurationPolicyCalendarDays,
			SaleConfigRev:         p.ConfigRev,
			DisplayLabelAtSale:    OrderSubject(p, "monthly"),
			UserID:                u.ID,
			Duration:              "monthly",
			AmountCents:           990,
			Status:                models.OrderStatusExpired,
			Provider:              models.PaymentProviderEpay,
			CreatedAt:             now.Add(-31 * time.Hour),
			ExpireAt:              now.Add(-29 * time.Hour),
		}
		if err := db.Create(&order).Error; err != nil {
			t.Fatal(err)
		}
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("out_trade_no") == "batch50" {
			_, _ = w.Write([]byte(`{"code":0,"status":"TRADE_SUCCESS","money":"9.90","trade_no":"batch-ok"}`))
			return
		}
		_, _ = w.Write([]byte(`{"code":0,"status":"WAIT_BUYER_PAY"}`))
	}))
	defer server.Close()
	if err := db.Create(&models.SystemBillingSettings{ID: 1, EpayGatewayURL: server.URL, EpayPID: "test", EpayKey: "test-placeholder"}).Error; err != nil {
		t.Fatal(err)
	}
	opener := &RuntimeOpener{}
	if n, err := ReconcilePendingEpayOrders(db, now, opener); err != nil || n != 0 {
		t.Fatalf("before installation: %d %v", n, err)
	}
	opener.Set(sealedTestOpener{})
	for i, want := range []int{0, 1, 0} {
		n, err := ReconcilePendingEpayOrders(db, now.Add(time.Duration(i)*time.Minute), opener)
		if err != nil || n != want {
			t.Fatalf("pass %d fulfilled %d want %d error %v", i, n, want, err)
		}
	}
}

func TestSettleDeliveryUniqueConflictMapsToReplayConflict(t *testing.T) {
	db, u := walletDB(t)
	now := time.Date(2026, 6, 22, 10, 0, 0, 0, time.UTC)
	seedBalance(t, db, u.ID, 1000, 0)
	actorID := uint(1)

	// 1. Step 8: 仍处于 pending 的操作若已存在同 operation_id 的结算凭据行，唯一索引冲突应映射为 ErrReplayConflict 并回滚。
	var opEvidence models.WalletOperation
	if err := db.Transaction(func(tx *gorm.DB) error {
		var err error
		opEvidence, _, err = PendingDelivery(tx, u.ID, "deliv-ev-conflict", 300, true)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	var origEv models.CreditLedger
	if err := db.First(&origEv, "operation_id = ? AND reason = ?", opEvidence.ID, "delivery").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.WalletDeliverySettlement{
		OperationID:      opEvidence.ID,
		UserID:           u.ID,
		OriginalLedgerID: origEv.ID,
		DueCents:         300,
		RefundCents:      0,
		ActorID:          &actorID,
		ActorKind:        SettlementActorRoot,
		Reason:           "pre-existing evidence",
		SettledAt:        now,
	}).Error; err != nil {
		t.Fatal(err)
	}
	due1 := int64(200)
	if _, err := SettleDeliveryWithEvidence(db, SettleDeliveryInput{
		OperationID: opEvidence.ID,
		DueCents:    &due1,
		ActorID:     &actorID,
		ActorKind:   SettlementActorRoot,
		Reason:      "trigger evidence unique conflict",
		Now:         now,
	}); !errors.Is(err, ErrReplayConflict) {
		t.Fatalf("existing evidence conflict err = %v, want ErrReplayConflict", err)
	}
	var opAfterEv models.WalletOperation
	if err := db.First(&opAfterEv, opEvidence.ID).Error; err != nil || opAfterEv.Status != statusPending || opAfterEv.RefundedCents != 0 {
		t.Fatalf("evidence conflict failed to roll back op: %+v err=%v", opAfterEv, err)
	}
	var evRefundCount int64
	if err := db.Model(&models.CreditLedger{}).Where("operation_id = ? AND reason = ?", opEvidence.ID, "refund").Count(&evRefundCount).Error; err != nil || evRefundCount != 0 {
		t.Fatalf("evidence conflict failed to roll back refund ledger: count=%d err=%v", evRefundCount, err)
	}

	// 2. Step 7: 同 (user_id, reason='refund', ref_id=op.ID) 唯一键冲突应映射为 ErrReplayConflict 并回滚。
	var opLedger models.WalletOperation
	if err := db.Transaction(func(tx *gorm.DB) error {
		var err error
		opLedger, _, err = PendingDelivery(tx, u.ID, "deliv-ledger-conflict", 200, true)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.CreditLedger{
		UserID:      u.ID,
		Reason:      "refund",
		RefID:       fmt.Sprintf("%d", opLedger.ID),
		OperationID: opLedger.ID,
		DeltaCents:  50,
		CreatedAt:   now,
	}).Error; err != nil {
		t.Fatal(err)
	}
	due2 := int64(100)
	if _, err := SettleDeliveryWithEvidence(db, SettleDeliveryInput{
		OperationID: opLedger.ID,
		DueCents:    &due2,
		ActorID:     &actorID,
		ActorKind:   SettlementActorRoot,
		Reason:      "trigger refund ledger unique conflict",
		Now:         now,
	}); !errors.Is(err, ErrReplayConflict) {
		t.Fatalf("existing refund ledger conflict err = %v, want ErrReplayConflict", err)
	}
	var opAfterLedger models.WalletOperation
	if err := db.First(&opAfterLedger, opLedger.ID).Error; err != nil || opAfterLedger.Status != statusPending || opAfterLedger.RefundedCents != 0 {
		t.Fatalf("refund ledger conflict failed to roll back op: %+v err=%v", opAfterLedger, err)
	}
	var ledgerEvCount int64
	if err := db.Model(&models.WalletDeliverySettlement{}).Where("operation_id = ?", opLedger.ID).Count(&ledgerEvCount).Error; err != nil || ledgerEvCount != 0 {
		t.Fatalf("refund ledger conflict left settlement row: count=%d err=%v", ledgerEvCount, err)
	}
}
