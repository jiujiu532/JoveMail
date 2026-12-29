package db

import (
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"jovemail/internal/config"
	"jovemail/internal/models"
	"jovemail/internal/quota"
)

func TestEntitlementMigration000028ConstraintsAndDoubleAutoMigrate(t *testing.T) {
	cfg := config.Config{
		DatabaseDriver: "sqlite",
		DatabaseURL:    filepath.Join(t.TempDir(), "t09-000028.db"),
	}
	database, err := Open(cfg)
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	sqlDB, err := database.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })

	// 连续两次完整 AutoMigrate，验证幂等且 SQLite 不因 AlterColumn 重建表丢失 CHECK/FK。
	for pass := 1; pass <= 2; pass++ {
		if err := AutoMigrate(database); err != nil {
			t.Fatalf("AutoMigrate pass %d: %v", pass, err)
		}
	}

	for _, table := range []string{
		"plan_benefit_versions",
		"cdk_issue_specs",
		"root_assignments",
		"membership_grants",
		"membership_schedule",
		"membership_revocations",
	} {
		var createSQL string
		if err := database.Raw(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`, table).Scan(&createSQL).Error; err != nil {
			t.Fatalf("inspect %s: %v", table, err)
		}
		if !strings.Contains(createSQL, "CHECK") {
			t.Fatalf("table %s lost CHECK constraint after AutoMigrate: %s", table, createSQL)
		}
		if table != "plan_benefit_versions" && !strings.Contains(createSQL, "FOREIGN KEY") {
			t.Fatalf("table %s lost FOREIGN KEY constraint after AutoMigrate: %s", table, createSQL)
		}
	}
	for _, indexName := range []string{
		"idx_pbv_plan_version",
		"idx_pbv_plan_id",
		"idx_cdk_issue_specs_issue_spec",
		"idx_root_assignments_actor_req",
		"idx_membership_grants_source",
		"idx_membership_schedule_order",
		"idx_membership_revocations_grant",
		"idx_membership_revocations_actor_req",
		"idx_donate_draws_user_req",
	} {
		var count int64
		if err := database.Raw(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?`, indexName).Scan(&count).Error; err != nil {
			t.Fatalf("inspect index %s: %v", indexName, err)
		}
		if count != 1 {
			t.Fatalf("expected index %s to exist after double AutoMigrate, got count=%d", indexName, count)
		}
	}

	// 内置 4 套餐应均已落首版不可变权益并回填 current_benefit_id，无重复种子。
	var plans []models.Plan
	if err := database.Order("id ASC").Find(&plans).Error; err != nil {
		t.Fatal(err)
	}
	if len(plans) != 4 {
		t.Fatalf("seeded plans = %d, want 4", len(plans))
	}
	for _, p := range plans {
		if p.CurrentBenefitID == nil || *p.CurrentBenefitID == 0 {
			t.Fatalf("plan %s missing current_benefit_id after seed", p.Code)
		}
		v, err := quota.LoadPlanBenefitVersion(database, p.ID, *p.CurrentBenefitID)
		if err != nil {
			t.Fatalf("load benefit for %s: %v", p.Code, err)
		}
		if v.VersionNo != 1 || v.EffectiveTier != models.CanonicalPlanTier(p.Code, p.Tier) {
			t.Fatalf("plan %s benefit v1 mismatch: %+v", p.Code, v)
		}
	}

	// 复合外键防跨档错引：给 plan[0] 指向 plan[1] 的 benefit_id 必须被 SQLite FK 拒绝。
	now := time.Now().UTC()
	badGrant := models.MembershipGrant{
		UserID:         1,
		PlanID:         plans[0].ID,
		BenefitID:      *plans[1].CurrentBenefitID,
		SourceKind:     models.EntitlementSourceOrder,
		SourceID:       "bad-cross-plan",
		TermKind:       models.EntitlementTermPermanent,
		DurationPolicy: models.DurationPolicyPermanent,
		Effect:         models.EntitlementEffectPermanentBase,
		GrantedAt:      now,
		CreatedAt:      now,
	}
	if err := database.Create(&badGrant).Error; err == nil {
		t.Fatal("expected composite FK failure for cross-plan benefit_id")
	}

	// 互斥时长 CHECK：permanent 带 duration_days 必须被数据库层拒绝。
	days := int64(30)
	badTerm := models.MembershipGrant{
		UserID:         1,
		PlanID:         plans[1].ID,
		BenefitID:      *plans[1].CurrentBenefitID,
		SourceKind:     models.EntitlementSourceOrder,
		SourceID:       "bad-term-check",
		TermKind:       models.EntitlementTermPermanent,
		DurationDays:   &days,
		DurationPolicy: models.DurationPolicyPermanent,
		Effect:         models.EntitlementEffectPermanentBase,
		GrantedAt:      now,
		CreatedAt:      now,
	}
	if err := database.Create(&badTerm).Error; err == nil {
		t.Fatal("expected CHECK constraint failure for permanent grant with duration_days")
	}

	// 零长有限段 CHECK：timed 段 end_at <= start_at 必须被数据库层拒绝。
	goodGrant := models.MembershipGrant{
		UserID:         1,
		PlanID:         plans[1].ID,
		BenefitID:      *plans[1].CurrentBenefitID,
		SourceKind:     models.EntitlementSourceRootAssignment,
		SourceID:       "zero-len-check-grant",
		TermKind:       models.EntitlementTermFinite,
		DurationDays:   &days,
		DurationPolicy: models.DurationPolicyCalendarDays,
		Effect:         models.EntitlementEffectScheduled,
		GrantedAt:      now.Truncate(time.Microsecond),
		CreatedAt:      now.Truncate(time.Microsecond),
	}
	if err := database.Create(&goodGrant).Error; err != nil {
		t.Fatalf("create valid grant for schedule check: %v", err)
	}
	sameTime := now.Truncate(time.Microsecond)
	zeroLenSched := models.MembershipSchedule{
		GrantID:     goodGrant.ID,
		UserID:      1,
		PlanID:      plans[1].ID,
		Lane:        models.EntitlementLaneTimed,
		Sequence:    1,
		StartAt:     sameTime,
		EndAt:       &sameTime,
		ScheduleRev: 1,
	}
	if err := database.Create(&zeroLenSched).Error; err == nil {
		t.Fatal("expected CHECK constraint failure for zero-length timed schedule (end_at <= start_at)")
	}
	if err := database.Delete(&goodGrant).Error; err != nil {
		t.Fatalf("cleanup grant: %v", err)
	}

	// 全新空站必须通过旧数据兼容性检查。
	if err := CheckLegacyEntitlementCompatibility(database); err != nil {
		t.Fatalf("fresh DB should pass legacy compatibility check: %v", err)
	}
}

