package billing

import (
	"errors"
	"fmt"
	"testing"
	"time"

	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/sitecal"

	"gorm.io/gorm"
)

func TestOrderLocksBenefitVersionAcrossCatalogChangesAndDiscontinue(t *testing.T) {
	db, user := walletDB(t)
	cal := localday.MustParseTimezone("Asia/Shanghai")
	dbCal := sitecal.WithCalendar(db, cal)
	t0 := time.Date(2026, 6, 1, 10, 0, 0, 0, time.UTC)

	// V1：配额 50、月抵扣 20、租金折扣 1500 bps、月价 990 分。
	plan := models.Plan{
		Code:              models.PlanCodePlus,
		Name:              "Plus",
		IsActive:          true,
		PriceMonthlyCents: 990,
		DomainFreeMonthly: 20,
		RentalDiscountBPS: 1500,
		QuotaJSON:         `{"mailboxes_total":50,"api_call_daily":1000}`,
		ConfigRev:         3,
	}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	v1, err := quota.CreateInitialPlanBenefitVersion(db, &plan, 0, t0)
	if err != nil {
		t.Fatal(err)
	}

	// 1. 易支付与人工订单均在 V1 锁版建单。
	epayOrder := models.Order{
		Kind:        "plan",
		OrderNo:     "JMLOCK-EPAY-1",
		UserID:      user.ID,
		PlanID:      plan.ID,
		Duration:    models.OrderDurationMonthly,
		AmountCents: 990,
		Status:      models.OrderStatusPending,
		Provider:    models.PaymentProviderEpay,
		ExpireAt:    t0.Add(30 * time.Minute),
	}
	if _, err := ReplacePendingAt(dbCal, &epayOrder, "req-v1-epay", &v1.ID, t0); err != nil {
		t.Fatalf("replace pending epay: %v", err)
	}
	if epayOrder.BenefitID == nil || *epayOrder.BenefitID != v1.ID ||
		epayOrder.ConfirmedDurationDays != 30 ||
		epayOrder.DurationPolicy != models.DurationPolicyCalendarDays ||
		epayOrder.SaleConfigRev != 3 ||
		epayOrder.DisplayLabelAtSale != "JoveMail Plus (monthly)" {
		t.Fatalf("locked order fields mismatch: %+v", epayOrder)
	}

	manualUser := seedUser(t, db, "manual-v1@example.test")
	manualOrder := models.Order{
		Kind:        "plan",
		OrderNo:     "JMLOCK-MANUAL-1",
		UserID:      manualUser.ID,
		PlanID:      plan.ID,
		Duration:    models.OrderDurationMonthly,
		AmountCents: 990,
		Status:      models.OrderStatusPending,
		Provider:    models.PaymentProviderManual,
		ExpireAt:    t0.Add(30 * time.Minute),
	}
	if _, err := ReplacePendingAt(dbCal, &manualOrder, "req-v1-manual", &v1.ID, t0); err != nil {
		t.Fatalf("replace pending manual: %v", err)
	}
	if err := db.Model(&manualOrder).Update("status", models.OrderStatusManualReview).Error; err != nil {
		t.Fatal(err)
	}

	// 2. 下单后运营发布 V2（配额 200、月抵扣 80、租金折扣 5000 bps）、涨价到 1990、最后停售。
	plan.PriceMonthlyCents = 1990
	plan.DomainFreeMonthly = 80
	plan.RentalDiscountBPS = 5000
	plan.QuotaJSON = `{"mailboxes_total":200,"api_call_daily":5000}`
	plan.IsActive = false
	plan.ConfigRev = 4
	if err := db.Model(&plan).Updates(map[string]any{
		"price_monthly_cents": plan.PriceMonthlyCents,
		"domain_free_monthly": plan.DomainFreeMonthly,
		"rental_discount_bps": plan.RentalDiscountBPS,
		"quota_json":          plan.QuotaJSON,
		"is_active":           plan.IsActive,
		"config_rev":          plan.ConfigRev,
	}).Error; err != nil {
		t.Fatal(err)
	}
	v2, changed, err := quota.PublishPlanBenefitVersionIfChanged(db, &plan, 1, t0.Add(time.Minute))
	if err != nil || !changed || v2.ID == v1.ID {
		t.Fatalf("publish v2 = %+v changed=%v err=%v", v2, changed, err)
	}

	// 3. 易支付回调 & 人工审批在 V2 发布且停售后仍严格按 V1 履约。
	fulfillTime := t0.Add(5 * time.Minute)
	if _, status, err := FulfillOrderAt(dbCal, epayOrder.OrderNo, "TRADE-V1", fulfillTime); err != nil || status != FulfillNew {
		t.Fatalf("fulfill epay v1: status=%v err=%v", status, err)
	}
	if _, status, err := ApproveManualOrderAt(dbCal, manualOrder.ID, "MANUAL-V1", fulfillTime); err != nil || status != FulfillNew {
		t.Fatalf("approve manual v1: status=%v err=%v", status, err)
	}

	for _, uid := range []uint{user.ID, manualUser.ID} {
		proj, err := quota.ResolveMembershipAt(dbCal, &models.User{ID: uid}, fulfillTime)
		if err != nil {
			t.Fatalf("resolve user %d: %v", uid, err)
		}
		if proj.BenefitID == nil || *proj.BenefitID != v1.ID || proj.BenefitVersionNo != 1 {
			t.Fatalf("user %d benefit=%v ver=%d, want v1(%d)", uid, proj.BenefitID, proj.BenefitVersionNo, v1.ID)
		}
		if proj.Plan == nil || proj.Plan.DomainFreeMonthly != 20 || proj.Plan.RentalDiscountBPS != 1500 {
			t.Fatalf("user %d plan leaked catalog update: %+v", uid, proj.Plan)
		}
		res, err := quota.ResolveDimensionWithCalendar(dbCal, cal, uid, quota.DimMailboxesTotal, fulfillTime)
		if err != nil || res.Limit != 50 {
			t.Fatalf("user %d mailboxes_total=%+v err=%v, want 50 (v1)", uid, res, err)
		}
	}
}

