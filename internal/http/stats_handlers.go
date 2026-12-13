package httpapi

import (
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/version"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func (h *Handler) versionInfo(c *gin.Context) {
	ok(c, gin.H{
		"version":   version.Version,
		"commit":    version.Commit,
		"buildTime": version.BuildTime,
	})
}

func (h *Handler) versionCheck(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}

	currentVersion := version.Version

	latestVersion := currentVersion
	updateAvailable := false
	releaseURL := ""

	req, err := http.NewRequestWithContext(c.Request.Context(), "GET", "https://api.github.com/repos/jovemail/jovemail/releases/latest", nil)
	if err == nil {
		req.Header.Set("Accept", "application/vnd.github+json")
		req.Header.Set("User-Agent", "jovemail-version-check")
		resp, fetchErr := http.DefaultClient.Do(req)
		if fetchErr == nil {
			defer resp.Body.Close()
			if resp.StatusCode == 200 {
				var release struct {
					TagName string `json:"tag_name"`
					HTMLURL string `json:"html_url"`
				}
				if json.NewDecoder(resp.Body).Decode(&release) == nil && release.TagName != "" {
					tagVersion := strings.TrimPrefix(release.TagName, "v")
					if tagVersion != "" && tagVersion != currentVersion && currentVersion != "dev" {
						latestVersion = tagVersion
						updateAvailable = true
						releaseURL = release.HTMLURL
					} else if tagVersion != "" {
						latestVersion = tagVersion
					}
				}
			}
		}
	}

	ok(c, gin.H{
		"currentVersion":  currentVersion,
		"latestVersion":   latestVersion,
		"updateAvailable": updateAvailable,
		"releaseURL":      releaseURL,
	})
}

func (h *Handler) stats(c *gin.Context) {
	actor, allowed := h.requireActor(c)
	if !allowed {
		return
	}
	scope := h.scopeMessages(actor)
	domainScope := h.scopeDomains(actor)
	var messages, domains, apiKeys, mailboxes, publicDomains, apiUsageToday int64
	scope.Count(&messages)
	domainScope.Count(&domains)
	publicMailboxCapableDomainQuery(domainScope.Session(&gorm.Session{})).Count(&publicDomains)
	h.scopeAPIKeys(actor).Count(&apiKeys)
	scope.Session(&gorm.Session{}).Distinct("recipient").Count(&mailboxes)
	h.scopeAPIUsage(actor).Where("created_at >= ?", startOfDay(time.Now())).Count(&apiUsageToday)
	data := gin.H{
		"messages":        messages,
		"domains":         domains,
		"api_keys":        apiKeys,
		"mailboxes":       mailboxes,
		"public_domains":  publicDomains,
		"api_calls_today": apiUsageToday,
	}
	if currentAPIKey(c) == nil {
		// 旧 mailboxes 统计有信的收件地址，持有数另计，管理员在个人工作区也只看本人。
		ownerID, hasOwner := actor.ownerID()
		if !hasOwner || ownerID == 0 {
			fail(c, http.StatusUnauthorized, "login required")
			return
		}
		held, err := quota.CountUnexpiredMailboxes(h.DB, ownerID, time.Now())
		if err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		data["held_domain_mailboxes"] = held
		var visibleDomains []models.Domain
		if err := domainScope.Session(&gorm.Session{}).Order("domain asc").Find(&visibleDomains).Error; err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		data["domain_list"] = availableDomainDTOsWithCountsOrEmpty(h.DB, visibleDomains)
		webOK(c, data)
		return
	}
	publicOK(c, data)
}

const maxCustomTimeseriesDays = 366

func parseTimeseriesWindow(c *gin.Context, defaultDays, maxDays int) (time.Time, int, string) {
	startRaw := strings.TrimSpace(c.Query("start"))
	endRaw := strings.TrimSpace(c.Query("end"))
	today := startOfDay(time.Now())

	if startRaw != "" || endRaw != "" {
		endDay := today
		if endRaw != "" {
			parsedEnd, err := time.ParseInLocation("2006-01-02", endRaw, time.Local)
			if err != nil {
				return time.Time{}, 0, "invalid end date, expected YYYY-MM-DD"
			}
			endDay = startOfDay(parsedEnd)
		}

		startDay := endDay.AddDate(0, 0, -(defaultDays - 1))
		if startRaw != "" {
			parsedStart, err := time.ParseInLocation("2006-01-02", startRaw, time.Local)
			if err != nil {
				return time.Time{}, 0, "invalid start date, expected YYYY-MM-DD"
			}
			startDay = startOfDay(parsedStart)
		}

		if startDay.After(endDay) {
			return time.Time{}, 0, "start date must not be after end date"
		}

		sy, sm, sd := startDay.Date()
		ey, em, ed := endDay.Date()
		startUTC := time.Date(sy, sm, sd, 0, 0, 0, 0, time.UTC)
		endUTC := time.Date(ey, em, ed, 0, 0, 0, 0, time.UTC)
		days := int(endUTC.Sub(startUTC)/(24*time.Hour)) + 1
		if days < 1 || days > maxCustomTimeseriesDays {
			return time.Time{}, 0, "date range must be between 1 and 366 days"
		}
		return startDay, days, ""
	}

	days := parseLimit(c.Query("days"), defaultDays, maxDays)
	if days < 2 {
		days = 7
	}
	earliest := today.AddDate(0, 0, -(days - 1))
	return earliest, days, ""
}

