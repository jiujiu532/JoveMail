// Package quota 是套餐配额的单点解析与消费入口：handler 禁止直读 plans /
// user_quota_overrides，一律经本包取得有效上限与结构化超限错误。
//
// 上限语义：0 = 无限（与 User.DailyLimit 既有语义一致）。
// 优先级：override > 付费套餐取高（支付单槽 + CDK/捐域 plan grant，不把 free 混进 max）
// + 非存储加油包/捐域 delta > 遗留帽 > 存储 extra；无付费来源才回落 free。
package quota

import (
	"fmt"
	"time"

	"jovemail/internal/localday"
)

// Dimension 是配额维度枚举。白名单即 plans.QuotaJSON 的合法键名集合。
type Dimension string

const (
	DimMailboxesTotal         Dimension = "mailboxes_total"
	DimPublicMailboxDaily     Dimension = "public_mailbox_daily"
	DimDomains                Dimension = "domains"
	DimAPIKeys                Dimension = "api_keys"
	DimAPICallDaily           Dimension = "api_call_daily"
	DimAPICallMonthly         Dimension = "api_call_monthly"
	DimWebhooks               Dimension = "webhooks"
	DimShareLinks             Dimension = "share_links"
	DimRemoteConnections      Dimension = "remote_connections"
	DimMailboxRetentionDays   Dimension = "mailbox_retention_days"
	DimMessageSizeMB          Dimension = "message_size_mb"
	DimWebhookDeliveriesDaily Dimension = "webhook_deliveries_daily"
	DimStorageBytes           Dimension = "storage_bytes"
	DimDomainMailboxDaily     Dimension = "domain_mailbox_daily"
	DimDomainRPS              Dimension = "domain_rps"
	DimAdvancedLeaseTotal     Dimension = "advanced_lease_total"
	DimAdvancedLeaseDaily     Dimension = "advanced_lease_daily"
	DimAdvancedRPS            Dimension = "advanced_rps"
	DimPublicBoxTotal         Dimension = "public_box_total"
	DimPublicBoxDaily         Dimension = "public_box_daily"
	DimPublicRPS              Dimension = "public_rps"

	// DimAPICallTotal 是遗留 per-user 总量旋钮（users.total_limit），不在
	// plans.QuotaJSON 白名单内；仅用于结构化 429 信封命名。
	DimAPICallTotal Dimension = "api_call_total"
)

// dimensions 是 QuotaJSON 键名白名单；解析时忽略白名单外的键。
var dimensions = map[Dimension]bool{
	DimMailboxesTotal:         true,
	DimPublicMailboxDaily:     true,
	DimDomains:                true,
	DimAPIKeys:                true,
	DimAPICallDaily:           true,
	DimAPICallMonthly:         true,
	DimWebhooks:               true,
	DimShareLinks:             true,
	DimRemoteConnections:      true,
	DimMailboxRetentionDays:   true,
	DimMessageSizeMB:          true,
	DimWebhookDeliveriesDaily: true,
	DimStorageBytes:           true,
	DimDomainMailboxDaily:     true,
	DimDomainRPS:              true,
	DimAdvancedLeaseTotal:     true,
	DimAdvancedLeaseDaily:     true,
	DimAdvancedRPS:            true,
	DimPublicBoxTotal:         true,
	DimPublicBoxDaily:         true,
	DimPublicRPS:              true,
}

// AllDimensions 返回白名单全量维度（稳定顺序）。
func AllDimensions() []Dimension {
	return []Dimension{
		DimMailboxesTotal,
		DimPublicMailboxDaily,
		DimDomains,
		DimAPIKeys,
		DimAPICallDaily,
		DimAPICallMonthly,
		DimWebhooks,
		DimShareLinks,
		DimRemoteConnections,
		DimMailboxRetentionDays,
		DimMessageSizeMB,
		DimWebhookDeliveriesDaily,
		DimStorageBytes,
		DimDomainMailboxDaily,
		DimDomainRPS,
		DimAdvancedLeaseTotal,
		DimAdvancedLeaseDaily,
		DimAdvancedRPS,
		DimPublicBoxTotal,
		DimPublicBoxDaily,
		DimPublicRPS,
	}
}

// IsValid 报告 dim 是否在白名单内。
func IsValid(dim Dimension) bool {
	return dimensions[dim]
}

// Effective 是单个维度的有效配额视图。
type Effective struct {
	Dimension Dimension
	// Limit 为 0 表示无上限。
	Limit int64
	Used  int64
	// Remaining 为 -1 表示无上限（Limit=0 时）。
	Remaining int64
	// ResetAt 为零值表示该维度不周期重置（数量型/静态型维度）。
	ResetAt time.Time
}

// ErrUserDisabled 表示消费时用户行已被禁用（对应 403）。
type ErrUserDisabled struct {
	UserID uint
}

func (e *ErrUserDisabled) Error() string {
	return fmt.Sprintf("user %d disabled", e.UserID)
}

// ErrQuotaExhausted 表示配额已达上限（对应结构化 429 信封）。
type ErrQuotaExhausted struct {
	Dimension Dimension
	Used      int64
	Limit     int64
	// ResetAt 零值表示不周期重置。
	ResetAt time.Time
}

func (e *ErrQuotaExhausted) Error() string {
	return fmt.Sprintf("quota %s exhausted: used %d / limit %d", e.Dimension, e.Used, e.Limit)
}

// MonthKey 返回 t 所在本地月键（"2006-01"）。
func MonthKey(t time.Time) string {
	return t.Local().Format("2006-01")
}

// nextLocalMidnight 返回 t 之后最近的本地午夜。
func nextLocalMidnight(t time.Time) time.Time {
	return localday.StartOf(t).AddDate(0, 0, 1)
}

// nextLocalMonthStart 返回 t 之后最近的本地自然月一日零点。
func nextLocalMonthStart(t time.Time) time.Time {
	local := t.Local()
	y, m, _ := local.Date()
	return time.Date(y, m, 1, 0, 0, 0, 0, time.Local).AddDate(0, 1, 0)
}

// resetAtFor 返回维度的下一次重置时刻；不重置的维度返回零值。
func resetAtFor(dim Dimension, now time.Time) time.Time {
	switch dim {
	case DimAPICallDaily, DimPublicMailboxDaily, DimWebhookDeliveriesDaily,
		DimDomainMailboxDaily, DimAdvancedLeaseDaily, DimPublicBoxDaily:
		return nextLocalMidnight(now)
	case DimAPICallMonthly:
		return nextLocalMonthStart(now)
	default:
		return time.Time{}
	}
}

// remainingFor 依上限语义计算剩余量：0 上限 = 无限 = -1。
func remainingFor(limit, used int64) int64 {
	if limit <= 0 {
		return -1
	}
	remaining := limit - used
	if remaining < 0 {
		return 0
	}
	return remaining
}

// minPositive 把 0 视作无限的两值取 min；两值都为 0 时结果为 0（无限）。
func minPositive(a, b int64) int64 {
	switch {
	case a <= 0:
		return b
	case b <= 0:
		return a
	case a < b:
		return a
	default:
		return b
	}
}
