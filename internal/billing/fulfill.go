package billing

import (
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"strings"
	"time"

	"jovemail/internal/models"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var errOrderNotPayable = errors.New("billing: order is not in a payable state")

// lateCallbackGrace 是过期单仍可被验签回调/对账复活开通的宽限窗口：
// 用户在支付窗口末端付款、网关回调晚于过期时刻时避免钱货两失（review F1/C1）。
// 取 30h = 30min 支付窗口 + 29.5h 余量，覆盖验收口径（29h 过期履约、30h 拒绝），
// 同时包含裁决建议的 24h 量级。
const lateCallbackGrace = 30 * time.Hour

// FulfillResult 区分开通结果：New=本次开通；Already=回调重放幂等命中；Skipped=订单已过期/取消。
type FulfillResult int

const (
	FulfillNew FulfillResult = iota
	FulfillAlready
	FulfillSkipped
)

// FulfillOrder 回调开通入口：事务内条件 UPDATE（WHERE status='pending'，或 expired
// 且仍在宽限窗口内）保证幂等，同事务落位用户套餐并入账 credit_ledger
//（唯一索引 + ON CONFLICT DO NOTHING 双保险）。
func FulfillOrder(database *gorm.DB, orderNo, providerTradeNo string) (models.Order, FulfillResult, error) {
	var order models.Order
	already := false
	err := database.Transaction(func(tx *gorm.DB) error {
		res := tx.Model(&models.Order{}).
			Where("order_no = ? AND (status = ? OR (status = ? AND expire_at > ?))",
				orderNo, models.OrderStatusPending, models.OrderStatusExpired, time.Now().Add(-lateCallbackGrace)).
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

// assignUserPlan 开通套餐落位：
//   - 同档续期（当前到期日在未来）从到期日顺延；
//   - 同档且当前为永久（PlanExpiresAt=nil）保持永久，不被周期购买缩水成限期（review F4）；
//   - 升级/新购从现在起算；
//   - 周期天数 0 = 永久（清空到期时间）。
//
// 开通同时归零遗留 DailyLimit（仅在 >0 时更新）：建号默认 1000 会把付费套餐的
// api_call_daily 钳死在旧值（review F3）；0 = 不限，交由 plan 接管。
// TotalLimit 不在此处清理：它仅作为遗留 api_call_total 口径存在，归零属语义变更。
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
		samePlanKeptPermanent := user.PlanID != nil && *user.PlanID == planID && user.PlanExpiresAt == nil
		if !samePlanKeptPermanent {
			extended := base.Add(time.Duration(durationDays) * 24 * time.Hour)
			expiresAt = &extended
		}
	}
	updates := map[string]interface{}{
		"plan_id":         planID,
		"plan_expires_at": expiresAt,
	}
	if user.DailyLimit > 0 {
		updates["daily_limit"] = 0
	}
	return tx.Model(&models.User{}).
		Where("id = ?", userID).
		Updates(updates).Error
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

// CancelPendingOrdersForUser 把用户指定 provider 的现存 pending 单批量置 cancelled，
// 返回受影响订单号。checkout 建新单前调用，防止先 Plus 后 Pro 的旧单补付后
// 静默把账号降回旧档（review H-logic4）。
func CancelPendingOrdersForUser(database *gorm.DB, userID uint, provider string, now time.Time) ([]string, error) {
	var orderNos []string
	err := database.Transaction(func(tx *gorm.DB) error {
		var orders []models.Order
		if err := tx.
			Where("user_id = ? AND provider = ? AND status = ?", userID, provider, models.OrderStatusPending).
			Order("id ASC").
			Find(&orders).Error; err != nil {
			return err
		}
		if len(orders) == 0 {
			return nil
		}
		res := tx.Model(&models.Order{}).
			Where("user_id = ? AND provider = ? AND status = ?", userID, provider, models.OrderStatusPending).
			Updates(map[string]interface{}{
				"status":     models.OrderStatusCancelled,
				"updated_at": now,
			})
		if res.Error != nil {
			return res.Error
		}
		for _, order := range orders {
			orderNos = append(orderNos, order.OrderNo)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return orderNos, nil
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
			models.OrderStatusPending, models.PaymentProviderEpay, now.Add(-lateCallbackGrace), now.Add(-reconcileMinAge)).
		Order("id ASC").
		Limit(reconcileMaxBatch).
		Find(&orders).Error; err != nil {
		return 0, err
	}
	reconciled := 0
	for _, order := range orders {
		query, err := provider.QueryOrder(order)
		if err != nil {
			slog.Warn("epay reconcile query failed", "order_no", order.OrderNo, "error", DescribeQueryError(err))
			continue
		}
		if !query.Paid {
			continue
		}
		// 网关报成功但未回传金额：跳过金额比对等于免验履约（review F8/M-3），
		// 不自动开通，转人工核销。
		if query.AmountCents <= 0 {
			slog.Warn("epay reconcile skipped: gateway response missing money",
				"order_no", order.OrderNo)
			continue
		}
		if query.AmountCents != order.AmountCents {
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

// DescribeQueryError 把对账拉单错误归约为不含 URL/密钥的类别词：
// *url.Error 的 Error() 含完整请求 URL（epay api.php 携带明文 key），
// 落日志前必须解包（review F2/H-sec1）。
func DescribeQueryError(err error) string {
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		switch {
		case os.IsTimeout(err) || urlErr.Timeout():
			return "timeout"
		case strings.Contains(strings.ToLower(urlErr.Err.Error()), "connection refused"):
			return "connect_refused"
		default:
			return "network_error"
		}
	}
	return "error"
}
