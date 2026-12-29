// Package sitecal 提供站点业务日历持久化访问、跨方言精确 UTC 时间比较与日历作业幂等领取原语。
// 该包仅依赖 localday、models 与 gorm，供 db / quota / billing / auth / http 等各层共同复用，避免依赖环。
package sitecal

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"jovemail/internal/localday"
	"jovemail/internal/models"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	// CanonicalUTCLayout 是 SQLite 跨偏移精确时间比较所用的 30 字符定长 UTC 纳秒串格式。
	CanonicalUTCLayout = "2006-01-02T15:04:05.000000000Z"
	// DefaultCalendarJobLeaseTTL 是日历周期作业 running 态的默认失联接管租约时长。
	DefaultCalendarJobLeaseTTL = 2 * time.Hour
)

var (
	// ErrNotConfigured 表示站点业务时区尚未确认写入 site_calendar。
	ErrNotConfigured = errors.New("site calendar is not configured")
	// ErrInvalid 表示库中 site_calendar 记录损坏或所存时区规则不可解析。
	ErrInvalid = errors.New("site calendar timezone is invalid or unreadable")
	// ErrAlreadyConfirmed 表示站点业务时区已确认固化，禁止在线覆盖。
	ErrAlreadyConfirmed = errors.New("site calendar is already confirmed and immutable")
)

// IsPostgres 判断当前 GORM 会话方言是否为 PostgreSQL（显式使用 tx.Name() 避免 QF1008）。
func IsPostgres(tx *gorm.DB) bool {
	return tx != nil && tx.Dialector != nil && tx.Name() == "postgres"
}

// SQLiteCanonicalUTCTimestampExpr 将 SQLite 文本时间戳（可能混存 +08:00、-05:00、+00:00、Z 与不同小数位）
// 转为定长 30 字符 UTC 纳秒串 YYYY-MM-DDTHH:MM:SS.nnnnnnnnnZ。
//
// 避免 SQLite julianday() / unixepoch(..., 'subsec') 在毫秒处的四舍五入进位与浮点精度损失，
// 也彻底杜绝直接比较不同时区偏移文本时因字典序错误击穿跨日/跨月保护。
func SQLiteCanonicalUTCTimestampExpr(column string) string {
	tail := fmt.Sprintf("substr(%s, 21)", column)
	tzExpr := fmt.Sprintf(
		"trim(CASE WHEN instr(%s, '+') > 0 THEN substr(%s, instr(%s, '+')) "+
			"WHEN instr(%s, '-') > 0 THEN substr(%s, instr(%s, '-')) "+
			"WHEN instr(upper(%s), 'Z') > 0 THEN 'Z' "+
			"ELSE '' END)",
		tail, tail, tail,
		tail, tail, tail,
		tail,
	)
	fracExpr := fmt.Sprintf(
		"trim(CASE WHEN instr(%s, '+') > 0 THEN substr(%s, 1, instr(%s, '+') - 1) "+
			"WHEN instr(%s, '-') > 0 THEN substr(%s, 1, instr(%s, '-') - 1) "+
			"WHEN instr(upper(%s), 'Z') > 0 THEN substr(%s, 1, instr(upper(%s), 'Z') - 1) "+
			"ELSE %s END)",
		tail, tail, tail,
		tail, tail, tail,
		tail, tail, tail,
		tail,
	)
	return fmt.Sprintf(
		"(CASE WHEN %s IS NULL THEN NULL "+
			"WHEN substr(%s, 20, 1) = '.' THEN strftime('%%Y-%%m-%%dT%%H:%%M:%%S', substr(%s, 1, 19) || (%s)) || '.' || substr((%s) || '000000000', 1, 9) || 'Z' "+
			"ELSE strftime('%%Y-%%m-%%dT%%H:%%M:%%S', substr(%s, 1, 19) || trim(substr(%s, 20))) || '.000000000Z' END)",
		column, column, column, tzExpr, fracExpr, column, column,
	)
}

