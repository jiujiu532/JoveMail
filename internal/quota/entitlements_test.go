package quota

import (
	"errors"
	"fmt"
	"testing"
	"time"

	"jovemail/internal/localday"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

func TestEntitlementVersionsImmutabilityAndNoDrift(t *testing.T) {
	db := openQuotaTestDB(t)
	cal, err := localday.ParseTimezone("Asia/Shanghai")
	if err != nil {
		t.Fatal(err)
	}
	seedPlan(t, db, models.PlanCodeFree, `{"mailboxes_total":10,"api_call_daily":200}`)
	pro := seedPlan(t, db, models.PlanCodePro, `{"mailboxes_total":500,"api_call_daily":10000}`)
	v1ID := *pro.CurrentBenefitID

	// 仅改文案/价格/JSON 键顺序，不得产生新权益版本。
	pro.Name = "Pro Renamed"
	pro.QuotaJSON = `{"api_call_daily":10000,"mailboxes_total":500,"webhooks":0}`
	if _, changed, err := PublishPlanBenefitVersionIfChanged(db, &pro, 1, time.Now().UTC()); err != nil || changed || *pro.CurrentBenefitID != v1ID {
		t.Fatalf("non-benefit edit should keep v1: changed=%v id=%v err=%v", changed, pro.CurrentBenefitID, err)
	}

	// 发布 V2：500箱/1万 -> 300箱/2万。
	pro.QuotaJSON = `{"mailboxes_total":300,"api_call_daily":20000}`
	v2, changed, err := PublishPlanBenefitVersionIfChanged(db, &pro, 1, time.Now().UTC())
	if err != nil || !changed || v2.VersionNo != 2 {
		t.Fatalf("expected v2 benefit: changed=%v v2=%+v err=%v", changed, v2, err)
	}
	v2ID := v2.ID

	user := quotaUser(t, db, nil)
	t0 := time.Date(2026, 1, 1, 4, 0, 0, 0, time.UTC) // 上海 12:00

	// V1 30 天 + 续购 V2 90 天，随后运营发布 V3（999箱/9万）。
	if _, err := GrantEntitlement(db, cal, GrantRequest{
		UserID: user.ID, PlanID: pro.ID, BenefitID: v1ID,
		SourceKind: models.EntitlementSourceOrder, SourceID: "ord-v1",
		TermKind: models.EntitlementTermFinite, DurationDays: int64Ptr(30), DurationPolicy: models.DurationPolicyCalendarDays,
		GrantedAt: t0,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := GrantEntitlement(db, cal, GrantRequest{
		UserID: user.ID, PlanID: pro.ID, BenefitID: v2ID,
		SourceKind: models.EntitlementSourceOrder, SourceID: "ord-v2",
		TermKind: models.EntitlementTermFinite, DurationDays: int64Ptr(90), DurationPolicy: models.DurationPolicyCalendarDays,
		GrantedAt: t0.Add(time.Hour),
	}); err != nil {
		t.Fatal(err)
	}
	pro.QuotaJSON = `{"mailboxes_total":999,"api_call_daily":90000}`
	v3, changed, err := PublishPlanBenefitVersionIfChanged(db, &pro, 1, t0.Add(2*time.Hour))
	if err != nil || !changed || v3.VersionNo != 3 {
		t.Fatalf("expected v3: changed=%v v3=%+v err=%v", changed, v3, err)
	}

	// 界点前 1 秒仍完整为 V1（500/10000），绝不拼成 500/20000。
	boundary := cal.AddCalendarDays(t0, 30).UTC()
	endV2 := cal.AddCalendarDays(boundary, 90).UTC()

	assertAt := func(at time.Time, wantBoxes, wantDaily int64, wantBenefit uint) {
		t.Helper()
		proj, err := ResolveMembershipAt(db, &user, at)
		if err != nil {
			t.Fatalf("resolve at %s: %v", at, err)
		}
		if wantBenefit == 0 {
			if proj.PlanCode != models.PlanCodeFree {
				t.Fatalf("at %s want free, got %s", at, proj.PlanCode)
			}
		} else if proj.BenefitID == nil || *proj.BenefitID != wantBenefit {
			t.Fatalf("at %s benefit=%v, want %d", at, proj.BenefitID, wantBenefit)
		}
		boxes, err := ResolveDimensionWithCalendar(db, cal, user.ID, DimMailboxesTotal, at)
		if err != nil || boxes.Limit != wantBoxes {
			t.Fatalf("at %s boxes=%d want %d err=%v", at, boxes.Limit, wantBoxes, err)
		}
		daily, err := ResolveDimensionWithCalendar(db, cal, user.ID, DimAPICallDaily, at)
		if err != nil || daily.Limit != wantDaily {
			t.Fatalf("at %s daily=%d want %d err=%v", at, daily.Limit, wantDaily, err)
		}
	}

	assertAt(boundary.Add(-time.Second), 500, 10000, v1ID)
	assertAt(boundary, 300, 20000, v2ID)
	assertAt(endV2.Add(-time.Second), 300, 20000, v2ID)
	assertAt(endV2, 10, 200, 0)
}

func TestEntitlementRevocationMiddleSegmentAndPermanentFallback(t *testing.T) {
	db := openQuotaTestDB(t)
	cal, err := localday.ParseTimezone("Asia/Shanghai")
	if err != nil {
		t.Fatal(err)
	}
	seedPlan(t, db, models.PlanCodeFree, `{"mailboxes_total":10}`)
	pro := seedPlan(t, db, models.PlanCodePro, `{"mailboxes_total":100}`)
	v1ID := *pro.CurrentBenefitID
	pro.QuotaJSON = `{"mailboxes_total":200}`
	v2, _, err := PublishPlanBenefitVersionIfChanged(db, &pro, 1, time.Now().UTC())
	if err != nil {
		t.Fatal(err)
	}
	pro.QuotaJSON = `{"mailboxes_total":300}`
	v3, _, err := PublishPlanBenefitVersionIfChanged(db, &pro, 1, time.Now().UTC())
	if err != nil {
		t.Fatal(err)
	}
	maxPlan := seedPlan(t, db, models.PlanCodeMax, `{"mailboxes_total":999}`)
	maxV1 := *maxPlan.CurrentBenefitID

	user := quotaUser(t, db, nil)
	t0 := time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC)

	// 场景 A（T09.1）：Root 赠 V2 30 天用 10 天，后有已付 V3 90 天；第 10 天撤销 Root 赠段 -> V3 立即走满 90 天，整体提前 20 天。
	rootGrant, err := GrantEntitlement(db, cal, GrantRequest{
		UserID: user.ID, PlanID: pro.ID, BenefitID: v2.ID,
		SourceKind: models.EntitlementSourceRootAssignment, SourceID: "ra-mid-1",
		TermKind: models.EntitlementTermFinite, DurationDays: int64Ptr(30), DurationPolicy: models.DurationPolicyCalendarDays,
		GrantedAt: t0,
	})
	if err != nil {
		t.Fatal(err)
	}
	paidGrant, err := GrantEntitlement(db, cal, GrantRequest{
		UserID: user.ID, PlanID: pro.ID, BenefitID: v3.ID,
		SourceKind: models.EntitlementSourceOrder, SourceID: "ord-mid-1",
		TermKind: models.EntitlementTermFinite, DurationDays: int64Ptr(90), DurationPolicy: models.DurationPolicyCalendarDays,
		GrantedAt: t0.Add(time.Hour),
	})
	if err != nil {
		t.Fatal(err)
	}
	// 伪造撤销订单来源必须拒绝。
	if _, err := RevokeManualGrant(db, cal, RevokeRequest{
		TargetUserID: user.ID, GrantID: paidGrant.Grant.ID, ActorID: 1, RequestID: "rev-bad-1", Reason: "illegal", RevokedAt: t0.AddDate(0, 0, 10),
	}); !errors.Is(err, ErrRevokeNotAllowed) {
		t.Fatalf("revoking order grant err=%v, want ErrRevokeNotAllowed", err)
	}

	day10 := cal.AddCalendarDays(t0, 10).UTC()
	revRes, err := RevokeManualGrant(db, cal, RevokeRequest{
		TargetUserID: user.ID, GrantID: rootGrant.Grant.ID, ActorID: 1, RequestID: "rev-mid-1", Reason: "trim bonus", RevokedAt: day10,
	})
	if err != nil || revRes.Idempotent {
		t.Fatalf("revoke failed: res=%+v err=%v", revRes, err)
	}
	// 重复相同 request_id 幂等返回，绝不二次前移。
	revReplay, err := RevokeManualGrant(db, cal, RevokeRequest{
		TargetUserID: user.ID, GrantID: rootGrant.Grant.ID, ActorID: 1, RequestID: "rev-mid-1", Reason: "trim bonus", RevokedAt: day10.Add(time.Hour),
	})
	if err != nil || !revReplay.Idempotent {
		t.Fatalf("expected idempotent replay, got %+v err=%v", revReplay, err)
	}
	// 同号异参冲突。
	if _, err := RevokeManualGrant(db, cal, RevokeRequest{
		TargetUserID: user.ID, GrantID: rootGrant.Grant.ID, ActorID: 1, RequestID: "rev-mid-1", Reason: "different reason", RevokedAt: day10,
	}); !errors.Is(err, ErrEntitlementConflict) {
		t.Fatalf("expected ErrEntitlementConflict, got %v", err)
	}

	// 验证已用前缀 [t0, day10) 仍为 V2，day10 立即切 V3 且持续完整 90 天。
	v3ExpectedEnd := cal.AddCalendarDays(day10, 90).UTC()
	if p, err := ResolveMembershipAt(db, &user, day10.Add(-time.Second)); err != nil || *p.BenefitID != v2.ID {
		t.Fatalf("before day10 want v2, got %+v err=%v", p, err)
	}
	if p, err := ResolveMembershipAt(db, &user, day10); err != nil || *p.BenefitID != v3.ID || !p.SegmentEnd.Equal(v3ExpectedEnd) {
		t.Fatalf("at day10 want v3 ending %s, got %+v err=%v", v3ExpectedEnd, p, err)
	}
	if p, err := ResolveMembershipAt(db, &user, v3ExpectedEnd); err != nil || p.PlanCode != models.PlanCodeFree {
		t.Fatalf("at v3 end want free, got %+v err=%v", p, err)
	}

	// 场景 B：永久 V1 底座 + 同版限时 CDK（noop 不延长）+ 异版限时 V2（自动切换）+ 更高档 Max 10 天遮盖（Pro 照常走时）+ 永久双底座撤一笔。
	user2 := quotaUser(t, db, func(u *models.User) { u.Email = "perm@example.test" })
	base1, err := GrantEntitlement(db, cal, GrantRequest{
		UserID: user2.ID, PlanID: pro.ID, BenefitID: v1ID,
		SourceKind: models.EntitlementSourceRootAssignment, SourceID: "ra-base-1",
		TermKind: models.EntitlementTermPermanent, DurationPolicy: models.DurationPolicyPermanent, GrantedAt: t0,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = GrantEntitlement(db, cal, GrantRequest{
		UserID: user2.ID, PlanID: pro.ID, BenefitID: v2.ID,
		SourceKind: models.EntitlementSourceRootAssignment, SourceID: "ra-base-2",
		TermKind: models.EntitlementTermPermanent, DurationPolicy: models.DurationPolicyPermanent, GrantedAt: t0.Add(time.Minute),
	})
	if err != nil {
		t.Fatal(err)
	}
	// 同版（v1）限时 CDK：记录来源 noop，不插 timed 排期。
	sameVerCDK, err := GrantEntitlement(db, cal, GrantRequest{
		UserID: user2.ID, PlanID: pro.ID, BenefitID: v1ID,
		SourceKind: models.EntitlementSourceCDKRedemption, SourceID: "cdk-same-v1",
		TermKind: models.EntitlementTermFinite, DurationDays: int64Ptr(15), DurationPolicy: models.DurationPolicyCalendarDays, GrantedAt: t0.Add(2 * time.Minute),
	})
	if err != nil || sameVerCDK.Grant.Effect != models.EntitlementEffectNoopCoveredByPermanent || sameVerCDK.Schedule != nil {
		t.Fatalf("same-version CDK on permanent base should noop: %+v err=%v", sameVerCDK, err)
	}
	// 异版限时 V3 30 天 + Max 10 天同时运行。
	if _, err := GrantEntitlement(db, cal, GrantRequest{
		UserID: user2.ID, PlanID: pro.ID, BenefitID: v3.ID,
		SourceKind: models.EntitlementSourceOrder, SourceID: "ord-异版-v3",
		TermKind: models.EntitlementTermFinite, DurationDays: int64Ptr(30), DurationPolicy: models.DurationPolicyCalendarDays, GrantedAt: t0,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := GrantEntitlement(db, cal, GrantRequest{
		UserID: user2.ID, PlanID: maxPlan.ID, BenefitID: maxV1,
		SourceKind: models.EntitlementSourceRootAssignment, SourceID: "ra-max-10d",
		TermKind: models.EntitlementTermFinite, DurationDays: int64Ptr(10), DurationPolicy: models.DurationPolicyCalendarDays, GrantedAt: t0,
	}); err != nil {
		t.Fatal(err)
	}
	// Day 5: Max 胜出；Day 10: Max 结束，Pro V3 仍剩 20 天（未暂停）；Day 30: Pro V3 结束，回到最早有效永久底座 V1！
	if p, err := ResolveMembershipAt(db, &user2, cal.AddCalendarDays(t0, 5)); err != nil || p.PlanCode != models.PlanCodeMax {
		t.Fatalf("day5 want max, got %+v err=%v", p, err)
	}
	if p, err := ResolveMembershipAt(db, &user2, cal.AddCalendarDays(t0, 10)); err != nil || *p.BenefitID != v3.ID {
		t.Fatalf("day10 want pro v3, got %+v err=%v", p, err)
	}
	day30 := cal.AddCalendarDays(t0, 30)
	if p, err := ResolveMembershipAt(db, &user2, day30); err != nil || *p.BenefitID != v1ID || !p.HasPermanentBase {
		t.Fatalf("day30 want fallback to permanent base v1, got %+v err=%v", p, err)
	}
	// 撤销第一笔永久底座 V1，应自动切到仍有效的第二笔永久底座 V2，且不影响既有 timed 队列。
	if _, err := RevokeManualGrant(db, cal, RevokeRequest{
		TargetUserID: user2.ID, GrantID: base1.Grant.ID, ActorID: 1, RequestID: "rev-base-1", Reason: "drop old base", RevokedAt: day30.Add(time.Hour),
	}); err != nil {
		t.Fatal(err)
	}
	if p, err := ResolveMembershipAt(db, &user2, day30.Add(2*time.Hour)); err != nil || *p.BenefitID != v2.ID || !p.HasPermanentBase {
		t.Fatalf("after revoking base1 want permanent base v2, got %+v err=%v", p, err)
	}
}

func TestLegacyDailyLimitClearingPolicyAndDSTCalendarDays(t *testing.T) {
	db := openQuotaTestDB(t)
	ny, err := localday.ParseTimezone("America/New_York")
	if err != nil {
		t.Fatal(err)
	}
	seedPlan(t, db, models.PlanCodeFree, `{"api_call_daily":200}`)
	pro := seedPlan(t, db, models.PlanCodePro, `{"api_call_daily":10000}`)
	proV1 := *pro.CurrentBenefitID

	// 1. CDK 与捐域中奖绝不清零旧 daily_limit=1000；订单与 Root 授予在成功事务内清零。
	uCDK := quotaUser(t, db, func(u *models.User) { u.Email = "cdk@example.test"; u.DailyLimit = 1000 })
	uDonate := quotaUser(t, db, func(u *models.User) { u.Email = "don@example.test"; u.DailyLimit = 1000 })
	uOrder := quotaUser(t, db, func(u *models.User) { u.Email = "ord@example.test"; u.DailyLimit = 1000 })
	uRoot := quotaUser(t, db, func(u *models.User) { u.Email = "root@example.test"; u.DailyLimit = 1000 })
	// 给 uRoot 增加个人覆盖，确认授予与撤销均不清覆盖。
	if err := db.Create(&models.UserQuotaOverride{UserID: uRoot.ID, Dimension: string(DimMailboxesTotal), Limit: 777}).Error; err != nil {
		t.Fatal(err)
	}

	// 2026-03-08 为纽约春跳 23 小时日；从 2026-03-07 12:00 EST 推进 2 个自然日历天应落到 2026-03-09 12:00 EDT（实际 47 小时）。
	nyStart := time.Date(2026, 3, 7, 12, 0, 0, 0, ny.Location())
	for _, tc := range []struct {
		user      models.User
		source    string
		wantDaily int64
		wantClear bool
		wantLimit int64
	}{
		{uCDK, models.EntitlementSourceCDKRedemption, 1000, false, 1000},
		{uDonate, models.EntitlementSourceDonationDraw, 1000, false, 1000},
		{uOrder, models.EntitlementSourceOrder, 0, true, 10000},
		{uRoot, models.EntitlementSourceRootAssignment, 0, true, 10000},
	} {
		res, err := GrantEntitlement(db, ny, GrantRequest{
			UserID: tc.user.ID, PlanID: pro.ID, BenefitID: proV1,
			SourceKind: tc.source, SourceID: "src-" + tc.source,
			TermKind: models.EntitlementTermFinite, DurationDays: int64Ptr(2), DurationPolicy: models.DurationPolicyCalendarDays,
			GrantedAt: nyStart,
		})
		if err != nil {
			t.Fatalf("%s grant: %v", tc.source, err)
		}
		if res.ClearedDailyLimit != tc.wantClear {
			t.Fatalf("%s cleared=%v want %v", tc.source, res.ClearedDailyLimit, tc.wantClear)
		}
		// 校验跨春跳 2 日历天 = 47 小时（非 48 小时）。
		if gotDur := res.Schedule.EndAt.Sub(res.Schedule.StartAt); gotDur != 47*time.Hour {
			t.Fatalf("%s DST 2 calendar days duration = %v, want 47h", tc.source, gotDur)
		}
		var reloaded models.User
		if err := db.First(&reloaded, tc.user.ID).Error; err != nil {
			t.Fatal(err)
		}
		if reloaded.DailyLimit != tc.wantDaily {
			t.Fatalf("%s user.DailyLimit = %d, want %d", tc.source, reloaded.DailyLimit, tc.wantDaily)
		}
		eff, err := ResolveDimensionWithCalendar(db, ny, tc.user.ID, DimAPICallDaily, nyStart)
		if err != nil || eff.Limit != tc.wantLimit {
			t.Fatalf("%s effective api_call_daily = %d, want %d err=%v", tc.source, eff.Limit, tc.wantLimit, err)
		}
	}

	// 验证 uRoot 单维覆盖未被清除。
	ovEff, err := ResolveDimensionWithCalendar(db, ny, uRoot.ID, DimMailboxesTotal, nyStart)
	if err != nil || ovEff.Limit != 777 {
		t.Fatalf("root override mailboxes_total = %d, want 777 err=%v", ovEff.Limit, err)
	}
}

func TestFilterUsersAtUsesLockedEffectiveTierNotCatalogTier(t *testing.T) {
	db := openQuotaTestDB(t)
	now := time.Date(2026, 5, 1, 0, 0, 0, 0, time.UTC)
	seedPlan(t, db, models.PlanCodeFree, `{}`)
	plus := seedPlanWithTier(t, db, models.PlanCodePlus, 1, `{}`)
	pro := seedPlanWithTier(t, db, models.PlanCodePro, 2, `{}`)
	user := quotaUser(t, db, nil)

	// 用户同时持有 Plus(locked tier=1) 和 Pro(locked tier=2)。
	grantTestEntitlement(t, db, user.ID, plus, models.EntitlementSourceOrder, "ord-tier-plus", models.EntitlementTermFinite, int64Ptr(30), nil, now)
	grantTestEntitlement(t, db, user.ID, pro, models.EntitlementSourceOrder, "ord-tier-pro", models.EntitlementTermFinite, int64Ptr(30), nil, now)

	// 运营事后把 Plus 目录 tier 提到 9，绝不得改写已发段选档（仍须 Pro 胜出）。
	if err := db.Model(&plus).Update("tier", 9).Error; err != nil {
		t.Fatal(err)
	}
	plus.Tier = 9
	if _, _, err := PublishPlanBenefitVersionIfChanged(db, &plus, 1, now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}

	plans, err := LoadMembershipCatalog(db)
	if err != nil {
		t.Fatal(err)
	}
	var countPro, countPlus int64
	if err := plans.FilterUsersAt(db.Model(&models.User{}).Where("id=?", user.ID), pro.ID, now).Count(&countPro).Error; err != nil || countPro != 1 {
		t.Fatalf("filter pro = %d err %v, want 1 (locked tier=2 beats locked tier=1)", countPro, err)
	}
	if err := plans.FilterUsersAt(db.Model(&models.User{}).Where("id=?", user.ID), plus.ID, now).Count(&countPlus).Error; err != nil || countPlus != 0 {
		t.Fatalf("filter plus = %d err %v, want 0", countPlus, err)
	}
}

func TestRevokeSameMicrosecondSubMicrosecondDifferenceAvoidsZeroLength(t *testing.T) {
	db := openQuotaTestDB(t)
	cal := localday.MustParseTimezone("UTC")
	seedPlan(t, db, models.PlanCodeFree, `{"mailboxes_total":10}`)
	pro := seedPlan(t, db, models.PlanCodePro, `{"mailboxes_total":200}`)
	user := quotaUser(t, db, func(u *models.User) { u.Email = "subus@example.test" })

	// 同一微秒内 500ns 差值：授予与撤销时间均归一化至微秒，撤销必须走 cancelled 删除排期，绝不产生零长有限段锁死账号。
	tGrant := time.Date(2026, 6, 1, 10, 0, 0, 123456100, time.UTC)
	tRevokeSameUS := tGrant.Add(500 * time.Nanosecond) // .123456600 -> 截断后同为 .123456000
	g1, err := GrantEntitlement(db, cal, GrantRequest{
		UserID: user.ID, PlanID: pro.ID, BenefitID: *pro.CurrentBenefitID,
		SourceKind: models.EntitlementSourceRootAssignment, SourceID: "ra-subus-1",
		TermKind: models.EntitlementTermFinite, DurationDays: int64Ptr(30), DurationPolicy: models.DurationPolicyCalendarDays,
		GrantedAt: tGrant,
	})
	if err != nil {
		t.Fatalf("grant g1: %v", err)
	}
	wantStart := tGrant.Truncate(time.Microsecond)
	if !g1.Schedule.StartAt.Equal(wantStart) {
		t.Fatalf("stored start_at = %s, want truncated %s", g1.Schedule.StartAt, wantStart)
	}

	preview, err := PreviewRevokeManualGrant(db, cal, user.ID, g1.Grant.ID, tRevokeSameUS)
	if err != nil {
		t.Fatalf("preview sub-us revoke: %v", err)
	}
	if preview.Action != "cancelled" || preview.RetainedUntil != nil {
		t.Fatalf("sub-us preview = %+v, want cancelled with nil retained_until", preview)
	}

	rev, err := RevokeManualGrant(db, cal, RevokeRequest{
		TargetUserID: user.ID, GrantID: g1.Grant.ID, ActorID: 1,
		RequestID: "rev-subus-1", Reason: "same microsecond", RevokedAt: tRevokeSameUS,
	})
	if err != nil {
		t.Fatalf("revoke sub-us: %v", err)
	}
	if rev.Revocation.RetainedUntil != nil {
		t.Fatalf("expected nil retained_until on same-us cancel, got %v", rev.Revocation.RetainedUntil)
	}
	var schedCount int64
	if err := db.Model(&models.MembershipSchedule{}).Where("grant_id = ?", g1.Grant.ID).Count(&schedCount).Error; err != nil || schedCount != 0 {
		t.Fatalf("expected schedule deleted, count=%d err=%v", schedCount, err)
	}
	// 后续读写必须保持正常，无 ErrEntitlementIntegrity。
	if proj, err := ResolveMembershipAt(db, &user, tRevokeSameUS.Add(time.Second)); err != nil || proj.PlanCode != models.PlanCodeFree {
		t.Fatalf("post-revoke resolve = %+v err=%v, want free", proj, err)
	}
	g2, err := GrantEntitlement(db, cal, GrantRequest{
		UserID: user.ID, PlanID: pro.ID, BenefitID: *pro.CurrentBenefitID,
		SourceKind: models.EntitlementSourceRootAssignment, SourceID: "ra-subus-2",
		TermKind: models.EntitlementTermFinite, DurationDays: int64Ptr(15), DurationPolicy: models.DurationPolicyCalendarDays,
		GrantedAt: tRevokeSameUS.Add(time.Second),
	})
	if err != nil {
		t.Fatalf("subsequent grant after sub-us revoke failed: %v", err)
	}
	// 1 微秒差值截断产生合法正长区间 [start, start+1µs)，后续读写同样正常。
	tPlus1US := g2.Schedule.StartAt.Add(time.Microsecond)
	rev2, err := RevokeManualGrant(db, cal, RevokeRequest{
		TargetUserID: user.ID, GrantID: g2.Grant.ID, ActorID: 1,
		RequestID: "rev-subus-2", Reason: "one microsecond", RevokedAt: tPlus1US,
	})
	if err != nil || rev2.Revocation.RetainedUntil == nil || !rev2.Revocation.RetainedUntil.Equal(tPlus1US) {
		t.Fatalf("1us revoke = %+v err=%v", rev2, err)
	}
	if _, err := ResolveMembershipAt(db, &user, tPlus1US.Add(time.Second)); err != nil {
		t.Fatalf("resolve after 1us truncate failed: %v", err)
	}
}

func TestAbsoluteSecondsFarFuture634YearsNoOverflow(t *testing.T) {
	db := openQuotaTestDB(t)
	cal := localday.MustParseTimezone("UTC")
	seedPlan(t, db, models.PlanCodeFree, `{}`)
	pro := seedPlan(t, db, models.PlanCodePro, `{"mailboxes_total":100}`)
	user := quotaUser(t, db, func(u *models.User) { u.Email = "farfuture@example.test" })

	// 20,000,000,000 秒 ≈ 634 年，处于 int64 纳秒 585~877 年正向回绕区，必须精确推进绝不回绕。
	const farSecs int64 = 20_000_000_000
	t0 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	wantEnd := time.Unix(t0.Unix()+farSecs, 0).UTC()

	res, err := GrantEntitlement(db, cal, GrantRequest{
		UserID: user.ID, PlanID: pro.ID, BenefitID: *pro.CurrentBenefitID,
		SourceKind: models.EntitlementSourceRootAssignment, SourceID: "ra-far-634y",
		TermKind: models.EntitlementTermFinite, DurationSeconds: int64Ptr(farSecs),
		DurationPolicy: models.DurationPolicyAbsoluteSeconds, GrantedAt: t0,
	})
	if err != nil {
		t.Fatalf("grant 634y absolute_seconds: %v", err)
	}
	if res.Schedule == nil || res.Schedule.EndAt == nil || !res.Schedule.EndAt.Equal(wantEnd) {
		t.Fatalf("634y end_at = %v, want exact %s", res.Schedule, wantEnd)
	}

	// 撤销预演的移除秒数也必须按 Unix 秒差计算，不得被 time.Sub 截断到 292 年。
	prevCancel, err := PreviewRevokeManualGrant(db, cal, user.ID, res.Grant.ID, t0)
	if err != nil {
		t.Fatalf("preview cancel 634y: %v", err)
	}
	if prevCancel.RemovedDurationSeconds != farSecs {
		t.Fatalf("cancel removed_duration_seconds = %d, want %d", prevCancel.RemovedDurationSeconds, farSecs)
	}
	prevTrunc, err := PreviewRevokeManualGrant(db, cal, user.ID, res.Grant.ID, t0.Add(10*time.Second))
	if err != nil {
		t.Fatalf("preview truncate 634y: %v", err)
	}
	if prevTrunc.RemovedDurationSeconds != farSecs-10 {
		t.Fatalf("truncate removed_duration_seconds = %d, want %d", prevTrunc.RemovedDurationSeconds, farSecs-10)
	}
}

func TestPreviewRevokeQueuedFutureManualGrantNoFalsePermanentFallback(t *testing.T) {
	db := openQuotaTestDB(t)
	cal := localday.MustParseTimezone("UTC")
	seedPlan(t, db, models.PlanCodeFree, `{}`)
	pro := seedPlan(t, db, models.PlanCodePro, `{"mailboxes_total":100}`)
	v1ID := *pro.CurrentBenefitID
	pro.QuotaJSON = `{"mailboxes_total":200}`
	v2, _, err := PublishPlanBenefitVersionIfChanged(db, &pro, 1, time.Now().UTC())
	if err != nil {
		t.Fatal(err)
	}
	pro.QuotaJSON = `{"mailboxes_total":300}`
	v3, _, err := PublishPlanBenefitVersionIfChanged(db, &pro, 1, time.Now().UTC())
	if err != nil {
		t.Fatal(err)
	}

	user := quotaUser(t, db, func(u *models.User) { u.Email = "queued-fallback@example.test" })
	d0 := time.Date(2026, 4, 1, 0, 0, 0, 0, time.UTC)

	// 永久底座 V1 + 进行中有限段 [d0, d30) + 排队中人工段 [d30, d60)。
	if _, err := GrantEntitlement(db, cal, GrantRequest{
		UserID: user.ID, PlanID: pro.ID, BenefitID: v1ID,
		SourceKind: models.EntitlementSourceRootAssignment, SourceID: "ra-qf-base",
		TermKind: models.EntitlementTermPermanent, DurationPolicy: models.DurationPolicyPermanent, GrantedAt: d0,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := GrantEntitlement(db, cal, GrantRequest{
		UserID: user.ID, PlanID: pro.ID, BenefitID: v2.ID,
		SourceKind: models.EntitlementSourceOrder, SourceID: "ord-qf-active",
		TermKind: models.EntitlementTermFinite, DurationDays: int64Ptr(30), DurationPolicy: models.DurationPolicyCalendarDays, GrantedAt: d0,
	}); err != nil {
		t.Fatal(err)
	}
	queuedManual, err := GrantEntitlement(db, cal, GrantRequest{
		UserID: user.ID, PlanID: pro.ID, BenefitID: v3.ID,
		SourceKind: models.EntitlementSourceRootAssignment, SourceID: "ra-qf-queued",
		TermKind: models.EntitlementTermFinite, DurationDays: int64Ptr(30), DurationPolicy: models.DurationPolicyCalendarDays, GrantedAt: d0.Add(time.Minute),
	})
	if err != nil {
		t.Fatal(err)
	}

	// d5 预演撤销排队中的未来人工段时，[d0, d30) 仍在运行，绝不可误报回落永久底座。
	d5 := cal.AddCalendarDays(d0, 5).UTC()
	preview, err := PreviewRevokeManualGrant(db, cal, user.ID, queuedManual.Grant.ID, d5)
	if err != nil {
		t.Fatalf("preview revoke queued manual: %v", err)
	}
	if preview.Action != "cancelled" {
		t.Fatalf("action = %q, want cancelled", preview.Action)
	}
	if preview.FallbackToPermanentBase || preview.FallbackBenefitID != nil {
		t.Fatalf("expected no fallback while earlier timed segment is active, got fallback=%v benefit=%v",
			preview.FallbackToPermanentBase, preview.FallbackBenefitID)
	}
}

func TestManualPlanProjectionConsistentWithFilterAcrossMultipleBases(t *testing.T) {
	db := openQuotaTestDB(t)
	cal := localday.MustParseTimezone("UTC")
	seedPlan(t, db, models.PlanCodeFree, `{}`)
	pro := seedPlan(t, db, models.PlanCodePro, `{"mailboxes_total":200}`)
	t0 := time.Date(2026, 5, 1, 0, 0, 0, 0, time.UTC)

	user := quotaUser(t, db, func(u *models.User) { u.Email = "multibase@example.test" })
	// 最早底座为 CDK 永久底座，第二条底座为 Root 人工永久底座。
	if _, err := GrantEntitlement(db, cal, GrantRequest{
		UserID: user.ID, PlanID: pro.ID, BenefitID: *pro.CurrentBenefitID,
		SourceKind: models.EntitlementSourceCDKRedemption, SourceID: "cdk-base-1",
		TermKind: models.EntitlementTermPermanent, DurationPolicy: models.DurationPolicyPermanent, GrantedAt: t0,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := GrantEntitlement(db, cal, GrantRequest{
		UserID: user.ID, PlanID: pro.ID, BenefitID: *pro.CurrentBenefitID,
		SourceKind: models.EntitlementSourceRootAssignment, SourceID: "ra-base-2",
		TermKind: models.EntitlementTermPermanent, DurationPolicy: models.DurationPolicyPermanent, GrantedAt: t0.Add(time.Minute),
	}); err != nil {
		t.Fatal(err)
	}

	at := t0.Add(2 * time.Minute)
	proj, err := ResolveMembershipAt(db, &user, at)
	if err != nil {
		t.Fatal(err)
	}
	if proj.ManualPlanID == nil || *proj.ManualPlanID != pro.ID {
		t.Fatalf("ManualPlanID = %v, want %d (must inspect all active bases)", proj.ManualPlanID, pro.ID)
	}
	var withoutManualCount int64
	if err := FilterUsersWithoutManualAt(db.Model(&models.User{}).Where("id = ?", user.ID), at).Count(&withoutManualCount).Error; err != nil {
		t.Fatal(err)
	}
	if withoutManualCount != 0 {
		t.Fatalf("FilterUsersWithoutManualAt count = %d, want 0 (consistent with ManualPlanID)", withoutManualCount)
	}

	// 同时验证 Free 用户的 FilterUsersAt(0) 与非 nil SourceSummary。
	freeUser := quotaUser(t, db, func(u *models.User) { u.Email = "free-only@example.test" })
	freeProj, err := ResolveMembershipAt(db, &freeUser, at)
	if err != nil {
		t.Fatal(err)
	}
	if freeProj.SourceSummary == nil || len(freeProj.SourceSummary) != 0 {
		t.Fatalf("free user SourceSummary = %#v, want non-nil empty slice", freeProj.SourceSummary)
	}
	plans, err := LoadMembershipCatalog(db)
	if err != nil {
		t.Fatal(err)
	}
	var freeCount int64
	if err := plans.FilterUsersAt(db.Model(&models.User{}).Where("id = ?", freeUser.ID), 0, at).Count(&freeCount).Error; err != nil || freeCount != 1 {
		t.Fatalf("FilterUsersAt(0) for free user = %d err=%v, want 1", freeCount, err)
	}
}

func TestRevokeManualGrantUniqueConstraintMapsToConflictNotInternalError(t *testing.T) {
	db := openQuotaTestDB(t)
	cal := localday.MustParseTimezone("UTC")
	seedPlan(t, db, models.PlanCodeFree, `{}`)
	pro := seedPlan(t, db, models.PlanCodePro, `{"mailboxes_total":100}`)
	t0 := time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC)

	u1 := quotaUser(t, db, func(u *models.User) { u.Email = "rev-uniq-1@example.test" })
	u2 := quotaUser(t, db, func(u *models.User) { u.Email = "rev-uniq-2@example.test" })
	g1, err := GrantEntitlement(db, cal, GrantRequest{
		UserID: u1.ID, PlanID: pro.ID, BenefitID: *pro.CurrentBenefitID,
		SourceKind: models.EntitlementSourceRootAssignment, SourceID: "ra-u1-uniq",
		TermKind: models.EntitlementTermFinite, DurationDays: int64Ptr(30), DurationPolicy: models.DurationPolicyCalendarDays, GrantedAt: t0,
	})
	if err != nil {
		t.Fatal(err)
	}
	g2, err := GrantEntitlement(db, cal, GrantRequest{
		UserID: u2.ID, PlanID: pro.ID, BenefitID: *pro.CurrentBenefitID,
		SourceKind: models.EntitlementSourceRootAssignment, SourceID: "ra-u2-uniq",
		TermKind: models.EntitlementTermFinite, DurationDays: int64Ptr(30), DurationPolicy: models.DurationPolicyCalendarDays, GrantedAt: t0,
	})
	if err != nil {
		t.Fatal(err)
	}

	// 模拟两笔跨目标用户并发撤销越过前置查询后在 Create 阶段触发双库唯一键冲突（SQLite 与 PG）。
	if _, err := RevokeManualGrant(db, cal, RevokeRequest{
		TargetUserID: u1.ID, GrantID: g1.Grant.ID, ActorID: 7,
		RequestID: "shared-req-id", Reason: "first", RevokedAt: t0.Add(time.Hour),
	}); err != nil {
		t.Fatalf("first revoke: %v", err)
	}
	// 顺序跨用户复用同 request_id -> ErrEntitlementConflict。
	if _, err := RevokeManualGrant(db, cal, RevokeRequest{
		TargetUserID: u2.ID, GrantID: g2.Grant.ID, ActorID: 7,
		RequestID: "shared-req-id", Reason: "second", RevokedAt: t0.Add(time.Hour),
	}); !errors.Is(err, ErrEntitlementConflict) {
		t.Fatalf("cross-target revoke reuse err = %v, want ErrEntitlementConflict", err)
	}
	// 模拟 Create 阶段遭遇 PG 23505 唯一冲突（绕过前置检查直接落库冲突路径，事务内失败需回滚且返回 409 类语义错误）。
	if err := db.Callback().Create().Before("gorm:create").Register("test:inject_pg_revocation_uniq", func(tx *gorm.DB) {
		if _, ok := tx.Statement.Dest.(*models.MembershipRevocation); ok {
			tx.AddError(errors.New(`ERROR: duplicate key value violates unique constraint "idx_membership_revocations_actor_req" (SQLSTATE 23505)`))
		}
	}); err != nil {
		t.Fatal(err)
	}
	err = db.Transaction(func(tx *gorm.DB) error {
		_, txErr := RevokeManualGrant(tx, cal, RevokeRequest{
			TargetUserID: u2.ID, GrantID: g2.Grant.ID, ActorID: 7,
			RequestID: "race-req-id", Reason: "race", RevokedAt: t0.Add(time.Hour),
		})
		return txErr
	})
	if !errors.Is(err, ErrEntitlementConflict) {
		t.Fatalf("PG 23505 actor_req race err = %v, want ErrEntitlementConflict", err)
	}
	if err := db.Callback().Create().Replace("test:inject_pg_revocation_uniq", func(tx *gorm.DB) {
		if _, ok := tx.Statement.Dest.(*models.MembershipRevocation); ok {
			tx.AddError(errors.New(`ERROR: duplicate key value violates unique constraint "idx_membership_revocations_grant" (SQLSTATE 23505)`))
		}
	}); err != nil {
		t.Fatal(err)
	}
	err = db.Transaction(func(tx *gorm.DB) error {
		_, txErr := RevokeManualGrant(tx, cal, RevokeRequest{
			TargetUserID: u2.ID, GrantID: g2.Grant.ID, ActorID: 7,
			RequestID: "race-grant-id", Reason: "race grant", RevokedAt: t0.Add(time.Hour),
		})
		return txErr
	})
	if !errors.Is(err, ErrAlreadyRevoked) {
		t.Fatalf("PG 23505 grant race err = %v, want ErrAlreadyRevoked", err)
	}
}

func TestResolveDomainMailboxDailyBatchMatchesPerUserResolve(t *testing.T) {
	db := openQuotaTestDB(t)
	cal := localday.MustParseTimezone("Asia/Shanghai")
	t0 := time.Date(2026, 6, 10, 4, 0, 0, 0, time.UTC) // 上海 12:00

	seedPlan(t, db, models.PlanCodeFree, `{"domain_mailbox_daily":20}`)
	seedPlan(t, db, models.PlanCodePlus, `{"domain_mailbox_daily":80}`)
	pro := seedPlan(t, db, models.PlanCodePro, `{"domain_mailbox_daily":200}`)
	unlimited := seedPlan(t, db, "enterprise", `{"domain_mailbox_daily":0}`)
	unlimited.Tier = 900
	if err := db.Model(&unlimited).Update("tier", 900).Error; err != nil {
		t.Fatal(err)
	}
	if _, _, err := PublishPlanBenefitVersionIfChanged(db, &unlimited, 1, t0); err != nil {
		t.Fatal(err)
	}

	proV1ID := *pro.CurrentBenefitID
	// 随后升级 Pro 到 V2，验证已持有 V1 用户的批量解析与逐用户解析一致锁定在 200 而非 500。
	pro.QuotaJSON = `{"domain_mailbox_daily":500}`
	if _, _, err := PublishPlanBenefitVersionIfChanged(db, &pro, 1, t0.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}

	dayKey := cal.DayKey(t0)
	rootUser := quotaUser(t, db, func(u *models.User) {
		u.Email = "batch-root@example.test"
		u.Role = models.UserRoleAdmin
		u.IsRoot = true
	})
	freeUser := quotaUser(t, db, func(u *models.User) {
		u.Email = "batch-free@example.test"
		u.DomainMailboxDate = dayKey
		u.DomainMailboxToday = 7
	})
	proUser := quotaUser(t, db, func(u *models.User) {
		u.Email = "batch-pro@example.test"
		u.DomainMailboxDate = dayKey
		u.DomainMailboxToday = 19
	})
	bizAdmin := quotaUser(t, db, func(u *models.User) {
		u.Email = "batch-biz-admin@example.test"
		u.Role = models.UserRoleAdmin
		u.AdminPermissions = models.AdminPermissions{models.AdminOrders}
		u.DomainMailboxDate = dayKey
		u.DomainMailboxToday = 11
	})
	disabledAdmin := quotaUser(t, db, func(u *models.User) {
		u.Email = "batch-disabled-admin@example.test"
		u.Role = models.UserRoleAdmin
		u.AdminPermissions = models.AdminPermissions{models.AdminOrders}
		u.Enabled = false
	})
	addonDonateUser := quotaUser(t, db, func(u *models.User) {
		u.Email = "batch-addon-donate@example.test"
		u.DomainMailboxDate = dayKey
		u.DomainMailboxToday = 5
	})
	overrideActiveUser := quotaUser(t, db, func(u *models.User) {
		u.Email = "batch-override-active@example.test"
	})
	overrideExpiredUser := quotaUser(t, db, func(u *models.User) {
		u.Email = "batch-override-expired@example.test"
	})
	unlimitedUser := quotaUser(t, db, func(u *models.User) {
		u.Email = "batch-unlimited@example.test"
	})

	if _, err := GrantEntitlement(db, cal, GrantRequest{
		UserID: proUser.ID, PlanID: pro.ID, BenefitID: proV1ID,
		SourceKind: models.EntitlementSourceOrder, SourceID: "batch-pro-v1",
		TermKind: models.EntitlementTermFinite, DurationDays: int64Ptr(30), DurationPolicy: models.DurationPolicyCalendarDays,
		GrantedAt: t0.Add(-time.Hour),
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := GrantEntitlement(db, cal, GrantRequest{
		UserID: unlimitedUser.ID, PlanID: unlimited.ID, BenefitID: *unlimited.CurrentBenefitID,
		SourceKind: models.EntitlementSourceRootAssignment, SourceID: "batch-ent-perm",
		TermKind: models.EntitlementTermPermanent, GrantedAt: t0.Add(-time.Hour),
	}); err != nil {
		t.Fatal(err)
	}

	// 活跃与过期加油包、捐赠赠额（含永久与过期）
	for _, g := range []models.UserAddonGrant{
		{UserID: addonDonateUser.ID, Dimension: string(DimDomainMailboxDaily), Extra: 15, ExpiresAt: t0.Add(24 * time.Hour)},
		{UserID: addonDonateUser.ID, Dimension: string(DimDomainMailboxDaily), Extra: 99, ExpiresAt: t0.Add(-time.Minute)},
		{UserID: unlimitedUser.ID, Dimension: string(DimDomainMailboxDaily), Extra: 30, ExpiresAt: t0.Add(24 * time.Hour)},
	} {
		if err := db.Create(&g).Error; err != nil {
			t.Fatal(err)
		}
	}
	futureExp := t0.Add(48 * time.Hour)
	pastExp := t0.Add(-time.Minute)
	for _, g := range []models.DonateRewardGrant{
		{UserID: addonDonateUser.ID, DrawID: 1, Kind: models.DonateRewardKindQuotaDelta, Dimension: string(DimDomainMailboxDaily), Delta: 6, ExpiresAt: &futureExp},
		{UserID: addonDonateUser.ID, DrawID: 2, Kind: models.DonateRewardKindQuotaDelta, Dimension: string(DimDomainMailboxDaily), Delta: 4, ExpiresAt: nil},
		{UserID: addonDonateUser.ID, DrawID: 3, Kind: models.DonateRewardKindQuotaDelta, Dimension: string(DimDomainMailboxDaily), Delta: 88, ExpiresAt: &pastExp},
		{UserID: unlimitedUser.ID, DrawID: 4, Kind: models.DonateRewardKindQuotaDelta, Dimension: string(DimDomainMailboxDaily), Delta: 10, ExpiresAt: nil},
	} {
		if err := db.Create(&g).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, ov := range []models.UserQuotaOverride{
		{UserID: overrideActiveUser.ID, Dimension: string(DimDomainMailboxDaily), Limit: 333, ExpiresAt: &futureExp},
		{UserID: overrideExpiredUser.ID, Dimension: string(DimDomainMailboxDaily), Limit: 777, ExpiresAt: &pastExp},
	} {
		if err := db.Create(&ov).Error; err != nil {
			t.Fatal(err)
		}
	}

	// 批量补足至超过 500 个用户以覆盖分块查询边界（entitlementBatchChunkSize = 500）。
	extraUsers := make([]models.User, 0, 505)
	for i := 0; i < 505; i++ {
		extraUsers = append(extraUsers, models.User{
			Email:              fmt.Sprintf("batch-chunk-%03d@example.test", i),
			PasswordHash:       "x",
			Role:               models.UserRoleUser,
			Enabled:            true,
			DomainMailboxDate:  dayKey,
			DomainMailboxToday: int64(i % 10),
		})
	}
	if err := db.CreateInBatches(&extraUsers, 100).Error; err != nil {
		t.Fatal(err)
	}
	// 给跨分块最后一个用户也加一条覆盖，验证第二个分块完整生效。
	tailUser := extraUsers[len(extraUsers)-1]
	if err := db.Create(&models.UserQuotaOverride{
		UserID: tailUser.ID, Dimension: string(DimDomainMailboxDaily), Limit: 444, ExpiresAt: &futureExp,
	}).Error; err != nil {
		t.Fatal(err)
	}

	var allUsers []models.User
	if err := db.Order("id ASC").Find(&allUsers).Error; err != nil {
		t.Fatal(err)
	}
	batchMap, err := ResolveDomainMailboxDailyBatch(db, cal, allUsers, t0)
	if err != nil {
		t.Fatalf("ResolveDomainMailboxDailyBatch: %v", err)
	}
	if _, hasRoot := batchMap[rootUser.ID]; hasRoot {
		t.Fatalf("root user must not appear in ResolveDomainMailboxDailyBatch result")
	}

	checkIDs := []uint{
		freeUser.ID, proUser.ID, bizAdmin.ID, disabledAdmin.ID,
		addonDonateUser.ID, overrideActiveUser.ID, overrideExpiredUser.ID,
		unlimitedUser.ID, extraUsers[0].ID, extraUsers[499].ID, extraUsers[500].ID, tailUser.ID,
	}
	for _, uid := range checkIDs {
		want, err := ResolveDimensionWithCalendar(db, cal, uid, DimDomainMailboxDaily, t0)
		if err != nil {
			t.Fatalf("ResolveDimensionWithCalendar(%d): %v", uid, err)
		}
		got, ok := batchMap[uid]
		if !ok {
			t.Fatalf("user %d missing from batch result", uid)
		}
		if got != want {
			t.Fatalf("user %d mismatch: batch=%+v want=%+v", uid, got, want)
		}
	}
	// 显式核对关键预期数值，防止双方同错。
	if batchMap[freeUser.ID].Limit != 20 || batchMap[proUser.ID].Limit != 200 ||
		batchMap[bizAdmin.ID].Limit != 80 || batchMap[disabledAdmin.ID].Limit != 20 ||
		batchMap[addonDonateUser.ID].Limit != 45 || batchMap[overrideActiveUser.ID].Limit != 333 ||
		batchMap[overrideExpiredUser.ID].Limit != 20 || batchMap[unlimitedUser.ID].Limit != 0 ||
		batchMap[tailUser.ID].Limit != 444 {
		t.Fatalf("unexpected resolved limits: free=%d pro=%d bizAdmin=%d disabledAdmin=%d addonDonate=%d ovActive=%d ovExpired=%d unlim=%d tail=%d",
			batchMap[freeUser.ID].Limit, batchMap[proUser.ID].Limit, batchMap[bizAdmin.ID].Limit,
			batchMap[disabledAdmin.ID].Limit, batchMap[addonDonateUser.ID].Limit, batchMap[overrideActiveUser.ID].Limit,
			batchMap[overrideExpiredUser.ID].Limit, batchMap[unlimitedUser.ID].Limit, batchMap[tailUser.ID].Limit)
	}
}
