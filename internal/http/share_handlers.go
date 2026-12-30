package httpapi

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"

	"jovemail/internal/auth"
	appdb "jovemail/internal/db"
	"jovemail/internal/models"
	"jovemail/internal/quota"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

const (
	shareTokenPrefixLength      = 24
	shareLinkBulkDeleteMaxIDs   = 100
	shareLinkBulkCreateMaxItems = 100
	shareLinkRevealMaxIDs       = 100

	// 去掉易混淆字符 0/O/1/I，共 32 个无歧义字符，与单字节取模零偏差。
	shareAccessKeyAlphabet  = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
	shareAccessKeyLength    = 8
	shareAccessKeyMinLength = 4
	shareAccessKeyMaxLength = 32
	shareAccessKeyMaxBytes  = 72
	shareNoteMaxRunes       = 100

	shareAccessKeyModeAuto   = "auto"
	shareAccessKeyModeCustom = "custom"
	shareAccessKeyModeNone   = "none"
)

type createShareLinkRequest struct {
	ResourceType       string `json:"resource_type"`
	MessageID          string `json:"message_id"`
	MailboxID          *uint  `json:"mailbox_id"`
	RemoteConnectionID *uint  `json:"remote_connection_id"`
	ExpiresAt          string `json:"expires_at"`
	AccessKeyMode      string `json:"access_key_mode"`
	AccessKey          string `json:"access_key"`
	Note               string `json:"note"`
}

type patchShareLinkRequest struct {
	ExpiresAt     *string `json:"expires_at"`
	Note          *string `json:"note"`
	AccessKeyMode *string `json:"access_key_mode"`
	AccessKey     *string `json:"access_key"`
}

type shareLinkCreateOpts struct {
	ExpiresAt     *time.Time
	Note          string
	AccessKey     string
	AccessKeyHash string
}

type bulkCreateShareLinksRequest struct {
	ResourceType        string `json:"resource_type"`
	MailboxIDs          []uint `json:"mailbox_ids"`
	RemoteConnectionIDs []uint `json:"remote_connection_ids"`
	ExpiresAt           string `json:"expires_at"`
	AccessKeyMode       string `json:"access_key_mode"`
	AccessKey           string `json:"access_key"`
	Note                string `json:"note"`
}

type bulkCreateShareLinkFailure struct {
	ID     uint   `json:"id"`
	Reason string `json:"reason"`
}

type bulkCreateShareLinksResponse struct {
	Items        []shareLinkResponseDTO       `json:"items"`
	Failed       []bulkCreateShareLinkFailure `json:"failed"`
	CreatedCount int                          `json:"created_count"`
	FailedCount  int                          `json:"failed_count"`
}

type revealShareLinksRequest struct {
	IDs []uint `json:"ids"`
}

type revealedShareLinkDTO struct {
	ID                   uint       `json:"id"`
	ResourceType         string     `json:"resource_type"`
	MailboxID            *uint      `json:"mailbox_id,omitempty"`
	MailboxEmail         string     `json:"mailbox_email,omitempty"`
	RemoteConnectionID   *uint      `json:"remote_connection_id,omitempty"`
	RemoteConnectionAddr string     `json:"remote_connection_address,omitempty"`
	Note                 string     `json:"note,omitempty"`
	TokenPrefix          string     `json:"token_prefix"`
	KeySet               bool       `json:"key_set"`
	ExpiresAt            *time.Time `json:"expires_at,omitempty"`
	ShareURL             string     `json:"share_url,omitempty"`
	AccessURL            string     `json:"access_url,omitempty"`
	AccessKey            string     `json:"access_key,omitempty"`
	Recoverable          bool       `json:"recoverable"`
}

type revealShareLinksResponse struct {
	Items              []revealedShareLinkDTO `json:"items"`
	UnrecoverableCount int                    `json:"unrecoverable_count"`
}

type publicSharedMailboxLockedDTO struct {
	ResourceType string                          `json:"resource_type"`
	TokenPrefix  string                          `json:"token_prefix"`
	KeyRequired  bool                            `json:"key_required"`
	Locked       bool                            `json:"locked"`
	ExpiresAt    *time.Time                      `json:"expires_at,omitempty"`
	Mailbox      *publicSharedMailboxMetadataDTO `json:"mailbox,omitempty"`
}

type publicSharedMailboxDTO struct {
	ResourceType string                         `json:"resource_type"`
	TokenPrefix  string                         `json:"token_prefix"`
	ExpiresAt    *time.Time                     `json:"expires_at,omitempty"`
	Mailbox      publicSharedMailboxMetadataDTO `json:"mailbox"`
}

type publicSharedMailboxMetadataDTO struct {
	ID            uint       `json:"id"`
	Email         string     `json:"email"`
	LocalPart     string     `json:"local_part,omitempty"`
	Host          string     `json:"host,omitempty"`
	DomainID      uint       `json:"domain_id,omitempty"`
	MessageCount  int64      `json:"message_count"`
	LastMessageAt *time.Time `json:"last_message_at,omitempty"`
	CreatedAt     time.Time  `json:"created_at"`
}

type shareLinkAccessLogDTO struct {
	ID            uint      `json:"id"`
	ShareLinkID   uint      `json:"share_link_id"`
	ResourceType  string    `json:"resource_type"`
	MailboxID     *uint     `json:"mailbox_id,omitempty"`
	Success       bool      `json:"success"`
	FailureReason string    `json:"failure_reason,omitempty"`
	IP            string    `json:"ip"`
	UserAgent     string    `json:"user_agent"`
	CreatedAt     time.Time `json:"created_at"`
}

// shareLinkRemoteConnectionDTO 分享链接列表中的远程连接只读摘要（严禁包含凭据或密文）。
type shareLinkRemoteConnectionDTO struct {
	ID           uint   `json:"id"`
	Address      string `json:"address"`
	ProviderKind string `json:"provider_kind"`
	DisplayName  string `json:"display_name,omitempty"`
}

// shareLinkResponseDTO 在 ShareLinkDTO 基础上补充远程连接只读摘要。
type shareLinkResponseDTO struct {
	ShareLinkDTO
	RemoteConnection *shareLinkRemoteConnectionDTO `json:"remote_connection,omitempty"`
}

// shareLinkSummaryDTO 统计当前用户全部自有分享链接的汇总数据（不受筛选与分页影响）。
type shareLinkSummaryDTO struct {
	Total         int64 `json:"total"`
	Active        int64 `json:"active"`
	Inactive      int64 `json:"inactive"`
	TotalAccesses int64 `json:"total_accesses"`
	KeySet        int64 `json:"key_set"`
}

// shareLinkListResponse 在分页结果之外附带当前用户全部自有链接的汇总统计。
type shareLinkListResponse struct {
	paginatedResponse[shareLinkResponseDTO]
	Summary shareLinkSummaryDTO `json:"summary"`
}

type bulkDeleteShareLinksRequest struct {
	IDs          []uint `json:"ids"`
	InactiveOnly bool   `json:"inactive_only"`
}

type bulkDeleteShareLinksResponse struct {
	Deleted int64 `json:"deleted"`
}

// adminShareLinkResponseDTO 在 AdminShareLinkDTO 基础上补充远程连接标识与只读摘要。
type adminShareLinkResponseDTO struct {
	AdminShareLinkDTO
	RemoteConnectionID   *uint                         `json:"remote_connection_id,omitempty"`
	RemoteConnectionAddr string                        `json:"remote_connection_address,omitempty"`
	RemoteConnection     *shareLinkRemoteConnectionDTO `json:"remote_connection,omitempty"`
}

