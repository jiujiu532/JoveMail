package pgtest

import (
	"encoding/json"
	"errors"
	"testing"
	"time"

	"jovemail/internal/cdk"
	appdb "jovemail/internal/db"
	"jovemail/internal/models"
	"jovemail/internal/quota"

	"gorm.io/gorm"
)

func TestPostgresEntitlementSchemaConstraintsAndLegacyFailClosed(t *testing.T) {
	conn := openPostgres(t)
	var plans []models.Plan
	requirePG(t, conn.Order("id ASC").Find(&plans).Error)
	if len(plans) < 2 {
		t.Fatalf("expected seeded plans, got %d", len(plans))
	}
	for _, p := range plans {
		if p.CurrentBenefitID == nil || *p.CurrentBenefitID == 0 {
			t.Fatalf("seeded plan %s missing current_benefit_id", p.Code)
		}
	}

	now := time.Now().UTC()
	// 1. 复合外键 (plan_id, benefit_id) 禁止跨档引用。
	crossPlan := models.MembershipGrant{
		UserID: 1, PlanID: plans[0].ID, BenefitID: *plans[1].CurrentBenefitID,
		SourceKind: models.EntitlementSourceOrder, SourceID: "pg-cross-1",
		TermKind: models.EntitlementTermPermanent, DurationPolicy: models.DurationPolicyPermanent,
		Effect: models.EntitlementEffectPermanentBase, GrantedAt: now, CreatedAt: now,
	}
	if err := conn.Create(&crossPlan).Error; err == nil {
		t.Fatal("expected PG composite FK violation for cross-plan benefit_id")
	}

	// 2. 互斥时长 CHECK 约束生效。
	days := int64(30)
	badTerm := models.MembershipGrant{
		UserID: 1, PlanID: plans[1].ID, BenefitID: *plans[1].CurrentBenefitID,
		SourceKind: models.EntitlementSourceOrder, SourceID: "pg-bad-term-1",
		TermKind: models.EntitlementTermPermanent, DurationDays: &days, DurationPolicy: models.DurationPolicyPermanent,
		Effect: models.EntitlementEffectPermanentBase, GrantedAt: now, CreatedAt: now,
	}
	if err := conn.Create(&badTerm).Error; err == nil {
		t.Fatal("expected PG CHECK violation for permanent grant carrying duration_days")
	}

	// 3. 合法授予后 ON DELETE RESTRICT 阻止删除被引用的 plan_benefit_versions。
	u := models.User{Email: "pg-restrict@example.test", Role: models.UserRoleUser, Enabled: true}
	requirePG(t, conn.Create(&u).Error)
	_, err := quota.GrantEntitlement(conn, nil, quota.GrantRequest{
		UserID: u.ID, PlanID: plans[1].ID, BenefitID: *plans[1].CurrentBenefitID,
		SourceKind: models.EntitlementSourceOrder, SourceID: "pg-restrict-1",
		TermKind: models.EntitlementTermFinite, DurationDays: &days, DurationPolicy: models.DurationPolicyCalendarDays,
		GrantedAt: now,
	})
	requirePG(t, err)
	if err := conn.Delete(&models.PlanBenefitVersion{}, *plans[1].CurrentBenefitID).Error; err == nil {
		t.Fatal("expected ON DELETE RESTRICT preventing deletion of referenced plan_benefit_versions")
	}

	// 4. 干净新模型库通过 Q57 兼容预检；一旦存在旧 users.plan_id 立即 fail-closed。
	requirePG(t, appdb.CheckLegacyEntitlementCompatibility(conn))
	requirePG(t, conn.Model(&models.User{}).Where("id = ?", u.ID).Update("plan_id", plans[1].ID).Error)
	if err := appdb.CheckLegacyEntitlementCompatibility(conn); !errors.Is(err, appdb.ErrLegacyEntitlementIncompatible) {
		t.Fatalf("expected ErrLegacyEntitlementIncompatible on legacy users.plan_id, got %v", err)
	}
}

