package httpapi

import (
	"archive/zip"
	"bytes"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"jovemail/internal/models"
	"jovemail/internal/remotesync"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

// requireRemoteActor accepts either a web session user or an API-key owner user.
// Global API keys (no owner) are rejected for remote mail.
func (h *Handler) requireRemoteActor(c *gin.Context) (*models.User, bool) {
	if user := currentUser(c); user != nil {
		return user, true
	}
	if user := currentAPIKeyUser(c); user != nil {
		return user, true
	}
	fail(c, http.StatusUnauthorized, "login or api key required")
	return nil, false
}

func (h *Handler) resolveRemoteConnectionForActor(c *gin.Context, user *models.User) (*models.RemoteConnection, *models.RemoteResolveResult, bool) {
	email := strings.TrimSpace(c.Query("email"))
	if email == "" {
		fail(c, http.StatusBadRequest, "email is required")
		return nil, nil, false
	}
	result, err := models.ResolveOwnedRemoteConnectionDetailed(h.DB, user.ID, email)
	if err != nil {
		if err == gorm.ErrRecordNotFound {
			fail(c, http.StatusNotFound, "remote connection not found for email/alias")
			return nil, nil, false
		}
		fail(c, http.StatusBadRequest, remotesync.PublicErrorMessage(err))
		return nil, nil, false
	}
	return result.Connection, result, true
}

// listRemoteMail is API-Key/session automation for live remote mail by email or local alias.
// It never uses first-party domain authorizeInbox.
func (h *Handler) listRemoteMail(c *gin.Context) {
	user, okAuth := h.requireRemoteActor(c)
	if !okAuth {
		return
	}
	if currentAPIKey(c) == nil && !h.consumeUserQuota(c) {
		return
	}
	connection, resolved, okConn := h.resolveRemoteConnectionForActor(c, user)
	if !okConn {
		return
	}
	top, _ := strconv.Atoi(c.Query("top"))
	if c.Query("top") == "" {
		top = 10 // closer to outlookEmail external/emails default usability
	}
	skip, _ := strconv.Atoi(c.Query("skip"))
	// Accept upstream-compatible query names.
	q := firstNonEmptyQuery(c, "q", "keyword")
	from := firstNonEmptyQuery(c, "from", "from_contains")
	subject := firstNonEmptyQuery(c, "subject", "subject_contains")
	result, err := h.newRemoteSyncRunner().ListLiveMessages(c.Request.Context(), connection.ID, user.ID, remotesync.LiveQuery{
		Folder:  c.Query("folder"),
		Q:       q,
		From:    from,
		Subject: subject,
		Skip:    skip,
		Top:     top,
	})
	if err != nil {
		fail(c, http.StatusBadRequest, remotesync.PublicErrorMessage(err))
		return
	}
	ok(c, gin.H{
		"connection_id":   connection.ID,
		"address":         connection.Address,
		"provider_kind":   connection.ProviderKind,
		"requested_email": resolved.RequestedEmail,
		"resolved_email":  resolved.ResolvedEmail,
		"fallback_used":   resolved.FallbackUsed,
		"matched_via":     resolved.MatchedVia,
		"folder":          result.Folder,
		"source":          result.Source,
		"messages":        result.Messages,
	})
}

// nextRemoteMail returns the first unread live message for the resolved connection.
func (h *Handler) nextRemoteMail(c *gin.Context) {
	user, okAuth := h.requireRemoteActor(c)
	if !okAuth {
		return
	}
	if currentAPIKey(c) == nil && !h.consumeUserQuota(c) {
		return
	}
	connection, resolved, okConn := h.resolveRemoteConnectionForActor(c, user)
	if !okConn {
		return
	}

	meta := gin.H{
		"connection_id":   connection.ID,
		"address":         connection.Address,
		"requested_email": resolved.RequestedEmail,
		"resolved_email":  resolved.ResolvedEmail,
		"fallback_used":   resolved.FallbackUsed,
		"matched_via":     resolved.MatchedVia,
	}

	// 优先 claim 本地已导入未读（CAS，对齐 first-party nextEmail）；失败再走 live。
	for attempt := 0; attempt < 5; attempt++ {
		var imported models.Message
		err := h.DB.Where("owner_id = ? AND remote_connection_id = ? AND seen = ?", user.ID, connection.ID, false).
			Order("created_at desc").First(&imported).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			break
		}
		if err != nil {
			fail(c, http.StatusInternalServerError, "failed to load imported message")
			return
		}
		result := h.DB.Model(&models.Message{}).
			Where("id = ? AND seen = ?", imported.ID, false).
			Update("seen", true)
		if result.Error != nil {
			fail(c, http.StatusInternalServerError, "failed to claim imported message")
			return
		}
		if result.RowsAffected == 0 {
			// 并发下已被其它请求 claim，重试取下一封未读。
			continue
		}
		imported.Seen = true
		meta["has_email"] = true
		meta["source"] = "imported"
		meta["message"] = webMessageDetail(imported)
		ok(c, meta)
		return
	}

	result, err := h.newRemoteSyncRunner().ListLiveMessages(c.Request.Context(), connection.ID, user.ID, remotesync.LiveQuery{
		Folder: c.Query("folder"),
		Top:    10,
	})
	if err != nil {
		fail(c, http.StatusBadRequest, remotesync.PublicErrorMessage(err))
		return
	}
	for _, msg := range result.Messages {
		if !msg.IsRead {
			meta["has_email"] = true
			meta["source"] = "live"
			meta["message"] = msg
			ok(c, meta)
			return
		}
	}
	meta["has_email"] = false
	meta["message"] = nil
	ok(c, meta)
}

