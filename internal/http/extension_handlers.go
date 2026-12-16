package httpapi

import (
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/remotesync"

	"github.com/gin-gonic/gin"
)

type extractorRuleRequest struct {
	Name              string   `json:"name"`
	Label             string   `json:"label"`
	Enabled           *bool    `json:"enabled"`
	Pattern           string   `json:"pattern"`
	Flags             string   `json:"flags"`
	ResultMode        string   `json:"result_mode"`
	CaptureGroupIndex int      `json:"capture_group_index"`
	TargetFields      []string `json:"target_fields"`
	SenderContains    string   `json:"sender_contains"`
	SubjectContains   string   `json:"subject_contains"`
	SortOrder         int      `json:"sort_order"`
}

func (h *Handler) listExtractorRules(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var rules []models.ExtractorRule
	if err := h.DB.Where("owner_id = ? OR owner_id IS NULL", user.ID).Order("sort_order asc, id asc").Find(&rules).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	webOK(c, rules)
}

func (h *Handler) createExtractorRule(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var req extractorRuleRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	name := strings.TrimSpace(req.Name)
	pattern := strings.TrimSpace(req.Pattern)
	if name == "" || pattern == "" {
		fail(c, http.StatusBadRequest, "name and pattern are required")
		return
	}
	enabled := true
	if req.Enabled != nil {
		enabled = *req.Enabled
	}
	mode := strings.TrimSpace(req.ResultMode)
	if mode == "" {
		mode = "first_match"
	}
	sortOrder := req.SortOrder
	if sortOrder <= 0 {
		sortOrder = 100
	}
	ownerID := user.ID
	rule := models.ExtractorRule{
		OwnerID:           &ownerID,
		Name:              name,
		Label:             strings.TrimSpace(req.Label),
		Enabled:           enabled,
		Pattern:           pattern,
		Flags:             strings.TrimSpace(req.Flags),
		ResultMode:        mode,
		CaptureGroupIndex: req.CaptureGroupIndex,
		TargetFieldsJSON:  strings.Join(req.TargetFields, ","),
		SenderContains:    strings.TrimSpace(req.SenderContains),
		SubjectContains:   strings.TrimSpace(req.SubjectContains),
		SortOrder:         sortOrder,
	}
	if err := h.DB.Create(&rule).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	created(c, rule)
}

func (h *Handler) patchExtractorRule(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil {
		fail(c, http.StatusBadRequest, "invalid id")
		return
	}
	var rule models.ExtractorRule
	if err := h.DB.Where("id = ? AND owner_id = ?", id, user.ID).First(&rule).Error; err != nil {
		fail(c, http.StatusNotFound, "rule not found")
		return
	}
	var req extractorRuleRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	if name := strings.TrimSpace(req.Name); name != "" {
		rule.Name = name
	}
	if req.Label != "" {
		rule.Label = strings.TrimSpace(req.Label)
	}
	if req.Enabled != nil {
		rule.Enabled = *req.Enabled
	}
	if pattern := strings.TrimSpace(req.Pattern); pattern != "" {
		rule.Pattern = pattern
	}
	if req.Flags != "" {
		rule.Flags = strings.TrimSpace(req.Flags)
	}
	if req.ResultMode != "" {
		rule.ResultMode = strings.TrimSpace(req.ResultMode)
	}
	rule.CaptureGroupIndex = req.CaptureGroupIndex
	if len(req.TargetFields) > 0 {
		rule.TargetFieldsJSON = strings.Join(req.TargetFields, ",")
	}
	rule.SenderContains = strings.TrimSpace(req.SenderContains)
	rule.SubjectContains = strings.TrimSpace(req.SubjectContains)
	if req.SortOrder > 0 {
		rule.SortOrder = req.SortOrder
	}
	if err := h.DB.Save(&rule).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, rule)
}

func (h *Handler) deleteExtractorRule(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil {
		fail(c, http.StatusBadRequest, "invalid id")
		return
	}
	res := h.DB.Where("id = ? AND owner_id = ?", id, user.ID).Delete(&models.ExtractorRule{})
	if res.Error != nil {
		fail(c, http.StatusInternalServerError, res.Error.Error())
		return
	}
	if res.RowsAffected == 0 {
		fail(c, http.StatusNotFound, "rule not found")
		return
	}
	ok(c, gin.H{"ok": true})
}

func (h *Handler) listMessageExtractions(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	messageID := strings.TrimSpace(c.Param("id"))
	var msg models.Message
	if err := h.DB.Where("id = ?", messageID).First(&msg).Error; err != nil {
		fail(c, http.StatusNotFound, "message not found")
		return
	}
	if msg.OwnerID == nil || *msg.OwnerID != user.ID {
		if user.Role != models.UserRoleAdmin {
			fail(c, http.StatusForbidden, "not message owner")
			return
		}
	}
	var rows []models.ExtractionResult
	if err := h.DB.Where("message_id = ?", messageID).Order("id asc").Find(&rows).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, rows)
}

type remoteConnectionRequest struct {
	ProviderKind string `json:"provider_kind"`
	Address      string `json:"address"`
	DisplayName  string `json:"display_name"`
	Note         string `json:"note"`
	GroupID      *uint  `json:"group_id"`
	TagIDs       []uint `json:"tag_ids"`
	Secret       string `json:"secret"`
	SecretKind   string `json:"secret_kind"`
	Scopes       string `json:"scopes"`
	ClientID     string `json:"client_id"`
	Resource     string `json:"resource"`
	// ProxyURL is an optional outbound proxy template (http/https/socks5), may contain {mail}.
	// Write-only; responses expose proxy_url_set + proxy_url_display only.
	ProxyURL string `json:"proxy_url"`
}

