package httpapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"jovemail/internal/mailhtml"
	"jovemail/internal/models"
	"jovemail/internal/quota"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

type generateEmailRequest struct {
	Prefix      string          `json:"prefix"`
	Domain      string          `json:"domain"`
	AddressType string          `json:"address_type"`
	Subdomain   string          `json:"subdomain"`
	Share       json.RawMessage `json:"share"`
}

type generateEmailShareOptions struct {
	Enabled   bool
	ExpiresAt *time.Time
}

type generateEmailShareDTO struct {
	ID           uint       `json:"id"`
	ResourceType string     `json:"resource_type"`
	Token        string     `json:"token,omitempty"`
	Key          string     `json:"key,omitempty"`
	TokenPrefix  string     `json:"token_prefix"`
	URL          string     `json:"url"`
	AccessURL    string     `json:"access_url"`
	ExpiresAt    *time.Time `json:"expires_at,omitempty"`
}

const (
	generateEmailAddressTypeRoot      = "root"
	generateEmailAddressTypeSubdomain = "subdomain"
)

type generateEmailTarget struct {
	Domain          *models.Domain
	Host            string
	Subdomain       string
	AddressType     string
	RequireWildcard bool
}

func (h *Handler) generateEmail(c *gin.Context) {
	actor, allowed := h.requireActor(c)
	if !allowed {
		return
	}
	// 域名邮箱平面关闭时拒绝生成新地址（无表时跳过，兼容精简单测库）。
	if h.DB != nil && h.DB.Migrator().HasTable(&models.SystemMailPlaneSettings{}) {
		settings, _, err := h.loadMailPlaneSettings()
		if err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		if !settings.DomainEnabled {
			fail(c, http.StatusConflict, "domain plane is disabled")
			return
		}
	}
	if currentAPIKey(c) == nil && !h.consumeUserQuota(c) {
		return
	}
	if !h.allowWalletRPS(c, walletRPSPlaneDomain) {
		return
	}
	var input generateEmailRequest
	if err := c.ShouldBindJSON(&input); err != nil && !errors.Is(err, io.EOF) {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	shareOptions, err := parseGenerateEmailShareOptions(input.Share)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	target, err := h.generateEmailTarget(input, actor)
	if err != nil {
		var httpErr httpStatusError
		if errors.As(err, &httpErr) {
			fail(c, httpErr.Status, httpErr.Message)
			return
		}
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	d := target.Domain
	ownerID, err := h.mailboxOwnerID(actor)
	if err != nil {
		fail(c, http.StatusForbidden, err.Error())
		return
	}
	local := sanitizeLocal(input.Prefix)
	maxRetries := 10
	if local == "" {
		maxRetries = 10
	}
	attempt := 0
	for {
		if local == "" {
			local = randomLocal()
		}
		email := local + "@" + target.Host
		host := target.Host
		var existing models.Mailbox
		err := h.DB.Where("email = ?", email).First(&existing).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			// share 额度耗尽只降级为「生成邮箱但不创建分享」，不阻断邮箱本身。
			if shareOptions.Enabled && !actor.isAdmin() && !h.quotaDimensionAllowedQuiet(ownerID, quota.DimShareLinks) {
				shareOptions = generateEmailShareOptions{}
			}
			shareDraft, err := newPendingMailboxShare(shareOptions)
			if err != nil {
				fail(c, http.StatusInternalServerError, err.Error())
				return
			}
			mailbox, link, err := h.createMailboxWithAccounting(ownerID, d, email, local, host, target.RequireWildcard, actor, shareDraft)
			if err != nil {
				if isUniqueConstraintError(err) {
					attempt++
					if attempt >= maxRetries {
						fail(c, http.StatusConflict, "email address already in use; change the prefix or generate a random address")
						return
					}
					local = ""
					continue
				}
				var httpErr httpStatusError
				if errors.As(err, &httpErr) {
					fail(c, httpErr.Status, httpErr.Message)
					return
				}
				var exhausted *quota.ErrQuotaExhausted
				if errors.As(err, &exhausted) {
					failQuota(c, exhausted)
					return
				}
				fail(c, http.StatusInternalServerError, err.Error())
				return
			}
			h.audit("mailbox.create", actor.name(), email, "")
			created(c, h.generateEmailResponse(c, mailbox, d, false, link, shareDraft))
			return
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) && err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		if existing.OwnerID == ownerID && existing.DomainID == d.ID {
			var link *models.ShareLink
			var token string
			var accessKey string
			if shareOptions.Enabled {
				// 与新建路径同款降级：分享额度耗尽时照常返回既有邮箱，仅不带分享。
				if !actor.isAdmin() && !h.quotaDimensionAllowedQuiet(ownerID, quota.DimShareLinks) {
					shareOptions = generateEmailShareOptions{}
				} else {
					createdLink, createdToken, createdAccessKey, err := h.createMailboxShare(existing, shareOptions.ExpiresAt)
					if err != nil {
						fail(c, http.StatusInternalServerError, err.Error())
						return
					}
					link = createdLink
					token = createdToken
					accessKey = createdAccessKey
				}
			}
			h.audit("mailbox.reuse", actor.name(), email, "")
			ok(c, h.generateEmailResponseWithShare(c, existing, d, true, link, token, accessKey))
			return
		}
		attempt++
		if attempt >= maxRetries {
			fail(c, http.StatusConflict, "邮箱地址已被占用，请更换前缀或先随机生成")
			return
		}
		local = ""
	}
}

func (h *Handler) generateEmailTarget(input generateEmailRequest, actor *requestActor) (generateEmailTarget, error) {
	addressType := strings.ToLower(strings.TrimSpace(input.AddressType))
	hasSubdomain := strings.TrimSpace(input.Subdomain) != ""
	wantsSubdomain := domainWantsWildcard(input.Domain)
	switch addressType {
	case "":
		wantsSubdomain = wantsSubdomain || hasSubdomain
	case generateEmailAddressTypeRoot:
		if wantsSubdomain {
			return generateEmailTarget{}, fmt.Errorf("wildcard domain input requires address_type=subdomain")
		}
		if hasSubdomain {
			return generateEmailTarget{}, fmt.Errorf("subdomain requires address_type=subdomain")
		}
	case generateEmailAddressTypeSubdomain, "wildcard":
		wantsSubdomain = true
	default:
		return generateEmailTarget{}, fmt.Errorf("address_type must be root or subdomain")
	}

	if !wantsSubdomain {
		d, err := h.selectDomainForActor(input.Domain, actor)
		if err != nil {
			return generateEmailTarget{}, err
		}
		return generateEmailTarget{
			Domain:      d,
			Host:        d.Domain,
			AddressType: generateEmailAddressTypeRoot,
		}, nil
	}

	d, err := h.selectWildcardDomainForActor(input.Domain, actor)
	if err != nil {
		return generateEmailTarget{}, err
	}
	subdomain := sanitizeSubdomainLabel(input.Subdomain)
	if strings.TrimSpace(input.Subdomain) != "" && subdomain == "" {
		return generateEmailTarget{}, fmt.Errorf("valid subdomain label required")
	}
	if subdomain == "" {
		subdomain = randomLocal()
	}
	host := subdomain + "." + d.Domain
	if err := h.ensureSubdomainHostAvailable(host, d); err != nil {
		return generateEmailTarget{}, err
	}
	return generateEmailTarget{
		Domain:          d,
		Host:            host,
		Subdomain:       subdomain,
		AddressType:     generateEmailAddressTypeSubdomain,
		RequireWildcard: true,
	}, nil
}

func parseGenerateEmailShareOptions(raw json.RawMessage) (generateEmailShareOptions, error) {
	value := strings.TrimSpace(string(raw))
	if value == "" || value == "null" {
		return generateEmailShareOptions{}, nil
	}
	var enabled bool
	if err := json.Unmarshal(raw, &enabled); err == nil {
		return generateEmailShareOptions{Enabled: enabled}, nil
	}
	var input struct {
		Enabled   *bool  `json:"enabled"`
		ExpiresAt string `json:"expires_at"`
	}
	if err := json.Unmarshal(raw, &input); err != nil {
		return generateEmailShareOptions{}, fmt.Errorf("share must be a boolean or object")
	}
	enabled = true
	if input.Enabled != nil {
		enabled = *input.Enabled
	}
	expiresAt, err := parseShareExpiresAt(input.ExpiresAt, true)
	if err != nil {
		return generateEmailShareOptions{}, err
	}
	return generateEmailShareOptions{Enabled: enabled, ExpiresAt: expiresAt}, nil
}

type pendingMailboxShare struct {
	Token         string
	AccessKey     string
	TokenHash     string
	TokenPrefix   string
	AccessKeyHash string
	ExpiresAt     *time.Time
}

func newPendingMailboxShare(options generateEmailShareOptions) (*pendingMailboxShare, error) {
	if !options.Enabled {
		return nil, nil
	}
	token, prefix, tokenHash, err := newShareToken()
	if err != nil {
		return nil, err
	}
	accessKey, accessKeyHash, err := newShareAccessKey()
	if err != nil {
		return nil, err
	}
	return &pendingMailboxShare{
		Token:         token,
		AccessKey:     accessKey,
		TokenHash:     tokenHash,
		TokenPrefix:   prefix,
		AccessKeyHash: accessKeyHash,
		ExpiresAt:     options.ExpiresAt,
	}, nil
}

func (h *Handler) generateEmailResponse(c *gin.Context, mailbox models.Mailbox, domain *models.Domain, reuse bool, link *models.ShareLink, share *pendingMailboxShare) gin.H {
	token := ""
	accessKey := ""
	if share != nil {
		token = share.Token
		accessKey = share.AccessKey
	}
	return h.generateEmailResponseWithShare(c, mailbox, domain, reuse, link, token, accessKey)
}

func (h *Handler) generateEmailResponseWithShare(c *gin.Context, mailbox models.Mailbox, domain *models.Domain, reuse bool, link *models.ShareLink, token, accessKey string) gin.H {
	subdomain := subdomainLabelForHost(mailbox.Host, domain.Domain)
	addressType := generateEmailAddressTypeRoot
	if subdomain != "" {
		addressType = generateEmailAddressTypeSubdomain
	}
	out := gin.H{
		"email":        mailbox.Email,
		"domain_id":    domain.ID,
		"domain":       domain,
		"local_part":   mailbox.LocalPart,
		"host":         mailbox.Host,
		"root_domain":  domain.Domain,
		"address_type": addressType,
		"subdomain":    subdomain,
	}
	if subdomain != "" {
		out["wildcard_pattern"] = "*." + domain.Domain
	}
	if reuse {
		out["reuse"] = true
	}
	if link != nil {
		out["share"] = h.generateEmailShareDTO(c, *link, token, accessKey)
	}
	return out
}

func (h *Handler) generateEmailShareDTO(c *gin.Context, link models.ShareLink, token, accessKey string) generateEmailShareDTO {
	shareURL := h.shareWebURL(c, token)
	return generateEmailShareDTO{
		ID:           link.ID,
		ResourceType: link.ResourceType,
		Token:        token,
		Key:          accessKey,
		TokenPrefix:  link.TokenPrefix,
		URL:          shareURL,
		AccessURL:    shareAccessURL(shareURL, accessKey),
		ExpiresAt:    link.ExpiresAt,
	}
}

func (h *Handler) listRecentEmails(c *gin.Context) {
	actor, allowed := h.requireActor(c)
	if !allowed {
		return
	}
	limit := parseLimit(c.Query("limit"), 5, 20)
	baseQuery := h.scopeMessages(actor)
	var total int64
	if err := baseQuery.Session(&gorm.Session{}).Count(&total).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	var messages []models.Message
	if err := baseQuery.Session(&gorm.Session{}).
		Order("created_at desc").
		Limit(limit).
		Find(&messages).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	summaries, err := h.messageSummariesWithAttachmentCounts(messages)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, paginatedResponse[messageSummary]{
		Items:      summaries,
		Page:       1,
		PerPage:    limit,
		Total:      total,
		TotalPages: pageCount(total, limit),
	})
}

