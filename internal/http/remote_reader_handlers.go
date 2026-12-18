package httpapi

import (
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"jovemail/internal/models"
	"jovemail/internal/remotesync"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type remoteAliasRequest struct {
	Aliases []string `json:"aliases"`
}

type remoteCredentialRequest struct {
	ClientID     string  `json:"client_id"`
	RefreshToken string  `json:"refresh_token"`
	Scopes       string  `json:"scopes"`
	Resource     string  `json:"resource"`
	ProxyURL     *string `json:"proxy_url"`
	ClearProxy   bool    `json:"clear_proxy"`
}

type remoteBulkReadRequest struct {
	MessageIDs []string `json:"message_ids"`
}

// loadOwnedRemoteConnectionByFamily 仅加载自绑 owner 可管理的连接。
func (h *Handler) loadOwnedRemoteConnectionByFamily(ownerID, id uint, family string) (*models.RemoteConnection, error) {
	access, err := models.LookupManagedRemoteConnection(h.DB, ownerID, id, family)
	if err != nil {
		return nil, err
	}
	return access.Connection, nil
}

func (h *Handler) lookupAccessibleRemoteAccess(c *gin.Context) (*models.RemoteAccessContext, bool) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return nil, false
	}
	family, okFamily := requireRemoteFamilyQuery(c)
	if !okFamily {
		return nil, false
	}
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil {
		fail(c, http.StatusBadRequest, "invalid connection id")
		return nil, false
	}
	access, err := models.LookupAccessibleRemoteConnection(h.DB, user.ID, uint(id), family)
	if err != nil {
		fail(c, http.StatusNotFound, "connection not found")
		return nil, false
	}
	c.Set("remote_access_ctx", access)
	return access, true
}

func (h *Handler) ownedRemoteConnection(c *gin.Context) (*models.RemoteConnection, bool) {
	access, ok := h.lookupAccessibleRemoteAccess(c)
	if !ok {
		return nil, false
	}
	return access.Connection, true
}

func (h *Handler) managedRemoteConnection(c *gin.Context) (*models.RemoteConnection, bool) {
	access, ok := h.lookupAccessibleRemoteAccess(c)
	if !ok {
		return nil, false
	}
	if !access.CanManage() {
		fail(c, http.StatusNotFound, "connection not found")
		return nil, false
	}
	return access.Connection, true
}

func (h *Handler) currentRemoteActorID(c *gin.Context) uint {
	if user := currentUser(c); user != nil {
		return user.ID
	}
	return 0
}

func (h *Handler) ownedRemoteMessage(c *gin.Context) (*models.RemoteConnection, *models.Message, bool) {
	access, ok := h.lookupAccessibleRemoteAccess(c)
	if !ok {
		return nil, nil, false
	}
	var message models.Message
	if err := models.ScopeAccessibleRemoteMessages(h.DB, access).Where("id = ?", c.Param("message_id")).First(&message).Error; err != nil {
		fail(c, http.StatusNotFound, "remote message not found")
		return nil, nil, false
	}
	if !access.MessageVisible(message) {
		fail(c, http.StatusNotFound, "remote message not found")
		return nil, nil, false
	}
	return access.Connection, &message, true
}

func (h *Handler) listRemoteMessages(c *gin.Context) {
	access, authorized := h.lookupAccessibleRemoteAccess(c)
	if !authorized {
		return
	}
	if !h.allowWalletRPS(c, walletRPSPlaneAdvanced) {
		return
	}
	query := models.ScopeAccessibleRemoteMessages(h.DB, access)
	if q := strings.TrimSpace(c.Query("q")); q != "" {
		like := "%" + strings.ToLower(q) + "%"
		query = query.Where("LOWER(subject) LIKE ? OR LOWER(from_address) LIKE ? OR LOWER(text_content) LIKE ?", like, like, like)
	}
	if from := strings.TrimSpace(c.Query("from")); from != "" {
		query = query.Where("LOWER(from_address) LIKE ?", "%"+strings.ToLower(from)+"%")
	}
	if subject := strings.TrimSpace(c.Query("subject")); subject != "" {
		query = query.Where("LOWER(subject) LIKE ?", "%"+strings.ToLower(subject)+"%")
	}

	page := parsePage(c.Query("page"))
	perPage := parseLimit(c.Query("per_page"), 20, 100)
	if c.Query("page") != "" || c.Query("per_page") != "" {
		var total int64
		if err := query.Session(&gorm.Session{}).Model(&models.Message{}).Count(&total).Error; err != nil {
			fail(c, http.StatusInternalServerError, "failed to list remote messages")
			return
		}
		totalPages := pageCount(total, perPage)
		if page > totalPages {
			page = totalPages
		}
		var messages []models.Message
		if err := query.Session(&gorm.Session{}).Order("created_at desc, id desc").Limit(perPage).Offset((page - 1) * perPage).Find(&messages).Error; err != nil {
			fail(c, http.StatusInternalServerError, "failed to list remote messages")
			return
		}
		if !h.remoteGrantCurrent(c) {
			return
		}
		ok(c, paginatedResponse[messageSummary]{
			Items:      messageSummaries(messages),
			Page:       page,
			PerPage:    perPage,
			Total:      total,
			TotalPages: totalPages,
		})
		return
	}

	var messages []models.Message
	if err := query.Order("created_at desc, id desc").Limit(100).Find(&messages).Error; err != nil {
		fail(c, http.StatusInternalServerError, "failed to list remote messages")
		return
	}
	if !h.remoteGrantCurrent(c) {
		return
	}
	ok(c, messageSummaries(messages))
}

