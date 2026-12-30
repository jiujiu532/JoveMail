package httpapi

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/dnsprovider"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

const dnsPreviewTokenTTL = 15 * time.Minute

type dnsProviderRequest struct {
	Provider    string `json:"provider"`
	DisplayName string `json:"display_name"`
	// AuthType: token | api_key | spaceship (optional, inferred)
	AuthType  string `json:"auth_type"`
	Secret    string `json:"secret"`     // CF token OR CF global api key OR Spaceship api key
	APISecret string `json:"api_secret"` // Spaceship secret
	Email     string `json:"email"`      // CF global api key email
}

type dnsDesiredRecord struct {
	Type     string `json:"type"`
	Name     string `json:"name"`
	Content  string `json:"content"`
	TTL      int    `json:"ttl"`
	Priority int    `json:"priority"`
}

type dnsChangeSetRequest struct {
	ZoneName string `json:"zone_name"`
	ZoneID   string `json:"zone_id"`
	// Preset: jovemail_mx fills desired records if empty.
	Preset     string `json:"preset"`
	MXTarget   string `json:"mx_target"`
	RecordName string `json:"record_name"`
	Priority   int    `json:"priority"`
	// ReplaceMX: when using jovemail_mx, also delete other MX not matching desired.
	// Never deletes non-MX records.
	ReplaceMX bool `json:"replace_mx"`
	// AllowDeletes: for custom desired sets only; default false means upsert-only.
	AllowDeletes bool               `json:"allow_deletes"`
	Desired      []dnsDesiredRecord `json:"desired"`
	Summary      string             `json:"summary"`
}

type dnsChangeSetApplyRequest struct {
	ConfirmToken      string `json:"confirm_token"`
	ProviderAccountID *uint  `json:"provider_account_id,omitempty"`
	ZoneID            string `json:"zone_id,omitempty"`
	ZoneName          string `json:"zone_name,omitempty"`
	ConfirmDeletes    bool   `json:"confirm_deletes,omitempty"`
}

type dnsChangeSetHistoryItem struct {
	ID                  uint       `json:"id"`
	ProviderAccountID   uint       `json:"provider_account_id"`
	Provider            string     `json:"provider,omitempty"`
	ProviderDisplayName string     `json:"provider_display_name,omitempty"`
	ZoneID              string     `json:"zone_id"`
	ZoneName            string     `json:"zone_name"`
	Status              string     `json:"status"`
	Summary             string     `json:"summary"`
	RequestedByUserID   uint       `json:"requested_by_user_id"`
	PreviewExpiresAt    *time.Time `json:"preview_expires_at,omitempty"`
	ErrorMessage        string     `json:"error_message,omitempty"`
	AppliedAt           *time.Time `json:"applied_at,omitempty"`
	CreatedAt           time.Time  `json:"created_at"`
}

func dnsProviderMetadataDTO(row models.DNSProviderAccount) gin.H {
	authType := "token"
	if row.Provider == "spaceship" {
		authType = "spaceship"
	}
	var meta struct {
		AuthType string `json:"auth_type"`
	}
	_ = json.Unmarshal([]byte(row.ExtraJSON), &meta)
	if meta.AuthType != "" {
		authType = meta.AuthType
	}
	return gin.H{
		"id":           row.ID,
		"provider":     row.Provider,
		"display_name": row.DisplayName,
		"enabled":      row.Enabled,
		"auth_type":    authType,
		"created_at":   row.CreatedAt,
		"updated_at":   row.UpdatedAt,
	}
}

func (h *Handler) listDNSProviders(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var rows []models.DNSProviderAccount
	if err := h.DB.Where("owner_id = ?", user.ID).Order("id desc").Find(&rows).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	out := make([]gin.H, 0, len(rows))
	for _, row := range rows {
		out = append(out, dnsProviderMetadataDTO(row))
	}
	ok(c, out)
}

// GET /api/dns-providers/:id — 返回本人 DNS 服务商账号安全元数据（不回传凭据），非本人或不存在返回 404。
func (h *Handler) getDNSProvider(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	account, okAccount := h.loadOwnedDNSProvider(c, user.ID)
	if !okAccount {
		return
	}
	ok(c, dnsProviderMetadataDTO(account))
}

