package httpapi

import (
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
		fail(c, http.StatusBadRequest, err.Error())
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
	skip, _ := strconv.Atoi(c.Query("skip"))
	result, err := h.newRemoteSyncRunner().ListLiveMessages(c.Request.Context(), connection.ID, user.ID, remotesync.LiveQuery{
		Folder:  c.Query("folder"),
		Q:       c.Query("q"),
		From:    c.Query("from"),
		Subject: c.Query("subject"),
		Skip:    skip,
		Top:     top,
	})
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	ok(c, gin.H{
		"connection_id":          connection.ID,
		"address":                connection.Address,
		"provider_kind":          connection.ProviderKind,
		"requested_email":        resolved.RequestedEmail,
		"resolved_email":         resolved.ResolvedEmail,
		"fallback_used":          resolved.FallbackUsed,
		"matched_via":            resolved.MatchedVia,
		"folder":                 result.Folder,
		"source":                 result.Source,
		"messages":               result.Messages,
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

	// Prefer local imported unread first (cheap); fall back to live inbox.
	var imported models.Message
	if err := h.DB.Where("owner_id = ? AND remote_connection_id = ? AND seen = ?", user.ID, connection.ID, false).
		Order("created_at desc").First(&imported).Error; err == nil {
		_ = h.DB.Model(&imported).Update("seen", true)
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
		fail(c, http.StatusBadRequest, err.Error())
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
