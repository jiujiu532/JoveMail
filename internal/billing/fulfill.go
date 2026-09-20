package billing

import (
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"jovemail/internal/models"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var errOrderNotPayable = errors.New("billing: order is not in a payable state")

// FulfillResult 区分开通结果：New=本次开通；Already=回调重放幂等命中；Skipped=订单已过期/取消。
type FulfillResult int

const (
	FulfillNew FulfillResult = iota
	FulfillAlready
	FulfillSkipped
)

// FulfillOrder 回调开通入口：事务内条件 UPDATE（WHERE status='pending'）保证幂等，
// 同事务落位用户套餐并入账 credit_ledger（唯一索引 + ON CONFLICT DO NOTHING 双保险）。
func FulfillOrder(database *gorm.DB, orderNo, providerTradeNo string) (models.Order, FulfillResult, error) {
	var order models.Order
	already := false
	err := database.Transaction(func(tx *gorm.DB) error {
		res := tx.Model(&models.Order{}).
			Where("order_no = ? AND status = ?", orderNo, models.OrderStatusPending).
			Updates(paidOrderUpdate(providerTradeNo))
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			if err := tx.First(&order, "order_no = ?", orderNo).Error; err != nil {
				return err
			}
			already = order.Status == models.OrderStatusPaid
			if !already {
				return errOrderNotPayable
			}
			return nil
		}
		if err := tx.First(&order, "order_no = ?", orderNo).Error; err != nil {
			return err
		}
		return applyFulfillment(tx, &order)
	})
	return resolveFulfillResult(order, already, err)
}

// ApproveManualOrder admin 人工核销：manual_review → paid → 同一套开通事务。
func ApproveManualOrder(database *gorm.DB, orderID uint, providerTradeNo string) (models.Order, FulfillResult, error) {
	var order models.Order
	already := false
	err := database.Transaction(func(tx *gorm.DB) error {
		res := tx.Model(&models.Order{}).
			Where("id = ? AND status = ?", orderID, models.OrderStatusManualReview).
			Updates(paidOrderUpdate(providerTradeNo))
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			if err := tx.First(&order, orderID).Error; err != nil {
				return err
			}
			already = order.Status == models.OrderStatusPaid
			if !already {
				return errOrderNotPayable
			}
			return nil
		}
		if err := tx.First(&order, orderID).Error; err != nil {
			return err
		}
		return applyFulfillment(tx, &order)
	})
	return resolveFulfillResult(order, already, err)
}

func paidOrderUpdate(providerTradeNo string) map[string]interface{} {
	now := time.Now()
	updates := map[string]interface{}{
		"status":     models.OrderStatusPaid,
		"paid_at":    now,
		"updated_at": now,
	}
	if providerTradeNo != "" {
		updates["provider_trade_no"] = providerTradeNo
	}
	return updates
}

func resolveFulfillResult(order models.Order, already bool, err error) (models.Order, FulfillResult, error) {
	switch {
	case errors.Is(err, errOrderNotPayable):
		return order, FulfillSkipped, nil
	case err != nil:
		return models.Order{}, FulfillSkipped, err
	case already:
		return order, FulfillAlready, nil
	default:
		return order, FulfillNew, nil
	}
}

func applyFulfillment(tx *gorm.DB, order *models.Order) error {
	now := time.Now()
	if order.PlanID == 0 {
		return fmt.Errorf("billing: order %s has no plan", order.OrderNo)
	}
	var plan models.Plan
	if err := tx.First(&plan, order.PlanID).Error; err != nil {
		return err
	}
	if err := assignUserPlan(tx, order.UserID, plan.ID, DurationDays(order.Duration), now); err != nil {
		return err
	}
	return tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&models.CreditLedger{
		UserID:     order.UserID,
		DeltaCents: order.AmountCents,
		Reason:     models.CreditReasonOrderPaid,
		RefID:      order.OrderNo,
		CreatedAt:  now,
	}).Error
}