func TestCheckLegacyEntitlementCompatibilityFailsClosed(t *testing.T) {
	cases := []struct {
		name      string
		wantTable string
		seed      func(t *testing.T, path string)
	}{
		{
			name:      "legacy_users_plan_id",
			wantTable: "users",
			seed: func(t *testing.T, path string) {
				d, err := Open(config.Config{DatabaseDriver: "sqlite", DatabaseURL: path})
				if err != nil {
					t.Fatal(err)
				}
				sqlDB, _ := d.DB()
				defer func() { _ = sqlDB.Close() }()
				if err := AutoMigrate(d); err != nil {
					t.Fatal(err)
				}
				pid := uint(2)
				if err := d.Create(&models.User{Email: "old@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true, PlanID: &pid}).Error; err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name:      "legacy_user_plan_grants",
			wantTable: "user_plan_grants",
			seed: func(t *testing.T, path string) {
				d, err := Open(config.Config{DatabaseDriver: "sqlite", DatabaseURL: path})
				if err != nil {
					t.Fatal(err)
				}
				sqlDB, _ := d.DB()
				defer func() { _ = sqlDB.Close() }()
				if err := AutoMigrate(d); err != nil {
					t.Fatal(err)
				}
				if err := d.Create(&models.UserPlanGrant{UserID: 1, PlanID: 2}).Error; err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name:      "legacy_donate_reward_plan",
			wantTable: "donate_reward_grants",
			seed: func(t *testing.T, path string) {
				d, err := Open(config.Config{DatabaseDriver: "sqlite", DatabaseURL: path})
				if err != nil {
					t.Fatal(err)
				}
				sqlDB, _ := d.DB()
				defer func() { _ = sqlDB.Close() }()
				if err := AutoMigrate(d); err != nil {
					t.Fatal(err)
				}
				pid := uint(2)
				if err := d.Create(&models.DonateRewardGrant{UserID: 1, DrawID: 1, Kind: models.DonateRewardKindPlan, PlanID: &pid}).Error; err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name:      "legacy_unversioned_plan_order",
			wantTable: "orders",
			seed: func(t *testing.T, path string) {
				d, err := Open(config.Config{DatabaseDriver: "sqlite", DatabaseURL: path})
				if err != nil {
					t.Fatal(err)
				}
				sqlDB, _ := d.DB()
				defer func() { _ = sqlDB.Close() }()
				if err := AutoMigrate(d); err != nil {
					t.Fatal(err)
				}
				if err := d.Create(&models.Order{
					OrderNo: "JM-OLD-1", UserID: 1, Kind: "plan", PlanID: 2, Duration: models.OrderDurationMonthly,
					AmountCents: 990, Status: models.OrderStatusPaid, Provider: models.PaymentProviderManual, ExpireAt: time.Now().UTC(),
				}).Error; err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name:      "legacy_unversioned_plan_cdk",
			wantTable: "cdks",
			seed: func(t *testing.T, path string) {
				d, err := Open(config.Config{DatabaseDriver: "sqlite", DatabaseURL: path})
				if err != nil {
					t.Fatal(err)
				}
				sqlDB, _ := d.DB()
				defer func() { _ = sqlDB.Close() }()
				if err := AutoMigrate(d); err != nil {
					t.Fatal(err)
				}
				if err := d.Create(&models.CDK{
					CodeHash: "h", CodePrefix: "cdk-jovemail-legacy00001", CodeType: models.CDKTypePlan,
					PayloadJSON: `{"plan_id":2,"duration_days":30}`, Status: models.CDKStatusActive, MaxUses: 1,
				}).Error; err != nil {
					t.Fatal(err)
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), tc.name+".db")
			tc.seed(t, path)
			d, err := Open(config.Config{DatabaseDriver: "sqlite", DatabaseURL: path})
			if err != nil {
				t.Fatal(err)
			}
			sqlDB, _ := d.DB()
			t.Cleanup(func() { _ = sqlDB.Close() })
			err = CheckLegacyEntitlementCompatibility(d)
			if !errors.Is(err, ErrLegacyEntitlementIncompatible) {
				t.Fatalf("expected ErrLegacyEntitlementIncompatible, got %v", err)
			}
			if !strings.Contains(err.Error(), tc.wantTable) {
				t.Fatalf("error %q should mention table %q", err.Error(), tc.wantTable)
			}
		})
	}
}
