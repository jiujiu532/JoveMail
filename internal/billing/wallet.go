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
	"jovemail/internal/sitecal"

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

	SettlementActorRoot   = "root"
	SettlementActorSystem = "system"
)

// Balance 来自不可变的货币与次数流水。套餐外部实付只属于订单。
type Balance struct {
	Cents int64 `json:"balance_cents"`
	Calls int64 `json:"api_calls"`
}

func WalletEntries(db *gorm.DB, userID uint) *gorm.DB {
	return db.Session(&gorm.Session{NewDB: true}).Model(&models.CreditLedger{}).Where("user_id = ? AND reason <> ?", userID, models.CreditReasonOrderPaid)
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
	err = tx.Session(&gorm.Session{NewDB: true}).Model(&models.APICallHold{}).Where("user_id = ?", userID).
		Select("COALESCE(SUM(cents),0) AS cents, COALESCE(SUM(CASE WHEN source = ? THEN 1 ELSE 0 END),0) AS calls", sourceWallet).Scan(&pending).Error
	if err != nil {
		return Balance{}, Balance{}, err
	}
	return b, Balance{Cents: b.Cents - pending.Cents, Calls: b.Calls - pending.Calls}, nil
}

// 账号加锁后统一校验两个钱包。正向入账不消耗预占的余额。
func post(tx *gorm.DB, row models.CreditLedger) error {
	return postEntry(tx, &row)
}

func postEntry(tx *gorm.DB, row *models.CreditLedger) error {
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
	return tx.Session(&gorm.Session{NewDB: true}).Create(row).Error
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
	res := tx.Session(&gorm.Session{NewDB: true}).Where("user_id = ? AND kind = ? AND ref = ?", userID, kind, ref).Limit(1).Find(&op)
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
	if err := tx.Session(&gorm.Session{NewDB: true}).Create(op).Error; err != nil {
		return err
	}
	if op.Cents == 0 && op.Calls == 0 {
		return nil
	}
	return post(tx, models.CreditLedger{UserID: op.UserID, OperationID: op.ID, Reason: op.Kind, RefID: op.Ref, DeltaCents: op.Cents, DeltaCalls: op.Calls})
}

// GrantRewardWithBenefit 在账号锁内按显式锁定权益版本入账奖励。
// 套餐类奖励统一经 quota.GrantEntitlement 写入来源账本与分段排期，绝不写旧会员槽位。
func GrantRewardWithBenefit(tx *gorm.DB, userID uint, ref string, cents, calls int64, planID, benefitID uint, days int64, sourceKind, sourceID string, now time.Time) (bool, error) {
	if cents < 0 || calls < 0 || days < 0 || (planID == 0) != (days == 0) {
		return false, ErrInvalidAmount
	}
	if planID == 0 && benefitID != 0 {
		return false, ErrInvalidAmount
	}
	sourceKind = strings.TrimSpace(sourceKind)
	sourceID = strings.TrimSpace(sourceID)
	if planID != 0 && (benefitID == 0 || sourceKind == "" || sourceID == "") {
		return false, ErrInvalidAmount
	}
	if _, err := quota.BilledUser(tx, userID); err != nil {
		return false, err
	}
	op, fresh, err := operation(tx, userID, models.CreditReasonDonateReward, ref, []any{cents, calls, planID, benefitID, days})
	if err != nil || !fresh {
		return false, err
	}
	op.Cents, op.Calls = cents, calls
	if now.IsZero() {
		now = time.Now()
	}
	nowUTC := now.UTC()
	if planID != 0 {
		durationDays := days
		if _, err := quota.GrantEntitlement(tx, nil, quota.GrantRequest{
			UserID:         userID,
			PlanID:         planID,
			BenefitID:      benefitID,
			SourceKind:     sourceKind,
			SourceID:       sourceID,
			TermKind:       models.EntitlementTermFinite,
			DurationDays:   &durationDays,
			DurationPolicy: models.DurationPolicyCalendarDays,
			GrantedAt:      nowUTC,
		}); err != nil {
			return false, err
		}
	}
	if err := record(tx, &op); err != nil {
		return false, err
	}
	return true, nil
}