// getRemoteMailMessage returns an imported remote message owned by the actor.
func (h *Handler) getRemoteMailMessage(c *gin.Context) {
	user, okAuth := h.requireRemoteActor(c)
	if !okAuth {
		return
	}
	if currentAPIKey(c) == nil && !h.consumeUserQuota(c) {
		return
	}
	var message models.Message
	if err := h.DB.Where("id = ? AND owner_id = ? AND remote_connection_id IS NOT NULL", c.Param("message_id"), user.ID).
		First(&message).Error; err != nil {
		fail(c, http.StatusNotFound, "remote message not found")
		return
	}
	ok(c, webMessageDetail(message))
}

// listRemoteMailAccounts lists owner remote connections for automation (no secrets).
// Comparable to outlookEmail GET /api/external/accounts.
func (h *Handler) listRemoteMailAccounts(c *gin.Context) {
	user, okAuth := h.requireRemoteActor(c)
	if !okAuth {
		return
	}
	if currentAPIKey(c) == nil && !h.consumeUserQuota(c) {
		return
	}
	query := h.DB.Where("owner_id = ?", user.ID).Preload("Tags")
	if family := strings.TrimSpace(c.Query("family")); family != "" {
		kinds := models.ProviderKindsForFamily(family)
		if len(kinds) == 0 {
			fail(c, http.StatusBadRequest, "unsupported provider family")
			return
		}
		query = query.Where("provider_kind IN ?", kinds)
	}
	var rows []models.RemoteConnection
	if err := query.Order("id desc").Find(&rows).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	out := make([]remoteConnectionDTO, 0, len(rows))
	for _, row := range rows {
		out = append(out, h.toRemoteConnectionDTO(row))
	}
	ok(c, gin.H{"accounts": out, "total": len(out)})
}

func firstNonEmptyQuery(c *gin.Context, names ...string) string {
	for _, name := range names {
		if v := strings.TrimSpace(c.Query(name)); v != "" {
			return v
		}
	}
	return ""
}

// --- Session live Graph extras (attachments / raw / mark-read) ---

func (h *Handler) listRemoteLiveAttachments(c *gin.Context) {
	connection, authorized := h.ownedRemoteConnection(c)
	if !authorized {
		return
	}
	items, err := h.newRemoteSyncRunner().ListLiveAttachments(c.Request.Context(), connection.ID, connection.OwnerID, c.Param("provider_message_id"))
	if err != nil {
		fail(c, http.StatusBadRequest, remotesync.PublicErrorMessage(err))
		return
	}
	ok(c, items)
}

func (h *Handler) downloadRemoteLiveAttachment(c *gin.Context) {
	connection, authorized := h.ownedRemoteConnection(c)
	if !authorized {
		return
	}
	data, contentType, filename, err := h.newRemoteSyncRunner().DownloadLiveAttachment(
		c.Request.Context(), connection.ID, connection.OwnerID, c.Param("provider_message_id"), c.Param("attachment_id"),
	)
	if err != nil {
		fail(c, http.StatusBadRequest, remotesync.PublicErrorMessage(err))
		return
	}
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	if filename == "" {
		filename = "attachment.bin"
	}
	setContentDispositionAttachment(c, filename)
	c.Data(http.StatusOK, contentType, data)
}

func (h *Handler) downloadRemoteLiveMIME(c *gin.Context) {
	connection, authorized := h.ownedRemoteConnection(c)
	if !authorized {
		return
	}
	data, err := h.newRemoteSyncRunner().DownloadLiveMIME(c.Request.Context(), connection.ID, connection.OwnerID, c.Param("provider_message_id"))
	if err != nil {
		fail(c, http.StatusBadRequest, remotesync.PublicErrorMessage(err))
		return
	}
	setContentDispositionAttachment(c, sanitizeDownloadFilename(c.Param("provider_message_id"))+".eml")
	c.Data(http.StatusOK, "message/rfc822", data)
}

func (h *Handler) markRemoteLiveMessageRead(c *gin.Context) {
	connection, authorized := h.ownedRemoteConnection(c)
	if !authorized {
		return
	}
	if err := h.newRemoteSyncRunner().MarkLiveMessageRead(c.Request.Context(), connection.ID, connection.OwnerID, c.Param("provider_message_id")); err != nil {
		fail(c, http.StatusBadRequest, remotesync.PublicErrorMessage(err))
		return
	}
	ok(c, gin.H{"provider_message_id": c.Param("provider_message_id"), "seen": true})
}

func (h *Handler) downloadRemoteMessageAttachmentsZip(c *gin.Context) {
	_, message, authorized := h.ownedRemoteMessage(c)
	if !authorized {
		return
	}
	if h.MailStore == nil {
		fail(c, http.StatusNotImplemented, "mail storage is not configured")
		return
	}
	var atts []models.MessageAttachment
	if err := h.DB.Where("message_id = ?", message.ID).Order("sequence asc").Find(&atts).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if len(atts) == 0 {
		fail(c, http.StatusNotFound, "no attachments stored")
		return
	}
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	added := 0
	for _, att := range atts {
		if strings.TrimSpace(att.StorageKey) == "" {
			continue
		}
		data, err := h.MailStore.Read(att.StorageKey)
		if err != nil {
			continue
		}
		name := att.Filename
		if name == "" {
			name = att.ID + ".bin"
		}
		w, err := zw.Create(sanitizeDownloadFilename(name))
		if err != nil {
			continue
		}
		if _, err := w.Write(data); err != nil {
			continue
		}
		added++
	}
	if err := zw.Close(); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if added == 0 {
		fail(c, http.StatusNotFound, "attachment content not stored")
		return
	}
	setContentDispositionAttachment(c, message.ID+"-attachments.zip")
	c.Data(http.StatusOK, "application/zip", buf.Bytes())
}