func (h *Handler) listEmails(c *gin.Context) {
	parts, d, allowed := h.authorizeInbox(c, c.Query("email"))
	if !allowed {
		return
	}
	if currentAPIKey(c) == nil && !h.consumeUserQuota(c) {
		return
	}
	if !h.allowWalletRPS(c, walletRPSPlaneDomain) {
		return
	}
	messageQuery, err := h.scopeInboxMessages(h.DB.Model(&models.Message{}), h.currentActor(c), parts.Recipient, d)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	paged := c.Query("page") != "" || c.Query("per_page") != ""
	if paged {
		page := parsePage(c.Query("page"))
		perPage := parseLimit(c.Query("per_page"), 10, 100)
		var total int64
		if err := messageQuery.Session(&gorm.Session{}).Count(&total).Error; err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		totalPages := pageCount(total, perPage)
		if page > totalPages {
			page = totalPages
		}
		var messages []models.Message
		if err := messageQuery.Session(&gorm.Session{}).
			Order("created_at desc").
			Limit(perPage).
			Offset((page - 1) * perPage).
			Find(&messages).Error; err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		summaries, err := h.messageSummariesWithAttachmentCounts(messages)
		if err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		ok(c, paginatedResponse[messageSummary]{
			Items:      summaries,
			Page:       page,
			PerPage:    perPage,
			Total:      total,
			TotalPages: totalPages,
		})
		return
	}
	limit := parseLimit(c.Query("limit"), 50, 200)
	var messages []models.Message
	if err := messageQuery.
		Order("created_at desc").
		Limit(limit).
		Find(&messages).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	summaries, err := h.messageSummariesWithAttachmentCounts(messages)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, summaries)
}