func (h *Handler) statsTimeseries(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	actor := &requestActor{User: user}
	earliest, days, errMsg := parseTimeseriesWindow(c, 30, 90)
	if errMsg != "" {
		fail(c, http.StatusBadRequest, errMsg)
		return
	}
	ok(c, h.statsTimeseriesDataRange(
		earliest,
		days,
		h.scopeMessages(actor),
		h.scopeAPIUsage(actor),
		h.scopeDomains(actor),
	))
}

func (h *Handler) statsTimeseriesData(days int, messageScope, apiScope, domainScope *gorm.DB) gin.H {
	today := startOfDay(time.Now())
	earliest := today.AddDate(0, 0, -(days - 1))
	return h.statsTimeseriesDataRange(earliest, days, messageScope, apiScope, domainScope)
}

func (h *Handler) statsTimeseriesDataRange(earliest time.Time, days int, messageScope, apiScope, domainScope *gorm.DB) gin.H {
	earliest = startOfDay(earliest)
	labels := make([]string, days)
	messages := make([]int64, days)
	apiCalls := make([]int64, days)
	domains := make([]int64, days)

	var totalDomainsBeforeWindow int64
	domainScope.Session(&gorm.Session{}).Where("created_at < ?", earliest).Count(&totalDomainsBeforeWindow)
	runningDomains := totalDomainsBeforeWindow

	for i := 0; i < days; i++ {
		dayStart := earliest.AddDate(0, 0, i)
		dayEnd := dayStart.AddDate(0, 0, 1)
		labels[i] = dayStart.Format("2006-01-02")
		var msgCount, apiCount, domainAdded int64
		messageScope.Session(&gorm.Session{}).Where("created_at >= ? AND created_at < ?", dayStart, dayEnd).Count(&msgCount)
		apiScope.Session(&gorm.Session{}).Where("created_at >= ? AND created_at < ?", dayStart, dayEnd).Count(&apiCount)
		domainScope.Session(&gorm.Session{}).Where("created_at >= ? AND created_at < ?", dayStart, dayEnd).Count(&domainAdded)
		runningDomains += domainAdded
		messages[i] = msgCount
		apiCalls[i] = apiCount
		domains[i] = runningDomains
	}
	return gin.H{
		"days":      labels,
		"messages":  messages,
		"domains":   domains,
		"api_calls": apiCalls,
	}
}

