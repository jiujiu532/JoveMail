package models

import "time"

const (
	PoolMembershipNone = "none"
	PoolMembershipIn   = "in"

	PoolOriginSite = "site"
	PoolOriginUser = "user"

	DonateStageJunior = "junior"
	DonateStageMiddle = "middle"
	DonateStageSenior = "senior"

	DonateLedgerActive      = "active"
	DonateLedgerExitedMX    = "exited_mx"
	DonateLedgerExitedAdmin = "exited_admin"
	DonateLedgerExitedUser  = "exited_user"

	DonatePrizeEmpty       = "empty"
	DonatePrizeBalance     = "balance"
	DonatePrizeQuotaDelta  = "quota_delta"
	DonatePrizePlan        = "plan"
	DonatePrizeRedraw      = "redraw"
	DonatePrizeGrowthBoost = "growth_boost"

	DonateRewardKindBalance    = "balance"
	DonateRewardKindQuotaDelta = "quota_delta"
	DonateRewardKindPlan       = "plan"
	DonateRewardKindMeta       = "meta"

	DonateWipeReasonMX        = "mx"
	DonateWipeReasonAdmin     = "admin"
	DonateWipeReasonUserLeave = "user_leave"
)

// DonateDomainLedger 是一次进池一行的成长账本。出池后行保留，域名字符串不 FK Domain。
type DonateDomainLedger struct {
	ID               uint       `gorm:"primaryKey" json:"id"`
	UserID           uint       `gorm:"index;not null" json:"user_id"`
	Domain           string     `gorm:"size:255;index;not null" json:"domain"`
	DomainID         *uint      `json:"domain_id,omitempty"`
	Stage            string     `gorm:"size:20;not null" json:"stage"`
	GrowthDays       int        `gorm:"not null;default:0" json:"growth_days"`
	LastAccountedDay string     `gorm:"size:10;not null;default:''" json:"last_accounted_day"`
	EligibleFrom     time.Time  `json:"eligible_from"`
	DrawsAvailable   int        `gorm:"not null;default:0" json:"draws_available"`
	Status           string     `gorm:"size:20;index;not null" json:"status"`
	ExitedAt         *time.Time `json:"exited_at,omitempty"`
	CreatedAt        time.Time  `json:"created_at"`
}

func (DonateDomainLedger) TableName() string { return "donate_domain_ledgers" }

// DonateDomainDraw 是一次抽奖记录。payload 不含密钥。
type DonateDomainDraw struct {
	ID          uint      `gorm:"primaryKey" json:"id"`
	LedgerID    uint      `gorm:"index;not null" json:"ledger_id"`
	UserID      uint      `gorm:"index;not null" json:"user_id"`
	Stage       string    `gorm:"size:20;not null" json:"stage"`
	PrizeID     string    `gorm:"size:80;not null" json:"prize_id"`
	PrizeKind   string    `gorm:"size:40;not null" json:"prize_kind"`
	PayloadJSON string    `gorm:"type:text" json:"payload_json,omitempty"`
	Granted     bool      `gorm:"not null;default:false" json:"granted"`
	CreatedAt   time.Time `json:"created_at"`
}

func (DonateDomainDraw) TableName() string { return "donate_domain_draws" }

// DonateRewardGrant 是已发奖品。出池 / 再捐 / 解封都禁止删除。
type DonateRewardGrant struct {
	ID        uint       `gorm:"primaryKey" json:"id"`
	UserID    uint       `gorm:"index;not null" json:"user_id"`
	DrawID    uint       `gorm:"index;not null" json:"draw_id"`
	Kind      string     `gorm:"size:40;not null" json:"kind"`
	Dimension string     `gorm:"size:60" json:"dimension,omitempty"`
	Delta     int64      `json:"delta,omitempty"`
	PlanID    *uint      `json:"plan_id,omitempty"`
	PlanDays  int        `json:"plan_days,omitempty"`
	ExpiresAt *time.Time `json:"expires_at,omitempty"`
	CreatedAt time.Time  `json:"created_at"`
}

func (DonateRewardGrant) TableName() string { return "donate_reward_grants" }

// DonateRewardSettings 是老虎机配置单例（ID=1）。
type DonateRewardSettings struct {
	ID          uint      `gorm:"primaryKey" json:"id"`
	MinStayDays int       `gorm:"not null;default:7" json:"min_stay_days"`
	ExitLimit   int       `gorm:"not null;default:3" json:"exit_limit"`
	MachineJSON string    `gorm:"type:text" json:"machine_json"`
	CreatedAt   time.Time `json:"created_at"`
	UpdatedAt   time.Time `json:"updated_at"`
}

func (DonateRewardSettings) TableName() string { return "donate_reward_settings" }
