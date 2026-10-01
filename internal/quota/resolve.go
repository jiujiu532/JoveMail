package quota

import (
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"jovemail/internal/localday"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

// resolutionContext 是一次上限解析的载荷：user 行 + plan/override 折算后的
// 配额表 + 全局公开邮箱日额度帽。enforcement 路径复用它避免重复查询。
type resolutionContext struct {
	user        *models.User
	quotaMap    map[Dimension]int64
	settingsCap int64 // SystemQuotaSettings.UserDailyPublicMailboxLimit；0=不限
}

// Resolve 计算用户全部维度的有效配额视图（含 Used 统计）。
// 角色豁免不在包内收敛：调用方维持既有 admin 分支，行为与现状等价。
func Resolve(db *gorm.DB, userID uint) ([]Effective, error) {
	ctx, err := loadResolutionContext(db, userID, time.Now())
	if err != nil {
		return nil, err
	}
	out := make([]Effective, 0, len(AllDimensions()))
	for _, dim := range AllDimensions() {
		eff, err := effectiveFor(db, ctx, dim)
		if err != nil {
			return nil, err
		}
		out = append(out, eff)
	}
	return out, nil
}

// ResolveDimension 计算单个维度的有效配额视图（Used 按维度来源取数）。
func ResolveDimension(db *gorm.DB, userID uint, dim Dimension) (Effective, error) {
	if !IsValid(dim) {
		return Effective{}, fmt.Errorf("quota: unknown dimension %q", dim)
	}
	ctx, err := loadResolutionContext(db, userID, time.Now())
	if err != nil {
		return Effective{}, err
	}
	return effectiveFor(db, ctx, dim)
}

func loadResolutionContext(db *gorm.DB, userID uint, now time.Time) (*resolutionContext, error) {
	var user models.User
	if err := db.First(&user, "id = ?", userID).Error; err != nil {
		return nil, fmt.Errorf("quota: load user %d: %w", userID, err)
	}
	quotaMap, err := effectiveQuotaMap(db, &user, now)
	if err != nil {
		return nil, err
	}
	settingsCap, err := loadPublicMailboxSettingsCap(db)
	if err != nil {
		return nil, err
	}
	return &resolutionContext{user: &user, quotaMap: quotaMap, settingsCap: settingsCap}, nil
}

// effectiveQuotaMap 折算 plan QuotaJSON + overrides（override 优先）。
// 无 plan 行 / QuotaJSON 缺键时该维度为 0（无限），由遗留列（DailyLimit 等）
// 与 SystemQuotaSettings 帽继续兜底，保证存量行为不变。
func effectiveQuotaMap(db *gorm.DB, user *models.User, now time.Time) (map[Dimension]int64, error) {
	base := map[Dimension]int64{}
	plan, err := effectivePlan(db, user, now)
	if err != nil {
		return nil, err
	}
	if plan != nil {
		var raw map[string]int64
		if err := json.Unmarshal([]byte(plan.QuotaJSON), &raw); err != nil {
			return nil, fmt.Errorf("quota: parse plan %d quota_json: %w", plan.ID, err)
		}
		for key, value := range raw {
			dim := Dimension(key)
			if IsValid(dim) {
				base[dim] = value
			}
		}
	}
	var overrides []models.UserQuotaOverride
	if err := db.Where("user_id = ? AND (expires_at IS NULL OR expires_at > ?)", user.ID, now).Find(&overrides).Error; err != nil {
		return nil, fmt.Errorf("quota: load overrides for user %d: %w", user.ID, err)
	}
	for _, override := range overrides {
		dim := Dimension(override.Dimension)
		if IsValid(dim) {
			base[dim] = override.Limit
		}
	}
	return base, nil
}

// effectivePlan 解析用户当前生效 plan：指派且未过期 → 该 plan；
// 否则回落 free；free 行缺失返回 nil（配额全 0=无限）。
// 指派套餐已下架（is_active=false）时继续生效：下架语义是「停售不停权」，
// 付费用户在有效期内的配额不随 admin 下架静默缩水（qa P0：付费后回落 Free）。
// 套餐行被删除才视为指派失效回落 free。
func effectivePlan(db *gorm.DB, user *models.User, now time.Time) (*models.Plan, error) {
	if user.PlanID != nil && (user.PlanExpiresAt == nil || user.PlanExpiresAt.After(now)) {
		var plan models.Plan
		err := db.First(&plan, "id = ?", *user.PlanID).Error
		if err == nil {
			return &plan, nil
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, fmt.Errorf("quota: load plan %d: %w", *user.PlanID, err)
		}
	}
	var free models.Plan
	err := db.First(&free, "code = ?", models.PlanCodeFree).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("quota: load free plan: %w", err)
	}
	return &free, nil
}

