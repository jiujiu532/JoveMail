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
	ID              uint      `gorm:"primaryKey" json:"id"`
	EpayGatewayURL  string    `gorm:"type:text" json:"epay_gateway_url"`
	EpayPID         string    `gorm:"size:120" json:"epay_pid"`
	EpayKey         string    `gorm:"type:text" json:"-"`
	EpayChannel     string    `gorm:"size:40;not null;default:alipay" json:"epay_channel"`
	ManualClaimNote string    `gorm:"type:text" json:"manual_claim_note"`
	CreatedAt       time.Time `json:"created_at"`
	UpdatedAt       time.Time `json:"updated_at"`
}

// Plan 是套餐定义表：定价（int64 分）+ 配额维度快照（QuotaJSON）。
// 金额单位一律为分；QuotaJSON 由 internal/quota 按维度白名单解析。
// Tagline / Featured 只影响公开定价卡展示，不参与结账。
type Plan struct {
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
// paid 为终态（首版无退款流）。账务行不设 FK 级联，用户删除不影响审计流水。
type Order struct {
	ID              uint       `gorm:"primaryKey" json:"id"`
	OrderNo         string     `gorm:"size:64;uniqueIndex;not null" json:"order_no"`
	UserID          uint       `gorm:"index" json:"user_id"`
	PlanID          uint       `json:"plan_id"`
	Duration        string     `gorm:"size:20" json:"duration"`
	AmountCents     int64      `json:"amount_cents"`
	Status          string     `gorm:"size:20;index;default:pending" json:"status"`
	Provider        string     `gorm:"size:30" json:"provider"`
	ProviderTradeNo string     `gorm:"size:120;index" json:"provider_trade_no"`
	PaidAt          *time.Time `json:"paid_at,omitempty"`
	ExpireAt        time.Time  `json:"expire_at"`
	MetaJSON        string     `gorm:"type:text" json:"meta_json,omitempty"`
	CreatedAt       time.Time  `json:"created_at"`
	UpdatedAt       time.Time  `json:"updated_at"`
}

// CreditLedger 是余额流水：余额 = SUM(delta_cents)，不存余额列。
// (user_id, reason, ref_id) 唯一索引防止回调重放重复入账。
type CreditLedger struct {
	ID         uint      `gorm:"primaryKey" json:"id"`
	UserID     uint      `gorm:"uniqueIndex:idx_credit_user_reason_ref,priority:1" json:"user_id"`
	DeltaCents int64     `json:"delta_cents"`
	Reason     string    `gorm:"size:60;uniqueIndex:idx_credit_user_reason_ref,priority:2" json:"reason"`
	RefID      string    `gorm:"size:64;uniqueIndex:idx_credit_user_reason_ref,priority:3" json:"ref_id"`
	CreatedAt  time.Time `json:"created_at"`
}