func TestPostgresConcurrentLastSlotCDKRedeem(t *testing.T) {
	conn := openPostgres(t)
	now := time.Now().UTC().Truncate(time.Second)
	_, _, calErr := appdb.ConfirmSiteCalendar(conn, "UTC", nil, models.SiteCalendarSourceInstall, now)
	requirePG(t, calErr)

	var pro models.Plan
	requirePG(t, conn.First(&pro, "code = ?", models.PlanCodePro).Error)
	users := []models.User{
		{Email: "pg-cdk-a@example.test", Role: models.UserRoleUser, Enabled: true},
		{Email: "pg-cdk-b@example.test", Role: models.UserRoleUser, Enabled: true},
	}
	requirePG(t, conn.Create(&users).Error)

	payload, err := json.Marshal(map[string]any{"plan_id": pro.ID, "duration_days": 30})
	requirePG(t, err)
	issued, err := cdk.Issue(conn, cdk.IssueSpec{
		Type:    models.CDKTypePlan,
		Payload: payload,
		MaxUses: 1,
	})
	requirePG(t, err)

	errs := raceOnRow(t, conn, &models.CDK{ID: issued.Row.ID}, func(txConn *gorm.DB, i int) error {
		_, err := cdk.Redeem(txConn, users[i].ID, issued.Plain)
		return err
	})

	successes := 0
	fullErrs := 0
	for _, err := range errs {
		if err == nil {
			successes++
		} else if errors.Is(err, cdk.ErrFullyRedeemed) {
			fullErrs++
		} else {
			t.Fatalf("unexpected concurrent CDK redeem error: %v", err)
		}
	}
	if successes != 1 || fullErrs != 1 {
		t.Fatalf("concurrent last-slot CDK redeem: successes=%d fullErrs=%d (errs=%v), want 1/1", successes, fullErrs, errs)
	}

	var refreshed models.CDK
	requirePG(t, conn.First(&refreshed, issued.Row.ID).Error)
	if refreshed.RedeemCount != 1 {
		t.Fatalf("redeem_count = %d, want 1", refreshed.RedeemCount)
	}
	var grantCount int64
	requirePG(t, conn.Model(&models.MembershipGrant{}).Where("source_kind = ?", models.EntitlementSourceCDKRedemption).Count(&grantCount).Error)
	if grantCount != 1 {
		t.Fatalf("cdk membership_grants = %d, want 1", grantCount)
	}
}