func (h *Handler) adminStats(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	now := time.Now()
	today := startOfDay(now)
	var totalMessages, mailboxes, publicMailboxes, privateMailboxes, activeDomains, failedDomains, pendingDomains, totalDomains, usageToday int64
	var publicDomains, privateDomains, inactiveDomains, verifiedDomains, expiringDomains, expiredDomains int64
	var users, adminUsers, regularUsers, enabledUsers, disabledUsers, apiKeys, activeAPIKeys, disabledAPIKeys, staleDomains int64
	var remoteMessages, publicMessages, remoteConnections, remoteHealthy, remoteDegraded, remoteReauth, remoteInitial int64
	firstPartyMessageScope(h.DB).Count(&totalMessages)
	remoteMessageScope(h.DB).Count(&remoteMessages)
	publicMailboxMessageScope(h.DB).Count(&publicMessages)
	remoteConnections, remoteHealthy, remoteDegraded, remoteReauth, remoteInitial = h.adminRemoteConnectionStatusCounts()
	h.DB.Model(&models.Mailbox{}).Count(&mailboxes)
	h.DB.Model(&models.Mailbox{}).
		Joins("JOIN domains ON domains.id = mailboxes.domain_id").
		Where("domains.mode = ?", models.DomainModePublic).
		Count(&publicMailboxes)
	h.DB.Model(&models.Mailbox{}).
		Joins("JOIN domains ON domains.id = mailboxes.domain_id").
		Where("domains.mode = ?", models.DomainModePrivate).
		Count(&privateMailboxes)
	h.DB.Model(&models.Domain{}).Count(&totalDomains)
	h.DB.Model(&models.Domain{}).Where("mode = ?", models.DomainModePublic).Count(&publicDomains)
	h.DB.Model(&models.Domain{}).Where("mode = ?", models.DomainModePrivate).Count(&privateDomains)
	h.DB.Model(&models.Domain{}).Where("active = ?", true).Count(&activeDomains)
	h.DB.Model(&models.Domain{}).Where("active = ?", false).Count(&inactiveDomains)
	h.DB.Model(&models.Domain{}).Where("mx_verified = ?", true).Count(&verifiedDomains)
	h.DB.Model(&models.Domain{}).Where("active = ? AND mx_verified = ?", true, false).Count(&failedDomains)
	h.DB.Model(&models.Domain{}).Where("active = ? AND first_verified_at IS NULL AND pending_delete_at IS NOT NULL", true).Count(&pendingDomains)
	h.DB.Model(&models.Domain{}).Where("last_mx_check_at IS NULL OR last_mx_check_at < ?", now.Add(-24*time.Hour)).Count(&staleDomains)
	h.DB.Model(&models.Domain{}).Where("domain_expires_at IS NOT NULL AND domain_expires_at >= ? AND domain_expires_at < ?", now, now.AddDate(0, 0, 30)).Count(&expiringDomains)
	h.DB.Model(&models.Domain{}).Where("domain_expires_at IS NOT NULL AND domain_expires_at < ?", now).Count(&expiredDomains)
	h.DB.Model(&models.User{}).Count(&users)
	h.DB.Model(&models.User{}).Where("role = ?", models.UserRoleAdmin).Count(&adminUsers)
	h.DB.Model(&models.User{}).Where("role = ?", models.UserRoleUser).Count(&regularUsers)
	h.DB.Model(&models.User{}).Where("enabled = ?", true).Count(&enabledUsers)
	h.DB.Model(&models.User{}).Where("enabled = ?", false).Count(&disabledUsers)
	h.DB.Model(&models.APIKey{}).Count(&apiKeys)
	h.DB.Model(&models.APIKey{}).Where("enabled = ?", true).Count(&activeAPIKeys)
	h.DB.Model(&models.APIKey{}).Where("enabled = ?", false).Count(&disabledAPIKeys)
	h.DB.Model(&models.APIUsageLog{}).Where("created_at >= ?", today).Count(&usageToday)
	ok(c, gin.H{
		"messages":                                    totalMessages,
		"first_party_messages":                        totalMessages,
		"remote_messages":                             remoteMessages,
		"public_messages":                             publicMessages,
		"remote_connections":                          remoteConnections,
		"remote_connections_healthy":                  remoteHealthy,
		"remote_connections_degraded":                 remoteDegraded,
		"remote_connections_reauthorization_required": remoteReauth,
		"remote_connections_initial":                  remoteInitial,
		"mailboxes":                                   mailboxes,
		"public_mailboxes":                            publicMailboxes,
		"private_mailboxes":                           privateMailboxes,
		"total_domains":                               totalDomains,
		"public_domains":                              publicDomains,
		"private_domains":                             privateDomains,
		"active_domains":                              activeDomains,
		"inactive_domains":                            inactiveDomains,
		"verified_domains":                            verifiedDomains,
		"failed_domains":                              failedDomains,
		"pending_domains":                             pendingDomains,
		"stale_domains":                               staleDomains,
		"expiring_domains":                            expiringDomains,
		"expired_domains":                             expiredDomains,
		"users":                                       users,
		"admin_users":                                 adminUsers,
		"regular_users":                               regularUsers,
		"enabled_users":                               enabledUsers,
		"disabled_users":                              disabledUsers,
		"api_keys":                                    apiKeys,
		"active_api_keys":                             activeAPIKeys,
		"disabled_api_keys":                           disabledAPIKeys,
		"api_usage_today":                             usageToday,
		"growth": gin.H{
			"today":        h.adminCreatedCountsSince(today),
			"last_7_days":  h.adminCreatedCountsSince(today.AddDate(0, 0, -6)),
			"last_30_days": h.adminCreatedCountsSince(today.AddDate(0, 0, -29)),
			"last_90_days": h.adminCreatedCountsSince(today.AddDate(0, 0, -89)),
		},
		"dev_mode":                h.Config.DevMode,
		"expected_mx":             h.Config.ExpectedMX,
		"message_retention_hours": int64(h.Config.MessageRetention / time.Hour),
	})
}

