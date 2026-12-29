package models

import "time"

const (
	PoolMembershipNone      = "none"
	PoolMembershipIn        = "in"
	PoolMembershipSuspended = "suspended"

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
	DonatePrizeAPICalls    = "api_calls"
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

// DonateAccount 按账号累计有合格供给的时长。GrowingSince 也可以是下一次满期的未来时刻。
type DonateAccount struct {
	UserID         uint       `gorm:"primaryKey;autoIncrement:false" json:"-"`
	NaturalNanos   int64      `gorm:"not null" json:"-"`
	GrowingSince   *time.Time `json:"-"`
	BonusDays      int64      `gorm:"not null" json:"bonus_days"`
	DrawsAvailable int64      `gorm:"not null" json:"draws_available"`
}

// DonateViolation 一次入池至多一条，解除保留操作者和原到期时间。
type DonateViolation struct {
	ID         uint       `gorm:"primaryKey" json:"id"`
	UserID     uint       `gorm:"index:idx_donate_credit,priority:1;not null" json:"-"`
	LedgerID   uint       `gorm:"uniqueIndex;not null" json:"ledger_id"`
	Reason     string     `gorm:"size:32;not null" json:"reason"`
	CreatedAt  time.Time  `json:"created_at"`
	ExpiresAt  time.Time  `gorm:"index:idx_donate_credit,priority:2;not null" json:"expires_at"`
	ReleasedAt *time.Time `json:"released_at,omitempty"`
	ReleasedBy *uint      `json:"-"`
}

// DonateDomainLedger 记录入池约定。域名用规范化名称独立保存，离池或换人不丢失一次性资格。
type DonateDomainLedger struct {
	ID             uint       `gorm:"primaryKey" json:"id"`
	UserID         uint       `gorm:"index;not null" json:"user_id"`
	Domain         string     `gorm:"size:255;index;not null" json:"domain"`
	DomainID       *uint      `gorm:"index" json:"domain_id,omitempty"`
	Stage          string     `gorm:"size:40;not null" json:"stage"`
	FactorBPS      int64      `gorm:"not null" json:"factor_bps"`
	RewardEligible bool       `gorm:"not null" json:"reward_eligible"`
	RewardCents    int64      `gorm:"not null" json:"reward_cents"`
	RewardAPICalls int64      `gorm:"not null" json:"reward_api_calls"`
	RewardDraws    int64      `gorm:"not null" json:"reward_draws"`
	MinStayDays    int        `gorm:"not null" json:"min_stay_days"`
	CommitmentDays int        `gorm:"not null" json:"commitment_days"`
	RepairDays     int        `gorm:"not null" json:"repair_days"`
	ViolationDays  int        `gorm:"not null" json:"violation_days"`
	EligibleFrom   time.Time  `gorm:"index" json:"eligible_from"`
	CommitUntil    *time.Time `json:"commit_until,omitempty"`
	QualifiedAt    *time.Time `json:"qualified_at,omitempty"`
	GrantedAt      *time.Time `json:"granted_at,omitempty"`
	SuspendedAt    *time.Time `json:"suspended_at,omitempty"`
	PausedAt       *time.Time `json:"paused_at,omitempty"`
	RepairUntil    *time.Time `json:"repair_until,omitempty"`
	Status         string     `gorm:"size:20;index;not null" json:"status"`
	ExitedAt       *time.Time `json:"exited_at,omitempty"`
	CreatedAt      time.Time  `json:"created_at"`
}

func (DonateDomainLedger) TableName() string { return "donate_domain_ledgers" }

// DonateDomainDraw 是一次抽奖记录。payload 不含密钥。
type DonateDomainDraw struct {
	ID           uint      `gorm:"primaryKey" json:"id"`
	UserID       uint      `gorm:"index;not null" json:"user_id"`
	RequestID    *string   `gorm:"size:64" json:"request_id,omitempty"`
	PoolRevision int64     `gorm:"not null;default:0" json:"pool_revision,omitempty"`
	Stage        string    `gorm:"size:40;not null" json:"stage"`
	PrizeID      string    `gorm:"size:80;not null" json:"prize_id"`
	PrizeKind    string    `gorm:"size:40;not null" json:"prize_kind"`
	PlanID       *uint     `json:"plan_id,omitempty"`
	BenefitID    *uint     `json:"benefit_id,omitempty"`
	DurationDays int64     `gorm:"not null;default:0" json:"duration_days,omitempty"`
	PayloadJSON  string    `gorm:"type:text" json:"payload_json,omitempty"`
	Granted      bool      `gorm:"not null;default:false" json:"granted"`
	CreatedAt    time.Time `json:"created_at"`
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
	Revision       int64     `gorm:"not null;default:1" json:"-"`
	ID             uint      `gorm:"primaryKey" json:"id"`
	MinStayDays    int       `gorm:"not null;default:7" json:"min_stay_days"`
	CommitmentDays int       `gorm:"not null;default:30" json:"commitment_days"`
	RepairDays     int       `gorm:"not null;default:7" json:"repair_days"`
	ViolationDays  int       `gorm:"not null;default:90" json:"violation_days"`
	ExitLimit      int       `gorm:"not null;default:3" json:"exit_limit"`
	MachineJSON    string    `gorm:"type:text" json:"machine_json"`
	CreatedAt      time.Time `json:"created_at"`
	UpdatedAt      time.Time `json:"updated_at"`
}

func (DonateRewardSettings) TableName() string { return "donate_reward_settings" }