// assignUserPlan 同档续期从当前到期日顺延；升级/新购从现在起。周期天数 0 = 永久（清空到期时间）。
func assignUserPlan(tx *gorm.DB, userID, planID uint, durationDays int64, now time.Time) error {
	var user models.User
	if err := tx.First(&user, userID).Error; err != nil {
		return err
	}
	var expiresAt *time.Time
	if durationDays > 0 {
		base := now
		if user.PlanID != nil && *user.PlanID == planID &&
			user.PlanExpiresAt != nil && user.PlanExpiresAt.After(now) {
			base = *user.PlanExpiresAt
		}
		extended := base.Add(time.Duration(durationDays) * 24 * time.Hour)
		expiresAt = &extended
	}
	return tx.Model(&models.User{}).
		Where("id = ?", userID).
		Updates(map[string]interface{}{
			"plan_id":         planID,
			"plan_expires_at": expiresAt,
		}).Error
}

// ExpireStalePendingOrders 支付窗口（30min）过完仍未支付的 pending 单置为 expired。
// manual_review 单等待人工处理，不自动过期。
func ExpireStalePendingOrders(database *gorm.DB, now time.Time) (int64, error) {
	res := database.Model(&models.Order{}).
		Where("status = ? AND expire_at IS NOT NULL AND expire_at < ?", models.OrderStatusPending, now).
		Updates(map[string]interface{}{
			"status":     models.OrderStatusExpired,
			"updated_at": now,
		})
	return res.RowsAffected, res.Error
}

const (
	reconcileMinAge   = 5 * time.Minute
	reconcileMaxBatch = 50
)

// ReconcilePendingEpayOrders 对账骨架：拉网关 api.php 比对超 5 分钟仍未回调的 pending 单。
// 通道未配置或密钥解封失败时静默跳过，待配置真实网关后生效。
func ReconcilePendingEpayOrders(database *gorm.DB, now time.Time, opener SecretOpener) (int, error) {
	var settings models.SystemBillingSettings
	err := database.First(&settings).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	if strings.TrimSpace(settings.EpayGatewayURL) == "" ||
		strings.TrimSpace(settings.EpayPID) == "" ||
		strings.TrimSpace(settings.EpayKey) == "" {
		return 0, nil
	}
	if opener == nil {
		slog.Warn("epay reconcile skipped: secret opener unavailable")
		return 0, nil
	}
	key, err := opener.Open(settings.EpayKey)
	if err != nil || strings.TrimSpace(key) == "" {
		slog.Warn("epay reconcile skipped: secret key unlock failed")
		return 0, nil
	}
	provider := NewEpayProvider(settings.EpayGatewayURL, settings.EpayPID, key, settings.EpayChannel)

	var orders []models.Order
	if err := database.
		Where("status = ? AND provider = ? AND expire_at > ? AND created_at < ?",
			models.OrderStatusPending, models.PaymentProviderEpay, now, now.Add(-reconcileMinAge)).
		Order("id ASC").
		Limit(reconcileMaxBatch).
		Find(&orders).Error; err != nil {
		return 0, err
	}
	reconciled := 0
	for _, order := range orders {
		query, err := provider.QueryOrder(order)
		if err != nil {
			slog.Warn("epay reconcile query failed", "order_no", order.OrderNo, "error", err)
			continue
		}
		if !query.Paid {
			continue
		}
		if query.AmountCents > 0 && query.AmountCents != order.AmountCents {
			slog.Warn("epay reconcile amount drift", "order_no", order.OrderNo,
				"expected_cents", order.AmountCents, "gateway_cents", query.AmountCents)
			continue
		}
		_, status, err := FulfillOrder(database, order.OrderNo, query.ProviderTradeNo)
		if err != nil {
			slog.Warn("epay reconcile fulfillment failed", "order_no", order.OrderNo, "error", err)
			continue
		}
		if status == FulfillNew {
			reconciled++
			slog.Info("epay reconcile fulfilled missed payment", "order_no", order.OrderNo)
		}
	}
	return reconciled, nil
}
