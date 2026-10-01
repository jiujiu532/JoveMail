package httpapi

import (
	"sort"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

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
	h.publicStatsMu.Lock()
	defer h.publicStatsMu.Unlock()
	if h.publicStatsCached == nil || time.Since(h.publicStatsCachedAt) >= publicStatsTTL {
		return nil, false
	}
	return h.publicStatsCached, true
}

func (h *Handler) storePublicStatsCache(data gin.H) {
	h.publicStatsMu.Lock()
	h.publicStatsCached = data
	h.publicStatsCachedAt = time.Now()
	h.publicStatsMu.Unlock()
}

func (h *Handler) computePublicStats() gin.H {
	now := time.Now()
	today := startOfDay(now)

	var users, domains, verifiedDomains, mailboxes, apiCallsToday, publicDomains int64
	h.DB.Model(&models.User{}).Where("enabled = ?", true).Count(&users)
	h.DB.Model(&models.Domain{}).Count(&domains)
	h.DB.Model(&models.Domain{}).Where("mx_verified = ?", true).Count(&verifiedDomains)
	h.DB.Model(&models.Domain{}).Where("mode = ?", models.DomainModePublic).Count(&publicDomains)
	h.DB.Model(&models.Mailbox{}).Count(&mailboxes)
	h.DB.Model(&models.APIUsageLog{}).Where("created_at >= ?", today).Count(&apiCallsToday)

	// 第一方总量：历史走日表 SUM，今日走 live COUNT。
	// 不复用 adminMessageCountBefore：那条路径会对历史 messages 再扫一遍全表 COUNT。
	// 远程导入邮件与公共代取信不得计入公开 messages。
	var messages int64
	if h.DB.Migrator().HasTable(&models.MessageDailyStat{}) {
		h.DB.Model(&models.MessageDailyStat{}).
			Select("COALESCE(SUM(message_count), 0)").
			Where("day < ?", today.Format("2006-01-02")).
			Scan(&messages)
	}
	var todayLive int64
	h.DB.Unscoped().Model(&models.Message{}).
		Where("remote_connection_id IS NULL AND public_mailbox_id IS NULL AND created_at >= ?", today).
		Count(&todayLive)
	messages += todayLive

	return gin.H{
		"users":              users,
		"domains":            domains,
		"verified_domains":   verifiedDomains,
		"public_domains":     publicDomains,
		"mailboxes":          mailboxes,
		"messages":           messages,
		"api_calls_today":    apiCallsToday,
		"hourly_mailboxes":   h.publicStatsHourlyMailboxes(now, today),
		"series_7d":          h.publicStatsSeries7d(today),
		"top_public_domains": h.publicStatsTopPublicDomains(today),
	}
}

func (h *Handler) publicStatsHourlyMailboxes(now, today time.Time) []int64 {
	currentHour := now.Hour()
	end := today.Add(time.Duration(currentHour+1) * time.Hour)
	if end.After(now) {
		end = now
	}
	return bucketTimesByHour(h.pluckCreatedAt(&models.Mailbox{}, "created_at >= ? AND created_at < ?", today, end), today, currentHour)
}

func (h *Handler) publicStatsSeries7d(today time.Time) gin.H {
	days := make([]string, 7)
	earliest := today.AddDate(0, 0, -6)
	end := today.AddDate(0, 0, 1)
	for i := 0; i < 7; i++ {
		days[i] = earliest.AddDate(0, 0, i).Format("2006-01-02")
	}
	return gin.H{
		"days":      days,
		"mailboxes": bucketTimesByLocalDay(h.pluckCreatedAt(&models.Mailbox{}, "created_at >= ? AND created_at < ?", earliest, end), earliest, 7),
		"api_calls": bucketTimesByLocalDay(h.pluckCreatedAt(&models.APIUsageLog{}, "created_at >= ? AND created_at < ?", earliest, end), earliest, 7),
		"users":     bucketTimesByLocalDay(h.pluckCreatedAt(&models.User{}, "enabled = ? AND created_at >= ? AND created_at < ?", true, earliest, end), earliest, 7),
	}
}

func (h *Handler) publicStatsTopPublicDomains(today time.Time) []gin.H {
	type scored struct {
		Domain string
		Total  int64
		Today  int64
	}
	var rows []scored
	h.DB.Model(&models.Mailbox{}).
		Select("domains.domain AS domain, COUNT(*) AS total, SUM(CASE WHEN mailboxes.created_at >= ? THEN 1 ELSE 0 END) AS today", today).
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

func bucketTimesByHour(times []time.Time, today time.Time, currentHour int) []int64 {
	hourly := make([]int64, 24)
	loc := today.Location()
	year, month, day := today.Date()
	for _, t := range times {
		local := t.In(loc)
		y, m, d := local.Date()
		if y != year || m != month || d != day {
			continue
		}
		hour := local.Hour()
		if hour > currentHour {
			continue
		}
		hourly[hour]++
	}
	return hourly
}

func bucketTimesByLocalDay(times []time.Time, earliest time.Time, days int) []int64 {
	out := make([]int64, days)
	index := make(map[string]int, days)
	for i := 0; i < days; i++ {
		index[earliest.AddDate(0, 0, i).Format("2006-01-02")] = i
	}
	loc := earliest.Location()
	for _, t := range times {
		if i, ok := index[t.In(loc).Format("2006-01-02")]; ok {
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