func (h *Handler) adminStatsTimeseries(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	earliest, days, errMsg := parseTimeseriesWindow(c, 7, 90)
	if errMsg != "" {
		fail(c, http.StatusBadRequest, errMsg)
		return
	}
	ok(c, h.adminStatsTimeseriesDataRange(earliest, days))
}

func (h *Handler) adminCreatedCountsSince(since time.Time) gin.H {
	var mailboxes, domains, users, apiCalls, remoteMessages, publicMessages int64
	h.DB.Model(&models.Mailbox{}).Where("created_at >= ?", since).Count(&mailboxes)
	h.DB.Model(&models.Domain{}).Where("created_at >= ?", since).Count(&domains)
	h.DB.Model(&models.User{}).Where("created_at >= ?", since).Count(&users)
	h.DB.Model(&models.APIUsageLog{}).Where("created_at >= ?", since).Count(&apiCalls)
	remoteMessageScope(h.DB).Where("created_at >= ?", since).Count(&remoteMessages)
	publicMailboxMessageScope(h.DB).Where("created_at >= ?", since).Count(&publicMessages)
	return gin.H{
		"messages":        h.adminMessageCountSince(since),
		"remote_messages": remoteMessages,
		"public_messages": publicMessages,
		"mailboxes":       mailboxes,
		"domains":         domains,
		"users":           users,
		"api_calls":       apiCalls,
	}
}

func (h *Handler) adminStatsTimeseriesData(days int) gin.H {
	today := startOfDay(time.Now())
	earliest := today.AddDate(0, 0, -(days - 1))
	return h.adminStatsTimeseriesDataRange(earliest, days)
}

func (h *Handler) adminStatsTimeseriesDataRange(earliest time.Time, days int) gin.H {
	earliest = startOfDay(earliest)
	labels := make([]string, days)
	messages := make([]int64, days)
	messageTotals := make([]int64, days)
	newRemoteMessages := make([]int64, days)
	newPublicMessages := make([]int64, days)
	apiCalls := make([]int64, days)
	domains := make([]int64, days)
	newDomains := make([]int64, days)
	mailboxes := make([]int64, days)
	newMailboxes := make([]int64, days)
	users := make([]int64, days)
	newUsers := make([]int64, days)
	messageAdds := h.adminMessageCountsByDay(earliest, days)

	var runningMessages, runningDomains, runningMailboxes, runningUsers int64
	runningMessages = h.adminMessageCountBefore(earliest)
	h.DB.Model(&models.Domain{}).Where("created_at < ?", earliest).Count(&runningDomains)
	h.DB.Model(&models.Mailbox{}).Where("created_at < ?", earliest).Count(&runningMailboxes)
	h.DB.Model(&models.User{}).Where("created_at < ?", earliest).Count(&runningUsers)

	for i := 0; i < days; i++ {
		dayStart := earliest.AddDate(0, 0, i)
		dayEnd := dayStart.AddDate(0, 0, 1)
		labels[i] = dayStart.Format("2006-01-02")

		messageAdded := messageAdds[i]
		var remoteAdded, publicAdded, apiCount, domainAdded, mailboxAdded, userAdded int64
		remoteMessageScope(h.DB).Where("created_at >= ? AND created_at < ?", dayStart, dayEnd).Count(&remoteAdded)
		publicMailboxMessageScope(h.DB).Where("created_at >= ? AND created_at < ?", dayStart, dayEnd).Count(&publicAdded)
		h.DB.Model(&models.APIUsageLog{}).Where("created_at >= ? AND created_at < ?", dayStart, dayEnd).Count(&apiCount)
		h.DB.Model(&models.Domain{}).Where("created_at >= ? AND created_at < ?", dayStart, dayEnd).Count(&domainAdded)
		h.DB.Model(&models.Mailbox{}).Where("created_at >= ? AND created_at < ?", dayStart, dayEnd).Count(&mailboxAdded)
		h.DB.Model(&models.User{}).Where("created_at >= ? AND created_at < ?", dayStart, dayEnd).Count(&userAdded)

		runningMessages += messageAdded
		runningDomains += domainAdded
		runningMailboxes += mailboxAdded
		runningUsers += userAdded
		messages[i] = messageAdded
		messageTotals[i] = runningMessages
		newRemoteMessages[i] = remoteAdded
		newPublicMessages[i] = publicAdded
		apiCalls[i] = apiCount
		newDomains[i] = domainAdded
		domains[i] = runningDomains
		newMailboxes[i] = mailboxAdded
		mailboxes[i] = runningMailboxes
		newUsers[i] = userAdded
		users[i] = runningUsers
	}

	return gin.H{
		"days":                labels,
		"messages":            messages,
		"message_totals":      messageTotals,
		"new_messages":        messages,
		"new_remote_messages": newRemoteMessages,
		"new_public_messages": newPublicMessages,
		"domains":             domains,
		"new_domains":         newDomains,
		"mailboxes":           mailboxes,
		"new_mailboxes":       newMailboxes,
		"users":               users,
		"new_users":           newUsers,
		"api_calls":           apiCalls,
	}
}

