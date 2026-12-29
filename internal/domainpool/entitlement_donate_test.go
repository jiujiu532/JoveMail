package domainpool

import (
	"errors"
	"sync"
	"testing"
	"time"

	"jovemail/internal/billing"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/sitecal"

	"gorm.io/gorm"
)

func TestDrawLocksVersionAtDrawTimeAndSurvivesSubsequentChangesAndDiscontinue(t *testing.T) {
	db := donateTestDB(t)
	cal := localday.MustParseTimezone("UTC")
	dbCal := sitecal.WithCalendar(db, cal)
	t0 := time.Date(2026, 6, 1, 10, 0, 0, 0, time.UTC)

	u := newDonor(t, db, "draw-lock@example.test")
	// 1. 建 Plus V1（配额 50），用户先获得 2 次抽数。
	plan := models.Plan{
		Code:              models.PlanCodePlus,
		Name:              "Plus",
		IsActive:          true,
		PriceMonthlyCents: 990,
		QuotaJSON:         `{"mailboxes_total":50}`,
	}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	v1, err := quota.CreateInitialPlanBenefitVersion(db, &plan, 0, t0)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.DonateAccount{UserID: u.ID, DrawsAvailable: 2}).Error; err != nil {
		t.Fatal(err)
	}

	// 2. 用户拿到抽数后，运营发布 Plus V2（配额 200）并更新奖池 revision=5。
	plan.QuotaJSON = `{"mailboxes_total":200}`
	if err := db.Model(&plan).Update("quota_json", plan.QuotaJSON).Error; err != nil {
		t.Fatal(err)
	}
	v2, changed, err := quota.PublishPlanBenefitVersionIfChanged(db, &plan, 1, t0.Add(time.Hour))
	if err != nil || !changed || v2.ID == v1.ID {
		t.Fatalf("publish v2: %+v changed=%v err=%v", v2, changed, err)
	}
	setPool(t, db, PrizeSpec{ID: "plus-7d", Kind: models.DonatePrizePlan, PlanID: plan.ID, PlanDays: 7, Weight: 1})
	if err := db.Model(&models.DonateRewardSettings{}).Where("id = 1").Update("revision", 5).Error; err != nil {
		t.Fatal(err)
	}

	// 3. 第 1 次抽奖应按实际抽奖时刻生效版本 V2 锁定。
	tDraw := t0.Add(2 * time.Hour)
	var res1 DrawResult
	if err := dbCal.Transaction(func(tx *gorm.DB) error {
		var err error
		res1, err = DrawOnceWithRequest(tx, u.ID, "draw-v2-1", tDraw)
		return err
	}); err != nil {
		t.Fatalf("first draw: %v", err)
	}
	var drawRow models.DonateDomainDraw
	if err := db.First(&drawRow, res1.DrawID).Error; err != nil {
		t.Fatal(err)
	}
	if drawRow.PoolRevision != 5 || drawRow.PlanID == nil || *drawRow.PlanID != plan.ID ||
		drawRow.BenefitID == nil || *drawRow.BenefitID != v2.ID || drawRow.DurationDays != 7 ||
		drawRow.RequestID == nil || *drawRow.RequestID != "draw-v2-1" {
		t.Fatalf("draw row locked fields mismatch: %+v", drawRow)
	}

	// 4. 随后运营再发布 V3（配额 500）并停售 Plus。
	plan.QuotaJSON = `{"mailboxes_total":500}`
	plan.IsActive = false
	if err := db.Model(&plan).Updates(map[string]any{"quota_json": plan.QuotaJSON, "is_active": false}).Error; err != nil {
		t.Fatal(err)
	}
	if _, _, err := quota.PublishPlanBenefitVersionIfChanged(db, &plan, 1, t0.Add(3*time.Hour)); err != nil {
		t.Fatal(err)
	}

	// 已抽中权益始终按 V2（200）执行，不漂移到 V3 也不受停售影响。
	proj, err := quota.ResolveMembershipAt(dbCal, &u, tDraw.Add(24*time.Hour))
	if err != nil || proj.BenefitID == nil || *proj.BenefitID != v2.ID {
		t.Fatalf("projection drifted after v3/discontinue: %+v err=%v", proj, err)
	}
	box, err := quota.ResolveDimensionWithCalendar(dbCal, cal, u.ID, quota.DimMailboxesTotal, tDraw.Add(24*time.Hour))
	if err != nil || box.Limit != 200 {
		t.Fatalf("mailboxes_total = %+v err=%v, want 200 (v2)", box, err)
	}

	// 5. 剩余第 2 次抽数在奖池引用停售套餐时被拒绝，不扣抽数、不暗换奖品。
	if err := dbCal.Transaction(func(tx *gorm.DB) error {
		_, err := DrawOnceWithRequest(tx, u.ID, "draw-after-discontinue", tDraw.Add(4*time.Hour))
		return err
	}); !errors.Is(err, ErrIllegalPrize) {
		t.Fatalf("draw against discontinued plan = %v, want ErrIllegalPrize", err)
	}
	if s := summary(t, db, u.ID, tDraw.Add(4*time.Hour)); s.DrawsAvailable != 1 {
		t.Fatalf("failed draw consumed draw balance: %+v", s)
	}
}

