package httpapi

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/webhook"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

type createWebhookRequest struct {
	Name      string   `json:"name"`
	URL       string   `json:"url"`
	Events    []string `json:"events"`
	Scope     string   `json:"scope"`
	DomainID  *uint    `json:"domain_id"`
	MailboxID *uint    `json:"mailbox_id"`
	Enabled   *bool    `json:"enabled"`
}

type patchWebhookRequest struct {
	Name      *string   `json:"name"`
	URL       *string   `json:"url"`
	Events    *[]string `json:"events"`
	Scope     *string   `json:"scope"`
	DomainID  *uint     `json:"domain_id"`
	MailboxID *uint     `json:"mailbox_id"`
	Enabled   *bool     `json:"enabled"`
}

type userWebhooksListResponse struct {
	paginatedResponse[WebhookEndpointDTO]
	Summary adminWebhooksSummaryDTO `json:"summary"`
}

func (h *Handler) listWebhooks(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	page, err := parseConsolePage(c.Query("page"))
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	perPage, err := parseStrictPerPage(c.Query("per_page"), 10, consoleMaxPerPage)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	status, err := parseConsoleEnumFilter("status", c.Query("status"), adminWebhooksDatasetSpec)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	fromTime, beforeTime, err := parseConsoleTimeRange(c.Query("created_from"), c.Query("created_before"), adminWebhooksDatasetSpec)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	q, err := parseConsoleSearch(c.Query("q"))
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}

	var (
		total      int64
		totalPages int
		summary    adminWebhooksSummaryDTO
		endpoints  []models.WebhookEndpoint
	)
	if err := withReadView(h.DB.WithContext(c.Request.Context()), func(tx *gorm.DB) error {
		base := tx.Model(&models.WebhookEndpoint{}).
			Joins("LEFT JOIN domains ON domains.id = webhook_endpoints.domain_id").
			Joins("LEFT JOIN mailboxes ON mailboxes.id = webhook_endpoints.mailbox_id").
			Where("webhook_endpoints.owner_id = ?", user.ID)

		// 仅搜名称、脱敏 URL（scheme://host[:port]）、关联域名、关联邮箱与精确正整数 ID，
		// 严禁搜索 secret 或 URL 路径/查询/userinfo 凭据。
		if q != "" {
			like := likeContainsLiteral(strings.ToLower(q))
			publicURLExpr := webhookPublicURLExpr(tx, "webhook_endpoints.url")
			cond := "(LOWER(webhook_endpoints.name) LIKE ?" + likeEscapeClause +
				" OR " + publicURLExpr + " LIKE ?" + likeEscapeClause +
				" OR LOWER(domains.domain) LIKE ?" + likeEscapeClause +
				" OR LOWER(mailboxes.email) LIKE ?" + likeEscapeClause
			args := []any{like, like, like, like}
			if idVal, okID := parseConsolePositiveInt64(q); okID {
				cond += " OR webhook_endpoints.id = ?"
				args = append(args, idVal)
			}
			cond += ")"
			base = base.Where(cond, args...)
		}
		switch status {
		case "enabled":
			base = base.Where("webhook_endpoints.enabled = ?", true)
		case "disabled":
			base = base.Where("webhook_endpoints.enabled = ?", false)
		case "failing":
			base = base.Where("webhook_endpoints.failure_count > 0")
		}
		base = applyConsoleTimeRange(base, "webhook_endpoints.created_at", fromTime, beforeTime)

		if err := base.Session(&gorm.Session{}).
			Select(
				"COUNT(*) AS total, "+
					"COALESCE(SUM(CASE WHEN webhook_endpoints.enabled = ? THEN 1 ELSE 0 END), 0) AS enabled_count, "+
					"COALESCE(SUM(CASE WHEN webhook_endpoints.enabled = ? THEN 1 ELSE 0 END), 0) AS disabled_count, "+
					"COALESCE(SUM(CASE WHEN webhook_endpoints.failure_count > 0 THEN 1 ELSE 0 END), 0) AS failing_count",
				true,
				false,
			).
			Scan(&summary).Error; err != nil {
			return err
		}
		total = summary.Total
		totalPages = pageCount(total, perPage)
		if page > totalPages {
			page = totalPages
		}
		if total == 0 {
			endpoints = []models.WebhookEndpoint{}
			return nil
		}
		return base.Session(&gorm.Session{}).
			Select("webhook_endpoints.*").
			Order(consoleTimestampOrderExpr(tx, "webhook_endpoints.created_at") + " DESC, webhook_endpoints.id DESC").
			Limit(perPage).
			Offset((page - 1) * perPage).
			Find(&endpoints).Error
	}); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	items := make([]WebhookEndpointDTO, 0, len(endpoints))
	for _, endpoint := range endpoints {
		items = append(items, webhookEndpointDTO(endpoint, ""))
	}
	webOK(c, userWebhooksListResponse{
		paginatedResponse: paginatedResponse[WebhookEndpointDTO]{
			Items:      items,
			Page:       page,
			PerPage:    perPage,
			Total:      total,
			TotalPages: totalPages,
		},
		Summary: summary,
	})
}