func (h *Handler) nextEmail(c *gin.Context) {
	parts, d, allowed := h.authorizeInbox(c, c.Query("email"))
	if !allowed {
		return
	}
	if currentAPIKey(c) == nil && !h.consumeUserQuota(c) {
		return
	}
	if !h.allowWalletRPS(c, walletRPSPlaneDomain) {
		return
	}
	messageQuery, err := h.scopeInboxMessages(h.DB.Model(&models.Message{}), h.currentActor(c), parts.Recipient, d)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	for attempt := 0; attempt < 5; attempt++ {
		var msg models.Message
		err := messageQuery.Session(&gorm.Session{}).Where("seen = ?", false).
			Order("created_at desc").
			First(&msg).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			ok(c, gin.H{"has_email": false, "message": nil})
			return
		}
		if err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		result := h.DB.Model(&models.Message{}).
			Where("id = ? AND seen = ?", msg.ID, false).
			Update("seen", true)
		if result.Error != nil {
			fail(c, http.StatusInternalServerError, result.Error.Error())
			return
		}
		if result.RowsAffected == 0 {
			continue
		}
		msg.Seen = true
		msg.HTMLContent = mailhtml.Sanitize(msg.HTMLContent)
		attachments, err := h.attachmentMetadataForMessage(msg.ID)
		if err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		// 白名单 DTO，禁止回显 raw_storage_key / owner_id 等内部字段。
		ok(c, gin.H{"has_email": true, "message": webMessageDetail(msg, attachments)})
		return
	}
	ok(c, gin.H{"has_email": false, "message": nil})
}