func TestSamePriceBenefitChangeRejectsStaleExpectedBenefitIDAndReplayMismatch(t *testing.T) {
	db, user := walletDB(t)
	t0 := time.Date(2026, 6, 1, 10, 0, 0, 0, time.UTC)
	plan := seedPlan(t, db, models.PlanCodePlus, 990, true)
	v1ID := *plan.CurrentBenefitID
	seedBalance(t, db, user.ID, 5000, 0)

	// 同价（990 不变）发布新权益版本 V2。
	plan.QuotaJSON = `{"mailboxes_total":99}`
	if err := db.Model(&plan).Update("quota_json", plan.QuotaJSON).Error; err != nil {
		t.Fatal(err)
	}
	v2, changed, err := quota.PublishPlanBenefitVersionIfChanged(db, &plan, 1, t0)
	if err != nil || !changed || v2.ID == v1ID {
		t.Fatalf("publish v2: %v changed=%v err=%v", v2, changed, err)
	}

	// 1. ReplacePendingAt 用旧 expected_benefit_id=V1 必须返回 ErrPriceChanged（409）。
	staleOrder := models.Order{
		Kind:        "plan",
		OrderNo:     "JM-STALE-V1",
		UserID:      user.ID,
		PlanID:      plan.ID,
		Duration:    models.OrderDurationMonthly,
		AmountCents: 990,
		Status:      models.OrderStatusPending,
		Provider:    models.PaymentProviderEpay,
		ExpireAt:    t0.Add(30 * time.Minute),
	}
	if _, err := ReplacePendingAt(db, &staleOrder, "req-stale-v1", &v1ID, t0); !errors.Is(err, ErrPriceChanged) {
		t.Fatalf("ReplacePendingAt stale benefit = %v, want ErrPriceChanged", err)
	}

	// 2. PurchasePlanAt 用旧 expected_benefit_id=V1 必须返回 ErrPriceChanged，且余额不扣。
	if _, err := PurchasePlanAt(db, user.ID, plan.ID, models.OrderDurationMonthly, "wallet-stale-v1", 990, &v1ID, t0); !errors.Is(err, ErrPriceChanged) {
		t.Fatalf("PurchasePlanAt stale benefit = %v, want ErrPriceChanged", err)
	}
	checkBalance(t, db, user.ID, 5000, 0)

	// 3. 用新 V2 建单成功，再以同 request_id 混用旧 V1 重放必须返回 ErrReplayConflict。
	freshOrder := staleOrder
	freshOrder.OrderNo = "JM-FRESH-V2"
	if _, err := ReplacePendingAt(db, &freshOrder, "req-v2-only", &v2.ID, t0); err != nil {
		t.Fatalf("ReplacePendingAt v2: %v", err)
	}
	replayMismatch := models.Order{
		Kind:        "plan",
		OrderNo:     "JM-REPLAY-MISMATCH",
		UserID:      user.ID,
		PlanID:      plan.ID,
		Duration:    models.OrderDurationMonthly,
		AmountCents: 990,
		Status:      models.OrderStatusPending,
		Provider:    models.PaymentProviderEpay,
		ExpireAt:    t0.Add(30 * time.Minute),
	}
	if _, err := ReplacePendingAt(db, &replayMismatch, "req-v2-only", &v1ID, t0); !errors.Is(err, ErrReplayConflict) {
		t.Fatalf("same request_id with different expected_benefit_id = %v, want ErrReplayConflict", err)
	}

	// 4. topup 携带 plan_id 或 expected_benefit_id 必须拒绝。
	if err := db.Create(&models.SystemBillingSettings{ID: 1, TopupCents: 500}).Error; err != nil {
		t.Fatal(err)
	}
	badTopup := models.Order{
		Kind:        "topup",
		OrderNo:     "JM-BAD-TOPUP-1",
		UserID:      user.ID,
		AmountCents: 500,
		Status:      models.OrderStatusPending,
		Provider:    models.PaymentProviderManual,
		ExpireAt:    t0.Add(30 * time.Minute),
	}
	if _, err := ReplacePendingAt(db, &badTopup, "bad-topup-benefit", &v2.ID, t0); !errors.Is(err, ErrInvalidAmount) {
		t.Fatalf("topup with expected_benefit_id = %v, want ErrInvalidAmount", err)
	}
	badTopup2 := badTopup
	badTopup2.OrderNo = "JM-BAD-TOPUP-2"
	badTopup2.PlanID = plan.ID
	if _, err := ReplacePendingAt(db, &badTopup2, "bad-topup-plan", nil, t0); !errors.Is(err, ErrInvalidAmount) {
		t.Fatalf("topup with plan_id = %v, want ErrInvalidAmount", err)
	}

	// 5. 缺失锁版字段的旧套餐单绝不回查现行 plans，直接报 ErrInvalidAmount 且回滚 paid 状态。
	legacyOrder := models.Order{
		Kind:        "plan",
		OrderNo:     "JM-UNVERSIONED-1",
		UserID:      user.ID,
		PlanID:      plan.ID,
		Duration:    models.OrderDurationMonthly,
		AmountCents: 990,
		Status:      models.OrderStatusPending,
		Provider:    models.PaymentProviderEpay,
		ExpireAt:    t0.Add(30 * time.Minute),
	}
	if err := db.Create(&legacyOrder).Error; err != nil {
		t.Fatal(err)
	}
	if _, _, err := FulfillOrderAt(db, legacyOrder.OrderNo, "TRADE-LEGACY", t0); !errors.Is(err, ErrInvalidAmount) {
		t.Fatalf("unversioned plan order fulfill = %v, want ErrInvalidAmount", err)
	}
	var reloaded models.Order
	if err := db.First(&reloaded, legacyOrder.ID).Error; err != nil || reloaded.Status != models.OrderStatusPending {
		t.Fatalf("failed fulfillment mutated order status: %+v err=%v", reloaded, err)
	}
}

