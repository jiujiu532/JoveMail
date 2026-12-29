package billing

import (
	"encoding/json"
	"errors"
	"math"
	"time"

	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/sitecal"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	PaymentPlan     = "plan"
	PaymentBalance  = "balance"
	PaymentCombined = "combined"
)

var ErrCoverage = errors.New("monthly free mailbox allowance exhausted")
var ErrMailboxSpend = errors.New("mailbox spending not authorized")

// DomainOrder 对应一次明确的建箱意图，Target 仅供计算幂等指纹。实际价格与来源由服务端复查。
type DomainOrder struct {
	UserID, KeyID, DomainID uint
	Count                   int64
	Mode, RequestID         string
	ExpectedCents           *int64
	ExpectedCovered         *int64
	ExpectedUnitCents       *int64
	Target                  string
	TTLHours                int
	// 仅新订单需要选域，重放不能依赖当前库存。选择器须使用传入的事务。
	SelectDomain func(*gorm.DB) (uint, error)
}

type DomainQuote struct {
	Mode             string    `json:"payment_mode"`
	Public           bool      `json:"public_domain"`
	Count            int64     `json:"count"`
	TTLHours         int       `json:"ttl_hours"`
	HoldingRemaining int64     `json:"holding_remaining"`
	DailyRemaining   int64     `json:"daily_remaining"`
	FreeRemaining    int64     `json:"free_remaining"`
	Covered          int64     `json:"covered"`
	PaidUnits        int64     `json:"paid_units"`
	UnitCents        int64     `json:"unit_cents"`
	AmountCents      int64     `json:"amount_cents"`
	ResetAt          time.Time `json:"reset_at"`
}

func DomainAllowance(db *gorm.DB, user *models.User, now time.Time) (int64, time.Time, error) {
	return DomainAllowanceWithCalendar(db, nil, user, now)
}

// DomainAllowanceWithCalendar 按站点业务日历计算当月免费域名邮箱抵扣余量与次月重置时刻。
func DomainAllowanceWithCalendar(db *gorm.DB, cal *localday.Calendar, user *models.User, now time.Time) (int64, time.Time, error) {
	if now.IsZero() {
		now = time.Now()
	}
	resolved, err := sitecal.ResolveOrLegacy(db, cal)
	if err != nil {
		return 0, time.Time{}, err
	}
	_, reset := resolved.MonthBounds(now)
	p, _, err := quota.MembershipAt(db, user, now)
	if err != nil {
		return 0, reset, err
	}
	var limit int64
	if p != nil {
		limit = p.DomainFreeMonthly
	}
	session := db.Session(&gorm.Session{NewDB: true})
	var override models.UserQuotaOverride
	res := session.Where("user_id = ? AND dimension = ?", user.ID, quota.OverrideDomainFreeMonthly).Limit(1).Find(&override)
	if res.Error != nil {
		return 0, reset, res.Error
	}
	if res.RowsAffected > 0 && quota.OverrideActiveAt(override, now) {
		limit = override.Limit
	}
	if limit <= 0 {
		return 0, reset, nil
	}
	var used int64
	err = db.Session(&gorm.Session{NewDB: true}).Model(&models.WalletOperation{}).Where("user_id = ? AND kind = ? AND month_key = ? AND status = ?", user.ID, kindDomain, resolved.MonthKey(now), statusDelivered).Select("COALESCE(SUM(covered),0)").Scan(&used).Error
	return max(0, limit-used), reset, err
}

func QuoteDomain(db *gorm.DB, order DomainOrder, now time.Time) (DomainQuote, error) {
	return QuoteDomainWithCalendar(db, nil, order, now)
}

// QuoteDomainWithCalendar 使用显式站点业务日历报价域名邮箱购买。
func QuoteDomainWithCalendar(db *gorm.DB, cal *localday.Calendar, order DomainOrder, now time.Time) (DomainQuote, error) {
	q := DomainQuote{Mode: order.Mode, Count: order.Count, TTLHours: order.TTLHours, HoldingRemaining: -1, DailyRemaining: -1}
	if q.Mode == "" {
		q.Mode = PaymentPlan
	}
	if order.Count < 1 || order.UserID == 0 || order.DomainID == 0 || (q.Mode != PaymentPlan && q.Mode != PaymentBalance && q.Mode != PaymentCombined) {
		return q, ErrInvalidAmount
	}
	if now.IsZero() {
		now = time.Now()
	}
	resolved, err := sitecal.ResolveOrLegacy(db, cal)
	if err != nil {
		return q, err
	}
	var user models.User
	if err := db.First(&user, order.UserID).Error; err != nil {
		return q, err
	}
	if !user.Enabled {
		return q, &quota.ErrUserDisabled{UserID: user.ID}
	}
	var domain models.Domain
	if err := db.Clauses(clause.Locking{Strength: "UPDATE"}).First(&domain, order.DomainID).Error; err != nil {
		return q, err
	}
	q.Public = domain.PoolMembership == models.PoolMembershipIn && domain.Mode == models.DomainModePublic
	if !domain.Active || domain.PoolMembership == models.PoolMembershipSuspended || (!q.Public && (domain.OwnerID == nil || *domain.OwnerID != user.ID)) {
		return q, gorm.ErrRecordNotFound
	}
	left, err := quota.CheckPurchaseWithCalendar(db, resolved, &user, quota.PlaneDomain, order.Count, now)
	if err != nil {
		return q, err
	}
	q.HoldingRemaining, q.DailyRemaining = left.Holding, left.Daily
	if !q.Public {
		return q, nil
	}
	price, err := Pricing(db)
	if err != nil {
		return q, err
	}
	q.UnitCents = price.DomainUnitCents
	if q.UnitCents < 0 {
		return q, ErrInvalidAmount
	}
	if q.UnitCents == 0 {
		return q, nil
	}
	q.FreeRemaining, q.ResetAt, err = DomainAllowanceWithCalendar(db, resolved, &user, now)
	if err != nil {
		return q, err
	}
	if q.Mode != PaymentBalance {
		q.Covered = min(q.FreeRemaining, order.Count)
	}
	q.PaidUnits = order.Count - q.Covered
	if q.PaidUnits > 0 && q.Mode == PaymentPlan {
		return q, ErrCoverage
	}
	if q.PaidUnits > math.MaxInt64/q.UnitCents {
		return q, ErrInvalidAmount
	}
	q.AmountCents = q.PaidUnits * q.UnitCents
	return q, nil
}

