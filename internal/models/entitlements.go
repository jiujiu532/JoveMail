package models

import "time"

const (
	// PlanBenefitSchemaVersionV1 是不可变套餐权益版本的当前结构版本号。
	PlanBenefitSchemaVersionV1 = 1

	// 会员权益来源枚举（四类来源独立记账、互不覆盖）。
	EntitlementSourceOrder          = "order"
	EntitlementSourceCDKRedemption  = "cdk_redemption"
	EntitlementSourceDonationDraw   = "donation_draw"
	EntitlementSourceRootAssignment = "root_assignment"

	// 会员权益期限类型。
	EntitlementTermFinite    = "finite"
	EntitlementTermPermanent = "permanent"

	// 会员权益承诺时长计算策略（写入来源账本不可变，供排期与撤销重算复现）。
	DurationPolicyCalendarDays    = "calendar_days"
	DurationPolicyAbsoluteSeconds = "absolute_seconds"
	DurationPolicyPermanent       = "permanent"

	// 会员来源落地效果标记（事实记录，不代表当前是否生效）。
	EntitlementEffectScheduled              = "scheduled"
	EntitlementEffectPermanentBase          = "permanent_base"
	EntitlementEffectNoopCoveredByPermanent = "noop_covered_by_permanent"

	// 排期通道：base 为永久底座（可多笔留存，按最早有效优先），timed 为有序有限队列。
	EntitlementLaneBase  = "base"
	EntitlementLaneTimed = "timed"
)

// CanonicalPlanTier 统一解释套餐优先级，供数据库播种、权益锁版与配额解析复用，
// 防止不同层因内建档位默认阶梯解释不一致导致漂移。
func CanonicalPlanTier(code string, tier int) int {
	if code == PlanCodeFree {
		return 0
	}
	if tier > 0 {
		return tier
	}
	switch code {
	case PlanCodeMax:
		return 3
	case PlanCodePro:
		return 2
	default:
		return 1
	}
}

// PlanBenefitVersion 记录不可变的套餐权益承诺快照。
// 已发出的订单、CDK 签发规格、中奖与人工授予仅引用 (plan_id, benefit_id)，
// 后续套餐改价、调配额、停售或恢复历史均不影响既有版本。
type PlanBenefitVersion struct {
	ID                uint      `gorm:"primaryKey;uniqueIndex:idx_pbv_plan_id,priority:2" json:"id"`
	PlanID            uint      `gorm:"not null;uniqueIndex:idx_pbv_plan_version,priority:1;uniqueIndex:idx_pbv_plan_id,priority:1" json:"plan_id"`
	VersionNo         int64     `gorm:"not null;uniqueIndex:idx_pbv_plan_version,priority:2" json:"version_no"`
	SchemaVersion     int       `gorm:"not null;default:1" json:"schema_version"`
	EffectiveTier     int       `gorm:"not null;default:0" json:"effective_tier"`
	QuotaJSON         string    `gorm:"type:text;not null" json:"quota_json"`
	DomainFreeMonthly int64     `gorm:"not null;default:0" json:"domain_free_monthly"`
	RentalDiscountBPS int64     `gorm:"not null;default:0" json:"rental_discount_bps"`
	CreatedAt         time.Time `gorm:"not null" json:"created_at"`
	CreatedBy         uint      `gorm:"not null;default:0" json:"created_by"`
}

func (PlanBenefitVersion) TableName() string { return "plan_benefit_versions" }

// CDKIssueSpec 在一次批量签发事务内冻结套餐 CDK 的完整权益规格。
// 同一批发出的所有套餐码共享同一冻结规格，后续改版不影响未兑有效码。
type CDKIssueSpec struct {
	ID             uint      `gorm:"primaryKey" json:"id"`
	IssueID        string    `gorm:"size:64;not null;uniqueIndex:idx_cdk_issue_specs_issue_spec,priority:1" json:"issue_id"`
	SpecNo         int       `gorm:"not null;default:1;uniqueIndex:idx_cdk_issue_specs_issue_spec,priority:2" json:"spec_no"`
	PlanID         uint      `gorm:"not null;index:idx_cdk_issue_specs_plan" json:"plan_id"`
	BenefitID      uint      `gorm:"not null;index:idx_cdk_issue_specs_benefit" json:"benefit_id"`
	TermKind       string    `gorm:"size:16;not null" json:"term_kind"`
	DurationDays   *int64    `json:"duration_days,omitempty"`
	DurationPolicy string    `gorm:"size:32;not null" json:"duration_policy"`
	CreatedBy      uint      `gorm:"not null;default:0" json:"created_by"`
	CreatedAt      time.Time `gorm:"not null" json:"created_at"`
}

func (CDKIssueSpec) TableName() string { return "cdk_issue_specs" }

// RootAssignment 是站长 Root 发起的独立人工授予命令账本。
// 通过 (actor_id, request_id) + 参数指纹实现严格幂等，严禁再用普通资料 PATCH 覆写会员。
type RootAssignment struct {
	ID              uint      `gorm:"primaryKey" json:"id"`
	ActorID         uint      `gorm:"not null;uniqueIndex:idx_root_assignments_actor_req,priority:1" json:"actor_id"`
	TargetUserID    uint      `gorm:"not null;index:idx_root_assignments_target" json:"target_user_id"`
	RequestID       string    `gorm:"size:64;not null;uniqueIndex:idx_root_assignments_actor_req,priority:2" json:"request_id"`
	Fingerprint     string    `gorm:"size:64;not null" json:"-"`
	PlanID          uint      `gorm:"not null;index:idx_root_assignments_plan" json:"plan_id"`
	BenefitID       uint      `gorm:"not null" json:"benefit_id"`
	TermKind        string    `gorm:"size:16;not null" json:"term_kind"`
	DurationDays    *int64    `json:"duration_days,omitempty"`
	DurationSeconds *int64    `json:"duration_seconds,omitempty"`
	DurationPolicy  string    `gorm:"size:32;not null" json:"duration_policy"`
	Reason          string    `gorm:"size:240;not null" json:"reason,omitempty"`
	ConfirmedAt     time.Time `gorm:"not null" json:"confirmed_at"`
	CreatedAt       time.Time `gorm:"not null" json:"created_at"`
}

