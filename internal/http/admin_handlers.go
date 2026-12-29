package httpapi

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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
	"jovemail/internal/localday"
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
	ExpectedVersion             *int64  `json:"expected_version"`
	ExpectedRegistrationVersion *int64  `json:"expected_registration_version"`
	ExpectedSecurityVersion     *int64  `json:"expected_security_version"`
	TurnstileEnabled            *bool   `json:"turnstile_enabled"`
	TurnstileSiteKey            *string `json:"turnstile_site_key"`
	TurnstileSecretKey          *string `json:"turnstile_secret_key"`
	ClearTurnstileSecretKey     *bool   `json:"clear_turnstile_secret_key"`
	PasskeyEnabled              *bool   `json:"passkey_enabled"`
	RegistrationOpen            *bool   `json:"registration_open"`
	EmailRegistrationEnabled    *bool   `json:"email_registration_enabled"`
	EmailVerificationMode       *string `json:"email_verification_mode"`
	InternalSenderPrefix        *string `json:"internal_sender_prefix"`
	SMTPHost                    *string `json:"smtp_host"`
	SMTPPort                    *int    `json:"smtp_port"`
	SMTPSecurity                *string `json:"smtp_security"`
	SMTPUsername                *string `json:"smtp_username"`
	SMTPPassword                *string `json:"smtp_password"`
	ClearSMTPPassword           *bool   `json:"clear_smtp_password"`
	SMTPFromName                *string `json:"smtp_from_name"`
	SMTPFromEmail               *string `json:"smtp_from_email"`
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
		Order(domainHealthOrder(h.DB, now)).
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

	staleCutoff := now.UTC().Add(-24 * time.Hour)
	staleBeforeCond, staleBeforeArg := db.TimestampBeforeExpr(query, "domains.last_mx_check_at", staleCutoff)
	staleAtOrAfterCond, staleAtOrAfterArg := db.TimestampAtOrAfterExpr(query, "domains.last_mx_check_at", staleCutoff)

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
		query = query.Where("(domains.last_mx_check_at IS NULL OR "+staleBeforeCond+")", staleBeforeArg)
	}

	const domainExpiryWarningWindow = 30 * 24 * time.Hour
	expiryHorizon := now.UTC().Add(domainExpiryWarningWindow)
	expiredCond, expiredArg := db.TimestampBeforeExpr(query, "domains.domain_expires_at", now.UTC())
	expiringCond, expiringArgs := db.TimestampRangeExpr(query, "domains.domain_expires_at", now.UTC(), expiryHorizon)
	safeExpiryCond, safeExpiryArg := db.TimestampAtOrAfterExpr(query, "domains.domain_expires_at", expiryHorizon)
	switch strings.TrimSpace(c.Query("severity")) {
	case "critical":
		query = query.Where("domains.active = ? AND (domains.mx_verified = ? OR (domains.domain_expires_at IS NOT NULL AND "+expiredCond+"))", true, false, expiredArg)
	case "warning":
		args := []any{false, true, true}
		args = append(args, expiringArgs...)
		args = append(args, staleBeforeArg)
		query = query.Where(`(domains.active = ? OR (
			domains.active = ?
			AND domains.mx_verified = ?
			AND (
				(domains.domain_expires_at IS NOT NULL AND `+expiringCond+`)
				OR domains.last_mx_check_at IS NULL
				OR `+staleBeforeCond+`
			)
		))`, args...)
	case "ok":
		query = query.Where(`domains.active = ?
			AND domains.mx_verified = ?
			AND (domains.domain_expires_at IS NULL OR `+safeExpiryCond+`)
			AND domains.last_mx_check_at IS NOT NULL
			AND `+staleAtOrAfterCond, true, true, safeExpiryArg, staleAtOrAfterArg)
	}

	return query
}

