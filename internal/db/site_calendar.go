package db

import (
	"time"

	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/sitecal"

	"gorm.io/gorm"
)

const (
	// CanonicalUTCLayout 是 SQLite 跨偏移精确时间比较所用的 30 字符定长 UTC 纳秒串格式。
	CanonicalUTCLayout = sitecal.CanonicalUTCLayout
	// DefaultCalendarJobLeaseTTL 是日历周期作业 running 态的默认失联接管租约时长。
	DefaultCalendarJobLeaseTTL = sitecal.DefaultCalendarJobLeaseTTL
)

var (
	// ErrSiteCalendarNotConfigured 表示站点业务时区尚未确认写入 site_calendar。
	ErrSiteCalendarNotConfigured = sitecal.ErrNotConfigured
	// ErrSiteCalendarInvalid 表示库中 site_calendar 记录损坏或所存时区规则不可解析。
	ErrSiteCalendarInvalid = sitecal.ErrInvalid
	// ErrSiteCalendarAlreadyConfirmed 表示站点业务时区已确认固化，禁止在线覆盖。
	ErrSiteCalendarAlreadyConfirmed = sitecal.ErrAlreadyConfirmed
)

// IsPostgres 判断当前 GORM 会话方言是否为 PostgreSQL。
func IsPostgres(tx *gorm.DB) bool { return sitecal.IsPostgres(tx) }

// SQLiteCanonicalUTCTimestampExpr 将 SQLite 文本时间戳转为定长 30 字符 UTC 纳秒串。
func SQLiteCanonicalUTCTimestampExpr(column string) string {
	return sitecal.SQLiteCanonicalUTCTimestampExpr(column)
}

// TimestampColumnExpr 返回跨方言精确比较所用的时间列表达式。
func TimestampColumnExpr(tx *gorm.DB, column string) string {
	return sitecal.TimestampColumnExpr(tx, column)
}

// TimestampArg 返回与 TimestampColumnExpr 配套的参数值。
func TimestampArg(tx *gorm.DB, t time.Time) any { return sitecal.TimestampArg(tx, t) }

// TimestampBeforeExpr 返回跨方言精确比较 column < bound 的 SQL 条件与绑定参数。
func TimestampBeforeExpr(tx *gorm.DB, column string, bound time.Time) (string, any) {
	return sitecal.TimestampBeforeExpr(tx, column, bound)
}

// TimestampAtOrAfterExpr 返回跨方言精确比较 column >= bound 的 SQL 条件与绑定参数。
func TimestampAtOrAfterExpr(tx *gorm.DB, column string, bound time.Time) (string, any) {
	return sitecal.TimestampAtOrAfterExpr(tx, column, bound)
}

// TimestampAtOrBeforeExpr 返回跨方言精确比较 column <= bound 的 SQL 条件与绑定参数。
func TimestampAtOrBeforeExpr(tx *gorm.DB, column string, bound time.Time) (string, any) {
	return sitecal.TimestampAtOrBeforeExpr(tx, column, bound)
}

// TimestampAfterExpr 返回跨方言精确比较 column > bound 的 SQL 条件与绑定参数。
func TimestampAfterExpr(tx *gorm.DB, column string, bound time.Time) (string, any) {
	return sitecal.TimestampAfterExpr(tx, column, bound)
}

// TimestampRangeExpr 返回跨方言半开区间 [start, end) 的 SQL 条件与绑定参数。
func TimestampRangeExpr(tx *gorm.DB, column string, start, end time.Time) (string, []any) {
	return sitecal.TimestampRangeExpr(tx, column, start, end)
}

// TimestampInclusiveEndRangeExpr 返回跨方言闭区间 [start, end] 的 SQL 条件与绑定参数。
func TimestampInclusiveEndRangeExpr(tx *gorm.DB, column string, start, end time.Time) (string, []any) {
	return sitecal.TimestampInclusiveEndRangeExpr(tx, column, start, end)
}

// WithCalendar 将已确认的站点业务日历附加到 *gorm.DB 的 context。
func WithCalendar(database *gorm.DB, cal *localday.Calendar) *gorm.DB {
	return sitecal.WithCalendar(database, cal)
}

// LoadSiteCalendar 读取 id=1 的站点业务日历并校验 IANA 规则可用。
func LoadSiteCalendar(database *gorm.DB) (*localday.Calendar, *models.SiteCalendar, error) {
	return sitecal.LoadSiteCalendar(database)
}

// ResolveSiteCalendarStrict 严格从上下文或数据库加载站点业务日历，缺失或损坏直接报错。
func ResolveSiteCalendarStrict(database *gorm.DB) (*localday.Calendar, error) {
	return sitecal.ResolveStrict(database)
}

// ResolveSiteCalendarOrLegacy 优先使用显式或持久化站点业务日历，仅孤立未配置测试库兼容 SystemLocal。
func ResolveSiteCalendarOrLegacy(database *gorm.DB, explicit *localday.Calendar) (*localday.Calendar, error) {
	return sitecal.ResolveOrLegacy(database, explicit)
}

// ConfirmSiteCalendar 一次性确认并持久化站点业务时区（仅单次 INSERT，禁止覆盖）。
func ConfirmSiteCalendar(tx *gorm.DB, timezoneName string, confirmedBy *uint, source string, now time.Time) (*localday.Calendar, *models.SiteCalendar, error) {
	return sitecal.ConfirmSiteCalendar(tx, timezoneName, confirmedBy, source, now)
}

// ClaimCalendarJobRun 基于 UNIQUE(job_kind, scope, period_key) 原子领取日历作业执行权。
func ClaimCalendarJobRun(tx *gorm.DB, jobKind, scope, periodKey string, now time.Time) (*models.CalendarJobRun, bool, error) {
	return sitecal.ClaimCalendarJobRun(tx, jobKind, scope, periodKey, now)
}

// ClaimCalendarJobRunWithLease 允许调用方显式指定 running 失联接管租约时长。
func ClaimCalendarJobRunWithLease(tx *gorm.DB, jobKind, scope, periodKey string, now time.Time, staleAfter time.Duration) (*models.CalendarJobRun, bool, error) {
	return sitecal.ClaimCalendarJobRunWithLease(tx, jobKind, scope, periodKey, now, staleAfter)
}

// FinishCalendarJobRun 更新已领取日历作业的终态与结束时间。
func FinishCalendarJobRun(tx *gorm.DB, runID uint, status string, finishedAt time.Time) error {
	return sitecal.FinishCalendarJobRun(tx, runID, status, finishedAt)
}

// RunCalendarBackfills 在站点业务日历确认并加载后再执行所有依赖自然日键的回填，
// 防止异机迁移重启时在读取 site_calendar 前先按新宿主 time.Local 写错桶。
func RunCalendarBackfills(database *gorm.DB, cal *localday.Calendar, now time.Time) error {
	if cal == nil {
		return ErrSiteCalendarNotConfigured
	}
	if now.IsZero() {
		now = time.Now()
	}
	if err := BackfillMessageDailyStats(database, cal); err != nil {
		return err
	}
	return BackfillMailboxCountersAt(database, cal, now)
}