func (h *Handler) listRemoteLiveMessages(c *gin.Context) {
	connection, authorized := h.ownedRemoteConnection(c)
	if !authorized {
		return
	}
	if !h.allowWalletRPS(c, walletRPSPlaneAdvanced) {
		return
	}
	top, _ := strconv.Atoi(c.Query("top"))
	skip, _ := strconv.Atoi(c.Query("skip"))
	result, err := h.newRemoteSyncRunner().ListLiveMessages(c.Request.Context(), connection.ID, h.currentRemoteActorID(c), remotesync.LiveQuery{
		Folder:  c.Query("folder"),
		Q:       c.Query("q"),
		From:    c.Query("from"),
		Subject: c.Query("subject"),
		Skip:    skip,
		Top:     top,
	})
	if err != nil {
		// Provider/runner detail stays off the wire; match remote-mail live paths.
		failRemoteRead(c, err)
		return
	}
	if !h.remoteGrantCurrent(c) {
		return
	}
	ok(c, result)
}

func (h *Handler) bulkMarkRemoteMessagesRead(c *gin.Context) {
	access, authorized := h.lookupAccessibleRemoteAccess(c)
	if !authorized {
		return
	}
	var req remoteBulkReadRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if len(req.MessageIDs) > models.RemoteBulkMaxItems {
		fail(c, http.StatusBadRequest, fmt.Sprintf("message_ids exceed max bulk size of %d", models.RemoteBulkMaxItems))
		return
	}
	ids := make([]string, 0, len(req.MessageIDs))
	seen := map[string]struct{}{}
	for _, id := range req.MessageIDs {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		ids = append(ids, id)
	}
	if len(ids) == 0 {
		fail(c, http.StatusBadRequest, "message_ids required")
		return
	}
	var changed []models.Message
	result := models.ScopeAccessibleRemoteMessages(h.DB, access).Model(&changed).
		Clauses(clause.Returning{Columns: []clause.Column{{Name: "id"}}}).Where("id IN ?", ids).
		Update("seen", true)
	if result.Error != nil {
		fail(c, http.StatusInternalServerError, "failed to update remote messages")
		return
	}
	succeeded := make(map[string]bool, len(changed))
	for _, msg := range changed {
		succeeded[msg.ID] = true
	}
	if !h.remoteGrantCurrent(c) {
		return
	}
	updated, failed := make([]string, 0, len(changed)), make([]string, 0)
	for _, id := range ids {
		if succeeded[id] {
			updated = append(updated, id)
		} else {
			failed = append(failed, id)
		}
	}
	ok(c, gin.H{"updated": result.RowsAffected, "updated_ids": updated, "failed_ids": failed})
}

func (h *Handler) getRemoteMessage(c *gin.Context) {
	_, message, authorized := h.ownedRemoteMessage(c)
	if !authorized {
		return
	}
	attachments, err := h.attachmentMetadataForMessage(message.ID)
	if err != nil {
		fail(c, http.StatusInternalServerError, "failed to load attachment metadata")
		return
	}
	if !h.remoteGrantCurrent(c) {
		return
	}
	ok(c, remoteCopyDetail(*message, attachments, h.MailStore != nil))
}

