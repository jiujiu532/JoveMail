package billing

import (
	"errors"
	"log/slog"
	"net/url"
	"os"
	"strings"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/quota"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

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

// 先查不可变的归属，再按账号、订单的固定顺序加锁，与建单、替单保持一致。
func lockOrder(tx *gorm.DB, query string, arg any) (models.Order, error) {
	var owner models.Order
	if err := tx.Select("id", "user_id").First(&owner, query, arg).Error; err != nil {
		return models.Order{}, err
	}
	if _, err := quota.BilledUser(tx, owner.UserID); err != nil {
		return models.Order{}, err
	}
	var order models.Order
	err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&order, "id = ? AND user_id = ?", owner.ID, owner.UserID).Error
	return order, err
}

// FulfillOrder 仅接收已验签且已核对金额的易支付回调。
func FulfillOrder(db *gorm.DB, orderNo, providerTradeNo string) (models.Order, FulfillResult, error) {
	return fulfillAt(db, models.PaymentProviderEpay, orderNo, providerTradeNo, time.Now())
}

// ApproveManualOrder 人工核销仅受理已提交凭证的人工订单。
func ApproveManualOrder(db *gorm.DB, orderID uint, providerTradeNo string) (models.Order, FulfillResult, error) {
	return fulfillAt(db, models.PaymentProviderManual, orderID, providerTradeNo, time.Now())
}

func fulfillAt(db *gorm.DB, provider string, ref any, tradeNo string, now time.Time) (models.Order, FulfillResult, error) {
	var order models.Order
	result := FulfillSkipped
	err := db.Transaction(func(tx *gorm.DB) error {
		query := "order_no = ?"
		if provider == models.PaymentProviderManual {
			query = "id = ?"
		}
		var err error
		order, err = lockOrder(tx, query, ref)
		if err != nil || order.Provider != provider {
			return err
		}
		if order.Status == models.OrderStatusPaid {
			result = FulfillAlready
			return nil
		}
		switch provider {
		case models.PaymentProviderManual:
			if order.Status != models.OrderStatusManualReview {
				return nil
			}
		case models.PaymentProviderEpay:
			if (order.Status != models.OrderStatusPending && order.Status != models.OrderStatusExpired) || !order.ExpireAt.After(now.Add(-lateCallbackGrace)) {
				return nil
			}
		default:
			return ErrInvalidAmount
		}
		changes := map[string]any{"status": models.OrderStatusPaid, "paid_at": now, "updated_at": now}
		if tradeNo != "" {
			changes["provider_trade_no"] = tradeNo
		}
		res := tx.Model(&order).Where("provider = ? AND status = ?", provider, order.Status).Updates(changes)
		if res.Error != nil || res.RowsAffected != 1 {
			return res.Error
		}
		if err := applyFulfillment(tx, &order, now); err != nil {
			return err
		}
		result = FulfillNew
		return nil
	})
	if err != nil {
		return models.Order{}, FulfillSkipped, err
	}
	return order, result, nil
}

func applyFulfillment(tx *gorm.DB, order *models.Order, now time.Time) error {
	if order.AmountCents <= 0 {
		return ErrInvalidAmount
	}
	if order.Kind == "topup" {
		if order.PlanID != 0 || (order.Provider != models.PaymentProviderManual && order.Provider != models.PaymentProviderEpay) {
			return ErrInvalidAmount
		}
		if _, err := quota.BilledUser(tx, order.UserID); err != nil {
			return err
		}
		return post(tx, models.CreditLedger{UserID: order.UserID, OrderID: order.ID, Reason: "topup", RefID: order.OrderNo, DeltaCents: order.AmountCents, CreatedAt: now})
	}
	if order.PlanID == 0 || !IsValidDuration(order.Duration) || (order.Kind != "plan" && order.Kind != "") {
		return ErrInvalidAmount
	}
	if err := assignUserPlan(tx, order.UserID, order.PlanID, DurationDays(order.Duration), now); err != nil {
		return err
	}
	// 保留履约唯一凭据，实付金额只记在订单。余额支付的实际扣款另有独立流水。
	return tx.Create(&models.CreditLedger{UserID: order.UserID, OrderID: order.ID, Reason: models.CreditReasonOrderPaid, RefID: order.OrderNo, CreatedAt: now}).Error
}

