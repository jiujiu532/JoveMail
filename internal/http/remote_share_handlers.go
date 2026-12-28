package httpapi

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

// createShareLink already switches resource types; remote branch is handled here.

func (h *Handler) createRemoteConnectionShareLink(c *gin.Context, user *models.User, input createShareLinkRequest, opts shareLinkCreateOpts) {
	if input.RemoteConnectionID == nil || *input.RemoteConnectionID == 0 {
		fail(c, http.StatusBadRequest, "remote_connection_id is required")
		return
	}
	var conn models.RemoteConnection
	if err := h.DB.Where("id = ?", *input.RemoteConnectionID).First(&conn).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusNotFound, "remote connection not found")
			return
		}
		fail(c, http.StatusInternalServerError, "failed to load remote connection")
		return
	}
	access, err := models.AccessContextForConnection(h.DB, user.ID, &conn)
	if err != nil || !access.CanManage() {
		fail(c, http.StatusNotFound, "remote connection not found")
		return
	}
	if conn.IsPoolAccess() {
		fail(c, http.StatusForbidden, "pool connections cannot be shared")
		return
	}
	link, token, accessKey, err := h.createRemoteConnectionShareWithOptions(conn, opts)
	if err != nil {
		fail(c, http.StatusInternalServerError, "failed to create remote share")
		return
	}
	link.RemoteConnection = &conn
	created(c, h.shareLinkDTO(c, *link, token, accessKey))
}

func (h *Handler) createRemoteConnectionShare(conn models.RemoteConnection, expiresAt *time.Time) (*models.ShareLink, string, string, error) {
	accessKey, accessKeyHash, err := newShareAccessKey()
	if err != nil {
		return nil, "", "", err
	}
	return h.createRemoteConnectionShareWithOptions(conn, shareLinkCreateOpts{
		ExpiresAt:     expiresAt,
		AccessKey:     accessKey,
		AccessKeyHash: accessKeyHash,
	})
}

func (h *Handler) createRemoteConnectionShareWithOptions(conn models.RemoteConnection, opts shareLinkCreateOpts) (*models.ShareLink, string, string, error) {
	token, prefix, tokenHash, err := newShareToken()
	if err != nil {
		return nil, "", "", err
	}
	link := models.ShareLink{
		OwnerID:            conn.OwnerID,
		TokenHash:          tokenHash,
		TokenPrefix:        prefix,
		TokenCipher:        h.sealShareCopy(token),
		ResourceType:       models.ShareResourceTypeRemoteConnection,
		RemoteConnectionID: &conn.ID,
		AccessKeyHash:      opts.AccessKeyHash,
		AccessKeyCipher:    h.sealShareCopy(opts.AccessKey),
		Note:               opts.Note,
		ExpiresAt:          opts.ExpiresAt,
	}
	if err := h.DB.Create(&link).Error; err != nil {
		return nil, "", "", err
	}
	return &link, token, opts.AccessKey, nil
}

// handleSharedRemoteConnectionMetadata 处理公开远程分享元数据查询：免提取码直接解锁，设了提取码时未提供 key 返回锁定态，校验通过后返回连接摘要。
func (h *Handler) handleSharedRemoteConnectionMetadata(c *gin.Context, link *models.ShareLink) {
	if link.RemoteConnectionID == nil {
		fail(c, http.StatusNotFound, "share link not found")
		return
	}
	var conn models.RemoteConnection
	if err := h.DB.First(&conn, "id = ?", *link.RemoteConnectionID).Error; err != nil || !conn.IsSelfBoundAccess() || conn.OwnerID != link.OwnerID {
		fail(c, http.StatusNotFound, "remote connection not found")
		return
	}
	if strings.TrimSpace(link.AccessKeyHash) == "" {
		if err := h.recordShareAccess(c, link, true, ""); err != nil {
			fail(c, http.StatusInternalServerError, "failed to read remote share")
			return
		}
		h.writeSharedRemoteConnectionMetadata(c, link, &conn, true)
		return
	}
	key := strings.TrimSpace(c.Query("key"))
	if key == "" {
		h.writeSharedRemoteConnectionMetadata(c, link, &conn, false)
		return
	}
	if !auth.VerifySecret(link.AccessKeyHash, key) {
		if err := h.recordShareAccess(c, link, false, "invalid_key"); err != nil {
			fail(c, http.StatusInternalServerError, "failed to read remote share")
			return
		}
		fail(c, http.StatusUnauthorized, "invalid share key")
		return
	}
	if err := h.recordShareAccess(c, link, true, ""); err != nil {
		fail(c, http.StatusInternalServerError, "failed to read remote share")
		return
	}
	h.writeSharedRemoteConnectionMetadata(c, link, &conn, true)
}