func (h *Handler) createDNSProvider(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var req dnsProviderRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	provider := strings.ToLower(strings.TrimSpace(req.Provider))
	if provider != "cloudflare" && provider != "spaceship" {
		fail(c, http.StatusBadRequest, "provider must be cloudflare or spaceship")
		return
	}
	if strings.TrimSpace(req.DisplayName) == "" || strings.TrimSpace(req.Secret) == "" {
		fail(c, http.StatusBadRequest, "display_name and secret are required")
		return
	}
	authType := strings.ToLower(strings.TrimSpace(req.AuthType))
	var plain string
	switch provider {
	case "cloudflare":
		if authType == "api_key" || strings.TrimSpace(req.Email) != "" {
			if strings.TrimSpace(req.Email) == "" {
				fail(c, http.StatusBadRequest, "email is required for cloudflare api_key auth")
				return
			}
			plain = dnsprovider.EncodeCloudflareAPIKey(req.Secret, req.Email)
			authType = "api_key"
		} else {
			plain = dnsprovider.EncodeCloudflareToken(req.Secret)
			authType = "token"
		}
	case "spaceship":
		if strings.TrimSpace(req.APISecret) == "" {
			fail(c, http.StatusBadRequest, "api_secret is required for spaceship")
			return
		}
		plain = dnsprovider.EncodeSpaceship(req.Secret, req.APISecret)
		authType = "spaceship"
	}
	meta, _ := json.Marshal(map[string]string{"auth_type": authType})
	secretCipher, err := h.sealSecret(plain)
	if err != nil {
		fail(c, http.StatusServiceUnavailable, "secret encryption is unavailable")
		return
	}
	ownerID := user.ID
	row := models.DNSProviderAccount{
		OwnerID:      &ownerID,
		Provider:     provider,
		DisplayName:  strings.TrimSpace(req.DisplayName),
		SecretCipher: secretCipher,
		ExtraJSON:    string(meta),
		Enabled:      true,
	}
	if err := h.DB.Create(&row).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	// Optional validate on create
	if client, err := h.dnsAdapter(row); err == nil {
		if _, err := client.Validate(c.Request.Context()); err != nil {
			// Keep account but report warning via field（上游错误须消毒）
			created(c, gin.H{
				"id": row.ID, "provider": row.Provider, "display_name": row.DisplayName,
				"enabled": row.Enabled, "auth_type": authType, "validation_error": sanitizeDNSProviderError(err),
			})
			return
		}
	}
	created(c, gin.H{
		"id": row.ID, "provider": row.Provider, "display_name": row.DisplayName,
		"enabled": row.Enabled, "auth_type": authType, "created_at": row.CreatedAt,
	})
}

func (h *Handler) validateDNSProvider(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	account, okAccount := h.loadOwnedDNSProvider(c, user.ID)
	if !okAccount {
		return
	}
	client, err := h.dnsAdapter(account)
	if err != nil {
		fail(c, http.StatusBadRequest, sanitizeDNSProviderError(err))
		return
	}
	status, err := client.Validate(c.Request.Context())
	if err != nil {
		fail(c, http.StatusBadGateway, sanitizeDNSProviderError(err))
		return
	}
	ok(c, gin.H{"status": status})
}

func (h *Handler) listDNSProviderZones(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	account, okAccount := h.loadOwnedDNSProvider(c, user.ID)
	if !okAccount {
		return
	}
	client, err := h.dnsAdapter(account)
	if err != nil {
		fail(c, http.StatusBadRequest, sanitizeDNSProviderError(err))
		return
	}
	zones, err := client.ListZones(c.Request.Context())
	if err != nil {
		fail(c, http.StatusBadGateway, sanitizeDNSProviderError(err))
		return
	}
	ok(c, zones)
}

func (h *Handler) listDNSProviderRecords(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	account, okAccount := h.loadOwnedDNSProvider(c, user.ID)
	if !okAccount {
		return
	}
	zoneID := strings.TrimSpace(c.Query("zone_id"))
	zoneName := strings.TrimSpace(c.Query("zone_name"))
	if zoneID == "" {
		zoneID = zoneName
	}
	if zoneID == "" {
		fail(c, http.StatusBadRequest, "zone_id or zone_name is required")
		return
	}
	client, err := h.dnsAdapter(account)
	if err != nil {
		fail(c, http.StatusBadRequest, sanitizeDNSProviderError(err))
		return
	}
	// Cloudflare needs zone id; if name given, resolve.
	if account.Provider == "cloudflare" && !looksLikeCFZoneID(zoneID) {
		zones, zerr := client.ListZones(c.Request.Context())
		if zerr == nil {
			for _, z := range zones {
				if strings.EqualFold(z.Name, zoneID) || strings.EqualFold(z.Name, zoneName) {
					zoneID = z.ID
					break
				}
			}
		}
	}
	recs, err := client.ListRecords(c.Request.Context(), zoneID)
	if err != nil {
		fail(c, http.StatusBadGateway, sanitizeDNSProviderError(err))
		return
	}
	ok(c, recs)
}

