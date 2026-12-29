// Package localday 提供站点业务日历与可控时钟的唯一真源实现。
// 本包显式内嵌 time/tzdata，确保 Windows / Linux / Alpine 3.21（无系统 zoneinfo）
// 均可离线加载全部 IANA 时区，不依赖任何 jovemail 内部包。
package localday

import (
	"context"
	"errors"
	"fmt"
	"os"
	"runtime"
	"strings"
	"sync"
	"time"
	_ "time/tzdata"
)

// ErrInvalidTimezone 表示输入的时区标识不是受支持的规范 IANA 地区规则。
var ErrInvalidTimezone = errors.New("invalid IANA timezone")

// RulesBuild 返回当前进程内嵌/运行时所用的 Go 时区规则版本标识，供启动核对与审计留痕。
func RulesBuild() string {
	return "go-tzdata:" + runtime.Version()
}

// Calendar 表示不可变的站点业务日历，所有自然日/自然月/重算边界均在 Location 内完成。
type Calendar struct {
	name string
	loc  *time.Location
}

// ParseTimezone 严格校验并加载规范 IANA 时区名（如 Asia/Shanghai、America/New_York、UTC、America/Havana）。
// 显式拒绝空串、首尾空白与控制字符、Local、纯数字偏移（如 +08:00）、模糊缩写（如 CST/EST/PST/GMT）、
// Etc/ 固定偏移、US/Eastern 等历史国家别名及未知时区。
func ParseTimezone(name string) (*Calendar, error) {
	if !isCanonicalIANATimezoneName(name) {
		return nil, fmt.Errorf("%w: %q", ErrInvalidTimezone, name)
	}
	loc, err := time.LoadLocation(name)
	if err != nil || loc == nil {
		return nil, fmt.Errorf("%w: %q", ErrInvalidTimezone, name)
	}
	if loc.String() != name {
		return nil, fmt.Errorf("%w: %q", ErrInvalidTimezone, name)
	}
	return &Calendar{name: name, loc: loc}, nil
}

// MustParseTimezone 解析规范 IANA 时区名，失败时 panic（仅用于测试或编译期常量）。
func MustParseTimezone(name string) *Calendar {
	cal, err := ParseTimezone(name)
	if err != nil {
		panic(err)
	}
	return cal
}

// SystemLocal 返回绑定进程当前 time.Local 的兼容日历。
// 仅用于兼容未配置 site_calendar 的既有孤立单测；生产业务路径严禁调用。
func SystemLocal() *Calendar {
	loc := time.Local
	if loc == nil {
		loc = time.UTC
	}
	return &Calendar{name: loc.String(), loc: loc}
}

// canonicalIANAAreas 是 IANA 规范地理时区的十大洲际/洋区标准前缀集合，
// 用于彻底拒绝 US/Eastern、Canada/Eastern、Brazil/East、Etc/GMT-8 等历史或固定偏移别名。
var canonicalIANAAreas = map[string]struct{}{
	"Africa":     {},
	"America":    {},
	"Antarctica": {},
	"Arctic":     {},
	"Asia":       {},
	"Atlantic":   {},
	"Australia":  {},
	"Europe":     {},
	"Indian":     {},
	"Pacific":    {},
}