func (h *Handler) writeSharedRemoteConnectionMetadata(c *gin.Context, link *models.ShareLink, conn *models.RemoteConnection, unlocked bool) {
	if link.RemoteConnectionID == nil || conn == nil {
		fail(c, http.StatusNotFound, "share link not found")
		return
	}
	if !unlocked {
		// 未解锁前不返回远程邮箱地址或连接详情，与首方邮箱锁定态保持一致；空时间字段省略以匹配非空 schema。
		payload := gin.H{
			"resource_type": models.ShareResourceTypeRemoteConnection,
			"token_prefix":  link.TokenPrefix,
			"key_required":  true,
			"locked":        true,
		}
		if link.ExpiresAt != nil {
			payload["expires_at"] = link.ExpiresAt
		}
		publicOK(c, payload)
		return
	}
	var count int64
	_ = h.DB.Model(&models.Message{}).Where("remote_connection_id = ? AND owner_id = ? AND remote_assignment_id IS NULL AND access_generation = 0", conn.ID, conn.OwnerID).Count(&count)
	connPayload := gin.H{
		"id":            conn.ID,
		"address":       conn.Address,
		"provider_kind": conn.ProviderKind,
		"display_name":  conn.DisplayName,
		"message_count": count,
		"status":        conn.Status,
	}
	if conn.LastSyncAt != nil {
		connPayload["last_sync_at"] = conn.LastSyncAt
	}
	payload := gin.H{
		"resource_type": models.ShareResourceTypeRemoteConnection,
		"token_prefix":  link.TokenPrefix,
		"locked":        false,
		"connection":    connPayload,
	}
	if link.ExpiresAt != nil {
		payload["expires_at"] = link.ExpiresAt
	}
	publicOK(c, payload)
}

func (h *Handler) resolveRemoteShareWithKey(c *gin.Context) (*models.ShareLink, *models.RemoteConnection, bool) {
	link, ok := h.resolvePublicShare(c)
	if !ok {
		return nil, nil, false
	}
	if link.ResourceType != models.ShareResourceTypeRemoteConnection || link.RemoteConnectionID == nil {
		fail(c, http.StatusNotFound, "share link not found")
		return nil, nil, false
	}
	var conn models.RemoteConnection
	if err := h.DB.First(&conn, "id = ?", *link.RemoteConnectionID).Error; err != nil || !conn.IsSelfBoundAccess() || conn.OwnerID != link.OwnerID {
		fail(c, http.StatusNotFound, "remote connection not found")
		return nil, nil, false
	}
	if strings.TrimSpace(link.AccessKeyHash) == "" {
		return link, &conn, true
	}
	key := strings.TrimSpace(c.Query("key"))
	if key == "" {
		fail(c, http.StatusUnauthorized, "share key required")
		return nil, nil, false
	}
	if !auth.VerifySecret(link.AccessKeyHash, key) {
		if err := h.recordShareAccess(c, link, false, "invalid_key"); err != nil {
			fail(c, http.StatusInternalServerError, "failed to read remote share")
			return nil, nil, false
		}
		fail(c, http.StatusUnauthorized, "invalid share key")
		return nil, nil, false
	}
	return link, &conn, true
}