func (h *Handler) createShareLink(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var input createShareLinkRequest
	if err := c.ShouldBindJSON(&input); err != nil && !errors.Is(err, io.EOF) {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	resourceType := strings.TrimSpace(input.ResourceType)
	if resourceType == "" {
		resourceType = models.ShareResourceTypeMailbox
	}
	if strings.TrimSpace(input.MessageID) != "" {
		fail(c, http.StatusBadRequest, "message_id is no longer supported for share creation")
		return
	}
	switch resourceType {
	case models.ShareResourceTypeMessage:
		fail(c, http.StatusBadRequest, "only mailbox and remote_connection sharing is supported")
		return
	case models.ShareResourceTypeMailbox, models.ShareResourceTypeRemoteConnection:
	default:
		fail(c, http.StatusBadRequest, "unsupported resource_type")
		return
	}
	expiresAt, err := parseShareExpiresAt(input.ExpiresAt, true)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	note, err := normalizeShareNote(input.Note)
	if err != nil {
		writeShareInputError(c, err)
		return
	}
	accessKey, accessKeyHash, _, err := resolveShareAccessKeyInput(input.AccessKeyMode, input.AccessKey, shareAccessKeyModeAuto)
	if err != nil {
		writeShareInputError(c, err)
		return
	}
	if !h.quotaDimensionAllowedForUser(c, user, quota.DimShareLinks) {
		return
	}
	opts := shareLinkCreateOpts{
		ExpiresAt:     expiresAt,
		Note:          note,
		AccessKey:     accessKey,
		AccessKeyHash: accessKeyHash,
	}
	switch resourceType {
	case models.ShareResourceTypeMailbox:
		h.createMailboxShareLink(c, user, input, opts)
	case models.ShareResourceTypeRemoteConnection:
		h.createRemoteConnectionShareLink(c, user, input, opts)
	}
}

func (h *Handler) createMailboxShareLink(c *gin.Context, user *models.User, input createShareLinkRequest, opts shareLinkCreateOpts) {
	if input.MailboxID == nil || *input.MailboxID == 0 {
		fail(c, http.StatusBadRequest, "mailbox_id is required")
		return
	}
	var mailbox models.Mailbox
	if err := h.DB.Scopes(activeMailboxScope).First(&mailbox, "id = ?", *input.MailboxID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusNotFound, "mailbox not found")
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if mailbox.OwnerID != user.ID {
		fail(c, http.StatusForbidden, "mailbox access denied")
		return
	}
	link, token, accessKey, err := h.createMailboxShareWithOptions(mailbox, opts)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	link.Mailbox = &mailbox
	created(c, h.shareLinkDTO(c, *link, token, accessKey))
}

func (h *Handler) listShareLinks(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	now := time.Now()
	page := parsePage(c.Query("page"))
	perPage, err := parseStrictPerPage(c.Query("per_page"), 10, consoleMaxPerPage)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}

	resourceType := strings.ToLower(strings.TrimSpace(c.Query("resource_type")))
	switch resourceType {
	case "", "all", models.ShareResourceTypeMailbox, models.ShareResourceTypeRemoteConnection:
	default:
		fail(c, http.StatusBadRequest, "invalid resource_type")
		return
	}

	status := strings.ToLower(strings.TrimSpace(c.Query("status")))
	switch status {
	case "", "all", "active", "inactive":
	default:
		fail(c, http.StatusBadRequest, "invalid status")
		return
	}

	query := h.ownShareLinksForUser(user).
		Joins("LEFT JOIN mailboxes ON mailboxes.id = share_links.mailbox_id").
		Joins("LEFT JOIN remote_connections ON remote_connections.id = share_links.remote_connection_id")

	if resourceType != "" && resourceType != "all" {
		query = query.Where("share_links.resource_type = ?", resourceType)
	}
	switch status {
	case "active":
		query = query.Where("share_links.revoked_at IS NULL AND (share_links.expires_at IS NULL OR share_links.expires_at > ?)", now)
	case "inactive":
		query = query.Where("(share_links.revoked_at IS NOT NULL OR (share_links.expires_at IS NOT NULL AND share_links.expires_at <= ?))", now)
	}

	if search := strings.ToLower(strings.TrimSpace(c.Query("q"))); search != "" {
		like := likeContainsLiteral(search)
		if numericID, isID := parsePositiveShareResourceID(search); isID {
			query = query.Where(
				"(LOWER(mailboxes.email) LIKE ?"+likeEscapeClause+
					" OR LOWER(remote_connections.address) LIKE ?"+likeEscapeClause+
					" OR LOWER(share_links.token_prefix) LIKE ?"+likeEscapeClause+
					" OR LOWER(share_links.note) LIKE ?"+likeEscapeClause+
					" OR share_links.mailbox_id = ?"+
					" OR share_links.remote_connection_id = ?)",
				like, like, like, like, numericID, numericID,
			)
		} else {
			query = query.Where(
				"(LOWER(mailboxes.email) LIKE ?"+likeEscapeClause+
					" OR LOWER(remote_connections.address) LIKE ?"+likeEscapeClause+
					" OR LOWER(share_links.token_prefix) LIKE ?"+likeEscapeClause+
					" OR LOWER(share_links.note) LIKE ?"+likeEscapeClause+")",
				like, like, like, like,
			)
		}
	}

	summary, err := h.shareLinkSummaryForUser(user, now)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	var total int64
	if err := query.Session(&gorm.Session{}).Count(&total).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	totalPages := pageCount(total, perPage)
	if page > totalPages {
		page = totalPages
	}
	var links []models.ShareLink
	if err := query.Session(&gorm.Session{}).
		Preload("Mailbox").
		Preload("RemoteConnection").
		Order("share_links.created_at desc, share_links.id desc").
		Limit(perPage).
		Offset((page - 1) * perPage).
		Find(&links).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	items := make([]shareLinkResponseDTO, 0, len(links))
	for _, link := range links {
		items = append(items, h.shareLinkDTO(c, link, "", ""))
	}
	ok(c, shareLinkListResponse{
		paginatedResponse: paginatedResponse[shareLinkResponseDTO]{
			Items:      items,
			Page:       page,
			PerPage:    perPage,
			Total:      total,
			TotalPages: totalPages,
		},
		Summary: summary,
	})
}

