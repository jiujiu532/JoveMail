package httpapi

import (
	"net/http"
	"strings"

	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
)

func (h *Handler) downloadEmailAttachment(c *gin.Context) {
	if h.MailStore == nil {
		fail(c, http.StatusNotImplemented, "mail storage is not configured")
		return
	}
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
	var att models.MessageAttachment
	if err := h.DB.Where("id = ? AND message_id = ?", c.Param("attachment_id"), msg.ID).First(&att).Error; err != nil {
		fail(c, http.StatusNotFound, "attachment not found")
		return
	}
	if strings.TrimSpace(att.StorageKey) == "" {
		fail(c, http.StatusNotFound, "attachment content not stored")
		return
	}
	data, err := h.MailStore.Read(att.StorageKey)
	if err != nil {
		fail(c, http.StatusInternalServerError, "failed to read attachment")
		return
	}
	filename := att.Filename
	if filename == "" {
		filename = "attachment.bin"
	}
	contentType := att.ContentType
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	setContentDispositionAttachment(c, filename)
	c.Data(http.StatusOK, contentType, data)
}

func (h *Handler) downloadEmailRaw(c *gin.Context) {
	if h.MailStore == nil {
		fail(c, http.StatusNotImplemented, "mail storage is not configured")
		return
	}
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
	if strings.TrimSpace(msg.RawStorageKey) == "" {
		fail(c, http.StatusNotFound, "raw eml not stored")
		return
	}
	data, err := h.MailStore.Read(msg.RawStorageKey)
	if err != nil {
		fail(c, http.StatusInternalServerError, "failed to read raw eml")
		return
	}
	setContentDispositionAttachment(c, msg.ID+".eml")
	c.Data(http.StatusOK, "message/rfc822", data)
}