func TestPostgresConcurrentRevokeAndRenewalOnSameUser(t *testing.T) {
	conn := openPostgres(t)
	t0 := time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC)
	cal, _, calErr := appdb.ConfirmSiteCalendar(conn, "UTC", nil, models.SiteCalendarSourceInstall, t0)
	requirePG(t, calErr)

	var pro models.Plan
	requirePG(t, conn.First(&pro, "code = ?", models.PlanCodePro).Error)
	v1ID := *pro.CurrentBenefitID
	pro.QuotaJSON = `{"mailboxes_total":888,"api_call_daily":40000}`
	v2, _, err := quota.PublishPlanBenefitVersionIfChanged(conn, &pro, 1, t0)
	requirePG(t, err)

	u := models.User{Email: "pg-rev-renew@example.test", Role: models.UserRoleUser, Enabled: true}
	requirePG(t, conn.Create(&u).Error)

	d30 := int64(30)
	d90 := int64(90)
	rootRes, err := quota.GrantEntitlement(conn, cal, quota.GrantRequest{
		UserID: u.ID, PlanID: pro.ID, BenefitID: v1ID,
		SourceKind: models.EntitlementSourceRootAssignment, SourceID: "pg-ra-1",
		TermKind: models.EntitlementTermFinite, DurationDays: &d30, DurationPolicy: models.DurationPolicyCalendarDays,
		GrantedAt: t0,
	})
	requirePG(t, err)
	_, err = quota.GrantEntitlement(conn, cal, quota.GrantRequest{
		UserID: u.ID, PlanID: pro.ID, BenefitID: v2.ID,
		SourceKind: models.EntitlementSourceOrder, SourceID: "pg-ord-1",
		TermKind: models.EntitlementTermFinite, DurationDays: &d90, DurationPolicy: models.DurationPolicyCalendarDays,
		GrantedAt: t0.Add(time.Hour),
	})
	requirePG(t, err)

	day10 := cal.AddCalendarDays(t0, 10).UTC()
	errs := raceOnRow(t, conn, &models.User{ID: u.ID}, func(txConn *gorm.DB, i int) error {
		return txConn.Transaction(func(tx *gorm.DB) error {
			if i == 0 {
				_, err := quota.RevokeManualGrant(tx, cal, quota.RevokeRequest{
					TargetUserID: u.ID, GrantID: rootRes.Grant.ID, ActorID: 1,
					RequestID: "pg-rev-req-1", Reason: "concurrent revoke", RevokedAt: day10,
				})
				return err
			}
			_, err := quota.GrantEntitlement(tx, cal, quota.GrantRequest{
				UserID: u.ID, PlanID: pro.ID, BenefitID: v2.ID,
				SourceKind: models.EntitlementSourceOrder, SourceID: "pg-ord-2",
				TermKind: models.EntitlementTermFinite, DurationDays: &d30, DurationPolicy: models.DurationPolicyCalendarDays,
				GrantedAt: day10,
			})
			return err
		})
	})
	requirePG(t, errs[0])
	requirePG(t, errs[1])

	// 无论两笔并发事务谁先拿到用户行锁，最终排期均无重叠且队尾精确落在 day10 + 90d + 30d。
	wantEnd := cal.AddCalendarDays(cal.AddCalendarDays(day10, 90), 30).UTC()
	proj, err := quota.ResolveMembershipAt(conn, &u, day10)
	requirePG(t, err)
	if proj.TimedQueueEnd == nil || !proj.TimedQueueEnd.Equal(wantEnd) {
		t.Fatalf("concurrent revoke+renew timed_queue_end = %v, want %v", proj.TimedQueueEnd, wantEnd)
	}
	if proj.BenefitID == nil || *proj.BenefitID != v2.ID {
		t.Fatalf("at day10 want v2 (%d), got %v", v2.ID, proj.BenefitID)
	}
}

func TestPostgresUpgrade000028AddsEntitlementColumnsAndTables(t *testing.T) {
	conn := openPostgres(t)
	u := models.User{Email: "pg-up-28@example.test", Role: models.UserRoleUser, Enabled: true}
	requirePG(t, conn.Create(&u).Error)

	// 模拟存量库升级补齐 000028 列与部分唯一索引。
	requirePG(t, conn.Exec("ALTER TABLE users DROP COLUMN entitlement_rev").Error)
	requirePG(t, conn.Exec("DROP INDEX IF EXISTS idx_donate_draws_user_req").Error)
	requirePG(t, conn.Exec("DELETE FROM schema_migrations WHERE version = 28").Error)
	requirePG(t, appdb.AutoMigrate(conn))

	var rev int64
	requirePG(t, conn.Raw("SELECT entitlement_rev FROM users WHERE id = ?", u.ID).Scan(&rev).Error)
	if rev != 1 {
		t.Fatalf("upgraded entitlement_rev = %d, want 1", rev)
	}
	var idxExists bool
	requirePG(t, conn.Raw(`SELECT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'idx_donate_draws_user_req'::regclass AND indisunique AND indisvalid AND indpred IS NOT NULL)`).Scan(&idxExists).Error)
	if !idxExists {
		t.Fatal("missing idx_donate_draws_user_req after 000028 upgrade")
	}
}