// TimestampColumnExpr 返回跨方言精确比较所用的时间列表达式：
// PostgreSQL 使用原生 timestamptz 列以命中索引，SQLite 使用 30 字符定长 UTC 纳秒规范串。
func TimestampColumnExpr(tx *gorm.DB, column string) string {
	if IsPostgres(tx) {
		return column
	}
	return SQLiteCanonicalUTCTimestampExpr(column)
}

// TimestampArg 返回与 TimestampColumnExpr 配套的参数值。
func TimestampArg(tx *gorm.DB, t time.Time) any {
	if IsPostgres(tx) {
		return t.UTC()
	}
	return t.UTC().Format(CanonicalUTCLayout)
}

// TimestampBeforeExpr 返回跨方言精确比较 column < bound 的 SQL 条件与绑定参数。
func TimestampBeforeExpr(tx *gorm.DB, column string, bound time.Time) (string, any) {
	return TimestampColumnExpr(tx, column) + " < ?", TimestampArg(tx, bound)
}

// TimestampAtOrAfterExpr 返回跨方言精确比较 column >= bound 的 SQL 条件与绑定参数。
func TimestampAtOrAfterExpr(tx *gorm.DB, column string, bound time.Time) (string, any) {
	return TimestampColumnExpr(tx, column) + " >= ?", TimestampArg(tx, bound)
}

// TimestampAtOrBeforeExpr 返回跨方言精确比较 column <= bound 的 SQL 条件与绑定参数。
func TimestampAtOrBeforeExpr(tx *gorm.DB, column string, bound time.Time) (string, any) {
	return TimestampColumnExpr(tx, column) + " <= ?", TimestampArg(tx, bound)
}

// TimestampAfterExpr 返回跨方言精确比较 column > bound 的 SQL 条件与绑定参数。
func TimestampAfterExpr(tx *gorm.DB, column string, bound time.Time) (string, any) {
	return TimestampColumnExpr(tx, column) + " > ?", TimestampArg(tx, bound)
}

// TimestampRangeExpr 返回跨方言半开区间 [start, end) 的 SQL 条件与绑定参数。
func TimestampRangeExpr(tx *gorm.DB, column string, start, end time.Time) (string, []any) {
	expr := TimestampColumnExpr(tx, column)
	return expr + " >= ? AND " + expr + " < ?", []any{TimestampArg(tx, start), TimestampArg(tx, end)}
}

// TimestampInclusiveEndRangeExpr 返回跨方言闭区间 [start, end] 的 SQL 条件与绑定参数，
// 避免在 PostgreSQL 微秒精度列上通过 end+1ns 做严格小于比较导致截断漏计。
func TimestampInclusiveEndRangeExpr(tx *gorm.DB, column string, start, end time.Time) (string, []any) {
	expr := TimestampColumnExpr(tx, column)
	return expr + " >= ? AND " + expr + " <= ?", []any{TimestampArg(tx, start), TimestampArg(tx, end)}
}

// WithCalendar 将已确认的站点业务日历附加到 *gorm.DB 的 context，供同事务内下游服务零开销读取。
func WithCalendar(database *gorm.DB, cal *localday.Calendar) *gorm.DB {
	if database == nil || cal == nil {
		return database
	}
	baseCtx := context.Background()
	if database.Statement != nil && database.Statement.Context != nil {
		baseCtx = database.Statement.Context
	}
	return database.WithContext(localday.ContextWithCalendar(baseCtx, cal))
}

// LoadSiteCalendar 读取 id=1 的站点业务日历并校验 IANA 规则可用。
// 明确区分未配置（ErrNotConfigured）与损坏/非法时区（ErrInvalid）。
func LoadSiteCalendar(database *gorm.DB) (*localday.Calendar, *models.SiteCalendar, error) {
	if database == nil {
		return nil, nil, ErrNotConfigured
	}
	// 必须基于 NewDB 隔离会话，避免调用方传入 db.Connection() 等 clone=0 的固定连接时，
	// HasTable / First 返回 ErrRecordNotFound 直接污染外层 conn.Error 与 Statement。
	session := database.Session(&gorm.Session{NewDB: true})
	if !session.Migrator().HasTable(&models.SiteCalendar{}) {
		return nil, nil, ErrNotConfigured
	}
	var row models.SiteCalendar
	err := session.First(&row, "id = ?", 1).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil, ErrNotConfigured
	}
	if err != nil {
		return nil, nil, err
	}
	cal, parseErr := localday.ParseTimezone(row.TimezoneName)
	if parseErr != nil {
		return nil, &row, fmt.Errorf("%w: %v", ErrInvalid, parseErr)
	}
	return cal, &row, nil
}

