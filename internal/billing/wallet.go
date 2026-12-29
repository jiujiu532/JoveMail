package billing

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/quota"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var (
	ErrInvalidAmount     = errors.New("invalid payment or authorization")
	ErrInsufficientFunds = errors.New("insufficient wallet balance")
	ErrPriceChanged      = errors.New("price or entitlement changed, request a new quote")
	ErrReplayConflict    = errors.New("request id already used for another operation")
	ErrUnconfirmed       = errors.New("delivery has not been verified")
	validRef             = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$`)
)

const (
	statusDelivered = "delivered"
	statusPending   = "pending"
	kindDomain      = "domain_purchase"
)

// Balance 来自不可变的货币与次数流水。套餐外部实付只属于订单。
type Balance struct {
	Cents int64 `json:"balance_cents"`
	Calls int64 `json:"api_calls"`
}

func WalletEntries(db *gorm.DB, userID uint) *gorm.DB {
	return db.Model(&models.CreditLedger{}).Where("user_id = ? AND reason <> ?", userID, models.CreditReasonOrderPaid)
}

func WalletBalance(db *gorm.DB, userID uint) (Balance, error) {
	var b Balance
	err := WalletEntries(db, userID).Select("COALESCE(SUM(delta_cents),0) AS cents, COALESCE(SUM(delta_calls),0) AS calls").Scan(&b).Error
	return b, err
}

// WalletBalances 同时返回账面和当前可花余额。预占仅减少可花余额，不能为新入账腾出整数空间。
func WalletBalances(tx *gorm.DB, userID uint) (Balance, Balance, error) {
	b, err := WalletBalance(tx, userID)
	if err != nil {
		return Balance{}, Balance{}, err
	}
	var pending Balance
	err = tx.Model(&models.APICallHold{}).Where("user_id = ?", userID).
		Select("COALESCE(SUM(cents),0) AS cents, COALESCE(SUM(CASE WHEN source = ? THEN 1 ELSE 0 END),0) AS calls", sourceWallet).Scan(&pending).Error
	if err != nil {
		return Balance{}, Balance{}, err
	}
	return b, Balance{Cents: b.Cents - pending.Cents, Calls: b.Calls - pending.Calls}, nil
}

// 账号加锁后统一校验两个钱包。正向入账不消耗预占的余额。
func post(tx *gorm.DB, row models.CreditLedger) error {
	var b, spendable Balance
	var err error
	if row.DeltaCents < 0 || row.DeltaCalls < 0 {
		b, spendable, err = WalletBalances(tx, row.UserID)
	} else {
		b, err = WalletBalance(tx, row.UserID)
		spendable = b
	}
	if err != nil {
		return err
	}
	if spendable.Cents < 0 || spendable.Calls < 0 || row.DeltaCents < -spendable.Cents || row.DeltaCalls < -spendable.Calls {
		return ErrInsufficientFunds
	}
	if row.DeltaCents > math.MaxInt64-b.Cents || row.DeltaCalls > math.MaxInt64-b.Calls {
		return ErrInvalidAmount
	}
	return tx.Create(&row).Error
}

// CreditCDK 与兑换码的使用记录、次数更新共用事务。余额溢出时也回滚兑换资格。
func CreditCDK(tx *gorm.DB, userID, codeID uint, cents int64, at time.Time) error {
	if codeID == 0 || cents <= 0 {
		return ErrInvalidAmount
	}
	if _, err := quota.BilledUser(tx, userID); err != nil {
		return err
	}
	return post(tx, models.CreditLedger{UserID: userID, Reason: models.CreditReasonCdkRedeem, RefID: fmt.Sprintf("%d:%d", codeID, userID), DeltaCents: cents, CreatedAt: at})
}

// 业务编号由调用方保持稳定。指纹仅记录业务参数的散列，禁止保存原始请求体。
func operation(tx *gorm.DB, userID uint, kind, ref string, params any) (models.WalletOperation, bool, error) {
	var op models.WalletOperation
	if userID == 0 || !validRef.MatchString(ref) {
		return op, false, ErrInvalidAmount
	}
	encoded, err := json.Marshal(params)
	if err != nil {
		return op, false, err
	}
	fp := fmt.Sprintf("%x", sha256.Sum256(encoded))
	res := tx.Where("user_id = ? AND kind = ? AND ref = ?", userID, kind, ref).Limit(1).Find(&op)
	if res.Error != nil {
		return op, false, res.Error
	}
	if res.RowsAffected > 0 {
		if op.Fingerprint != fp {
			return op, false, ErrReplayConflict
		}
		return op, false, nil
	}
	return models.WalletOperation{UserID: userID, Kind: kind, Ref: ref, Fingerprint: fp, Status: statusDelivered}, true, nil
}

func record(tx *gorm.DB, op *models.WalletOperation) error {
	if err := tx.Create(op).Error; err != nil {
		return err
	}
	if op.Cents == 0 && op.Calls == 0 {
		return nil
	}
	return post(tx, models.CreditLedger{UserID: op.UserID, OperationID: op.ID, Reason: op.Kind, RefID: op.Ref, DeltaCents: op.Cents, DeltaCalls: op.Calls})
}

// GrantReward 由捐赠、抽奖发放事务调用。一次性资格与实际支付共用同一唯一业务号。
func GrantReward(tx *gorm.DB, userID uint, ref string, cents, calls int64, planID uint, days int64) (bool, error) {
	if cents < 0 || calls < 0 || days < 0 || (planID == 0) != (days == 0) {
		return false, ErrInvalidAmount
	}
	if _, err := quota.BilledUser(tx, userID); err != nil {
		return false, err
	}
	op, fresh, err := operation(tx, userID, models.CreditReasonDonateReward, ref, []any{cents, calls, planID, days})
	if err != nil || !fresh {
		return false, err
	}
	op.Cents, op.Calls = cents, calls
	now := time.Now()
	if planID != 0 {
		if _, err := quota.ExtendMembership(tx, userID, planID, days, nil, now); err != nil {
			return false, err
		}
	}
	if err := record(tx, &op); err != nil {
		return false, err
	}
	return true, nil
}

// 新消费按账号锁内的最新状态确认。停用后仍可对旧单退款和核对。
func lockSpender(tx *gorm.DB, userID uint) error {
	user, err := quota.BilledUser(tx, userID)
	if err != nil {
		return err
	}
	if !user.Enabled {
		return &quota.ErrUserDisabled{UserID: userID}
	}
	return nil
}

// ChargeRental 只供独立核准的正价租金记账。RentInventory 已经扣费，不能重复调用。
func ChargeRental(tx *gorm.DB, userID uint, ref string, cents int64) (bool, error) {
	if cents <= 0 {
		return false, ErrInvalidAmount
	}
	if err := lockSpender(tx, userID); err != nil {
		return false, err
	}
	op, fresh, err := operation(tx, userID, "rental", ref, cents)
	if err != nil || !fresh {
		return false, err
	}
	op.Cents = -cents
	if err := record(tx, &op); err != nil {
		return false, err
	}
	return true, nil
}

// Pricing 缺省不开通付费、兑换或充值，不根据站点示例推断价格。
func Pricing(db *gorm.DB) (models.SystemBillingSettings, error) {
	var p models.SystemBillingSettings
	err := db.Where("id = ?", 1).Limit(1).Find(&p).Error
	return p, err
}

func Exchange(db *gorm.DB, userID uint, ref string, cents, calls int64) (models.WalletOperation, error) {
	var op models.WalletOperation
	err := db.Transaction(func(tx *gorm.DB) error {
		if err := lockSpender(tx, userID); err != nil {
			return err
		}
		var fresh bool
		var err error
		op, fresh, err = operation(tx, userID, "exchange", ref, []int64{cents, calls})
		if err != nil || !fresh {
			return err
		}
		p, err := Pricing(tx)
		if err != nil {
			return err
		}
		if cents <= 0 || calls <= 0 || p.APIPackCents != cents || p.APIPackCalls != calls {
			return ErrPriceChanged
		}
		op.Cents, op.Calls = -cents, calls
		return record(tx, &op)
	})
	return op, err
}

// 所有支付通道共用账号下的 checkout 请求号，通道和确认金额均属于指纹。
// 先回读原单，只有新请求才按当前价格复核。
func checkoutOperation(tx *gorm.DB, order *models.Order, ref string, expected int64) (models.WalletOperation, bool, error) {
	op, fresh, err := operation(tx, order.UserID, "checkout", ref, []any{order.Provider, order.Kind, order.PlanID, order.Duration, expected})
	if err == nil && !fresh {
		err = tx.First(order, "order_no = ? AND user_id = ?", op.ResultIDs, order.UserID).Error
	}
	return op, fresh, err
}

func confirmedPlanQuote(tx *gorm.DB, planID uint, duration string, expected int64) (int64, error) {
	var plan models.Plan
	if err := tx.Clauses(clause.Locking{Strength: "SHARE"}).First(&plan, "id = ?", planID).Error; err != nil {
		return 0, err
	}
	if !plan.IsActive || plan.Code == models.PlanCodeFree {
		return 0, ErrInvalidAmount
	}
	amount, err := Quote(plan, duration)
	if err != nil || amount <= 0 || amount != expected {
		return 0, ErrPriceChanged
	}
	return amount, nil
}

// PurchasePlan 使用站内余额。一笔业务只生成一张订单和一次时长变更。
func PurchasePlan(db *gorm.DB, userID, planID uint, duration, ref string, expected int64) (models.Order, error) {
	order := models.Order{UserID: userID, Kind: "plan", PlanID: planID, Duration: duration, Provider: models.PaymentProviderWallet}
	err := db.Transaction(func(tx *gorm.DB) error {
		if err := lockSpender(tx, userID); err != nil {
			return err
		}
		op, fresh, err := checkoutOperation(tx, &order, ref, expected)
		if err != nil || !fresh {
			return err
		}
		amount, err := confirmedPlanQuote(tx, planID, duration, expected)
		if err != nil {
			return err
		}
		no, err := NewOrderNo(tx)
		if err != nil {
			return err
		}
		now := time.Now()
		order.OrderNo, order.AmountCents = no, amount
		order.Status, order.PaidAt, order.ExpireAt = models.OrderStatusPaid, &now, now
		op.Cents, op.ResultIDs = -amount, no
		if err := tx.Create(&order).Error; err != nil {
			return err
		}
		if err := tx.Create(&op).Error; err != nil {
			return err
		}
		if err := post(tx, models.CreditLedger{UserID: userID, OperationID: op.ID, OrderID: order.ID, Reason: "plan_purchase", RefID: ref, DeltaCents: op.Cents}); err != nil {
			return err
		}
		return applyFulfillment(tx, &order, now)
	})
	return order, err
}

// PendingDelivery 只用于允许先扣后交付的业务，调用方在原业务事务保留操作 ID。
// 同一事务内即可完成的建箱、租赁和订阅直接回滚，不能先标记失败再重复退款。
func PendingDelivery(tx *gorm.DB, userID uint, ref string, cents int64, partial bool) (models.WalletOperation, bool, error) {
	if cents <= 0 {
		return models.WalletOperation{}, false, ErrInvalidAmount
	}
	if err := lockSpender(tx, userID); err != nil {
		return models.WalletOperation{}, false, err
	}
	op, fresh, err := operation(tx, userID, "delivery", ref, []any{cents, partial})
	if err != nil || !fresh {
		return op, false, err
	}
	op.Status, op.Cents = statusPending, -cents
	if partial {
		op.Mode = "partial"
	}
	err = record(tx, &op)
	return op, err == nil, err
}

// SettleDelivery 仅在服务端确认交付结果后结算，nil 表示仍待核实。自动和人工共用一次结算。
func SettleDelivery(db *gorm.DB, userID, operationID uint, due *int64, actorID uint, reason string) error {
	if due == nil {
		return ErrUnconfirmed
	}
	reason = strings.TrimSpace(reason)
	if *due < 0 || len(reason) == 0 || len(reason) > 240 {
		return ErrInvalidAmount
	}
	return db.Transaction(func(tx *gorm.DB) error {
		if _, err := quota.BilledUser(tx, userID); err != nil {
			return err
		}
		var op models.WalletOperation
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&op, "id = ? AND user_id = ? AND kind = ?", operationID, userID, "delivery").Error; err != nil {
			return err
		}
		refund := -op.Cents - *due
		if refund < 0 || (op.Mode != "partial" && *due != 0 && refund != 0) {
			return ErrInvalidAmount
		}
		if op.Status != statusPending {
			if refund == op.RefundedCents {
				return nil
			}
			return ErrReplayConflict
		}
		status := statusDelivered
		if refund > 0 {
			status = "refunded"
		}
		res := tx.Model(&op).Where("status = ? AND refunded_cents = 0", statusPending).Updates(map[string]any{"status": status, "refunded_cents": refund})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected != 1 {
			return ErrReplayConflict
		}
		if refund == 0 {
			return nil
		}
		return post(tx, models.CreditLedger{UserID: userID, Reason: "refund", RefID: strconv.FormatUint(uint64(op.ID), 10), OperationID: op.ID, ActorID: actorID, Note: reason, DeltaCents: refund})
	})
}
