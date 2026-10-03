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
	PlanePublic       = "public"
)

// CanBuy 检查平面持有 + 日创建是否还能买 n 只。管理员豁免在 HTTP 层，本函数不跳过。
// 持有 Used 走 Count 辅助（排除过期），不依赖 usedFor 是否已接线。
func CanBuy(db *gorm.DB, userID uint, plane string, n int64) error {
	if n <= 0 {
		n = 1
	}
	now := time.Now()
	var user models.User
	if err := db.First(&user, "id = ?", userID).Error; err != nil {
		return fmt.Errorf("quota: load user %d: %w", userID, err)
	}
	if !user.Enabled {
		return &ErrUserDisabled{UserID: userID}
	}

	var holdingDim, dailyDim Dimension
	var holdingUsed, dailyUsed int64
	var err error
	switch plane {
	case PlaneDomain:
		holdingDim, dailyDim = DimMailboxesTotal, DimDomainMailboxDaily
		holdingUsed, err = CountUnexpiredMailboxes(db, userID, now)
		dailyUsed = UsedDomainMailboxDaily(&user, now)
	case PlaneAdvancedSite, "advanced":
		holdingDim, dailyDim = DimAdvancedLeaseTotal, DimAdvancedLeaseDaily
		holdingUsed, err = CountActiveUnexpiredLeases(db, userID, now)
		dailyUsed = UsedAdvancedLeaseDaily(&user, now)
	case PlanePublic:
		holdingDim, dailyDim = DimPublicBoxTotal, DimPublicBoxDaily
		holdingUsed, err = CountUnexpiredPublicBoxes(db, userID, now)
		dailyUsed = UsedPublicBoxDaily(&user, now)
	default:
		return fmt.Errorf("quota: unknown wallet plane %q", plane)
	}
	if err != nil {
		return err
	}

	holding, err := ResolveDimension(db, userID, holdingDim)
	if err != nil {
		return err
	}
	if err := CheckRemaining(holdingDim, holding.Limit, holdingUsed, n, holding.ResetAt); err != nil {
		return err
	}
	daily, err := ResolveDimension(db, userID, dailyDim)
	if err != nil {
		return err
	}
	return CheckRemaining(dailyDim, daily.Limit, dailyUsed, n, daily.ResetAt)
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
	err := db.Model(&models.Mailbox{}).
		Where("owner_id = ? AND (expires_at IS NULL OR expires_at > ?)", userID, now).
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
	err := db.Model(&models.RemotePoolAssignment{}).
		Where("user_id = ? AND status = ?", userID, models.RemoteAssignmentStatusActive).
		Where("expires_at IS NULL OR expires_at > ?", now).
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

func CountUnexpiredPublicBoxes(db *gorm.DB, userID uint, now time.Time) (int64, error) {
	var count int64
	err := db.Model(&models.PublicMailbox{}).
		Where("owner_id = ? AND (expires_at IS NULL OR expires_at > ?)", userID, now).
		Count(&count).Error
	if err != nil {
		return 0, fmt.Errorf("quota: count unexpired public boxes: %w", err)
	}
	return count, nil
}

func UsedPublicBoxDaily(user *models.User, now time.Time) int64 {
	if user == nil || user.PublicBoxDate != now.Local().Format("2006-01-02") {
		return 0
	}
	return user.PublicBoxToday
}

// UsedDomainRPS / UsedAdvancedRPS / UsedPublicRPS 供 Resolve usedFor 接线；实际消耗在令牌桶。
func UsedDomainRPS(*models.User, time.Time) int64   { return 0 }
func UsedAdvancedRPS(*models.User, time.Time) int64 { return 0 }
func UsedPublicRPS(*models.User, time.Time) int64   { return 0 }
