package quota

import (
	"fmt"
	"time"

	"jovemail/internal/models"

	"gorm.io/gorm"
)

const (
	PlaneDomain       = "domain"
	PlaneAdvancedSite = "advanced_site"
)

// CanBuy 供只需预检结果的调用方使用。
func CanBuy(db *gorm.DB, userID uint, plane string, n int64) error {
	var user models.User
	if err := db.First(&user, "id = ?", userID).Error; err != nil {
		return fmt.Errorf("quota: load user %d: %w", userID, err)
	}
	_, err := CheckPurchase(db, &user, plane, n, time.Now())
	return err
}

type PurchaseRemaining struct {
	Holding int64
	Daily   int64
}

// CheckPurchase 用同一份有效权益检查整单并返回成交前余量。单批上限不累计。
// Root 只豁免账号配额，站点范围、库存和价格仍由购买流程校验。
func CheckPurchase(db *gorm.DB, user *models.User, plane string, n int64, now time.Time) (PurchaseRemaining, error) {
	left := PurchaseRemaining{Holding: -1, Daily: -1}
	if !user.Enabled {
		return left, &ErrUserDisabled{UserID: user.ID}
	}
	var holding, daily, batch Dimension
	switch plane {
	case PlaneDomain:
		holding, daily, batch = DimMailboxesTotal, DimDomainMailboxDaily, DimDomainMailboxBatch
	case PlaneAdvancedSite, "advanced":
		holding, daily, batch = DimAdvancedLeaseTotal, DimAdvancedLeaseDaily, DimAdvancedLeaseBatch
	default:
		return left, fmt.Errorf("quota: unknown wallet plane %q", plane)
	}
	if IsRoot(user) {
		return left, nil
	}
	limits, err := effectiveQuotaMap(db, user, now)
	if err != nil {
		return left, err
	}
	ctx := &resolutionContext{user: user, quotaMap: limits}
	for _, dim := range []Dimension{batch, holding, daily} {
		used, err := usedFor(db, ctx, dim, now)
		if err != nil {
			return left, err
		}
		limit := dimensionLimit(ctx, dim)
		if err := CheckRemaining(dim, limit, used, n, resetAtFor(dim, now)); err != nil {
			return left, err
		}
		switch dim {
		case holding:
			left.Holding = remainingFor(limit, used)
		case daily:
			left.Daily = remainingFor(limit, used)
		}
	}
	return left, nil
}

// CheckRemaining 在 Limit>0 且剩余 < n 时返回 *ErrQuotaExhausted。
func CheckRemaining(dim Dimension, limit, used, n int64, resetAt time.Time) error {
	if n <= 0 {
		n = 1
	}
	remaining := remainingFor(limit, used)
	if remaining >= 0 && remaining < n {
		return &ErrQuotaExhausted{Dimension: dim, Used: used, Limit: limit, ResetAt: resetAt}
	}
	return nil
}

func CountUnexpiredMailboxes(db *gorm.DB, userID uint, now time.Time) (int64, error) {
	var count int64
	err := models.ScopeActiveMailboxes(db.Model(&models.Mailbox{}), now).
		Where("owner_id = ?", userID).
		Count(&count).Error
	if err != nil {
		return 0, fmt.Errorf("quota: count unexpired mailboxes: %w", err)
	}
	return count, nil
}

func UsedDomainMailboxDaily(user *models.User, now time.Time) int64 {
	if user == nil || user.DomainMailboxDate != now.Local().Format("2006-01-02") {
		return 0
	}
	return user.DomainMailboxToday
}

func CountActiveUnexpiredLeases(db *gorm.DB, userID uint, now time.Time) (int64, error) {
	var count int64
	err := models.ScopeActivePoolAssignments(db, now).
		Where("user_id = ?", userID).
		Count(&count).Error
	if err != nil {
		return 0, fmt.Errorf("quota: count active leases: %w", err)
	}
	return count, nil
}

func UsedAdvancedLeaseDaily(user *models.User, now time.Time) int64 {
	if user == nil || user.AdvancedLeaseDate != now.Local().Format("2006-01-02") {
		return 0
	}
	return user.AdvancedLeaseToday
}

// UsedDomainRPS / UsedAdvancedRPS 供 Resolve usedFor 接线；实际消耗在令牌桶。
func UsedDomainRPS(*models.User, time.Time) int64   { return 0 }
func UsedAdvancedRPS(*models.User, time.Time) int64 { return 0 }
