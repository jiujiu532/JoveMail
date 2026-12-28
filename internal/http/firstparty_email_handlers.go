package httpapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/mailhtml"
	"jovemail/internal/messagekit"
	"jovemail/internal/models"
	"jovemail/internal/quota"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type generateEmailRequest struct {
	TermsVersion      string          `json:"terms_version"`
	ExpectedUnitCents *int64          `json:"expected_unit_cents"`
	Prefix            string          `json:"prefix"`
	Domain            string          `json:"domain"`
	AddressType       string          `json:"address_type"`
	Subdomain         string          `json:"subdomain"`
	Share             json.RawMessage `json:"share"`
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
	if shareOptions.Enabled && actor.APIKey != nil && !actor.APIKey.Scope.Allows("generateShare") {
		fail(c, http.StatusForbidden, "mailbox sharing not delegated")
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
		var existing models.Mailbox
		err := h.DB.Where("email = ?", email).First(&existing).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			if !h.requirePurchaseConsent(c, "domain", input.TermsVersion) {
				return
			}
			// share 额度耗尽只降级为「生成邮箱但不创建分享」，不阻断邮箱本身。
			if shareOptions.Enabled && !actor.quotaExemptSession() && !h.quotaDimensionAllowedQuiet(ownerID, quota.DimShareLinks) {
				shareOptions = generateEmailShareOptions{}
			}
			shareDraft, err := h.newPendingMailboxShare(shareOptions)
			if err != nil {
				fail(c, http.StatusInternalServerError, err.Error())
				return
			}
			mailbox, link, err := h.createMailboxWithAccounting(c, ownerID, target, email, local, input.ExpectedUnitCents, actor, shareDraft)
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
				walletFailure(c, err)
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
		if existing.OwnerID == ownerID && existing.DomainID == d.ID && !existing.ExpiredAt(time.Now()) {
			var link *models.ShareLink
			var token string
			var accessKey string
			if shareOptions.Enabled {
				// 与新建路径同款降级：分享额度耗尽时照常返回既有邮箱，仅不带分享。
				if !actor.quotaExemptSession() && !h.quotaDimensionAllowedQuiet(ownerID, quota.DimShareLinks) {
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

	subdomain := sanitizeSubdomainLabel(input.Subdomain)
	if strings.TrimSpace(input.Subdomain) != "" && subdomain == "" {
		return generateEmailTarget{}, fmt.Errorf("valid subdomain label required")
	}
	d, err := h.selectWildcardDomainForActor(input.Domain, subdomain, actor)
	if err != nil {
		return generateEmailTarget{}, err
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
	Token           string
	AccessKey       string
	TokenHash       string
	TokenPrefix     string
	TokenCipher     string
	AccessKeyHash   string
	AccessKeyCipher string
	ExpiresAt       *time.Time
}

func (h *Handler) newPendingMailboxShare(options generateEmailShareOptions) (*pendingMailboxShare, error) {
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
		Token:           token,
		AccessKey:       accessKey,
		TokenHash:       tokenHash,
		TokenPrefix:     prefix,
		TokenCipher:     h.sealShareCopy(token),
		AccessKeyHash:   accessKeyHash,
		AccessKeyCipher: h.sealShareCopy(accessKey),
		ExpiresAt:       options.ExpiresAt,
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
		Order("created_at desc, id desc").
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
			Order("created_at desc, id desc").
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
		Order("created_at desc, id desc").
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
	if !h.allowWalletRPS(c, walletRPSPlaneDomain) {
		return
	}
	messageQuery, err := h.scopeInboxMessages(h.DB.Model(&models.Message{}), h.currentActor(c), parts.Recipient, d)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	unread := messageQuery.Where("seen = ?", false).Session(&gorm.Session{})
	const maxClaimRetries = 5
	for attempt := 0; attempt <= maxClaimRetries; attempt++ {
		var msg models.Message
		err := unread.Order("created_at desc, id desc").First(&msg).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			ok(c, gin.H{"has_email": false, "message": nil})
			return
		}
		if err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		// 先备齐附件元数据，读取失败时保留未读状态；并发领取仍由条件更新裁决。
		attachments, err := h.attachmentMetadataForMessage(msg.ID)
		if err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		result := unread.Where("id = ?", msg.ID).Update("seen", true)
		if result.Error != nil {
			fail(c, http.StatusInternalServerError, result.Error.Error())
			return
		}
		if result.RowsAffected == 0 {
			continue
		}
		msg.Seen = true
		msg.HTMLContent = mailhtml.Sanitize(msg.HTMLContent)
		// 白名单 DTO，禁止回显 raw_storage_key / owner_id 等内部字段。
		ok(c, gin.H{"has_email": true, "message": webMessageDetail(msg, attachments)})
		return
	}
	// 争抢失败不能证明已无未读。只复查授权范围内的 ID，不再尝试领取。
	var remaining models.Message
	err = unread.Select("id").Take(&remaining).Error
	switch {
	case errors.Is(err, gorm.ErrRecordNotFound):
		ok(c, gin.H{"has_email": false, "message": nil})
	case err != nil:
		fail(c, http.StatusInternalServerError, err.Error())
	default:
		fail(c, http.StatusConflict, "email claim conflict, please retry")
	}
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
	actor := h.currentActor(c)
	ids, supplied := c.GetQueryArray("mailbox_id")
	var expected uint64
	if supplied {
		id, err := strconv.ParseUint(ids[0], 10, 63)
		if len(ids) != 1 || err != nil {
			fail(c, http.StatusBadRequest, "invalid mailbox_id")
			return
		}
		expected = id
	}
	changed := errors.New("mailbox changed; refresh and confirm again")
	var blobKeys []string
	if err := h.DB.Transaction(func(tx *gorm.DB) error {
		// 建箱先锁域名；泛收没有可锁的邮箱行，也必须防止确认后转为实体。
		var domain models.Domain
		if err := tx.Clauses(clause.Locking{Strength: "SHARE"}).First(&domain, d.ID).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return changed
			}
			return err
		}
		owner, exists, err := messagekit.OwnerForRecipient(tx.Clauses(clause.Locking{Strength: "UPDATE"}), parts.Recipient, &domain)
		if err != nil {
			return err
		}
		ownerID, ok := actor.ownerID()
		if !exists || !ok || owner.OwnerID != ownerID || !actor.allowsInbox(owner, &domain) {
			return changed
		}
		// 只有未传编号的 API Key 沿用按地址操作；零值只匹配私域泛收。
		var actual uint64
		if owner.MailboxID != nil {
			actual = uint64(*owner.MailboxID)
		}
		if (supplied || actor.APIKey == nil) && expected != actual {
			return changed
		}
		messageQuery := h.scopeInboxMessagesForOwner(tx.Model(&models.Message{}), parts.Recipient, owner)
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
		if errors.Is(err, changed) {
			fail(c, http.StatusConflict, changed.Error())
			return
		}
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
	parts, d, allowed := h.authorizeInboxForUser(c, c.Query("email"), user)
	if !allowed {
		return
	}
	if h.Hub == nil {
		fail(c, http.StatusServiceUnavailable, "inbox stream unavailable")
		return
	}
	owner, found, err := h.messageOwnerForRecipient(parts.Recipient, d)
	if err != nil || !found || owner.OwnerID != user.ID {
		fail(c, http.StatusForbidden, "mailbox access denied")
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
	_, _ = fmt.Fprint(c.Writer, ": connected\n\n")
	flusher.Flush()
	ticker := time.NewTicker(25 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-c.Request.Context().Done():
			return
		case <-ticker.C:
			_, _ = fmt.Fprint(c.Writer, ": heartbeat\n\n")
			flusher.Flush()
		case event, open := <-ch:
			// 地址可以重新分配；已建立的流也必须仍然对应原邮箱。
			if !open || !h.sameInboxSubscription(parts.Recipient, owner) {
				return
			}
			c.SSEvent("message", event)
			flusher.Flush()
		}
	}
}