func (h *Handler) getEmail(c *gin.Context) {
	var msg models.Message
	if err := h.DB.First(&msg, "id = ?", c.Param("id")).Error; err != nil {
		fail(c, http.StatusNotFound, "message not found")
		return
	}
	if _, _, allowed := h.authorizeInbox(c, msg.Recipient); !allowed {
		return
	}
	if !h.allowWalletRPS(c, walletRPSPlaneDomain) {
		return
	}
	canAccess, err := h.actorCanAccessMessage(h.currentActor(c), msg)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if !canAccess {
		fail(c, http.StatusNotFound, "message not found")
		return
	}
	msg.HTMLContent = mailhtml.Sanitize(msg.HTMLContent)
	attachments, err := h.attachmentMetadataForMessage(msg.ID)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if currentAPIKey(c) != nil {
		publicOK(c, publicMessageDetail(msg, attachments))
		return
	}
	webOK(c, webMessageDetail(msg, attachments))
}

func (h *Handler) markEmailRead(c *gin.Context) {
	var msg models.Message
	if err := h.DB.First(&msg, "id = ?", c.Param("id")).Error; err != nil {
		fail(c, http.StatusNotFound, "message not found")
		return
	}
	if _, _, allowed := h.authorizeInbox(c, msg.Recipient); !allowed {
		return
	}
	canAccess, err := h.actorCanAccessMessage(h.currentActor(c), msg)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if !canAccess {
		fail(c, http.StatusNotFound, "message not found")
		return
	}
	if err := h.DB.Model(&msg).Update("seen", true).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, gin.H{"id": msg.ID, "seen": true})
}