func (h *Handler) createWebhook(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var input createWebhookRequest
	if err := c.ShouldBindJSON(&input); err != nil && !errors.Is(err, io.EOF) {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	name := strings.TrimSpace(input.Name)
	if name == "" {
		fail(c, http.StatusBadRequest, "name is required")
		return
	}
	targetURL := strings.TrimSpace(input.URL)
	if err := webhook.ValidateEndpointURL(targetURL); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	eventsJSON, err := webhook.EventsJSON(input.Events)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	scope, domainID, mailboxID, ok := h.validateWebhookScope(c, user, input.Scope, input.DomainID, input.MailboxID)
	if !ok {
		return
	}
	enabled := true
	if input.Enabled != nil {
		enabled = *input.Enabled
	}
	var disabledAt *time.Time
	if !enabled {
		now := time.Now()
		disabledAt = &now
	}
	secret, err := newWebhookSecret()
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	endpoint := models.WebhookEndpoint{
		OwnerID:       user.ID,
		Name:          name,
		URL:           targetURL,
		Secret:        secret,
		SecretPreview: webhookSecretPreview(secret),
		Enabled:       enabled,
		EventsJSON:    eventsJSON,
		Scope:         scope,
		DomainID:      domainID,
		MailboxID:     mailboxID,
		DisabledAt:    disabledAt,
	}
	err = h.DB.Transaction(func(tx *gorm.DB) error {
		owner, err := quota.BilledUser(tx, user.ID)
		if err != nil {
			return err
		}
		if !quota.IsRoot(owner) {
			if err := (&Handler{DB: tx}).checkQuotaDimension(owner.ID, quota.DimWebhooks); err != nil {
				return err
			}
		}
		return tx.Create(&endpoint).Error
	})
	var exhausted *quota.ErrQuotaExhausted
	if errors.As(err, &exhausted) {
		failQuota(c, exhausted)
		return
	}
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	created(c, webhookEndpointDTO(endpoint, secret))
}

func (h *Handler) patchWebhook(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	endpoint, ok := h.findWebhookEndpointForUser(c, user)
	if !ok {
		return
	}
	var input patchWebhookRequest
	if err := c.ShouldBindJSON(&input); err != nil && !errors.Is(err, io.EOF) {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	updates := map[string]any{}
	if input.Name != nil {
		name := strings.TrimSpace(*input.Name)
		if name == "" {
			fail(c, http.StatusBadRequest, "name is required")
			return
		}
		updates["name"] = name
	}
	if input.URL != nil {
		targetURL := strings.TrimSpace(*input.URL)
		if err := webhook.ValidateEndpointURL(targetURL); err != nil {
			fail(c, http.StatusBadRequest, err.Error())
			return
		}
		updates["url"] = targetURL
	}
	if input.Events != nil {
		eventsJSON, err := webhook.EventsJSON(*input.Events)
		if err != nil {
			fail(c, http.StatusBadRequest, err.Error())
			return
		}
		updates["events_json"] = eventsJSON
	}
	if input.Scope != nil || input.DomainID != nil || input.MailboxID != nil {
		scope := endpoint.Scope
		if input.Scope != nil {
			scope = *input.Scope
		}
		domainID := endpoint.DomainID
		mailboxID := endpoint.MailboxID
		if input.DomainID != nil {
			domainID = input.DomainID
		}
		if input.MailboxID != nil {
			mailboxID = input.MailboxID
		}
		validScope, validDomainID, validMailboxID, ok := h.validateWebhookScope(c, user, scope, domainID, mailboxID)
		if !ok {
			return
		}
		updates["scope"] = validScope
		updates["domain_id"] = validDomainID
		updates["mailbox_id"] = validMailboxID
	}
	if input.Enabled != nil {
		updates["enabled"] = *input.Enabled
		if *input.Enabled {
			updates["disabled_at"] = nil
		} else {
			now := time.Now()
			updates["disabled_at"] = &now
		}
	}
	if len(updates) > 0 {
		if err := h.DB.Model(endpoint).Updates(updates).Error; err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		if err := h.DB.First(endpoint, "id = ?", endpoint.ID).Error; err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
	}
	webOK(c, webhookEndpointDTO(*endpoint, ""))
}

func (h *Handler) deleteWebhook(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	endpoint, ok := h.findWebhookEndpointForUser(c, user)
	if !ok {
		return
	}
	if err := h.DB.Delete(endpoint).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	webOK(c, gin.H{"deleted": true})
}

func (h *Handler) rotateWebhookSecret(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	endpoint, ok := h.findWebhookEndpointForUser(c, user)
	if !ok {
		return
	}
	secret, err := newWebhookSecret()
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if err := h.DB.Model(endpoint).Updates(map[string]any{
		"secret":         secret,
		"secret_preview": webhookSecretPreview(secret),
	}).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	endpoint.Secret = secret
	endpoint.SecretPreview = webhookSecretPreview(secret)
	webOK(c, webhookEndpointDTO(*endpoint, secret))
}

func (h *Handler) testWebhook(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	endpoint, ok := h.findWebhookEndpointForUser(c, user)
	if !ok {
		return
	}
	if !h.Config.WebhooksEnabled {
		fail(c, http.StatusConflict, "webhooks disabled")
		return
	}
	if !endpoint.Enabled || endpoint.DisabledAt != nil {
		fail(c, http.StatusConflict, webhook.ErrEndpointDisabled.Error())
		return
	}
	delivery, err := webhook.EnqueueTestDelivery(h.dbWithCalendar(), *endpoint, h.now())
	var exhausted *quota.ErrQuotaExhausted
	if errors.As(err, &exhausted) {
		failQuota(c, exhausted)
		return
	}
	if errors.Is(err, webhook.ErrEndpointDisabled) {
		fail(c, http.StatusConflict, webhook.ErrEndpointDisabled.Error())
		return
	}
	if err != nil {
		fail(c, http.StatusInternalServerError, "failed to enqueue webhook test")
		return
	}
	webOK(c, webhookDeliveryDTO(*delivery))
}

func (h *Handler) listWebhookDeliveries(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	endpoint, ok := h.findWebhookEndpointForUser(c, user)
	if !ok {
		return
	}
	h.writeWebhookDeliveries(c, endpoint.ID, false)
}

type adminWebhooksSummaryDTO struct {
	Total    int64 `gorm:"column:total" json:"total"`
	Enabled  int64 `gorm:"column:enabled_count" json:"enabled"`
	Disabled int64 `gorm:"column:disabled_count" json:"disabled"`
	Failing  int64 `gorm:"column:failing_count" json:"failing"`
}

type adminWebhooksListResponse struct {
	Items      []AdminWebhookEndpointDTO `json:"items"`
	Page       int                       `json:"page"`
	PerPage    int                       `json:"per_page"`
	Total      int64                     `json:"total"`
	TotalPages int                       `json:"total_pages"`
	Summary    adminWebhooksSummaryDTO   `json:"summary"`
}

type adminWebhooksFilter struct {
	Status        string
	Scope         string
	CreatedFrom   *time.Time
	CreatedBefore *time.Time
	Q             string
	Sort          string
	Direction     string
}

func parseAdminWebhooksQuery(c *gin.Context) (int, int, adminWebhooksFilter, error) {
	spec := adminWebhooksDatasetSpec
	page, err := parseConsolePage(c.Query("page"))
	if err != nil {
		return 0, 0, adminWebhooksFilter{}, err
	}
	perPage, err := parseConsolePerPage(c.Query("per_page"), spec)
	if err != nil {
		return 0, 0, adminWebhooksFilter{}, err
	}
	status, err := parseConsoleEnumFilter("status", c.Query("status"), spec)
	if err != nil {
		return 0, 0, adminWebhooksFilter{}, err
	}
	// Webhook 的 scope 值 "all" 表示「全站范围」，未筛选应传空或 "any"。
	scopeRaw := strings.ToLower(strings.TrimSpace(c.Query("scope")))
	scope := ""
	switch scopeRaw {
	case "", "any":
	case models.WebhookScopeAll, models.WebhookScopeDomain, models.WebhookScopeMailbox:
		scope = scopeRaw
	default:
		return 0, 0, adminWebhooksFilter{}, errors.New("invalid scope filter")
	}
	fromTime, beforeTime, err := parseConsoleTimeRange(c.Query("created_from"), c.Query("created_before"), spec)
	if err != nil {
		return 0, 0, adminWebhooksFilter{}, err
	}
	q, err := parseConsoleSearch(c.Query("q"))
	if err != nil {
		return 0, 0, adminWebhooksFilter{}, err
	}
	sortKey, direction, err := parseConsoleSort(c.Query("sort"), c.Query("direction"), spec)
	if err != nil {
		return 0, 0, adminWebhooksFilter{}, err
	}
	return page, perPage, adminWebhooksFilter{
		Status:        status,
		Scope:         scope,
		CreatedFrom:   fromTime,
		CreatedBefore: beforeTime,
		Q:             q,
		Sort:          sortKey,
		Direction:     direction,
	}, nil
}

// webhookPublicURLExpr 返回跨 SQLite / PostgreSQL 的脱敏 URL（小写 scheme://host[:port]）SQL 表达式，
// 彻底剥离 userinfo@、/path、?query 与 #fragment，阻断通过 q 搜索盲注回调路径/Token 的侧信道；
// 缺少合法 scheme:// 或主机为空的异常值返回空串（不回落原始 URL）。
func webhookPublicURLExpr(tx *gorm.DB, column string) string {
	trimmed := fmt.Sprintf("TRIM(COALESCE(%s, ''))", column)
	if isPostgresDialector(tx) {
		afterScheme := fmt.Sprintf("SUBSTRING(%s FROM POSITION('://' IN %s) + 3)", trimmed, trimmed)
		// 使用 CHR(63) 代替字面 '?'，防止 GORM Where() 将单引号内的 '?' 误识别为位置参数占位符。
		authority := fmt.Sprintf("SPLIT_PART(SPLIT_PART(SPLIT_PART(%s, '/', 1), CHR(63), 1), '#', 1)", afterScheme)
		host := fmt.Sprintf("REGEXP_REPLACE(%s, '^.*@', '')", authority)
		scheme := fmt.Sprintf("SUBSTRING(%s FROM 1 FOR POSITION('://' IN %s) + 2)", trimmed, trimmed)
		return fmt.Sprintf(
			"(CASE WHEN POSITION('://' IN %s) > 1 AND %s <> '' THEN LOWER(%s || %s) ELSE '' END)",
			trimmed, host, scheme, host,
		)
	}
	// SQLite：利用标量 MIN + NULLIF 定位首个 /、CHAR(63)('?')、# 截断 authority，再剥离 userinfo@；
	// 同样使用 CHAR(63) 避免 GORM Where() 误将 '?' 替换为绑定参数；若 authority 出现多重未转义 @ 则 fail-closed 返回空串。
	scheme := fmt.Sprintf("SUBSTR(%s, 1, INSTR(%s, '://') + 2)", trimmed, trimmed)
	rest := fmt.Sprintf("SUBSTR(%s, INSTR(%s, '://') + 3)", trimmed, trimmed)
	maxPos := fmt.Sprintf("LENGTH(%s) + 1", trimmed)
	authLen := fmt.Sprintf(
		"MIN(COALESCE(NULLIF(INSTR(%s, '/'), 0), %s), COALESCE(NULLIF(INSTR(%s, CHAR(63)), 0), %s), COALESCE(NULLIF(INSTR(%s, '#'), 0), %s)) - 1",
		rest, maxPos, rest, maxPos, rest, maxPos,
	)
	authority := fmt.Sprintf("SUBSTR(%s, 1, %s)", rest, authLen)
	afterAt := fmt.Sprintf("SUBSTR(%s, INSTR(%s, '@') + 1)", authority, authority)
	host := fmt.Sprintf(
		"(CASE WHEN INSTR(%s, '@') > 0 THEN (CASE WHEN INSTR(%s, '@') > 0 THEN '' ELSE %s END) ELSE %s END)",
		authority, afterAt, afterAt, authority,
	)
	return fmt.Sprintf(
		"(CASE WHEN INSTR(%s, '://') > 1 AND %s <> '' THEN LOWER(%s || %s) ELSE '' END)",
		trimmed, host, scheme, host,
	)
}

func buildAdminWebhooksQuery(tx *gorm.DB, filter adminWebhooksFilter) *gorm.DB {
	query := tx.Model(&models.WebhookEndpoint{}).
		Joins("LEFT JOIN users ON users.id = webhook_endpoints.owner_id").
		Joins("LEFT JOIN domains ON domains.id = webhook_endpoints.domain_id").
		Joins("LEFT JOIN mailboxes ON mailboxes.id = webhook_endpoints.mailbox_id")

	// Q7 隐私边界：仅搜索名称、脱敏 URL（协议+主机，剥离 userinfo/path/query/fragment）、所有者、域名、邮箱与精确 ID，绝不搜索路径 Token、密钥与载荷。
	if filter.Q != "" {
		like := likeContainsLiteral(strings.ToLower(filter.Q))
		publicURLExpr := webhookPublicURLExpr(tx, "webhook_endpoints.url")
		cond := "(LOWER(webhook_endpoints.name) LIKE ?" + likeEscapeClause +
			" OR " + publicURLExpr + " LIKE ?" + likeEscapeClause +
			" OR LOWER(users.email) LIKE ?" + likeEscapeClause +
			" OR LOWER(domains.domain) LIKE ?" + likeEscapeClause +
			" OR LOWER(mailboxes.email) LIKE ?" + likeEscapeClause
		args := []any{like, like, like, like, like}
		if idVal, okID := parseConsolePositiveInt64(filter.Q); okID {
			cond += " OR webhook_endpoints.id = ?"
			args = append(args, idVal)
		}
		cond += ")"
		query = query.Where(cond, args...)
	}
	switch filter.Status {
	case "enabled":
		query = query.Where("webhook_endpoints.enabled = ?", true)
	case "disabled":
		query = query.Where("webhook_endpoints.enabled = ?", false)
	case "failing":
		query = query.Where("webhook_endpoints.failure_count > 0")
	}
	if filter.Scope != "" {
		query = query.Where("webhook_endpoints.scope = ?", filter.Scope)
	}
	return applyConsoleTimeRange(query, "webhook_endpoints.created_at", filter.CreatedFrom, filter.CreatedBefore)
}

func applyAdminWebhooksOrder(tx *gorm.DB, sortKey, direction string) *gorm.DB {
	dir := "DESC"
	if direction == "asc" {
		dir = "ASC"
	}
	switch sortKey {
	case "failure_count":
		return tx.Order("webhook_endpoints.failure_count " + dir + ", webhook_endpoints.id " + dir)
	case "last_success_at":
		return tx.Order("CASE WHEN webhook_endpoints.last_success_at IS NULL THEN 1 ELSE 0 END ASC, " + consoleTimestampOrderExpr(tx, "webhook_endpoints.last_success_at") + " " + dir + ", webhook_endpoints.id " + dir)
	case "last_failure_at":
		return tx.Order("CASE WHEN webhook_endpoints.last_failure_at IS NULL THEN 1 ELSE 0 END ASC, " + consoleTimestampOrderExpr(tx, "webhook_endpoints.last_failure_at") + " " + dir + ", webhook_endpoints.id " + dir)
	case "id":
		return tx.Order("webhook_endpoints.id " + dir)
	default:
		return tx.Order(consoleTimestampOrderExpr(tx, "webhook_endpoints.created_at") + " " + dir + ", webhook_endpoints.id " + dir)
	}
}

func (h *Handler) listAdminWebhooks(c *gin.Context) {
	if _, ok := h.requireAdminSession(c); !ok {
		return
	}
	page, perPage, filter, err := parseAdminWebhooksQuery(c)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	var (
		total      int64
		totalPages int
		summary    adminWebhooksSummaryDTO
		endpoints  []models.WebhookEndpoint
	)
	if err := withReadView(h.DB, func(tx *gorm.DB) error {
		base := buildAdminWebhooksQuery(tx, filter)
		if err := base.Session(&gorm.Session{}).
			Select(
				"COUNT(*) AS total, "+
					"COALESCE(SUM(CASE WHEN webhook_endpoints.enabled = ? THEN 1 ELSE 0 END), 0) AS enabled_count, "+
					"COALESCE(SUM(CASE WHEN webhook_endpoints.enabled = ? THEN 1 ELSE 0 END), 0) AS disabled_count, "+
					"COALESCE(SUM(CASE WHEN webhook_endpoints.failure_count > 0 THEN 1 ELSE 0 END), 0) AS failing_count",
				true,
				false,
			).
			Scan(&summary).Error; err != nil {
			return err
		}
		total = summary.Total
		totalPages = pageCount(total, perPage)
		if page > totalPages {
			page = totalPages
		}
		if total == 0 {
			endpoints = []models.WebhookEndpoint{}
			return nil
		}
		return applyAdminWebhooksOrder(
			base.Session(&gorm.Session{}).
				Select("webhook_endpoints.*").
				Preload("Owner").
				Preload("Domain").
				Preload("Mailbox"),
			filter.Sort,
			filter.Direction,
		).
			Limit(perPage).
			Offset((page - 1) * perPage).
			Find(&endpoints).Error
	}); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	items := make([]AdminWebhookEndpointDTO, 0, len(endpoints))
	for _, endpoint := range endpoints {
		items = append(items, adminWebhookEndpointDTO(endpoint))
	}
	webOK(c, adminWebhooksListResponse{
		Items:      items,
		Page:       page,
		PerPage:    perPage,
		Total:      total,
		TotalPages: totalPages,
		Summary:    summary,
	})
}

func (h *Handler) disableAdminWebhook(c *gin.Context) {
	if _, ok := h.requireAdminSession(c); !ok {
		return
	}
	endpoint, ok := h.findAdminWebhookEndpoint(c)
	if !ok {
		return
	}
	now := time.Now()
	if err := h.DB.Model(endpoint).Updates(map[string]any{
		"enabled":     false,
		"disabled_at": &now,
	}).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	endpoint.Enabled = false
	endpoint.DisabledAt = &now
	webOK(c, adminWebhookEndpointDTO(*endpoint))
}

func (h *Handler) deleteAdminWebhook(c *gin.Context) {
	if _, ok := h.requireAdminSession(c); !ok {
		return
	}
	endpoint, ok := h.findAdminWebhookEndpoint(c)
	if !ok {
		return
	}
	if err := h.DB.Delete(endpoint).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	webOK(c, gin.H{"deleted": true})
}

func (h *Handler) listAdminWebhookDeliveries(c *gin.Context) {
	if _, ok := h.requireAdminSession(c); !ok {
		return
	}
	endpoint, ok := h.findAdminWebhookEndpoint(c)
	if !ok {
		return
	}
	h.writeWebhookDeliveries(c, endpoint.ID, true)
}

func (h *Handler) writeWebhookDeliveries(c *gin.Context, endpointID uint, redactDetails bool) {
	page := parsePage(c.Query("page"))
	perPage := parseLimit(c.Query("per_page"), 20, 100)
	query := h.DB.Model(&models.WebhookDelivery{}).Where("endpoint_id = ?", endpointID)
	var total int64
	if err := query.Session(&gorm.Session{}).Count(&total).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	totalPages := pageCount(total, perPage)
	if page > totalPages {
		page = totalPages
	}
	var deliveries []models.WebhookDelivery
	if err := query.Omit("payload_json", "response_body").Order("created_at desc, id desc").
		Limit(perPage).
		Offset((page - 1) * perPage).
		Find(&deliveries).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	items := make([]WebhookDeliveryDTO, 0, len(deliveries))
	for _, delivery := range deliveries {
		dto := webhookDeliveryDTO(delivery)
		if redactDetails {
			dto.Error = ""
		}
		items = append(items, dto)
	}
	webOK(c, paginatedResponse[WebhookDeliveryDTO]{
		Items:      items,
		Page:       page,
		PerPage:    perPage,
		Total:      total,
		TotalPages: totalPages,
	})
}

func (h *Handler) webhookEndpointsForUser(user *models.User) *gorm.DB {
	query := h.DB.Model(&models.WebhookEndpoint{})
	if user == nil {
		return query.Where("1 = 0")
	}
	return query.Where("owner_id = ?", user.ID)
}

func (h *Handler) findWebhookEndpointForUser(c *gin.Context, user *models.User) (*models.WebhookEndpoint, bool) {
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil || id == 0 {
		fail(c, http.StatusNotFound, "webhook not found")
		return nil, false
	}
	var endpoint models.WebhookEndpoint
	err = h.webhookEndpointsForUser(user).Where("id = ?", uint(id)).First(&endpoint).Error
	if err == nil {
		return &endpoint, true
	}
	if errors.Is(err, gorm.ErrRecordNotFound) {
		fail(c, http.StatusNotFound, "webhook not found")
		return nil, false
	}
	fail(c, http.StatusInternalServerError, err.Error())
	return nil, false
}

func (h *Handler) findAdminWebhookEndpoint(c *gin.Context) (*models.WebhookEndpoint, bool) {
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil || id == 0 {
		fail(c, http.StatusNotFound, "webhook not found")
		return nil, false
	}
	var endpoint models.WebhookEndpoint
	err = h.DB.Preload("Owner").Preload("Domain").Preload("Mailbox").First(&endpoint, "id = ?", uint(id)).Error
	if err == nil {
		return &endpoint, true
	}
	if errors.Is(err, gorm.ErrRecordNotFound) {
		fail(c, http.StatusNotFound, "webhook not found")
		return nil, false
	}
	fail(c, http.StatusInternalServerError, err.Error())
	return nil, false
}

func (h *Handler) validateWebhookScope(c *gin.Context, user *models.User, rawScope string, domainID, mailboxID *uint) (string, *uint, *uint, bool) {
	scope := strings.TrimSpace(rawScope)
	if scope == "" {
		scope = models.WebhookScopeAll
	}
	switch scope {
	case models.WebhookScopeAll:
		return scope, nil, nil, true
	case models.WebhookScopeDomain:
		if domainID == nil || *domainID == 0 {
			fail(c, http.StatusBadRequest, "domain_id is required for domain scope")
			return "", nil, nil, false
		}
		var domain models.Domain
		if err := h.DB.First(&domain, "id = ?", *domainID).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				fail(c, http.StatusNotFound, "domain not found")
				return "", nil, nil, false
			}
			fail(c, http.StatusInternalServerError, err.Error())
			return "", nil, nil, false
		}
		if domain.OwnerID == nil || user == nil || *domain.OwnerID != user.ID {
			fail(c, http.StatusForbidden, "domain access denied")
			return "", nil, nil, false
		}
		return scope, domainID, nil, true
	case models.WebhookScopeMailbox:
		if mailboxID == nil || *mailboxID == 0 {
			fail(c, http.StatusBadRequest, "mailbox_id is required for mailbox scope")
			return "", nil, nil, false
		}
		var mailbox models.Mailbox
		if err := h.DB.First(&mailbox, "id = ?", *mailboxID).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				fail(c, http.StatusNotFound, "mailbox not found")
				return "", nil, nil, false
			}
			fail(c, http.StatusInternalServerError, err.Error())
			return "", nil, nil, false
		}
		if user == nil || mailbox.OwnerID != user.ID {
			fail(c, http.StatusForbidden, "mailbox access denied")
			return "", nil, nil, false
		}
		return scope, nil, mailboxID, true
	default:
		fail(c, http.StatusBadRequest, "invalid webhook scope")
		return "", nil, nil, false
	}
}