func TestExpiredGrace29hFulfillsLockedVersionAnd30hRejects(t *testing.T) {
	db, user := walletDB(t)
	now := time.Date(2026, 7, 10, 12, 0, 0, 0, time.UTC)
	plan := seedPlan(t, db, models.PlanCodePlus, 990, true)
	v1ID := *plan.CurrentBenefitID

	// 两张在 V1 锁版建好的过期单：一张过期 29h，一张恰好过期 30h。
	order29 := models.Order{
		Kind:                  "plan",
		OrderNo:               "JM-EXP-29H",
		UserID:                user.ID,
		PlanID:                plan.ID,
		BenefitID:             &v1ID,
		ConfirmedDurationDays: 30,
		DurationPolicy:        models.DurationPolicyCalendarDays,
		SaleConfigRev:         1,
		DisplayLabelAtSale:    "JoveMail Plus (monthly)",
		Duration:              models.OrderDurationMonthly,
		AmountCents:           990,
		Status:                models.OrderStatusExpired,
		Provider:              models.PaymentProviderEpay,
		ExpireAt:              now.Add(-29 * time.Hour),
	}
	order30 := order29
	order30.OrderNo = "JM-EXP-30H"
	order30.ExpireAt = now.Add(-30 * time.Hour)
	for _, row := range []*models.Order{&order29, &order30} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}

	// 随后套餐发 V2，验证 29h 复活单仍按 V1 履约。
	plan.QuotaJSON = `{"mailboxes_total":999}`
	if err := db.Model(&plan).Update("quota_json", plan.QuotaJSON).Error; err != nil {
		t.Fatal(err)
	}
	if _, _, err := quota.PublishPlanBenefitVersionIfChanged(db, &plan, 1, now.Add(-time.Hour)); err != nil {
		t.Fatal(err)
	}

	if _, status, err := FulfillOrderAt(db, order30.OrderNo, "TRADE-30H", now); err != nil || status != FulfillSkipped {
		t.Fatalf("30h cutoff status=%v err=%v, want FulfillSkipped", status, err)
	}
	if _, status, err := FulfillOrderAt(db, order29.OrderNo, "TRADE-29H", now); err != nil || status != FulfillNew {
		t.Fatalf("29h grace status=%v err=%v, want FulfillNew", status, err)
	}
	if _, status, err := FulfillOrderAt(db, order29.OrderNo, "TRADE-29H", now); err != nil || status != FulfillAlready {
		t.Fatalf("29h replay status=%v err=%v, want FulfillAlready", status, err)
	}
	proj, err := quota.ResolveMembershipAt(db, &user, now)
	if err != nil || proj.BenefitID == nil || *proj.BenefitID != v1ID {
		t.Fatalf("29h fulfilled benefit = %+v err=%v, want v1(%d)", proj, err, v1ID)
	}
	var grantCount int64
	if err := db.Model(&models.MembershipGrant{}).Where("user_id = ?", user.ID).Count(&grantCount).Error; err != nil || grantCount != 1 {
		t.Fatalf("membership_grants = %d err=%v, want 1", grantCount, err)
	}
}

