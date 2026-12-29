package models

import "time"

const (
	CDKTypeBalance = "balance"
	CDKTypePlan    = "plan"
	CDKTypeAddon   = "addon"

	CDKStatusActive = "active"
	CDKStatusVoid   = "void"
)

// CDK 是兑换码主表。明文只在生成当下返回一次，库内只存 hash 与 24 字前缀。
type CDK struct {
	ID          uint       `gorm:"primaryKey" json:"id"`
	CodeHash    string     `gorm:"not null" json:"-"`
	CodePrefix  string     `gorm:"uniqueIndex;size:24;not null" json:"code_prefix"`
	CodeType    string     `gorm:"size:20;not null" json:"code_type"`
	PayloadJSON string     `gorm:"type:text" json:"payload_json,omitempty"`
	IssueSpecID *uint      `gorm:"index" json:"issue_spec_id,omitempty"`
	BenefitID   *uint      `gorm:"index" json:"benefit_id,omitempty"`
	Status      string     `gorm:"size:20;not null;default:active" json:"status"`
	RedeemCount int        `gorm:"not null;default:0" json:"redeem_count"`
	MaxUses     int        `gorm:"not null" json:"max_uses"`
	ExpiresAt   *time.Time `json:"expires_at,omitempty"`
	Batch       string     `gorm:"size:80" json:"batch,omitempty"`
	CreatedBy   *uint      `json:"created_by,omitempty"`
	CreatedAt   time.Time  `json:"created_at"`
	UpdatedAt   time.Time  `json:"updated_at"`
}

func (CDK) TableName() string { return "cdks" }

// CDKRedemption 是用户兑换流水。(cdk_id, user_id) 唯一，同一用户同一码只能兑一次。
type CDKRedemption struct {
	ID         uint      `gorm:"primaryKey" json:"id"`
	CDKID      uint      `gorm:"uniqueIndex:idx_cdk_redemptions_cdk_user,priority:1;not null" json:"cdk_id"`
	UserID     uint      `gorm:"uniqueIndex:idx_cdk_redemptions_cdk_user,priority:2;index;not null" json:"user_id"`
	CodePrefix string    `gorm:"size:24;not null" json:"code_prefix"`
	CodeType   string    `gorm:"size:20;not null" json:"code_type"`
	CreatedAt  time.Time `json:"created_at"`
}

func (CDKRedemption) TableName() string { return "cdk_redemptions" }

// UserPlanGrant 是 CDK 套餐权益（不是支付单槽 users.plan_id）。同档不并行两行。
type UserPlanGrant struct {
	ID        uint       `gorm:"primaryKey" json:"id"`
	UserID    uint       `gorm:"uniqueIndex:idx_user_plan_grants_user_plan,priority:1;not null" json:"user_id"`
	PlanID    uint       `gorm:"uniqueIndex:idx_user_plan_grants_user_plan,priority:2;not null" json:"plan_id"`
	ExpiresAt *time.Time `json:"expires_at,omitempty"`
	CDKID     *uint      `json:"cdk_id,omitempty"`
	CreatedAt time.Time  `json:"created_at"`
	UpdatedAt time.Time  `json:"updated_at"`
}

func (UserPlanGrant) TableName() string { return "user_plan_grants" }

// UserAddonGrant 是 CDK 加油包。允许多行同维相加，禁止 (user_id, dimension) 唯一。
type UserAddonGrant struct {
	ID        uint      `gorm:"primaryKey" json:"id"`
	UserID    uint      `gorm:"index;not null" json:"user_id"`
	Dimension string    `gorm:"size:60;not null" json:"dimension"`
	Extra     int64     `gorm:"not null" json:"extra"`
	ExpiresAt time.Time `gorm:"not null" json:"expires_at"`
	CDKID     *uint     `json:"cdk_id,omitempty"`
	CreatedAt time.Time `json:"created_at"`
}

func (UserAddonGrant) TableName() string { return "user_addon_grants" }