func TestDrawRequestIDReplayIsIdempotentAndValidatesFormat(t *testing.T) {
	db := donateTestDB(t)
	t0 := time.Date(2026, 7, 1, 10, 0, 0, 0, time.UTC)
	u := newDonor(t, db, "replay-draw@example.test")
	if err := db.Create(&models.DonateAccount{UserID: u.ID, DrawsAvailable: 1}).Error; err != nil {
		t.Fatal(err)
	}
	setPool(t, db, PrizeSpec{ID: "cash-50", Kind: models.DonatePrizeBalance, Cents: 50, Weight: 1})

	// 非法 request_id 拒绝且不扣抽数。
	for _, bad := range []string{" bad", "bad space", "-leading-dash", "has/slash", string(make([]byte, 65))} {
		if err := db.Transaction(func(tx *gorm.DB) error {
			_, err := DrawOnceWithRequest(tx, u.ID, bad, t0)
			return err
		}); !errors.Is(err, ErrInvalidRequestID) {
			t.Fatalf("bad request_id %q = %v, want ErrInvalidRequestID", bad, err)
		}
	}
	if s := summary(t, db, u.ID, t0); s.DrawsAvailable != 1 {
		t.Fatalf("invalid request_id changed draws: %+v", s)
	}

	// 首次抽奖消耗最后 1 次抽数并入账 50 分。
	var first DrawResult
	if err := db.Transaction(func(tx *gorm.DB) error {
		var err error
		first, err = DrawOnceWithRequest(tx, u.ID, "req-draw-001", t0)
		return err
	}); err != nil {
		t.Fatalf("first draw: %v", err)
	}
	if first.DrawID == 0 || first.Prize.ID != "cash-50" || first.DrawsAvailable != 0 {
		t.Fatalf("first result = %+v", first)
	}

	// 即使抽数已为 0 且奖池后续被清空，同 request_id 重放仍幂等返回同一结果且不多入账。
	if err := db.Model(&models.DonateRewardSettings{}).Where("id = 1").Update("machine_json", DefaultMachineJSON()).Error; err != nil {
		t.Fatal(err)
	}
	var replay DrawResult
	if err := db.Transaction(func(tx *gorm.DB) error {
		var err error
		replay, err = DrawOnceWithRequest(tx, u.ID, "req-draw-001", t0.Add(time.Minute))
		return err
	}); err != nil {
		t.Fatalf("replay draw: %v", err)
	}
	if replay.DrawID != first.DrawID || replay.Prize != first.Prize || replay.Granted != first.Granted || replay.DrawsAvailable != 0 {
		t.Fatalf("replay=%+v want match first=%+v", replay, first)
	}
	bal, err := billing.WalletBalance(db, u.ID)
	if err != nil || bal.Cents != 50 {
		t.Fatalf("wallet balance after replay = %+v err=%v, want 50", bal, err)
	}
	var drawCount int64
	db.Model(&models.DonateDomainDraw{}).Where("user_id = ?", u.ID).Count(&drawCount)
	if drawCount != 1 {
		t.Fatalf("draw rows = %d, want 1", drawCount)
	}
}

