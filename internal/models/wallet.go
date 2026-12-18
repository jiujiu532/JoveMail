package models

import "time"

// APIKeyBilling 只表示账号本人对本把 Key 的消费授权。零值不授权扣款。
type APIKeyBilling struct {
	ExchangeUsedTodayCents int64 `gorm:"-" json:"exchange_used_today_cents"`
	ExchangeUsedMonthCents int64 `gorm:"-" json:"exchange_used_month_cents"`
	ExchangeBudgetLow      bool  `gorm:"-" json:"exchange_budget_low"`
	AllowAPIWallet         bool  `gorm:"not null;default:false" json:"allow_api_wallet"`
	AutoExchange           bool  `gorm:"not null;default:false" json:"auto_exchange"`
	ExchangeDailyCents     int64 `gorm:"not null;default:0" json:"exchange_daily_cents"`
	ExchangeMonthlyCents   int64 `gorm:"not null;default:0" json:"exchange_monthly_cents"`
	AllowMailboxSpend      bool  `gorm:"not null;default:false" json:"allow_mailbox_spend"`
}

// WalletOperation 保留业务幂等键与实际结算依据。购箱只存实体编号，回查必须再次校验归属。
type WalletOperation struct {
	ID            uint   `gorm:"primaryKey"`
	UserID        uint   `gorm:"not null;uniqueIndex:idx_wallet_request;index:idx_wallet_month"`
	Kind          string `gorm:"size:32;not null;uniqueIndex:idx_wallet_request;index:idx_wallet_month"`
	Ref           string `gorm:"size:64;not null;uniqueIndex:idx_wallet_request"`
	Fingerprint   string `gorm:"size:64;not null"`
	Cents         int64  `gorm:"not null"`
	Calls         int64  `gorm:"not null"`
	MonthKey      string `gorm:"size:7;index:idx_wallet_month"`
	Mode          string `gorm:"size:16"`
	Quantity      int64
	UnitCents     int64
	Covered       int64
	PaidUnits     int64
	ResultIDs     string `gorm:"type:text"`
	Status        string `gorm:"size:24;not null"`
	RefundedCents int64  `gorm:"not null;default:0"`
	CreatedAt     time.Time
	UpdatedAt     time.Time
}

// APICallHold 只占用可用份额，不改实扣余额、用量或预算。结果未知时保留待核对。
type APICallHold struct {
	ID        string `gorm:"size:36;primaryKey"`
	UserID    uint   `gorm:"index;not null"`
	APIKeyID  uint   `gorm:"index;not null"`
	Source    string `gorm:"size:20;not null"`
	Cents     int64
	Calls     int64
	Path      string `gorm:"size:500"`
	Method    string `gorm:"size:20"`
	CreatedAt time.Time
}