func (RootAssignment) TableName() string { return "root_assignments" }

// MembershipGrant 是来源幂等承诺账本：只记录不可变的业务来源、锁定权益版本与原始承诺时长。
// 唯一键 (source_kind, source_id) 保证任意单次业务事实至多产生一笔授予承诺。
type MembershipGrant struct {
	ID              uint       `gorm:"primaryKey" json:"id"`
	UserID          uint       `gorm:"not null;index:idx_membership_grants_user_plan,priority:1" json:"user_id"`
	PlanID          uint       `gorm:"not null;index:idx_membership_grants_user_plan,priority:2" json:"plan_id"`
	BenefitID       uint       `gorm:"not null;index:idx_membership_grants_benefit" json:"benefit_id"`
	SourceKind      string     `gorm:"size:32;not null;uniqueIndex:idx_membership_grants_source,priority:1" json:"source_kind"`
	SourceID        string     `gorm:"size:64;not null;uniqueIndex:idx_membership_grants_source,priority:2" json:"source_id"`
	TermKind        string     `gorm:"size:16;not null" json:"term_kind"`
	DurationDays    *int64     `json:"duration_days,omitempty"`
	DurationSeconds *int64     `json:"duration_seconds,omitempty"`
	DurationPolicy  string     `gorm:"size:32;not null" json:"duration_policy"`
	Effect          string     `gorm:"size:32;not null" json:"effect"`
	GrantedAt       time.Time  `gorm:"not null" json:"granted_at"`
	ActorID         *uint      `json:"actor_id,omitempty"`
	OriginalStart   *time.Time `json:"original_start,omitempty"`
	OriginalEnd     *time.Time `json:"original_end,omitempty"`
	CreatedAt       time.Time  `gorm:"not null" json:"created_at"`
}

func (MembershipGrant) TableName() string { return "membership_grants" }

// MembershipSchedule 是可重排执行区间表，按 (user_id, plan_id, lane, sequence) 唯一有序。
// base 通道承载永久底座（end_at IS NULL）；timed 通道承载依次衔接的有限段 [start_at, end_at)。
type MembershipSchedule struct {
	GrantID     uint       `gorm:"primaryKey;autoIncrement:false" json:"grant_id"`
	UserID      uint       `gorm:"not null;uniqueIndex:idx_membership_schedule_order,priority:1;index:idx_membership_schedule_candidates,priority:1" json:"user_id"`
	PlanID      uint       `gorm:"not null;uniqueIndex:idx_membership_schedule_order,priority:2;index:idx_membership_schedule_candidates,priority:2" json:"plan_id"`
	Lane        string     `gorm:"size:16;not null;uniqueIndex:idx_membership_schedule_order,priority:3;index:idx_membership_schedule_candidates,priority:3" json:"lane"`
	Sequence    int64      `gorm:"not null;uniqueIndex:idx_membership_schedule_order,priority:4" json:"sequence"`
	StartAt     time.Time  `gorm:"not null;index:idx_membership_schedule_candidates,priority:5" json:"start_at"`
	EndAt       *time.Time `gorm:"index:idx_membership_schedule_candidates,priority:4" json:"end_at,omitempty"`
	ScheduleRev int64      `gorm:"not null;default:1" json:"schedule_rev"`
}

func (MembershipSchedule) TableName() string { return "membership_schedule" }

// MembershipRevocation 记录 Root 对指定人工授予的唯一撤销事实及后续排期前移证据。
type MembershipRevocation struct {
	ID                     uint       `gorm:"primaryKey" json:"id"`
	GrantID                uint       `gorm:"not null;uniqueIndex:idx_membership_revocations_grant" json:"grant_id"`
	ActorID                uint       `gorm:"not null;uniqueIndex:idx_membership_revocations_actor_req,priority:1" json:"actor_id"`
	RequestID              string     `gorm:"size:64;not null;uniqueIndex:idx_membership_revocations_actor_req,priority:2" json:"request_id"`
	Fingerprint            string     `gorm:"size:64;not null" json:"-"`
	RevokedAt              time.Time  `gorm:"not null" json:"revoked_at"`
	Reason                 string     `gorm:"size:240;not null" json:"reason"`
	PreviousStart          time.Time  `gorm:"not null" json:"previous_start"`
	PreviousEnd            *time.Time `json:"previous_end,omitempty"`
	RetainedUntil          *time.Time `json:"retained_until,omitempty"`
	RemovedDurationSeconds int64      `gorm:"not null;default:0" json:"removed_duration_seconds"`
	ScheduleRev            int64      `gorm:"not null" json:"schedule_rev"`
	RescheduleDiffJSON     string     `gorm:"type:text;not null" json:"reschedule_diff_json"`
	CreatedAt              time.Time  `gorm:"not null" json:"created_at"`
}

func (MembershipRevocation) TableName() string { return "membership_revocations" }