func TestDrawPlanGrantFailureRollsBackDrawAndDrawsAvailable(t *testing.T) {
	db := donateTestDB(t)
	t0 := time.Date(2026, 7, 2, 10, 0, 0, 0, time.UTC)
	u := newDonor(t, db, "rollback-draw@example.test")
	plan := models.Plan{Code: models.PlanCodePlus, Name: "Plus", IsActive: true, QuotaJSON: `{"mailboxes_total":80}`}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := quota.CreateInitialPlanBenefitVersion(db, &plan, 0, t0); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.DonateAccount{UserID: u.ID, DrawsAvailable: 1}).Error; err != nil {
		t.Fatal(err)
	}
	setPool(t, db, PrizeSpec{ID: "plus-week", Kind: models.DonatePrizePlan, PlanID: plan.ID, PlanDays: 7, Weight: 1})

	injected := errors.New("simulated membership_grants error")
	failGrant := true
	if err := db.Callback().Create().Before("gorm:create").Register("test:donate_fail_grant", func(tx *gorm.DB) {
		if _, ok := tx.Statement.Dest.(*models.MembershipGrant); ok && failGrant {
			tx.AddError(injected)
		}
	}); err != nil {
		t.Fatal(err)
	}

	if err := db.Transaction(func(tx *gorm.DB) error {
		_, err := DrawOnceWithRequest(tx, u.ID, "req-rollback-1", t0)
		return err
	}); !errors.Is(err, injected) {
		t.Fatalf("expected injected error, got %v", err)
	}
	var draws, ops, grants int64
	db.Model(&models.DonateDomainDraw{}).Count(&draws)
	db.Model(&models.WalletOperation{}).Count(&ops)
	db.Model(&models.MembershipGrant{}).Count(&grants)
	if draws != 0 || ops != 0 || grants != 0 || summary(t, db, u.ID, t0).DrawsAvailable != 1 {
		t.Fatalf("rollback incomplete: draws=%d ops=%d grants=%d avail=%d", draws, ops, grants, summary(t, db, u.ID, t0).DrawsAvailable)
	}

	// 恢复后同一 request_id 成功完成。
	failGrant = false
	if err := db.Transaction(func(tx *gorm.DB) error {
		_, err := DrawOnceWithRequest(tx, u.ID, "req-rollback-1", t0)
		return err
	}); err != nil {
		t.Fatalf("retry after rollback: %v", err)
	}
	if summary(t, db, u.ID, t0).DrawsAvailable != 0 {
		t.Fatalf("draws_available should be 0 after successful retry")
	}
}

func TestValidatePoolRejectsPlanWithoutCurrentBenefitAndConcurrentDrawWithPurchaseHasNoDeadlock(t *testing.T) {
	db := donateTestDB(t)
	t0 := time.Date(2026, 7, 3, 10, 0, 0, 0, time.UTC)

	// 无 CurrentBenefitID 的套餐被 validatePool 拒绝。
	brokenPlan := models.Plan{Code: models.PlanCodePro, Name: "Pro", IsActive: true, QuotaJSON: `{}`}
	if err := db.Create(&brokenPlan).Error; err != nil {
		t.Fatal(err)
	}
	if err := validatePool([]PrizeSpec{{ID: "broken", Kind: models.DonatePrizePlan, PlanID: brokenPlan.ID, PlanDays: 7, Weight: 1}}, db); !errors.Is(err, ErrIllegalPrize) {
		t.Fatalf("plan without current_benefit_id err = %v, want ErrIllegalPrize", err)
	}

	// 并发混合执行 DrawOnceWithRequest、ProcessDue 与 billing.PurchasePlanAt 验证统一锁序无死锁。
	u := newDonor(t, db, "lock-order@example.test")
	plus := models.Plan{Code: models.PlanCodePlus, Name: "Plus", IsActive: true, PriceMonthlyCents: 500, QuotaJSON: `{"mailboxes_total":40}`}
	if err := db.Create(&plus).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := quota.CreateInitialPlanBenefitVersion(db, &plus, 0, t0); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.DonateAccount{UserID: u.ID, DrawsAvailable: 1}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.CreditLedger{UserID: u.ID, Reason: models.CreditReasonManualAdjust, RefID: "seed-bal", DeltaCents: 1000}).Error; err != nil {
		t.Fatal(err)
	}
	setPool(t, db, PrizeSpec{ID: "plus-3d", Kind: models.DonatePrizePlan, PlanID: plus.ID, PlanDays: 3, Weight: 1})

	var wg sync.WaitGroup
	errs := make(chan error, 2)
	startCh := make(chan struct{})
	wg.Add(2)
	go func() {
		defer wg.Done()
		<-startCh
		errs <- db.Transaction(func(tx *gorm.DB) error {
			_, err := DrawOnceWithRequest(tx, u.ID, "concurrent-draw", t0)
			return err
		})
	}()
	go func() {
		defer wg.Done()
		<-startCh
		_, err := billing.PurchasePlanAt(db, u.ID, plus.ID, models.OrderDurationMonthly, "concurrent-buy", 500, plus.CurrentBenefitID, t0)
		errs <- err
	}()
	close(startCh)
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("concurrent draw/purchase failed: %v", err)
		}
	}
	var grantCount int64
	if err := db.Model(&models.MembershipGrant{}).Where("user_id = ?", u.ID).Count(&grantCount).Error; err != nil || grantCount != 2 {
		t.Fatalf("expected 2 independent grants (order + donation_draw), got %d err=%v", grantCount, err)
	}
	// 两笔同档排期顺延总计 33 天（30 + 3）。
	_, exp, err := quota.MembershipAt(db, &u, t0)
	if err != nil || exp == nil || !exp.Equal(t0.AddDate(0, 0, 33)) {
		t.Fatalf("combined expiry = %v err=%v, want %v", exp, err, t0.AddDate(0, 0, 33))
	}
}