func (h *Handler) listRemoteConnections(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	family, okFamily := requireRemoteFamilyQuery(c)
	if !okFamily {
		return
	}
	var rows []models.RemoteConnection
	query := models.ScopeAccessibleRemoteConnections(h.DB, user.ID, family).Preload("Tags")
	if groupID := strings.TrimSpace(c.Query("group_id")); groupID != "" {
		id, err := strconv.ParseUint(groupID, 10, 64)
		if err != nil {
			fail(c, http.StatusBadRequest, "invalid group_id")
			return
		}
		query = query.Where("group_id = ?", id)
	}
	if tagID := strings.TrimSpace(c.Query("tag_id")); tagID != "" {
		id, err := strconv.ParseUint(tagID, 10, 64)
		if err != nil {
			fail(c, http.StatusBadRequest, "invalid tag_id")
			return
		}
		query = query.Joins("JOIN remote_connection_tag_joins ON remote_connection_tag_joins.remote_connection_id = remote_connections.id").
			Where("remote_connection_tag_joins.remote_connection_tag_id = ?", id)
	}
	if q := strings.TrimSpace(c.Query("q")); q != "" {
		like := "%" + strings.ToLower(q) + "%"
		query = query.Where("LOWER(address) LIKE ? OR LOWER(display_name) LIKE ? OR (access_mode <> ? AND LOWER(note) LIKE ?)", like, like, models.RemoteAccessModePool, like)
	}
	if err := query.Order("id desc").Find(&rows).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	assignments := loadActiveAssignmentsByConnection(h.DB, rows)
	out := make([]remoteConnectionDTO, 0, len(rows))
	for _, row := range rows {
		out = append(out, h.toRemoteConnectionDTOWithLease(row, assignments[row.ID]))
	}
	ok(c, out)
}

func (h *Handler) createRemoteConnection(c *gin.Context) {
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
	var req remoteConnectionRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if !h.quotaDimensionAllowedForUser(c, user, quota.DimRemoteConnections) {
		return
	}
	row, err := h.createRemoteConnectionRow(user.ID, family, req)
	if err != nil {
		fail(c, http.StatusBadRequest, remotePublicWriteError(err, "failed to create remote connection"))
		return
	}
	created(c, h.toRemoteConnectionDTO(*row))
}

func (h *Handler) deleteRemoteConnection(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	family, okFamily := requireRemoteFamilyQuery(c)
	if !okFamily {
		return
	}
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil {
		fail(c, http.StatusBadRequest, "invalid id")
		return
	}
	connection, err := h.loadOwnedRemoteConnectionByFamily(user.ID, uint(id), family)
	if err != nil {
		fail(c, http.StatusNotFound, "connection not found")
		return
	}
	if err := h.deleteOwnedRemoteConnection(user.ID, connection); err != nil {
		fail(c, http.StatusInternalServerError, "failed to delete remote connection")
		return
	}
	ok(c, gin.H{"ok": true})
}

func (h *Handler) syncRemoteConnection(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	family, okFamily := requireRemoteFamilyQuery(c)
	if !okFamily {
		return
	}
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil {
		fail(c, http.StatusBadRequest, "invalid id")
		return
	}
	access, err := models.LookupManagedRemoteConnection(h.DB, user.ID, uint(id), family)
	if err != nil {
		fail(c, http.StatusNotFound, "connection not found")
		return
	}
	runner := h.newRemoteSyncRunner()
	result, err := runner.SyncConnection(c.Request.Context(), access.Connection.ID, user.ID)
	if err != nil {
		fail(c, http.StatusBadRequest, remotesync.PublicErrorMessage(err))
		return
	}
	ok(c, result)
}

func (h *Handler) openSecret(payload string) string {
	trimmed := strings.TrimSpace(payload)
	if trimmed == "" {
		return ""
	}
	// 仅在开发模式下允许回退读取 "enc:" 明文占位前缀，生产环境一律拒绝。
	if strings.HasPrefix(trimmed, "enc:") {
		if h != nil && h.Config.DevMode {
			return strings.TrimPrefix(trimmed, "enc:")
		}
		return ""
	}
	if h != nil && h.Secrets != nil {
		if plain, err := h.Secrets.Open(trimmed); err == nil {
			return plain
		}
	}
	return ""
}

// openLegacyOrSealedSecret 读取加密落库或旧版明文存量的配置密钥：
// - "v1:" 与 "enc:" 前缀走 openSecret（生产环境不放行 "enc:"，且解密失败不回退密文）；
// - 其余非空值视为升级前的历史明文行，保持平滑兼容。
func (h *Handler) openLegacyOrSealedSecret(stored string) string {
	trimmed := strings.TrimSpace(stored)
	if trimmed == "" {
		return ""
	}
	if strings.HasPrefix(trimmed, "v1:") || strings.HasPrefix(trimmed, "enc:") {
		return h.openSecret(trimmed)
	}
	return trimmed
}

func (h *Handler) sealSecret(plain string) (string, error) {
	plain = strings.TrimSpace(plain)
	if h != nil && h.Secrets != nil {
		if sealed, err := h.Secrets.Seal(plain); err == nil {
			return sealed, nil
		}
	}
	if h != nil && h.Config.DevMode {
		return "enc:" + plain, nil
	}
	return "", fmt.Errorf("secret encryption is unavailable")
}
