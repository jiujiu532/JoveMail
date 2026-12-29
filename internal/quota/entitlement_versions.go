package quota

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"jovemail/internal/models"

	"gorm.io/gorm"
)

// BenefitSnapshot 表示经过白名单校验与规范化后的不可变套餐权益核心内容。
// 仅当这四项中的任意一项发生语义变化时，套餐编辑才会追加新的 PlanBenefitVersion。
type BenefitSnapshot struct {
	EffectiveTier     int
	QuotaJSON         string
	DomainFreeMonthly int64
	RentalDiscountBPS int64
}

// Equal 比较两份已规范化的权益快照在业务语义上是否完全等价。
func (b BenefitSnapshot) Equal(other BenefitSnapshot) bool {
	return b.EffectiveTier == other.EffectiveTier &&
		b.QuotaJSON == other.QuotaJSON &&
		b.DomainFreeMonthly == other.DomainFreeMonthly &&
		b.RentalDiscountBPS == other.RentalDiscountBPS
}

// CanonicalizeBenefitQuotaJSON 校验配额 JSON 键名全部落在白名单且数值为非负整数，
// 并规范化为包含全量白名单维度（缺键按语义等价补 0）的稳定有序 JSON 串。
func CanonicalizeBenefitQuotaJSON(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		trimmed = "{}"
	}
	var parsed map[string]int64
	if err := json.Unmarshal([]byte(trimmed), &parsed); err != nil || parsed == nil {
		return "", errors.New("quota_json must be a JSON object of string -> integer")
	}
	for key, limit := range parsed {
		if !IsValid(Dimension(key)) {
			return "", fmt.Errorf("quota_json has unknown dimension %q", key)
		}
		if limit < 0 {
			return "", fmt.Errorf("quota_json limit for %q must be zero or greater", key)
		}
	}
	canonical := make(map[string]int64, len(dimensions))
	for _, dim := range AllDimensions() {
		canonical[string(dim)] = parsed[string(dim)]
	}
	encoded, err := json.Marshal(canonical)
	if err != nil {
		return "", err
	}
	return string(encoded), nil
}

// CanonicalizePlanBenefit 从套餐目录行提取并校验规范化的不可变权益快照。
func CanonicalizePlanBenefit(plan models.Plan) (BenefitSnapshot, error) {
	if plan.Tier < 0 {
		return BenefitSnapshot{}, errors.New("tier must be zero or greater")
	}
	if plan.DomainFreeMonthly < 0 {
		return BenefitSnapshot{}, errors.New("domain_free_monthly must be zero or greater")
	}
	if plan.RentalDiscountBPS < 0 || plan.RentalDiscountBPS >= 10000 {
		return BenefitSnapshot{}, errors.New("rental_discount_bps must be in [0, 9999]")
	}
	quotaJSON, err := CanonicalizeBenefitQuotaJSON(plan.QuotaJSON)
	if err != nil {
		return BenefitSnapshot{}, err
	}
	return BenefitSnapshot{
		EffectiveTier:     models.CanonicalPlanTier(plan.Code, plan.Tier),
		QuotaJSON:         quotaJSON,
		DomainFreeMonthly: plan.DomainFreeMonthly,
		RentalDiscountBPS: plan.RentalDiscountBPS,
	}, nil
}

// CreateInitialPlanBenefitVersion 在同一事务中为新建或首次播种的套餐写入第 1 版不可变权益并回填 current_benefit_id。
func CreateInitialPlanBenefitVersion(tx *gorm.DB, plan *models.Plan, actorID uint, now time.Time) (*models.PlanBenefitVersion, error) {
	if tx == nil || plan == nil || plan.ID == 0 {
		return nil, errors.New("plan must be persisted before creating initial benefit version")
	}
	snap, err := CanonicalizePlanBenefit(*plan)
	if err != nil {
		return nil, err
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}
	version := models.PlanBenefitVersion{
		PlanID:            plan.ID,
		VersionNo:         1,
		SchemaVersion:     models.PlanBenefitSchemaVersionV1,
		EffectiveTier:     snap.EffectiveTier,
		QuotaJSON:         snap.QuotaJSON,
		DomainFreeMonthly: snap.DomainFreeMonthly,
		RentalDiscountBPS: snap.RentalDiscountBPS,
		CreatedAt:         now,
		CreatedBy:         actorID,
	}
	session := tx.Session(&gorm.Session{NewDB: true})
	if err := session.Create(&version).Error; err != nil {
		return nil, err
	}
	if err := session.Model(&models.Plan{}).Where("id = ?", plan.ID).Update("current_benefit_id", version.ID).Error; err != nil {
		return nil, err
	}
	benefitID := version.ID
	plan.CurrentBenefitID = &benefitID
	return &version, nil
}

