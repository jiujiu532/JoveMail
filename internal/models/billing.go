package models

import "time"

const (
	PlanCodeFree = "free"
	PlanCodePlus = "plus"
	PlanCodePro  = "pro"
	PlanCodeMax  = "max"

	OrderDurationMonthly   = "monthly"
	OrderDurationQuarterly = "quarterly"
	OrderDurationYearly    = "yearly"

	EpayChannelAlipay = "alipay"
	EpayChannelWepay  = "wepay"

	OrderStatusPending      = "pending"
	OrderStatusPaid         = "paid"
	OrderStatusExpired      = "expired"
	OrderStatusCancelled    = "cancelled"
	OrderStatusManualReview = "manual_review"

	PaymentProviderWallet = "wallet"
	PaymentProviderEpay   = "epay"
	PaymentProviderEpusdt = "epusdt"
	PaymentProviderManual = "manual"

	CreditReasonOrderPaid    = "order_paid"
	CreditReasonManualAdjust = "manual_adjust"
	CreditReasonCdkRedeem    = "cdk_redeem"
	CreditReasonDonateReward = "donate_reward"
)

// SystemBillingSettings 是计费通道单例配置（ID=1）。
// EpayKey 为 AES-GCM 密文（json:"-"），与 LoginSettings.TurnstileSecretKey 同款处理。
type SystemBillingSettings struct {
	OutlookUnitCents int64     `gorm:"not null;default:0" json:"outlook_unit_cents"`
	DomainUnitCents  int64     `gorm:"not null;default:0" json:"domain_unit_cents"`
	APIPackCents     int64     `gorm:"not null;default:0" json:"api_pack_cents"`
	APIPackCalls     int64     `gorm:"not null;default:0" json:"api_pack_calls"`
	TopupCents       int64     `gorm:"not null;default:0" json:"topup_cents"`
	ID               uint      `gorm:"primaryKey" json:"id"`
	EpayGatewayURL   string    `gorm:"type:text" json:"epay_gateway_url"`
	EpayPID          string    `gorm:"size:120" json:"epay_pid"`
	EpayKey          string    `gorm:"type:text" json:"-"`
	EpayChannel      string    `gorm:"size:40;not null;default:alipay" json:"epay_channel"`
	ManualClaimNote  string    `gorm:"type:text" json:"manual_claim_note"`
	PricingRev       int64     `gorm:"not null;default:1" json:"-"`
	PaymentRev       int64     `gorm:"not null;default:1" json:"-"`
	CreatedAt        time.Time `json:"created_at"`
	UpdatedAt        time.Time `json:"updated_at"`
}

// Plan 是套餐定义表：定价（int64 分）+ 配额维度快照（QuotaJSON）。
// 金额单位一律为分；QuotaJSON 由 internal/quota 按维度白名单解析。
// Tagline / Featured 只影响公开定价卡展示，不参与结账。
type Plan struct {
	RentalDiscountBPS   int64     `gorm:"not null;default:0" json:"rental_discount_bps"`
	Tier                int       `gorm:"not null;default:0" json:"tier"`
	DomainFreeMonthly   int64     `gorm:"not null;default:0" json:"domain_free_monthly"`
	ID                  uint      `gorm:"primaryKey" json:"id"`
	Code                string    `gorm:"size:40;uniqueIndex;not null" json:"code"`
	Name                string    `gorm:"size:80" json:"name"`
	Tagline             string    `gorm:"size:160" json:"tagline"`
	SortOrder           int       `json:"sort_order"`
	IsActive            bool      `gorm:"default:true" json:"is_active"`
	Featured            bool      `gorm:"default:false" json:"featured"`
	Listed              bool      `gorm:"default:true" json:"listed"`
	PriceMonthlyCents   int64     `json:"price_monthly_cents"`
	PriceQuarterlyCents int64     `json:"price_quarterly_cents"`
	PriceYearlyCents    int64     `json:"price_yearly_cents"`
	QuotaJSON           string    `gorm:"type:text" json:"quota_json"`
	DurationDays        int64     `json:"duration_days"`
	ConfigRev           int64     `gorm:"not null;default:1" json:"-"`
	CurrentBenefitID    *uint     `gorm:"index" json:"current_benefit_id,omitempty"`
	CreatedAt           time.Time `json:"created_at"`
	UpdatedAt           time.Time `json:"updated_at"`
}

// UserQuotaOverride 是 admin 对单个用户单维度的临时提额/限额覆盖。
type UserQuotaOverride struct {
	ID        uint       `gorm:"primaryKey" json:"id"`
	UserID    uint       `gorm:"uniqueIndex:idx_uqo_user_dim,priority:1" json:"user_id"`
	Dimension string     `gorm:"size:60;uniqueIndex:idx_uqo_user_dim,priority:2" json:"dimension"`
	Limit     int64      `gorm:"column:quota_limit" json:"limit"`
	ExpiresAt *time.Time `json:"expires_at,omitempty"`
	Note      string     `json:"note"`
	CreatedAt time.Time  `json:"created_at"`
	UpdatedAt time.Time  `json:"updated_at"`
}

