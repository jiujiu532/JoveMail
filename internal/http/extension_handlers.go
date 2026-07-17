package httpapi

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"

	"jovemail/internal/dnsprovider"
	"jovemail/internal/models"
	"jovemail/internal/remotesync"
	"jovemail/internal/secret"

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
	Secret       string `json:"secret"`
	SecretKind   string `json:"secret_kind"`
	Scopes       string `json:"scopes"`
}

func (h *Handler) listRemoteConnections(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var rows []models.RemoteConnection
	if err := h.DB.Where("owner_id = ?", user.ID).Order("id desc").Find(&rows).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, rows)
}

func (h *Handler) createRemoteConnection(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var req remoteConnectionRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	kind := strings.TrimSpace(req.ProviderKind)
	address := strings.ToLower(strings.TrimSpace(req.Address))
	secret := strings.TrimSpace(req.Secret)
	if kind == "" || address == "" || secret == "" {
		fail(c, http.StatusBadRequest, "provider_kind, address and secret are required")
		return
	}
	switch kind {
	case "microsoft_graph", "microsoft_imap", "gmail_imap", "generic_imap":
	default:
		fail(c, http.StatusBadRequest, "unsupported provider_kind")
		return
	}
	secretKind := strings.TrimSpace(req.SecretKind)
	if secretKind == "" {
		if kind == "microsoft_graph" || kind == "microsoft_imap" {
			secretKind = "oauth_refresh"
		} else {
			secretKind = "app_password"
		}
	}
	row := models.RemoteConnection{
		OwnerID:      user.ID,
		ProviderKind: kind,
		Address:      address,
		DisplayName:  strings.TrimSpace(req.DisplayName),
		Status:       "initial",
		SecretCipher: h.sealSecret(secret),
		SecretKind:   secretKind,
		ScopesJSON:   strings.TrimSpace(req.Scopes),
	}
	if err := h.DB.Create(&row).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	row.SecretCipher = ""
	created(c, row)
}

func (h *Handler) deleteRemoteConnection(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil {
		fail(c, http.StatusBadRequest, "invalid id")
		return
	}
	res := h.DB.Where("id = ? AND owner_id = ?", id, user.ID).Delete(&models.RemoteConnection{})
	if res.Error != nil {
		fail(c, http.StatusInternalServerError, res.Error.Error())
		return
	}
	if res.RowsAffected == 0 {
		fail(c, http.StatusNotFound, "connection not found")
		return
	}
	ok(c, gin.H{"ok": true})
}

func (h *Handler) syncRemoteConnection(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil {
		fail(c, http.StatusBadRequest, "invalid id")
		return
	}
	var cipher *secret.Cipher
	if h.Secrets != nil {
		// Secrets implements Seal/Open; remotesync expects *secret.Cipher optionally via Open path.
		// Use sealSecret path already; runner supports enc: and v1 if Secrets is wired as Open.
	}
	_ = cipher
	runner := &remotesync.Runner{DB: h.DB}
	// Prefer AES cipher when handler secrets can Open v1 payloads.
	if h.Secrets != nil {
		// Adapter: remotesync uses *secret.Cipher; recreate from config when possible.
		if key := strings.TrimSpace(h.Config.SecretEncryptionKey); key != "" {
			if ciph, err := secret.New(key); err == nil {
				runner.Secrets = ciph
			}
		}
	}
	result, err := runner.SyncConnection(c.Request.Context(), uint(id), user.ID)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	ok(c, result)
}

type dnsProviderRequest struct {
	Provider    string `json:"provider"`
	DisplayName string `json:"display_name"`
	Secret      string `json:"secret"`
	ExtraJSON   string `json:"extra_json"`
}

type dnsChangeSetRequest struct {
	ZoneName   string          `json:"zone_name"`
	Summary    string          `json:"summary"`
	Operations json.RawMessage `json:"operations"`
}

func (h *Handler) listDNSProviders(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var rows []models.DNSProviderAccount
	q := h.DB.Where("owner_id = ?", user.ID)
	if err := q.Order("id desc").Find(&rows).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	for i := range rows {
		rows[i].SecretCipher = ""
	}
	ok(c, rows)
}

func (h *Handler) createDNSProvider(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var req dnsProviderRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	provider := strings.ToLower(strings.TrimSpace(req.Provider))
	if provider != "cloudflare" && provider != "spaceship" {
		fail(c, http.StatusBadRequest, "provider must be cloudflare or spaceship")
		return
	}
	if strings.TrimSpace(req.DisplayName) == "" || strings.TrimSpace(req.Secret) == "" {
		fail(c, http.StatusBadRequest, "display_name and secret are required")
		return
	}
	ownerID := user.ID
	row := models.DNSProviderAccount{
		OwnerID:      &ownerID,
		Provider:     provider,
		DisplayName:  strings.TrimSpace(req.DisplayName),
		SecretCipher: h.sealSecret(req.Secret),
		ExtraJSON:    strings.TrimSpace(req.ExtraJSON),
		Enabled:      true,
	}
	if err := h.DB.Create(&row).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	row.SecretCipher = ""
	created(c, row)
}

