package httpapi

import (
	"errors"
	"net/http"
	"net/mail"
	"strings"
	"time"

	"jovemail/internal/mailhtml"
	"jovemail/internal/models"
	"jovemail/internal/publicmail"
	"jovemail/internal/quota"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

func (h *Handler) listPublicMail(c *gin.Context) {
	_, ownerID, allowed := h.requirePublicOwner(c)
	if !allowed {
		return
	}
	if !h.allowWalletRPS(c, walletRPSPlanePublic) {
		return
	}
	box, okBox := h.requireOwnedPublicMailboxQuery(c, ownerID)
	if !okBox {
		return
	}
	if _, err := h.fetchPublicMailbox(c, box); err != nil {
		return
	}
	summaries, err := h.listPublicMailboxSummaries(box.ID)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, gin.H{"items": summaries})
}

func (h *Handler) nextPublicMail(c *gin.Context) {
	_, ownerID, allowed := h.requirePublicOwner(c)
	if !allowed {
		return
	}
	if !h.allowWalletRPS(c, walletRPSPlanePublic) {
		return
	}
	box, okBox := h.requireOwnedPublicMailboxQuery(c, ownerID)
	if !okBox {
		return
	}
	if _, err := h.fetchPublicMailbox(c, box); err != nil {
		return
	}
	query := h.DB.Model(&models.Message{}).Where("public_mailbox_id = ? AND owner_id = ?", box.ID, ownerID)
	for attempt := 0; attempt < 5; attempt++ {
		var msg models.Message
		err := query.Session(&gorm.Session{}).Where("seen = ?", false).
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
		ok(c, gin.H{"has_email": true, "message": webMessageDetail(msg, attachments)})
		return
	}
	ok(c, gin.H{"has_email": false, "message": nil})
}

func (h *Handler) getPublicMailMessage(c *gin.Context) {
	_, ownerID, allowed := h.requirePublicOwner(c)
	if !allowed {
		return
	}
	if !h.allowWalletRPS(c, walletRPSPlanePublic) {
		return
	}
	var msg models.Message
	if err := h.DB.Where("id = ? AND owner_id = ? AND public_mailbox_id IS NOT NULL", c.Param("id"), ownerID).First(&msg).Error; err != nil {
		notFoundPublic(c)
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

func (h *Handler) requireOwnedPublicMailboxQuery(c *gin.Context, ownerID uint) (models.PublicMailbox, bool) {
	id, okID := parsePublicUint(c.Query("mailbox_id"))
	if !okID {
		notFoundPublic(c)
		return models.PublicMailbox{}, false
	}
	box, err := h.loadOwnedPublicMailbox(ownerID, id)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			notFoundPublic(c)
			return models.PublicMailbox{}, false
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return models.PublicMailbox{}, false
	}
	return box, true
}

func (h *Handler) fetchPublicMailbox(c *gin.Context, box models.PublicMailbox) ([]publicmail.RawMessage, error) {
	setting, err := h.loadPublicSourceSetting(box.SourceID)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		fail(c, http.StatusInternalServerError, err.Error())
		return nil, err
	}
	createdBox := h.createdBoxFrom(box)
	cred, err := h.credentialForPublicBox(box, setting)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return nil, err
	}
	adapter, err := h.publicAdapter(c, setting)
	if err != nil {
		h.recordPublicMailboxError(box.ID, err)
		failPublicSource(c, err)
		return nil, err
	}
	msgs, err := adapter.Fetch(c.Request.Context(), createdBox, cred)
	if err != nil {
		h.recordPublicMailboxError(box.ID, err)
		failPublicSource(c, err)
		return nil, err
	}
	_ = h.DB.Model(&models.PublicMailbox{}).Where("id = ?", box.ID).Update("last_error", "")
	if err := h.persistPublicMessages(c, box, msgs); err != nil {
		return nil, err
	}
	return msgs, nil
}

func (h *Handler) persistPublicMessages(c *gin.Context, box models.PublicMailbox, msgs []publicmail.RawMessage) error {
	ownerID := box.OwnerID
	expiresAt := time.Now().Add(10 * 365 * 24 * time.Hour)
	if box.ExpiresAt != nil {
		expiresAt = *box.ExpiresAt
	}
	for _, raw := range msgs {
		providerKey := strings.TrimSpace(raw.ProviderKey)
		if providerKey != "" {
			var existing int64
			if err := h.DB.Model(&models.Message{}).
				Where("public_mailbox_id = ? AND provider_message_key = ?", box.ID, providerKey).
				Count(&existing).Error; err != nil {
				fail(c, http.StatusInternalServerError, err.Error())
				return err
			}
			if existing > 0 {
				continue
			}
		}
		text := raw.Text
		html := mailhtml.Sanitize(raw.HTML)
		id := uuid.New().String()
		emlSize := int64(len(raw.Raw))
		// OccupiedOf 只在 key 非空时按 EML 计；闸前用占位 key 估 EML，避免 429 后再落孤儿 blob。
		occupiedKey := ""
		if emlSize > 0 {
			occupiedKey = "eml"
		}
		occupied := quota.OccupiedOf(occupiedKey, emlSize, text, html, 0)
		if err := quota.AllowWrite(h.DB, ownerID, occupied); err != nil {
			var exhausted *quota.ErrQuotaExhausted
			if errors.As(err, &exhausted) {
				failQuota(c, exhausted)
				return err
			}
			fail(c, http.StatusInternalServerError, err.Error())
			return err
		}
		rawKey := ""
		if emlSize > 0 && h.MailStore != nil {
			key, err := h.MailStore.StoreEML(id, raw.Raw)
			if err == nil {
				rawKey = key
			}
		}
		occupied = quota.OccupiedOf(rawKey, emlSize, text, html, 0)
		local, host := splitPublicAddress(box.Address)
		fromAddr, fromName := parsePublicFrom(raw.From)
		msg := models.Message{
			ID:                 id,
			Recipient:          box.Address,
			RecipientLocal:     local,
			RecipientDomain:    host,
			RootDomain:         host,
			OwnerID:            &ownerID,
			PublicMailboxID:    &box.ID,
			ProviderMessageKey: providerKey,
			FromAddress:        fromAddr,
			FromName:           fromName,
			Subject:            raw.Subject,
			TextContent:        text,
			HTMLContent:        html,
			RawStorageKey:      rawKey,
			OccupiedBytes:      occupied,
			OccupiedBytesReady: true,
			ExpiresAt:          expiresAt,
		}
		if err := h.DB.Create(&msg).Error; err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return err
		}
	}
	return nil
}

func parsePublicFrom(raw string) (address, name string) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", ""
	}
	parsed, err := mail.ParseAddress(raw)
	if err != nil {
		return raw, ""
	}
	return parsed.Address, parsed.Name
}

func (h *Handler) recordPublicMailboxError(id uint, err error) {
	if id == 0 || err == nil {
		return
	}
	_ = h.DB.Model(&models.PublicMailbox{}).Where("id = ?", id).Update("last_error", publicmail.PublicError(err))
}

func (h *Handler) listPublicMailboxSummaries(mailboxID uint) ([]messageSummary, error) {
	var messages []models.Message
	if err := h.DB.Where("public_mailbox_id = ?", mailboxID).Order("created_at desc").Find(&messages).Error; err != nil {
		return nil, err
	}
	return h.messageSummariesWithAttachmentCounts(messages)
}
