package httpapi

import (
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"jovemail/internal/config"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/remotesync"
	"jovemail/internal/secret"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type remoteGroupRequest struct {
	Name      string `json:"name"`
	Family    string `json:"family"`
	SortOrder int    `json:"sort_order"`
}

type remoteTagRequest struct {
	Name  string `json:"name"`
	Color string `json:"color"`
}

type remoteConnectionMetaRequest struct {
	DisplayName *string `json:"display_name"`
	Note        *string `json:"note"`
	GroupID     *uint   `json:"group_id"`
	ClearGroup  bool    `json:"clear_group"`
	TagIDs      []uint  `json:"tag_ids"`
	// ProxyURL sets or replaces the outbound proxy URL template (may include {mail}).
	// Empty string or ClearProxy removes the proxy (direct egress).
	ProxyURL   *string `json:"proxy_url"`
	ClearProxy bool    `json:"clear_proxy"`
}

type remoteBatchImportRequest struct {
	Connections []remoteConnectionRequest `json:"connections"`
}

type remoteBulkIDsRequest struct {
	ConnectionIDs []uint `json:"connection_ids"`
}

type remoteBulkMetaRequest struct {
	ConnectionIDs []uint `json:"connection_ids"`
	GroupID       *uint  `json:"group_id"`
	ClearGroup    bool   `json:"clear_group"`
	TagMode       string `json:"tag_mode"`
	TagIDs        []uint `json:"tag_ids"`
}

type remoteConnectionDTO struct {
	ID              uint                         `json:"id"`
	OwnerID         uint                         `json:"owner_id,omitempty"`
	AccessMode      string                       `json:"access_mode"`
	ProviderKind    string                       `json:"provider_kind"`
	Address         string                       `json:"address"`
	DisplayName     string                       `json:"display_name"`
	Note            string                       `json:"note,omitempty"`
	GroupID         *uint                        `json:"group_id,omitempty"`
	Status          string                       `json:"status"`
	SecretKind      string                       `json:"secret_kind,omitempty"`
	ScopesJSON      string                       `json:"scopes_json,omitempty"`
	ClientID        string                       `json:"client_id,omitempty"`
	Resource        string                       `json:"resource,omitempty"`
	LastSyncAt      any                          `json:"last_sync_at,omitempty"`
	LastError       string                       `json:"last_error,omitempty"`
	Tags            []models.RemoteConnectionTag `json:"tags,omitempty"`
	CreatedAt       any                          `json:"created_at"`
	UpdatedAt       any                          `json:"updated_at"`
	HasSecret       bool                         `json:"has_secret,omitempty"`
	ProxyURLSet     bool                         `json:"proxy_url_set,omitempty"`
	ProxyURLDisplay string                       `json:"proxy_url_display,omitempty"`
	ExpiresAt       *time.Time                   `json:"expires_at,omitempty"`
}

type remoteBatchItemResult struct {
	Index      int                  `json:"index"`
	Address    string               `json:"address"`
	Status     string               `json:"status"`
	Error      string               `json:"error,omitempty"`
	Connection *remoteConnectionDTO `json:"connection,omitempty"`
}

type remoteBulkItemResult struct {
	ConnectionID uint   `json:"connection_id"`
	Status       string `json:"status"`
	Error        string `json:"error,omitempty"`
	Imported     int    `json:"imported,omitempty"`
}

func (h *Handler) toRemoteConnectionDTO(row models.RemoteConnection) remoteConnectionDTO {
	accessMode := row.NormalizedAccessMode()
	dto := remoteConnectionDTO{
		ID:           row.ID,
		AccessMode:   accessMode,
		ProviderKind: row.ProviderKind,
		Address:      row.Address,
		DisplayName:  row.DisplayName,
		Status:       row.Status,
		LastSyncAt:   row.LastSyncAt,
		CreatedAt:    row.CreatedAt,
		UpdatedAt:    row.UpdatedAt,
	}
	// Pool assignees need mailbox metadata only. Never expose the inventory
	// owner or credential-related fields through an assigned connection DTO.
	if row.IsSelfBoundAccess() {
		dto.OwnerID = row.OwnerID
		dto.Note = row.Note
		// 存量行可能携带 2026-07-20 前的原始 provider 错误，读时统一净化。
		dto.LastError = remotesync.PublicErrorTextOf(row.LastError)
		dto.GroupID = row.GroupID
		dto.SecretKind = row.SecretKind
		dto.ScopesJSON = row.ScopesJSON
		dto.ClientID = row.ClientID
		dto.Resource = row.Resource
		dto.Tags = row.Tags
		dto.HasSecret = strings.TrimSpace(row.SecretCipher) != ""
		dto.ProxyURLSet = strings.TrimSpace(row.ProxyURLCipher) != ""
		if dto.ProxyURLSet {
			// Display is host-safe only; never return password or sealed cipher.
			dto.ProxyURLDisplay = remotesync.MaskProxyURL(h.openSecret(row.ProxyURLCipher))
		}
	}
	return dto
}

// 购箱回执和列表按同一字符串选箱。仅在输出时统一时区和数据库可保留的微秒精度。
func remoteLeaseExpiry(expiresAt *time.Time) *time.Time {
	if expiresAt == nil {
		return nil
	}
	expires := expiresAt.UTC().Truncate(time.Microsecond)
	return &expires
}

func (h *Handler) toRemoteConnectionDTOWithLease(row models.RemoteConnection, assignment *models.RemotePoolAssignment) remoteConnectionDTO {
	dto := h.toRemoteConnectionDTO(row)
	if assignment != nil && row.IsPoolAccess() {
		dto.ExpiresAt = remoteLeaseExpiry(assignment.ExpiresAt)
	}
	return dto
}

// 连接查询和租约回读之间可能发生交接，两个列表入口都要复核当前承租人及代际。
func (h *Handler) accessibleRemoteConnectionDTOs(rows []models.RemoteConnection, userID uint, key *models.APIKey) []remoteConnectionDTO {
	assignments := loadActiveAssignmentsByConnection(h.DB, rows)
	out := make([]remoteConnectionDTO, 0, len(rows))
	for _, row := range rows {
		a := assignments[row.ID]
		if row.IsPoolAccess() && (a == nil || a.UserID != userID || !a.Matches(row) || !a.IsActive()) {
			continue
		}
		if key != nil && !key.Scope.AllowsRemote(row, a) {
			continue
		}
		out = append(out, h.toRemoteConnectionDTOWithLease(row, a))
	}
	return out
}

func requireRemoteFamilyQuery(c *gin.Context) (string, bool) {
	family := strings.TrimSpace(c.Query("family"))
	if !models.IsManagedRemoteFamily(family) {
		fail(c, http.StatusBadRequest, "family must be gmail or outlook")
		return "", false
	}
	return family, true
}

func (h *Handler) listRemoteGroups(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	family, okFamily := requireRemoteFamilyQuery(c)
	if !okFamily {
		return
	}
	var rows []models.RemoteConnectionGroup
	if err := h.DB.Where("owner_id = ? AND family = ?", user.ID, family).Order("sort_order asc, id asc").Find(&rows).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, rows)
}