func (h *Handler) createDNSChangeSet(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	providerID, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil {
		fail(c, http.StatusBadRequest, "invalid id")
		return
	}
	var account models.DNSProviderAccount
	if err := h.DB.Where("id = ? AND owner_id = ?", providerID, user.ID).First(&account).Error; err != nil {
		fail(c, http.StatusNotFound, "provider not found")
		return
	}
	var req dnsChangeSetRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	zone := strings.TrimSpace(req.ZoneName)
	if zone == "" {
		fail(c, http.StatusBadRequest, "zone_name is required")
		return
	}
	cs := models.DNSChangeSet{
		ProviderAccountID: account.ID,
		ZoneName:          zone,
		Status:            "previewed",
		Summary:           strings.TrimSpace(req.Summary),
		RequestedByUserID: user.ID,
	}
	if err := h.DB.Create(&cs).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if len(req.Operations) > 0 {
		op := models.DNSChangeOperation{
			ChangeSetID: cs.ID,
			Operation:   "upsert",
			RecordType:  "MIXED",
			RecordName:  zone,
			AfterJSON:   string(req.Operations),
			Status:      "previewed",
		}
		_ = h.DB.Create(&op).Error
	}
	created(c, gin.H{"change_set": cs, "note": "preview recorded; provider apply when credentials valid"})
}

func (h *Handler) listDNSChangeSets(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var rows []models.DNSChangeSet
	if err := h.DB.Where("requested_by_user_id = ?", user.ID).Order("id desc").Limit(100).Find(&rows).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, rows)
}

func (h *Handler) applyDNSChangeSet(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil {
		fail(c, http.StatusBadRequest, "invalid id")
		return
	}
	var cs models.DNSChangeSet
	if err := h.DB.Where("id = ? AND requested_by_user_id = ?", id, user.ID).First(&cs).Error; err != nil {
		fail(c, http.StatusNotFound, "change set not found")
		return
	}
	var account models.DNSProviderAccount
	if err := h.DB.Where("id = ? AND owner_id = ?", cs.ProviderAccountID, user.ID).First(&account).Error; err != nil {
		fail(c, http.StatusNotFound, "provider not found")
		return
	}
	token := h.openSecret(account.SecretCipher)
	if token == "" {
		fail(c, http.StatusBadRequest, "provider secret unavailable")
		return
	}
	var ops []models.DNSChangeOperation
	_ = h.DB.Where("change_set_id = ?", cs.ID).Find(&ops).Error
	// Minimal apply: for cloudflare, POST first op payload if after_json has zone id fields.
	// Body may include zone_id and mx_target.
	type applyBody struct {
		ZoneID   string `json:"zone_id"`
		MXTarget string `json:"mx_target"`
		Name     string `json:"name"`
	}
	body := applyBody{Name: "@", MXTarget: "mail." + cs.ZoneName}
	if len(ops) > 0 && ops[0].AfterJSON != "" {
		_ = json.Unmarshal([]byte(ops[0].AfterJSON), &body)
	}
	switch account.Provider {
	case "cloudflare":
		if body.ZoneID == "" {
			fail(c, http.StatusBadRequest, "operations.after_json.zone_id required for cloudflare apply")
			return
		}
		client := &dnsprovider.CloudflareClient{Token: token}
		if err := client.ApplyMXRecord(c.Request.Context(), body.ZoneID, body.Name, body.MXTarget, 10); err != nil {
			cs.Status = "failed"
			_ = h.DB.Save(&cs).Error
			fail(c, http.StatusBadGateway, err.Error())
			return
		}
	case "spaceship":
		client := &dnsprovider.SpaceshipClient{APIKey: token, APISecret: token}
		if err := client.ApplyRecord(c.Request.Context(), cs.ZoneName, "MX", body.Name, body.MXTarget); err != nil {
			cs.Status = "failed"
			_ = h.DB.Save(&cs).Error
			fail(c, http.StatusBadGateway, err.Error())
			return
		}
	default:
		fail(c, http.StatusBadRequest, "unsupported provider")
		return
	}
	cs.Status = "applied"
	_ = h.DB.Save(&cs).Error
	ok(c, cs)
}

func (h *Handler) openSecret(payload string) string {
	if h.Secrets != nil {
		if plain, err := h.Secrets.Open(payload); err == nil {
			return plain
		}
	}
	if strings.HasPrefix(payload, "enc:") {
		return strings.TrimPrefix(payload, "enc:")
	}
	return ""
}

func (h *Handler) sealSecret(plain string) string {
	plain = strings.TrimSpace(plain)
	if h != nil && h.Secrets != nil {
		if sealed, err := h.Secrets.Seal(plain); err == nil {
			return sealed
		}
	}
	return "enc:" + plain
}