// isCanonicalIANATimezoneName 校验输入形态是否为合法规范 IANA 时区名：
// 仅允许 "UTC" 或以十大洲际/洋区为首段的 Area/Location（可含三级子区域）地区规则名；
// 严格拒绝首尾空白、控制字符、缩写、纯数字偏移及历史国家别名。
func isCanonicalIANATimezoneName(name string) bool {
	if name == "" || len(name) > 128 {
		return false
	}
	if name == "UTC" {
		return true
	}
	// 必须包含 "/" 才能排除 Local、CST、EST、PST、GMT、+08:00、EST5EDT 等缩写或偏移。
	if !strings.Contains(name, "/") {
		return false
	}
	if strings.HasPrefix(name, "/") || strings.HasSuffix(name, "/") || strings.Contains(name, "//") || strings.Contains(name, "..") {
		return false
	}
	segments := strings.Split(name, "/")
	if len(segments) < 2 || len(segments) > 3 {
		return false
	}
	if _, ok := canonicalIANAAreas[segments[0]]; !ok {
		return false
	}
	for _, seg := range segments {
		if seg == "" {
			return false
		}
		for j := 0; j < len(seg); j++ {
			ch := seg[j]
			isLetter := (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z')
			isDigit := ch >= '0' && ch <= '9'
			if isLetter || isDigit || ch == '_' || ch == '-' {
				continue
			}
			// 明确拒绝 '+', ':', 空白及控制字符。
			return false
		}
	}
	return true
}

// SuggestHostTimezone 仅当宿主时区可明确识别为合法 IANA 时区时返回 (ianaName, true)。
// 若宿主仅暴露 Local、空值、模糊缩写或纯数字偏移，返回 ("", false)，绝不猜测默认值。
func SuggestHostTimezone() (string, bool) {
	if envTZ := strings.TrimSpace(os.Getenv("TZ")); envTZ != "" {
		if cal, err := ParseTimezone(envTZ); err == nil {
			return cal.Name(), true
		}
		return "", false
	}
	if time.Local != nil {
		candidate := strings.TrimSpace(time.Local.String())
		if !strings.EqualFold(candidate, "local") {
			if cal, err := ParseTimezone(candidate); err == nil {
				return cal.Name(), true
			}
		}
	}
	return "", false
}

// Name 返回规范 IANA 时区名。
func (c *Calendar) Name() string {
	if c == nil {
		return ""
	}
	return c.name
}

// Location 返回日历绑定的 *time.Location。
func (c *Calendar) Location() *time.Location {
	if c == nil || c.loc == nil {
		return time.UTC
	}
	return c.loc
}

// DayKey 返回 t 在站点业务时区下的自然日键（YYYY-MM-DD）。
func (c *Calendar) DayKey(t time.Time) string {
	return t.In(c.Location()).Format("2006-01-02")
}

// MonthKey 返回 t 在站点业务时区下的自然月键（YYYY-MM）。
func (c *Calendar) MonthKey(t time.Time) string {
	return t.In(c.Location()).Format("2006-01")
}

// DayBounds 返回 t 所在站点自然日的半开区间 [start, nextStart)。
// 正确处理 DST 春跳（23h）、秋拨（25h）及午夜跳变（如 America/Havana 00:00->01:00），
// 始终保证 DayKey(start) == DayKey(t) 且 start <= t < nextStart。
func (c *Calendar) DayBounds(t time.Time) (start, nextStart time.Time) {
	local := t.In(c.Location())
	y, m, d := local.Date()
	start = c.startOfDate(y, m, d)
	ny, nm, nd := time.Date(y, m, d, 0, 0, 0, 0, time.UTC).AddDate(0, 0, 1).Date()
	nextStart = c.startOfDate(ny, nm, nd)
	return start, nextStart
}

// MonthBounds 返回 t 所在站点自然月的半开区间 [start, nextStart)。
func (c *Calendar) MonthBounds(t time.Time) (start, nextStart time.Time) {
	local := t.In(c.Location())
	y, m, _ := local.Date()
	start = c.startOfDate(y, m, 1)
	ny, nm, _ := time.Date(y, m, 1, 0, 0, 0, 0, time.UTC).AddDate(0, 1, 0).Date()
	nextStart = c.startOfDate(ny, nm, 1)
	return start, nextStart
}

// NextDayReset 返回 t 之后最近的站点自然日重置边界（即次日首个合法瞬间）。
func (c *Calendar) NextDayReset(t time.Time) time.Time {
	_, nextStart := c.DayBounds(t)
	return nextStart
}

// NextMonthReset 返回 t 之后最近的站点自然月重置边界（即次月 1 日首个合法瞬间）。
func (c *Calendar) NextMonthReset(t time.Time) time.Time {
	_, nextStart := c.MonthBounds(t)
	return nextStart
}

// SameDay 判断 a、b 是否落在站点业务时区的同一自然日。
func (c *Calendar) SameDay(a, b time.Time) bool {
	loc := c.Location()
	ay, am, ad := a.In(loc).Date()
	by, bm, bd := b.In(loc).Date()
	return ay == by && am == bm && ad == bd
}

// SameMonth 判断 a、b 是否落在站点业务时区的同一自然月。
func (c *Calendar) SameMonth(a, b time.Time) bool {
	loc := c.Location()
	ay, am, _ := a.In(loc).Date()
	by, bm, _ := b.In(loc).Date()
	return ay == by && am == bm
}

// ParseDay 按站点业务时区解析 YYYY-MM-DD 并返回该自然日的首个有效起点。
func (c *Calendar) ParseDay(day string) (time.Time, error) {
	trimmed := strings.TrimSpace(day)
	if len(trimmed) != 10 {
		return time.Time{}, fmt.Errorf("invalid day %q: expected YYYY-MM-DD", day)
	}
	parsed, err := time.Parse("2006-01-02", trimmed)
	if err != nil {
		return time.Time{}, fmt.Errorf("invalid day %q: %w", day, err)
	}
	y, m, d := parsed.Date()
	return c.startOfDate(y, m, d), nil
}

// AddDayStarts 从给定时刻所在站点自然日按纯自然日偏移 delta 天，返回目标自然日首个有效起点。
// 绝不因 DST 23h/25h 日而偏移。
func (c *Calendar) AddDayStarts(base time.Time, deltaDays int) time.Time {
	y, m, d := base.In(c.Location()).Date()
	ty, tm, td := time.Date(y, m, d, 0, 0, 0, 0, time.UTC).AddDate(0, 0, deltaDays).Date()
	return c.startOfDate(ty, tm, td)
}

// AddCalendarDays 先把 base 转换到站点业务时区，再按自然日历推进 days 天（保留会员续期日历天语义）。
func (c *Calendar) AddCalendarDays(base time.Time, days int) time.Time {
	return base.In(c.Location()).AddDate(0, 0, days)
}

// NextDailyOccurrence 计算 now 之后站点业务时区下一次合法的 hour:minute 触发时刻。
//   - 春跳跳过 hour:minute（如纽约 02:30 春跳日）时，对齐到跳变后的首个合法瞬间（03:00）；
//   - 秋拨重复 hour:minute（如纽约 01:30 秋拨日）时，仅取当日第一次出现；若 now 已达到或超过首次出现，
//     直接推进至次日，避免在第二次重复本地小时连发。
func (c *Calendar) NextDailyOccurrence(now time.Time, hour, minute int) time.Time {
	if hour < 0 || hour > 23 || minute < 0 || minute > 59 {
		return now
	}
	loc := c.Location()
	y, m, d := now.In(loc).Date()
	candidate := c.occurrenceOnDate(y, m, d, hour, minute)
	if candidate.After(now) {
		return candidate
	}
	ny, nm, nd := time.Date(y, m, d, 0, 0, 0, 0, time.UTC).AddDate(0, 0, 1).Date()
	return c.occurrenceOnDate(ny, nm, nd, hour, minute)
}

// startOfDate 精确求解 (year, month, day) 在站点 Location 内的首个合法瞬间：
// 常规非午夜跳变日走 O(1) 快速路径；遇到午夜 DST 跳过或重复时使用纳秒级二分定位精确日界。
func (c *Calendar) startOfDate(year int, month time.Month, day int) time.Time {
	loc := c.Location()
	targetOrd := dateOrdinal(year, month, day)

	cand := time.Date(year, month, day, 0, 0, 0, 0, loc)
	candLocal := cand.In(loc)
	if dateOrdinalFromTime(candLocal) == targetOrd &&
		candLocal.Hour() == 0 && candLocal.Minute() == 0 && candLocal.Second() == 0 &&
		dateOrdinalFromTime(candLocal.Add(-time.Nanosecond).In(loc)) < targetOrd {
		return candLocal
	}

	// 定位必然严格早于目标日的下界 lo 与不早于目标日的上界 hi。
	lo := cand.Add(-4 * time.Hour)
	for dateOrdinalFromTime(lo.In(loc)) >= targetOrd {
		lo = lo.Add(-6 * time.Hour)
	}
	hi := cand.Add(4 * time.Hour)
	for dateOrdinalFromTime(hi.In(loc)) < targetOrd {
		hi = hi.Add(6 * time.Hour)
	}

	// 二分查找最小的 t ∈ (lo, hi] 使得 dateOrdinal(t.In(loc)) >= targetOrd。
	loNs := lo.UnixNano()
	hiNs := hi.UnixNano()
	for loNs+1 < hiNs {
		mid := loNs + (hiNs-loNs)/2
		if dateOrdinalFromTime(time.Unix(0, mid).In(loc)) >= targetOrd {
			hiNs = mid
		} else {
			loNs = mid
		}
	}
	return time.Unix(0, hiNs).In(loc)
}

// occurrenceOnDate 返回给定自然日内首个本地壁钟时间 >= hour:minute 的合法瞬间。
// 若该壁钟时间在春跳中被跳过，返回跳变后的首个合法瞬间；若在秋拨中重复，返回第一次出现的瞬间。
func (c *Calendar) occurrenceOnDate(year int, month time.Month, day, hour, minute int) time.Time {
	loc := c.Location()
	dayStart := c.startOfDate(year, month, day)
	ny, nm, nd := time.Date(year, month, day, 0, 0, 0, 0, time.UTC).AddDate(0, 0, 1).Date()
	nextDayStart := c.startOfDate(ny, nm, nd)

	targetSeconds := hour*3600 + minute*60

	// 检查 dayStart 本身是否已到达/超过目标壁钟（如午夜跳变且请求 00:30）。
	if wallSeconds(dayStart) >= targetSeconds {
		return dayStart
	}

	// 在 [dayStart, nextDayStart) 内按秒扫描可能存在秋拨重复或春跳跳过的边界：
	// 由于自然日长度最多 26 小时，先测快速路径（常规无 DST 偏移变化日直接 O(1) 返回）。
	_, startOff := dayStart.Zone()
	_, endOff := nextDayStart.Add(-time.Second).In(loc).Zone()
	if startOff == endOff {
		cand := time.Date(year, month, day, hour, minute, 0, 0, loc)
		if !cand.Before(dayStart) && cand.Before(nextDayStart) {
			return cand
		}
	}

	// 发生 DST 偏移变化的自然日：先找首个 wallSeconds >= targetSeconds 的分钟级瞬间。
	// 因为所有 IANA 规则偏移跳变均落在整分钟（绝大多数为整小时/半小时），按分钟遍历整日（最多 1560 步）
	// 必然命中第一次出现（秋拨）或跳变后的首个合法分钟（春跳），精确且零假设。
	for cur := dayStart; cur.Before(nextDayStart); cur = cur.Add(time.Minute) {
		local := cur.In(loc)
		if wallSeconds(local) >= targetSeconds {
			return local
		}
	}
	return nextDayStart
}

func wallSeconds(t time.Time) int {
	h, m, s := t.Clock()
	return h*3600 + m*60 + s
}

func dateOrdinal(year int, month time.Month, day int) int {
	return year*10000 + int(month)*100 + day
}

func dateOrdinalFromTime(t time.Time) int {
	y, m, d := t.Date()
	return dateOrdinal(y, m, d)
}

// Clock 抽象当前时间读取，支持生产 RealClock 与测试 FixedClock 可控推进。
type Clock interface {
	Now() time.Time
}

// RealClock 返回真实系统时间。
type RealClock struct{}

// Now 返回当前时间。
func (RealClock) Now() time.Time { return time.Now() }

// FixedClock 是并发安全的可控测试时钟。
type FixedClock struct {
	mu  sync.RWMutex
	now time.Time
}

// NewFixedClock 创建初始值为 now 的可控时钟。
func NewFixedClock(now time.Time) *FixedClock {
	return &FixedClock{now: now}
}

// Now 返回当前固定时间。
func (c *FixedClock) Now() time.Time {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.now
}

// Set 重置时钟时刻。
func (c *FixedClock) Set(now time.Time) {
	c.mu.Lock()
	c.now = now
	c.mu.Unlock()
}

// Advance 将时钟向前推进 d。
func (c *FixedClock) Advance(d time.Duration) time.Time {
	c.mu.Lock()
	c.now = c.now.Add(d)
	next := c.now
	c.mu.Unlock()
	return next
}

type calendarContextKey struct{}

// ContextWithCalendar 将已加载的不可变站点业务日历附加到 context。
func ContextWithCalendar(ctx context.Context, cal *Calendar) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	if cal == nil {
		return ctx
	}
	return context.WithValue(ctx, calendarContextKey{}, cal)
}

// CalendarFromContext 从 context 中读取附加的站点业务日历。
func CalendarFromContext(ctx context.Context) *Calendar {
	if ctx == nil {
		return nil
	}
	cal, _ := ctx.Value(calendarContextKey{}).(*Calendar)
	return cal
}

// StartOf 返回 t 所在本地日历日的午夜时刻（time.Local）。
// 仅保留以兼容历史孤立单测；所有业务路径必须改用显式 *Calendar。
func StartOf(t time.Time) time.Time {
	y, m, d := t.Local().Date()
	return time.Date(y, m, d, 0, 0, 0, 0, time.Local)
}

// Same 判断 a、b 是否落在同一个本地日历日。
// 仅保留以兼容历史孤立单测；所有业务路径必须改用显式 *Calendar。
func Same(a, b time.Time) bool {
	ay, am, ad := a.Local().Date()
	by, bm, bd := b.Local().Date()
	return ay == by && am == bm && ad == bd
}
