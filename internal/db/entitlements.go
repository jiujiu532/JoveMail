package db

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/quota"

	"gorm.io/gorm"
)

// ErrLegacyEntitlementIncompatible 表示库内存在 T09 禁止自动迁移的旧模型会员/订单/CDK 数据。
// 遵循 Q57：不得静默丢弃、覆盖或补造旧版本与时间段，启动与独立 Worker 必须 fail-closed 阻断切换并明确报告。
var ErrLegacyEntitlementIncompatible = errors.New("unsupported legacy entitlement data detected")

// LegacyEntitlementIssue 描述单项不兼容的旧权益数据统计。
type LegacyEntitlementIssue struct {
	Table   string
	Summary string
	Count   int64
}

// LegacyEntitlementReport 汇总兼容性预检发现的全部不兼容旧数据项。
type LegacyEntitlementReport struct {
	Issues []LegacyEntitlementIssue
}

func (r *LegacyEntitlementReport) Error() string {
	if r == nil || len(r.Issues) == 0 {
		return ErrLegacyEntitlementIncompatible.Error()
	}
	parts := make([]string, 0, len(r.Issues))
	for _, issue := range r.Issues {
		parts = append(parts, fmt.Sprintf("%s(%s=%d)", issue.Table, issue.Summary, issue.Count))
	}
	return fmt.Sprintf("%s: %s", ErrLegacyEntitlementIncompatible.Error(), strings.Join(parts, ", "))
}

func (r *LegacyEntitlementReport) Unwrap() error {
	return ErrLegacyEntitlementIncompatible
}

// EnsureEntitlementSchema 在 GORM AutoMigrate 补齐新列后，幂等建立双库跨方言部分唯一索引与基础列回填。
func EnsureEntitlementSchema(database *gorm.DB) error {
	if database == nil {
		return nil
	}
	session := database.Session(&gorm.Session{NewDB: true})
	if session.Migrator().HasTable(&models.User{}) {
		if ok, err := hasTableColumns(session, "users", "entitlement_rev"); err != nil {
			return fmt.Errorf("inspect users.entitlement_rev: %w", err)
		} else if ok {
			if err := session.Table("users").
				Where("entitlement_rev IS NULL OR entitlement_rev < 1").
				Update("entitlement_rev", 1).Error; err != nil {
				return fmt.Errorf("backfill users.entitlement_rev: %w", err)
			}
		}
	}
	if session.Migrator().HasTable(&models.DonateDomainDraw{}) {
		if ok, err := hasTableColumns(session, "donate_domain_draws", "request_id"); err != nil {
			return fmt.Errorf("inspect donate_domain_draws.request_id: %w", err)
		} else if ok {
			if err := session.Exec(
				`CREATE UNIQUE INDEX IF NOT EXISTS idx_donate_draws_user_req ON donate_domain_draws(user_id, request_id) WHERE request_id IS NOT NULL`,
			).Error; err != nil {
				return fmt.Errorf("ensure idx_donate_draws_user_req: %w", err)
			}
		}
	}
	return nil
}