func TestWalletPurchaseAtomicityRollsBackWalletAndOrderOnEntitlementFailure(t *testing.T) {
	db, user := walletDB(t)
	now := time.Date(2026, 8, 1, 9, 0, 0, 0, time.UTC)
	plan := seedPlan(t, db, models.PlanCodePro, 2990, true)
	v1ID := *plan.CurrentBenefitID
	seedBalance(t, db, user.ID, 5000, 0)

	injected := errors.New("simulated entitlement write failure")
	failGrant := true
	if err := db.Callback().Create().Before("gorm:create").Register("test:fail_grant_wallet_purchase", func(tx *gorm.DB) {
		if _, ok := tx.Statement.Dest.(*models.MembershipGrant); ok && failGrant {
			tx.AddError(injected)
		}
	}); err != nil {
		t.Fatal(err)
	}

	if _, err := PurchasePlanAt(db, user.ID, plan.ID, models.OrderDurationMonthly, "wallet-atomic-1", 2990, &v1ID, now); !errors.Is(err, injected) {
		t.Fatalf("expected injected error, got %v", err)
	}
	// 余额、订单、WalletOperation、MembershipGrant 必须全部回滚。
	checkBalance(t, db, user.ID, 5000, 0)
	var orderCount, opCount, grantCount int64
	db.Model(&models.Order{}).Where("user_id = ?", user.ID).Count(&orderCount)
	db.Model(&models.WalletOperation{}).Where("user_id = ? AND kind = ?", user.ID, "checkout").Count(&opCount)
	db.Model(&models.MembershipGrant{}).Where("user_id = ?", user.ID).Count(&grantCount)
	if orderCount != 0 || opCount != 0 || grantCount != 0 {
		t.Fatalf("rollback leaked rows: orders=%d ops=%d grants=%d", orderCount, opCount, grantCount)
	}

	// 恢复后同一 request_id 成功扣款并写入全部锁版字段与排期。
	failGrant = false
	order, err := PurchasePlanAt(db, user.ID, plan.ID, models.OrderDurationMonthly, "wallet-atomic-1", 2990, &v1ID, now)
	if err != nil {
		t.Fatalf("retry after rollback: %v", err)
	}
	if order.BenefitID == nil || *order.BenefitID != v1ID || order.ConfirmedDurationDays != 30 || order.DurationPolicy != models.DurationPolicyCalendarDays {
		t.Fatalf("wallet order missing locked fields: %+v", order)
	}
	checkBalance(t, db, user.ID, 2010, 0)
	proj, err := quota.ResolveMembershipAt(db, &user, now)
	if err != nil || proj.BenefitID == nil || *proj.BenefitID != v1ID || proj.SourceKind != models.EntitlementSourceOrder {
		t.Fatalf("wallet purchase projection = %+v err=%v", proj, err)
	}
}

