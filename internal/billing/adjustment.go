package billing

import (
	"math"
	"strings"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/quota"

	"gorm.io/gorm"
)

type RentalQuote struct {
	Family      string `json:"family"`
	Count       int    `json:"count"`
	UnitCents   int64  `json:"unit_cents"`
	DiscountBPS int64  `json:"discount_bps"`
	AmountCents int64  `json:"amount_cents"`
}

// QuoteRental 在整档上读取租金减免基点，正价不能因取整变为赠租。
func QuoteRental(db *gorm.DB, userID uint, family string, count int) (RentalQuote, error) {
	return QuoteRentalAt(db, userID, family, count, time.Now())
}

// QuoteRentalAt 以显式采样时刻 asOf 读取锁定权益版本的租金折扣并计算租赁报价。
func QuoteRentalAt(db *gorm.DB, userID uint, family string, count int, asOf time.Time) (RentalQuote, error) {
	q := RentalQuote{Family: family, Count: count}
	if family != models.RemoteFamilyOutlook || count < 1 || userID == 0 {
		return q, ErrInvalidAmount
	}
	if asOf.IsZero() {
		asOf = time.Now()
	}
	session := db.Session(&gorm.Session{NewDB: true})
	var user models.User
	if err := session.First(&user, "id = ? AND enabled = ?", userID, true).Error; err != nil {
		return q, err
	}
	price, err := Pricing(session)
	if err != nil {
		return q, err
	}
	q.UnitCents = price.OutlookUnitCents
	plan, _, err := quota.MembershipAt(db, &user, asOf)
	if err != nil {
		return q, err
	}
	if plan != nil {
		q.DiscountBPS = plan.RentalDiscountBPS
	}
	if q.DiscountBPS < 0 || q.DiscountBPS >= 10000 || q.UnitCents < 0 || q.UnitCents > (math.MaxInt64-5000)/10000 {
		return q, ErrInvalidAmount
	}
	if q.UnitCents == 0 {
		return q, nil
	}
	unit := max(1, (q.UnitCents*(10000-q.DiscountBPS)+5000)/10000)
	if int64(count) > math.MaxInt64/unit {
		return q, ErrInvalidAmount
	}
	q.AmountCents = unit * int64(count)
	return q, nil
}

// CompensateOrder 服务补偿另记正向流水。充值退款必须由人工核对原通道，不能再增加站内余额。
func CompensateOrder(db *gorm.DB, orderID, actorID uint, ref string, cents int64, reason string) (models.WalletOperation, error) {
	op, _, err := CompensateOrderWithStatus(db, orderID, actorID, ref, cents, reason)
	return op, err
}

// CompensateOrderWithStatus 执行订单服务补偿并标明本次是否为首次入账（fresh=false 表示同请求号幂等重放）。
func CompensateOrderWithStatus(db *gorm.DB, orderID, actorID uint, ref string, cents int64, reason string) (models.WalletOperation, bool, error) {
	var op models.WalletOperation
	var fresh bool
	reason = strings.TrimSpace(reason)
	if actorID == 0 || orderID == 0 || cents <= 0 || reason == "" || len(reason) > 240 {
		return op, false, ErrInvalidAmount
	}
	err := db.Transaction(func(tx *gorm.DB) error {
		order, err := lockOrder(tx, "id = ?", orderID)
		if err != nil {
			return err
		}
		if order.Kind != "plan" || order.Status != models.OrderStatusPaid || order.AmountCents <= 0 {
			return gorm.ErrRecordNotFound
		}
		op, fresh, err = operation(tx, order.UserID, "compensation", ref, []any{orderID, cents, actorID, reason})
		if err != nil || !fresh {
			return err
		}
		var paid int64
		if err := tx.Model(&models.CreditLedger{}).Where("order_id = ? AND user_id = ? AND reason = ?", orderID, order.UserID, op.Kind).Select("COALESCE(SUM(delta_cents),0)").Scan(&paid).Error; err != nil {
			return err
		}
		if paid < 0 || cents > order.AmountCents-paid {
			return ErrInvalidAmount
		}
		op.Cents = cents
		if err := tx.Create(&op).Error; err != nil {
			return err
		}
		return post(tx, models.CreditLedger{UserID: order.UserID, DeltaCents: cents, Reason: op.Kind, RefID: ref, OrderID: orderID, ActorID: actorID, OperationID: op.ID, Note: reason})
	})
	if err != nil {
		return op, false, err
	}
	return op, fresh, nil
}
