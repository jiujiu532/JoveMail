package httpapi

import (
	"sort"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	appdb "jovemail/internal/db"
	"jovemail/internal/localday"
	"jovemail/internal/models"
)

const publicStatsTTL = 60 * time.Second

// publicStats 是匿名运营总量。字段白名单固定，60s 内存缓存避免 SQLite COUNT 被轮询打满。
func (h *Handler) publicStats(c *gin.Context) {
	c.Header("Cache-Control", "public, max-age=60")
	if data, hit := h.lookupPublicStatsCache(); hit {
		ok(c, data)
		return
	}
	data := h.computePublicStats()
	h.storePublicStatsCache(data)
	ok(c, data)
}

func (h *Handler) lookupPublicStatsCache() (gin.H, bool) {
	now := h.now()
	h.publicStatsMu.Lock()
	defer h.publicStatsMu.Unlock()
	if h.publicStatsCached == nil || now.Before(h.publicStatsCachedAt) || now.Sub(h.publicStatsCachedAt) >= publicStatsTTL {
		return nil, false
	}
	return h.publicStatsCached, true
}

func (h *Handler) storePublicStatsCache(data gin.H) {
	now := h.now()
	h.publicStatsMu.Lock()
	h.publicStatsCached = data
	h.publicStatsCachedAt = now
	h.publicStatsMu.Unlock()
}

func (h *Handler) computePublicStats() gin.H {
	now := h.now()
	calStatus, confirmedCal, _, _ := h.siteCalendarState()
	cal := confirmedCal
	businessTZ := ""
	if calStatus == "confirmed" && cal != nil {
		businessTZ = cal.Name()
	} else {
		cal = h.calendar()
	}
	today, _ := cal.DayBounds(now)
	todayKey := cal.DayKey(now)
	todayCond, todayArg := appdb.TimestampAtOrAfterExpr(h.DB, "created_at", today)

	var users, domains, verifiedDomains, mailboxes, apiCallsToday, publicDomains int64
	h.DB.Model(&models.User{}).Where("enabled = ?", true).Count(&users)
	h.DB.Model(&models.Domain{}).Count(&domains)
	h.DB.Model(&models.Domain{}).Where("mx_verified = ?", true).Count(&verifiedDomains)
	h.DB.Model(&models.Domain{}).Where("mode = ?", models.DomainModePublic).Count(&publicDomains)
	h.DB.Model(&models.Mailbox{}).Count(&mailboxes)
	h.DB.Model(&models.APIUsageLog{}).Where(todayCond, todayArg).Count(&apiCallsToday)

	// 第一方总量：历史走日表 SUM，今日走 live COUNT。
	// 不复用 adminMessageCountBefore：那条路径会对历史 messages 再扫一遍全表 COUNT。
	// 公开 messages 只统计域名邮箱的来信。
	var messages int64
	if h.DB.Migrator().HasTable(&models.MessageDailyStat{}) {
		h.DB.Model(&models.MessageDailyStat{}).
			Select("COALESCE(SUM(message_count), 0)").
			Where("day < ?", todayKey).
			Scan(&messages)
	}
	var todayLive int64
	h.DB.Unscoped().Model(&models.Message{}).
		Where("remote_connection_id IS NULL AND "+todayCond, todayArg).
		Count(&todayLive)
	messages += todayLive

	return gin.H{
		"business_timezone":  businessTZ,
		"users":              users,
		"domains":            domains,
		"verified_domains":   verifiedDomains,
		"public_domains":     publicDomains,
		"mailboxes":          mailboxes,
		"messages":           messages,
		"api_calls_today":    apiCallsToday,
		"hourly_mailboxes":   h.publicStatsHourlyMailboxes(cal, now, today),
		"series_7d":          h.publicStatsSeries7d(cal, today),
		"top_public_domains": h.publicStatsTopPublicDomains(today),
	}
}

// publicStatsHourlyMailboxes 按站点业务时区自然日与壁钟小时分桶：
// 绝不以 today + (hour+1)*time.Hour 构造上界，避免在 23h 春跳日越界到次日或 25h 秋拨日漏掉末尾 1 小时；
// 使用闭区间 [today, now] 避免在 PostgreSQL 微秒精度列上因 +1ns 截断漏计当前时刻记录。
func (h *Handler) publicStatsHourlyMailboxes(cal *localday.Calendar, now, today time.Time) []int64 {
	nowLocal := now.In(cal.Location())
	currentHour := nowLocal.Hour()
	cond, args := appdb.TimestampInclusiveEndRangeExpr(h.DB, "created_at", today, now)
	return bucketTimesByHour(h.pluckCreatedAt(&models.Mailbox{}, cond, args...), cal, cal.DayKey(now), currentHour)
}