// loadPublicMailboxSettingsCap 只读取全局公开邮箱日额度帽（SystemQuotaSettings
// 单例行）；行缺失视为 0（不限），不做写放大。
func loadPublicMailboxSettingsCap(db *gorm.DB) (int64, error) {
	var settings models.SystemQuotaSettings
	err := db.First(&settings).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return 0, nil
	}
	if err != nil {
		return 0, fmt.Errorf("quota: load system quota settings: %w", err)
	}
	return settings.UserDailyPublicMailboxLimit, nil
}

// dimensionLimit 折算单个维度的最终上限，叠加两类遗留帽：
//   - public_mailbox_daily = min(plan/override, SystemQuotaSettings 帽)
//     （gap-matrix §4.2：SystemQuotaSettings × plan 取 min，保留现语义）
//   - api_call_daily = min(plan/override, 遗留 user.DailyLimit>0)
//     （admin 手工设置的 per-user 日额度继续生效）
func dimensionLimit(ctx *resolutionContext, dim Dimension) int64 {
	limit := ctx.quotaMap[dim]
	switch dim {
	case DimPublicMailboxDaily:
		return minPositive(limit, ctx.settingsCap)
	case DimAPICallDaily:
		return minPositive(limit, ctx.user.DailyLimit)
	default:
		return limit
	}
}

func effectiveFor(db *gorm.DB, ctx *resolutionContext, dim Dimension) (Effective, error) {
	now := time.Now()
	limit := dimensionLimit(ctx, dim)
	if dim == DimStorageBytes && limit > 0 {
		limit += extraStorageBytes(db, ctx.user.ID)
	}
	used, err := usedFor(db, ctx, dim, now)
	if err != nil {
		return Effective{}, err
	}
	return Effective{
		Dimension: dim,
		Limit:     limit,
		Used:      used,
		Remaining: remainingFor(limit, used),
		ResetAt:   resetAtFor(dim, now),
	}, nil
}

func usedFor(db *gorm.DB, ctx *resolutionContext, dim Dimension, now time.Time) (int64, error) {
	user := ctx.user
	switch dim {
	case DimPublicMailboxDaily:
		if user.PublicMailboxDate != now.Local().Format("2006-01-02") {
			return 0, nil
		}
		return user.PublicMailboxToday, nil
	case DimAPICallDaily:
		if user.LastUsedAt == nil || !localday.Same(*user.LastUsedAt, now) {
			return 0, nil
		}
		return user.UsedToday, nil
	case DimAPICallMonthly:
		if user.MonthKey != MonthKey(now) {
			return 0, nil
		}
		return user.MonthUsed, nil
	case DimMailboxesTotal:
		return countOwner(db, &models.Mailbox{}, user.ID)
	case DimDomains:
		return countOwner(db, &models.Domain{}, user.ID)
	case DimAPIKeys:
		return countOwner(db, &models.APIKey{}, user.ID)
	case DimWebhooks:
		return countOwner(db, &models.WebhookEndpoint{}, user.ID)
	case DimShareLinks:
		// 吊销的分享不再提供访问能力，不占套餐额度（软删行同样被 GORM 默认
		// scope 排除）。
		var count int64
		if err := db.Model(&models.ShareLink{}).
			Where("owner_id = ? AND revoked_at IS NULL", user.ID).
			Count(&count).Error; err != nil {
			return 0, fmt.Errorf("quota: count share links: %w", err)
		}
		return count, nil
	case DimRemoteConnections:
		return countOwner(db, &models.RemoteConnection{}, user.ID)
	case DimWebhookDeliveriesDaily:
		var count int64
		if err := db.Model(&models.WebhookDelivery{}).
			Where("owner_id = ? AND created_at >= ?", user.ID, localday.StartOf(now)).
			Count(&count).Error; err != nil {
			return 0, fmt.Errorf("quota: count webhook deliveries: %w", err)
		}
		return count, nil
	case DimStorageBytes:
		return countedUsedBytes(db, user.ID)
	default:
		// mailbox_retention_days / message_size_mb 是静态型旋钮，暂无用量计数器。
		return 0, nil
	}
}

// countOwner 统计各数量型维度的属主行数。
func countOwner(db *gorm.DB, model interface{}, ownerID uint) (int64, error) {
	var count int64
	if err := db.Model(model).Where("owner_id = ?", ownerID).Count(&count).Error; err != nil {
		return 0, fmt.Errorf("quota: count %T: %w", model, err)
	}
	return count, nil
}
