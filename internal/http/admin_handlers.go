package httpapi

import (
	"encoding/json"
	"errors"
	"log/slog"
	"math/bits"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/config"
	"jovemail/internal/db"
	"jovemail/internal/emaildelivery"
	"jovemail/internal/jobs"
	"jovemail/internal/models"
	"jovemail/internal/quota"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type adminDomainHealthItem struct {
	models.Domain
	MessageCount int64  `json:"message_count"`
	MailboxCount int64  `json:"mailbox_count"`
	Severity     string `json:"severity"`
	Issue        string `json:"issue"`
	OwnerEmail   string `json:"owner_email,omitempty"`
}

type adminQuotaAlert struct {
	Kind       string     `json:"kind"`
	ID         uint       `json:"id"`
	Label      string     `json:"label"`
	Owner      string     `json:"owner,omitempty"`
	Enabled    bool       `json:"enabled"`
	DailyLimit int64      `json:"daily_limit"`
	UsedToday  int64      `json:"used_today"`
	TotalLimit int64      `json:"total_limit"`
	TotalUsed  int64      `json:"total_used"`
	LastUsedAt *time.Time `json:"last_used_at,omitempty"`
	Severity   string     `json:"severity"`
	Reason     string     `json:"reason"`
}

type auditLogListResponse struct {
	Items      []models.AuditLog `json:"items"`
	Total      int64             `json:"total"`
	Page       int               `json:"page"`
	PerPage    int               `json:"per_page"`
	TotalPages int               `json:"total_pages"`
}

type domainHealthListResponse struct {
	Items      []adminDomainHealthItem `json:"items"`
	Total      int64                   `json:"total"`
	Page       int                     `json:"page"`
	PerPage    int                     `json:"per_page"`
	TotalPages int                     `json:"total_pages"`
}

type adminLoginSettingsInput struct {
	TurnstileEnabled         *bool   `json:"turnstile_enabled"`
	TurnstileSiteKey         *string `json:"turnstile_site_key"`
	TurnstileSecretKey       *string `json:"turnstile_secret_key"`
	PasskeyEnabled           *bool   `json:"passkey_enabled"`
	RegistrationOpen         *bool   `json:"registration_open"`
	EmailRegistrationEnabled *bool   `json:"email_registration_enabled"`
	EmailVerificationMode    *string `json:"email_verification_mode"`
	InternalSenderPrefix     *string `json:"internal_sender_prefix"`
	SMTPHost                 *string `json:"smtp_host"`
	SMTPPort                 *int    `json:"smtp_port"`
	SMTPSecurity             *string `json:"smtp_security"`
	SMTPUsername             *string `json:"smtp_username"`
	SMTPPassword             *string `json:"smtp_password"`
	SMTPFromName             *string `json:"smtp_from_name"`
	SMTPFromEmail            *string `json:"smtp_from_email"`
}

func (h *Handler) adminDomainHealth(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	page := parsePage(c.Query("page"))
	perPage := parseLimit(c.Query("per_page"), 10, 100)
	now := time.Now()

	query := applyAdminDomainHealthFilters(h.DB.Model(&models.Domain{}), c, now)
	var total int64
	if err := query.Session(&gorm.Session{}).Count(&total).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	totalPages := pageCount(total, perPage)
	if page > totalPages {
		page = totalPages
	}

	var domains []models.Domain
	if err := query.Session(&gorm.Session{}).
		Order(domainHealthOrder(now)).
		Offset((page - 1) * perPage).
		Limit(perPage).
		Find(&domains).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	messageCounts := messageCountsByDomain(h.DB, domains)
	mailboxCounts := mailboxCountsByDomainID(h.DB, domains)
	ownerEmails, err := domainOwnerEmails(h.DB, domains)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	items := make([]adminDomainHealthItem, 0, len(domains))
	for _, d := range domains {
		severity, issue := classifyDomainHealth(d, now)
		items = append(items, adminDomainHealthItem{
			Domain:       d,
			MessageCount: messageCounts[d.Domain],
			MailboxCount: mailboxCounts[d.ID],
			Severity:     severity,
			Issue:        issue,
			OwnerEmail:   ownerEmails[domainOwnerID(d.OwnerID)],
		})
	}

	ok(c, domainHealthListResponse{
		Items:      items,
		Total:      total,
		Page:       page,
		PerPage:    perPage,
		TotalPages: totalPages,
	})
}

func (h *Handler) adminCheckDomainMX(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	d, found := h.adminDomainByID(c)
	if !found {
		return
	}
	h.checkDomainMX(c, d)
}

func (h *Handler) patchAdminDomain(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	d, found := h.adminDomainByID(c)
	if !found {
		return
	}
	var input domainPatchInput
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if input.Mode != "" && input.Mode != d.Mode && (domainInSupply(d) || (d.OwnerID != nil && *d.OwnerID != currentUser(c).ID)) {
		fail(c, http.StatusConflict, "cannot change the mode of a supplied or personally owned domain")
		return
	}
	applyDomainPatch(&d, input, true)
	if err := h.DB.Save(&d).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.audit("domain.patch", actor(c), d.Domain, "")
	ok(c, domainWithCount(h.DB, d))
}

func (h *Handler) deleteAdminDomain(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	d, found := h.adminDomainByID(c)
	if !found {
		return
	}
	if err := h.deleteDomainWithDependents(d, 0); err != nil {
		if errors.Is(err, errProtectedDomain) {
			fail(c, http.StatusConflict, errProtectedDomain.Error())
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.audit("domain.delete", actor(c), d.Domain, "")
	ok(c, gin.H{"deleted": true})
}

func (h *Handler) adminDomainByID(c *gin.Context) (models.Domain, bool) {
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil || id == 0 {
		fail(c, http.StatusNotFound, "domain not found")
		return models.Domain{}, false
	}
	var d models.Domain
	if err := h.DB.First(&d, "id = ?", id).Error; err != nil {
		fail(c, http.StatusNotFound, "domain not found")
		return models.Domain{}, false
	}
	return d, true
}

func applyAdminDomainHealthFilters(query *gorm.DB, c *gin.Context, now time.Time) *gorm.DB {
	if search := strings.TrimSpace(strings.ToLower(c.Query("q"))); search != "" {
		like := likeContainsLiteral(search)
		query = query.Joins("LEFT JOIN users ON users.id = domains.owner_id").
			Where("(LOWER(domains.domain) LIKE ?"+likeEscapeClause+" OR LOWER(users.email) LIKE ?"+likeEscapeClause+")", like, like)
	}

	switch mode := strings.TrimSpace(c.Query("mode")); mode {
	case models.DomainModePublic, models.DomainModePrivate:
		query = query.Where("domains.mode = ?", mode)
	}

	switch strings.TrimSpace(c.Query("status")) {
	case "active":
		query = query.Where("domains.active = ?", true)
	case "inactive":
		query = query.Where("domains.active = ?", false)
	}

	switch strings.TrimSpace(c.Query("mx")) {
	case "verified":
		query = query.Where("domains.mx_verified = ?", true)
	case "failed":
		query = query.Where("domains.active = ? AND domains.mx_verified = ?", true, false)
	case "wildcard_failed":
		query = query.Where("domains.active = ? AND domains.wildcard_requested = ? AND domains.wildcard_enabled = ?", true, true, false)
	case "unchecked":
		query = query.Where("domains.last_mx_check_at IS NULL")
	case "stale":
		query = query.Where("(domains.last_mx_check_at IS NULL OR domains.last_mx_check_at < ?)", now.Add(-24*time.Hour))
	}

	switch strings.TrimSpace(c.Query("severity")) {
	case "critical":
		query = query.Where("domains.active = ? AND (domains.mx_verified = ? OR domains.domain_expires_at < ?)", true, false, now)
	case "warning":
		query = query.Where(`(domains.active = ? OR (
			domains.active = ?
			AND domains.mx_verified = ?
			AND (
				(domains.domain_expires_at IS NOT NULL AND domains.domain_expires_at >= ? AND domains.domain_expires_at < ?)
				OR domains.last_mx_check_at IS NULL
				OR domains.last_mx_check_at < ?
			)
		))`, false, true, true, now, now.AddDate(0, 0, 30), now.Add(-24*time.Hour))
	case "ok":
		query = query.Where(`domains.active = ?
			AND domains.mx_verified = ?
			AND (domains.domain_expires_at IS NULL OR domains.domain_expires_at >= ?)
			AND domains.last_mx_check_at IS NOT NULL
			AND domains.last_mx_check_at >= ?`, true, true, now.AddDate(0, 0, 30), now.Add(-24*time.Hour))
	}

	return query
}

func domainHealthOrder(now time.Time) clause.OrderBy {
	return clause.OrderBy{
		Expression: clause.Expr{
			SQL: `CASE
				WHEN domains.active = ? THEN CAST(? AS integer)
				WHEN domains.mx_verified = ? THEN CAST(? AS integer)
				WHEN domains.domain_expires_at IS NOT NULL AND domains.domain_expires_at < ? THEN CAST(? AS integer)
				WHEN domains.domain_expires_at IS NOT NULL AND domains.domain_expires_at < ? THEN CAST(? AS integer)
				WHEN domains.last_mx_check_at IS NULL THEN CAST(? AS integer)
				WHEN domains.last_mx_check_at < ? THEN CAST(? AS integer)
				ELSE CAST(? AS integer)
			END DESC, domains.domain ASC`,
			Vars: []interface{}{
				false, severityRank("warning"),
				false, severityRank("critical"),
				now, severityRank("critical"),
				now.AddDate(0, 0, 30), severityRank("warning"),
				severityRank("warning"),
				now.Add(-24 * time.Hour), severityRank("warning"),
				severityRank("ok"),
			},
		},
	}
}

type domainCheckSettingsDTO struct {
	models.DomainCheckSettings
	Resolvers []string                `json:"resolvers"`
	LastRun   *models.DomainCheckRun  `json:"last_run,omitempty"`
	Recent    []models.DomainCheckRun `json:"recent_runs,omitempty"`
}

func (h *Handler) adminDomainCheckSettings(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	settings, err := jobs.EnsureDomainCheckSettings(h.DB)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, h.domainCheckSettingsDTO(settings))
}

func (h *Handler) patchAdminDomainCheckSettings(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	settings, err := jobs.EnsureDomainCheckSettings(h.DB)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	var input struct {
		Enabled            *bool           `json:"enabled"`
		IntervalMinutes    *int            `json:"interval_minutes"`
		TimeoutMS          *int            `json:"timeout_ms"`
		MaxConcurrency     *int            `json:"max_concurrency"`
		Resolvers          []string        `json:"resolvers"`
		ResolverListJSON   string          `json:"resolver_list_json"`
		CheckInactive      *bool           `json:"check_inactive"`
		FailureThreshold   *int            `json:"failure_threshold"`
		RecoveryThreshold  *int            `json:"recovery_threshold"`
		GlobalProbeEnabled json.RawMessage `json:"global_probe_enabled"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if input.GlobalProbeEnabled != nil {
		fail(c, http.StatusBadRequest, "global_probe_enabled is retired; configure resolvers instead")
		return
	}
	if input.Enabled != nil {
		settings.Enabled = *input.Enabled
	}
	if input.IntervalMinutes != nil {
		if *input.IntervalMinutes < 1 || *input.IntervalMinutes > 1440 {
			fail(c, http.StatusBadRequest, "interval_minutes must be between 1 and 1440")
			return
		}
		settings.IntervalMinutes = *input.IntervalMinutes
		next := time.Now().Add(time.Duration(settings.IntervalMinutes) * time.Minute)
		settings.NextRunAt = &next
	}
	if input.TimeoutMS != nil {
		if *input.TimeoutMS < 500 || *input.TimeoutMS > 30000 {
			fail(c, http.StatusBadRequest, "timeout_ms must be between 500 and 30000")
			return
		}
		settings.TimeoutMS = *input.TimeoutMS
	}
	if input.MaxConcurrency != nil {
		if *input.MaxConcurrency < 1 || *input.MaxConcurrency > 50 {
			fail(c, http.StatusBadRequest, "max_concurrency must be between 1 and 50")
			return
		}
		settings.MaxConcurrency = *input.MaxConcurrency
	}
	if input.Resolvers != nil {
		resolvers, err := cleanResolvers(input.Resolvers)
		if err != nil {
			fail(c, http.StatusBadRequest, err.Error())
			return
		}
		raw, _ := json.Marshal(resolvers)
		settings.ResolverListJSON = string(raw)
	} else if strings.TrimSpace(input.ResolverListJSON) != "" {
		var resolvers []string
		if err := json.Unmarshal([]byte(input.ResolverListJSON), &resolvers); err != nil {
			fail(c, http.StatusBadRequest, "resolver_list_json must be a JSON string array")
			return
		}
		resolvers, err := cleanResolvers(resolvers)
		if err != nil {
			fail(c, http.StatusBadRequest, err.Error())
			return
		}
		raw, _ := json.Marshal(resolvers)
		settings.ResolverListJSON = string(raw)
	}
	if input.CheckInactive != nil {
		settings.CheckInactive = *input.CheckInactive
	}
	if input.FailureThreshold != nil {
		if *input.FailureThreshold < 1 || *input.FailureThreshold > 20 {
			fail(c, http.StatusBadRequest, "failure_threshold must be between 1 and 20")
			return
		}
		settings.FailureThreshold = *input.FailureThreshold
	}
	if input.RecoveryThreshold != nil {
		if *input.RecoveryThreshold < 1 || *input.RecoveryThreshold > 20 {
			fail(c, http.StatusBadRequest, "recovery_threshold must be between 1 and 20")
			return
		}
		settings.RecoveryThreshold = *input.RecoveryThreshold
	}
	if settings.Enabled && settings.NextRunAt == nil {
		next := time.Now()
		settings.NextRunAt = &next
	}
	settings, err = jobs.SaveDomainCheckSettings(h.DB, settings)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.audit("domain_check_settings.patch", actor(c), "domain-check-settings", "")
	ok(c, h.domainCheckSettingsDTO(settings))
}

func (h *Handler) createAdminDomainCheckRun(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	if h.DomainHealth == nil {
		fail(c, http.StatusServiceUnavailable, "domain health job is not configured")
		return
	}
	run, err := h.DomainHealth.StartRun(c.Request.Context(), jobs.DomainCheckTriggerManual)
	if errors.Is(err, jobs.ErrDomainCheckAlreadyRunning) {
		ok(c, gin.H{"run": run, "reused": true})
		return
	}
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.audit("domain_check_run.create", actor(c), strconv.FormatUint(uint64(run.ID), 10), "")
	created(c, gin.H{"run": run, "reused": false})
}

func (h *Handler) listAdminDomainCheckRuns(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	page := 1
	if p := c.Query("page"); p != "" {
		if parsed, err := strconv.Atoi(p); err == nil && parsed > 0 {
			page = parsed
		}
	}
	perPage := parseLimit(c.Query("per_page"), 10, 100)

	var total int64
	if err := h.DB.Model(&models.DomainCheckRun{}).Count(&total).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	var runs []models.DomainCheckRun
	offset := (page - 1) * perPage
	if err := h.DB.Order("started_at desc").Offset(offset).Limit(perPage).Find(&runs).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	totalPages := int((total + int64(perPage) - 1) / int64(perPage))
	ok(c, gin.H{"runs": runs, "total": total, "page": page, "per_page": perPage, "total_pages": totalPages})
}

func (h *Handler) getAdminDomainCheckRun(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil || id == 0 {
		fail(c, http.StatusBadRequest, "invalid run id")
		return
	}
	var run models.DomainCheckRun
	if err := h.DB.First(&run, "id = ?", id).Error; err != nil {
		fail(c, http.StatusNotFound, "domain check run not found")
		return
	}
	var records []models.DomainCheckResultRecord
	if err := h.DB.Where("run_id = ?", run.ID).Order("created_at desc").Find(&records).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, gin.H{"run": run, "records": records})
}

type quotaAlertListResponse struct {
	Items          []adminQuotaAlert `json:"items"`
	Total          int64             `json:"total"`
	Page           int               `json:"page"`
	PerPage        int               `json:"per_page"`
	TotalPages     int               `json:"total_pages"`
	Summary        map[string]int64  `json:"summary"`
	EligibleCounts map[string]int64  `json:"eligible_counts"`
}

type adminQuotaAlertsQueryFilter struct {
	Page      int
	PerPage   int
	Severity  string
	Kind      string
	Query     string
	Sort      string
	Direction string
}

func parseAdminQuotaAlertsQuery(c *gin.Context) (adminQuotaAlertsQueryFilter, error) {
	if _, _, err := parseConsoleTimeRange(c.Query("created_from"), c.Query("created_before"), adminQuotaAlertsDatasetSpec); err != nil {
		return adminQuotaAlertsQueryFilter{}, err
	}
	page, err := parseConsolePage(c.Query("page"))
	if err != nil {
		return adminQuotaAlertsQueryFilter{}, err
	}
	perPage, err := parseConsolePerPage(c.Query("per_page"), adminQuotaAlertsDatasetSpec)
	if err != nil {
		return adminQuotaAlertsQueryFilter{}, err
	}
	severity, err := parseConsoleEnumFilter("severity", c.Query("severity"), adminQuotaAlertsDatasetSpec)
	if err != nil {
		return adminQuotaAlertsQueryFilter{}, err
	}
	kind, err := parseConsoleEnumFilter("kind", c.Query("kind"), adminQuotaAlertsDatasetSpec)
	if err != nil {
		return adminQuotaAlertsQueryFilter{}, err
	}
	q, err := parseConsoleSearch(c.Query("q"))
	if err != nil {
		return adminQuotaAlertsQueryFilter{}, err
	}
	sortKey, direction, err := parseConsoleSort(c.Query("sort"), c.Query("direction"), adminQuotaAlertsDatasetSpec)
	if err != nil {
		return adminQuotaAlertsQueryFilter{}, err
	}
	return adminQuotaAlertsQueryFilter{
		Page:      page,
		PerPage:   perPage,
		Severity:  severity,
		Kind:      kind,
		Query:     q,
		Sort:      sortKey,
		Direction: direction,
	}, nil
}

// collectAdminQuotaAlerts 在给定读视图事务内采集全站用户与 API Key 实时额度告警。
// 复用全量 users 映射补齐 API Key owner email，消除逐条查询的 N+1 开销；
// 用户本地域名邮箱日配额继续严格通过 quota.ResolveDimension 单一真源解析。
func collectAdminQuotaAlerts(tx *gorm.DB) ([]adminQuotaAlert, error) {
	alerts := make([]adminQuotaAlert, 0)

	var users []models.User
	if err := tx.Order("id asc").Find(&users).Error; err != nil {
		return nil, err
	}
	ownerEmails := make(map[uint]string, len(users))
	for i := range users {
		ownerEmails[users[i].ID] = users[i].Email
	}
	for i := range users {
		user := users[i]
		if quota.IsRoot(&user) {
			continue
		}
		eff, err := quota.ResolveDimension(tx, user.ID, quota.DimDomainMailboxDaily)
		if err != nil {
			slog.Error("admin quota alerts resolve domain-mailbox dimension failed", "user_id", user.ID, "error", err)
			return nil, err
		}
		if alert, ok := quotaAlert("user", user.ID, user.Email, "", user.Enabled, eff.Limit, eff.Used, user.TotalLimit, user.TotalUsed, user.LastUsedAt); ok {
			alerts = append(alerts, alert)
		}
	}

	var keys []models.APIKey
	if err := tx.Order("id asc").Find(&keys).Error; err != nil {
		return nil, err
	}
	for i := range keys {
		key := keys[i]
		owner := ""
		if key.OwnerID != nil {
			owner = ownerEmails[*key.OwnerID]
		}
		if alert, ok := quotaAlert("api_key", key.ID, key.Name, owner, key.Enabled, key.DailyLimit, key.UsedToday, key.TotalLimit, key.TotalUsed, key.LastUsedAt); ok {
			alerts = append(alerts, alert)
		}
	}

	return alerts, nil
}

func matchesQuotaAlertQuery(alert adminQuotaAlert, lowerQuery string, exactID int64, hasExactID bool) bool {
	if lowerQuery == "" {
		return true
	}
	if strings.Contains(strings.ToLower(alert.Label), lowerQuery) ||
		strings.Contains(strings.ToLower(alert.Owner), lowerQuery) ||
		strings.Contains(strings.ToLower(alert.Reason), lowerQuery) {
		return true
	}
	return hasExactID && uint64(alert.ID) == nonNegUint64(exactID)
}

func nonNegUint64(v int64) uint64 {
	if v > 0 {
		return uint64(v)
	}
	return 0
}

func compareUint128(aHi, aLo, bHi, bLo uint64) int {
	if aHi != bHi {
		if aHi < bHi {
			return -1
		}
		return 1
	}
	if aLo != bLo {
		if aLo < bLo {
			return -1
		}
		return 1
	}
	return 0
}

func compareNonNegRatio(aNum, aDen, bNum, bDen int64) int {
	an, ad := nonNegUint64(aNum), nonNegUint64(aDen)
	if ad == 0 {
		an, ad = 0, 1
	}
	bn, bd := nonNegUint64(bNum), nonNegUint64(bDen)
	if bd == 0 {
		bn, bd = 0, 1
	}
	aHi, aLo := bits.Mul64(an, bd)
	bHi, bLo := bits.Mul64(bn, ad)
	return compareUint128(aHi, aLo, bHi, bLo)
}

func compareNonNegSum(a1, a2, b1, b2 int64) int {
	aLo, aCarry := bits.Add64(nonNegUint64(a1), nonNegUint64(a2), 0)
	bLo, bCarry := bits.Add64(nonNegUint64(b1), nonNegUint64(b2), 0)
	return compareUint128(aCarry, aLo, bCarry, bLo)
}

func alertMaxUsageRatio(alert adminQuotaAlert) (num, den int64) {
	num, den = 0, 1
	if alert.DailyLimit > 0 {
		dNum := max(alert.UsedToday, 0)
		if compareNonNegRatio(dNum, alert.DailyLimit, num, den) > 0 {
			num, den = dNum, alert.DailyLimit
		}
	}
	if alert.TotalLimit > 0 {
		tNum := max(alert.TotalUsed, 0)
		if compareNonNegRatio(tNum, alert.TotalLimit, num, den) > 0 {
			num, den = tNum, alert.TotalLimit
		}
	}
	return num, den
}

func compareAlertUsageRatio(a, b adminQuotaAlert) int {
	aNum, aDen := alertMaxUsageRatio(a)
	bNum, bDen := alertMaxUsageRatio(b)
	return compareNonNegRatio(aNum, aDen, bNum, bDen)
}

func compareAlertLastUsed(a, b *time.Time) int {
	switch {
	case a == nil && b == nil:
		return 0
	case a == nil:
		return -1
	case b == nil:
		return 1
	case a.Before(*b):
		return -1
	case a.After(*b):
		return 1
	default:
		return 0
	}
}

func compareInt(a, b int) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}

func applySortDirection(cmp int, direction string) bool {
	if direction == "asc" {
		return cmp < 0
	}
	return cmp > 0
}

func compareAlertIdentity(a, b adminQuotaAlert) bool {
	if a.Kind != b.Kind {
		return a.Kind < b.Kind
	}
	return a.ID < b.ID
}

// sortAdminQuotaAlerts 对全集告警执行跨页稳定全局排序，并以复合唯一键 (kind, id) 兜底。
func sortAdminQuotaAlerts(alerts []adminQuotaAlert, sortKey, direction string) {
	sort.SliceStable(alerts, func(i, j int) bool {
		a, b := alerts[i], alerts[j]
		switch sortKey {
		case "usage":
			if cmp := compareAlertUsageRatio(a, b); cmp != 0 {
				return applySortDirection(cmp, direction)
			}
			if cmp := compareNonNegSum(a.UsedToday, a.TotalUsed, b.UsedToday, b.TotalUsed); cmp != 0 {
				return applySortDirection(cmp, direction)
			}
			if cmp := compareInt(severityRank(a.Severity), severityRank(b.Severity)); cmp != 0 {
				return cmp > 0
			}
			if cmp := strings.Compare(strings.ToLower(a.Label), strings.ToLower(b.Label)); cmp != 0 {
				return cmp < 0
			}
			return compareAlertIdentity(a, b)

		case "last-used":
			if cmp := compareAlertLastUsed(a.LastUsedAt, b.LastUsedAt); cmp != 0 {
				return applySortDirection(cmp, direction)
			}
			if cmp := compareInt(severityRank(a.Severity), severityRank(b.Severity)); cmp != 0 {
				return cmp > 0
			}
			if cmp := strings.Compare(strings.ToLower(a.Label), strings.ToLower(b.Label)); cmp != 0 {
				return cmp < 0
			}
			return compareAlertIdentity(a, b)

		case "target":
			if cmp := strings.Compare(strings.ToLower(a.Label), strings.ToLower(b.Label)); cmp != 0 {
				return applySortDirection(cmp, direction)
			}
			if cmp := strings.Compare(a.Label, b.Label); cmp != 0 {
				return applySortDirection(cmp, direction)
			}
			return compareAlertIdentity(a, b)

		default: // severity
			if cmp := compareInt(severityRank(a.Severity), severityRank(b.Severity)); cmp != 0 {
				return applySortDirection(cmp, direction)
			}
			if cmp := compareAlertUsageRatio(a, b); cmp != 0 {
				return cmp > 0
			}
			if cmp := strings.Compare(strings.ToLower(a.Label), strings.ToLower(b.Label)); cmp != 0 {
				return cmp < 0
			}
			return compareAlertIdentity(a, b)
		}
	})
}

// queryAdminQuotaAlerts 在给定读视图事务内完成全集筛选、汇总、全局排序与页码校正分页。
func queryAdminQuotaAlerts(tx *gorm.DB, filter adminQuotaAlertsQueryFilter) (quotaAlertListResponse, error) {
	allAlerts, err := collectAdminQuotaAlerts(tx)
	if err != nil {
		return quotaAlertListResponse{}, err
	}

	summary := map[string]int64{
		"total":    0,
		"critical": 0,
		"warning":  0,
		"user":     0,
		"api_key":  0,
	}
	lowerQuery := strings.ToLower(filter.Query)
	exactID, hasExactID := parseConsolePositiveInt64(filter.Query)

	filtered := make([]adminQuotaAlert, 0, len(allAlerts))
	for _, alert := range allAlerts {
		if filter.Severity != "" && alert.Severity != filter.Severity {
			continue
		}
		if filter.Kind != "" && alert.Kind != filter.Kind {
			continue
		}
		if !matchesQuotaAlertQuery(alert, lowerQuery, exactID, hasExactID) {
			continue
		}
		filtered = append(filtered, alert)
		summary["total"]++
		if _, known := summary[alert.Severity]; known {
			summary[alert.Severity]++
		}
		if _, known := summary[alert.Kind]; known {
			summary[alert.Kind]++
		}
	}

	sortAdminQuotaAlerts(filtered, filter.Sort, filter.Direction)

	total := int64(len(filtered))
	totalPages := pageCount(total, filter.PerPage)
	page := filter.Page
	if page > totalPages {
		page = totalPages
	}
	items := []adminQuotaAlert{}
	if total > 0 {
		start := (page - 1) * filter.PerPage
		end := min(start+filter.PerPage, len(filtered))
		if start < end {
			items = filtered[start:end]
		}
	}

	return quotaAlertListResponse{
		Items:          items,
		Total:          total,
		Page:           page,
		PerPage:        filter.PerPage,
		TotalPages:     totalPages,
		Summary:        summary,
		EligibleCounts: map[string]int64{},
	}, nil
}

func (h *Handler) adminQuotaAlerts(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	filter, err := parseAdminQuotaAlertsQuery(c)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}

	var resp quotaAlertListResponse
	if err := withReadView(h.DB, func(tx *gorm.DB) error {
		var queryErr error
		resp, queryErr = queryAdminQuotaAlerts(tx, filter)
		return queryErr
	}); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	ok(c, resp)
}

func (h *Handler) domainCheckSettingsDTO(settings models.DomainCheckSettings) domainCheckSettingsDTO {
	var lastRun *models.DomainCheckRun
	var latest models.DomainCheckRun
	if err := h.DB.Order("started_at desc").First(&latest).Error; err == nil {
		lastRun = &latest
	}
	var recent []models.DomainCheckRun
	_ = h.DB.Order("started_at desc").Limit(10).Find(&recent).Error
	return domainCheckSettingsDTO{
		DomainCheckSettings: settings,
		Resolvers:           jobs.DomainCheckResolvers(settings),
		LastRun:             lastRun,
		Recent:              recent,
	}
}

func cleanResolvers(input []string) ([]string, error) {
	out := make([]string, 0, len(input))
	seen := map[string]bool{}
	for _, resolver := range input {
		resolver = strings.TrimSpace(resolver)
		if resolver == "" || seen[resolver] {
			continue
		}
		if len(resolver) > 255 {
			return nil, errors.New("resolver entries must be shorter than 255 characters")
		}
		seen[resolver] = true
		out = append(out, resolver)
	}
	if len(out) == 0 {
		return nil, errors.New("at least one resolver is required")
	}
	if len(out) > 20 {
		return nil, errors.New("at most 20 resolvers are allowed")
	}
	return out, nil
}

func domainOwnerEmail(db *gorm.DB, ownerID *uint) string {
	if ownerID == nil {
		return ""
	}
	var user models.User
	if err := db.First(&user, "id = ?", *ownerID).Error; err != nil {
		return ""
	}
	return user.Email
}

func domainOwnerEmails(db *gorm.DB, domains []models.Domain) (map[uint]string, error) {
	ids := make([]uint, 0, len(domains))
	seen := map[uint]bool{}
	for _, d := range domains {
		id := domainOwnerID(d.OwnerID)
		if id == 0 || seen[id] {
			continue
		}
		seen[id] = true
		ids = append(ids, id)
	}
	out := make(map[uint]string, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	var users []models.User
	if err := db.Select("id", "email").Where("id IN ?", ids).Find(&users).Error; err != nil {
		return nil, err
	}
	for _, user := range users {
		out[user.ID] = user.Email
	}
	return out, nil
}

func domainOwnerID(ownerID *uint) uint {
	if ownerID == nil {
		return 0
	}
	return *ownerID
}

func (h *Handler) adminAuditLogs(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	page := parsePage(c.Query("page"))
	perPage := parseLimit(c.Query("per_page"), 20, 100)

	query := h.DB.Model(&models.AuditLog{})
	query = filterAuditLogs(query, c)

	var total int64
	if err := query.Count(&total).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	var logs []models.AuditLog
	offset := (page - 1) * perPage
	if err := query.Order("created_at desc, id desc").Limit(perPage).Offset(offset).Find(&logs).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	ok(c, auditLogListResponse{
		Items:      logs,
		Total:      total,
		Page:       page,
		PerPage:    perPage,
		TotalPages: pageCount(total, perPage),
	})
}

func filterAuditLogs(query *gorm.DB, c *gin.Context) *gorm.DB {
	if category := normalizedAuditFilter(c.Query("category")); category != "" && category != "all" {
		if category == auditCategorySecurity {
			query = query.Where("category = ? OR category = '' OR category IS NULL", category)
		} else {
			query = query.Where("category = ?", category)
		}
	}
	if severity := normalizedAuditFilter(c.Query("severity")); severity != "" && severity != "all" {
		query = query.Where("severity = ?", severity)
	}
	if action := normalizedAuditFilter(c.Query("action")); action != "" && action != "all" {
		query = query.Where("action = ?", action)
	}
	if actor := strings.TrimSpace(c.Query("actor")); actor != "" {
		query = query.Where("actor = ?", actor)
	}
	if targetType := normalizedAuditFilter(c.Query("target_type")); targetType != "" && targetType != "all" {
		query = query.Where("target_type = ?", targetType)
	}
	if target := strings.TrimSpace(c.Query("target")); target != "" {
		query = query.Where("target_id = ? OR target = ?", target, target)
	}
	if from, ok := parseAuditTime(c.Query("from")); ok {
		query = query.Where("created_at >= ?", from)
	}
	if to, ok := parseAuditTime(c.Query("to")); ok {
		query = query.Where("created_at <= ?", to)
	}
	if q := strings.TrimSpace(c.Query("q")); q != "" {
		like := likeContainsLiteral(strings.ToLower(q))
		query = query.Where(
			"LOWER(action) LIKE ?"+likeEscapeClause+" OR LOWER(actor) LIKE ?"+likeEscapeClause+" OR LOWER(target) LIKE ?"+likeEscapeClause+" OR LOWER(metadata) LIKE ?"+likeEscapeClause,
			like,
			like,
			like,
			like,
		)
	}
	return query
}

func normalizedAuditFilter(value string) string {
	return strings.ToLower(strings.TrimSpace(value))
}

func parseAuditTime(value string) (time.Time, bool) {
	value = strings.TrimSpace(value)
	if value == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02"} {
		parsed, err := time.Parse(layout, value)
		if err == nil {
			return parsed.UTC(), true
		}
	}
	return time.Time{}, false
}

func classifyDomainHealth(d models.Domain, now time.Time) (string, string) {
	if !d.Active {
		return "warning", "inactive"
	}
	if !d.MXVerified {
		return "critical", "mx_failed"
	}
	if d.DomainExpiresAt != nil {
		if d.DomainExpiresAt.Before(now) {
			return "critical", "domain_expired"
		}
		if d.DomainExpiresAt.Before(now.AddDate(0, 0, 30)) {
			return "warning", "domain_expiring"
		}
	}
	if d.LastMXCheckAt == nil {
		return "warning", "never_checked"
	}
	if d.LastMXCheckAt.Before(now.Add(-24 * time.Hour)) {
		return "warning", "stale_check"
	}
	return "ok", "healthy"
}

func quotaAlert(kind string, id uint, label, owner string, enabled bool, dailyLimit, usedToday, totalLimit, totalUsed int64, lastUsedAt *time.Time) (adminQuotaAlert, bool) {
	severity := "ok"
	reason := ""
	if dailyLimit > 0 {
		if usedToday >= dailyLimit {
			severity = "critical"
			reason = "daily_exceeded"
		} else if usedToday*100 >= dailyLimit*80 {
			severity = "warning"
			reason = "daily_warning"
		}
	}
	if totalLimit > 0 {
		if totalUsed >= totalLimit {
			severity = "critical"
			reason = "total_exceeded"
		} else if severity != "critical" && totalUsed*100 >= totalLimit*80 {
			severity = "warning"
			reason = "total_warning"
		}
	}
	if severity == "ok" {
		return adminQuotaAlert{}, false
	}
	return adminQuotaAlert{
		Kind:       kind,
		ID:         id,
		Label:      label,
		Owner:      owner,
		Enabled:    enabled,
		DailyLimit: dailyLimit,
		UsedToday:  usedToday,
		TotalLimit: totalLimit,
		TotalUsed:  totalUsed,
		LastUsedAt: lastUsedAt,
		Severity:   severity,
		Reason:     reason,
	}, true
}

func severityRank(severity string) int {
	switch severity {
	case "critical":
		return 3
	case "warning":
		return 2
	case "ok":
		return 1
	default:
		return 0
	}
}

func (h *Handler) adminQuotaSettings(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	settings, err := db.EnsureSystemQuotaSettings(h.DB)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	settings.UserDailyPublicMailboxLimit = 0 // 已退役，仅兼容旧客户端回读。
	ok(c, settings)
}

func (h *Handler) patchAdminQuotaSettings(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	settings, err := db.EnsureSystemQuotaSettings(h.DB)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	var input struct {
		PublicDomainMailboxLimit    *int64  `json:"public_domain_mailbox_limit"`
		UserDailyPublicMailboxLimit *int64  `json:"user_daily_public_mailbox_limit"`
		RequirePublicDomainForQuota *bool   `json:"require_public_domain_for_quota"`
		EnableUserOnboarding        *bool   `json:"enable_user_onboarding"`
		StorageWarnPercent          *int    `json:"storage_warn_percent"`
		StorageWarnMessage          *string `json:"storage_warn_message"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if input.PublicDomainMailboxLimit != nil {
		if *input.PublicDomainMailboxLimit < 0 {
			fail(c, http.StatusBadRequest, "public_domain_mailbox_limit must be zero or greater")
			return
		}
		settings.PublicDomainMailboxLimit = *input.PublicDomainMailboxLimit
	}
	if input.UserDailyPublicMailboxLimit != nil && *input.UserDailyPublicMailboxLimit != 0 {
		fail(c, http.StatusBadRequest, "use domain_mailbox_daily on the plan or personal override")
		return
	}
	if input.RequirePublicDomainForQuota != nil {
		settings.RequirePublicDomainForQuota = *input.RequirePublicDomainForQuota
	}
	if input.EnableUserOnboarding != nil {
		settings.EnableUserOnboarding = *input.EnableUserOnboarding
	}
	if input.StorageWarnPercent != nil {
		if *input.StorageWarnPercent < 0 || *input.StorageWarnPercent > 100 {
			fail(c, http.StatusBadRequest, "storage_warn_percent must be between 0 and 100")
			return
		}
		settings.StorageWarnPercent = *input.StorageWarnPercent
	}
	if input.StorageWarnMessage != nil {
		settings.StorageWarnMessage = *input.StorageWarnMessage
	}
	if err := h.DB.Save(settings).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.audit("quota_settings.patch", actor(c), "system-quota-settings", "")
	settings.UserDailyPublicMailboxLimit = 0 // 已退役，仅兼容旧客户端回读。
	ok(c, settings)
}

func (h *Handler) mailboxStats(c *gin.Context) {
	actor, allowed := h.requireActor(c)
	if !allowed {
		return
	}
	ownerID, hasOwner := actor.ownerID()
	if !hasOwner {
		fail(c, http.StatusForbidden, "login required")
		return
	}
	var user models.User
	if err := h.DB.First(&user, "id = ?", ownerID).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	quotaSettings, err := db.EnsureSystemQuotaSettings(h.DB)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	// 两种来源共用持有和日创建额度。来源计数只作统计，不再执行单独的公开域日限。
	daily, err := quota.ResolveDimension(h.DB, ownerID, quota.DimDomainMailboxDaily)
	if err != nil {
		fail(c, http.StatusInternalServerError, "cannot read mailbox allowance")
		return
	}
	if quota.IsRoot(&user) {
		daily.Limit = 0
		daily.Remaining = -1
	}
	hasPublicDomain, err := hasRootReadyPublicDomain(h.DB, ownerID)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	publicToday := user.PublicMailboxToday
	publicTotal := user.PublicMailboxCreated
	privateTotal := user.PrivateMailboxCreated
	if !isSameLocalDate(user.PublicMailboxDate) {
		publicToday = 0
	}
	ok(c, gin.H{
		"public_mailbox_created":             publicTotal,
		"public_mailbox_today":               publicToday,
		"public_mailbox_daily_limit":         0,
		"api_key_public_mailbox_daily_limit": 0,
		"domain_mailbox_today":               daily.Used,
		"domain_mailbox_daily_limit":         daily.Limit,
		"domain_mailbox_remaining":           daily.Remaining,
		"domain_mailbox_reset_at":            daily.ResetAt,
		"private_mailbox_created":            privateTotal,
		"has_public_domain":                  hasPublicDomain,
		"require_public_domain":              quotaSettings.RequirePublicDomainForQuota,
	})
}

func isSameLocalDate(dateStr string) bool {
	if dateStr == "" {
		return false
	}
	return dateStr == time.Now().Format("2006-01-02")
}

func (h *Handler) adminLoginSettings(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	settings, err := db.EnsureLoginSettings(h.DB)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, loginSettingsDTO(h.Config, h.decryptLoginSettings(settings)))
}

func (h *Handler) patchAdminLoginSettings(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	settings, err := db.EnsureLoginSettings(h.DB)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	var input adminLoginSettingsInput
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	// 先在内存中解封已有密文（兼容存量明文行），确保校验与邮件测试指纹始终基于明文一致计算。
	plainSettings := h.decryptLoginSettings(settings)
	applyAdminLoginSettingsInput(plainSettings, input)
	if plainSettings.TurnstileEnabled && (plainSettings.TurnstileSiteKey == "" || plainSettings.TurnstileSecretKey == "") {
		fail(c, http.StatusBadRequest, "turnstile site key and secret key are required when turnstile is enabled")
		return
	}
	if err := validateLoginEmailSettings(plainSettings); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	if plainSettings.EmailRegistrationEnabled && !loginEmailDeliveryReady(h.Config, plainSettings) {
		fail(c, http.StatusBadRequest, "send a test email successfully before enabling email registration")
		return
	}
	toSave := *plainSettings
	// 非空敏感字段统一通过 sealSecret 加密后再落库；若本次未修改密钥且原密文存在，则保留原库密文避免轮换期误清空。
	turnstileUnchanged := input.TurnstileSecretKey == nil || strings.TrimSpace(*input.TurnstileSecretKey) == "***"
	if toSave.TurnstileSecretKey != "" {
		sealed, err := h.sealSecret(toSave.TurnstileSecretKey)
		if err != nil {
			fail(c, http.StatusServiceUnavailable, "secret encryption is unavailable")
			return
		}
		toSave.TurnstileSecretKey = sealed
	} else if turnstileUnchanged && strings.TrimSpace(settings.TurnstileSecretKey) != "" {
		toSave.TurnstileSecretKey = settings.TurnstileSecretKey
	}
	smtpPasswordUnchanged := input.SMTPPassword == nil || strings.TrimSpace(*input.SMTPPassword) == "***"
	if toSave.SMTPPassword != "" {
		sealed, err := h.sealSecret(toSave.SMTPPassword)
		if err != nil {
			fail(c, http.StatusServiceUnavailable, "secret encryption is unavailable")
			return
		}
		toSave.SMTPPassword = sealed
	} else if smtpPasswordUnchanged && strings.TrimSpace(settings.SMTPPassword) != "" {
		toSave.SMTPPassword = settings.SMTPPassword
	}
	if err := h.DB.Save(&toSave).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	plainSettings.UpdatedAt = toSave.UpdatedAt
	h.audit("login_settings.patch", actor(c), "login-settings", "")
	ok(c, loginSettingsDTO(h.Config, plainSettings))
}

func (h *Handler) testAdminLoginSettingsEmail(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	var input struct {
		Recipient string                   `json:"recipient"`
		Settings  *adminLoginSettingsInput `json:"settings"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	recipient := strings.ToLower(strings.TrimSpace(input.Recipient))
	if !strings.Contains(recipient, "@") {
		fail(c, http.StatusBadRequest, "valid recipient is required")
		return
	}
	settings, err := db.EnsureLoginSettings(h.DB)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	candidate := *h.decryptLoginSettings(settings)
	if input.Settings != nil {
		applyAdminLoginSettingsInput(&candidate, *input.Settings)
	}
	if err := validateLoginEmailSendSettings(&candidate); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	delivery, err := h.enqueueEmailDelivery(emaildelivery.EnqueueInput{
		Purpose:      models.EmailDeliveryPurposeLoginSettingsTest,
		Recipient:    recipient,
		SettingsHash: loginEmailSettingsFingerprint(h.Config, &candidate),
		Settings:     mailerSettingsFromLoginSettings(h.Config, &candidate),
		Message:      loginSettingsTestMessage(recipient),
		MaxAttempts:  emaildelivery.DefaultMaxAttempts,
	})
	if err != nil {
		fail(c, http.StatusBadGateway, err.Error())
		return
	}
	if err := h.DB.First(settings, "id = ?", settings.ID).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.audit("login_settings.test_email", actor(c), "login-settings", recipient)
	response := loginSettingsDTO(h.Config, h.decryptLoginSettings(settings))
	response["tested_mode"] = strings.ToLower(strings.TrimSpace(candidate.EmailVerificationMode))
	for key, value := range emailDeliveryStatusFields(delivery) {
		response[key] = value
	}
	ok(c, response)
}

func applyAdminLoginSettingsInput(settings *models.LoginSettings, input adminLoginSettingsInput) {
	if input.TurnstileEnabled != nil {
		settings.TurnstileEnabled = *input.TurnstileEnabled
	}
	if input.TurnstileSiteKey != nil {
		settings.TurnstileSiteKey = strings.TrimSpace(*input.TurnstileSiteKey)
	}
	if input.TurnstileSecretKey != nil && *input.TurnstileSecretKey != "***" {
		settings.TurnstileSecretKey = strings.TrimSpace(*input.TurnstileSecretKey)
	}
	if input.PasskeyEnabled != nil {
		settings.PasskeyEnabled = *input.PasskeyEnabled
	}
	if input.RegistrationOpen != nil {
		settings.RegistrationOpen = *input.RegistrationOpen
	}
	if input.EmailRegistrationEnabled != nil {
		settings.EmailRegistrationEnabled = *input.EmailRegistrationEnabled
	}
	if input.EmailVerificationMode != nil {
		settings.EmailVerificationMode = strings.ToLower(strings.TrimSpace(*input.EmailVerificationMode))
	}
	if input.InternalSenderPrefix != nil {
		settings.InternalSenderPrefix = strings.TrimSpace(*input.InternalSenderPrefix)
	}
	if input.SMTPHost != nil {
		settings.SMTPHost = strings.TrimSpace(*input.SMTPHost)
	}
	if input.SMTPPort != nil {
		settings.SMTPPort = *input.SMTPPort
	}
	if input.SMTPSecurity != nil {
		settings.SMTPSecurity = strings.ToLower(strings.TrimSpace(*input.SMTPSecurity))
	}
	if input.SMTPUsername != nil {
		settings.SMTPUsername = strings.TrimSpace(*input.SMTPUsername)
	}
	if input.SMTPPassword != nil && *input.SMTPPassword != "***" {
		settings.SMTPPassword = strings.TrimSpace(*input.SMTPPassword)
	}
	if input.SMTPFromName != nil {
		settings.SMTPFromName = strings.TrimSpace(*input.SMTPFromName)
	}
	if input.SMTPFromEmail != nil {
		settings.SMTPFromEmail = strings.TrimSpace(*input.SMTPFromEmail)
	}
}

func validateLoginEmailSettings(settings *models.LoginSettings) error {
	return validateLoginEmailSettingsForUse(settings)
}

func validateLoginEmailSendSettings(settings *models.LoginSettings) error {
	return validateLoginEmailSettingsForUse(settings)
}

func validateLoginEmailSettingsForUse(settings *models.LoginSettings) error {
	mode := strings.ToLower(strings.TrimSpace(settings.EmailVerificationMode))
	if mode == "" {
		settings.EmailVerificationMode = models.EmailVerificationModeInternal
		mode = settings.EmailVerificationMode
	}
	switch mode {
	case models.EmailVerificationModeInternal, models.EmailVerificationModeSMTP:
	default:
		return errors.New("email_verification_mode must be internal or smtp")
	}
	if strings.TrimSpace(settings.InternalSenderPrefix) == "" {
		settings.InternalSenderPrefix = "no-reply"
	}
	security := strings.ToLower(strings.TrimSpace(settings.SMTPSecurity))
	if security == "" {
		settings.SMTPSecurity = models.SMTPSecuritySTARTTLS
		security = settings.SMTPSecurity
	}
	switch security {
	case models.SMTPSecurityNone, models.SMTPSecuritySTARTTLS, models.SMTPSecurityTLS:
	default:
		return errors.New("smtp_security must be none, starttls, or tls")
	}
	if settings.SMTPPort < 0 || settings.SMTPPort > 65535 {
		return errors.New("smtp_port must be between 0 and 65535")
	}
	if mode == models.EmailVerificationModeSMTP {
		if strings.TrimSpace(settings.SMTPHost) == "" {
			return errors.New("smtp_host is required when email_verification_mode is smtp")
		}
		if !strings.Contains(strings.TrimSpace(settings.SMTPFromEmail), "@") {
			return errors.New("smtp_from_email is required when email_verification_mode is smtp")
		}
	}
	return nil
}

func loginSettingsDTO(cfg config.Config, settings *models.LoginSettings) gin.H {
	secretKey := ""
	if settings.TurnstileSecretKey != "" {
		secretKey = "***"
	}
	smtpPassword := ""
	if settings.SMTPPassword != "" {
		smtpPassword = "***"
	}
	emailDeliveryReady := loginEmailDeliveryReady(cfg, settings)
	return gin.H{
		"id":                            settings.ID,
		"turnstile_enabled":             settings.TurnstileEnabled,
		"turnstile_site_key":            settings.TurnstileSiteKey,
		"turnstile_secret_key":          secretKey,
		"passkey_enabled":               settings.PasskeyEnabled,
		"registration_open":             settings.RegistrationOpen,
		"email_registration_enabled":    settings.EmailRegistrationEnabled,
		"email_verification_mode":       settings.EmailVerificationMode,
		"internal_sender_prefix":        settings.InternalSenderPrefix,
		"smtp_host":                     settings.SMTPHost,
		"smtp_port":                     settings.SMTPPort,
		"smtp_security":                 settings.SMTPSecurity,
		"smtp_username":                 settings.SMTPUsername,
		"smtp_password":                 smtpPassword,
		"smtp_from_name":                settings.SMTPFromName,
		"smtp_from_email":               settings.SMTPFromEmail,
		"email_delivery_ready":          emailDeliveryReady,
		"email_delivery_tested_at":      settings.EmailDeliveryTestedAt,
		"email_delivery_test_recipient": settings.EmailDeliveryTestRecipient,
		"updated_at":                    settings.UpdatedAt,
	}
}