func (h *Handler) bulkCreateShareLinks(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var input bulkCreateShareLinksRequest
	if err := c.ShouldBindJSON(&input); err != nil && !errors.Is(err, io.EOF) {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	resourceType := strings.ToLower(strings.TrimSpace(input.ResourceType))
	if resourceType == "" {
		resourceType = models.ShareResourceTypeMailbox
	}

	var targetIDs []uint
	switch resourceType {
	case models.ShareResourceTypeMailbox:
		if len(input.RemoteConnectionIDs) > 0 {
			fail(c, http.StatusBadRequest, "remote_connection_ids is not allowed when resource_type is mailbox")
			return
		}
		targetIDs = uniqueUints(input.MailboxIDs, shareLinkBulkCreateMaxItems+1)
		if len(targetIDs) == 0 {
			fail(c, http.StatusBadRequest, "mailbox_ids required")
			return
		}
		if len(targetIDs) > shareLinkBulkCreateMaxItems {
			fail(c, http.StatusBadRequest, fmt.Sprintf("mailbox_ids exceed max bulk size of %d", shareLinkBulkCreateMaxItems))
			return
		}
	case models.ShareResourceTypeRemoteConnection:
		if len(input.MailboxIDs) > 0 {
			fail(c, http.StatusBadRequest, "mailbox_ids is not allowed when resource_type is remote_connection")
			return
		}
		targetIDs = uniqueUints(input.RemoteConnectionIDs, shareLinkBulkCreateMaxItems+1)
		if len(targetIDs) == 0 {
			fail(c, http.StatusBadRequest, "remote_connection_ids required")
			return
		}
		if len(targetIDs) > shareLinkBulkCreateMaxItems {
			fail(c, http.StatusBadRequest, fmt.Sprintf("remote_connection_ids exceed max bulk size of %d", shareLinkBulkCreateMaxItems))
			return
		}
	default:
		fail(c, http.StatusBadRequest, "unsupported resource_type")
		return
	}

	expiresAt, err := parseShareExpiresAt(input.ExpiresAt, true)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	note, err := normalizeShareNote(input.Note)
	if err != nil {
		writeShareInputError(c, err)
		return
	}

	mode := strings.ToLower(strings.TrimSpace(input.AccessKeyMode))
	if mode == "" {
		mode = shareAccessKeyModeAuto
	}
	var sharedPlainKey, sharedKeyHash, sharedKeyCipher string
	switch mode {
	case shareAccessKeyModeAuto, shareAccessKeyModeNone:
	case shareAccessKeyModeCustom:
		sharedPlainKey, sharedKeyHash, _, err = resolveShareAccessKeyInput(mode, input.AccessKey, shareAccessKeyModeAuto)
		if err != nil {
			writeShareInputError(c, err)
			return
		}
		sharedKeyCipher = h.sealShareCopy(sharedPlainKey)
	default:
		fail(c, http.StatusBadRequest, "invalid access_key_mode")
		return
	}

	type bulkCreateEntry struct {
		mailbox   *models.Mailbox
		remote    *models.RemoteConnection
		link      models.ShareLink
		token     string
		accessKey string
	}

	entries := make([]bulkCreateEntry, 0, len(targetIDs))
	failed := make([]bulkCreateShareLinkFailure, 0)

	switch resourceType {
	case models.ShareResourceTypeMailbox:
		var mailboxes []models.Mailbox
		if err := h.DB.Scopes(activeMailboxScope).
			Where("owner_id = ? AND id IN ?", user.ID, targetIDs).
			Find(&mailboxes).Error; err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		byID := make(map[uint]models.Mailbox, len(mailboxes))
		for _, mb := range mailboxes {
			byID[mb.ID] = mb
		}
		for _, id := range targetIDs {
			mb, ok := byID[id]
			if !ok {
				failed = append(failed, bulkCreateShareLinkFailure{ID: id, Reason: "mailbox not found"})
				continue
			}
			mbCopy := mb
			entries = append(entries, bulkCreateEntry{mailbox: &mbCopy})
		}
	case models.ShareResourceTypeRemoteConnection:
		var conns []models.RemoteConnection
		if err := h.DB.Where("id IN ?", targetIDs).Find(&conns).Error; err != nil {
			fail(c, http.StatusInternalServerError, "failed to load remote connections")
			return
		}
		byID := make(map[uint]models.RemoteConnection, len(conns))
		for _, conn := range conns {
			byID[conn.ID] = conn
		}
		for _, id := range targetIDs {
			conn, ok := byID[id]
			if !ok {
				failed = append(failed, bulkCreateShareLinkFailure{ID: id, Reason: "remote connection not found"})
				continue
			}
			access, accessErr := models.AccessContextForConnection(h.DB, user.ID, &conn)
			if conn.IsPoolAccess() {
				// 仅对本人或承租人返回池连接不可分享提示，非相关用户按不存在处理避免泄露。
				if (accessErr == nil && access != nil && access.CanRead()) || conn.OwnerID == user.ID {
					failed = append(failed, bulkCreateShareLinkFailure{ID: id, Reason: "pool connections cannot be shared"})
				} else {
					failed = append(failed, bulkCreateShareLinkFailure{ID: id, Reason: "remote connection not found"})
				}
				continue
			}
			if accessErr != nil || access == nil || !access.CanManage() {
				failed = append(failed, bulkCreateShareLinkFailure{ID: id, Reason: "remote connection not found"})
				continue
			}
			connCopy := conn
			entries = append(entries, bulkCreateEntry{remote: &connCopy})
		}
	}

	if len(entries) == 0 {
		webOK(c, bulkCreateShareLinksResponse{
			Items:        []shareLinkResponseDTO{},
			Failed:       failed,
			CreatedCount: 0,
			FailedCount:  len(failed),
		})
		return
	}

	// 批量配额一次性前置校验，额度不足整批返回 429，不落半成品。
	if !quota.IsRoot(user) {
		eff, err := quota.ResolveDimension(h.DB, user.ID, quota.DimShareLinks)
		if err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		if eff.Limit > 0 && eff.Remaining < int64(len(entries)) {
			failQuota(c, &quota.ErrQuotaExhausted{
				Dimension: quota.DimShareLinks,
				Used:      eff.Used,
				Limit:     eff.Limit,
				ResetAt:   eff.ResetAt,
			})
			return
		}
	}

	reqCtx := c.Request.Context()
	if reqCtx.Err() != nil {
		fail(c, http.StatusRequestTimeout, "request canceled")
		return
	}

	buildEntry := func(i int) error {
		token, prefix, tokenHash, err := newShareToken()
		if err != nil {
			return err
		}
		var plainKey, keyHash, keyCipher string
		switch mode {
		case shareAccessKeyModeAuto:
			plainKey, keyHash, err = newShareAccessKey()
			if err != nil {
				return err
			}
			keyCipher = h.sealShareCopy(plainKey)
		case shareAccessKeyModeCustom:
			plainKey = sharedPlainKey
			keyHash = sharedKeyHash
			keyCipher = sharedKeyCipher
		case shareAccessKeyModeNone:
		}

		link := models.ShareLink{
			OwnerID:         user.ID,
			TokenHash:       tokenHash,
			TokenPrefix:     prefix,
			TokenCipher:     h.sealShareCopy(token),
			ResourceType:    resourceType,
			AccessKeyHash:   keyHash,
			AccessKeyCipher: keyCipher,
			Note:            note,
			ExpiresAt:       expiresAt,
		}
		if entries[i].mailbox != nil {
			mbID := entries[i].mailbox.ID
			link.MailboxID = &mbID
		}
		if entries[i].remote != nil {
			rcID := entries[i].remote.ID
			link.RemoteConnectionID = &rcID
		}
		entries[i].link = link
		entries[i].token = token
		entries[i].accessKey = plainKey
		return nil
	}

	if mode == shareAccessKeyModeAuto && len(entries) > 1 {
		// 批量自动提取码需逐条做 bcrypt，采用有界并发 worker 避免单线程长时间阻塞触发 WriteTimeout。
		workers := min(runtime.NumCPU(), 4)
		if workers < 1 {
			workers = 1
		}
		if workers > len(entries) {
			workers = len(entries)
		}

		workCtx, cancel := context.WithCancel(reqCtx)
		defer cancel()

		var (
			nextIdx  atomic.Int64
			errOnce  sync.Once
			firstErr error
			wg       sync.WaitGroup
		)
		for w := 0; w < workers; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for {
					if workCtx.Err() != nil {
						return
					}
					idx := int(nextIdx.Add(1) - 1)
					if idx >= len(entries) {
						return
					}
					if err := buildEntry(idx); err != nil {
						errOnce.Do(func() {
							firstErr = err
							cancel()
						})
						return
					}
				}
			}()
		}
		wg.Wait()
		if reqCtx.Err() != nil {
			fail(c, http.StatusRequestTimeout, "request canceled")
			return
		}
		if firstErr != nil {
			fail(c, http.StatusInternalServerError, firstErr.Error())
			return
		}
	} else {
		for i := range entries {
			if reqCtx.Err() != nil {
				fail(c, http.StatusRequestTimeout, "request canceled")
				return
			}
			if err := buildEntry(i); err != nil {
				fail(c, http.StatusInternalServerError, err.Error())
				return
			}
		}
	}

	if reqCtx.Err() != nil {
		fail(c, http.StatusRequestTimeout, "request canceled")
		return
	}

	// 落库事务内对非 root 用户加行锁并复核分享链接配额，消除并发请求下的 TOCTOU 竞态。
	if err := h.DB.WithContext(reqCtx).Transaction(func(tx *gorm.DB) error {
		if !quota.IsRoot(user) {
			owner, err := quota.BilledUser(tx, user.ID)
			if err != nil {
				return err
			}
			if !quota.IsRoot(owner) {
				eff, err := quota.ResolveDimension(tx, owner.ID, quota.DimShareLinks)
				if err != nil {
					return err
				}
				if err := quota.CheckRemaining(quota.DimShareLinks, eff.Limit, eff.Used, int64(len(entries)), eff.ResetAt); err != nil {
					return err
				}
			}
		}
		for i := range entries {
			if err := tx.Create(&entries[i].link).Error; err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		var exhausted *quota.ErrQuotaExhausted
		if errors.As(err, &exhausted) {
			failQuota(c, exhausted)
			return
		}
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			fail(c, http.StatusRequestTimeout, "request canceled")
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	items := make([]shareLinkResponseDTO, 0, len(entries))
	for i := range entries {
		entries[i].link.Mailbox = entries[i].mailbox
		entries[i].link.RemoteConnection = entries[i].remote
		items = append(items, h.shareLinkDTO(c, entries[i].link, entries[i].token, entries[i].accessKey))
	}
	h.audit(
		"share_link.bulk_create",
		actor(c),
		resourceType,
		fmt.Sprintf("owner_id=%d resource_type=%s created_count=%d failed_count=%d", user.ID, resourceType, len(items), len(failed)),
	)
	created(c, bulkCreateShareLinksResponse{
		Items:        items,
		Failed:       failed,
		CreatedCount: len(items),
		FailedCount:  len(failed),
	})
}

func (h *Handler) revealShareLinks(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	if currentAPIKey(c) != nil {
		fail(c, http.StatusForbidden, "api key auth not allowed for this endpoint")
		return
	}
	var input revealShareLinksRequest
	if err := c.ShouldBindJSON(&input); err != nil && !errors.Is(err, io.EOF) {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if len(input.IDs) == 0 {
		fail(c, http.StatusBadRequest, "ids required")
		return
	}
	ids := uniqueUints(input.IDs, shareLinkRevealMaxIDs+1)
	if len(ids) == 0 {
		fail(c, http.StatusBadRequest, "ids required")
		return
	}
	if len(ids) > shareLinkRevealMaxIDs {
		fail(c, http.StatusBadRequest, fmt.Sprintf("ids exceed max bulk size of %d", shareLinkRevealMaxIDs))
		return
	}

	var links []models.ShareLink
	if err := h.ownShareLinksForUser(user).
		Preload("Mailbox").
		Preload("RemoteConnection").
		Where("share_links.id IN ?", ids).
		Find(&links).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	linkByID := make(map[uint]models.ShareLink, len(links))
	for _, link := range links {
		linkByID[link.ID] = link
	}

	items := make([]revealedShareLinkDTO, 0, len(links))
	unrecoverableCount := 0
	for _, id := range ids {
		link, exists := linkByID[id]
		if !exists {
			continue
		}
		dto := revealedShareLinkDTO{
			ID:                 link.ID,
			ResourceType:       link.ResourceType,
			MailboxID:          link.MailboxID,
			RemoteConnectionID: link.RemoteConnectionID,
			Note:               link.Note,
			TokenPrefix:        link.TokenPrefix,
			KeySet:             strings.TrimSpace(link.AccessKeyHash) != "",
			ExpiresAt:          link.ExpiresAt,
		}
		if link.Mailbox != nil && link.Mailbox.ID != 0 {
			dto.MailboxEmail = link.Mailbox.Email
		}
		if link.RemoteConnection != nil && link.RemoteConnection.ID != 0 {
			dto.RemoteConnectionAddr = link.RemoteConnection.Address
		}
		token, accessKey, recoverable := h.openShareLinkCopy(link)
		if recoverable {
			dto.Recoverable = true
			dto.ShareURL = h.shareWebURL(c, token)
			if accessKey != "" {
				dto.AccessKey = accessKey
				dto.AccessURL = shareAccessURL(dto.ShareURL, accessKey)
			}
		} else {
			dto.Recoverable = false
			unrecoverableCount++
		}
		items = append(items, dto)
	}

	h.audit("share_link.reveal", actor(c), "ids", fmt.Sprintf("owner_id=%d count=%d", user.ID, len(items)))
	webOK(c, revealShareLinksResponse{
		Items:              items,
		UnrecoverableCount: unrecoverableCount,
	})
}

func (h *Handler) bulkDeleteShareLinks(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var input bulkDeleteShareLinksRequest
	if err := c.ShouldBindJSON(&input); err != nil && !errors.Is(err, io.EOF) {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}

	if input.InactiveOnly {
		now := time.Now()
		var deleted int64
		err := h.DB.Transaction(func(tx *gorm.DB) error {
			var ids []uint
			if err := tx.Model(&models.ShareLink{}).
				Where("share_links.deleted_at IS NULL AND share_links.owner_id = ?", user.ID).
				Where("(share_links.revoked_at IS NOT NULL OR (share_links.expires_at IS NOT NULL AND share_links.expires_at <= ?))", now).
				Pluck("share_links.id", &ids).Error; err != nil {
				return err
			}
			if len(ids) == 0 {
				return nil
			}
			var delErr error
			deleted, delErr = deleteShareLinksByIDsTx(tx, user.ID, ids)
			return delErr
		})
		if err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		if deleted > 0 {
			h.audit("share_link.bulk_delete", actor(c), "inactive_only", fmt.Sprintf("owner_id=%d mode=inactive_only deleted=%d", user.ID, deleted))
		}
		webOK(c, bulkDeleteShareLinksResponse{Deleted: deleted})
		return
	}

	if len(input.IDs) == 0 {
		fail(c, http.StatusBadRequest, "ids required")
		return
	}
	// 先去重并截断校验上限，避免超大重复列表导致无谓内存分配。
	ids := uniqueUints(input.IDs, shareLinkBulkDeleteMaxIDs+1)
	if len(ids) == 0 {
		fail(c, http.StatusBadRequest, "ids required")
		return
	}
	if len(ids) > shareLinkBulkDeleteMaxIDs {
		fail(c, http.StatusBadRequest, fmt.Sprintf("ids exceed max bulk size of %d", shareLinkBulkDeleteMaxIDs))
		return
	}

	var deleted int64
	err := h.DB.Transaction(func(tx *gorm.DB) error {
		var ownedIDs []uint
		if err := tx.Model(&models.ShareLink{}).
			Where("share_links.deleted_at IS NULL AND share_links.owner_id = ? AND share_links.id IN ?", user.ID, ids).
			Pluck("share_links.id", &ownedIDs).Error; err != nil {
			return err
		}
		if len(ownedIDs) == 0 {
			return nil
		}
		var delErr error
		deleted, delErr = deleteShareLinksByIDsTx(tx, user.ID, ownedIDs)
		return delErr
	})
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if deleted > 0 {
		h.audit("share_link.bulk_delete", actor(c), "ids", fmt.Sprintf("owner_id=%d mode=ids deleted=%d", user.ID, deleted))
	}
	webOK(c, bulkDeleteShareLinksResponse{Deleted: deleted})
}

func (h *Handler) getShareLink(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	link, ok := h.findOwnShareLinkForUser(c, user)
	if !ok {
		return
	}
	webOK(c, h.shareLinkDTO(c, *link, "", ""))
}

func (h *Handler) patchShareLink(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	link, ok := h.findOwnShareLinkForUser(c, user)
	if !ok {
		return
	}
	var input patchShareLinkRequest
	if err := c.ShouldBindJSON(&input); err != nil && !errors.Is(err, io.EOF) {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	updates := map[string]any{}
	if input.ExpiresAt != nil {
		expiresAt, err := parseShareExpiresAt(*input.ExpiresAt, true)
		if err != nil {
			fail(c, http.StatusBadRequest, err.Error())
			return
		}
		updates["expires_at"] = expiresAt
	}
	if input.Note != nil {
		note, err := normalizeShareNote(*input.Note)
		if err != nil {
			writeShareInputError(c, err)
			return
		}
		updates["note"] = note
	}
	newAccessKey := ""
	if input.AccessKeyMode != nil && strings.TrimSpace(*input.AccessKeyMode) != "" {
		if link.ResourceType != models.ShareResourceTypeMailbox && link.ResourceType != models.ShareResourceTypeRemoteConnection {
			fail(c, http.StatusBadRequest, "share key is only supported for mailbox and remote_connection shares")
			return
		}
		customKey := ""
		if input.AccessKey != nil {
			customKey = *input.AccessKey
		}
		plainKey, keyHash, resolvedMode, err := resolveShareAccessKeyInput(*input.AccessKeyMode, customKey, "")
		if err != nil {
			writeShareInputError(c, err)
			return
		}
		if resolvedMode == shareAccessKeyModeNone {
			updates["access_key_hash"] = ""
			updates["access_key_cipher"] = ""
		} else {
			updates["access_key_hash"] = keyHash
			updates["access_key_cipher"] = h.sealShareCopy(plainKey)
			newAccessKey = plainKey
		}
	}
	if len(updates) > 0 {
		if err := h.DB.Model(link).Updates(updates).Error; err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		if err := h.DB.Preload("Mailbox").Preload("RemoteConnection").First(link, "id = ?", link.ID).Error; err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
	}
	webOK(c, h.shareLinkDTO(c, *link, "", newAccessKey))
}

func (h *Handler) deleteShareLink(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	link, ok := h.findOwnShareLinkForUser(c, user)
	if !ok {
		return
	}
	if err := h.deleteShareLinkWithLogs(link); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.audit("share_link.delete", actor(c), shareLinkAuditTarget(*link), adminShareLinkAuditMetadata(*link))
	webOK(c, gin.H{"deleted": true})
}

func (h *Handler) revokeShareLink(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	link, ok := h.findOwnShareLinkForUser(c, user)
	if !ok {
		return
	}
	now := time.Now()
	if err := h.DB.Model(link).Update("revoked_at", &now).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	link.RevokedAt = &now
	h.audit("share_link.revoke", actor(c), shareLinkAuditTarget(*link), adminShareLinkAuditMetadata(*link))
	webOK(c, h.shareLinkDTO(c, *link, "", ""))
}

func (h *Handler) rotateShareLinkToken(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	link, ok := h.findOwnShareLinkForUser(c, user)
	if !ok {
		return
	}
	token, prefix, tokenHash, err := newShareToken()
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	tokenCipher := h.sealShareCopy(token)
	updates := map[string]any{
		"token_hash":   tokenHash,
		"token_prefix": prefix,
		"token_cipher": tokenCipher,
	}
	accessKey := ""
	// 原链接设有提取码时同步轮换 8 位随机码；免提取码链接保持免提取码，不意外加锁。
	if (link.ResourceType == models.ShareResourceTypeMailbox || link.ResourceType == models.ShareResourceTypeRemoteConnection) && strings.TrimSpace(link.AccessKeyHash) != "" {
		var accessKeyHash string
		accessKey, accessKeyHash, err = newShareAccessKey()
		if err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		updates["access_key_hash"] = accessKeyHash
		updates["access_key_cipher"] = h.sealShareCopy(accessKey)
	}
	if err := h.DB.Model(link).Updates(updates).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	link.TokenHash = tokenHash
	link.TokenPrefix = prefix
	link.TokenCipher = tokenCipher
	if value, ok := updates["access_key_hash"].(string); ok {
		link.AccessKeyHash = value
	}
	if value, ok := updates["access_key_cipher"].(string); ok {
		link.AccessKeyCipher = value
	}
	webOK(c, h.shareLinkDTO(c, *link, token, accessKey))
}

func (h *Handler) rotateShareLinkKey(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	link, ok := h.findOwnShareLinkForUser(c, user)
	if !ok {
		return
	}
	if link.ResourceType != models.ShareResourceTypeMailbox && link.ResourceType != models.ShareResourceTypeRemoteConnection {
		fail(c, http.StatusBadRequest, "share key is only supported for mailbox and remote_connection shares")
		return
	}
	accessKey, accessKeyHash, err := newShareAccessKey()
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	accessKeyCipher := h.sealShareCopy(accessKey)
	if err := h.DB.Model(link).Updates(map[string]any{
		"access_key_hash":   accessKeyHash,
		"access_key_cipher": accessKeyCipher,
	}).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	link.AccessKeyHash = accessKeyHash
	link.AccessKeyCipher = accessKeyCipher
	webOK(c, h.shareLinkDTO(c, *link, "", accessKey))
}

func (h *Handler) listShareLinkAccessLogs(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	link, ok := h.findOwnShareLinkForUser(c, user)
	if !ok {
		return
	}
	h.writeShareLinkAccessLogs(c, link.ID)
}

type adminShareLinksSummaryDTO struct {
	Total   int64 `gorm:"column:total" json:"total"`
	Active  int64 `gorm:"column:active_count" json:"active"`
	Revoked int64 `gorm:"column:revoked_count" json:"revoked"`
	Expired int64 `gorm:"column:expired_count" json:"expired"`
}

type adminShareLinksListResponse struct {
	Items      []adminShareLinkResponseDTO `json:"items"`
	Page       int                         `json:"page"`
	PerPage    int                         `json:"per_page"`
	Total      int64                       `json:"total"`
	TotalPages int                         `json:"total_pages"`
	Summary    adminShareLinksSummaryDTO   `json:"summary"`
}

type adminShareLinksFilter struct {
	Status        string
	ResourceType  string
	CreatedFrom   *time.Time
	CreatedBefore *time.Time
	Q             string
	Sort          string
	Direction     string
}

func parseAdminShareLinksQuery(c *gin.Context) (int, int, adminShareLinksFilter, error) {
	spec := adminShareLinksDatasetSpec
	page, err := parseConsolePage(c.Query("page"))
	if err != nil {
		return 0, 0, adminShareLinksFilter{}, err
	}
	perPage, err := parseConsolePerPage(c.Query("per_page"), spec)
	if err != nil {
		return 0, 0, adminShareLinksFilter{}, err
	}
	status, err := parseConsoleEnumFilter("status", c.Query("status"), spec)
	if err != nil {
		return 0, 0, adminShareLinksFilter{}, err
	}
	resourceType, err := parseConsoleEnumFilter("resource_type", c.Query("resource_type"), spec)
	if err != nil {
		return 0, 0, adminShareLinksFilter{}, err
	}
	fromTime, beforeTime, err := parseConsoleTimeRange(c.Query("created_from"), c.Query("created_before"), spec)
	if err != nil {
		return 0, 0, adminShareLinksFilter{}, err
	}
	q, err := parseConsoleSearch(c.Query("q"))
	if err != nil {
		return 0, 0, adminShareLinksFilter{}, err
	}
	sortKey, direction, err := parseConsoleSort(c.Query("sort"), c.Query("direction"), spec)
	if err != nil {
		return 0, 0, adminShareLinksFilter{}, err
	}
	return page, perPage, adminShareLinksFilter{
		Status:        status,
		ResourceType:  resourceType,
		CreatedFrom:   fromTime,
		CreatedBefore: beforeTime,
		Q:             q,
		Sort:          sortKey,
		Direction:     direction,
	}, nil
}

func buildAdminShareLinksQuery(tx *gorm.DB, filter adminShareLinksFilter, now time.Time) *gorm.DB {
	query := tx.Model(&models.ShareLink{}).
		Joins("LEFT JOIN users ON users.id = share_links.owner_id").
		Joins("LEFT JOIN mailboxes ON mailboxes.id = share_links.mailbox_id").
		Joins("LEFT JOIN remote_connections ON remote_connections.id = share_links.remote_connection_id")

	if filter.ResourceType != "" {
		query = query.Where("share_links.resource_type = ?", filter.ResourceType)
	}
	expExpr := appdb.TimestampColumnExpr(tx, "share_links.expires_at")
	nowArg := appdb.TimestampArg(tx, now)
	switch filter.Status {
	case "active":
		query = query.Where("share_links.revoked_at IS NULL AND (share_links.expires_at IS NULL OR "+expExpr+" > ?)", nowArg)
	case "revoked":
		query = query.Where("share_links.revoked_at IS NOT NULL")
	case "expired":
		query = query.Where("share_links.revoked_at IS NULL AND share_links.expires_at IS NOT NULL AND "+expExpr+" <= ?", nowArg)
	}
	query = applyConsoleTimeRange(query, "share_links.created_at", filter.CreatedFrom, filter.CreatedBefore)
	// Q7 隐私边界：仅搜索标识、前缀、所有者与目标邮箱，绝不搜索敏感备注明文。
	if filter.Q != "" {
		like := likeContainsLiteral(strings.ToLower(filter.Q))
		cond := "(LOWER(users.email) LIKE ?" + likeEscapeClause +
			" OR LOWER(mailboxes.email) LIKE ?" + likeEscapeClause +
			" OR LOWER(remote_connections.address) LIKE ?" + likeEscapeClause +
			" OR LOWER(share_links.token_prefix) LIKE ?" + likeEscapeClause
		args := []any{like, like, like, like}
		if idVal, okID := parseConsolePositiveInt64(filter.Q); okID {
			cond += " OR share_links.id = ?"
			args = append(args, idVal)
		}
		cond += ")"
		query = query.Where(cond, args...)
	}
	return query
}

func applyAdminShareLinksOrder(tx *gorm.DB, sortKey, direction string) *gorm.DB {
	dir := "DESC"
	if direction == "asc" {
		dir = "ASC"
	}
	switch sortKey {
	case "expires_at":
		return tx.Order("CASE WHEN share_links.expires_at IS NULL THEN 1 ELSE 0 END ASC, " + consoleTimestampOrderExpr(tx, "share_links.expires_at") + " " + dir + ", share_links.id " + dir)
	case "access_count":
		return tx.Order("share_links.access_count " + dir + ", share_links.id " + dir)
	case "last_accessed_at":
		return tx.Order("CASE WHEN share_links.last_accessed_at IS NULL THEN 1 ELSE 0 END ASC, " + consoleTimestampOrderExpr(tx, "share_links.last_accessed_at") + " " + dir + ", share_links.id " + dir)
	case "id":
		return tx.Order("share_links.id " + dir)
	default:
		return tx.Order(consoleTimestampOrderExpr(tx, "share_links.created_at") + " " + dir + ", share_links.id " + dir)
	}
}

func (h *Handler) listAdminShareLinks(c *gin.Context) {
	if _, ok := h.requireAdminSession(c); !ok {
		return
	}
	page, perPage, filter, err := parseAdminShareLinksQuery(c)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	now := h.now().UTC()
	var (
		total      int64
		totalPages int
		summary    adminShareLinksSummaryDTO
		links      []models.ShareLink
	)
	if err := withReadView(h.DB, func(tx *gorm.DB) error {
		base := buildAdminShareLinksQuery(tx, filter, now)
		expExpr := appdb.TimestampColumnExpr(tx, "share_links.expires_at")
		nowArg := appdb.TimestampArg(tx, now)
		if err := base.Session(&gorm.Session{}).
			Select(
				"COUNT(*) AS total, "+
					"COALESCE(SUM(CASE WHEN share_links.revoked_at IS NULL AND (share_links.expires_at IS NULL OR "+expExpr+" > ?) THEN 1 ELSE 0 END), 0) AS active_count, "+
					"COALESCE(SUM(CASE WHEN share_links.revoked_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS revoked_count, "+
					"COALESCE(SUM(CASE WHEN share_links.revoked_at IS NULL AND share_links.expires_at IS NOT NULL AND "+expExpr+" <= ? THEN 1 ELSE 0 END), 0) AS expired_count",
				nowArg,
				nowArg,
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
			links = []models.ShareLink{}
			return nil
		}
		return applyAdminShareLinksOrder(
			base.Session(&gorm.Session{}).
				Select("share_links.*").
				Preload("Owner").
				Preload("Mailbox").
				Preload("RemoteConnection"),
			filter.Sort,
			filter.Direction,
		).
			Limit(perPage).
			Offset((page - 1) * perPage).
			Find(&links).Error
	}); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	items := make([]adminShareLinkResponseDTO, 0, len(links))
	for _, link := range links {
		items = append(items, h.adminShareLinkDTO(c, link))
	}
	webOK(c, adminShareLinksListResponse{
		Items:      items,
		Page:       page,
		PerPage:    perPage,
		Total:      total,
		TotalPages: totalPages,
		Summary:    summary,
	})
}

func (h *Handler) revokeAdminShareLink(c *gin.Context) {
	if _, ok := h.requireAdminSession(c); !ok {
		return
	}
	link, ok := h.findAdminShareLink(c)
	if !ok {
		return
	}
	now := time.Now()
	if err := h.DB.Model(link).Update("revoked_at", &now).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	link.RevokedAt = &now
	h.audit("share_link.revoke", actor(c), shareLinkAuditTarget(*link), adminShareLinkAuditMetadata(*link))
	webOK(c, h.adminShareLinkDTO(c, *link))
}

func (h *Handler) deleteAdminShareLink(c *gin.Context) {
	if _, ok := h.requireAdminSession(c); !ok {
		return
	}
	link, ok := h.findAdminShareLink(c)
	if !ok {
		return
	}
	auditTarget := shareLinkAuditTarget(*link)
	auditMetadata := adminShareLinkAuditMetadata(*link)
	if err := h.deleteShareLinkWithLogs(link); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.audit("share_link.delete", actor(c), auditTarget, auditMetadata)
	webOK(c, gin.H{"deleted": true})
}

func (h *Handler) listAdminShareLinkAccessLogs(c *gin.Context) {
	if _, ok := h.requireAdminSession(c); !ok {
		return
	}
	link, ok := h.findAdminShareLink(c)
	if !ok {
		return
	}
	h.writeShareLinkAccessLogs(c, link.ID)
}

func (h *Handler) writeShareLinkAccessLogs(c *gin.Context, shareLinkID uint) {
	page := parsePage(c.Query("page"))
	perPage := parseLimit(c.Query("per_page"), 20, 100)
	query := h.DB.Model(&models.ShareLinkAccessLog{}).Where("share_link_id = ?", shareLinkID)
	var total int64
	if err := query.Session(&gorm.Session{}).Count(&total).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	totalPages := pageCount(total, perPage)
	if page > totalPages {
		page = totalPages
	}
	var logs []models.ShareLinkAccessLog
	if err := query.Order("created_at desc").
		Limit(perPage).
		Offset((page - 1) * perPage).
		Find(&logs).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	items := make([]shareLinkAccessLogDTO, 0, len(logs))
	for _, log := range logs {
		items = append(items, shareLinkAccessLogDTO{
			ID:            log.ID,
			ShareLinkID:   log.ShareLinkID,
			ResourceType:  log.ResourceType,
			MailboxID:     log.MailboxID,
			Success:       log.Success,
			FailureReason: log.FailureReason,
			IP:            log.IP,
			UserAgent:     log.UserAgent,
			CreatedAt:     log.CreatedAt,
		})
	}
	webOK(c, paginatedResponse[shareLinkAccessLogDTO]{
		Items:      items,
		Page:       page,
		PerPage:    perPage,
		Total:      total,
		TotalPages: totalPages,
	})
}

func (h *Handler) getSharedLink(c *gin.Context) {
	link, ok := h.resolvePublicShare(c)
	if !ok {
		return
	}
	switch link.ResourceType {
	case models.ShareResourceTypeMessage:
		fail(c, http.StatusNotFound, "share link not found")
	case models.ShareResourceTypeMailbox:
		h.writeSharedMailboxMetadata(c, link, false)
	case models.ShareResourceTypeRemoteConnection:
		h.handleSharedRemoteConnectionMetadata(c, link)
	default:
		fail(c, http.StatusNotFound, "share link not found")
	}
}

func (h *Handler) listSharedMailboxMessages(c *gin.Context) {
	// Route shared remote connections without going through mailbox authorize path.
	if link, ok := h.peekPublicShare(c); ok && link.ResourceType == models.ShareResourceTypeRemoteConnection {
		h.listSharedRemoteMessages(c)
		return
	}
	link, mailbox, ok := h.resolveMailboxShareWithKey(c)
	if !ok {
		return
	}
	paged := c.Query("page") != "" || c.Query("per_page") != ""
	if paged {
		page := parsePage(c.Query("page"))
		perPage := parseLimit(c.Query("per_page"), 10, 100)
		var total int64
		messageQuery := h.scopeInboxMessagesForMailbox(h.DB.Model(&models.Message{}), mailbox)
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
		if err := h.recordShareAccess(c, link, true, ""); err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		publicOK(c, paginatedResponse[messageSummary]{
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
	if err := h.scopeInboxMessagesForMailbox(h.DB.Model(&models.Message{}), mailbox).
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
	if err := h.recordShareAccess(c, link, true, ""); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	publicOK(c, summaries)
}

func (h *Handler) getSharedMailboxMessage(c *gin.Context) {
	if link, ok := h.peekPublicShare(c); ok && link.ResourceType == models.ShareResourceTypeRemoteConnection {
		h.getSharedRemoteMessage(c)
		return
	}
	link, mailbox, ok := h.resolveMailboxShareWithKey(c)
	if !ok {
		return
	}
	var msg models.Message
	if err := h.scopeInboxMessagesForMailbox(h.DB.Model(&models.Message{}), mailbox).Where("id = ?", c.Param("message_id")).First(&msg).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusNotFound, "message not found")
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	attachments, err := h.attachmentMetadataForMessage(msg.ID)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if err := h.recordShareAccess(c, link, true, ""); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	publicOK(c, publicSharedMailboxMessageDTO(msg, attachments))
}

func (h *Handler) ownShareLinksForUser(user *models.User) *gorm.DB {
	query := h.DB.Model(&models.ShareLink{}).Where("share_links.deleted_at IS NULL")
	if user == nil {
		return query.Where("1 = 0")
	}
	return query.Where("share_links.owner_id = ?", user.ID)
}

// shareLinkSummaryForUser 统计用户全部自有分享链接的汇总计数（兼容 SQLite 与 PostgreSQL）。
func (h *Handler) shareLinkSummaryForUser(user *models.User, now time.Time) (shareLinkSummaryDTO, error) {
	var summary shareLinkSummaryDTO
	err := h.ownShareLinksForUser(user).
		Select(
			"COUNT(*) AS total, "+
				"COALESCE(SUM(CASE WHEN share_links.revoked_at IS NULL AND (share_links.expires_at IS NULL OR share_links.expires_at > ?) THEN 1 ELSE 0 END), 0) AS active, "+
				"COALESCE(SUM(CASE WHEN share_links.revoked_at IS NOT NULL OR (share_links.expires_at IS NOT NULL AND share_links.expires_at <= ?) THEN 1 ELSE 0 END), 0) AS inactive, "+
				"COALESCE(SUM(share_links.access_count), 0) AS total_accesses, "+
				"COALESCE(SUM(CASE WHEN share_links.access_key_hash IS NOT NULL AND share_links.access_key_hash <> '' THEN 1 ELSE 0 END), 0) AS key_set",
			now, now,
		).
		Scan(&summary).Error
	if err != nil {
		return shareLinkSummaryDTO{}, err
	}
	return summary, nil
}

// parsePositiveShareResourceID 判断关键词是否为正整数资源 ID（纯 ASCII 数字且大于 0）。
func parsePositiveShareResourceID(value string) (int64, bool) {
	if value == "" {
		return 0, false
	}
	for i := 0; i < len(value); i++ {
		if value[i] < '0' || value[i] > '9' {
			return 0, false
		}
	}
	parsed, err := strconv.ParseInt(value, 10, 64)
	if err != nil || parsed <= 0 {
		return 0, false
	}
	return parsed, true
}

func (h *Handler) findOwnShareLinkForUser(c *gin.Context, user *models.User) (*models.ShareLink, bool) {
	var link models.ShareLink
	err := h.ownShareLinksForUser(user).
		Preload("Mailbox").
		Preload("RemoteConnection").
		Where("share_links.id = ?", c.Param("id")).
		First(&link).Error
	if err == nil {
		return &link, true
	}
	if errors.Is(err, gorm.ErrRecordNotFound) {
		fail(c, http.StatusNotFound, "share link not found")
		return nil, false
	}
	fail(c, http.StatusInternalServerError, err.Error())
	return nil, false
}

func (h *Handler) findAdminShareLink(c *gin.Context) (*models.ShareLink, bool) {
	var link models.ShareLink
	err := h.DB.Preload("Owner").Preload("Mailbox").Preload("RemoteConnection").First(&link, "id = ?", c.Param("id")).Error
	if err == nil {
		return &link, true
	}
	if errors.Is(err, gorm.ErrRecordNotFound) {
		fail(c, http.StatusNotFound, "share link not found")
		return nil, false
	}
	fail(c, http.StatusInternalServerError, err.Error())
	return nil, false
}

func (h *Handler) resolvePublicShare(c *gin.Context) (*models.ShareLink, bool) {
	link, ok, err := h.findShareLinkByToken(c.Param("token"))
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return nil, false
	}
	if !ok {
		fail(c, http.StatusNotFound, "share link not found")
		return nil, false
	}
	if link.RevokedAt != nil || (link.ExpiresAt != nil && !link.ExpiresAt.After(time.Now())) {
		fail(c, http.StatusGone, "share link expired or revoked")
		return nil, false
	}
	return link, true
}

func (h *Handler) findShareLinkByToken(token string) (*models.ShareLink, bool, error) {
	token = strings.TrimSpace(token)
	if token == "" {
		return nil, false, nil
	}
	var candidates []models.ShareLink
	if err := h.DB.
		Where("token_prefix = ?", shareTokenPrefix(token)).
		Find(&candidates).Error; err != nil {
		return nil, false, err
	}
	for i := range candidates {
		if auth.VerifySecret(candidates[i].TokenHash, token) {
			return &candidates[i], true, nil
		}
	}
	return nil, false, nil
}

func (h *Handler) writeSharedMailboxMetadata(c *gin.Context, link *models.ShareLink, requireKey bool) {
	mailbox, ok := h.sharedMailboxForLink(c, link)
	if !ok {
		return
	}
	if strings.TrimSpace(link.AccessKeyHash) == "" {
		if err := h.recordShareAccess(c, link, true, ""); err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		publicOK(c, h.sharedMailboxDTO(link, mailbox))
		return
	}
	key := strings.TrimSpace(c.Query("key"))
	if key == "" {
		if requireKey {
			fail(c, http.StatusUnauthorized, "share key required")
			return
		}
		publicOK(c, publicSharedMailboxLockedDTO{
			ResourceType: link.ResourceType,
			TokenPrefix:  link.TokenPrefix,
			KeyRequired:  true,
			Locked:       true,
			ExpiresAt:    link.ExpiresAt,
		})
		return
	}
	if !auth.VerifySecret(link.AccessKeyHash, key) {
		if err := h.recordShareAccess(c, link, false, "invalid_key"); err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		fail(c, http.StatusUnauthorized, "invalid share key")
		return
	}
	if err := h.recordShareAccess(c, link, true, ""); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	publicOK(c, h.sharedMailboxDTO(link, mailbox))
}

func (h *Handler) resolveMailboxShareWithKey(c *gin.Context) (*models.ShareLink, models.Mailbox, bool) {
	link, ok := h.resolvePublicShare(c)
	if !ok {
		return nil, models.Mailbox{}, false
	}
	if link.ResourceType != models.ShareResourceTypeMailbox {
		fail(c, http.StatusNotFound, "share link not found")
		return nil, models.Mailbox{}, false
	}
	mailbox, ok := h.sharedMailboxForLink(c, link)
	if !ok {
		return nil, models.Mailbox{}, false
	}
	if strings.TrimSpace(link.AccessKeyHash) == "" {
		return link, mailbox, true
	}
	key := strings.TrimSpace(c.Query("key"))
	if key == "" {
		fail(c, http.StatusUnauthorized, "share key required")
		return nil, models.Mailbox{}, false
	}
	if !auth.VerifySecret(link.AccessKeyHash, key) {
		if err := h.recordShareAccess(c, link, false, "invalid_key"); err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return nil, models.Mailbox{}, false
		}
		fail(c, http.StatusUnauthorized, "invalid share key")
		return nil, models.Mailbox{}, false
	}
	return link, mailbox, true
}

func (h *Handler) sharedMailboxForLink(c *gin.Context, link *models.ShareLink) (models.Mailbox, bool) {
	if link.MailboxID == nil || *link.MailboxID == 0 {
		fail(c, http.StatusNotFound, "mailbox not found")
		return models.Mailbox{}, false
	}
	var mailbox models.Mailbox
	if err := h.DB.Scopes(activeMailboxScope).First(&mailbox, "id = ? AND owner_id = ?", *link.MailboxID, link.OwnerID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusNotFound, "mailbox not found")
			return models.Mailbox{}, false
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return models.Mailbox{}, false
	}
	return mailbox, true
}

func (h *Handler) sharedMailboxDTO(link *models.ShareLink, mailbox models.Mailbox) publicSharedMailboxDTO {
	var count int64
	h.scopeInboxMessagesForMailbox(h.DB.Model(&models.Message{}), mailbox).Count(&count)
	var lastMsg models.Message
	var lastAt *time.Time
	if err := h.scopeInboxMessagesForMailbox(h.DB.Model(&models.Message{}), mailbox).Order("created_at desc").First(&lastMsg).Error; err == nil {
		t := lastMsg.CreatedAt
		lastAt = &t
	}
	return publicSharedMailboxDTO{
		ResourceType: link.ResourceType,
		TokenPrefix:  link.TokenPrefix,
		ExpiresAt:    link.ExpiresAt,
		Mailbox: publicSharedMailboxMetadataDTO{
			ID:            mailbox.ID,
			Email:         mailbox.Email,
			LocalPart:     mailbox.LocalPart,
			Host:          mailbox.Host,
			DomainID:      mailbox.DomainID,
			MessageCount:  count,
			LastMessageAt: lastAt,
			CreatedAt:     mailbox.CreatedAt,
		},
	}
}

func (h *Handler) recordShareAccess(c *gin.Context, link *models.ShareLink, success bool, failureReason string) error {
	now := time.Now()
	return h.DB.Transaction(func(tx *gorm.DB) error {
		if success {
			result := tx.Model(&models.ShareLink{}).
				Where("id = ?", link.ID).
				Updates(map[string]any{
					"access_count":     gorm.Expr("access_count + ?", 1),
					"last_accessed_at": &now,
				})
			if result.Error != nil {
				return result.Error
			}
			if result.RowsAffected == 0 {
				return gorm.ErrRecordNotFound
			}
		}
		return tx.Create(&models.ShareLinkAccessLog{
			ShareLinkID:   link.ID,
			OwnerID:       link.OwnerID,
			ResourceType:  link.ResourceType,
			MessageID:     link.MessageID,
			MailboxID:     link.MailboxID,
			Success:       success,
			FailureReason: failureReason,
			IP:            c.ClientIP(),
			UserAgent:     c.Request.UserAgent(),
			CreatedAt:     now,
		}).Error
	})
}

func shareLinkRemoteConnectionSummary(conn *models.RemoteConnection) *shareLinkRemoteConnectionDTO {
	if conn == nil || conn.ID == 0 {
		return nil
	}
	return &shareLinkRemoteConnectionDTO{
		ID:           conn.ID,
		Address:      conn.Address,
		ProviderKind: conn.ProviderKind,
		DisplayName:  conn.DisplayName,
	}
}

func (h *Handler) shareLinkDTO(c *gin.Context, link models.ShareLink, token, accessKey string) shareLinkResponseDTO {
	_, _, canCopy := h.openShareLinkCopy(link)
	base := ShareLinkDTO{
		ID:                 link.ID,
		ResourceType:       link.ResourceType,
		MailboxID:          link.MailboxID,
		RemoteConnectionID: link.RemoteConnectionID,
		TokenPrefix:        link.TokenPrefix,
		KeySet:             strings.TrimSpace(link.AccessKeyHash) != "",
		Note:               link.Note,
		CanCopy:            canCopy,
		ExpiresAt:          link.ExpiresAt,
		RevokedAt:          link.RevokedAt,
		AccessCount:        link.AccessCount,
		LastAccessedAt:     link.LastAccessedAt,
		CreatedAt:          link.CreatedAt,
		UpdatedAt:          link.UpdatedAt,
	}
	if link.Mailbox != nil && link.Mailbox.ID != 0 {
		base.MailboxEmail = link.Mailbox.Email
	}
	if link.RemoteConnection != nil && link.RemoteConnection.ID != 0 {
		base.RemoteConnectionAddr = link.RemoteConnection.Address
	}
	if token != "" {
		base.Token = token
		base.ShareURL = h.shareWebURL(c, token)
	}
	if accessKey != "" {
		base.AccessKey = accessKey
		if base.ShareURL == "" && token != "" {
			base.ShareURL = h.shareWebURL(c, token)
		}
		if base.ShareURL != "" {
			base.AccessURL = shareAccessURL(base.ShareURL, accessKey)
		}
	}
	return shareLinkResponseDTO{
		ShareLinkDTO:     base,
		RemoteConnection: shareLinkRemoteConnectionSummary(link.RemoteConnection),
	}
}

func (h *Handler) adminShareLinkDTO(c *gin.Context, link models.ShareLink) adminShareLinkResponseDTO {
	base := AdminShareLinkDTO{
		ID:             link.ID,
		ResourceType:   link.ResourceType,
		MailboxID:      link.MailboxID,
		TokenPrefix:    link.TokenPrefix,
		KeySet:         strings.TrimSpace(link.AccessKeyHash) != "",
		Note:           link.Note,
		ExpiresAt:      link.ExpiresAt,
		RevokedAt:      link.RevokedAt,
		AccessCount:    link.AccessCount,
		LastAccessedAt: link.LastAccessedAt,
		CreatedAt:      link.CreatedAt,
		UpdatedAt:      link.UpdatedAt,
		OwnerID:        link.OwnerID,
	}
	if link.Owner.ID != 0 {
		base.OwnerEmail = link.Owner.Email
		base.OwnerRole = link.Owner.Role
	}
	if link.Mailbox != nil && link.Mailbox.ID != 0 {
		base.MailboxEmail = link.Mailbox.Email
		base.MailboxOwnerID = link.Mailbox.OwnerID
	}
	out := adminShareLinkResponseDTO{
		AdminShareLinkDTO:  base,
		RemoteConnectionID: link.RemoteConnectionID,
		RemoteConnection:   shareLinkRemoteConnectionSummary(link.RemoteConnection),
	}
	if link.RemoteConnection != nil && link.RemoteConnection.ID != 0 {
		out.RemoteConnectionAddr = link.RemoteConnection.Address
	}
	return out
}

func shareLinkAuditTarget(link models.ShareLink) string {
	if link.ID == 0 {
		return ""
	}
	return fmt.Sprintf("%d", link.ID)
}

func adminShareLinkAuditMetadata(link models.ShareLink) string {
	parts := []string{
		fmt.Sprintf("owner_id=%d", link.OwnerID),
		"resource_type=" + strings.TrimSpace(link.ResourceType),
		"token_prefix=" + strings.TrimSpace(link.TokenPrefix),
	}
	if link.Owner.Email != "" {
		parts = append(parts, "owner_email="+strings.TrimSpace(link.Owner.Email))
	}
	if link.MailboxID != nil {
		parts = append(parts, fmt.Sprintf("mailbox_id=%d", *link.MailboxID))
	}
	if link.Mailbox != nil && link.Mailbox.Email != "" {
		parts = append(parts, "mailbox_email="+strings.TrimSpace(link.Mailbox.Email))
	}
	if link.RemoteConnectionID != nil {
		parts = append(parts, fmt.Sprintf("remote_connection_id=%d", *link.RemoteConnectionID))
	}
	if link.RemoteConnection != nil && link.RemoteConnection.Address != "" {
		parts = append(parts, "remote_connection_address="+strings.TrimSpace(link.RemoteConnection.Address))
	}
	return strings.Join(parts, " ")
}

func (h *Handler) deleteShareLinkWithLogs(link *models.ShareLink) error {
	return h.DB.Transaction(func(tx *gorm.DB) error {
		if err := tx.Where("share_link_id = ?", link.ID).Delete(&models.ShareLinkAccessLog{}).Error; err != nil {
			return err
		}
		return tx.Delete(link).Error
	})
}

// deleteShareLinksByIDsTx 在事务内按批次先删访问日志再删指定用户的分享链接，避免触发 SQL 参数上限。
func deleteShareLinksByIDsTx(tx *gorm.DB, ownerID uint, ids []uint) (int64, error) {
	const chunkSize = 200
	var deleted int64
	for start := 0; start < len(ids); start += chunkSize {
		end := start + chunkSize
		if end > len(ids) {
			end = len(ids)
		}
		batch := ids[start:end]
		if err := tx.Where("share_link_id IN ?", batch).Delete(&models.ShareLinkAccessLog{}).Error; err != nil {
			return 0, err
		}
		res := tx.Where("owner_id = ? AND id IN ?", ownerID, batch).Delete(&models.ShareLink{})
		if res.Error != nil {
			return 0, res.Error
		}
		deleted += res.RowsAffected
	}
	return deleted, nil
}

func (h *Handler) createMailboxShare(mailbox models.Mailbox, expiresAt *time.Time) (*models.ShareLink, string, string, error) {
	accessKey, accessKeyHash, err := newShareAccessKey()
	if err != nil {
		return nil, "", "", err
	}
	return h.createMailboxShareWithOptions(mailbox, shareLinkCreateOpts{
		ExpiresAt:     expiresAt,
		AccessKey:     accessKey,
		AccessKeyHash: accessKeyHash,
	})
}

func (h *Handler) createMailboxShareWithOptions(mailbox models.Mailbox, opts shareLinkCreateOpts) (*models.ShareLink, string, string, error) {
	token, prefix, tokenHash, err := newShareToken()
	if err != nil {
		return nil, "", "", err
	}
	link := models.ShareLink{
		OwnerID:         mailbox.OwnerID,
		TokenHash:       tokenHash,
		TokenPrefix:     prefix,
		TokenCipher:     h.sealShareCopy(token),
		ResourceType:    models.ShareResourceTypeMailbox,
		MailboxID:       &mailbox.ID,
		AccessKeyHash:   opts.AccessKeyHash,
		AccessKeyCipher: h.sealShareCopy(opts.AccessKey),
		Note:            opts.Note,
		ExpiresAt:       opts.ExpiresAt,
	}
	if err := h.DB.Create(&link).Error; err != nil {
		return nil, "", "", err
	}
	return &link, token, opts.AccessKey, nil
}

func newShareToken() (plain, prefix, hash string, err error) {
	random, err := randomURLToken(32)
	if err != nil {
		return "", "", "", err
	}
	plain = "share-jovemail-" + random
	prefix = shareTokenPrefix(plain)
	hash = auth.HashToken(plain)
	return plain, prefix, hash, nil
}

func newShareAccessKey() (plain, hash string, err error) {
	buf := make([]byte, shareAccessKeyLength)
	if _, err = rand.Read(buf); err != nil {
		return "", "", err
	}
	chars := make([]byte, shareAccessKeyLength)
	for i, b := range buf {
		chars[i] = shareAccessKeyAlphabet[int(b)%len(shareAccessKeyAlphabet)]
	}
	plain = string(chars)
	hash, err = auth.HashSecret(plain)
	if err != nil {
		return "", "", err
	}
	return plain, hash, nil
}

func resolveShareAccessKeyInput(mode, customKey string, defaultMode string) (plain, hash, resolvedMode string, err error) {
	resolvedMode = strings.ToLower(strings.TrimSpace(mode))
	if resolvedMode == "" {
		resolvedMode = strings.ToLower(strings.TrimSpace(defaultMode))
	}
	switch resolvedMode {
	case shareAccessKeyModeAuto:
		plain, hash, err = newShareAccessKey()
		if err != nil {
			return "", "", "", err
		}
		return plain, hash, shareAccessKeyModeAuto, nil
	case shareAccessKeyModeNone:
		return "", "", shareAccessKeyModeNone, nil
	case shareAccessKeyModeCustom:
		trimmed := strings.TrimSpace(customKey)
		runeLen := utf8.RuneCountInString(trimmed)
		if runeLen < shareAccessKeyMinLength || runeLen > shareAccessKeyMaxLength {
			return "", "", "", httpStatusError{Status: http.StatusBadRequest, Message: "access_key must be 4 to 32 non-whitespace characters"}
		}
		for _, r := range trimmed {
			if unicode.IsSpace(r) || unicode.IsControl(r) {
				return "", "", "", httpStatusError{Status: http.StatusBadRequest, Message: "access_key must be 4 to 32 non-whitespace characters"}
			}
		}
		// bcrypt 最大仅接受 72 字节输入；多字节 UTF-8 字符需显式拦截，避免触发 500。
		if len(trimmed) > shareAccessKeyMaxBytes {
			return "", "", "", httpStatusError{Status: http.StatusBadRequest, Message: "access_key must be at most 72 bytes"}
		}
		hash, err = auth.HashSecret(trimmed)
		if err != nil {
			return "", "", "", err
		}
		return trimmed, hash, shareAccessKeyModeCustom, nil
	default:
		return "", "", "", httpStatusError{Status: http.StatusBadRequest, Message: "invalid access_key_mode"}
	}
}

func normalizeShareNote(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if utf8.RuneCountInString(trimmed) > shareNoteMaxRunes {
		return "", httpStatusError{Status: http.StatusBadRequest, Message: "note must be at most 100 characters"}
	}
	return trimmed, nil
}

func writeShareInputError(c *gin.Context, err error) {
	var httpErr httpStatusError
	if errors.As(err, &httpErr) {
		fail(c, httpErr.Status, httpErr.Message)
		return
	}
	fail(c, http.StatusInternalServerError, err.Error())
}

// sealShareCopy 加密保存分享 token/提取码副本；未配置密钥且非开发模式时安全降级为空字符串，不阻断创建。
func (h *Handler) sealShareCopy(plain string) string {
	plain = strings.TrimSpace(plain)
	if plain == "" {
		return ""
	}
	sealed, err := h.sealSecret(plain)
	if err != nil {
		return ""
	}
	return sealed
}

func (h *Handler) openShareCopy(cipher string) string {
	if strings.TrimSpace(cipher) == "" {
		return ""
	}
	return h.openSecret(cipher)
}

func (h *Handler) openShareLinkCopy(link models.ShareLink) (token, accessKey string, recoverable bool) {
	token = h.openShareCopy(link.TokenCipher)
	if token == "" {
		return "", "", false
	}
	if strings.TrimSpace(link.AccessKeyHash) != "" {
		accessKey = h.openShareCopy(link.AccessKeyCipher)
		if accessKey == "" {
			return "", "", false
		}
	}
	return token, accessKey, true
}

func shareTokenPrefix(token string) string {
	if len(token) <= shareTokenPrefixLength {
		return token
	}
	return token[:shareTokenPrefixLength]
}

func parseShareExpiresAt(value string, requireFuture bool) (*time.Time, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return nil, nil
	}
	parsed, err := time.Parse(time.RFC3339, value)
	if err != nil {
		return nil, fmt.Errorf("expires_at must be an RFC3339 time")
	}
	if requireFuture && !parsed.After(time.Now()) {
		return nil, fmt.Errorf("expires_at must be in the future")
	}
	return &parsed, nil
}

func (h *Handler) shareWebURL(c *gin.Context, token string) string {
	path := "/share/" + url.PathEscape(token)
	if base := strings.TrimRight(strings.TrimSpace(h.Config.PublicBaseURL), "/"); base != "" {
		return base + path
	}
	host := c.Request.Host
	if host == "" {
		return path
	}
	scheme := "http"
	if forwarded := strings.TrimSpace(c.GetHeader("X-Forwarded-Proto")); forwarded != "" {
		scheme = strings.TrimSpace(strings.Split(forwarded, ",")[0])
	} else if c.Request.TLS != nil {
		scheme = "https"
	}
	return scheme + "://" + host + path
}

func shareAccessURL(shareURL, accessKey string) string {
	parsed, err := url.Parse(shareURL)
	if err != nil {
		return strings.Split(shareURL, "#")[0] + "#key=" + url.QueryEscape(accessKey)
	}
	parsed.Fragment = "key=" + url.QueryEscape(accessKey)
	return parsed.String()
}