func domainHealthOrder(database *gorm.DB, now time.Time) clause.OrderBy {
	nowUTC := now.UTC()
	expCol := db.TimestampColumnExpr(database, "domains.domain_expires_at")
	mxCol := db.TimestampColumnExpr(database, "domains.last_mx_check_at")
	return clause.OrderBy{
		Expression: clause.Expr{
			SQL: `CASE
				WHEN domains.active = ? THEN CAST(? AS integer)
				WHEN domains.mx_verified = ? THEN CAST(? AS integer)
				WHEN domains.domain_expires_at IS NOT NULL AND ` + expCol + ` < ? THEN CAST(? AS integer)
				WHEN domains.domain_expires_at IS NOT NULL AND ` + expCol + ` < ? THEN CAST(? AS integer)
				WHEN domains.last_mx_check_at IS NULL THEN CAST(? AS integer)
				WHEN ` + mxCol + ` < ? THEN CAST(? AS integer)
				ELSE CAST(? AS integer)
			END DESC, domains.domain ASC`,
			Vars: []interface{}{
				false, severityRank("warning"),
				false, severityRank("critical"),
				db.TimestampArg(database, nowUTC), severityRank("critical"),
				db.TimestampArg(database, nowUTC.Add(30*24*time.Hour)), severityRank("warning"),
				severityRank("warning"),
				db.TimestampArg(database, nowUTC.Add(-24*time.Hour)), severityRank("warning"),
				severityRank("ok"),
			},
		},
	}
}