func (h *Handler) createRemoteGroup(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var req remoteGroupRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	family := strings.TrimSpace(req.Family)
	if family == "" {
		family = strings.TrimSpace(c.Query("family"))
	}
	if !models.IsManagedRemoteFamily(family) {
		fail(c, http.StatusBadRequest, "family must be gmail or outlook")
		return
	}
	name := models.NormalizeRemoteGroupName(req.Name)
	if name == "" {
		fail(c, http.StatusBadRequest, "name is required")
		return
	}
	row := models.RemoteConnectionGroup{OwnerID: user.ID, Family: family, Name: name, SortOrder: req.SortOrder}
	if err := h.DB.Create(&row).Error; err != nil {
		if isUniqueViolation(err) {
			fail(c, http.StatusConflict, "group name already exists")
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	created(c, row)
}

func (h *Handler) patchRemoteGroup(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil {
		fail(c, http.StatusBadRequest, "invalid id")
		return
	}
	var row models.RemoteConnectionGroup
	if err := h.DB.Where("id = ? AND owner_id = ?", id, user.ID).First(&row).Error; err != nil {
		fail(c, http.StatusNotFound, "group not found")
		return
	}
	var req remoteGroupRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	if name := models.NormalizeRemoteGroupName(req.Name); name != "" {
		row.Name = name
	}
	row.SortOrder = req.SortOrder
	if err := h.DB.Save(&row).Error; err != nil {
		if isUniqueViolation(err) {
			fail(c, http.StatusConflict, "group name already exists")
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, row)
}

func (h *Handler) deleteRemoteGroup(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil {
		fail(c, http.StatusBadRequest, "invalid id")
		return
	}
	var row models.RemoteConnectionGroup
	if err := h.DB.Where("id = ? AND owner_id = ?", id, user.ID).First(&row).Error; err != nil {
		fail(c, http.StatusNotFound, "group not found")
		return
	}
	if err := h.DB.Transaction(func(tx *gorm.DB) error {
		if err := tx.Model(&models.RemoteConnection{}).Where("owner_id = ? AND group_id = ?", user.ID, row.ID).Update("group_id", nil).Error; err != nil {
			return err
		}
		return tx.Delete(&row).Error
	}); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, gin.H{"ok": true})
}

func (h *Handler) listRemoteTags(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var rows []models.RemoteConnectionTag
	if err := h.DB.Where("owner_id = ?", user.ID).Order("name asc").Find(&rows).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, rows)
}

func (h *Handler) createRemoteTag(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var req remoteTagRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	name := models.NormalizeRemoteTagName(req.Name)
	if name == "" {
		fail(c, http.StatusBadRequest, "name is required")
		return
	}
	row := models.RemoteConnectionTag{OwnerID: user.ID, Name: name, Color: strings.TrimSpace(req.Color)}
	if err := h.DB.Create(&row).Error; err != nil {
		if isUniqueViolation(err) {
			fail(c, http.StatusConflict, "tag name already exists")
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	created(c, row)
}

func (h *Handler) deleteRemoteTag(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil {
		fail(c, http.StatusBadRequest, "invalid id")
		return
	}
	var row models.RemoteConnectionTag
	if err := h.DB.Where("id = ? AND owner_id = ?", id, user.ID).First(&row).Error; err != nil {
		fail(c, http.StatusNotFound, "tag not found")
		return
	}
	if err := h.DB.Transaction(func(tx *gorm.DB) error {
		if err := tx.Where("remote_connection_tag_id = ?", row.ID).Delete(&models.RemoteConnectionTagJoin{}).Error; err != nil {
			return err
		}
		return tx.Delete(&row).Error
	}); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, gin.H{"ok": true})
}

func (h *Handler) patchRemoteConnectionMeta(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	connection, authorized := h.managedRemoteConnection(c)
	if !authorized {
		return
	}
	var req remoteConnectionMetaRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if req.DisplayName != nil {
		connection.DisplayName = strings.TrimSpace(*req.DisplayName)
	}
	if req.Note != nil {
		connection.Note = models.ClampRemoteNote(*req.Note)
	}
	if req.ClearGroup {
		connection.GroupID = nil
	} else if req.GroupID != nil {
		if err := h.validateConnectionGroup(user.ID, *req.GroupID, connection.ProviderKind); err != nil {
			fail(c, http.StatusBadRequest, remotePublicWriteError(err, "invalid group"))
			return
		}
		connection.GroupID = req.GroupID
	}
	if req.ClearProxy {
		connection.ProxyURLCipher = ""
	} else if req.ProxyURL != nil {
		sealed, err := h.sealProxyURL(*req.ProxyURL)
		if err != nil {
			fail(c, http.StatusBadRequest, remotePublicWriteError(err, "invalid proxy_url"))
			return
		}
		connection.ProxyURLCipher = sealed
	}
	if err := h.DB.Transaction(func(tx *gorm.DB) error {
		if err := tx.Save(connection).Error; err != nil {
			return err
		}
		if req.TagIDs != nil {
			return h.replaceConnectionTags(tx, user.ID, connection.ID, req.TagIDs)
		}
		return nil
	}); err != nil {
		fail(c, http.StatusBadRequest, remotePublicWriteError(err, "failed to update remote connection"))
		return
	}
	_ = h.DB.Preload("Tags").First(connection, connection.ID)
	ok(c, h.toRemoteConnectionDTO(*connection))
}

func (h *Handler) batchImportRemoteConnections(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	family, okFamily := requireRemoteFamilyQuery(c)
	if !okFamily {
		return
	}
	if !h.requireRemoteFamilyBindEnabled(c, family) {
		return
	}
	var req remoteBatchImportRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if len(req.Connections) == 0 {
		fail(c, http.StatusBadRequest, "connections required")
		return
	}
	if len(req.Connections) > models.RemoteBatchMaxItems {
		fail(c, http.StatusBadRequest, fmt.Sprintf("connections exceed max batch size of %d", models.RemoteBatchMaxItems))
		return
	}
	seenAddresses := make(map[string]int, len(req.Connections))
	// 批量内额度口径：预解析一次剩余量，随本批次新建递减。
	connLimit, connRemaining := int64(0), int64(-1)
	if !quota.IsRoot(user) {
		eff, err := quota.ResolveDimension(h.DB, user.ID, quota.DimRemoteConnections)
		if err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		connLimit, connRemaining = eff.Limit, eff.Remaining
	}
	createdInBatch := int64(0)
	results := make([]remoteBatchItemResult, 0, len(req.Connections))
	for index, item := range req.Connections {
		result := remoteBatchItemResult{Index: index, Address: strings.ToLower(strings.TrimSpace(item.Address))}
		if result.Address != "" {
			if first, exists := seenAddresses[result.Address]; exists {
				result.Status = "invalid"
				result.Error = fmt.Sprintf("duplicate address in batch (first at index %d)", first)
				results = append(results, result)
				continue
			}
			seenAddresses[result.Address] = index
		}
		if connLimit > 0 && createdInBatch >= connRemaining {
			result.Status = "error"
			result.Error = "远程邮箱连接数已达当前套餐上限"
			results = append(results, result)
			continue
		}
		row, err := h.createRemoteConnectionRow(user.ID, family, item)
		if err != nil {
			result.Status = "invalid"
			result.Error = remotePublicWriteError(err, "failed to create remote connection")
			results = append(results, result)
			continue
		}
		createdInBatch++
		result.Status = "created"
		dto := h.toRemoteConnectionDTO(*row)
		result.Connection = &dto
		results = append(results, result)
	}
	created(c, gin.H{"results": results})
}

func (h *Handler) bulkSyncRemoteConnections(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	family, okFamily := requireRemoteFamilyQuery(c)
	if !okFamily {
		return
	}
	var req remoteBulkIDsRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	if len(req.ConnectionIDs) == 0 {
		fail(c, http.StatusBadRequest, "connection_ids required")
		return
	}
	if len(req.ConnectionIDs) > models.RemoteBulkMaxItems {
		fail(c, http.StatusBadRequest, fmt.Sprintf("connection_ids exceed max bulk size of %d", models.RemoteBulkMaxItems))
		return
	}
	ids := uniqueUints(req.ConnectionIDs, 0)
	if len(ids) == 0 {
		fail(c, http.StatusBadRequest, "connection_ids required")
		return
	}
	runner := h.newRemoteSyncRunner()
	sem := make(chan struct{}, models.RemoteBulkSyncConcurrency)
	var wait sync.WaitGroup
	results := make([]remoteBulkItemResult, len(ids))
	for i, id := range ids {
		wait.Add(1)
		go func(index int, connectionID uint) {
			defer wait.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			item := remoteBulkItemResult{ConnectionID: connectionID}
			access, err := models.LookupManagedRemoteConnection(h.DB, user.ID, connectionID, family)
			if err != nil {
				item.Status = "not_found"
				item.Error = "connection not found for owner and family"
				results[index] = item
				return
			}
			syncResult, err := runner.SyncConnection(c.Request.Context(), access.Connection.ID, user.ID)
			item.Status = syncResult.Status
			item.Imported = syncResult.Imported
			if err != nil {
				if item.Status == "" {
					item.Status = "error"
				}
				item.Error = remotesync.PublicErrorMessage(err)
			} else if !syncResult.Complete {
				item.Status = syncResult.StoppedReason
			}
			results[index] = item
		}(i, id)
	}
	wait.Wait()
	ok(c, gin.H{"results": results})
}

func (h *Handler) bulkDeleteRemoteConnections(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	family, okFamily := requireRemoteFamilyQuery(c)
	if !okFamily {
		return
	}
	var req remoteBulkIDsRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	if len(req.ConnectionIDs) == 0 {
		fail(c, http.StatusBadRequest, "connection_ids required")
		return
	}
	if len(req.ConnectionIDs) > models.RemoteBulkMaxItems {
		fail(c, http.StatusBadRequest, fmt.Sprintf("connection_ids exceed max bulk size of %d", models.RemoteBulkMaxItems))
		return
	}
	ids := uniqueUints(req.ConnectionIDs, 0)
	if len(ids) == 0 {
		fail(c, http.StatusBadRequest, "connection_ids required")
		return
	}
	results := make([]remoteBulkItemResult, 0, len(ids))
	for _, id := range ids {
		item := remoteBulkItemResult{ConnectionID: id}
		access, err := models.LookupManagedRemoteConnection(h.DB, user.ID, id, family)
		if err != nil {
			item.Status = "not_found"
			item.Error = "connection not found for owner and family"
			results = append(results, item)
			continue
		}
		if err := h.deleteOwnedRemoteConnection(user.ID, access.Connection); err != nil {
			item.Status = "error"
			item.Error = "failed to delete connection"
			results = append(results, item)
			continue
		}
		item.Status = "deleted"
		results = append(results, item)
	}
	ok(c, gin.H{"results": results})
}

// bulkPatchRemoteConnectionMeta 批量更新选中自绑远程连接的分组与标签，严格按 owner+family 过滤并排除号池。
func (h *Handler) bulkPatchRemoteConnectionMeta(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	family, okFamily := requireRemoteFamilyQuery(c)
	if !okFamily {
		return
	}
	var req remoteBulkMetaRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if len(req.ConnectionIDs) == 0 {
		fail(c, http.StatusBadRequest, "connection_ids required")
		return
	}
	if len(req.ConnectionIDs) > models.RemoteBulkMaxItems {
		fail(c, http.StatusBadRequest, fmt.Sprintf("connection_ids exceed max bulk size of %d", models.RemoteBulkMaxItems))
		return
	}
	ids := uniqueUints(req.ConnectionIDs, 0)
	if len(ids) == 0 {
		fail(c, http.StatusBadRequest, "connection_ids required")
		return
	}
	tagMode := strings.TrimSpace(req.TagMode)
	switch tagMode {
	case "", "keep":
		tagMode = "keep"
	case "add", "replace", "remove":
	default:
		fail(c, http.StatusBadRequest, "tag_mode must be keep, add, replace, or remove")
		return
	}
	if !req.ClearGroup && req.GroupID != nil {
		var group models.RemoteConnectionGroup
		if err := h.DB.Where("id = ? AND owner_id = ?", *req.GroupID, user.ID).First(&group).Error; err != nil {
			fail(c, http.StatusBadRequest, "group not found")
			return
		}
		if group.Family != family {
			fail(c, http.StatusBadRequest, "group family does not match provider")
			return
		}
	}
	var tagIDs []uint
	if tagMode != "keep" && len(req.TagIDs) > 0 {
		for _, tagID := range req.TagIDs {
			if tagID == 0 {
				fail(c, http.StatusBadRequest, "one or more tags not found")
				return
			}
		}
		tagIDs = uniqueUints(req.TagIDs, 100)
		var count int64
		if err := h.DB.Model(&models.RemoteConnectionTag{}).Where("owner_id = ? AND id IN ?", user.ID, tagIDs).Count(&count).Error; err != nil {
			fail(c, http.StatusInternalServerError, "failed to validate tags")
			return
		}
		if int(count) != len(tagIDs) {
			fail(c, http.StatusBadRequest, "one or more tags not found")
			return
		}
	}

	results := make([]remoteBulkItemResult, 0, len(ids))
	for _, id := range ids {
		item := remoteBulkItemResult{ConnectionID: id}
		access, err := models.LookupManagedRemoteConnection(h.DB, user.ID, id, family)
		if err != nil {
			item.Status = "not_found"
			item.Error = "connection not found for owner and family"
			results = append(results, item)
			continue
		}
		if err := h.DB.Transaction(func(tx *gorm.DB) error {
			if req.ClearGroup {
				if err := tx.Model(&models.RemoteConnection{}).
					Where("id = ? AND owner_id = ?", access.Connection.ID, user.ID).
					Update("group_id", nil).Error; err != nil {
					return err
				}
			} else if req.GroupID != nil {
				if err := tx.Model(&models.RemoteConnection{}).
					Where("id = ? AND owner_id = ?", access.Connection.ID, user.ID).
					Update("group_id", *req.GroupID).Error; err != nil {
					return err
				}
			}
			switch tagMode {
			case "replace":
				return h.replaceConnectionTags(tx, user.ID, access.Connection.ID, tagIDs)
			case "add":
				if len(tagIDs) == 0 {
					return nil
				}
				joins := make([]models.RemoteConnectionTagJoin, 0, len(tagIDs))
				for _, tagID := range tagIDs {
					joins = append(joins, models.RemoteConnectionTagJoin{
						RemoteConnectionID:    access.Connection.ID,
						RemoteConnectionTagID: tagID,
					})
				}
				return tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&joins).Error
			case "remove":
				if len(tagIDs) == 0 {
					return nil
				}
				return tx.Where("remote_connection_id = ? AND remote_connection_tag_id IN ?", access.Connection.ID, tagIDs).
					Delete(&models.RemoteConnectionTagJoin{}).Error
			default:
				return nil
			}
		}); err != nil {
			item.Status = "error"
			item.Error = remotePublicWriteError(err, "failed to update remote connection")
			results = append(results, item)
			continue
		}
		item.Status = "updated"
		results = append(results, item)
	}
	ok(c, gin.H{"results": results})
}

// remoteClientError 表示可安全透出给客户端的校验/冲突错误；底层 DB/驱动错误不会包装为此类型。
type remoteClientError struct {
	message string
}

func (e remoteClientError) Error() string {
	return e.message
}

func remotePublicWriteError(err error, fallback string) string {
	var clientErr remoteClientError
	if errors.As(err, &clientErr) && strings.TrimSpace(clientErr.message) != "" {
		return clientErr.message
	}
	return fallback
}

func (h *Handler) defaultMicrosoftOAuthClientID() string {
	id := strings.TrimSpace(h.Config.MicrosoftOAuthClientID)
	if id == "" {
		return config.DefaultMicrosoftOAuthClientID
	}
	return id
}

func (h *Handler) createRemoteConnectionRow(ownerID uint, family string, req remoteConnectionRequest) (*models.RemoteConnection, error) {
	kind := strings.TrimSpace(req.ProviderKind)
	address := strings.ToLower(strings.TrimSpace(req.Address))
	secretValue := strings.TrimSpace(req.Secret)
	if kind == "" || address == "" || secretValue == "" {
		return nil, remoteClientError{message: "provider_kind, address and secret are required"}
	}
	if !models.IsRemoteProviderKind(kind) {
		return nil, remoteClientError{message: "unsupported provider_kind"}
	}
	if family != "" && models.RemoteProviderFamily(kind) != family {
		return nil, remoteClientError{message: "provider_kind does not belong to requested family"}
	}
	clientID := strings.TrimSpace(req.ClientID)
	if kind == "microsoft_graph" || kind == "microsoft_imap" {
		// Empty client_id on new Outlook connections uses the configured default App ID.
		// Existing RemoteConnection.ClientID is never rewritten by this path.
		if clientID == "" {
			clientID = h.defaultMicrosoftOAuthClientID()
		}
	}
	secretKind := strings.TrimSpace(req.SecretKind)
	if secretKind == "" {
		if kind == "microsoft_graph" || kind == "microsoft_imap" {
			secretKind = "oauth_refresh" //nolint:gosec // G101: 凭据类型枚举值，非硬编码密钥
		} else {
			secretKind = "app_password"
		}
	}
	secretCipher, err := h.sealSecret(secretValue)
	if err != nil {
		return nil, remoteClientError{message: "secret encryption is unavailable"}
	}
	proxyCipher, err := h.sealProxyURL(req.ProxyURL)
	if err != nil {
		return nil, err
	}
	row := models.RemoteConnection{
		OwnerID:        ownerID,
		AccessMode:     models.RemoteAccessModeSelfBound,
		ProviderKind:   kind,
		Address:        address,
		DisplayName:    strings.TrimSpace(req.DisplayName),
		Note:           models.ClampRemoteNote(req.Note),
		Status:         "initial",
		SecretCipher:   secretCipher,
		SecretKind:     secretKind,
		ScopesJSON:     strings.TrimSpace(req.Scopes),
		ClientID:       clientID,
		Resource:       strings.TrimSpace(req.Resource),
		ProxyURLCipher: proxyCipher,
	}
	if req.GroupID != nil {
		if err := h.validateConnectionGroup(ownerID, *req.GroupID, kind); err != nil {
			return nil, err
		}
		row.GroupID = req.GroupID
	}
	if err := h.DB.Transaction(func(tx *gorm.DB) error {
		if err := tx.Create(&row).Error; err != nil {
			if isUniqueViolation(err) {
				return remoteClientError{message: "connection address already exists for owner"}
			}
			return err
		}
		if len(req.TagIDs) > 0 {
			return h.replaceConnectionTags(tx, ownerID, row.ID, req.TagIDs)
		}
		return nil
	}); err != nil {
		return nil, err
	}
	_ = h.DB.Preload("Tags").First(&row, row.ID)
	row.SecretCipher = ""
	return &row, nil
}

// sealProxyURL validates and seals an outbound proxy URL template.
// Empty input clears the proxy (returns empty cipher).
func (h *Handler) sealProxyURL(plain string) (string, error) {
	plain = strings.TrimSpace(plain)
	if plain == "" {
		return "", nil
	}
	// Validate template with a placeholder address so {mail} is accepted.
	if _, err := remotesync.ExpandProxyURL(plain, "user@example.com"); err != nil {
		return "", remoteClientError{message: "invalid proxy_url"}
	}
	sealed, err := h.sealSecret(plain)
	if err != nil {
		return "", remoteClientError{message: "secret encryption is unavailable"}
	}
	return sealed, nil
}

func (h *Handler) validateConnectionGroup(ownerID, groupID uint, providerKind string) error {
	var group models.RemoteConnectionGroup
	if err := h.DB.Where("id = ? AND owner_id = ?", groupID, ownerID).First(&group).Error; err != nil {
		return remoteClientError{message: "group not found"}
	}
	if group.Family != models.RemoteProviderFamily(providerKind) {
		return remoteClientError{message: "group family does not match provider"}
	}
	return nil
}

func (h *Handler) replaceConnectionTags(tx *gorm.DB, ownerID, connectionID uint, tagIDs []uint) error {
	ids := uniqueUints(tagIDs, 100)
	if err := tx.Where("remote_connection_id = ?", connectionID).Delete(&models.RemoteConnectionTagJoin{}).Error; err != nil {
		return err
	}
	if len(ids) == 0 {
		return nil
	}
	var count int64
	if err := tx.Model(&models.RemoteConnectionTag{}).Where("owner_id = ? AND id IN ?", ownerID, ids).Count(&count).Error; err != nil {
		return err
	}
	if int(count) != len(ids) {
		return remoteClientError{message: "one or more tags not found"}
	}
	joins := make([]models.RemoteConnectionTagJoin, 0, len(ids))
	for _, tagID := range ids {
		joins = append(joins, models.RemoteConnectionTagJoin{RemoteConnectionID: connectionID, RemoteConnectionTagID: tagID})
	}
	return tx.Create(&joins).Error
}

// deleteOwnedRemoteConnectionInTx 在调用方事务内清理单个远程连接及其消息/别名/标签关联，
// 返回待物理删除的 blob keys；不 commit、不删磁盘。
func (h *Handler) deleteOwnedRemoteConnectionInTx(tx *gorm.DB, ownerID uint, connection *models.RemoteConnection) ([]string, error) {
	// 该连接归属的远程导入消息。
	ownedQuery := tx.Model(&models.Message{}).Where("owner_id = ? AND remote_connection_id = ?", ownerID, connection.ID)
	// 兼容 remote_connection_id 落地前按 headers 中 provider id 标记的遗留导入。
	legacyGraph := fmt.Sprintf("%%graph:%d:%%", connection.ID)
	legacyIMAP := fmt.Sprintf("%%imap:%d:%%", connection.ID)
	legacyQuery := tx.Model(&models.Message{}).Where(
		"owner_id = ? AND recipient = ? AND remote_connection_id IS NULL AND (headers_json LIKE ? OR headers_json LIKE ?)",
		ownerID, connection.Address, legacyGraph, legacyIMAP,
	)
	// 硬约束：先收集 blob key，再删 dependents / message 行；物理删必须在 commit 之后。
	ownedKeys, err := collectMessageStorageKeys(tx, ownedQuery)
	if err != nil {
		return nil, err
	}
	legacyKeys, err := collectMessageStorageKeys(tx, legacyQuery)
	if err != nil {
		return nil, err
	}
	blobKeys := append(ownedKeys, legacyKeys...)
	if err := deleteMessageDependentsForQuery(tx, ownedQuery); err != nil {
		return nil, err
	}
	if err := deleteMessageDependentsForQuery(tx, legacyQuery); err != nil {
		return nil, err
	}
	if err := ownedQuery.Unscoped().Delete(&models.Message{}).Error; err != nil {
		return nil, err
	}
	if err := legacyQuery.Unscoped().Delete(&models.Message{}).Error; err != nil {
		return nil, err
	}
	if err := deleteShareLinksForRemoteConnection(tx, connection.ID); err != nil {
		return nil, err
	}
	if err := tx.Where("remote_connection_id = ?", connection.ID).Delete(&models.RemoteAlias{}).Error; err != nil {
		return nil, err
	}
	if err := tx.Where("remote_connection_id = ?", connection.ID).Delete(&models.RemoteConnectionTagJoin{}).Error; err != nil {
		return nil, err
	}
	if err := tx.Delete(connection).Error; err != nil {
		return nil, err
	}
	return blobKeys, nil
}

func (h *Handler) deleteOwnedRemoteConnection(ownerID uint, connection *models.RemoteConnection) error {
	var blobKeys []string
	if err := h.DB.Transaction(func(tx *gorm.DB) error {
		keys, err := h.deleteOwnedRemoteConnectionInTx(tx, ownerID, connection)
		if err != nil {
			return err
		}
		blobKeys = keys
		return nil
	}); err != nil {
		return err
	}
	h.bestEffortDeleteMailBlobs(blobKeys)
	return nil
}

func deleteShareLinksForRemoteConnection(tx *gorm.DB, connectionID uint) error {
	shareLinks := tx.Model(&models.ShareLink{}).Where(
		"resource_type = ? AND remote_connection_id = ?",
		models.ShareResourceTypeRemoteConnection, connectionID,
	)
	if err := tx.Where("share_link_id IN (?)", shareLinks.Select("id")).Delete(&models.ShareLinkAccessLog{}).Error; err != nil {
		return err
	}
	return shareLinks.Unscoped().Delete(&models.ShareLink{}).Error
}

func (h *Handler) newRemoteSyncRunner() *remotesync.Runner {
	runner := &remotesync.Runner{DB: h.DB, RefreshLocks: h.RemoteRefreshLocks}
	if h.Secrets != nil && h.Config.SecretEncryptionKey != "" {
		if ciph, err := secret.New(strings.TrimSpace(h.Config.SecretEncryptionKey)); err == nil {
			runner.Secrets = ciph
		}
	}
	runner.StorageGate = quota.CheckStorageWrite
	if h.remoteSyncRunnerHook != nil {
		h.remoteSyncRunnerHook(runner)
	}
	return runner
}

func uniqueUints(values []uint, max int) []uint {
	seen := make(map[uint]struct{}, len(values))
	out := make([]uint, 0, len(values))
	for _, value := range values {
		if value == 0 {
			continue
		}
		if _, exists := seen[value]; exists {
			continue
		}
		seen[value] = struct{}{}
		out = append(out, value)
		if max > 0 && len(out) >= max {
			break
		}
	}
	return out
}

func isUniqueViolation(err error) bool {
	if err == nil {
		return false
	}
	message := strings.ToLower(err.Error())
	return strings.Contains(message, "unique") || strings.Contains(message, "duplicate")
}