// ResolveStrict 优先从数据库 session context 读取日历，其次查 site_calendar；
// 缺失或损坏时一律 fail-closed 返回错误，绝不回退宿主 time.Local 或 UTC。
func ResolveStrict(database *gorm.DB) (*localday.Calendar, error) {
	if database != nil && database.Statement != nil {
		if cal := localday.CalendarFromContext(database.Statement.Context); cal != nil {
			return cal, nil
		}
	}
	cal, _, err := LoadSiteCalendar(database)
	if err != nil {
		return nil, err
	}
	return cal, nil
}

// ResolveOrLegacy 优先使用显式传入或 context/数据库已确认的 site_calendar；
// 若库中存在损坏记录立即 fail-closed 报错；仅当未建表/未配置（孤立单元测试库）时回退 SystemLocal。
// 生产入口（serverapp/worker/cli/HTTP Handler）必须始终传显式 *localday.Calendar，不依赖此回退。
func ResolveOrLegacy(database *gorm.DB, explicit *localday.Calendar) (*localday.Calendar, error) {
	if explicit != nil {
		return explicit, nil
	}
	if database != nil && database.Statement != nil {
		if cal := localday.CalendarFromContext(database.Statement.Context); cal != nil {
			return cal, nil
		}
	}
	cal, _, err := LoadSiteCalendar(database)
	if err == nil {
		return cal, nil
	}
	if errors.Is(err, ErrNotConfigured) {
		return localday.SystemLocal(), nil
	}
	return nil, err
}

// ConfirmSiteCalendar 一次性确认并持久化站点业务时区（仅单次 INSERT，已存在即返回 ErrAlreadyConfirmed，绝不覆盖）。
func ConfirmSiteCalendar(tx *gorm.DB, timezoneName string, confirmedBy *uint, source string, now time.Time) (*localday.Calendar, *models.SiteCalendar, error) {
	if tx == nil {
		return nil, nil, gorm.ErrInvalidDB
	}
	cal, err := localday.ParseTimezone(timezoneName)
	if err != nil {
		return nil, nil, err
	}
	source = strings.TrimSpace(source)
	if !models.ValidSiteCalendarSource(source) {
		return nil, nil, fmt.Errorf("invalid site calendar source %q", source)
	}
	if now.IsZero() {
		now = time.Now()
	}
	nowUTC := now.UTC()
	row := models.SiteCalendar{
		ID:           1,
		TimezoneName: cal.Name(),
		ConfirmedAt:  nowUTC,
		ConfirmedBy:  confirmedBy,
		Source:       source,
		RulesBuild:   localday.RulesBuild(),
		CreatedAt:    nowUTC,
		UpdatedAt:    nowUTC,
	}
	// 使用 ON CONFLICT (id) DO NOTHING 保证单次插入语义，同时在 PostgreSQL 事务内不会因主键冲突中止外层事务。
	session := tx.Session(&gorm.Session{NewDB: true})
	res := session.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "id"}},
		DoNothing: true,
	}).Create(&row)
	if res.Error != nil {
		return nil, nil, res.Error
	}
	if res.RowsAffected == 0 {
		return nil, nil, ErrAlreadyConfirmed
	}
	return cal, &row, nil
}