func (h *Handler) listSharedRemoteMessages(c *gin.Context) {
	link, conn, ok := h.resolveRemoteShareWithKey(c)
	if !ok {
		return
	}
	limit := parseLimit(c.Query("limit"), 50, 200)
	page := parsePage(c.Query("page"))
	perPage := parseLimit(c.Query("per_page"), 20, 100)
	query := h.DB.Model(&models.Message{}).Where("remote_connection_id = ? AND owner_id = ? AND remote_assignment_id IS NULL AND access_generation = 0", conn.ID, conn.OwnerID)
	if c.Query("page") != "" || c.Query("per_page") != "" {
		var total int64
		if err := query.Session(&gorm.Session{}).Count(&total).Error; err != nil {
			fail(c, http.StatusInternalServerError, "failed to read remote share")
			return
		}
		totalPages := pageCount(total, perPage)
		if page > totalPages {
			page = totalPages
		}
		var messages []models.Message
		if err := query.Session(&gorm.Session{}).Order("created_at desc, id desc").Limit(perPage).Offset((page - 1) * perPage).Find(&messages).Error; err != nil {
			fail(c, http.StatusInternalServerError, "failed to read remote share")
			return
		}
		summaries, err := h.messageSummariesWithAttachmentCounts(messages)
		if err != nil {
			fail(c, http.StatusInternalServerError, "failed to read remote share")
			return
		}
		if err := h.recordShareAccess(c, link, true, ""); err != nil {
			fail(c, http.StatusInternalServerError, "failed to read remote share")
			return
		}
		publicOK(c, paginatedResponse[messageSummary]{
			Items: summaries, Page: page, PerPage: perPage, Total: total, TotalPages: totalPages,
		})
		return
	}
	var messages []models.Message
	if err := query.Order("created_at desc, id desc").Limit(limit).Find(&messages).Error; err != nil {
		fail(c, http.StatusInternalServerError, "failed to read remote share")
		return
	}
	summaries, err := h.messageSummariesWithAttachmentCounts(messages)
	if err != nil {
		fail(c, http.StatusInternalServerError, "failed to read remote share")
		return
	}
	if err := h.recordShareAccess(c, link, true, ""); err != nil {
		fail(c, http.StatusInternalServerError, "failed to read remote share")
		return
	}
	publicOK(c, summaries)
}

func (h *Handler) getSharedRemoteMessage(c *gin.Context) {
	link, conn, ok := h.resolveRemoteShareWithKey(c)
	if !ok {
		return
	}
	var msg models.Message
	if err := h.DB.Where("id = ? AND remote_connection_id = ? AND owner_id = ? AND remote_assignment_id IS NULL AND access_generation = 0", c.Param("message_id"), conn.ID, conn.OwnerID).First(&msg).Error; err != nil {
		fail(c, http.StatusNotFound, "message not found")
		return
	}
	attachments, err := h.attachmentMetadataForMessage(msg.ID)
	if err != nil {
		fail(c, http.StatusInternalServerError, "failed to read remote share")
		return
	}
	if err := h.recordShareAccess(c, link, true, ""); err != nil {
		fail(c, http.StatusInternalServerError, "failed to read remote share")
		return
	}
	restrictRemoteAttachments(attachments, false)
	publicOK(c, publicSharedMailboxMessageDTO(msg, attachments))
}

func (h *Handler) peekPublicShare(c *gin.Context) (*models.ShareLink, bool) {
	link, ok, err := h.findShareLinkByToken(c.Param("token"))
	if err != nil || !ok || link == nil {
		return nil, false
	}
	if link.RevokedAt != nil || (link.ExpiresAt != nil && !link.ExpiresAt.After(time.Now())) {
		return nil, false
	}
	return link, true
}