func webhookEndpointDTO(endpoint models.WebhookEndpoint, secret string) WebhookEndpointDTO {
	events, _ := webhook.EventsFromJSON(endpoint.EventsJSON)
	return WebhookEndpointDTO{
		ID:            endpoint.ID,
		Name:          endpoint.Name,
		URL:           redactWebhookURL(endpoint.URL),
		Secret:        secret,
		SecretPreview: endpoint.SecretPreview,
		Enabled:       endpoint.Enabled,
		Events:        events,
		Scope:         endpoint.Scope,
		DomainID:      endpoint.DomainID,
		MailboxID:     endpoint.MailboxID,
		LastSuccessAt: endpoint.LastSuccessAt,
		LastFailureAt: endpoint.LastFailureAt,
		FailureCount:  endpoint.FailureCount,
		DisabledAt:    endpoint.DisabledAt,
		CreatedAt:     endpoint.CreatedAt,
		UpdatedAt:     endpoint.UpdatedAt,
	}
}

func adminWebhookEndpointDTO(endpoint models.WebhookEndpoint) AdminWebhookEndpointDTO {
	events, _ := webhook.EventsFromJSON(endpoint.EventsJSON)
	dto := AdminWebhookEndpointDTO{
		ID:            endpoint.ID,
		OwnerID:       endpoint.OwnerID,
		Name:          endpoint.Name,
		URL:           redactWebhookURL(endpoint.URL),
		Enabled:       endpoint.Enabled,
		Events:        events,
		Scope:         endpoint.Scope,
		DomainID:      endpoint.DomainID,
		MailboxID:     endpoint.MailboxID,
		LastSuccessAt: endpoint.LastSuccessAt,
		LastFailureAt: endpoint.LastFailureAt,
		FailureCount:  endpoint.FailureCount,
		DisabledAt:    endpoint.DisabledAt,
		CreatedAt:     endpoint.CreatedAt,
		UpdatedAt:     endpoint.UpdatedAt,
	}
	if endpoint.Owner.ID != 0 {
		dto.OwnerEmail = endpoint.Owner.Email
		dto.OwnerRole = endpoint.Owner.Role
	}
	if endpoint.Domain != nil && endpoint.Domain.ID != 0 {
		dto.DomainName = endpoint.Domain.Domain
	}
	if endpoint.Mailbox != nil && endpoint.Mailbox.ID != 0 {
		dto.MailboxEmail = endpoint.Mailbox.Email
	}
	return dto
}