// CheckLegacyEntitlementCompatibility 按 Q57 执行只读 fail-closed 旧权益兼容性检查：
// 不迁移、不补造、不丢弃任何旧数据；若检测到以下任一不受支持的旧数据即返回错误并停止切换：
//  1. users.plan_id IS NOT NULL（旧直接指派槽）
//  2. user_plan_grants 存在记录（旧合并续时表）
//  3. donate_reward_grants 存在 kind='plan' 的记录（旧捐域套餐奖励）
//  4. orders 存在 kind IN (”, 'plan') 且 plan_id > 0 但 benefit_id IS NULL 的旧套餐单
//  5. cdks 存在 code_type = 'plan' 但 issue_spec_id IS NULL 或 benefit_id IS NULL 的旧套餐兑换码
func CheckLegacyEntitlementCompatibility(database *gorm.DB) error {
	if database == nil {
		return nil
	}
	session := database.Session(&gorm.Session{NewDB: true})
	report := &LegacyEntitlementReport{}

	if session.Migrator().HasTable(&models.User{}) {
		if ok, err := hasTableColumns(session, "users", "plan_id"); err != nil {
			return err
		} else if ok {
			var count int64
			if err := session.Table("users").Where("plan_id IS NOT NULL").Count(&count).Error; err != nil {
				return fmt.Errorf("check legacy users.plan_id: %w", err)
			}
			if count > 0 {
				report.Issues = append(report.Issues, LegacyEntitlementIssue{
					Table: "users", Summary: "legacy_direct_plan_id", Count: count,
				})
			}
		}
	}

	if session.Migrator().HasTable(&models.UserPlanGrant{}) {
		var count int64
		if err := session.Table("user_plan_grants").Count(&count).Error; err != nil {
			return fmt.Errorf("check legacy user_plan_grants: %w", err)
		}
		if count > 0 {
			report.Issues = append(report.Issues, LegacyEntitlementIssue{
				Table: "user_plan_grants", Summary: "legacy_merged_grants", Count: count,
			})
		}
	}

	if session.Migrator().HasTable(&models.DonateRewardGrant{}) {
		var count int64
		if err := session.Table("donate_reward_grants").
			Where("kind = ?", models.DonateRewardKindPlan).
			Count(&count).Error; err != nil {
			return fmt.Errorf("check legacy donate_reward_grants: %w", err)
		}
		if count > 0 {
			report.Issues = append(report.Issues, LegacyEntitlementIssue{
				Table: "donate_reward_grants", Summary: "legacy_plan_rewards", Count: count,
			})
		}
	}

	if session.Migrator().HasTable(&models.Order{}) {
		if ok, err := hasTableColumns(session, "orders", "plan_id", "benefit_id"); err != nil {
			return err
		} else if ok {
			var count int64
			if err := session.Table("orders").
				Where("(kind = '' OR kind = 'plan') AND plan_id > 0 AND benefit_id IS NULL").
				Count(&count).Error; err != nil {
				return fmt.Errorf("check legacy orders.benefit_id: %w", err)
			}
			if count > 0 {
				report.Issues = append(report.Issues, LegacyEntitlementIssue{
					Table: "orders", Summary: "legacy_unversioned_plan_orders", Count: count,
				})
			}
		}
	}

	if session.Migrator().HasTable(&models.CDK{}) {
		if ok, err := hasTableColumns(session, "cdks", "code_type", "issue_spec_id", "benefit_id"); err != nil {
			return err
		} else if ok {
			var count int64
			if err := session.Table("cdks").
				Where("code_type = ? AND (issue_spec_id IS NULL OR benefit_id IS NULL)", models.CDKTypePlan).
				Count(&count).Error; err != nil {
				return fmt.Errorf("check legacy cdks.issue_spec_id: %w", err)
			}
			if count > 0 {
				report.Issues = append(report.Issues, LegacyEntitlementIssue{
					Table: "cdks", Summary: "legacy_unversioned_plan_cdks", Count: count,
				})
			}
		}
	}

	if len(report.Issues) > 0 {
		return report
	}
	return nil
}

// seedPlanWithInitialBenefit 在同一事务内播种缺失的内置套餐并写入首版不可变权益。
// 已存在同 code 的套餐绝不 UPDATE，也不为历史存量套餐偷偷补造版本。
func seedPlanWithInitialBenefit(database *gorm.DB, plan models.Plan) error {
	session := database.Session(&gorm.Session{NewDB: true})
	var count int64
	if err := session.Model(&models.Plan{}).Where("code = ?", plan.Code).Count(&count).Error; err != nil {
		return fmt.Errorf("check %s plan seed: %w", plan.Code, err)
	}
	if count > 0 {
		return nil
	}
	err := session.Transaction(func(tx *gorm.DB) error {
		var inTxCount int64
		if err := tx.Model(&models.Plan{}).Where("code = ?", plan.Code).Count(&inTxCount).Error; err != nil {
			return err
		}
		if inTxCount > 0 {
			return nil
		}
		if err := tx.Create(&plan).Error; err != nil {
			return err
		}
		if tx.Migrator().HasTable(&models.PlanBenefitVersion{}) {
			if _, err := quota.CreateInitialPlanBenefitVersion(tx, &plan, 0, time.Now().UTC()); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		// 并发初始化竞争：另一进程已完成播种则幂等放行。
		var existing int64
		if err2 := session.Model(&models.Plan{}).Where("code = ?", plan.Code).Count(&existing).Error; err2 != nil || existing == 0 {
			return fmt.Errorf("seed %s plan: %w", plan.Code, err)
		}
	}
	return nil
}