func (h *Handler) createDNSChangeSet(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	account, okAccount := h.loadOwnedDNSProvider(c, user.ID)
	if !okAccount {
		return
	}
	var req dnsChangeSetRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	zoneName := strings.TrimSpace(req.ZoneName)
	if zoneName == "" {
		fail(c, http.StatusBadRequest, "zone_name is required")
		return
	}
	for _, record := range req.Desired {
		if record.TTL < 0 {
			fail(c, http.StatusBadRequest, "TTL cannot be negative")
			return
		}
		if record.TTL == 1 && account.Provider != "cloudflare" {
			fail(c, http.StatusBadRequest, "automatic TTL is only supported by Cloudflare")
			return
		}
	}
	zoneID := strings.TrimSpace(req.ZoneID)
	client, err := h.dnsAdapter(account)
	if err != nil {
		fail(c, http.StatusBadRequest, sanitizeDNSProviderError(err))
		return
	}
	ctx := c.Request.Context()
	if account.Provider == "cloudflare" {
		// 仅允许传入合法 32 位 hex zone_id，或留空 / 传域名本身触发 ListZones 解析，拒绝伪造自定义 zone_id 绕过 superseded。
		if zoneID != "" && !looksLikeCFZoneID(zoneID) && !strings.EqualFold(zoneID, zoneName) {
			fail(c, http.StatusBadRequest, "invalid zone_id for cloudflare")
			return
		}
		if zoneID == "" || !looksLikeCFZoneID(zoneID) {
			resolvedZoneID := ""
			zones, zerr := client.ListZones(ctx)
			if zerr == nil {
				for _, z := range zones {
					if strings.EqualFold(z.Name, zoneName) && looksLikeCFZoneID(z.ID) {
						resolvedZoneID = z.ID
						break
					}
				}
			}
			zoneID = resolvedZoneID
		}
		if !looksLikeCFZoneID(zoneID) {
			fail(c, http.StatusBadRequest, "zone_id is required for cloudflare")
			return
		}
		zoneID = strings.ToLower(zoneID)
	} else {
		// Spaceship 以域名本身作为唯一区域标识；若显式传入了不一致的 zone_id 则直接拒绝，避免绕过同区域 superseded 判定。
		if zoneID != "" && !strings.EqualFold(zoneID, zoneName) {
			fail(c, http.StatusBadRequest, "zone_id must match zone_name for spaceship")
			return
		}
		zoneID = strings.ToLower(zoneName)
	}

	desired := make([]dnsprovider.Record, 0)
	for _, r := range req.Desired {
		desired = append(desired, dnsprovider.Record{
			Type: r.Type, Name: r.Name, Content: r.Content, TTL: r.TTL, Priority: r.Priority,
		})
	}
	preset := strings.ToLower(strings.TrimSpace(req.Preset))
	// Only auto-fill desired when empty. Non-empty desired must be preserved even for
	// jovemail_mx/replace_mx so callers can target a specific MX host.
	if len(desired) == 0 {
		mxHost := strings.TrimSpace(req.MXTarget)
		if mxHost == "" {
			mxHost = "mail." + zoneName
		}
		priority := req.Priority
		if priority <= 0 {
			priority = 10
		}
		desired = dnsprovider.JoveMailMXDesired(zoneName, mxHost, priority)
		// 空清单的默认预设未指定 TTL。已有记录沿用原值，新建时由适配器填 300 秒。
		desired[0].TTL = 0
		if preset == "" {
			preset = "jovemail_mx"
		}
	}
	// replace_mx implies MX-only policy even without an explicit preset label.
	if req.ReplaceMX && preset == "" {
		preset = "jovemail_mx"
	}

	opts, needsDeleteAuth := buildDNSDiffOptions(preset, req.ReplaceMX, req.AllowDeletes)

	// Load current records for real diff.
	listZoneKey := zoneID
	if account.Provider == "spaceship" {
		listZoneKey = zoneName
	}
	current, listErr := client.ListRecords(ctx, listZoneKey)
	if listErr != nil {
		if needsDeleteAuth {
			// Cannot safely authorize deletes without a successful list.
			fail(c, http.StatusBadGateway, "cannot preview deletes: failed to list current DNS records")
			return
		}
		// Upsert-only: treat current as empty → create-only preview.
		current = nil
	}

	changes := dnsprovider.DiffRecordsWithOptions(current, desired, zoneName, opts)
	if account.Provider == "cloudflare" {
		for _, change := range changes {
			if change.Before != nil && change.Before.Proxied && change.After != nil && change.After.TTL > 1 {
				fail(c, http.StatusBadRequest, "proxied Cloudflare records require automatic TTL")
				return
			}
		}
	}
	// Defense in depth: never emit deletes without authorization.
	if !opts.AllowDeletes {
		filtered := make([]dnsprovider.Change, 0, len(changes))
		for _, ch := range changes {
			if ch.Operation == "delete" {
				continue
			}
			filtered = append(filtered, ch)
		}
		changes = filtered
	}
	// replace_mx must never delete non-MX even if caller tampered.
	if preset == "jovemail_mx" {
		filtered := make([]dnsprovider.Change, 0, len(changes))
		for _, ch := range changes {
			if ch.Operation == "delete" {
				if ch.Before == nil || !strings.EqualFold(ch.Before.Type, "MX") {
					continue
				}
			}
			filtered = append(filtered, ch)
		}
		changes = filtered
	}

	h.persistDNSChangeSet(c, user, account, zoneName, zoneID, changes, req, desired, current, listErr, opts)
}

func generateDNSConfirmToken() (plain string, hashHex string, err error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", "", err
	}
	plain = base64.RawURLEncoding.EncodeToString(buf)
	return plain, hashDNSConfirmToken(plain), nil
}

func hashDNSConfirmToken(token string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(token)))
	return hex.EncodeToString(sum[:])
}