// Order 是购买订单：金额服务端计算，客户端永不可传。
// 状态机 pending → paid | expired | cancelled；人工通道经 manual_review；
// paid 不回写，退款独立记账。账务行不设 FK 级联，用户删除不影响审计流水。
type Order struct {
	Kind                  string     `gorm:"size:24;not null;default:plan" json:"kind"`
	LastCheckedAt         *time.Time `gorm:"index" json:"-"`
	ID                    uint       `gorm:"primaryKey" json:"id"`
	OrderNo               string     `gorm:"size:64;uniqueIndex;not null" json:"order_no"`
	UserID                uint       `gorm:"index" json:"user_id"`
	PlanID                uint       `json:"plan_id"`
	BenefitID             *uint      `gorm:"index" json:"benefit_id,omitempty"`
	ConfirmedDurationDays int64      `gorm:"not null;default:0" json:"confirmed_duration_days,omitempty"`
	DurationPolicy        string     `gorm:"size:32;not null;default:''" json:"duration_policy,omitempty"`
	SaleConfigRev         int64      `gorm:"not null;default:0" json:"sale_config_rev,omitempty"`
	DisplayLabelAtSale    string     `gorm:"size:160;not null;default:''" json:"display_label_at_sale,omitempty"`
	Duration              string     `gorm:"size:20" json:"duration"`
	AmountCents           int64      `json:"amount_cents"`
	Status                string     `gorm:"size:20;index;default:pending" json:"status"`
	Provider              string     `gorm:"size:30" json:"provider"`
	ProviderTradeNo       string     `gorm:"size:120;index" json:"provider_trade_no"`
	PaidAt                *time.Time `json:"paid_at,omitempty"`
	ExpireAt              time.Time  `json:"expire_at"`
	MetaJSON              string     `gorm:"type:text" json:"meta_json,omitempty"`
	CreatedAt             time.Time  `json:"created_at"`
	UpdatedAt             time.Time  `json:"updated_at"`
}

// CreditLedger 按分和调用次数独立累加。order_paid 仅为履约凭据，不可消费。
// (user_id, reason, ref_id) 唯一索引防止回调重放重复入账。
type CreditLedger struct {
	OrderID     uint      `gorm:"index;not null;default:0" json:"order_id,omitempty"`
	DeltaCalls  int64     `gorm:"not null;default:0" json:"delta_calls"`
	APIKeyID    uint      `gorm:"index;not null;default:0" json:"api_key_id,omitempty"`
	OperationID uint      `gorm:"index;not null;default:0" json:"operation_id,omitempty"`
	ActorID     uint      `json:"actor_id,omitempty"`
	Note        string    `gorm:"size:240" json:"note,omitempty"`
	ID          uint      `gorm:"primaryKey;index:idx_credit_user_reason_id,priority:3;index:idx_credit_user_reason_created_id,priority:4" json:"id"`
	UserID      uint      `gorm:"uniqueIndex:idx_credit_user_reason_ref,priority:1;index:idx_credit_user_reason_id,priority:1;index:idx_credit_user_reason_created_id,priority:1" json:"user_id"`
	DeltaCents  int64     `json:"delta_cents"`
	Reason      string    `gorm:"size:60;uniqueIndex:idx_credit_user_reason_ref,priority:2;index:idx_credit_user_reason_id,priority:2;index:idx_credit_user_reason_created_id,priority:2" json:"reason"`
	RefID       string    `gorm:"size:64;uniqueIndex:idx_credit_user_reason_ref,priority:3" json:"ref_id"`
	CreatedAt   time.Time `gorm:"index:idx_credit_user_reason_created_id,priority:3" json:"created_at"`
}

// WalletDeliverySettlement 记录每笔待核实交付扣款（wallet_operations.kind=delivery）的最终结算凭据。
// 全额交付无退款时也写入凭据而不生成零金额资金流水，并通过 operation_id 唯一索引防止二次结算。
type WalletDeliverySettlement struct {
	ID               uint      `gorm:"primaryKey" json:"id"`
	OperationID      uint      `gorm:"not null;uniqueIndex:idx_wallet_delivery_settlements_operation" json:"operation_id"`
	UserID           uint      `gorm:"index:idx_wallet_delivery_settlements_user;not null" json:"user_id"`
	OriginalLedgerID uint      `gorm:"index:idx_wallet_delivery_settlements_ledger;not null" json:"original_ledger_id"`
	DueCents         int64     `gorm:"not null" json:"due_cents"`
	RefundCents      int64     `gorm:"not null" json:"refund_cents"`
	RefundLedgerID   *uint     `json:"refund_ledger_id,omitempty"`
	ActorID          *uint     `json:"actor_id,omitempty"`
	ActorKind        string    `gorm:"size:16;not null" json:"actor_kind"`
	Reason           string    `gorm:"size:240;not null" json:"reason"`
	SettledAt        time.Time `gorm:"not null" json:"settled_at"`
}

func (WalletDeliverySettlement) TableName() string { return "wallet_delivery_settlements" }