type domainCheckSettingsDTO struct {
	models.DomainCheckSettings
	Version   int64                   `json:"version"`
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
	var input struct {
		ExpectedVersion    *int64          `json:"expected_version"`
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
	expectedVersion, err := requirePositiveExpectedVersion(input.ExpectedVersion)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	if input.GlobalProbeEnabled != nil {
		fail(c, http.StatusBadRequest, "global_probe_enabled is retired; configure resolvers instead")
		return
	}
	if _, err := jobs.EnsureDomainCheckSettings(h.DB); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	var updated models.DomainCheckSettings
	err = h.DB.Transaction(func(tx *gorm.DB) error {
		var current models.DomainCheckSettings
		if err := lockForUpdate(tx).First(&current, "id = ?", 1).Error; err != nil {
			return err
		}
		currentRev := normalizedPositiveVersion(current.Revision)
		if currentRev != expectedVersion {
			return &settingsVersionConflictError{
				CurrentVersion: currentRev,
				Latest:         h.domainCheckSettingsDTOTx(tx, current),
				Message:        "domain check settings changed, reload before saving",
			}
		}

		candidate := current
		if input.Enabled != nil {
			candidate.Enabled = *input.Enabled
		}
		if input.IntervalMinutes != nil {
			if *input.IntervalMinutes < 1 || *input.IntervalMinutes > 1440 {
				return httpStatusError{Status: http.StatusBadRequest, Message: "interval_minutes must be between 1 and 1440"}
			}
			candidate.IntervalMinutes = *input.IntervalMinutes
		}
		if input.TimeoutMS != nil {
			if *input.TimeoutMS < 500 || *input.TimeoutMS > 30000 {
				return httpStatusError{Status: http.StatusBadRequest, Message: "timeout_ms must be between 500 and 30000"}
			}
			candidate.TimeoutMS = *input.TimeoutMS
		}
		if input.MaxConcurrency != nil {
			if *input.MaxConcurrency < 1 || *input.MaxConcurrency > 50 {
				return httpStatusError{Status: http.StatusBadRequest, Message: "max_concurrency must be between 1 and 50"}
			}
			candidate.MaxConcurrency = *input.MaxConcurrency
		}
		if input.Resolvers != nil {
			resolvers, rErr := cleanResolvers(input.Resolvers)
			if rErr != nil {
				return httpStatusError{Status: http.StatusBadRequest, Message: rErr.Error()}
			}
			raw, _ := json.Marshal(resolvers)
			candidate.ResolverListJSON = string(raw)
		} else if strings.TrimSpace(input.ResolverListJSON) != "" {
			var resolvers []string
			if uErr := json.Unmarshal([]byte(input.ResolverListJSON), &resolvers); uErr != nil {
				return httpStatusError{Status: http.StatusBadRequest, Message: "resolver_list_json must be a JSON string array"}
			}
			cleaned, rErr := cleanResolvers(resolvers)
			if rErr != nil {
				return httpStatusError{Status: http.StatusBadRequest, Message: rErr.Error()}
			}
			raw, _ := json.Marshal(cleaned)
			candidate.ResolverListJSON = string(raw)
		}
		if input.CheckInactive != nil {
			candidate.CheckInactive = *input.CheckInactive
		}
		if input.FailureThreshold != nil {
			if *input.FailureThreshold < 1 || *input.FailureThreshold > 20 {
				return httpStatusError{Status: http.StatusBadRequest, Message: "failure_threshold must be between 1 and 20"}
			}
			candidate.FailureThreshold = *input.FailureThreshold
		}
		if input.RecoveryThreshold != nil {
			if *input.RecoveryThreshold < 1 || *input.RecoveryThreshold > 20 {
				return httpStatusError{Status: http.StatusBadRequest, Message: "recovery_threshold must be between 1 and 20"}
			}
			candidate.RecoveryThreshold = *input.RecoveryThreshold
		}

		var saveErr error
		updated, saveErr = jobs.SaveDomainCheckSettingsVersioned(tx, currentRev, candidate)
		if errors.Is(saveErr, jobs.ErrDomainCheckSettingsConflict) {
			var latest models.DomainCheckSettings
			if reloadErr := tx.First(&latest, "id = ?", 1).Error; reloadErr != nil {
				return reloadErr
			}
			return &settingsVersionConflictError{
				CurrentVersion: normalizedPositiveVersion(latest.Revision),
				Latest:         h.domainCheckSettingsDTOTx(tx, latest),
				Message:        "domain check settings changed, reload before saving",
			}
		}
		return saveErr
	})
	if err != nil {
		handleSettingsWriteError(c, err)
		return
	}
	h.audit("domain_check_settings.patch", actor(c), "domain-check-settings", fmt.Sprintf("version=%d", updated.Revision))
	ok(c, h.domainCheckSettingsDTO(updated))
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
// 用户本地域名邮箱日配额与 API Key 日用量跨日归零均严格按站点业务日历判定。
func collectAdminQuotaAlerts(tx *gorm.DB, cal *localday.Calendar, now time.Time) ([]adminQuotaAlert, error) {
	if cal == nil {
		cal = localday.SystemLocal()
	}
	if now.IsZero() {
		now = time.Now()
	}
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
		eff, err := quota.ResolveDimensionWithCalendar(tx, cal, user.ID, quota.DimDomainMailboxDaily, now)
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
		// API Key 日用量只在下次成功调用时滚动；在告警读取时按站点业务日历校验跨日归零，防昨日告警跨日残留。
		keyUsedToday := key.UsedToday
		if key.LastUsedAt == nil || !cal.SameDay(*key.LastUsedAt, now) {
			keyUsedToday = 0
		}
		if alert, ok := quotaAlert("api_key", key.ID, key.Name, owner, key.Enabled, key.DailyLimit, keyUsedToday, key.TotalLimit, key.TotalUsed, key.LastUsedAt); ok {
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
func queryAdminQuotaAlerts(tx *gorm.DB, cal *localday.Calendar, now time.Time, filter adminQuotaAlertsQueryFilter) (quotaAlertListResponse, error) {
	allAlerts, err := collectAdminQuotaAlerts(tx, cal, now)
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

	cal := h.calendar()
	now := h.now()
	var resp quotaAlertListResponse
	if err := withReadView(h.DB, func(tx *gorm.DB) error {
		var queryErr error
		resp, queryErr = queryAdminQuotaAlerts(tx, cal, now, filter)
		return queryErr
	}); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	ok(c, resp)
}

func (h *Handler) domainCheckSettingsDTO(settings models.DomainCheckSettings) domainCheckSettingsDTO {
	return h.domainCheckSettingsDTOTx(h.DB, settings)
}

func (h *Handler) domainCheckSettingsDTOTx(tx *gorm.DB, settings models.DomainCheckSettings) domainCheckSettingsDTO {
	var lastRun *models.DomainCheckRun
	var latest models.DomainCheckRun
	if err := tx.Order("started_at desc").First(&latest).Error; err == nil {
		lastRun = &latest
	}
	var recent []models.DomainCheckRun
	_ = tx.Order("started_at desc").Limit(10).Find(&recent).Error
	return domainCheckSettingsDTO{
		DomainCheckSettings: settings,
		Version:             normalizedPositiveVersion(settings.Revision),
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
	query = filterAuditLogs(query, c, h.calendar())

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

func filterAuditLogs(query *gorm.DB, c *gin.Context, cal *localday.Calendar) *gorm.DB {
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
	if from, _, ok := parseAuditTime(c.Query("from"), cal); ok {
		cond, arg := db.TimestampAtOrAfterExpr(query, "created_at", from)
		query = query.Where(cond, arg)
	}
	if to, isDateOnly, ok := parseAuditTime(c.Query("to"), cal); ok {
		if isDateOnly {
			// 纯日期上限按站点业务日历完整自然日包含当日，采用半开区间 < 次日起点。
			_, nextDayStart := cal.DayBounds(to)
			cond, arg := db.TimestampBeforeExpr(query, "created_at", nextDayStart)
			query = query.Where(cond, arg)
		} else {
			cond, arg := db.TimestampAtOrBeforeExpr(query, "created_at", to)
			query = query.Where(cond, arg)
		}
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

// parseAuditTime 解析审计日志查询时间：RFC3339 按绝对瞬间解析；纯日期 YYYY-MM-DD 按站点业务日历起点解析。
func parseAuditTime(value string, cal *localday.Calendar) (time.Time, bool, bool) {
	value = strings.TrimSpace(value)
	if value == "" {
		return time.Time{}, false, false
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339} {
		parsed, err := time.Parse(layout, value)
		if err == nil {
			return parsed.UTC(), false, true
		}
	}
	if cal == nil {
		cal = localday.SystemLocal()
	}
	if dayStart, err := cal.ParseDay(value); err == nil {
		return dayStart.UTC(), true, true
	}
	return time.Time{}, false, false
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
		if d.DomainExpiresAt.Before(now.UTC().Add(30 * 24 * time.Hour)) {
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

// adminQuotaSettingsDTO 在响应层组合系统全局配额设置、并发版本号与只读站点业务时区元数据，
// 严禁在 system_quota_settings 表增加时区列或允许常规设置写路径覆盖站点时区。
type adminQuotaSettingsDTO struct {
	ID                          uint       `json:"id"`
	Version                     int64      `json:"version"`
	PublicDomainMailboxLimit    int64      `json:"public_domain_mailbox_limit"`
	UserDailyPublicMailboxLimit int64      `json:"user_daily_public_mailbox_limit"`
	RequirePublicDomainForQuota bool       `json:"require_public_domain_for_quota"`
	EnableUserOnboarding        bool       `json:"enable_user_onboarding"`
	StorageWarnPercent          int        `json:"storage_warn_percent"`
	StorageWarnMessage          string     `json:"storage_warn_message,omitempty"`
	BusinessTimezone            string     `json:"business_timezone"`
	CalendarSource              string     `json:"calendar_source,omitempty"`
	CalendarConfirmedAt         *time.Time `json:"calendar_confirmed_at,omitempty"`
	CreatedAt                   time.Time  `json:"created_at"`
	UpdatedAt                   time.Time  `json:"updated_at"`
}

func (h *Handler) buildAdminQuotaSettingsDTO(settings *models.SystemQuotaSettings) adminQuotaSettingsDTO {
	return h.buildAdminQuotaSettingsDTOWithDB(h.DB, settings)
}

func (h *Handler) buildAdminQuotaSettingsDTOWithDB(database *gorm.DB, settings *models.SystemQuotaSettings) adminQuotaSettingsDTO {
	dto := adminQuotaSettingsDTO{
		ID:                          settings.ID,
		Version:                     normalizedPositiveVersion(settings.Revision),
		PublicDomainMailboxLimit:    settings.PublicDomainMailboxLimit,
		UserDailyPublicMailboxLimit: 0, // 已退役，仅兼容旧客户端回读。
		RequirePublicDomainForQuota: settings.RequirePublicDomainForQuota,
		EnableUserOnboarding:        settings.EnableUserOnboarding,
		StorageWarnPercent:          settings.StorageWarnPercent,
		StorageWarnMessage:          settings.StorageWarnMessage,
		CreatedAt:                   settings.CreatedAt,
		UpdatedAt:                   settings.UpdatedAt,
	}
	if cached := h.siteCalendar.Load(); cached != nil && cached.cal != nil {
		dto.BusinessTimezone = cached.cal.Name()
		if cached.row != nil {
			dto.CalendarSource = cached.row.Source
			confirmedAt := cached.row.ConfirmedAt.UTC()
			dto.CalendarConfirmedAt = &confirmedAt
		}
		return dto
	}
	if cal, row, err := db.LoadSiteCalendar(database); err == nil && cal != nil {
		dto.BusinessTimezone = cal.Name()
		if row != nil {
			dto.CalendarSource = row.Source
			confirmedAt := row.ConfirmedAt.UTC()
			dto.CalendarConfirmedAt = &confirmedAt
		}
	}
	return dto
}

// isImmutableTimezonePatchKey 判定请求 JSON 是否夹带任意站点时区只读字段，命中一律 400 拒绝零写入。
func isImmutableTimezonePatchKey(key string) bool {
	switch strings.ToLower(strings.TrimSpace(key)) {
	case "business_timezone", "timezone_name", "site_timezone", "timezone", "calendar_timezone", "calendar_source", "calendar_confirmed_at":
		return true
	default:
		return false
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
	ok(c, h.buildAdminQuotaSettingsDTO(settings))
}

func (h *Handler) patchAdminQuotaSettings(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	rawBody, err := io.ReadAll(io.LimitReader(c.Request.Body, 1<<20))
	if err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	var rawFields map[string]json.RawMessage
	if err := json.Unmarshal(rawBody, &rawFields); err != nil || rawFields == nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	// 严禁在线修改已确认的站点业务时区：哪怕夹带在合法字段中或值为 null/空串，一律显式 400 拒绝且零写入。
	for key := range rawFields {
		if isImmutableTimezonePatchKey(key) {
			fail(c, http.StatusBadRequest, "business_timezone is read-only and cannot be modified online")
			return
		}
	}
	var input struct {
		ExpectedVersion             *int64  `json:"expected_version"`
		PublicDomainMailboxLimit    *int64  `json:"public_domain_mailbox_limit"`
		UserDailyPublicMailboxLimit *int64  `json:"user_daily_public_mailbox_limit"`
		RequirePublicDomainForQuota *bool   `json:"require_public_domain_for_quota"`
		EnableUserOnboarding        *bool   `json:"enable_user_onboarding"`
		StorageWarnPercent          *int    `json:"storage_warn_percent"`
		StorageWarnMessage          *string `json:"storage_warn_message"`
	}
	dec := json.NewDecoder(bytes.NewReader(rawBody))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid or unknown field in quota settings payload")
		return
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	expectedVersion, err := requirePositiveExpectedVersion(input.ExpectedVersion)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	if input.UserDailyPublicMailboxLimit != nil && *input.UserDailyPublicMailboxLimit != 0 {
		fail(c, http.StatusBadRequest, "use domain_mailbox_daily on the plan or personal override")
		return
	}
	if _, err := db.EnsureSystemQuotaSettings(h.DB); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	var updated models.SystemQuotaSettings
	err = h.DB.Transaction(func(tx *gorm.DB) error {
		var current models.SystemQuotaSettings
		if err := lockForUpdate(tx).First(&current, "id = ?", 1).Error; err != nil {
			return err
		}
		currentRev := normalizedPositiveVersion(current.Revision)
		if currentRev != expectedVersion {
			return &settingsVersionConflictError{
				CurrentVersion: currentRev,
				Latest:         h.buildAdminQuotaSettingsDTOWithDB(tx, &current),
				Message:        "quota settings changed, reload before saving",
			}
		}

		next := current
		if input.PublicDomainMailboxLimit != nil {
			if *input.PublicDomainMailboxLimit < 0 {
				return httpStatusError{Status: http.StatusBadRequest, Message: "public_domain_mailbox_limit must be zero or greater"}
			}
			next.PublicDomainMailboxLimit = *input.PublicDomainMailboxLimit
		}
		if input.RequirePublicDomainForQuota != nil {
			next.RequirePublicDomainForQuota = *input.RequirePublicDomainForQuota
		}
		if input.EnableUserOnboarding != nil {
			next.EnableUserOnboarding = *input.EnableUserOnboarding
		}
		if input.StorageWarnPercent != nil {
			if *input.StorageWarnPercent < 0 || *input.StorageWarnPercent > 100 {
				return httpStatusError{Status: http.StatusBadRequest, Message: "storage_warn_percent must be between 0 and 100"}
			}
			next.StorageWarnPercent = *input.StorageWarnPercent
		}
		if input.StorageWarnMessage != nil {
			next.StorageWarnMessage = *input.StorageWarnMessage
		}

		// 限定列更新，保持历史库中已退役的 user_daily_public_mailbox_limit 原值不被误改写。
		res := tx.Model(&models.SystemQuotaSettings{}).
			Where("id = ? AND revision = ?", current.ID, current.Revision).
			Updates(map[string]any{
				"public_domain_mailbox_limit":     next.PublicDomainMailboxLimit,
				"require_public_domain_for_quota": next.RequirePublicDomainForQuota,
				"enable_user_onboarding":          next.EnableUserOnboarding,
				"storage_warn_percent":            next.StorageWarnPercent,
				"storage_warn_message":            next.StorageWarnMessage,
				"revision":                        currentRev + 1,
			})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected != 1 {
			var latest models.SystemQuotaSettings
			if reloadErr := tx.First(&latest, "id = ?", 1).Error; reloadErr != nil {
				return reloadErr
			}
			return &settingsVersionConflictError{
				CurrentVersion: normalizedPositiveVersion(latest.Revision),
				Latest:         h.buildAdminQuotaSettingsDTOWithDB(tx, &latest),
				Message:        "quota settings changed, reload before saving",
			}
		}
		return tx.First(&updated, "id = ?", 1).Error
	})
	if err != nil {
		handleSettingsWriteError(c, err)
		return
	}
	h.audit("quota_settings.patch", actor(c), "system-quota-settings", fmt.Sprintf("version=%d", updated.Revision))
	ok(c, h.buildAdminQuotaSettingsDTO(&updated))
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
	cal := h.calendar()
	now := h.now()
	// 两种来源共用持有和日创建额度。来源计数只作统计，不再执行单独的公开域日限。
	daily, err := quota.ResolveDimensionWithCalendar(h.DB, cal, ownerID, quota.DimDomainMailboxDaily, now)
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
	if !isSameCalendarDate(user.PublicMailboxDate, cal, now) {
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

func isSameCalendarDate(dateStr string, cal *localday.Calendar, now time.Time) bool {
	if dateStr == "" {
		return false
	}
	return dateStr == cal.DayKey(now)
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

// patchAdminLoginSettings 保留过渡期兼容混写语义：按实际触达分组（注册发信 / 登录安全）限定列更新并递增对应版本号；
// 若请求携带预期版本号则严格校验，绝不覆盖 email_delivery_tested_* 或未修改分组。
func (h *Handler) patchAdminLoginSettings(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	var input adminLoginSettingsInput
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if (input.ExpectedVersion != nil && *input.ExpectedVersion < 1) ||
		(input.ExpectedRegistrationVersion != nil && *input.ExpectedRegistrationVersion < 1) ||
		(input.ExpectedSecurityVersion != nil && *input.ExpectedSecurityVersion < 1) {
		fail(c, http.StatusBadRequest, "expected version must be a positive integer")
		return
	}
	if _, err := db.EnsureLoginSettings(h.DB); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	touchesRegistration := input.RegistrationOpen != nil || input.EmailRegistrationEnabled != nil ||
		input.EmailVerificationMode != nil || input.InternalSenderPrefix != nil ||
		input.SMTPHost != nil || input.SMTPPort != nil || input.SMTPSecurity != nil ||
		input.SMTPUsername != nil || input.SMTPPassword != nil || input.ClearSMTPPassword != nil ||
		input.SMTPFromName != nil || input.SMTPFromEmail != nil
	touchesSecurity := input.TurnstileEnabled != nil || input.TurnstileSiteKey != nil ||
		input.TurnstileSecretKey != nil || input.ClearTurnstileSecretKey != nil || input.PasskeyEnabled != nil

	// 过渡期内：若请求显式携带了任意分项预期版本号，则对本次实际触达的每个分组均强制校验对应版本号。
	hasAnyVersion := input.ExpectedVersion != nil || input.ExpectedRegistrationVersion != nil || input.ExpectedSecurityVersion != nil
	if hasAnyVersion && input.ExpectedVersion == nil {
		if touchesRegistration && input.ExpectedRegistrationVersion == nil {
			fail(c, http.StatusBadRequest, "expected_registration_version is required when updating registration fields with version check")
			return
		}
		if touchesSecurity && input.ExpectedSecurityVersion == nil {
			fail(c, http.StatusBadRequest, "expected_security_version is required when updating security fields with version check")
			return
		}
	}

	var updated models.LoginSettings
	err := h.DB.Transaction(func(tx *gorm.DB) error {
		var current models.LoginSettings
		if err := lockForUpdate(tx).First(&current, "id = ?", 1).Error; err != nil {
			return err
		}
		curReg := normalizedPositiveVersion(current.RegistrationRev)
		curSec := normalizedPositiveVersion(current.SecurityRev)

		if input.ExpectedRegistrationVersion != nil && *input.ExpectedRegistrationVersion != curReg {
			return &settingsVersionConflictError{
				CurrentVersion: curReg,
				Latest:         loginSettingsDTO(h.Config, h.decryptLoginSettings(&current)),
				Message:        "registration settings changed, reload before saving",
			}
		}
		if input.ExpectedSecurityVersion != nil && *input.ExpectedSecurityVersion != curSec {
			return &settingsVersionConflictError{
				CurrentVersion: curSec,
				Latest:         loginSettingsDTO(h.Config, h.decryptLoginSettings(&current)),
				Message:        "login security settings changed, reload before saving",
			}
		}
		if input.ExpectedVersion != nil {
			if touchesRegistration && !touchesSecurity && *input.ExpectedVersion != curReg {
				return &settingsVersionConflictError{
					CurrentVersion: curReg,
					Latest:         loginSettingsDTO(h.Config, h.decryptLoginSettings(&current)),
					Message:        "registration settings changed, reload before saving",
				}
			}
			if touchesSecurity && !touchesRegistration && *input.ExpectedVersion != curSec {
				return &settingsVersionConflictError{
					CurrentVersion: curSec,
					Latest:         loginSettingsDTO(h.Config, h.decryptLoginSettings(&current)),
					Message:        "login security settings changed, reload before saving",
				}
			}
			if (!touchesRegistration && !touchesSecurity || (touchesRegistration && touchesSecurity)) &&
				(*input.ExpectedVersion != curReg || *input.ExpectedVersion != curSec) {
				return &settingsVersionConflictError{
					CurrentVersion: max(curReg, curSec),
					Latest:         loginSettingsDTO(h.Config, h.decryptLoginSettings(&current)),
					Message:        "login settings changed, reload before saving",
				}
			}
		}

		plainSettings := h.decryptLoginSettings(&current)
		applyAdminLoginSettingsInput(plainSettings, input)

		updates := map[string]any{}
		where := tx.Model(&models.LoginSettings{}).Where("id = ?", current.ID)

		if touchesSecurity {
			nextTurnstileSecret, _, secretStatus, secretErr := h.resolveSecretField(
				current.TurnstileSecretKey,
				input.TurnstileSecretKey,
				input.ClearTurnstileSecretKey,
				"turnstile_secret_key",
			)
			if secretErr != nil {
				return httpStatusError{Status: secretStatus, Message: secretErr.Error()}
			}
			if nextTurnstileSecret == "" {
				plainSettings.TurnstileSecretKey = ""
			} else {
				plainSettings.TurnstileSecretKey = h.openLegacyOrSealedSecret(nextTurnstileSecret)
			}
			if plainSettings.TurnstileEnabled && (plainSettings.TurnstileSiteKey == "" || plainSettings.TurnstileSecretKey == "") {
				return httpStatusError{Status: http.StatusBadRequest, Message: "turnstile site key and secret key are required when turnstile is enabled"}
			}
			updates["turnstile_enabled"] = plainSettings.TurnstileEnabled
			updates["turnstile_site_key"] = plainSettings.TurnstileSiteKey
			updates["turnstile_secret_key"] = nextTurnstileSecret
			updates["passkey_enabled"] = plainSettings.PasskeyEnabled
			updates["security_rev"] = curSec + 1
			where = where.Where("security_rev = ?", current.SecurityRev)
		}

		if touchesRegistration {
			nextSMTPPassword, _, secretStatus, secretErr := h.resolveSecretField(
				current.SMTPPassword,
				input.SMTPPassword,
				input.ClearSMTPPassword,
				"smtp_password",
			)
			if secretErr != nil {
				return httpStatusError{Status: secretStatus, Message: secretErr.Error()}
			}
			if nextSMTPPassword == "" {
				plainSettings.SMTPPassword = ""
			} else {
				plainSettings.SMTPPassword = h.openLegacyOrSealedSecret(nextSMTPPassword)
			}
			if err := validateLoginEmailSettings(plainSettings); err != nil {
				return httpStatusError{Status: http.StatusBadRequest, Message: err.Error()}
			}
			if plainSettings.EmailRegistrationEnabled && !loginEmailDeliveryReady(h.Config, plainSettings) {
				return httpStatusError{Status: http.StatusBadRequest, Message: "send a test email successfully before enabling email registration"}
			}
			updates["registration_open"] = plainSettings.RegistrationOpen
			updates["email_registration_enabled"] = plainSettings.EmailRegistrationEnabled
			updates["email_verification_mode"] = plainSettings.EmailVerificationMode
			updates["internal_sender_prefix"] = plainSettings.InternalSenderPrefix
			updates["smtp_host"] = plainSettings.SMTPHost
			updates["smtp_port"] = plainSettings.SMTPPort
			updates["smtp_security"] = plainSettings.SMTPSecurity
			updates["smtp_username"] = plainSettings.SMTPUsername
			updates["smtp_password"] = nextSMTPPassword
			updates["smtp_from_name"] = plainSettings.SMTPFromName
			updates["smtp_from_email"] = plainSettings.SMTPFromEmail
			updates["registration_rev"] = curReg + 1
			where = where.Where("registration_rev = ?", current.RegistrationRev)
		}

		if len(updates) == 0 {
			updated = current
			return nil
		}
		res := where.Updates(updates)
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected != 1 {
			var latest models.LoginSettings
			if reloadErr := tx.First(&latest, "id = ?", 1).Error; reloadErr != nil {
				return reloadErr
			}
			return &settingsVersionConflictError{
				CurrentVersion: max(normalizedPositiveVersion(latest.RegistrationRev), normalizedPositiveVersion(latest.SecurityRev)),
				Latest:         loginSettingsDTO(h.Config, h.decryptLoginSettings(&latest)),
				Message:        "login settings changed, reload before saving",
			}
		}
		return tx.First(&updated, "id = ?", 1).Error
	})
	if err != nil {
		handleSettingsWriteError(c, err)
		return
	}
	h.audit("login_settings.patch", actor(c), "login-settings", "")
	ok(c, loginSettingsDTO(h.Config, h.decryptLoginSettings(&updated)))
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
	if input.TurnstileSecretKey != nil && strings.TrimSpace(*input.TurnstileSecretKey) != "" && strings.TrimSpace(*input.TurnstileSecretKey) != "***" {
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
	if input.SMTPPassword != nil && strings.TrimSpace(*input.SMTPPassword) != "" && strings.TrimSpace(*input.SMTPPassword) != "***" {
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
		"registration_version":          normalizedPositiveVersion(settings.RegistrationRev),
		"security_version":              normalizedPositiveVersion(settings.SecurityRev),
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