// BuyDomain 在建箱事务内串行复算持有、日限、抵扣与余额，交付失败全额回滚。
// 重试仅返回原实体 ID，由调用方核实仍可访问。复用旧箱不调用本函数。
func BuyDomain(tx *gorm.DB, order DomainOrder, deliver func() ([]uint, error)) ([]uint, error) {
	return BuyDomainWithCalendar(tx, nil, order, time.Now(), deliver)
}

// BuyDomainWithCalendar 使用显式站点业务日历与统一采样时刻完成域名邮箱购买交付。
func BuyDomainWithCalendar(tx *gorm.DB, cal *localday.Calendar, order DomainOrder, now time.Time, deliver func() ([]uint, error)) ([]uint, error) {
	if now.IsZero() {
		now = time.Now()
	}
	resolved, err := sitecal.ResolveOrLegacy(tx, cal)
	if err != nil {
		return nil, err
	}
	user, err := quota.BilledUser(tx, order.UserID)
	if err != nil {
		return nil, err
	}
	if !user.Enabled {
		return nil, &quota.ErrUserDisabled{UserID: user.ID}
	}
	ref := order.RequestID
	if ref == "" {
		ref = uuid.NewString()
	}
	op, fresh, err := operation(tx, user.ID, kindDomain, ref, []any{
		order.KeyID, order.Target, order.Count, order.Mode, order.ExpectedCents, order.ExpectedCovered, order.ExpectedUnitCents, order.TTLHours,
	})
	if err != nil {
		return nil, err
	}
	if !fresh {
		var ids []uint
		if op.Status != statusDelivered || json.Unmarshal([]byte(op.ResultIDs), &ids) != nil || int64(len(ids)) != order.Count {
			return nil, ErrUnconfirmed
		}
		return ids, nil
	}
	if order.SelectDomain != nil {
		order.DomainID, err = order.SelectDomain(tx)
		if err != nil {
			return nil, err
		}
	}
	q, err := QuoteDomainWithCalendar(tx, resolved, order, now)
	if err != nil {
		return nil, err
	}
	if (order.ExpectedCents != nil && *order.ExpectedCents != q.AmountCents) ||
		(order.ExpectedCovered != nil && *order.ExpectedCovered != q.Covered) ||
		(order.ExpectedUnitCents != nil && *order.ExpectedUnitCents != q.UnitCents) {
		return nil, ErrPriceChanged
	}
	// 组合支付即使总价不变，也可能因单价变化多用或少用套餐抵扣。
	if q.Mode == PaymentCombined && q.Public && q.UnitCents > 0 &&
		(order.ExpectedCents == nil || order.ExpectedCovered == nil || order.ExpectedUnitCents == nil) {
		return nil, ErrInvalidAmount
	}
	if q.AmountCents > 0 {
		if order.ExpectedCents == nil || order.RequestID == "" {
			return nil, ErrInvalidAmount
		}
		if order.KeyID != 0 {
			var key models.APIKey
			if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&key, "id = ? AND owner_id = ?", order.KeyID, user.ID).Error; err != nil {
				return nil, err
			}
			if !key.Enabled || !key.AllowMailboxSpend || (key.ExpiresAt != nil && !key.ExpiresAt.After(now)) {
				return nil, ErrMailboxSpend
			}
		}
	}
	if !quota.IsRoot(user) {
		if err := quota.ConsumeWithCalendar(tx, resolved, user.ID, quota.DimDomainMailboxDaily, order.Count, now); err != nil {
			return nil, err
		}
	}
	op.Cents, op.Quantity, op.Mode = -q.AmountCents, order.Count, q.Mode
	op.MonthKey, op.UnitCents, op.Covered, op.PaidUnits = resolved.MonthKey(now), q.UnitCents, q.Covered, q.PaidUnits
	// 零价且无需回查的申请不额外保留订单。
	track := order.RequestID != "" || q.Covered > 0 || q.AmountCents > 0
	if track {
		if err := record(tx, &op); err != nil {
			return nil, err
		}
	}
	ids, err := deliver()
	if err != nil {
		return nil, err
	}
	if int64(len(ids)) != order.Count {
		return nil, ErrUnconfirmed
	}
	if track {
		data, err := json.Marshal(ids)
		if err != nil {
			return nil, err
		}
		if err := tx.Model(&op).Update("result_ids", string(data)).Error; err != nil {
			return nil, err
		}
	}
	return ids, nil
}
