package httpapi

import (
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/extractor"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/remotesync"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

type extractorRuleRequest struct {
	Name              string   `json:"name"`
	Label             string   `json:"label"`
	Enabled           bool     `json:"enabled"`
	Pattern           string   `json:"pattern"`
	Flags             string   `json:"flags"`
	ResultMode        string   `json:"result_mode"`
	CaptureGroupIndex int      `json:"capture_group_index"`
	TargetFields      []string `json:"target_fields"`
	SenderContains    string   `json:"sender_contains"`
	SubjectContains   string   `json:"subject_contains"`
	SortOrder         int      `json:"sort_order"`
}

type extractorRuleDTO struct {
	extractorRuleRequest
	ID        uint      `json:"id"`
	OwnerID   *uint     `json:"owner_id,omitempty"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

func extractorDTO(rule models.ExtractorRule) extractorRuleDTO {
	parsed := extractor.ParseTargetFields(rule.TargetFieldsJSON)
	fields := make([]string, 0, len(parsed))
	for _, field := range parsed {
		fields = append(fields, string(field))
	}
	return extractorRuleDTO{
		ID: rule.ID, OwnerID: rule.OwnerID, CreatedAt: rule.CreatedAt, UpdatedAt: rule.UpdatedAt,
		extractorRuleRequest: extractorRuleRequest{
			Name: rule.Name, Label: rule.Label, Enabled: rule.Enabled, Pattern: rule.Pattern,
			Flags: rule.Flags, ResultMode: rule.ResultMode, CaptureGroupIndex: rule.CaptureGroupIndex,
			TargetFields: fields, SenderContains: rule.SenderContains, SubjectContains: rule.SubjectContains,
			SortOrder: rule.SortOrder,
		},
	}
}

// PATCH 从现有规则开始解码，省略字段保留，显式空字符串或空数组可清除筛选。
func (req *extractorRuleRequest) normalize() extractor.RuleInput {
	req.Name = strings.TrimSpace(req.Name)
	req.Label = strings.TrimSpace(req.Label)
	req.Pattern = strings.TrimSpace(req.Pattern)
	req.Flags = strings.TrimSpace(req.Flags)
	req.SenderContains = strings.TrimSpace(req.SenderContains)
	req.SubjectContains = strings.TrimSpace(req.SubjectContains)
	req.ResultMode = strings.TrimSpace(req.ResultMode)
	if req.ResultMode == "" {
		req.ResultMode = string(extractor.ResultFirst)
	}
	if req.SortOrder <= 0 {
		req.SortOrder = 100
	}
	fields := make([]extractor.TargetField, len(req.TargetFields))
	for i, field := range req.TargetFields {
		req.TargetFields[i] = strings.TrimSpace(field)
		fields[i] = extractor.TargetField(req.TargetFields[i])
	}
	return extractor.RuleInput{
		Name: req.Name, Label: req.Label, Pattern: req.Pattern, Enabled: req.Enabled,
		Flags: req.Flags, ResultMode: extractor.ResultMode(req.ResultMode), CaptureGroupIndex: req.CaptureGroupIndex,
		TargetFields: fields, SenderContains: req.SenderContains, SubjectContains: req.SubjectContains,
	}
}

func bindExtractorRule(c *gin.Context, rule *models.ExtractorRule) bool {
	req := extractorDTO(*rule).extractorRuleRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return false
	}
	input := req.normalize()
	if input.Name == "" || input.Pattern == "" {
		fail(c, http.StatusBadRequest, "name and pattern are required")
		return false
	}
	if err := extractor.Validate(input); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return false
	}
	rule.Name, rule.Label, rule.Enabled = req.Name, req.Label, req.Enabled
	rule.Pattern, rule.Flags, rule.ResultMode = req.Pattern, req.Flags, req.ResultMode
	rule.CaptureGroupIndex, rule.SortOrder = req.CaptureGroupIndex, req.SortOrder
	rule.SenderContains, rule.SubjectContains = req.SenderContains, req.SubjectContains
	rule.TargetFieldsJSON = strings.Join(req.TargetFields, ",")
	return true
}

// previewExtractorRule 只处理本次提交的样例，不访问邮箱，不保存草稿或命中值。
func (h *Handler) previewExtractorRule(c *gin.Context) {
	if _, loggedIn := h.requireLogin(c); !loggedIn {
		return
	}
	var req struct {
		extractorRuleRequest
		Sample *struct {
			Subject string `json:"subject"`
			From    string `json:"from"`
			Text    string `json:"text"`
			HTML    string `json:"html"`
		} `json:"sample"`
	}
	req.Enabled = true
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20)
	if err := c.ShouldBindJSON(&req); err != nil || req.Sample == nil {
		fail(c, http.StatusBadRequest, "invalid extractor sample")
		return
	}
	input := req.normalize()
	if !input.Enabled {
		if err := extractor.Validate(input); err != nil {
			fail(c, http.StatusBadRequest, err.Error())
			return
		}
	}
	matches, err := extractor.Evaluate(input, extractor.MessageContent{
		Subject: req.Sample.Subject, From: req.Sample.From, Text: req.Sample.Text, HTML: req.Sample.HTML,
	})
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	items := make([]gin.H, 0, len(matches))
	for _, match := range matches {
		items = append(items, gin.H{"source_field": match.SourceField, "value": match.Value})
	}
	c.Header("Cache-Control", "no-store")
	webOK(c, gin.H{"matches": items})
}

func (h *Handler) listExtractorRules(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var rules []models.ExtractorRule
	if err := h.DB.Where("owner_id = ? OR owner_id IS NULL", user.ID).Order("sort_order asc, id asc").Find(&rules).Error; err != nil {
		fail(c, http.StatusInternalServerError, "failed to list extractor rules")
		return
	}
	out := make([]extractorRuleDTO, 0, len(rules))
	for _, rule := range rules {
		out = append(out, extractorDTO(rule))
	}
	webOK(c, out)
}

func (h *Handler) createExtractorRule(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	rule := models.ExtractorRule{OwnerID: &user.ID, Enabled: true}
	if !bindExtractorRule(c, &rule) {
		return
	}
	// GORM 创建时会给 false 填充 default:true，在同一事务内落实用户选择。
	enabled := rule.Enabled
	err := h.DB.Transaction(func(tx *gorm.DB) error {
		if err := tx.Create(&rule).Error; err != nil {
			return err
		}
		if !enabled {
			return tx.Model(&rule).Update("enabled", false).Error
		}
		return nil
	})
	if err != nil {
		fail(c, http.StatusInternalServerError, "failed to create extractor rule")
		return
	}
	created(c, extractorDTO(rule))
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
	if !bindExtractorRule(c, &rule) {
		return
	}
	// 只更新刚才校验过的版本，避免并发删除后被 Save 重新插入。
	result := h.DB.Model(&rule).Where("owner_id = ? AND updated_at = ?", user.ID, rule.UpdatedAt).
		Select("name", "label", "enabled", "pattern", "flags", "result_mode", "capture_group_index",
			"target_fields_json", "sender_contains", "subject_contains", "sort_order", "updated_at").Updates(&rule)
	if result.Error != nil {
		fail(c, http.StatusInternalServerError, "failed to update extractor rule")
		return
	}
	if result.RowsAffected != 1 {
		fail(c, http.StatusConflict, "extractor rule changed")
		return
	}
	webOK(c, extractorDTO(rule))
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
	if err := h.scopeOwnedMessages(h.DB.Model(&models.Message{}), user.ID).Where("id = ?", messageID).First(&msg).Error; err != nil {
		fail(c, http.StatusNotFound, "message not found")
		return
	}
	var rows []struct {
		ID          uint      `json:"id"`
		MessageID   string    `json:"message_id"`
		RuleID      uint      `json:"rule_id"`
		RuleName    string    `json:"rule_name"`
		Label       string    `json:"label"`
		SourceField string    `json:"source_field"`
		Value       string    `json:"value"`
		CreatedAt   time.Time `json:"created_at"`
	}
	if err := h.DB.Model(&models.ExtractionResult{}).Where("message_id = ?", messageID).Order("id asc").Find(&rows).Error; err != nil {
		fail(c, http.StatusInternalServerError, "failed to list message extractions")
		return
	}
	c.Header("Cache-Control", "no-store")
	webOK(c, rows)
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
	ok(c, h.accessibleRemoteConnectionDTOs(rows, user.ID, nil))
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
		public := remotesync.PublicErrorMessage(err)
		if result.Imported > 0 {
			c.JSON(http.StatusBadRequest, envelope{Success: false, Error: public, Data: gin.H{
				"imported": result.Imported, "complete": false, "stopped_reason": result.StoppedReason,
			}})
			return
		}
		fail(c, http.StatusBadRequest, public)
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
