package billing

import (
	"time"

	"jovemail/internal/models"

	"gorm.io/gorm"
)

// HasOutstandingBusiness 在调用方锁定账号后检查。已结清的历史流水独立留存，不妨碍空账号注销。
func HasOutstandingBusiness(tx *gorm.DB, userID uint, now time.Time) (bool, error) {
	balance, err := WalletBalance(tx, userID)
	if err != nil || balance != (Balance{}) {
		return balance != (Balance{}), err
	}
	// 已过期的易支付订单在补偿期内仍可能完成履约。
	late := "expire_at > ?"
	if tx.Dialector.Name() == "sqlite" {
		late = "julianday(expire_at) > julianday(?)"
	}
	for _, q := range []*gorm.DB{
		tx.Model(&models.APICallHold{}),
		tx.Model(&models.WalletOperation{}).Where("status = ?", statusPending),
		tx.Model(&models.Order{}).Where("status IN ? OR (status = ? AND provider = ? AND "+late+")",
			[]string{models.OrderStatusPending, models.OrderStatusManualReview}, models.OrderStatusExpired, models.PaymentProviderEpay, now.UTC().Add(-lateCallbackGrace)),
	} {
		var found []string
		if err := q.Where("user_id = ?", userID).Limit(1).Pluck("id", &found).Error; err != nil {
			return false, err
		}
		if len(found) != 0 {
			return true, nil
		}
	}
	return false, nil
}
