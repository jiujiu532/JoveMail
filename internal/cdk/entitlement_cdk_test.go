package cdk

import (
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/sitecal"

	"gorm.io/gorm"
)

func TestIssueBatch50SharesSingleFrozenSpecAndSurvivesPlanChanges(t *testing.T) {
	db := openCDKTestDB(t)
	cal := localday.MustParseTimezone("UTC")
	dbCal := sitecal.WithCalendar(db, cal)
	t0 := time.Date(2026, 6, 1, 8, 0, 0, 0, time.UTC)

	plan := createVersionedPlan(t, db, models.Plan{
		Code:              models.PlanCodePro,
		Name:              "Pro",
		IsActive:          true,
		PriceMonthlyCents: 2990,
		DomainFreeMonthly: 30,
		RentalDiscountBPS: 1500,
		QuotaJSON:         `{"mailboxes_total":100,"api_call_daily":2000}`,
	})
	v1ID := *plan.CurrentBenefitID
	adminID := uint(9)
	payload, _ := json.Marshal(planPayload{PlanID: plan.ID, DurationDays: 14})

	items, spec, err := IssueBatch(dbCal, BatchIssueSpec{
		Type:              models.CDKTypePlan,
		Payload:           payload,
		MaxUses:           1,
		Count:             50,
		Batch:             "promo-50",
		CreatedBy:         &adminID,
		ExpectedBenefitID: &v1ID,
		Now:               t0,
	})
	if err != nil {
		t.Fatalf("IssueBatch 50: %v", err)
	}
	if len(items) != 50 {
		t.Fatalf("issued count = %d, want 50", len(items))
	}
	if spec == nil || spec.ID == 0 || spec.BenefitID != v1ID || spec.TermKind != models.EntitlementTermFinite ||
		spec.DurationDays == nil || *spec.DurationDays != 14 || spec.DurationPolicy != models.DurationPolicyCalendarDays {
		t.Fatalf("issue spec = %+v", spec)
	}
	var specCount int64
	if err := db.Model(&models.CDKIssueSpec{}).Count(&specCount).Error; err != nil || specCount != 1 {
		t.Fatalf("cdk_issue_specs rows = %d err=%v, want 1", specCount, err)
	}
	for i, item := range items {
		if item.Row.IssueSpecID == nil || *item.Row.IssueSpecID != spec.ID || item.Row.BenefitID == nil || *item.Row.BenefitID != v1ID {
			t.Fatalf("item %d missing frozen spec/benefit: %+v", i, item.Row)
		}
	}

	// 签发后运营发布 V2（配额 500、折扣 6000 bps）、涨价并停售。
	plan.QuotaJSON = `{"mailboxes_total":500,"api_call_daily":9000}`
	plan.RentalDiscountBPS = 6000
	plan.IsActive = false
	if err := db.Model(&plan).Updates(map[string]any{
		"quota_json":          plan.QuotaJSON,
		"rental_discount_bps": plan.RentalDiscountBPS,
		"is_active":           plan.IsActive,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if _, _, err := quota.PublishPlanBenefitVersionIfChanged(db, &plan, adminID, t0.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}

	// 未兑有效码兑换仍严格按冻结 V1 生效。
	u := createUser(t, db, "cdk-v1-redeemer@example.test")
	redeemAt := t0.Add(2 * time.Hour)
	if _, err := RedeemAt(dbCal, u.ID, items[49].Plain, redeemAt); err != nil {
		t.Fatalf("redeem locked v1 cdk: %v", err)
	}
	proj, err := quota.ResolveMembershipAt(dbCal, &u, redeemAt)
	if err != nil {
		t.Fatal(err)
	}
	if proj.BenefitID == nil || *proj.BenefitID != v1ID || proj.Plan == nil || proj.Plan.RentalDiscountBPS != 1500 {
		t.Fatalf("redeemed cdk drifted from v1: %+v", proj)
	}
	boxQuota, err := quota.ResolveDimensionWithCalendar(dbCal, cal, u.ID, quota.DimMailboxesTotal, redeemAt)
	if err != nil || boxQuota.Limit != 100 {
		t.Fatalf("mailboxes_total = %+v err=%v, want 100 (v1)", boxQuota, err)
	}
}

func TestIssueBatchRejectsFreePlanStaleBenefitAndOverLimit(t *testing.T) {
	db := openCDKTestDB(t)
	free := createVersionedPlan(t, db, models.Plan{Code: models.PlanCodeFree, Name: "Free", IsActive: true, QuotaJSON: `{}`})
	pro := createVersionedPlan(t, db, models.Plan{Code: models.PlanCodePro, Name: "Pro", IsActive: true, QuotaJSON: `{"mailboxes_total":100}`})
	v1ID := *pro.CurrentBenefitID

	// 1. 拒发 Free 套餐码。
	freePayload, _ := json.Marshal(planPayload{PlanID: free.ID, DurationDays: 30})
	if _, _, err := IssueBatch(db, BatchIssueSpec{Type: models.CDKTypePlan, Payload: freePayload, MaxUses: 1, Count: 1}); !errors.Is(err, ErrFreePlanNotAllowed) {
		t.Fatalf("free plan cdk err = %v, want ErrFreePlanNotAllowed", err)
	}

	// 2. 发布 V2 后持旧 expected_benefit_id=V1 签发返回 ErrBenefitChanged。
	pro.QuotaJSON = `{"mailboxes_total":200}`
	if err := db.Model(&pro).Update("quota_json", pro.QuotaJSON).Error; err != nil {
		t.Fatal(err)
	}
	if _, _, err := quota.PublishPlanBenefitVersionIfChanged(db, &pro, 1, time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	proPayload, _ := json.Marshal(planPayload{PlanID: pro.ID, DurationDays: 30})
	if _, _, err := IssueBatch(db, BatchIssueSpec{
		Type:              models.CDKTypePlan,
		Payload:           proPayload,
		MaxUses:           1,
		Count:             5,
		ExpectedBenefitID: &v1ID,
	}); !errors.Is(err, ErrBenefitChanged) {
		t.Fatalf("stale expected_benefit_id err = %v, want ErrBenefitChanged", err)
	}

	// 3. 超量（>50）或 <=0 拒绝。
	if _, _, err := IssueBatch(db, BatchIssueSpec{Type: models.CDKTypePlan, Payload: proPayload, MaxUses: 1, Count: 51}); err == nil {
		t.Fatal("expected error for count=51")
	}
	if _, _, err := IssueBatch(db, BatchIssueSpec{Type: models.CDKTypePlan, Payload: proPayload, MaxUses: 1, Count: 0}); err == nil {
		t.Fatal("expected error for count=0")
	}

	// 以上失败均零写入。
	var cdkCount, specCount int64
	db.Model(&models.CDK{}).Count(&cdkCount)
	db.Model(&models.CDKIssueSpec{}).Count(&specCount)
	if cdkCount != 0 || specCount != 0 {
		t.Fatalf("failed issues left rows: cdks=%d specs=%d", cdkCount, specCount)
	}
}

func TestRedeemPlanCDKConcurrentLastSlotAtMostOneWins(t *testing.T) {
	db := openCDKTestDB(t)
	pro := createVersionedPlan(t, db, models.Plan{Code: models.PlanCodePro, Name: "Pro", IsActive: true, QuotaJSON: `{"mailboxes_total":120}`})
	u1 := createUser(t, db, "slot-1@example.test")
	u2 := createUser(t, db, "slot-2@example.test")
	u3 := createUser(t, db, "slot-3@example.test")

	payload, _ := json.Marshal(planPayload{PlanID: pro.ID, DurationDays: 7})
	issued, err := Issue(db, IssueSpec{Type: models.CDKTypePlan, Payload: payload, MaxUses: 2})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	if _, err := RedeemAt(db, u1.ID, issued.Plain, now); err != nil {
		t.Fatalf("first slot redeem: %v", err)
	}

	// 剩余最后 1 个名额由 U2 / U3 并发争夺，至多 1 人成功。
	start := make(chan struct{})
	var wg sync.WaitGroup
	errs := make(chan error, 2)
	for _, uid := range []uint{u2.ID, u3.ID} {
		wg.Add(1)
		go func(id uint) {
			defer wg.Done()
			<-start
			_, err := RedeemAt(db, id, issued.Plain, now)
			errs <- err
		}(uid)
	}
	close(start)
	wg.Wait()
	close(errs)

	wins, full := 0, 0
	for err := range errs {
		switch {
		case err == nil:
			wins++
		case errors.Is(err, ErrFullyRedeemed):
			full++
		default:
			t.Fatalf("unexpected concurrent error: %v", err)
		}
	}
	if wins != 1 || full != 1 {
		t.Fatalf("wins=%d full=%d, want 1/1", wins, full)
	}

	var fresh models.CDK
	if err := db.First(&fresh, issued.Row.ID).Error; err != nil || fresh.RedeemCount != 2 {
		t.Fatalf("cdk redeem_count = %d err=%v, want 2", fresh.RedeemCount, err)
	}
	var redemptions, grants int64
	db.Model(&models.CDKRedemption{}).Count(&redemptions)
	db.Model(&models.MembershipGrant{}).Where("source_kind = ?", models.EntitlementSourceCDKRedemption).Count(&grants)
	if redemptions != 2 || grants != 2 {
		t.Fatalf("redemptions=%d grants=%d, want 2/2", redemptions, grants)
	}
}

func TestRedeemTimedCDKOnPermanentBaseSameVersionNoopAndDifferentVersionTempSwitch(t *testing.T) {
	db := openCDKTestDB(t)
	cal := localday.MustParseTimezone("UTC")
	dbCal := sitecal.WithCalendar(db, cal)
	t0 := time.Date(2026, 10, 1, 0, 0, 0, 0, time.UTC)

	pro := createVersionedPlan(t, db, models.Plan{
		Code:      models.PlanCodePro,
		Name:      "Pro",
		IsActive:  true,
		QuotaJSON: `{"mailboxes_total":100}`,
	})
	v1ID := *pro.CurrentBenefitID
	user := createUser(t, db, "perm-base-cdk@example.test")

	// 1. 先签发并兑换永久 Pro V1 底座 CDK（duration_days = 0 -> permanent）。
	permPayload, _ := json.Marshal(planPayload{PlanID: pro.ID, DurationDays: 0})
	permItems, permSpec, err := IssueBatch(dbCal, BatchIssueSpec{
		Type: models.CDKTypePlan, Payload: permPayload, MaxUses: 1, Count: 1, Now: t0,
	})
	if err != nil {
		t.Fatal(err)
	}
	if permSpec.TermKind != models.EntitlementTermPermanent || permSpec.DurationDays != nil || permSpec.DurationPolicy != models.DurationPolicyPermanent {
		t.Fatalf("permanent spec = %+v", permSpec)
	}
	if _, err := RedeemAt(dbCal, user.ID, permItems[0].Plain, t0); err != nil {
		t.Fatalf("redeem permanent base: %v", err)
	}

	// 2. 同版限时 Pro V1 30 天 CDK 落入永久 V1 底座：记 noop_covered_by_permanent，且同人不可再兑。
	v1TimedPayload, _ := json.Marshal(planPayload{PlanID: pro.ID, DurationDays: 30})
	v1Timed, _, err := IssueBatch(dbCal, BatchIssueSpec{
		Type: models.CDKTypePlan, Payload: v1TimedPayload, MaxUses: 5, Count: 1, Now: t0,
	})
	if err != nil {
		t.Fatal(err)
	}
	rNoop, err := RedeemAt(dbCal, user.ID, v1Timed[0].Plain, t0.Add(time.Hour))
	if err != nil {
		t.Fatalf("redeem same-version timed on perm base: %v", err)
	}
	var noopGrant models.MembershipGrant
	if err := db.Where("source_kind = ? AND source_id = ?", models.EntitlementSourceCDKRedemption, strconv.FormatUint(uint64(rNoop.ID), 10)).First(&noopGrant).Error; err != nil {
		t.Fatal(err)
	}
	if noopGrant.Effect != models.EntitlementEffectNoopCoveredByPermanent {
		t.Fatalf("same-version timed effect = %q, want %q", noopGrant.Effect, models.EntitlementEffectNoopCoveredByPermanent)
	}
	if _, err := RedeemAt(dbCal, user.ID, v1Timed[0].Plain, t0.Add(2*time.Hour)); !errors.Is(err, ErrAlreadyRedeemed) {
		t.Fatalf("re-redeem noop code = %v, want ErrAlreadyRedeemed", err)
	}

	// 3. 运营发布 Pro V2（mailboxes_total = 300）并签发 7 天限时 CDK。
	pro.QuotaJSON = `{"mailboxes_total":300}`
	if err := db.Model(&pro).Update("quota_json", pro.QuotaJSON).Error; err != nil {
		t.Fatal(err)
	}
	v2, _, err := quota.PublishPlanBenefitVersionIfChanged(db, &pro, 1, t0.Add(3*time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	v2TimedPayload, _ := json.Marshal(planPayload{PlanID: pro.ID, DurationDays: 7})
	v2Timed, _, err := IssueBatch(dbCal, BatchIssueSpec{
		Type: models.CDKTypePlan, Payload: v2TimedPayload, MaxUses: 1, Count: 1, Now: t0.Add(3 * time.Hour),
	})
	if err != nil {
		t.Fatal(err)
	}
	tSwitch := t0.Add(4 * time.Hour)
	rSwitch, err := RedeemAt(dbCal, user.ID, v2Timed[0].Plain, tSwitch)
	if err != nil {
		t.Fatalf("redeem diff-version timed on perm base: %v", err)
	}
	var switchGrant models.MembershipGrant
	if err := db.Where("source_kind = ? AND source_id = ?", models.EntitlementSourceCDKRedemption, strconv.FormatUint(uint64(rSwitch.ID), 10)).First(&switchGrant).Error; err != nil {
		t.Fatal(err)
	}
	if switchGrant.Effect != models.EntitlementEffectScheduled {
		t.Fatalf("diff-version timed effect = %q, want scheduled", switchGrant.Effect)
	}

	// 运行期内（第 3 天）：临时切换至 V2（300 mailboxes）。
	during := tSwitch.AddDate(0, 0, 3)
	projDuring, err := quota.ResolveMembershipAt(dbCal, &user, during)
	if err != nil || projDuring.BenefitID == nil || *projDuring.BenefitID != v2.ID || !projDuring.HasPermanentBase {
		t.Fatalf("during timed switch proj = %+v err=%v, want v2(%d) + perm base", projDuring, err, v2.ID)
	}
	boxDuring, err := quota.ResolveDimensionWithCalendar(dbCal, cal, user.ID, quota.DimMailboxesTotal, during)
	if err != nil || boxDuring.Limit != 300 {
		t.Fatalf("during timed switch limit = %+v err=%v, want 300", boxDuring, err)
	}

	// 7 天用完后（第 8 天）：自动回落原永久底座 V1（100 mailboxes）。
	after := tSwitch.AddDate(0, 0, 8)
	projAfter, err := quota.ResolveMembershipAt(dbCal, &user, after)
	if err != nil || projAfter.BenefitID == nil || *projAfter.BenefitID != v1ID || !projAfter.HasPermanentBase {
		t.Fatalf("after timed switch proj = %+v err=%v, want fallback v1(%d)", projAfter, err, v1ID)
	}
	boxAfter, err := quota.ResolveDimensionWithCalendar(dbCal, cal, user.ID, quota.DimMailboxesTotal, after)
	if err != nil || boxAfter.Limit != 100 {
		t.Fatalf("after timed switch limit = %+v err=%v, want 100", boxAfter, err)
	}
}

func TestRedeemPlanGrantFailureRollsBackRedemptionAndCount(t *testing.T) {
	db := openCDKTestDB(t)
	pro := createVersionedPlan(t, db, models.Plan{Code: models.PlanCodePro, Name: "Pro", IsActive: true, QuotaJSON: `{"mailboxes_total":100}`})
	user := createUser(t, db, "rollback-cdk@example.test")
	payload, _ := json.Marshal(planPayload{PlanID: pro.ID, DurationDays: 7})
	issued, err := Issue(db, IssueSpec{Type: models.CDKTypePlan, Payload: payload, MaxUses: 1})
	if err != nil {
		t.Fatal(err)
	}

	injected := errors.New("simulated entitlement write error")
	shouldFail := true
	if err := db.Callback().Create().Before("gorm:create").Register("test:cdk_fail_grant", func(tx *gorm.DB) {
		if _, ok := tx.Statement.Dest.(*models.MembershipGrant); ok && shouldFail {
			tx.AddError(injected)
		}
	}); err != nil {
		t.Fatal(err)
	}

	if _, err := RedeemAt(db, user.ID, issued.Plain, time.Now().UTC()); !errors.Is(err, injected) {
		t.Fatalf("expected injected error, got %v", err)
	}
	var redemptionCount int64
	db.Model(&models.CDKRedemption{}).Count(&redemptionCount)
	var fresh models.CDK
	if err := db.First(&fresh, issued.Row.ID).Error; err != nil {
		t.Fatal(err)
	}
	if redemptionCount != 0 || fresh.RedeemCount != 0 {
		t.Fatalf("rollback failed: redemptions=%d redeem_count=%d", redemptionCount, fresh.RedeemCount)
	}

	// 修复后同一用户可正常兑换。
	shouldFail = false
	if _, err := RedeemAt(db, user.ID, issued.Plain, time.Now().UTC()); err != nil {
		t.Fatalf("retry after rollback: %v", err)
	}
}

func TestRedeemExpiresAtComparesAcrossSQLiteOffsets(t *testing.T) {
	db := openCDKTestDB(t)
	user := createUser(t, db, "tz-cdk@example.test")
	issued := issueBalance(t, db, 100, 2)

	// 在 SQLite 中以 +08:00 偏移字符串写入 2026-06-01T12:00:00+08:00（即 04:00:00Z）。
	if err := db.Exec(`UPDATE cdks SET expires_at = ? WHERE id = ?`, "2026-06-01 12:00:00+08:00", issued.Row.ID).Error; err != nil {
		t.Fatal(err)
	}
	// 04:00:01Z 已过期（虽然 UTC 文本 "04:00:01" 字典序小于 "12:00:00"！）。
	if _, err := RedeemAt(db, user.ID, issued.Plain, time.Date(2026, 6, 1, 4, 0, 1, 0, time.UTC)); !errors.Is(err, ErrInvalid) {
		t.Fatalf("after expiry across offset = %v, want ErrInvalid", err)
	}
	// 03:59:59Z 未过期，可正常兑换。
	if _, err := RedeemAt(db, user.ID, issued.Plain, time.Date(2026, 6, 1, 3, 59, 59, 0, time.UTC)); err != nil {
		t.Fatalf("before expiry across offset = %v, want nil", err)
	}
}

func TestIssueBatchValidatesBatchLength(t *testing.T) {
	db := openCDKTestDB(t)
	balPayload, _ := json.Marshal(balancePayload{Cents: 100})

	// 80 个 Unicode 字符（含前后空白会被裁剪）应签发成功。
	valid80 := strings.Repeat("批", 80)
	items, _, err := IssueBatch(db, BatchIssueSpec{
		Type:    models.CDKTypeBalance,
		Payload: balPayload,
		MaxUses: 1,
		Count:   1,
		Batch:   "  " + valid80 + "  ",
	})
	if err != nil {
		t.Fatalf("80-rune batch should succeed, got %v", err)
	}
	if len(items) != 1 || items[0].Row.Batch != valid80 {
		t.Fatalf("unexpected issued batch row: %+v", items)
	}

	// 81 个字符应被拒绝（包含 "must"，对应管理端 HTTP 400）且零额外写入。
	for _, over := range []string{strings.Repeat("a", 81), strings.Repeat("批", 81)} {
		_, _, err := IssueBatch(db, BatchIssueSpec{
			Type:    models.CDKTypeBalance,
			Payload: balPayload,
			MaxUses: 1,
			Count:   1,
			Batch:   over,
		})
		if err == nil || !strings.Contains(strings.ToLower(err.Error()), "must") {
			t.Fatalf("81-rune batch err = %v, want validation error containing 'must'", err)
		}
	}
	var count int64
	if err := db.Model(&models.CDK{}).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("cdk rows = %d err=%v, want 1", count, err)
	}
}