// GrantReward 由捐赠、抽奖发放事务调用。一次性资格与实际支付共用同一唯一业务号。
func GrantReward(tx *gorm.DB, userID uint, ref string, cents, calls int64, planID uint, days int64) (bool, error) {
	if cents < 0 || calls < 0 || days < 0 || (planID == 0) != (days == 0) {
		return false, ErrInvalidAmount
	}
	now := time.Now().UTC()
	if planID == 0 {
		return GrantRewardWithBenefit(tx, userID, ref, cents, calls, 0, 0, 0, "", "", now)
	}
	if _, err := quota.BilledUser(tx, userID); err != nil {
		return false, err
	}
	var plan models.Plan
	q := tx.Session(&gorm.Session{NewDB: true})
	if sitecal.IsPostgres(q) {
		q = q.Clauses(clause.Locking{Strength: "SHARE"})
	}
	if err := q.First(&plan, "id = ?", planID).Error; err != nil {
		return false, err
	}
	if plan.CurrentBenefitID == nil || *plan.CurrentBenefitID == 0 {
		return false, fmt.Errorf("%w: plan %d missing current_benefit_id", quota.ErrEntitlementIntegrity, plan.ID)
	}
	return GrantRewardWithBenefit(tx, userID, ref, cents, calls, plan.ID, *plan.CurrentBenefitID, days, models.EntitlementSourceDonationDraw, ref, now)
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
	err := db.Session(&gorm.Session{NewDB: true}).Where("id = ?", 1).Limit(1).Find(&p).Error
	return p, err
}

