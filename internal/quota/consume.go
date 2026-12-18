package quota

import (
	"errors"
	"fmt"
	"time"

	"jovemail/internal/localday"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

// Consume 原子消费 n 个单位的指定维度配额；超限时返回 *ErrQuotaExhausted，
// 用户被禁用时返回 *ErrUserDisabled。
//
// 可消费维度：
//   - DimAPICallDaily：日额度 + 月桶 + 遗留总量三条件合并在单条 UPDATE 内，
//     保持既有「要么全记账、要么全不动」的原子语义。
//   - DimDomainMailboxDaily / DimAdvancedLeaseDaily：
//     按日计数，n 必须是整单数量，禁止循环 Consume(1) 以免半扣。
//
// 持有维（mailboxes_total / advanced_lease_total /
// domains / ...）不可 Consume：购买路径用 Count + CanBuy，避免计数器与行数双源。
func Consume(db *gorm.DB, userID uint, dim Dimension, n int64) error {
	if n <= 0 {
		n = 1
	}
	switch dim {
	case DimAPICallDaily:
		return consumeAPICall(db, userID, n)
	case DimDomainMailboxDaily:
		return consumeNamedDaily(db, userID, n, DimDomainMailboxDaily, "domain_mailbox_today", "domain_mailbox_date")
	case DimAdvancedLeaseDaily:
		return consumeNamedDaily(db, userID, n, DimAdvancedLeaseDaily, "advanced_lease_today", "advanced_lease_date")
	default:
		return fmt.Errorf("quota: dimension %q is not consumable", dim)
	}
}

// Pair 是 ConsumeMany 的一项。
type Pair struct {
	Dimension Dimension
	N         int64
}

// ConsumeMany 按序消费多维；任一条失败即返回（调用方回滚事务）。
func ConsumeMany(db *gorm.DB, userID uint, pairs []Pair) error {
	for _, pair := range pairs {
		if err := Consume(db, userID, pair.Dimension, pair.N); err != nil {
			return err
		}
	}
	return nil
}

type apiCallLimits struct {
	Daily   int64
	Monthly int64
	Total   int64
}

// resolveAPICallLimits 汇总 api_call_daily / api_call_monthly 的 plan 折算值
// 与遗留 users 行帽（DailyLimit / TotalLimit）。
func resolveAPICallLimits(db *gorm.DB, userID uint, now time.Time) (*resolutionContext, apiCallLimits, error) {
	ctx, err := loadResolutionContext(db, userID, now)
	if err != nil {
		return nil, apiCallLimits{}, err
	}
	limits := apiCallLimits{
		Daily:   dimensionLimit(ctx, DimAPICallDaily),
		Monthly: ctx.quotaMap[DimAPICallMonthly],
		Total:   ctx.user.TotalLimit,
	}
	return ctx, limits, nil
}

// consumeAPICall 以单条条件 UPDATE 同时消费日额度、月桶与遗留总量：
// 任一条件不满足则整条不生效（RowsAffected=0），再回读分类失败原因。
func consumeAPICall(db *gorm.DB, userID uint, n int64) error {
	now := time.Now()
	todayStart := localday.StartOf(now)
	monthKey := MonthKey(now)
	_, limits, err := resolveAPICallLimits(db, userID, now)
	if err != nil {
		return err
	}
	result := db.Model(&models.User{}).
		Where("id = ? AND enabled = ?", userID, true).
		Where("(? = 0 OR last_used_at IS NULL OR last_used_at < ? OR used_today + ? <= ?)", limits.Daily, todayStart, n, limits.Daily).
		Where("(? = 0 OR month_key <> ? OR month_used + ? <= ?)", limits.Monthly, monthKey, n, limits.Monthly).
		Where("(? = 0 OR total_used + ? <= ?)", limits.Total, n, limits.Total).
		Updates(map[string]interface{}{
			"used_today":   gorm.Expr("CASE WHEN last_used_at IS NULL OR last_used_at < ? THEN ? ELSE used_today + ? END", todayStart, n, n),
			"total_used":   gorm.Expr("total_used + ?", n),
			"month_used":   gorm.Expr("CASE WHEN month_key = ? THEN month_used + ? ELSE ? END", monthKey, n, n),
			"month_key":    monthKey,
			"last_used_at": now,
		})
	if result.Error != nil {
		return fmt.Errorf("quota: consume api_call for user %d: %w", userID, result.Error)
	}
	if result.RowsAffected == 0 {
		return classifyAPICallExhaustion(db, userID, limits, now)
	}
	return nil
}

// classifyAPICallExhaustion 回读用户行，判定消费被拒的具体维度。
// 分类顺序与既有实现一致：禁用 → 遗留总量 → 日额度 → 月桶。
func classifyAPICallExhaustion(db *gorm.DB, userID uint, limits apiCallLimits, now time.Time) error {
	var fresh models.User
	if err := db.First(&fresh, "id = ?", userID).Error; err != nil {
		// 回读失败时退化为日维度超限，保持既有「宁可误报 429 不放行」的姿态。
		return &ErrQuotaExhausted{Dimension: DimAPICallDaily, ResetAt: nextLocalMidnight(now)}
	}
	if !fresh.Enabled {
		return &ErrUserDisabled{UserID: userID}
	}
	if limits.Total > 0 && fresh.TotalUsed >= limits.Total {
		return &ErrQuotaExhausted{Dimension: DimAPICallTotal, Used: fresh.TotalUsed, Limit: limits.Total}
	}
	dailyUsed := int64(0)
	if fresh.LastUsedAt != nil && localday.Same(*fresh.LastUsedAt, now) {
		dailyUsed = fresh.UsedToday
	}
	if limits.Daily > 0 && dailyUsed >= limits.Daily {
		return &ErrQuotaExhausted{Dimension: DimAPICallDaily, Used: dailyUsed, Limit: limits.Daily, ResetAt: nextLocalMidnight(now)}
	}
	monthlyUsed := int64(0)
	if fresh.MonthKey == MonthKey(now) {
		monthlyUsed = fresh.MonthUsed
	}
	if limits.Monthly > 0 && monthlyUsed >= limits.Monthly {
		return &ErrQuotaExhausted{Dimension: DimAPICallMonthly, Used: monthlyUsed, Limit: limits.Monthly, ResetAt: nextLocalMonthStart(now)}
	}
	return &ErrQuotaExhausted{Dimension: DimAPICallDaily, Used: dailyUsed, Limit: limits.Daily, ResetAt: nextLocalMidnight(now)}
}

// ConsumeAPIKeyMonthly 为 API Key 通道原子消费用户级月桶：单条条件 UPDATE
// 只约束 api_call_monthly（Key 自身的 daily/total 由 APIKeyService.Consume
// 负责，日额度不在此重复计算），月桶耗尽返回 *ErrQuotaExhausted。
func ConsumeAPIKeyMonthly(db *gorm.DB, userID uint, n int64) error {
	if n <= 0 {
		n = 1
	}
	now := time.Now()
	monthKey := MonthKey(now)
	_, limits, err := resolveAPICallLimits(db, userID, now)
	if err != nil {
		return err
	}
	result := db.Model(&models.User{}).
		Where("id = ? AND enabled = ?", userID, true).
		Where("(? = 0 OR month_key <> ? OR month_used + ? <= ?)", limits.Monthly, monthKey, n, limits.Monthly).
		Updates(map[string]interface{}{
			"month_used": gorm.Expr("CASE WHEN month_key = ? THEN month_used + ? ELSE ? END", monthKey, n, n),
			"month_key":  monthKey,
		})
	if result.Error != nil {
		return fmt.Errorf("quota: consume api_key monthly for user %d: %w", userID, result.Error)
	}
	if result.RowsAffected == 0 {
		var fresh models.User
		monthlyUsed := int64(0)
		if err := db.First(&fresh, "id = ?", userID).Error; err == nil && fresh.MonthKey == monthKey {
			monthlyUsed = fresh.MonthUsed
		}
		return &ErrQuotaExhausted{Dimension: DimAPICallMonthly, Used: monthlyUsed, Limit: limits.Monthly, ResetAt: nextLocalMonthStart(now)}
	}
	return nil
}

// consumeNamedDaily 按整单数量计入所属平面的统一日限。
func consumeNamedDaily(db *gorm.DB, userID uint, n int64, dim Dimension, todayCol, dateCol string) error {
	now := time.Now()
	today := now.Local().Format("2006-01-02")
	ctx, err := loadResolutionContext(db, userID, now)
	if err != nil {
		return err
	}
	if !ctx.user.Enabled {
		return &ErrUserDisabled{UserID: userID}
	}
	limit := dimensionLimit(ctx, dim)
	// 跨日首单也必须整单在限额内。按余量比较，避免已用量加上申请量溢出。
	if limit > 0 && n > limit {
		used, err := usedFor(db, ctx, dim, now)
		if err != nil {
			return err
		}
		return &ErrQuotaExhausted{Dimension: dim, Used: used, Limit: limit, ResetAt: nextLocalMidnight(now)}
	}
	underLimit := fmt.Sprintf("(%s <> ? OR %s <= ?)", dateCol, todayCol)
	result := db.Model(&models.User{}).
		Where("id = ? AND enabled = ?", userID, true).
		Where("(? = 0 OR "+underLimit+")", limit, today, limit-n).
		Updates(map[string]interface{}{
			todayCol: gorm.Expr("CASE WHEN "+dateCol+" = ? THEN "+todayCol+" + ? ELSE ? END", today, n, n),
			dateCol:  today,
		})
	if result.Error != nil {
		return fmt.Errorf("quota: consume %s for user %d: %w", dim, userID, result.Error)
	}
	if result.RowsAffected == 0 {
		used := int64(0)
		var fresh models.User
		if err := db.First(&fresh, "id = ?", userID).Error; err == nil {
			if !fresh.Enabled {
				return &ErrUserDisabled{UserID: userID}
			}
			switch dim {
			case DimDomainMailboxDaily:
				if fresh.DomainMailboxDate == today {
					used = fresh.DomainMailboxToday
				}
			case DimAdvancedLeaseDaily:
				if fresh.AdvancedLeaseDate == today {
					used = fresh.AdvancedLeaseToday
				}
			}
		}
		return &ErrQuotaExhausted{Dimension: dim, Used: used, Limit: limit, ResetAt: nextLocalMidnight(now)}
	}
	return nil
}

// IsQuotaExhausted 报告 err 是否为配额超限错误。
func IsQuotaExhausted(err error) bool {
	var exhausted *ErrQuotaExhausted
	return errors.As(err, &exhausted)
}
