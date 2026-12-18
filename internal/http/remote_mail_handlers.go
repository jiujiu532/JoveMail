package httpapi

import (
	"archive/zip"
	"bytes"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/remotesync"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

// requireRemoteActor accepts either a web session user or an API-key owner user.
// Global API keys (no owner) are rejected for remote mail.
func (h *Handler) requireRemoteActor(c *gin.Context) (*models.User, bool) {
	if actor := h.currentActor(c); actor != nil && actor.User != nil {
		return actor.User, true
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
	result, access, err := models.ResolveAccessibleRemoteConnectionDetailed(h.DB, user.ID, email)
	if err != nil {
		if err == gorm.ErrRecordNotFound {
			fail(c, http.StatusNotFound, "remote connection not found for email/alias")
			return nil, nil, false
		}
		failRemoteRead(c, err)
		return nil, nil, false
	}
	if key := currentAPIKey(c); key != nil && !key.Scope.AllowsRemote(*result.Connection, access.Assignment) {
		fail(c, http.StatusNotFound, "remote connection not found for email/alias")
		return nil, nil, false
	}
	c.Set("remote_access_ctx", access)
	return result.Connection, result, true
}

func remoteAccessFromContext(c *gin.Context) *models.RemoteAccessContext {
	if v, ok := c.Get("remote_access_ctx"); ok {
		if access, ok := v.(*models.RemoteAccessContext); ok {
			return access
		}
	}
	return nil
}

func liveClaimGeneration(c *gin.Context) uint {
	if access := remoteAccessFromContext(c); access != nil {
		return access.LiveClaimGeneration()
	}
	return 0
}

// listRemoteMail is API-Key/session automation for live remote mail by email or local alias.
// It never uses first-party domain authorizeInbox.
func (h *Handler) listRemoteMail(c *gin.Context) {
	user, okAuth := h.requireRemoteActor(c)
	if !okAuth {
		return
	}
	if !h.allowWalletRPS(c, walletRPSPlaneAdvanced) {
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
		failRemoteRead(c, err)
		return
	}
	if !h.remoteGrantCurrent(c) {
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
	if !h.allowWalletRPS(c, walletRPSPlaneAdvanced) {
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
		err := models.ScopeAccessibleRemoteMessages(h.DB, remoteAccessFromContext(c)).
			Where("seen = ?", false).
			Order("created_at desc, id desc").First(&imported).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			break
		}
		if err != nil {
			fail(c, http.StatusInternalServerError, "failed to load imported message")
			return
		}
		if !remoteAccessFromContext(c).MessageVisible(imported) {
			fail(c, http.StatusNotFound, "remote message not found")
			return
		}
		result := models.ScopeAccessibleRemoteMessages(h.DB, remoteAccessFromContext(c)).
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
		if !h.remoteGrantCurrent(c) {
			return
		}
		ok(c, meta)
		return
	}

	runner := h.newRemoteSyncRunner()
	result, err := runner.ListLiveMessages(c.Request.Context(), connection.ID, user.ID, remotesync.LiveQuery{
		Folder: c.Query("folder"),
		Top:    10,
	})
	if err != nil {
		failRemoteRead(c, err)
		return
	}
	// live 分支：对每条未读尝试本地 claim（唯一插入 CAS）；冲突/未过期则试下一封。
	now := time.Now()
	for _, msg := range result.Messages {
		if msg.IsRead {
			continue
		}
		pid := strings.TrimSpace(msg.ProviderMessageID)
		if pid == "" {
			continue
		}
		if okClaim, claimErr := h.tryClaimRemoteLiveMail(connection.ID, user.ID, pid, now, liveClaimGeneration(c)); claimErr != nil {
			fail(c, http.StatusInternalServerError, "failed to claim live message")
			return
		} else if !okClaim {
			continue
		}
		// Graph 可选 best-effort mark-read；仅 self_bound managed owner。
		// 号池 assignee 仍可 claim/读取，但不能改变 provider 已读状态。失败不回滚 claim。
		if connection.ProviderKind == "microsoft_graph" {
			if access := remoteAccessFromContext(c); access != nil && access.CanManage() {
				if markErr := runner.MarkLiveMessageRead(c.Request.Context(), connection.ID, user.ID, pid); markErr != nil {
					remotesync.LogRemoteError("live_mark_read", connection.ID, markErr)
				}
			}
		}
		meta["has_email"] = true
		meta["source"] = "live"
		meta["message"] = msg
		if !h.remoteGrantCurrent(c) {
			return
		}
		ok(c, meta)
		return
	}
	meta["has_email"] = false
	meta["message"] = nil
	if !h.remoteGrantCurrent(c) {
		return
	}
	ok(c, meta)
}

// remoteLiveMailClaimTTL 控制 live claim 持有时长；过期后可重新交付。
const remoteLiveMailClaimTTL = 24 * time.Hour

// tryClaimRemoteLiveMail 用 (connection_id, provider_message_id, access_generation) 唯一插入做 CAS。
// 已存在未过期 claim → false；过期 claim 删除后重试插入。
func (h *Handler) tryClaimRemoteLiveMail(connectionID, ownerID uint, providerMessageID string, now time.Time, generation uint) (bool, error) {
	if h.DB == nil || strings.TrimSpace(providerMessageID) == "" {
		return false, nil
	}
	claim := models.RemoteLiveMailClaim{
		RemoteConnectionID: connectionID,
		ProviderMessageID:  providerMessageID,
		OwnerID:            ownerID,
		AccessGeneration:   generation,
		ClaimedAt:          now,
		ExpiresAt:          now.Add(remoteLiveMailClaimTTL),
	}
	err := h.DB.Create(&claim).Error
	if err == nil {
		return true, nil
	}
	if !isUniqueViolation(err) {
		return false, err
	}
	// 唯一冲突：若已过期则删除后重试；未过期则跳过。
	var existing models.RemoteLiveMailClaim
	findErr := h.DB.Where("remote_connection_id = ? AND provider_message_id = ? AND access_generation = ?", connectionID, providerMessageID, generation).
		First(&existing).Error
	if findErr != nil {
		if errors.Is(findErr, gorm.ErrRecordNotFound) {
			// 竞态下原行已消失，再试一次插入。
			retry := models.RemoteLiveMailClaim{
				RemoteConnectionID: connectionID,
				ProviderMessageID:  providerMessageID,
				OwnerID:            ownerID,
				AccessGeneration:   generation,
				ClaimedAt:          now,
				ExpiresAt:          now.Add(remoteLiveMailClaimTTL),
			}
			if err2 := h.DB.Create(&retry).Error; err2 == nil {
				return true, nil
			} else if isUniqueViolation(err2) {
				return false, nil
			} else {
				return false, err2
			}
		}
		return false, findErr
	}
	if !existing.ExpiresAt.Before(now) {
		return false, nil
	}
	if delErr := h.DB.Where("id = ? AND expires_at < ?", existing.ID, now).Delete(&models.RemoteLiveMailClaim{}).Error; delErr != nil {
		return false, delErr
	}
	retry := models.RemoteLiveMailClaim{
		RemoteConnectionID: connectionID,
		ProviderMessageID:  providerMessageID,
		OwnerID:            ownerID,
		AccessGeneration:   generation,
		ClaimedAt:          now,
		ExpiresAt:          now.Add(remoteLiveMailClaimTTL),
	}
	if err2 := h.DB.Create(&retry).Error; err2 == nil {
		return true, nil
	} else if isUniqueViolation(err2) {
		return false, nil
	} else {
		return false, err2
	}
}

// getRemoteMailMessage returns an imported remote message owned by the actor.
func (h *Handler) getRemoteMailMessage(c *gin.Context) {
	user, okAuth := h.requireRemoteActor(c)
	if !okAuth {
		return
	}
	if !h.allowWalletRPS(c, walletRPSPlaneAdvanced) {
		return
	}
	var message models.Message
	if err := h.DB.Where("id = ? AND remote_connection_id IS NOT NULL", c.Param("message_id")).
		First(&message).Error; err != nil {
		fail(c, http.StatusNotFound, "remote message not found")
		return
	}
	if message.RemoteConnectionID == nil {
		fail(c, http.StatusNotFound, "remote message not found")
		return
	}
	var conn models.RemoteConnection
	if err := h.DB.Where("id = ?", *message.RemoteConnectionID).First(&conn).Error; err != nil {
		fail(c, http.StatusNotFound, "remote message not found")
		return
	}
	access, err := models.AccessContextForConnection(h.DB, user.ID, &conn)
	key := currentAPIKey(c)
	if err != nil || !access.MessageVisible(message) || key != nil && !key.Scope.AllowsRemote(conn, access.Assignment) {
		fail(c, http.StatusNotFound, "remote message not found")
		return
	}
	c.Set("remote_access_ctx", access)
	if !h.remoteGrantCurrent(c) {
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
	query := models.ScopeAllAccessibleRemoteConnections(h.DB, user.ID).Preload("Tags")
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
		fail(c, http.StatusInternalServerError, "failed to list remote accounts")
		return
	}
	out := h.accessibleRemoteConnectionDTOs(rows, user.ID, currentAPIKey(c))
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
	items, err := h.newRemoteSyncRunner().ListLiveAttachments(c.Request.Context(), connection.ID, h.currentRemoteActorID(c), c.Param("provider_message_id"))
	if err != nil {
		failRemoteRead(c, err)
		return
	}
	if !h.remoteGrantCurrent(c) {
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
		c.Request.Context(), connection.ID, h.currentRemoteActorID(c), c.Param("provider_message_id"), c.Param("attachment_id"),
	)
	if err != nil {
		failRemoteRead(c, err)
		return
	}
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	if filename == "" {
		filename = "attachment.bin"
	}
	if !h.remoteGrantCurrent(c) {
		return
	}
	setContentDispositionAttachment(c, filename)
	c.Data(http.StatusOK, contentType, data)
}

func (h *Handler) downloadRemoteLiveMIME(c *gin.Context) {
	connection, authorized := h.ownedRemoteConnection(c)
	if !authorized {
		return
	}
	data, err := h.newRemoteSyncRunner().DownloadLiveMIME(c.Request.Context(), connection.ID, h.currentRemoteActorID(c), c.Param("provider_message_id"))
	if err != nil {
		failRemoteRead(c, err)
		return
	}
	if !h.remoteGrantCurrent(c) {
		return
	}
	setContentDispositionAttachment(c, sanitizeDownloadFilename(c.Param("provider_message_id"))+".eml")
	c.Data(http.StatusOK, "message/rfc822", data)
}

func (h *Handler) markRemoteLiveMessageRead(c *gin.Context) {
	access, authorized := h.lookupAccessibleRemoteAccess(c)
	if !authorized {
		return
	}
	if !access.CanManage() {
		fail(c, http.StatusForbidden, remotesync.PublicErrorMessage(remotesync.ErrProviderWriteForbidden))
		return
	}
	if err := h.newRemoteSyncRunner().MarkLiveMessageRead(c.Request.Context(), access.Connection.ID, h.currentRemoteActorID(c), c.Param("provider_message_id")); err != nil {
		failRemoteRead(c, err)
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
		fail(c, http.StatusInternalServerError, "failed to load attachment metadata")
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
		fail(c, http.StatusInternalServerError, "failed to prepare attachment archive")
		return
	}
	if added == 0 {
		fail(c, http.StatusNotFound, "attachment content not stored")
		return
	}
	if !h.remoteGrantCurrent(c) {
		return
	}
	setContentDispositionAttachment(c, message.ID+"-attachments.zip")
	c.Data(http.StatusOK, "application/zip", buf.Bytes())
}