func pricingForShare(tx *gorm.DB) (models.SystemBillingSettings, error) {
	var p models.SystemBillingSettings
	q := tx.Session(&gorm.Session{NewDB: true})
	if sitecal.IsPostgres(q) {
		q = q.Clauses(clause.Locking{Strength: "SHARE"})
	}
	err := q.Where("id = ?", 1).Limit(1).Find(&p).Error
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
		p, err := pricingForShare(tx)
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

// 所有支付通道共用账号下的 checkout 请求号，通道、确认金额与期望权益版本均属于指纹。
// 先回读原单，只有新请求才按当前价格与权益版本复核。
func checkoutOperation(tx *gorm.DB, order *models.Order, ref string, expected int64, expectedBenefitID *uint) (models.WalletOperation, bool, error) {
	var benefitID uint
	if expectedBenefitID != nil {
		benefitID = *expectedBenefitID
	}
	op, fresh, err := operation(tx, order.UserID, "checkout", ref, []any{order.Provider, order.Kind, order.PlanID, order.Duration, expected, benefitID})
	if err == nil && !fresh {
		err = tx.Session(&gorm.Session{NewDB: true}).First(order, "order_no = ? AND user_id = ?", op.ResultIDs, order.UserID).Error
	}
	return op, fresh, err
}

func confirmedPlanQuote(tx *gorm.DB, planID uint, duration string, expected int64, expectedBenefitID *uint) (int64, models.Plan, models.PlanBenefitVersion, error) {
	var plan models.Plan
	q := tx.Session(&gorm.Session{NewDB: true})
	if sitecal.IsPostgres(q) {
		q = q.Clauses(clause.Locking{Strength: "SHARE"})
	}
	if err := q.First(&plan, "id = ?", planID).Error; err != nil {
		return 0, models.Plan{}, models.PlanBenefitVersion{}, err
	}
	if !plan.IsActive || plan.Code == models.PlanCodeFree {
		return 0, models.Plan{}, models.PlanBenefitVersion{}, ErrInvalidAmount
	}
	if plan.CurrentBenefitID == nil || *plan.CurrentBenefitID == 0 {
		return 0, models.Plan{}, models.PlanBenefitVersion{}, fmt.Errorf("%w: plan %d missing current_benefit_id", quota.ErrEntitlementIntegrity, plan.ID)
	}
	benefit, err := quota.LoadPlanBenefitVersion(tx, plan.ID, *plan.CurrentBenefitID)
	if err != nil {
		return 0, models.Plan{}, models.PlanBenefitVersion{}, err
	}
	amount, err := Quote(plan, duration)
	if err != nil || amount <= 0 || amount != expected {
		return 0, models.Plan{}, models.PlanBenefitVersion{}, ErrPriceChanged
	}
	if expectedBenefitID != nil && *expectedBenefitID > 0 && *expectedBenefitID != *plan.CurrentBenefitID {
		return 0, models.Plan{}, models.PlanBenefitVersion{}, ErrPriceChanged
	}
	return amount, plan, *benefit, nil
}

// PurchasePlan 使用站内余额。一笔业务只生成一张订单和一次时长变更。
func PurchasePlan(db *gorm.DB, userID, planID uint, duration, ref string, expected int64) (models.Order, error) {
	return PurchasePlanAt(db, userID, planID, duration, ref, expected, nil, time.Now())
}

// PurchasePlanAt 使用显式采样时刻与期望权益版本通过站内余额购入套餐并原子履约。
func PurchasePlanAt(db *gorm.DB, userID, planID uint, duration, ref string, expected int64, expectedBenefitID *uint, now time.Time) (models.Order, error) {
	if now.IsZero() {
		now = time.Now()
	}
	order := models.Order{UserID: userID, Kind: "plan", PlanID: planID, Duration: duration, Provider: models.PaymentProviderWallet}
	err := db.Transaction(func(tx *gorm.DB) error {
		if err := lockSpender(tx, userID); err != nil {
			return err
		}
		op, fresh, err := checkoutOperation(tx, &order, ref, expected, expectedBenefitID)
		if err != nil || !fresh {
			return err
		}
		amount, plan, benefit, err := confirmedPlanQuote(tx, planID, duration, expected, expectedBenefitID)
		if err != nil {
			return err
		}
		days := DurationDays(duration)
		if days <= 0 {
			return ErrInvalidAmount
		}
		no, err := NewOrderNo(tx)
		if err != nil {
			return err
		}
		nowUTC := now.UTC()
		benefitID := benefit.ID
		order.OrderNo = no
		order.AmountCents = amount
		order.BenefitID = &benefitID
		order.ConfirmedDurationDays = days
		order.DurationPolicy = models.DurationPolicyCalendarDays
		order.SaleConfigRev = plan.ConfigRev
		order.DisplayLabelAtSale = OrderSubject(plan, duration)
		order.Status = models.OrderStatusPaid
		order.PaidAt = &nowUTC
		order.ExpireAt = nowUTC
		op.Cents, op.ResultIDs = -amount, no
		session := tx.Session(&gorm.Session{NewDB: true})
		if err := session.Create(&order).Error; err != nil {
			return err
		}
		if err := session.Create(&op).Error; err != nil {
			return err
		}
		if err := post(tx, models.CreditLedger{UserID: userID, OperationID: op.ID, OrderID: order.ID, Reason: "plan_purchase", RefID: ref, DeltaCents: op.Cents, CreatedAt: nowUTC}); err != nil {
			return err
		}
		return applyFulfillment(tx, &order, nowUTC)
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

// SettleDeliveryInput 描述待核实交付扣款的结算参数。
// ExpectedUserID / ExpectedOriginalLedgerID 均为可选一致性护栏；核心归属与扣款真值始终由服务端按 OperationID 回查。
type SettleDeliveryInput struct {
	OperationID              uint
	ExpectedUserID           uint
	ExpectedOriginalLedgerID uint
	DueCents                 *int64
	ActorID                  *uint
	ActorKind                string
	Reason                   string
	Now                      time.Time
}

// SettleDeliveryResult 描述一次待核实交付结算的最终凭据摘要。
type SettleDeliveryResult struct {
	OperationID      uint      `json:"operation_id"`
	UserID           uint      `json:"user_id"`
	OriginalLedgerID uint      `json:"original_ledger_id"`
	Status           string    `json:"status"`
	DueCents         int64     `json:"due_cents"`
	RefundCents      int64     `json:"refund_cents"`
	RefundLedgerID   *uint     `json:"refund_ledger_id,omitempty"`
	ActorID          *uint     `json:"actor_id,omitempty"`
	ActorKind        string    `json:"actor_kind"`
	Reason           string    `json:"reason"`
	SettledAt        time.Time `json:"settled_at"`
	Idempotent       bool      `json:"idempotent"`
}

// SettleDeliveryWithEvidence 在严格锁序与唯一原扣款核验下执行待核实交付的一次性结算，
// 并同事务写入 wallet_delivery_settlements 不可变凭据（全交付无退款也留证，不写零金额资金行）。
func SettleDeliveryWithEvidence(db *gorm.DB, in SettleDeliveryInput) (*SettleDeliveryResult, error) {
	if in.DueCents == nil {
		return nil, ErrUnconfirmed
	}
	reason := strings.TrimSpace(in.Reason)
	if in.OperationID == 0 || *in.DueCents < 0 || len(reason) == 0 || len(reason) > 240 {
		return nil, ErrInvalidAmount
	}
	var actorID *uint
	if in.ActorID != nil && *in.ActorID > 0 {
		v := *in.ActorID
		actorID = &v
	}
	actorKind := strings.TrimSpace(in.ActorKind)
	if actorKind == "" {
		if actorID != nil {
			actorKind = SettlementActorRoot
		} else {
			actorKind = SettlementActorSystem
		}
	}
	switch actorKind {
	case SettlementActorRoot:
		if actorID == nil {
			return nil, ErrInvalidAmount
		}
	case SettlementActorSystem:
	default:
		return nil, ErrInvalidAmount
	}
	now := in.Now
	if now.IsZero() {
		now = time.Now()
	}
	nowUTC := now.UTC()

	var out *SettleDeliveryResult
	err := db.Transaction(func(tx *gorm.DB) error {
		// 1. 先按 OperationID 读取不可变归属，避免锁序倒置；非 delivery 或非负向扣款一律按不存在拒绝。
		var owner models.WalletOperation
		if err := tx.Session(&gorm.Session{NewDB: true}).
			Select("id", "user_id", "kind", "cents").
			First(&owner, "id = ?", in.OperationID).Error; err != nil {
			return err
		}
		if owner.Kind != "delivery" || owner.Cents >= 0 {
			return gorm.ErrRecordNotFound
		}
		if in.ExpectedUserID > 0 && owner.UserID != in.ExpectedUserID {
			return gorm.ErrRecordNotFound
		}

		// 2. 固定锁序：先锁用户账号（quota.BilledUser），再锁 wallet_operations(id)。
		if _, err := quota.BilledUser(tx, owner.UserID); err != nil {
			return err
		}
		var op models.WalletOperation
		opQ := tx.Session(&gorm.Session{NewDB: true})
		if sitecal.IsPostgres(opQ) {
			opQ = opQ.Clauses(clause.Locking{Strength: "UPDATE"})
		}
		if err := opQ.First(&op, "id = ? AND user_id = ? AND kind = ?", owner.ID, owner.UserID, "delivery").Error; err != nil {
			return err
		}
		if op.Cents >= 0 {
			return gorm.ErrRecordNotFound
		}

		// 3. 核验唯一原始扣款流水：同 operation_id 下仅允许恰好 1 条 delivery 流水且与操作真值完全一致，防断链、篡改或多笔不一致。
		var origLedgers []models.CreditLedger
		if err := tx.Session(&gorm.Session{NewDB: true}).
			Where("operation_id = ? AND reason = ?", op.ID, "delivery").
			Order("id ASC").
			Limit(2).
			Find(&origLedgers).Error; err != nil {
			return err
		}
		if len(origLedgers) != 1 {
			return ErrReplayConflict
		}
		orig := origLedgers[0]
		if orig.UserID != op.UserID || orig.RefID != op.Ref || orig.DeltaCents != op.Cents {
			return ErrReplayConflict
		}
		if in.ExpectedOriginalLedgerID > 0 && orig.ID != in.ExpectedOriginalLedgerID {
			return ErrReplayConflict
		}

		// 4. 核对最终应收与 partial 规则。
		debit := -op.Cents
		due := *in.DueCents
		refund := debit - due
		if refund < 0 || (op.Mode != "partial" && due != 0 && refund != 0) {
			return ErrInvalidAmount
		}

		// 5. 幂等重放与冲突拦截：已结算时只读首笔凭据，绝不覆写执行者/原因，也绝不二次退款。
		if op.Status != statusPending {
			var existing models.WalletDeliverySettlement
			evRes := tx.Session(&gorm.Session{NewDB: true}).
				Where("operation_id = ?", op.ID).
				Limit(1).
				Find(&existing)
			if evRes.Error != nil {
				return evRes.Error
			}
			settledDue := debit - op.RefundedCents
			if evRes.RowsAffected > 0 {
				settledDue = existing.DueCents
			}
			if due != settledDue {
				return ErrReplayConflict
			}
			if evRes.RowsAffected > 0 {
				out = &SettleDeliveryResult{
					OperationID:      op.ID,
					UserID:           op.UserID,
					OriginalLedgerID: existing.OriginalLedgerID,
					Status:           op.Status,
					DueCents:         existing.DueCents,
					RefundCents:      existing.RefundCents,
					RefundLedgerID:   existing.RefundLedgerID,
					ActorID:          existing.ActorID,
					ActorKind:        existing.ActorKind,
					Reason:           existing.Reason,
					SettledAt:        existing.SettledAt,
					Idempotent:       true,
				}
				return nil
			}
			var refundLedgerID *uint
			if op.RefundedCents > 0 {
				var rLedger models.CreditLedger
				if rRes := tx.Session(&gorm.Session{NewDB: true}).
					Select("id").
					Where("operation_id = ? AND user_id = ? AND reason = ?", op.ID, op.UserID, "refund").
					Limit(1).
					Find(&rLedger); rRes.Error == nil && rRes.RowsAffected > 0 {
					rid := rLedger.ID
					refundLedgerID = &rid
				}
			}
			out = &SettleDeliveryResult{
				OperationID:      op.ID,
				UserID:           op.UserID,
				OriginalLedgerID: orig.ID,
				Status:           op.Status,
				DueCents:         settledDue,
				RefundCents:      op.RefundedCents,
				RefundLedgerID:   refundLedgerID,
				ActorKind:        SettlementActorSystem,
				SettledAt:        op.UpdatedAt,
				Idempotent:       true,
			}
			return nil
		}

		// 6. 条件更新 pending -> delivered | refunded。
		status := statusDelivered
		if refund > 0 {
			status = "refunded"
		}
		res := tx.Session(&gorm.Session{NewDB: true}).Model(&op).
			Where("status = ? AND refunded_cents = 0", statusPending).
			Updates(map[string]any{
				"status":         status,
				"refunded_cents": refund,
				"updated_at":     nowUTC,
			})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected != 1 {
			return ErrReplayConflict
		}

		// 7. 仅当 refund > 0 时另写正向 refund 资金流水；全额交付（refund == 0）绝不生成零金额流水行。
		var refundLedgerID *uint
		if refund > 0 {
			var actorVal uint
			if actorID != nil {
				actorVal = *actorID
			}
			refundRow := models.CreditLedger{
				UserID:      op.UserID,
				Reason:      "refund",
				RefID:       strconv.FormatUint(uint64(op.ID), 10),
				OperationID: op.ID,
				ActorID:     actorVal,
				Note:        reason,
				DeltaCents:  refund,
				CreatedAt:   nowUTC,
			}
			if err := postEntry(tx, &refundRow); err != nil {
				if isUniqueConstraintError(err) {
					return ErrReplayConflict
				}
				return err
			}
			rid := refundRow.ID
			refundLedgerID = &rid
		}

		// 8. 同事务写入不可变结算凭据（全交付与部分/全额退款均写）。
		evidence := models.WalletDeliverySettlement{
			OperationID:      op.ID,
			UserID:           op.UserID,
			OriginalLedgerID: orig.ID,
			DueCents:         due,
			RefundCents:      refund,
			RefundLedgerID:   refundLedgerID,
			ActorID:          actorID,
			ActorKind:        actorKind,
			Reason:           reason,
			SettledAt:        nowUTC,
		}
		if err := tx.Session(&gorm.Session{NewDB: true}).Create(&evidence).Error; err != nil {
			if isUniqueConstraintError(err) {
				return ErrReplayConflict
			}
			return err
		}

		out = &SettleDeliveryResult{
			OperationID:      op.ID,
			UserID:           op.UserID,
			OriginalLedgerID: orig.ID,
			Status:           status,
			DueCents:         due,
			RefundCents:      refund,
			RefundLedgerID:   refundLedgerID,
			ActorID:          actorID,
			ActorKind:        actorKind,
			Reason:           reason,
			SettledAt:        nowUTC,
			Idempotent:       false,
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// SettleDelivery 仅在服务端确认交付结果后结算，nil 表示仍待核实。自动和人工共用一次结算。
func SettleDelivery(db *gorm.DB, userID, operationID uint, due *int64, actorID uint, reason string) error {
	var actorPtr *uint
	actorKind := SettlementActorSystem
	if actorID > 0 {
		v := actorID
		actorPtr = &v
		actorKind = SettlementActorRoot
	}
	_, err := SettleDeliveryWithEvidence(db, SettleDeliveryInput{
		OperationID:    operationID,
		ExpectedUserID: userID,
		DueCents:       due,
		ActorID:        actorPtr,
		ActorKind:      actorKind,
		Reason:         reason,
	})
	return err
}

func isUniqueConstraintError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, gorm.ErrDuplicatedKey) {
		return true
	}
	text := strings.ToLower(err.Error())
	return strings.Contains(text, "23505") ||
		strings.Contains(text, "unique constraint") ||
		strings.Contains(text, "duplicate key")
}
