package httpapi

import (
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

	var users, domains, verifiedDomains, mailboxes, apiCallsToday int64
	h.DB.Model(&models.User{}).Where("enabled = ?", true).Count(&users)
	h.DB.Model(&models.Domain{}).Count(&domains)
	h.DB.Model(&models.Domain{}).Where("mx_verified = ?", true).Count(&verifiedDomains)
	h.DB.Model(&models.Mailbox{}).Count(&mailboxes)
	h.DB.Model(&models.APIUsageLog{}).Where("created_at >= ?", today).Count(&apiCallsToday)

	// 第一方总量：历史走日表 SUM，今日走 live COUNT。
	// 不复用 adminMessageCountBefore：那条路径会对历史 messages 再扫一遍全表 COUNT。
	// 远程导入邮件（remote_connection_id 非空）不得计入。
	var messages int64
	if h.DB.Migrator().HasTable(&models.MessageDailyStat{}) {
		h.DB.Model(&models.MessageDailyStat{}).
			Select("COALESCE(SUM(message_count), 0)").
			Where("day < ?", today.Format("2006-01-02")).
			Scan(&messages)
	}
	var todayLive int64
	h.DB.Unscoped().Model(&models.Message{}).
		Where("remote_connection_id IS NULL AND created_at >= ?", today).
		Count(&todayLive)
	messages += todayLive

	return gin.H{
		"users":            users,
		"domains":          domains,
		"verified_domains": verifiedDomains,
		"mailboxes":        mailboxes,
		"messages":         messages,
		"api_calls_today":  apiCallsToday,
	}
}
