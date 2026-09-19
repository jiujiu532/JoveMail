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

func (h *Handler) createRemoteConnectionShareLink(c *gin.Context, user *models.User, input createShareLinkRequest, expiresAt *time.Time) {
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
	link, token, accessKey, err := h.createRemoteConnectionShare(conn, expiresAt)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	link.RemoteConnection = &conn
	created(c, h.shareLinkDTO(c, *link, token, accessKey))
}

func (h *Handler) createRemoteConnectionShare(conn models.RemoteConnection, expiresAt *time.Time) (*models.ShareLink, string, string, error) {
	token, prefix, tokenHash, err := newShareToken()
	if err != nil {
		return nil, "", "", err
	}
	accessKey, accessKeyHash, err := newShareAccessKey()
	if err != nil {
		return nil, "", "", err
	}
	link := models.ShareLink{
		OwnerID:            conn.OwnerID,
		TokenHash:          tokenHash,
		TokenPrefix:        prefix,
		ResourceType:       models.ShareResourceTypeRemoteConnection,
		RemoteConnectionID: &conn.ID,
		AccessKeyHash:      accessKeyHash,
		ExpiresAt:          expiresAt,
	}
	if err := h.DB.Create(&link).Error; err != nil {
		return nil, "", "", err
	}
	return &link, token, accessKey, nil
}

func (h *Handler) writeSharedRemoteConnectionMetadata(c *gin.Context, link *models.ShareLink, unlocked bool) {
	if link.RemoteConnectionID == nil {
		fail(c, http.StatusNotFound, "share link not found")
		return
	}
	var conn models.RemoteConnection
	if err := h.DB.First(&conn, "id = ?", *link.RemoteConnectionID).Error; err != nil {
		fail(c, http.StatusNotFound, "remote connection not found")
		return
	}
	if !unlocked {
		publicOK(c, gin.H{
			"resource_type": models.ShareResourceTypeRemoteConnection,
			"token_prefix":  link.TokenPrefix,
			"key_required":  true,
			"locked":        true,
			"expires_at":    link.ExpiresAt,
			"connection": gin.H{
				"id":            conn.ID,
				"address":       conn.Address,
				"provider_kind": conn.ProviderKind,
				"display_name":  conn.DisplayName,
			},
		})
		return
	}
	var count int64
	_ = h.DB.Model(&models.Message{}).Where("remote_connection_id = ? AND owner_id = ?", conn.ID, conn.OwnerID).Count(&count)
	publicOK(c, gin.H{
		"resource_type": models.ShareResourceTypeRemoteConnection,
		"token_prefix":  link.TokenPrefix,
		"locked":        false,
		"expires_at":    link.ExpiresAt,
		"connection": gin.H{
			"id":            conn.ID,
			"address":       conn.Address,
			"provider_kind": conn.ProviderKind,
			"display_name":  conn.DisplayName,
			"message_count": count,
			"status":        conn.Status,
			"last_sync_at":  conn.LastSyncAt,
		},
	})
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
	key := strings.TrimSpace(c.Query("key"))
	if key == "" {
		h.writeSharedRemoteConnectionMetadata(c, link, false)
		return nil, nil, false
	}
	if !auth.VerifySecret(link.AccessKeyHash, key) {
		_ = h.recordShareAccess(c, link, false, "invalid_key")
		fail(c, http.StatusUnauthorized, "invalid share key")
		return nil, nil, false
	}
	var conn models.RemoteConnection
	if err := h.DB.First(&conn, "id = ?", *link.RemoteConnectionID).Error; err != nil {
		fail(c, http.StatusNotFound, "remote connection not found")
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
	query := h.DB.Model(&models.Message{}).Where("remote_connection_id = ? AND owner_id = ?", conn.ID, conn.OwnerID)
	if c.Query("page") != "" || c.Query("per_page") != "" {
		var total int64
		if err := query.Session(&gorm.Session{}).Count(&total).Error; err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		totalPages := pageCount(total, perPage)
		if page > totalPages {
			page = totalPages
		}
		var messages []models.Message
		if err := query.Session(&gorm.Session{}).Order("created_at desc").Limit(perPage).Offset((page - 1) * perPage).Find(&messages).Error; err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		_ = h.recordShareAccess(c, link, true, "")
		publicOK(c, paginatedResponse[messageSummary]{
			Items: messageSummaries(messages), Page: page, PerPage: perPage, Total: total, TotalPages: totalPages,
		})
		return
	}
	var messages []models.Message
	if err := query.Order("created_at desc").Limit(limit).Find(&messages).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	_ = h.recordShareAccess(c, link, true, "")
	publicOK(c, messageSummaries(messages))
}

func (h *Handler) getSharedRemoteMessage(c *gin.Context) {
	link, conn, ok := h.resolveRemoteShareWithKey(c)
	if !ok {
		return
	}
	var msg models.Message
	if err := h.DB.Where("id = ? AND remote_connection_id = ? AND owner_id = ?", c.Param("message_id"), conn.ID, conn.OwnerID).First(&msg).Error; err != nil {
		fail(c, http.StatusNotFound, "message not found")
		return
	}
	_ = h.recordShareAccess(c, link, true, "")
	publicOK(c, webMessageDetail(msg))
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