// 按账号加锁后延长同档时钟。保留切换前的指派期限，其他来源不覆盖用户的支付记录。
func assignUserPlan(tx *gorm.DB, userID, planID uint, days int64, now time.Time) error {
	user, err := quota.BilledUser(tx, userID)
	if err != nil {
		return err
	}
	if user.PlanID != nil && *user.PlanID != planID && (user.PlanExpiresAt == nil || user.PlanExpiresAt.After(now)) {
		old := models.UserPlanGrant{UserID: userID, PlanID: *user.PlanID, ExpiresAt: user.PlanExpiresAt}
		if err := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&old).Error; err != nil {
			return err
		}
	}
	expiry, err := quota.ExtendMembership(tx, userID, planID, days, nil, now)
	if err != nil {
		return err
	}
	return tx.Model(&models.User{}).Where("id = ?", userID).Updates(map[string]any{"plan_id": planID, "plan_expires_at": expiry, "daily_limit": 0}).Error
}

// ExpireStalePendingOrders 支付窗口（30min）过完仍未支付的 pending 单置为 expired。
// manual_review 单等待人工处理，不自动过期。
func ExpireStalePendingOrders(database *gorm.DB, now time.Time) (int64, error) {
	res := database.Model(&models.Order{}).
		Where("status = ? AND expire_at IS NOT NULL AND expire_at <= ?", models.OrderStatusPending, now).
		Updates(map[string]interface{}{
			"status":     models.OrderStatusExpired,
			"updated_at": now,
		})
	return res.RowsAffected, res.Error
}

// ReplacePending 在账号锁内先回读同号原单，再复价、替单。套餐与充值的传入金额只用于确认。
func ReplacePending(db *gorm.DB, order *models.Order, requestID string) ([]string, error) {
	if order.Kind == "" {
		order.Kind = "plan"
	}
	var previous []string
	err := db.Transaction(func(tx *gorm.DB) error {
		if err := lockSpender(tx, order.UserID); err != nil {
			return err
		}
		var op models.WalletOperation
		var err error
		if requestID != "" {
			var fresh bool
			op, fresh, err = checkoutOperation(tx, order, requestID, order.AmountCents)
			if err != nil || !fresh {
				return err
			}
		}
		switch order.Kind {
		case "topup":
			price, err := Pricing(tx.Clauses(clause.Locking{Strength: "SHARE"}))
			if err != nil {
				return err
			}
			if price.TopupCents <= 0 || order.AmountCents != price.TopupCents {
				return ErrPriceChanged
			}
			order.AmountCents = price.TopupCents
		case "plan":
			order.AmountCents, err = confirmedPlanQuote(tx, order.PlanID, order.Duration, order.AmountCents)
			if err != nil {
				return err
			}
		}
		if requestID != "" {
			op.ResultIDs = order.OrderNo
			if err := tx.Create(&op).Error; err != nil {
				return err
			}
		}
		previous, err = CancelPendingOrdersForUser(tx, order.UserID, order.Provider, time.Now())
		if err != nil {
			return err
		}
		return tx.Create(order).Error
	})
	return previous, err
}

// CancelPendingOrdersForUser 把用户指定 provider 的现存 pending 单批量置 cancelled，
// 返回受影响订单号。checkout 建新单前调用，防止先 Plus 后 Pro 的旧单补付后
// 静默把账号降回旧档（review H-logic4）。
func CancelPendingOrdersForUser(database *gorm.DB, userID uint, provider string, now time.Time) ([]string, error) {
	var orderNos []string
	err := database.Transaction(func(tx *gorm.DB) error {
		var orders []models.Order
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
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
		Where("status IN ? AND provider = ? AND expire_at > ? AND created_at < ?",
			[]string{models.OrderStatusPending, models.OrderStatusExpired}, models.PaymentProviderEpay, now.Add(-lateCallbackGrace), now.Add(-reconcileMinAge)).
		Order("CASE WHEN last_checked_at IS NULL THEN 0 ELSE 1 END, last_checked_at ASC, id ASC").
		Limit(reconcileMaxBatch).
		Find(&orders).Error; err != nil {
		return 0, err
	}
	reconciled := 0
	for _, order := range orders {
		if err := database.Model(&models.Order{}).Where("id = ?", order.ID).UpdateColumn("last_checked_at", now).Error; err != nil {
			return reconciled, err
		}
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
		_, status, err := fulfillAt(database, models.PaymentProviderEpay, order.OrderNo, query.ProviderTradeNo, now)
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