func TestMonthlyDomainAllowanceSwitchV2AndResetAcrossMonth(t *testing.T) {
	db, user := walletDB(t)
	cal := localday.MustParseTimezone("Asia/Shanghai")
	dbCal := sitecal.WithCalendar(db, cal)
	loc := cal.Location()

	// 2030-12-31 23:59:40 +08:00（距 2031-01-01 00:00:00 +08:00 还有 20 秒）。
	t0 := time.Date(2030, 12, 31, 23, 59, 40, 0, loc)
	monthReset := time.Date(2031, 1, 1, 0, 0, 0, 0, loc)

	free := models.Plan{Code: models.PlanCodeFree, Name: "Free", IsActive: true, DomainFreeMonthly: 10, QuotaJSON: `{}`}
	plus := models.Plan{Code: models.PlanCodePlus, Name: "Plus", IsActive: true, DomainFreeMonthly: 100, QuotaJSON: `{}`}
	pro := models.Plan{Code: models.PlanCodePro, Name: "Pro", IsActive: true, DomainFreeMonthly: 200, QuotaJSON: `{}`}
	for _, p := range []*models.Plan{&free, &plus, &pro} {
		if err := db.Create(p).Error; err != nil {
			t.Fatal(err)
		}
		if _, err := quota.CreateInitialPlanBenefitVersion(db, p, 0, t0); err != nil {
			t.Fatal(err)
		}
	}
	// 发布 Pro V2（月抵扣 500）。
	pro.DomainFreeMonthly = 500
	if err := db.Model(&pro).Update("domain_free_monthly", 500).Error; err != nil {
		t.Fatal(err)
	}
	proV2, _, err := quota.PublishPlanBenefitVersionIfChanged(db, &pro, 1, t0)
	if err != nil {
		t.Fatal(err)
	}

	// 当月已抵扣 26 次。
	if err := db.Create(&models.WalletOperation{
		UserID:   user.ID,
		Kind:     kindDomain,
		Ref:      "dec-used-26",
		Covered:  26,
		MonthKey: cal.MonthKey(t0),
		Status:   statusDelivered,
	}).Error; err != nil {
		t.Fatal(err)
	}

	// [t0, t0+5s) Pro V2(500) -> [t0+5s, t0+10s) Plus(100) -> [t0+10s, monthReset) Free(10)。
	s5 := int64(5)
	s10 := int64(10)
	if err := dbCal.Transaction(func(tx *gorm.DB) error {
		if _, err := quota.GrantEntitlement(tx, cal, quota.GrantRequest{
			UserID: user.ID, PlanID: pro.ID, BenefitID: proV2.ID,
			SourceKind: models.EntitlementSourceRootAssignment, SourceID: "seg-pro-v2",
			TermKind: models.EntitlementTermFinite, DurationSeconds: &s5,
			DurationPolicy: models.DurationPolicyAbsoluteSeconds, GrantedAt: t0,
		}); err != nil {
			return err
		}
		_, err := quota.GrantEntitlement(tx, cal, quota.GrantRequest{
			UserID: user.ID, PlanID: plus.ID, BenefitID: *plus.CurrentBenefitID,
			SourceKind: models.EntitlementSourceRootAssignment, SourceID: "seg-plus",
			TermKind: models.EntitlementTermFinite, DurationSeconds: &s10,
			DurationPolicy: models.DurationPolicyAbsoluteSeconds, GrantedAt: t0,
		})
		return err
	}); err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name string
		at   time.Time
		want int64
	}{
		{"pro_v2_500_minus_26", t0.Add(2 * time.Second), 474},
		{"plus_100_minus_26", t0.Add(7 * time.Second), 74},
		{"free_10_minus_26_floor_0", t0.Add(12 * time.Second), 0},
		{"next_month_free_resets_to_10", monthReset, 10},
	}
	for _, tc := range cases {
		left, reset, err := DomainAllowanceWithCalendar(dbCal, cal, &user, tc.at)
		if err != nil {
			t.Fatalf("%s: err=%v", tc.name, err)
		}
		if left != tc.want {
			t.Fatalf("%s: left=%d, want %d", tc.name, left, tc.want)
		}
		if tc.at.Before(monthReset) && !reset.Equal(monthReset) {
			t.Fatalf("%s: reset=%v, want %v", tc.name, reset, monthReset)
		}
	}
}