func (h *Handler) publicStatsSeries7d(cal *localday.Calendar, today time.Time) gin.H {
	days := make([]string, 7)
	earliest := cal.AddDayStarts(today, -6)
	end := cal.AddDayStarts(today, 1)
	for i := 0; i < 7; i++ {
		days[i] = cal.DayKey(cal.AddDayStarts(earliest, i))
	}
	rangeCond, rangeArgs := appdb.TimestampRangeExpr(h.DB, "created_at", earliest, end)
	userArgs := append([]any{true}, rangeArgs...)
	return gin.H{
		"days":      days,
		"mailboxes": bucketTimesByCalendarDay(h.pluckCreatedAt(&models.Mailbox{}, rangeCond, rangeArgs...), cal, earliest, 7),
		"api_calls": bucketTimesByCalendarDay(h.pluckCreatedAt(&models.APIUsageLog{}, rangeCond, rangeArgs...), cal, earliest, 7),
		"users":     bucketTimesByCalendarDay(h.pluckCreatedAt(&models.User{}, "enabled = ? AND "+rangeCond, userArgs...), cal, earliest, 7),
	}
}

func (h *Handler) publicStatsTopPublicDomains(today time.Time) []gin.H {
	type scored struct {
		Domain string
		Total  int64
		Today  int64
	}
	var rows []scored
	todayCond, todayArg := appdb.TimestampAtOrAfterExpr(h.DB, "mailboxes.created_at", today)
	h.DB.Model(&models.Mailbox{}).
		Select("domains.domain AS domain, COUNT(*) AS total, SUM(CASE WHEN "+todayCond+" THEN 1 ELSE 0 END) AS today", todayArg).
		Joins("JOIN domains ON domains.id = mailboxes.domain_id").
		Where("domains.mode = ?", models.DomainModePublic).
		Group("domains.id, domains.domain").
		Scan(&rows)
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].Total == rows[j].Total {
			return rows[i].Today > rows[j].Today
		}
		return rows[i].Total > rows[j].Total
	})
	if len(rows) > 10 {
		rows = rows[:10]
	}
	out := make([]gin.H, 0, len(rows))
	for _, row := range rows {
		out = append(out, gin.H{
			"label": maskPublicDomainLabel(row.Domain),
			"total": row.Total,
			"today": row.Today,
		})
	}
	return out
}

func (h *Handler) pluckCreatedAt(model any, query string, args ...any) []time.Time {
	var times []time.Time
	h.DB.Model(model).Where(query, args...).Pluck("created_at", &times)
	return times
}

func bucketTimesByHour(times []time.Time, cal *localday.Calendar, todayKey string, currentHour int) []int64 {
	hourly := make([]int64, 24)
	loc := cal.Location()
	for _, t := range times {
		local := t.In(loc)
		if local.Format("2006-01-02") != todayKey {
			continue
		}
		hour := local.Hour()
		if hour < 0 || hour >= 24 || hour > currentHour {
			continue
		}
		hourly[hour]++
	}
	return hourly
}

func bucketTimesByCalendarDay(times []time.Time, cal *localday.Calendar, earliest time.Time, days int) []int64 {
	out := make([]int64, days)
	index := make(map[string]int, days)
	for i := 0; i < days; i++ {
		index[cal.DayKey(cal.AddDayStarts(earliest, i))] = i
	}
	for _, t := range times {
		if i, ok := index[cal.DayKey(t)]; ok {
			out[i]++
		}
	}
	return out
}

// maskPublicDomainLabel 只保留首标签前 3 个字符与 TLD，避免公开排行泄露完整域名。
func maskPublicDomainLabel(domain string) string {
	domain = strings.TrimSpace(domain)
	if domain == "" {
		return "***"
	}
	labels := strings.Split(domain, ".")
	first := labels[0]
	runes := []rune(first)
	prefixLen := 3
	if len(runes) < prefixLen {
		prefixLen = len(runes)
	}
	prefix := string(runes[:prefixLen])
	if len(labels) == 1 {
		return prefix + "***"
	}
	return prefix + "***." + labels[len(labels)-1]
}