func (h *Handler) deleteEmail(c *gin.Context) {
	var msg models.Message
	if err := h.DB.First(&msg, "id = ?", c.Param("id")).Error; err != nil {
		fail(c, http.StatusNotFound, "message not found")
		return
	}
	if _, _, allowed := h.authorizeInbox(c, msg.Recipient); !allowed {
		return
	}
	canAccess, err := h.actorCanAccessMessage(h.currentActor(c), msg)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if !canAccess {
		fail(c, http.StatusNotFound, "message not found")
		return
	}
	var blobKeys []string
	if err := h.DB.Transaction(func(tx *gorm.DB) error {
		messageQuery := tx.Model(&models.Message{}).Where("id = ?", msg.ID)
		keys, err := collectMessageStorageKeys(tx, messageQuery)
		if err != nil {
			return err
		}
		blobKeys = keys
		if err := deleteMessageDependentsForQuery(tx, messageQuery); err != nil {
			return err
		}
		return tx.Unscoped().Delete(&msg).Error
	}); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.bestEffortDeleteMailBlobs(blobKeys)
	ok(c, gin.H{"deleted": true})
}

func (h *Handler) clearEmails(c *gin.Context) {
	parts, d, allowed := h.authorizeInbox(c, c.Query("email"))
	if !allowed {
		return
	}
	var blobKeys []string
	if err := h.DB.Transaction(func(tx *gorm.DB) error {
		messageQuery, err := h.scopeInboxMessages(tx.Model(&models.Message{}), h.currentActor(c), parts.Recipient, d)
		if err != nil {
			return err
		}
		keys, err := collectMessageStorageKeys(tx, messageQuery)
		if err != nil {
			return err
		}
		blobKeys = keys
		if err := deleteMessageDependentsForQuery(tx, messageQuery); err != nil {
			return err
		}
		return messageQuery.Unscoped().Delete(&models.Message{}).Error
	}); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.bestEffortDeleteMailBlobs(blobKeys)
	ok(c, gin.H{"cleared": true})
}

func (h *Handler) inboxStream(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	if !h.requireSameOriginSessionRead(c) {
		return
	}
	parts, _, allowed := h.authorizeInboxForUser(c, c.Query("email"), user)
	if !allowed {
		return
	}
	if h.Hub == nil {
		fail(c, http.StatusServiceUnavailable, "inbox stream unavailable")
		return
	}
	ch, cancel := h.Hub.Subscribe(parts.Recipient)
	defer cancel()
	c.Writer.Header().Set("Content-Type", "text/event-stream")
	c.Writer.Header().Set("Cache-Control", "no-cache")
	c.Writer.Header().Set("Connection", "keep-alive")
	c.Writer.Header().Set("X-Accel-Buffering", "no")
	flusher, ok := c.Writer.(http.Flusher)
	if !ok {
		fail(c, http.StatusInternalServerError, "streaming unsupported")
		return
	}
	fmt.Fprint(c.Writer, ": connected\n\n")
	flusher.Flush()
	ticker := time.NewTicker(25 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-c.Request.Context().Done():
			return
		case <-ticker.C:
			fmt.Fprint(c.Writer, ": heartbeat\n\n")
			flusher.Flush()
		case event := <-ch:
			c.SSEvent("message", event)
			flusher.Flush()
		}
	}
}