func (h *Handler) adminMessageCountSince(since time.Time) int64 {
	start := startOfDay(since)
	today := startOfDay(time.Now())
	days := 1
	for day := start; day.Before(today); day = day.AddDate(0, 0, 1) {
		days++
	}
	counts := h.adminMessageCountsByDay(start, days)
	var total int64
	for _, count := range counts {
		total += count
	}
	return total
}

func (h *Handler) adminMessageCountBefore(cutoff time.Time) int64 {
	dayKey := startOfDay(cutoff).Format("2006-01-02")
	var statTotal int64
	if h.DB.Migrator().HasTable(&models.MessageDailyStat{}) {
		h.DB.Model(&models.MessageDailyStat{}).
			Select("COALESCE(SUM(message_count), 0)").
			Where("day < ?", dayKey).
			Scan(&statTotal)
	}
	var liveTotal int64
	h.DB.Unscoped().Model(&models.Message{}).Where("remote_connection_id IS NULL AND public_mailbox_id IS NULL AND created_at < ?", cutoff).Count(&liveTotal)
	if liveTotal > statTotal {
		return liveTotal
	}
	return statTotal
}

func (h *Handler) adminMessageCountsByDay(earliest time.Time, days int) []int64 {
	counts := make([]int64, days)
	if days <= 0 {
		return counts
	}
	dayIndex := make(map[string]int, days)
	for i := 0; i < days; i++ {
		dayIndex[earliest.AddDate(0, 0, i).Format("2006-01-02")] = i
	}

	if h.DB.Migrator().HasTable(&models.MessageDailyStat{}) {
		latest := earliest.AddDate(0, 0, days-1).Format("2006-01-02")
		var rows []models.MessageDailyStat
		if err := h.DB.Model(&models.MessageDailyStat{}).
			Where("day >= ? AND day <= ?", earliest.Format("2006-01-02"), latest).
			Find(&rows).Error; err == nil {
			for _, row := range rows {
				if index, ok := dayIndex[row.Day]; ok && row.MessageCount > counts[index] {
					counts[index] = row.MessageCount
				}
			}
		}
	}

	for i := 0; i < days; i++ {
		dayStart := earliest.AddDate(0, 0, i)
		dayEnd := dayStart.AddDate(0, 0, 1)
		var liveCount int64
		h.DB.Unscoped().Model(&models.Message{}).Where("remote_connection_id IS NULL AND public_mailbox_id IS NULL AND created_at >= ? AND created_at < ?", dayStart, dayEnd).Count(&liveCount)
		if liveCount > counts[i] {
			counts[i] = liveCount
		}
	}
	return counts
}

func firstPartyMessageScope(db *gorm.DB) *gorm.DB {
	return db.Model(&models.Message{}).Where("remote_connection_id IS NULL AND public_mailbox_id IS NULL")
}

func remoteMessageScope(db *gorm.DB) *gorm.DB {
	return db.Model(&models.Message{}).Where("remote_connection_id IS NOT NULL")
}

func publicMailboxMessageScope(db *gorm.DB) *gorm.DB {
	return db.Model(&models.Message{}).Where("public_mailbox_id IS NOT NULL")
}

func (h *Handler) adminRemoteConnectionStatusCounts() (total, healthy, degraded, reauth, initial int64) {
	type statusCount struct {
		Status string
		Count  int64
	}
	var rows []statusCount
	if err := h.DB.Model(&models.RemoteConnection{}).
		Select("status, COUNT(*) AS count").
		Group("status").
		Scan(&rows).Error; err != nil {
		return 0, 0, 0, 0, 0
	}
	for _, row := range rows {
		total += row.Count
		switch row.Status {
		case "healthy":
			healthy = row.Count
		case "degraded":
			degraded = row.Count
		case "reauthorization_required":
			reauth = row.Count
		case "initial":
			initial = row.Count
		}
	}
	return
}