// PublishPlanBenefitVersionIfChanged 在已有套餐行锁的事务中比对规范化权益：
// 仅当权益核心内容发生变化（或尚无当前版本）时追加不可变新版本并更新 current_benefit_id；
// 仅修改文案/名称/排序/价格/上架/停售时沿用既有权益版本，绝不生成冗余版本。
func PublishPlanBenefitVersionIfChanged(tx *gorm.DB, plan *models.Plan, actorID uint, now time.Time) (*models.PlanBenefitVersion, bool, error) {
	if tx == nil || plan == nil || plan.ID == 0 {
		return nil, false, errors.New("plan is required")
	}
	nextSnap, err := CanonicalizePlanBenefit(*plan)
	if err != nil {
		return nil, false, err
	}
	session := tx.Session(&gorm.Session{NewDB: true})
	if plan.CurrentBenefitID != nil && *plan.CurrentBenefitID > 0 {
		var current models.PlanBenefitVersion
		if err := session.First(&current, "id = ?", *plan.CurrentBenefitID).Error; err != nil {
			return nil, false, fmt.Errorf("%w: current benefit version %d missing: %v", ErrEntitlementIntegrity, *plan.CurrentBenefitID, err)
		}
		if current.PlanID != plan.ID {
			return nil, false, fmt.Errorf("%w: benefit version %d belongs to plan %d, not %d", ErrEntitlementIntegrity, current.ID, current.PlanID, plan.ID)
		}
		currentQuota, err := CanonicalizeBenefitQuotaJSON(current.QuotaJSON)
		if err != nil {
			return nil, false, fmt.Errorf("%w: current benefit version %d invalid quota_json: %v", ErrEntitlementIntegrity, current.ID, err)
		}
		currentSnap := BenefitSnapshot{
			EffectiveTier:     current.EffectiveTier,
			QuotaJSON:         currentQuota,
			DomainFreeMonthly: current.DomainFreeMonthly,
			RentalDiscountBPS: current.RentalDiscountBPS,
		}
		if currentSnap.Equal(nextSnap) {
			return &current, false, nil
		}
	}

	var maxVersion int64
	if err := session.Model(&models.PlanBenefitVersion{}).
		Where("plan_id = ?", plan.ID).
		Select("COALESCE(MAX(version_no), 0)").
		Scan(&maxVersion).Error; err != nil {
		return nil, false, err
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}
	version := models.PlanBenefitVersion{
		PlanID:            plan.ID,
		VersionNo:         maxVersion + 1,
		SchemaVersion:     models.PlanBenefitSchemaVersionV1,
		EffectiveTier:     nextSnap.EffectiveTier,
		QuotaJSON:         nextSnap.QuotaJSON,
		DomainFreeMonthly: nextSnap.DomainFreeMonthly,
		RentalDiscountBPS: nextSnap.RentalDiscountBPS,
		CreatedAt:         now,
		CreatedBy:         actorID,
	}
	if err := session.Create(&version).Error; err != nil {
		return nil, false, err
	}
	if err := session.Model(&models.Plan{}).Where("id = ?", plan.ID).Update("current_benefit_id", version.ID).Error; err != nil {
		return nil, false, err
	}
	benefitID := version.ID
	plan.CurrentBenefitID = &benefitID
	return &version, true, nil
}

// LoadPlanBenefitVersion 读取并校验 (plan_id, benefit_id) 归属一致的不可变权益版本。
func LoadPlanBenefitVersion(db *gorm.DB, planID, benefitID uint) (*models.PlanBenefitVersion, error) {
	if db == nil || planID == 0 || benefitID == 0 {
		return nil, ErrInvalidEntitlement
	}
	var version models.PlanBenefitVersion
	err := db.Session(&gorm.Session{NewDB: true}).First(&version, "id = ?", benefitID).Error
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, fmt.Errorf("%w: benefit version %d not found", ErrEntitlementIntegrity, benefitID)
		}
		return nil, err
	}
	if version.PlanID != planID {
		return nil, fmt.Errorf("%w: benefit version %d belongs to plan %d, want %d", ErrEntitlementIntegrity, benefitID, version.PlanID, planID)
	}
	if version.SchemaVersion != models.PlanBenefitSchemaVersionV1 {
		return nil, fmt.Errorf("%w: unsupported benefit schema_version %d", ErrEntitlementIntegrity, version.SchemaVersion)
	}
	return &version, nil
}

// ApplyBenefitVersionToPlan 返回以不可变权益版本覆写运行时权益字段后的套餐副本，
// 确保所有读取配额/月抵扣/租金折扣/优先级的下游路径绝不漂移到现行目录。
func ApplyBenefitVersionToPlan(plan models.Plan, benefit models.PlanBenefitVersion) models.Plan {
	plan.Tier = benefit.EffectiveTier
	plan.QuotaJSON = benefit.QuotaJSON
	plan.DomainFreeMonthly = benefit.DomainFreeMonthly
	plan.RentalDiscountBPS = benefit.RentalDiscountBPS
	return plan
}