func (h *Handler) persistDNSChangeSet(
	c *gin.Context,
	user *models.User,
	account models.DNSProviderAccount,
	zoneName, zoneID string,
	changes []dnsprovider.Change,
	req dnsChangeSetRequest,
	desired []dnsprovider.Record,
	current []dnsprovider.Record,
	listErr error,
	opts dnsprovider.DiffOptions,
) {
	summary := strings.TrimSpace(req.Summary)
	if summary == "" {
		summary = dnsprovider.SummarizeChanges(changes)
	}
	listError := ""
	if listErr != nil {
		listError = sanitizeDNSProviderError(listErr)
	}
	confirmToken, confirmTokenHash, err := generateDNSConfirmToken()
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	now := h.now().UTC()
	previewExpiresAt := now.Add(dnsPreviewTokenTTL)

	meta, _ := json.Marshal(map[string]any{
		"zone_id":       zoneID,
		"zone_name":     zoneName,
		"desired":       desired,
		"current_count": len(current),
		"allow_deletes": opts.AllowDeletes,
		"replace_mx":    req.ReplaceMX,
		"preset":        strings.ToLower(strings.TrimSpace(req.Preset)),
		"list_error":    listError,
		"delete_count":  dnsprovider.CountDeletes(changes),
	})

	cs := models.DNSChangeSet{
		ProviderAccountID: account.ID,
		ZoneID:            zoneID,
		ZoneName:          zoneName,
		Status:            "previewed",
		Summary:           summary,
		RequestedByUserID: user.ID,
		PreviewExpiresAt:  &previewExpiresAt,
		ConfirmTokenHash:  confirmTokenHash,
		ErrorMessage:      "",
	}
	opsOut := make([]models.DNSChangeOperation, 0, len(changes))

	// 同事务将同账号同区域先前处于 previewed 状态的旧预览置为 superseded，确保每次仅最新预览可执行。
	if err := h.DB.Transaction(func(tx *gorm.DB) error {
		supersedeQuery := tx.Model(&models.DNSChangeSet{}).
			Where("requested_by_user_id = ? AND provider_account_id = ? AND status = ?", user.ID, account.ID, "previewed")
		lowerZoneID := strings.ToLower(zoneID)
		lowerZoneName := strings.ToLower(zoneName)
		switch {
		case account.Provider == "spaceship":
			supersedeQuery = supersedeQuery.Where(
				"(LOWER(zone_id) = ? OR LOWER(zone_name) = ?)",
				lowerZoneID, lowerZoneName,
			)
		case lowerZoneID != "":
			supersedeQuery = supersedeQuery.Where(
				"(LOWER(zone_id) = ? OR (zone_id = '' AND LOWER(zone_name) = ?))",
				lowerZoneID, lowerZoneName,
			)
		default:
			supersedeQuery = supersedeQuery.Where("LOWER(zone_name) = ?", lowerZoneName)
		}
		if err := supersedeQuery.Update("status", "superseded").Error; err != nil {
			return err
		}
		if err := tx.Create(&cs).Error; err != nil {
			return err
		}
		for _, ch := range changes {
			op := models.DNSChangeOperation{
				ChangeSetID: cs.ID,
				Operation:   ch.Operation,
				Status:      "previewed",
			}
			if ch.After != nil {
				op.RecordType = ch.After.Type
				op.RecordName = ch.After.Name
			} else if ch.Before != nil {
				op.RecordType = ch.Before.Type
				op.RecordName = ch.Before.Name
			}
			if ch.Before != nil {
				b, _ := json.Marshal(ch.Before)
				op.BeforeJSON = string(b)
			}
			if ch.Operation == "delete" && ch.Before != nil {
				payload := map[string]any{"zone_id": zoneID, "zone_name": zoneName, "record": ch.Before}
				b, _ := json.Marshal(payload)
				op.AfterJSON = string(b)
			} else if ch.After != nil {
				payload := map[string]any{"zone_id": zoneID, "zone_name": zoneName, "record": ch.After}
				b, _ := json.Marshal(payload)
				op.AfterJSON = string(b)
			}
			if err := tx.Create(&op).Error; err != nil {
				return err
			}
			opsOut = append(opsOut, op)
		}
		if len(changes) == 0 {
			op := models.DNSChangeOperation{
				ChangeSetID: cs.ID,
				Operation:   "noop",
				RecordType:  "NONE",
				RecordName:  zoneName,
				AfterJSON:   string(meta),
				Status:      "previewed",
			}
			if err := tx.Create(&op).Error; err != nil {
				return err
			}
			opsOut = append(opsOut, op)
		} else {
			metaOp := models.DNSChangeOperation{
				ChangeSetID: cs.ID,
				Operation:   "meta",
				RecordType:  "META",
				RecordName:  zoneName,
				AfterJSON:   string(meta),
				Status:      "previewed",
			}
			if err := tx.Create(&metaOp).Error; err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	created(c, gin.H{
		"change_set":         cs,
		"operations":         opsOut,
		"changes":            changes,
		"summary":            summary,
		"zone_id":            zoneID,
		"allow_deletes":      opts.AllowDeletes,
		"replace_mx":         req.ReplaceMX,
		"delete_count":       dnsprovider.CountDeletes(changes),
		"confirm_token":      confirmToken,
		"preview_expires_at": previewExpiresAt.Format(time.RFC3339),
		"meta":               json.RawMessage(meta),
	})
}

func sanitizeDNSProviderError(err error) string {
	if err == nil {
		return ""
	}
	raw := err.Error()
	lower := strings.ToLower(raw)
	// 先对完整原始错误信息检查敏感词，防止超长响应中后段的凭据/密钥被先截断绕过。
	for _, kw := range []string{
		"authorization",
		"api_key",
		"api-key",
		"auth_key",
		"auth-key",
		"credential",
		"password",
		"cookie",
		"token",
		"bearer",
		"secret",
	} {
		if strings.Contains(lower, kw) {
			return "provider request failed"
		}
	}
	// 清理非法 UTF-8 字节与 NUL 字节，再按 Unicode 字符数安全截断，杜绝 PG16 SQLSTATE 22021 写库失败。
	msg := strings.ToValidUTF8(raw, "")
	msg = strings.ReplaceAll(msg, "\x00", "")
	msg = strings.TrimSpace(msg)
	if msg == "" {
		return "provider request failed"
	}
	runes := []rune(msg)
	if len(runes) > 200 {
		msg = string(runes[:200]) + "…"
	}
	return msg
}

type dnsChangeSetsQueryFilter struct {
	Page              int
	PerPage           int
	ProviderAccountID *int64
	ZoneID            string
	ZoneName          string
	Status            string
	Query             string
	CreatedFrom       *time.Time
	CreatedBefore     *time.Time
	Sort              string
	Direction         string
}

func parseDNSChangeSetsQuery(c *gin.Context) (dnsChangeSetsQueryFilter, error) {
	page, err := parseConsolePage(c.Query("page"))
	if err != nil {
		return dnsChangeSetsQueryFilter{}, err
	}
	perPage, err := parseConsolePerPage(c.Query("per_page"), dnsChangeSetsDatasetSpec)
	if err != nil {
		return dnsChangeSetsQueryFilter{}, err
	}
	fromTime, beforeTime, err := parseConsoleTimeRange(c.Query("created_from"), c.Query("created_before"), dnsChangeSetsDatasetSpec)
	if err != nil {
		return dnsChangeSetsQueryFilter{}, err
	}
	status, err := parseConsoleEnumFilter("status", c.Query("status"), dnsChangeSetsDatasetSpec)
	if err != nil {
		return dnsChangeSetsQueryFilter{}, err
	}
	q, err := parseConsoleSearch(c.Query("q"))
	if err != nil {
		return dnsChangeSetsQueryFilter{}, err
	}
	sortKey, direction, err := parseConsoleSort(c.Query("sort"), c.Query("direction"), dnsChangeSetsDatasetSpec)
	if err != nil {
		return dnsChangeSetsQueryFilter{}, err
	}

	var providerAccountID *int64
	rawProvider := strings.TrimSpace(c.Query("provider_account_id"))
	if rawProvider == "" {
		rawProvider = strings.TrimSpace(c.Query("provider_id"))
	}
	if rawProvider != "" {
		parsed, ok := parseConsolePositiveInt64(rawProvider)
		if !ok {
			return dnsChangeSetsQueryFilter{}, errors.New("provider_account_id must be a positive integer")
		}
		providerAccountID = &parsed
	}

	return dnsChangeSetsQueryFilter{
		Page:              page,
		PerPage:           perPage,
		ProviderAccountID: providerAccountID,
		ZoneID:            strings.TrimSpace(c.Query("zone_id")),
		ZoneName:          strings.TrimSpace(c.Query("zone_name")),
		Status:            status,
		Query:             q,
		CreatedFrom:       fromTime,
		CreatedBefore:     beforeTime,
		Sort:              sortKey,
		Direction:         direction,
	}, nil
}

// GET /api/dns-change-sets — 本人 DNS 变更只读历史列表（支持 T06 分页/筛选/排序/summary，绝不返回 confirm_token）。
func (h *Handler) listDNSChangeSets(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	filter, err := parseDNSChangeSetsQuery(c)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}

	var (
		items      []dnsChangeSetHistoryItem
		total      int64
		totalPages int
		page       int
		summary    map[string]int64
	)
	if err := withReadView(h.DB, func(tx *gorm.DB) error {
		base := tx.Model(&models.DNSChangeSet{}).Where("requested_by_user_id = ?", user.ID)
		if filter.ProviderAccountID != nil {
			base = base.Where("provider_account_id = ?", *filter.ProviderAccountID)
		}
		if filter.ZoneID != "" {
			base = base.Where("LOWER(zone_id) = ?", strings.ToLower(filter.ZoneID))
		}
		if filter.ZoneName != "" {
			base = base.Where("LOWER(zone_name) = ?", strings.ToLower(filter.ZoneName))
		}
		if filter.Status != "" {
			base = base.Where("status = ?", filter.Status)
		}
		if filter.Query != "" {
			like := likeContainsLiteral(strings.ToLower(filter.Query))
			cond := "(LOWER(zone_name) LIKE ?" + likeEscapeClause +
				" OR LOWER(zone_id) LIKE ?" + likeEscapeClause +
				" OR LOWER(summary) LIKE ?" + likeEscapeClause +
				" OR LOWER(error_message) LIKE ?" + likeEscapeClause
			args := []any{like, like, like, like}
			if exactID, ok := parseConsolePositiveInt64(filter.Query); ok {
				cond += " OR id = ?"
				args = append(args, exactID)
			}
			cond += ")"
			base = base.Where(cond, args...)
		}
		base = applyConsoleTimeRange(base, "created_at", filter.CreatedFrom, filter.CreatedBefore)

		if err := base.Session(&gorm.Session{}).Count(&total).Error; err != nil {
			return err
		}

		summary = map[string]int64{
			"total":      total,
			"previewed":  0,
			"applying":   0,
			"applied":    0,
			"failed":     0,
			"superseded": 0,
		}
		type statusAgg struct {
			Status string
			Total  int64
		}
		var aggRows []statusAgg
		if err := base.Session(&gorm.Session{}).Select("status, COUNT(*) AS total").Group("status").Scan(&aggRows).Error; err != nil {
			return err
		}
		for _, r := range aggRows {
			switch r.Status {
			case "previewed", "applying", "applied", "failed", "superseded":
				summary[r.Status] += r.Total
			}
		}

		totalPages = pageCount(total, filter.PerPage)
		page = filter.Page
		if page > totalPages {
			page = totalPages
		}

		dirSQL := "DESC"
		if filter.Direction == "asc" {
			dirSQL = "ASC"
		}
		var orderSQL string
		switch filter.Sort {
		case "applied_at":
			col := consoleTimestampOrderExpr(tx, "applied_at")
			orderSQL = "CASE WHEN applied_at IS NULL THEN 1 ELSE 0 END ASC, " + col + " " + dirSQL + ", id " + dirSQL
		case "id":
			orderSQL = "id " + dirSQL
		case "status":
			orderSQL = "status " + dirSQL + ", id " + dirSQL
		case "zone_name":
			orderSQL = "LOWER(zone_name) " + dirSQL + ", id " + dirSQL
		default:
			orderSQL = consoleTimestampOrderExpr(tx, "created_at") + " " + dirSQL + ", id " + dirSQL
		}

		var rows []models.DNSChangeSet
		if err := base.Session(&gorm.Session{}).
			Order(orderSQL).
			Offset((page - 1) * filter.PerPage).
			Limit(filter.PerPage).
			Find(&rows).Error; err != nil {
			return err
		}

		providerMap := make(map[uint]models.DNSProviderAccount)
		providerIDs := make([]uint, 0, len(rows))
		seenProvider := make(map[uint]struct{}, len(rows))
		for _, r := range rows {
			if _, ok := seenProvider[r.ProviderAccountID]; ok {
				continue
			}
			seenProvider[r.ProviderAccountID] = struct{}{}
			providerIDs = append(providerIDs, r.ProviderAccountID)
		}
		if len(providerIDs) > 0 {
			var accounts []models.DNSProviderAccount
			if err := tx.Select("id", "provider", "display_name").
				Where("owner_id = ? AND id IN ?", user.ID, providerIDs).
				Find(&accounts).Error; err != nil {
				return err
			}
			for _, acc := range accounts {
				providerMap[acc.ID] = acc
			}
		}

		items = make([]dnsChangeSetHistoryItem, 0, len(rows))
		for _, r := range rows {
			acc := providerMap[r.ProviderAccountID]
			items = append(items, dnsChangeSetHistoryItem{
				ID:                  r.ID,
				ProviderAccountID:   r.ProviderAccountID,
				Provider:            acc.Provider,
				ProviderDisplayName: acc.DisplayName,
				ZoneID:              r.ZoneID,
				ZoneName:            r.ZoneName,
				Status:              r.Status,
				Summary:             r.Summary,
				RequestedByUserID:   r.RequestedByUserID,
				PreviewExpiresAt:    r.PreviewExpiresAt,
				ErrorMessage:        r.ErrorMessage,
				AppliedAt:           r.AppliedAt,
				CreatedAt:           r.CreatedAt,
			})
		}
		return nil
	}); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	ok(c, gin.H{
		"items":       items,
		"change_sets": items,
		"page":        page,
		"per_page":    filter.PerPage,
		"total":       total,
		"total_pages": totalPages,
		"summary":     summary,
	})
}

func (h *Handler) applyDNSChangeSet(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil || id == 0 {
		fail(c, http.StatusBadRequest, "invalid id")
		return
	}
	var req dnsChangeSetApplyRequest
	if c.Request.Body != nil && c.Request.ContentLength != 0 {
		if err := c.ShouldBindJSON(&req); err != nil && !errors.Is(err, io.EOF) {
			fail(c, http.StatusBadRequest, "invalid json")
			return
		}
	}

	var cs models.DNSChangeSet
	if err := h.DB.Where("id = ? AND requested_by_user_id = ?", id, user.ID).First(&cs).Error; err != nil {
		fail(c, http.StatusNotFound, "change set not found")
		return
	}
	var account models.DNSProviderAccount
	if err := h.DB.Where("id = ? AND owner_id = ?", cs.ProviderAccountID, user.ID).First(&account).Error; err != nil {
		fail(c, http.StatusNotFound, "provider not found")
		return
	}

	// 严格门禁：仅当次 previewed 变更集允许执行，已应用/失败/替代/执行中一律返 409 要求重新预览。
	if cs.Status != "previewed" {
		fail(c, http.StatusConflict, "change set can no longer be applied; please preview again")
		return
	}
	token := strings.TrimSpace(req.ConfirmToken)
	if token == "" || cs.ConfirmTokenHash == "" {
		fail(c, http.StatusConflict, "confirm_token is required; please preview again")
		return
	}
	providedHash := hashDNSConfirmToken(token)
	if subtle.ConstantTimeCompare([]byte(providedHash), []byte(cs.ConfirmTokenHash)) != 1 {
		fail(c, http.StatusConflict, "invalid confirm_token; please preview again")
		return
	}
	now := h.now().UTC()
	if cs.PreviewExpiresAt == nil || now.After(cs.PreviewExpiresAt.UTC()) {
		fail(c, http.StatusConflict, "preview expired; please preview again")
		return
	}
	if req.ProviderAccountID != nil && *req.ProviderAccountID != cs.ProviderAccountID {
		fail(c, http.StatusConflict, "provider_account_id mismatch; please preview again")
		return
	}
	if reqZoneID := strings.TrimSpace(req.ZoneID); reqZoneID != "" && !strings.EqualFold(reqZoneID, cs.ZoneID) {
		fail(c, http.StatusConflict, "zone_id mismatch; please preview again")
		return
	}
	if reqZoneName := strings.TrimSpace(req.ZoneName); reqZoneName != "" && !strings.EqualFold(reqZoneName, cs.ZoneName) {
		fail(c, http.StatusConflict, "zone_name mismatch; please preview again")
		return
	}

	client, err := h.dnsAdapter(account)
	if err != nil {
		fail(c, http.StatusBadRequest, sanitizeDNSProviderError(err))
		return
	}

	var ops []models.DNSChangeOperation
	if err := h.DB.Where("change_set_id = ?", cs.ID).Find(&ops).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	zoneID := cs.ZoneID
	zoneName := cs.ZoneName
	allowDeletes := false
	replaceMX := false
	preset := ""
	changes := make([]dnsprovider.Change, 0, len(ops))
	for _, op := range ops {
		switch op.Operation {
		case "noop", "meta":
			var meta struct {
				ZoneID       string `json:"zone_id"`
				ZoneName     string `json:"zone_name"`
				AllowDeletes bool   `json:"allow_deletes"`
				ReplaceMX    bool   `json:"replace_mx"`
				Preset       string `json:"preset"`
			}
			_ = json.Unmarshal([]byte(op.AfterJSON), &meta)
			if meta.ZoneID != "" {
				zoneID = meta.ZoneID
			}
			if meta.ZoneName != "" {
				zoneName = meta.ZoneName
			}
			if meta.AllowDeletes {
				allowDeletes = true
			}
			if meta.ReplaceMX {
				replaceMX = true
			}
			if meta.Preset != "" {
				preset = meta.Preset
			}
			continue
		}
		if op.Operation != "create" && op.Operation != "update" && op.Operation != "delete" {
			fail(c, http.StatusBadRequest, "change set contains unsupported operation")
			return
		}
		var wrapped struct {
			ZoneID   string             `json:"zone_id"`
			ZoneName string             `json:"zone_name"`
			Record   dnsprovider.Record `json:"record"`
		}
		_ = json.Unmarshal([]byte(op.AfterJSON), &wrapped)
		if wrapped.ZoneID != "" {
			zoneID = wrapped.ZoneID
		}
		if wrapped.ZoneName != "" {
			zoneName = wrapped.ZoneName
		}
		ch := dnsprovider.Change{Operation: op.Operation}
		if op.BeforeJSON != "" {
			var before dnsprovider.Record
			if json.Unmarshal([]byte(op.BeforeJSON), &before) == nil {
				ch.Before = &before
			}
		}
		if wrapped.Record.Type != "" {
			rec := wrapped.Record
			if op.Operation == "delete" {
				if ch.Before == nil {
					ch.Before = &rec
				}
			} else {
				ch.After = &rec
			}
		} else if op.AfterJSON != "" && op.Operation != "delete" {
			var legacy struct {
				ZoneID   string `json:"zone_id"`
				MXTarget string `json:"mx_target"`
				Name     string `json:"name"`
				Priority int    `json:"priority"`
			}
			if json.Unmarshal([]byte(op.AfterJSON), &legacy) == nil && legacy.MXTarget != "" {
				if legacy.ZoneID != "" {
					zoneID = legacy.ZoneID
				}
				name := legacy.Name
				if name == "" {
					name = "@"
				}
				p := legacy.Priority
				if p <= 0 {
					p = 10
				}
				rec := dnsprovider.Record{Type: "MX", Name: name, Content: legacy.MXTarget, Priority: p, TTL: 300}
				ch.After = &rec
				if ch.Operation == "" {
					ch.Operation = "create"
				}
			}
		}
		if ch.Operation == "delete" && ch.Before == nil {
			fail(c, http.StatusBadRequest, "delete operation missing before record")
			return
		}
		if ch.Operation != "" {
			changes = append(changes, ch)
		}
	}

	// Re-validate delete authorization from preview meta + 保留删除二次确认门槛。
	deleteCount := dnsprovider.CountDeletes(changes)
	if deleteCount > 0 {
		if !allowDeletes && !replaceMX {
			fail(c, http.StatusForbidden, "change set contains deletes without allow_deletes/replace_mx authorization")
			return
		}
		if replaceMX || preset == "jovemail_mx" {
			for _, ch := range changes {
				if ch.Operation != "delete" {
					continue
				}
				if ch.Before == nil || !strings.EqualFold(ch.Before.Type, "MX") {
					fail(c, http.StatusForbidden, "replace_mx change set cannot delete non-MX records")
					return
				}
			}
		}
		if !req.ConfirmDeletes {
			fail(c, http.StatusConflict, "delete confirmation is required for change sets with deletes")
			return
		}
	}

	applyKey := zoneID
	if account.Provider == "spaceship" {
		applyKey = zoneName
	}
	if applyKey == "" {
		fail(c, http.StatusBadRequest, "missing zone_id/zone_name for apply")
		return
	}

	// 事务内原子条件更新抢占 previewed -> applying，防止并发重复执行外部 DNS 写入。
	var claimed bool
	if err := h.DB.Transaction(func(tx *gorm.DB) error {
		res := tx.Model(&models.DNSChangeSet{}).
			Where("id = ? AND requested_by_user_id = ? AND status = ? AND confirm_token_hash = ?", cs.ID, user.ID, "previewed", cs.ConfirmTokenHash).
			Update("status", "applying")
		if res.Error != nil {
			return res.Error
		}
		claimed = res.RowsAffected == 1
		return nil
	}); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if !claimed {
		fail(c, http.StatusConflict, "change set is already being applied or superseded; please preview again")
		return
	}
	cs.Status = "applying"

	if len(changes) == 0 {
		appliedAt := h.now().UTC()
		cs.Status = "applied"
		cs.AppliedAt = &appliedAt
		cs.ErrorMessage = ""
		if err := h.DB.Model(&models.DNSChangeSet{}).Where("id = ?", cs.ID).Updates(map[string]any{
			"status":        "applied",
			"applied_at":    appliedAt,
			"error_message": "",
		}).Error; err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		_ = h.DB.Model(&models.DNSChangeOperation{}).
			Where("change_set_id = ? AND operation <> ?", cs.ID, "meta").
			Update("status", "applied").Error
		ok(c, gin.H{"change_set": cs, "note": "no changes"})
		return
	}

	if err := client.ApplyChanges(c.Request.Context(), applyKey, changes); err != nil {
		sanitizedErr := sanitizeDNSProviderError(err)
		cs.Status = "failed"
		cs.ErrorMessage = sanitizedErr
		if uErr := h.DB.Model(&models.DNSChangeSet{}).Where("id = ?", cs.ID).Updates(map[string]any{
			"status":        "failed",
			"error_message": sanitizedErr,
		}).Error; uErr != nil {
			// 若带错误详情落库失败，兜底写入安全常量错误串以推进至 failed，防止永久滞留 applying。
			const fallbackErr = "provider request failed"
			cs.ErrorMessage = fallbackErr
			_ = h.DB.Model(&models.DNSChangeSet{}).Where("id = ?", cs.ID).Updates(map[string]any{
				"status":        "failed",
				"error_message": fallbackErr,
			}).Error
		}
		_ = h.DB.Model(&models.DNSChangeOperation{}).
			Where("change_set_id = ? AND operation NOT IN ?", cs.ID, []string{"meta", "noop"}).
			Update("status", "failed").Error
		fail(c, http.StatusBadGateway, cs.ErrorMessage)
		return
	}

	appliedAt := h.now().UTC()
	cs.Status = "applied"
	cs.AppliedAt = &appliedAt
	cs.ErrorMessage = ""
	if err := h.DB.Model(&models.DNSChangeSet{}).Where("id = ?", cs.ID).Updates(map[string]any{
		"status":        "applied",
		"applied_at":    appliedAt,
		"error_message": "",
	}).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	_ = h.DB.Model(&models.DNSChangeOperation{}).
		Where("change_set_id = ? AND operation <> ?", cs.ID, "meta").
		Update("status", "applied").Error
	ok(c, cs)
}

type dnsAdapter interface {
	Validate(ctx context.Context) (string, error)
	ListZones(ctx context.Context) ([]dnsprovider.Zone, error)
	ListRecords(ctx context.Context, zoneID string) ([]dnsprovider.Record, error)
	ApplyChanges(ctx context.Context, zoneID string, changes []dnsprovider.Change) error
}

func (h *Handler) loadOwnedDNSProvider(c *gin.Context, ownerID uint) (models.DNSProviderAccount, bool) {
	providerID, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil || providerID == 0 {
		fail(c, http.StatusBadRequest, "invalid id")
		return models.DNSProviderAccount{}, false
	}
	var account models.DNSProviderAccount
	if err := h.DB.Where("id = ? AND owner_id = ?", providerID, ownerID).First(&account).Error; err != nil {
		fail(c, http.StatusNotFound, "provider not found")
		return models.DNSProviderAccount{}, false
	}
	return account, true
}

func (h *Handler) dnsAdapter(account models.DNSProviderAccount) (dnsAdapter, error) {
	plain := h.openSecret(account.SecretCipher)
	if plain == "" {
		return nil, fmt.Errorf("provider secret unavailable")
	}
	// Migrate legacy spaceship dual storage in extra_json.
	if account.Provider == "spaceship" {
		if bundle, err := dnsprovider.ParseCredentials(plain); err == nil {
			if bundle.APISecret == "" && account.ExtraJSON != "" {
				var extra struct {
					APISecretCipher string `json:"api_secret_cipher"`
				}
				if json.Unmarshal([]byte(account.ExtraJSON), &extra) == nil {
					if sec := h.openSecret(extra.APISecretCipher); sec != "" {
						plain = dnsprovider.EncodeSpaceship(firstNonEmpty(bundle.APIKey, bundle.Token, plain), sec)
					}
				}
			}
		}
	}
	switch account.Provider {
	case "cloudflare":
		return dnsprovider.NewCloudflareFromPlain(plain)
	case "spaceship":
		return dnsprovider.NewSpaceshipFromPlain(plain)
	default:
		return nil, fmt.Errorf("unsupported provider %s", account.Provider)
	}
}

func looksLikeCFZoneID(v string) bool {
	// Cloudflare zone IDs are 32 hex chars.
	if len(v) != 32 {
		return false
	}
	for _, r := range v {
		if (r < '0' || r > '9') && (r < 'a' || r > 'f') && (r < 'A' || r > 'F') {
			return false
		}
	}
	return true
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

// buildDNSDiffOptions maps preview request flags to a safe DiffOptions.
// needsDeleteAuth is true when the preview may emit deletes and therefore
// requires a successful ListRecords.
func buildDNSDiffOptions(preset string, replaceMX, allowDeletes bool) (dnsprovider.DiffOptions, bool) {
	opts := dnsprovider.DiffOptions{}
	needsDeleteAuth := false
	// replace_mx always restricts comparison/deletion to MX records.
	if preset == "jovemail_mx" || replaceMX {
		opts.RestrictCurrentTypes = []string{"MX"}
		if replaceMX {
			opts.AllowDeletes = true
			needsDeleteAuth = true
		}
		return opts, needsDeleteAuth
	}
	if allowDeletes {
		opts.AllowDeletes = true
		needsDeleteAuth = true
	}
	return opts, needsDeleteAuth
}
