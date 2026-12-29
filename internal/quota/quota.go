// Package quota 是套餐配额的单点解析与消费入口：handler 禁止直读 plans /
// user_quota_overrides，一律经本包取得有效上限与结构化超限错误。
//
// 上限语义：0 = 无限（与 User.DailyLimit 既有语义一致）。
// 最高有效会员整档生效，再叠加赠额和个人覆盖。存储加油包按原有规则单独折算。
package quota

import (
	"fmt"
	"time"

	"jovemail/internal/localday"
	"jovemail/internal/sitecal"

	"gorm.io/gorm"
)

// Dimension 是配额维度枚举。白名单即 plans.QuotaJSON 的合法键名集合。
type Dimension string

const (
	DimMailboxesTotal         Dimension = "mailboxes_total"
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
	DimDomainMailboxBatch     Dimension = "domain_mailbox_batch"
	DimDomainRPS              Dimension = "domain_rps"
	DimAdvancedLeaseTotal     Dimension = "advanced_lease_total"
	DimAdvancedLeaseDaily     Dimension = "advanced_lease_daily"
	DimAdvancedLeaseBatch     Dimension = "advanced_lease_batch"
	DimAdvancedRPS            Dimension = "advanced_rps"

	// 月抵扣可单独覆盖，0 表示无赠送，不属于 QuotaJSON 上限维度。
	OverrideDomainFreeMonthly = "domain_free_monthly"

	// DimAPICallTotal 是遗留 per-user 总量旋钮（users.total_limit），不在
	// plans.QuotaJSON 白名单内；仅用于结构化 429 信封命名。
	DimAPICallTotal Dimension = "api_call_total"
)

// dimensions 是 QuotaJSON 键名白名单；解析时忽略白名单外的键。
var dimensions = map[Dimension]bool{
	DimMailboxesTotal:         true,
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
	DimDomainMailboxBatch:     true,
	DimDomainRPS:              true,
	DimAdvancedLeaseTotal:     true,
	DimAdvancedLeaseDaily:     true,
	DimAdvancedLeaseBatch:     true,
	DimAdvancedRPS:            true,
}

// AllDimensions 返回白名单全量维度（稳定顺序）。
func AllDimensions() []Dimension {
	return []Dimension{
		DimMailboxesTotal,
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
		DimDomainMailboxBatch,
		DimDomainRPS,
		DimAdvancedLeaseTotal,
		DimAdvancedLeaseDaily,
		DimAdvancedLeaseBatch,
		DimAdvancedRPS,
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

// resolveCalendar 解析站点业务日历：优先显式传入，其次上下文与数据库已确认的 site_calendar；
// 损坏记录立即 fail-closed 报错，未建表/未配置的孤立单测回退兼容 SystemLocal。
func resolveCalendar(db *gorm.DB, explicit *localday.Calendar) (*localday.Calendar, error) {
	return sitecal.ResolveOrLegacy(db, explicit)
}

// MonthKeyWithCalendar 返回 t 在指定站点业务日历下的自然月键（"2006-01"）。
func MonthKeyWithCalendar(cal *localday.Calendar, t time.Time) string {
	if cal == nil {
		cal = localday.SystemLocal()
	}
	return cal.MonthKey(t)
}

// MonthKey 返回 t 所在本地月键（"2006-01"），仅保留兼容历史孤立单测；
// 生产路径必须调用 MonthKeyWithCalendar 或 cal.MonthKey。
func MonthKey(t time.Time) string {
	return localday.SystemLocal().MonthKey(t)
}

// nextLocalMidnight 返回 t 之后最近的站点自然日重置边界。
func nextLocalMidnight(cal *localday.Calendar, t time.Time) time.Time {
	if cal == nil {
		cal = localday.SystemLocal()
	}
	return cal.NextDayReset(t)
}

// nextLocalMonthStart 返回 t 之后最近的站点自然月一日首个合法瞬间。
func nextLocalMonthStart(cal *localday.Calendar, t time.Time) time.Time {
	if cal == nil {
		cal = localday.SystemLocal()
	}
	return cal.NextMonthReset(t)
}

// resetAtFor 返回维度的下一次站点日历重置时刻；不重置的维度返回零值。
func resetAtFor(cal *localday.Calendar, dim Dimension, now time.Time) time.Time {
	switch dim {
	case DimAPICallDaily, DimWebhookDeliveriesDaily,
		DimDomainMailboxDaily, DimAdvancedLeaseDaily:
		return nextLocalMidnight(cal, now)
	case DimAPICallMonthly:
		return nextLocalMonthStart(cal, now)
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