func TestQuoteRentalAtUsesLockedBenefitDiscountAtAsOf(t *testing.T) {
	db, user := walletDB(t)
	cal := localday.MustParseTimezone("UTC")
	dbCal := sitecal.WithCalendar(db, cal)
	t0 := time.Date(2026, 9, 1, 0, 0, 0, 0, time.UTC)

	if err := db.AutoMigrate(&models.RemotePoolAssignment{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.SystemBillingSettings{ID: 1, OutlookUnitCents: 1000}).Error; err != nil {
		t.Fatal(err)
	}
	_ = seedPlan(t, db, models.PlanCodeFree, 0, true)
	pro := models.Plan{
		Code:              models.PlanCodePro,
		Name:              "Pro",
		IsActive:          true,
		PriceMonthlyCents: 2990,
		RentalDiscountBPS: 1500, // V1: 15% off -> 850/unit
		QuotaJSON:         `{"advanced_lease_total":10,"advanced_lease_daily":10,"advanced_lease_batch":10}`,
	}
	if err := db.Create(&pro).Error; err != nil {
		t.Fatal(err)
	}
	v1, err := quota.CreateInitialPlanBenefitVersion(db, &pro, 0, t0)
	if err != nil {
		t.Fatal(err)
	}
	// 发布 V2：50% off -> 500/unit。
	pro.RentalDiscountBPS = 5000
	if err := db.Model(&pro).Update("rental_discount_bps", 5000).Error; err != nil {
		t.Fatal(err)
	}
	v2, _, err := quota.PublishPlanBenefitVersionIfChanged(db, &pro, 1, t0)
	if err != nil {
		t.Fatal(err)
	}

	// 用户先排队 7 天 V1，紧接着 7 天 V2；随后运营再把目录改到 8000 bps（V3）。
	seven := int64(7)
	if err := dbCal.Transaction(func(tx *gorm.DB) error {
		if _, err := quota.GrantEntitlement(tx, cal, quota.GrantRequest{
			UserID: user.ID, PlanID: pro.ID, BenefitID: v1.ID,
			SourceKind: models.EntitlementSourceOrder, SourceID: "rent-seg-v1",
			TermKind: models.EntitlementTermFinite, DurationDays: &seven,
			DurationPolicy: models.DurationPolicyCalendarDays, GrantedAt: t0,
		}); err != nil {
			return err
		}
		_, err := quota.GrantEntitlement(tx, cal, quota.GrantRequest{
			UserID: user.ID, PlanID: pro.ID, BenefitID: v2.ID,
			SourceKind: models.EntitlementSourceOrder, SourceID: "rent-seg-v2",
			TermKind: models.EntitlementTermFinite, DurationDays: &seven,
			DurationPolicy: models.DurationPolicyCalendarDays, GrantedAt: t0,
		})
		return err
	}); err != nil {
		t.Fatal(err)
	}

	pro.RentalDiscountBPS = 8000
	if err := db.Model(&pro).Update("rental_discount_bps", 8000).Error; err != nil {
		t.Fatal(err)
	}
	if _, _, err := quota.PublishPlanBenefitVersionIfChanged(db, &pro, 1, t0); err != nil {
		t.Fatal(err)
	}

	// 第 1 天：命中 V1 (1500 bps -> 850 分/个)。
	q1, err := QuoteRentalAt(dbCal, user.ID, models.RemoteFamilyOutlook, 2, t0.AddDate(0, 0, 1))
	if err != nil || q1.DiscountBPS != 1500 || q1.AmountCents != 1700 {
		t.Fatalf("day 1 quote = %+v err=%v, want 1500 bps / 1700 cents", q1, err)
	}
	// 第 8 天：切入 V2 (5000 bps -> 500 分/个)。
	q8, err := QuoteRentalAt(dbCal, user.ID, models.RemoteFamilyOutlook, 2, t0.AddDate(0, 0, 8))
	if err != nil || q8.DiscountBPS != 5000 || q8.AmountCents != 1000 {
		t.Fatalf("day 8 quote = %+v err=%v, want 5000 bps / 1000 cents", q8, err)
	}
	// 第 20 天：全部过期回落 Free (0 bps -> 1000 分/个)。
	q20, err := QuoteRentalAt(dbCal, user.ID, models.RemoteFamilyOutlook, 2, t0.AddDate(0, 0, 20))
	if err != nil || q20.DiscountBPS != 0 || q20.AmountCents != 2000 {
		t.Fatalf("day 20 quote = %+v err=%v, want 0 bps / 2000 cents", q20, err)
	}

	// 验证 RentInventoryAt 使用传入的 asOf（第 8 天按 V2 的 500 分扣款）。
	seedBalance(t, db, user.ID, 1000, 0)
	day8 := t0.AddDate(0, 0, 8)
	if err := dbCal.Transaction(func(tx *gorm.DB) error {
		_, err := RentInventoryAt(tx, RentalOrder{
			UserID:        user.ID,
			Family:        models.RemoteFamilyOutlook,
			Count:         1,
			RequestID:     "rent-at-day8",
			ExpectedCents: 500,
			ExpectedHours: 24,
			LeaseForNewOrder: func(*gorm.DB) (time.Duration, error) {
				return 24 * time.Hour, nil
			},
		}, day8, func(lease time.Duration) ([]models.RemotePoolAssignment, error) {
			exp := day8.Add(lease)
			row := models.RemotePoolAssignment{
				UserID:     user.ID,
				Status:     models.RemoteAssignmentStatusActive,
				AssignedAt: day8,
				ExpiresAt:  &exp,
			}
			if err := tx.Create(&row).Error; err != nil {
				return nil, err
			}
			return []models.RemotePoolAssignment{row}, nil
		})
		return err
	}); err != nil {
		t.Fatalf("RentInventoryAt day 8: %v", err)
	}
	checkBalance(t, db, user.ID, 500, 0)
	// 验证第 8 天报 V1 价格 850 分会被 ErrPriceChanged 拒绝。
	if err := dbCal.Transaction(func(tx *gorm.DB) error {
		_, err := RentInventoryAt(tx, RentalOrder{
			UserID:        user.ID,
			Family:        models.RemoteFamilyOutlook,
			Count:         1,
			RequestID:     fmt.Sprintf("rent-stale-day8-%d", user.ID),
			ExpectedCents: 850,
			ExpectedHours: 24,
			LeaseForNewOrder: func(*gorm.DB) (time.Duration, error) {
				return 24 * time.Hour, nil
			},
		}, day8, func(time.Duration) ([]models.RemotePoolAssignment, error) {
			t.Fatal("should not assign on stale quote")
			return nil, nil
		})
		return err
	}); !errors.Is(err, ErrPriceChanged) {
		t.Fatalf("stale day8 rent = %v, want ErrPriceChanged", err)
	}
}