// ClaimCalendarJobRun 基于 UNIQUE(job_kind, scope, period_key) 原子领取日历作业执行权（默认失联接管租约 2 小时）。
// 若同周期已完成或仍在有效租约内执行中，返回 (nil, false, nil) 幂等跳过；
// 若上次执行为 failed 或 running 已超失联租约阈值，则通过条件 UPDATE 原子接管。
func ClaimCalendarJobRun(tx *gorm.DB, jobKind, scope, periodKey string, now time.Time) (*models.CalendarJobRun, bool, error) {
	return ClaimCalendarJobRunWithLease(tx, jobKind, scope, periodKey, now, DefaultCalendarJobLeaseTTL)
}

// ClaimCalendarJobRunWithLease 允许调用方显式指定 running 失联租约阈值（<=0 时使用 DefaultCalendarJobLeaseTTL）。
func ClaimCalendarJobRunWithLease(tx *gorm.DB, jobKind, scope, periodKey string, now time.Time, staleAfter time.Duration) (*models.CalendarJobRun, bool, error) {
	if tx == nil {
		return nil, false, gorm.ErrInvalidDB
	}
	jobKind = strings.TrimSpace(jobKind)
	scope = strings.TrimSpace(scope)
	periodKey = strings.TrimSpace(periodKey)
	if scope == "" {
		scope = "site"
	}
	if jobKind == "" || periodKey == "" {
		return nil, false, errors.New("job_kind and period_key are required")
	}
	if now.IsZero() {
		now = time.Now()
	}
	if staleAfter <= 0 {
		staleAfter = DefaultCalendarJobLeaseTTL
	}
	nowUTC := now.UTC()
	row := models.CalendarJobRun{
		JobKind:   jobKind,
		Scope:     scope,
		PeriodKey: periodKey,
		StartedAt: nowUTC,
		Status:    models.CalendarJobStatusRunning,
		CreatedAt: nowUTC,
		UpdatedAt: nowUTC,
	}
	session := tx.Session(&gorm.Session{NewDB: true})
	res := session.Clauses(clause.OnConflict{
		Columns: []clause.Column{
			{Name: "job_kind"},
			{Name: "scope"},
			{Name: "period_key"},
		},
		DoNothing: true,
	}).Create(&row)
	if res.Error != nil {
		return nil, false, res.Error
	}
	if res.RowsAffected > 0 {
		return &row, true, nil
	}

	// 同周期记录已存在：仅允许原子接管 failed 记录或已超过失联租约阈值的 running 记录，绝不重跑 succeeded 记录。
	staleBefore := nowUTC.Add(-staleAfter)
	beforeCond, beforeArg := TimestampBeforeExpr(session, "started_at", staleBefore)
	upd := session.Model(&models.CalendarJobRun{}).
		Where("job_kind = ? AND scope = ? AND period_key = ?", jobKind, scope, periodKey).
		Where("status = ? OR (status = ? AND "+beforeCond+")",
			models.CalendarJobStatusFailed, models.CalendarJobStatusRunning, beforeArg).
		Updates(map[string]any{
			"status":      models.CalendarJobStatusRunning,
			"started_at":  nowUTC,
			"finished_at": nil,
			"updated_at":  nowUTC,
		})
	if upd.Error != nil {
		return nil, false, upd.Error
	}
	if upd.RowsAffected == 0 {
		return nil, false, nil
	}
	var claimed models.CalendarJobRun
	if err := session.Where("job_kind = ? AND scope = ? AND period_key = ?", jobKind, scope, periodKey).First(&claimed).Error; err != nil {
		return nil, false, err
	}
	return &claimed, true, nil
}

// FinishCalendarJobRun 更新已领取日历作业的终态与结束时间。
func FinishCalendarJobRun(tx *gorm.DB, runID uint, status string, finishedAt time.Time) error {
	if tx == nil || runID == 0 {
		return nil
	}
	if finishedAt.IsZero() {
		finishedAt = time.Now()
	}
	finishedUTC := finishedAt.UTC()
	return tx.Session(&gorm.Session{NewDB: true}).Model(&models.CalendarJobRun{}).
		Where("id = ?", runID).
		Updates(map[string]any{
			"status":      status,
			"finished_at": finishedUTC,
			"updated_at":  finishedUTC,
		}).Error
}
