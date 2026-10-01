package httpapi

import (
	"errors"
	"net/http"
	"strings"

	"jovemail/internal/models"
	"jovemail/internal/remotesync"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

type adminRemoteMessageDeleteRequest struct {
	DeleteProvider bool `json:"delete_provider"`
}

func (h *Handler) listAdminRemoteInventoryMessages(c *gin.Context) {
	if _, okSession := h.requireAdminSession(c); !okSession {
		return
	}
	conn, okConn := h.loadAdminPoolConnection(c)
	if !okConn {
		return
	}
	query := h.DB.Model(&models.Message{}).Where("remote_connection_id = ?", conn.ID)
	page := parsePage(c.Query("page"))
	perPage := parseLimit(c.Query("per_page"), 20, 100)
	var total int64
	if err := query.Session(&gorm.Session{}).Count(&total).Error; err != nil {
		fail(c, http.StatusInternalServerError, "failed to list remote messages")
		return
	}
	totalPages := pageCount(total, perPage)
	if page > totalPages {
		page = totalPages
	}
	var messages []models.Message
	if err := query.Session(&gorm.Session{}).Order("created_at desc").Limit(perPage).Offset((page - 1) * perPage).Find(&messages).Error; err != nil {
		fail(c, http.StatusInternalServerError, "failed to list remote messages")
		return
	}
	ok(c, paginatedResponse[messageSummary]{
		Items:      messageSummaries(messages),
		Page:       page,
		PerPage:    perPage,
		Total:      total,
		TotalPages: totalPages,
	})
}

func (h *Handler) deleteAdminRemoteInventoryMessage(c *gin.Context) {
	if _, okSession := h.requireAdminSession(c); !okSession {
		return
	}
	conn, okConn := h.loadAdminPoolConnection(c)
	if !okConn {
		return
	}
	messageID := strings.TrimSpace(c.Param("message_id"))
	if messageID == "" {
		fail(c, http.StatusBadRequest, "invalid message id")
		return
	}
	var req adminRemoteMessageDeleteRequest
	if c.Request.ContentLength > 0 {
		if err := c.ShouldBindJSON(&req); err != nil {
			fail(c, http.StatusBadRequest, "invalid json")
			return
		}
	}
	var message models.Message
	if err := h.DB.Where("id = ? AND remote_connection_id = ?", messageID, conn.ID).First(&message).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusNotFound, "remote message not found")
			return
		}
		fail(c, http.StatusInternalServerError, "failed to delete remote message")
		return
	}
	if req.DeleteProvider {
		if conn.ProviderKind != "microsoft_graph" {
			fail(c, http.StatusBadRequest, "provider-side delete is not supported for this connection kind")
			return
		}
		if err := h.newRemoteSyncRunner().DeleteProviderMessageAsOperator(c.Request.Context(), conn.ID, message.ProviderMessageKey); err != nil {
			remotesync.LogRemoteError("admin_delete_message", conn.ID, err)
			fail(c, http.StatusBadRequest, remotesync.PublicErrorMessage(err))
			return
		}
	}
	if err := remotesync.UpsertMessageTombstone(h.DB, conn.ID, message.ProviderMessageKey); err != nil {
		fail(c, http.StatusInternalServerError, "failed to delete remote message")
		return
	}
	if err := h.deleteLocalRemoteMessageCopy(conn.ID, message.ID); err != nil {
		fail(c, http.StatusInternalServerError, "failed to delete remote message")
		return
	}
	ok(c, gin.H{"freed": true})
}