func (h *Handler) markRemoteMessageRead(c *gin.Context) {
	_, message, authorized := h.ownedRemoteMessage(c)
	if !authorized {
		return
	}
	updated := models.ScopeAccessibleRemoteMessages(h.DB, remoteAccessFromContext(c)).Where("id = ?", message.ID).Update("seen", true)
	if updated.Error != nil {
		fail(c, http.StatusInternalServerError, "failed to update message")
		return
	}
	if updated.RowsAffected != 1 {
		fail(c, http.StatusNotFound, "remote message not found")
		return
	}
	if !h.remoteGrantCurrent(c) {
		return
	}
	ok(c, gin.H{"id": message.ID, "seen": true})
}

func (h *Handler) deleteRemoteMessage(c *gin.Context) {
	access, authorized := h.lookupAccessibleRemoteAccess(c)
	if !authorized {
		return
	}
	connection := access.Connection
	// Pool assignees may read imported mail but must not delete (Q24=A: 我的高级 only).
	if !access.CanManage() {
		fail(c, http.StatusForbidden, remotesync.PublicErrorMessage(remotesync.ErrProviderWriteForbidden))
		return
	}
	var message models.Message
	if err := models.ScopeAccessibleRemoteMessages(h.DB, access).Where("id = ?", c.Param("message_id")).First(&message).Error; err != nil {
		fail(c, http.StatusNotFound, "remote message not found")
		return
	}
	if err := remotesync.UpsertMessageTombstone(h.DB, connection.ID, message.ProviderMessageKey); err != nil {
		fail(c, http.StatusInternalServerError, "failed to delete remote message")
		return
	}
	if err := h.deleteLocalRemoteMessageCopy(connection.ID, message.ID); err != nil {
		fail(c, http.StatusInternalServerError, "failed to delete remote message")
		return
	}
	ok(c, gin.H{"ok": true})
}

func (h *Handler) deleteLocalRemoteMessageCopy(connectionID uint, messageID string) error {
	var blobKeys []string
	if err := h.DB.Transaction(func(tx *gorm.DB) error {
		messageQuery := tx.Model(&models.Message{}).Where("id = ? AND remote_connection_id = ?", messageID, connectionID)
		keys, err := collectMessageStorageKeys(tx, messageQuery)
		if err != nil {
			return err
		}
		blobKeys = keys
		if err := deleteMessageDependentsForQuery(tx, messageQuery); err != nil {
			return err
		}
		return tx.Unscoped().Where("id = ? AND remote_connection_id = ?", messageID, connectionID).Delete(&models.Message{}).Error
	}); err != nil {
		return err
	}
	h.bestEffortDeleteMailBlobs(blobKeys)
	return nil
}

func (h *Handler) downloadRemoteMessageRaw(c *gin.Context) {
	_, message, authorized := h.ownedRemoteMessage(c)
	if !authorized {
		return
	}
	if h.MailStore == nil {
		fail(c, http.StatusNotImplemented, "mail storage is not configured")
		return
	}
	if strings.TrimSpace(message.RawStorageKey) == "" {
		fail(c, http.StatusNotFound, "raw eml not stored for this remote import")
		return
	}
	data, err := h.MailStore.Read(message.RawStorageKey)
	if err != nil {
		fail(c, http.StatusInternalServerError, "failed to read raw eml")
		return
	}
	if !h.remoteGrantCurrent(c) {
		return
	}
	setContentDispositionAttachment(c, message.ID+".eml")
	c.Data(http.StatusOK, "message/rfc822", data)
}