func redactWebhookURL(raw string) string {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return "redacted"
	}
	return parsed.Scheme + "://" + parsed.Host + "/..."
}

func webhookDeliveryDTO(delivery models.WebhookDelivery) WebhookDeliveryDTO {
	return WebhookDeliveryDTO{
		ID:             delivery.ID,
		EndpointID:     delivery.EndpointID,
		EventType:      delivery.EventType,
		MessageID:      delivery.MessageID,
		Status:         delivery.Status,
		AttemptCount:   delivery.AttemptCount,
		MaxAttempts:    delivery.MaxAttempts,
		NextAttemptAt:  delivery.NextAttemptAt,
		LastAttemptAt:  delivery.LastAttemptAt,
		SucceededAt:    delivery.SucceededAt,
		ResponseStatus: delivery.ResponseStatus,
		Error:          delivery.Error,
		CreatedAt:      delivery.CreatedAt,
		UpdatedAt:      delivery.UpdatedAt,
	}
}

func newWebhookSecret() (string, error) {
	random, err := randomURLToken(32)
	if err != nil {
		return "", err
	}
	return "whsec_" + random, nil
}

func webhookSecretPreview(secret string) string {
	if len(secret) <= 14 {
		return secret
	}
	return secret[:10] + "..." + secret[len(secret)-4:]
}