func (h *Handler) downloadRemoteMessageAttachment(c *gin.Context) {
	_, message, authorized := h.ownedRemoteMessage(c)
	if !authorized {
		return
	}
	if h.MailStore == nil {
		fail(c, http.StatusNotImplemented, "mail storage is not configured")
		return
	}
	var att models.MessageAttachment
	if err := h.DB.Where("id = ? AND message_id = ?", c.Param("attachment_id"), message.ID).First(&att).Error; err != nil {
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
	if !h.remoteGrantCurrent(c) {
		return
	}
	setContentDispositionAttachment(c, filename)
	c.Data(http.StatusOK, contentType, data)
}

func (h *Handler) listRemoteAliases(c *gin.Context) {
	// 别名属运营配置语义（与 PUT 同源）；号池 assignee 不允许枚举库存别名。
	connection, authorized := h.managedRemoteConnection(c)
	if !authorized {
		return
	}
	var aliases []models.RemoteAlias
	if err := h.DB.Where("remote_connection_id = ? AND owner_id = ?", connection.ID, connection.OwnerID).Order("normalized_address asc").Find(&aliases).Error; err != nil {
		fail(c, http.StatusInternalServerError, "failed to load remote aliases")
		return
	}
	ok(c, aliases)
}

func (h *Handler) replaceRemoteAliases(c *gin.Context) {
	connection, authorized := h.managedRemoteConnection(c)
	if !authorized {
		return
	}
	var req remoteAliasRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	aliases := make([]models.RemoteAlias, 0, len(req.Aliases))
	normalizedAddresses := make([]string, 0, len(req.Aliases))
	seen := make(map[string]struct{}, len(req.Aliases))
	for _, value := range req.Aliases {
		normalized, err := models.NormalizeRemoteAlias(value)
		if err != nil || normalized == strings.ToLower(connection.Address) {
			fail(c, http.StatusBadRequest, "invalid alias or primary address conflict")
			return
		}
		if _, duplicate := seen[normalized]; duplicate {
			fail(c, http.StatusBadRequest, "duplicate alias")
			return
		}
		seen[normalized] = struct{}{}
		normalizedAddresses = append(normalizedAddresses, normalized)
		aliases = append(aliases, models.RemoteAlias{RemoteConnectionID: connection.ID, OwnerID: connection.OwnerID, NormalizedAddress: normalized})
	}
	if err := h.DB.Transaction(func(tx *gorm.DB) error {
		// 空 aliases 清空场景跳过 IN Count，避免无意义查询。
		if len(normalizedAddresses) > 0 {
			var primaryCount int64
			// primary 冲突仅在同一 owner 内判定，与 owner 复合唯一一致。
			if err := tx.Model(&models.RemoteConnection{}).
				Where("owner_id = ? AND address IN ? AND id <> ?", connection.OwnerID, normalizedAddresses, connection.ID).
				Count(&primaryCount).Error; err != nil {
				return err
			}
			if primaryCount > 0 {
				return gorm.ErrDuplicatedKey
			}
		}
		if err := tx.Where("remote_connection_id = ?", connection.ID).Delete(&models.RemoteAlias{}).Error; err != nil {
			return err
		}
		if len(aliases) == 0 {
			return nil
		}
		return tx.Create(&aliases).Error
	}); err != nil {
		// 冲突 → 409；其它 DB 故障 → 500（不回传 DB 原文）。
		if errors.Is(err, gorm.ErrDuplicatedKey) || isUniqueViolation(err) {
			fail(c, http.StatusConflict, "alias conflicts with an existing remote identity")
			return
		}
		fail(c, http.StatusInternalServerError, "failed to update aliases")
		return
	}
	created(c, aliases)
}

func (h *Handler) updateRemoteCredentials(c *gin.Context) {
	connection, authorized := h.managedRemoteConnection(c)
	if !authorized {
		return
	}
	if models.RemoteProviderFamily(connection.ProviderKind) != models.RemoteFamilyOutlook {
		fail(c, http.StatusBadRequest, "credentials update is only available for Outlook connections")
		return
	}
	var req remoteCredentialRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if strings.TrimSpace(req.ClientID) == "" || strings.TrimSpace(req.RefreshToken) == "" {
		fail(c, http.StatusBadRequest, "client_id and refresh_token are required")
		return
	}
	secretCipher, err := h.sealSecret(req.RefreshToken)
	if err != nil {
		fail(c, http.StatusServiceUnavailable, "secret encryption is unavailable")
		return
	}
	connection.ClientID = strings.TrimSpace(req.ClientID)
	connection.SecretCipher = secretCipher
	connection.ScopesJSON = strings.TrimSpace(req.Scopes)
	connection.Resource = strings.TrimSpace(req.Resource)
	connection.Status = "initial"
	connection.LastError = ""
	if req.ClearProxy {
		connection.ProxyURLCipher = ""
	} else if req.ProxyURL != nil {
		sealedProxy, err := h.sealProxyURL(*req.ProxyURL)
		if err != nil {
			fail(c, http.StatusBadRequest, err.Error())
			return
		}
		connection.ProxyURLCipher = sealedProxy
	}
	if err := h.DB.Save(connection).Error; err != nil {
		fail(c, http.StatusInternalServerError, "failed to update remote connection")
		return
	}
	connection.SecretCipher = ""
	ok(c, h.toRemoteConnectionDTO(*connection))
}
