package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/dnsprovider"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
)

type dnsProviderRequest struct {
	Provider    string `json:"provider"`
	DisplayName string `json:"display_name"`
	// AuthType: token | api_key | spaceship (optional, inferred)
	AuthType  string `json:"auth_type"`
	Secret    string `json:"secret"`     // CF token OR CF global api key OR Spaceship api key
	APISecret string `json:"api_secret"` // Spaceship secret
	Email     string `json:"email"`      // CF global api key email
}

type dnsDesiredRecord struct {
	Type     string `json:"type"`
	Name     string `json:"name"`
	Content  string `json:"content"`
	TTL      int    `json:"ttl"`
	Priority int    `json:"priority"`
}

type dnsChangeSetRequest struct {
	ZoneName string `json:"zone_name"`
	ZoneID   string `json:"zone_id"`
	// Preset: jovemail_mx fills desired records if empty.
	Preset     string `json:"preset"`
	MXTarget   string `json:"mx_target"`
	RecordName string `json:"record_name"`
	Priority   int    `json:"priority"`
	// ReplaceMX: when using jovemail_mx, also delete other MX not matching desired.
	ReplaceMX bool               `json:"replace_mx"`
	Desired   []dnsDesiredRecord `json:"desired"`
	Summary   string             `json:"summary"`
}

func (h *Handler) listDNSProviders(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var rows []models.DNSProviderAccount
	if err := h.DB.Where("owner_id = ?", user.ID).Order("id desc").Find(&rows).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	out := make([]gin.H, 0, len(rows))
	for _, row := range rows {
		authType := "token"
		if row.Provider == "spaceship" {
			authType = "spaceship"
		}
		var meta struct {
			AuthType string `json:"auth_type"`
		}
		_ = json.Unmarshal([]byte(row.ExtraJSON), &meta)
		if meta.AuthType != "" {
			authType = meta.AuthType
		}
		out = append(out, gin.H{
			"id":           row.ID,
			"provider":     row.Provider,
			"display_name": row.DisplayName,
			"enabled":      row.Enabled,
			"auth_type":    authType,
			"created_at":   row.CreatedAt,
			"updated_at":   row.UpdatedAt,
		})
	}
	ok(c, out)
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
	authType := strings.ToLower(strings.TrimSpace(req.AuthType))
	var plain string
	switch provider {
	case "cloudflare":
		if authType == "api_key" || strings.TrimSpace(req.Email) != "" {
			if strings.TrimSpace(req.Email) == "" {
				fail(c, http.StatusBadRequest, "email is required for cloudflare api_key auth")
				return
			}
			plain = dnsprovider.EncodeCloudflareAPIKey(req.Secret, req.Email)
			authType = "api_key"
		} else {
			plain = dnsprovider.EncodeCloudflareToken(req.Secret)
			authType = "token"
		}
	case "spaceship":
		if strings.TrimSpace(req.APISecret) == "" {
			fail(c, http.StatusBadRequest, "api_secret is required for spaceship")
			return
		}
		plain = dnsprovider.EncodeSpaceship(req.Secret, req.APISecret)
		authType = "spaceship"
	}
	meta, _ := json.Marshal(map[string]string{"auth_type": authType})
	secretCipher, err := h.sealSecret(plain)
	if err != nil {
		fail(c, http.StatusServiceUnavailable, "secret encryption is unavailable")
		return
	}
	ownerID := user.ID
	row := models.DNSProviderAccount{
		OwnerID:      &ownerID,
		Provider:     provider,
		DisplayName:  strings.TrimSpace(req.DisplayName),
		SecretCipher: secretCipher,
		ExtraJSON:    string(meta),
		Enabled:      true,
	}
	if err := h.DB.Create(&row).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	// Optional validate on create
	if client, err := h.dnsAdapter(row); err == nil {
		if _, err := client.Validate(c.Request.Context()); err != nil {
			// Keep account but report warning via field
			created(c, gin.H{
				"id": row.ID, "provider": row.Provider, "display_name": row.DisplayName,
				"enabled": row.Enabled, "auth_type": authType, "validation_error": err.Error(),
			})
			return
		}
	}
	created(c, gin.H{
		"id": row.ID, "provider": row.Provider, "display_name": row.DisplayName,
		"enabled": row.Enabled, "auth_type": authType, "created_at": row.CreatedAt,
	})
}

func (h *Handler) validateDNSProvider(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	account, okAccount := h.loadOwnedDNSProvider(c, user.ID)
	if !okAccount {
		return
	}
	client, err := h.dnsAdapter(account)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	status, err := client.Validate(c.Request.Context())
	if err != nil {
		fail(c, http.StatusBadGateway, err.Error())
		return
	}
	ok(c, gin.H{"status": status})
}

func (h *Handler) listDNSProviderZones(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	account, okAccount := h.loadOwnedDNSProvider(c, user.ID)
	if !okAccount {
		return
	}
	client, err := h.dnsAdapter(account)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	zones, err := client.ListZones(c.Request.Context())
	if err != nil {
		fail(c, http.StatusBadGateway, err.Error())
		return
	}
	ok(c, zones)
}

func (h *Handler) listDNSProviderRecords(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	account, okAccount := h.loadOwnedDNSProvider(c, user.ID)
	if !okAccount {
		return
	}
	zoneID := strings.TrimSpace(c.Query("zone_id"))
	zoneName := strings.TrimSpace(c.Query("zone_name"))
	if zoneID == "" {
		zoneID = zoneName
	}
	if zoneID == "" {
		fail(c, http.StatusBadRequest, "zone_id or zone_name is required")
		return
	}
	client, err := h.dnsAdapter(account)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	// Cloudflare needs zone id; if name given, resolve.
	if account.Provider == "cloudflare" && !looksLikeCFZoneID(zoneID) {
		zones, zerr := client.ListZones(c.Request.Context())
		if zerr == nil {
			for _, z := range zones {
				if strings.EqualFold(z.Name, zoneID) || strings.EqualFold(z.Name, zoneName) {
					zoneID = z.ID
					break
				}
			}
		}
	}
	recs, err := client.ListRecords(c.Request.Context(), zoneID)
	if err != nil {
		fail(c, http.StatusBadGateway, err.Error())
		return
	}
	ok(c, recs)
}

func (h *Handler) createDNSChangeSet(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	account, okAccount := h.loadOwnedDNSProvider(c, user.ID)
	if !okAccount {
		return
	}
	var req dnsChangeSetRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	zoneName := strings.TrimSpace(req.ZoneName)
	if zoneName == "" {
		fail(c, http.StatusBadRequest, "zone_name is required")
		return
	}
	zoneID := strings.TrimSpace(req.ZoneID)
	client, err := h.dnsAdapter(account)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	ctx := c.Request.Context()
	if account.Provider == "cloudflare" {
		if zoneID == "" || !looksLikeCFZoneID(zoneID) {
			zones, zerr := client.ListZones(ctx)
			if zerr == nil {
				for _, z := range zones {
					if strings.EqualFold(z.Name, zoneName) {
						zoneID = z.ID
						break
					}
				}
			}
		}
		if zoneID == "" {
			fail(c, http.StatusBadRequest, "zone_id is required for cloudflare")
			return
		}
	} else {
		// Spaceship uses zone name as id.
		if zoneID == "" {
			zoneID = zoneName
		}
	}

	desired := make([]dnsprovider.Record, 0)
	for _, r := range req.Desired {
		desired = append(desired, dnsprovider.Record{
			Type: r.Type, Name: r.Name, Content: r.Content, TTL: r.TTL, Priority: r.Priority,
		})
	}
	preset := strings.ToLower(strings.TrimSpace(req.Preset))
	if len(desired) == 0 || preset == "jovemail_mx" {
		mxHost := strings.TrimSpace(req.MXTarget)
		if mxHost == "" {
			mxHost = "mail." + zoneName
		}
		priority := req.Priority
		if priority <= 0 {
			priority = 10
		}
		desired = dnsprovider.JoveMailMXDesired(zoneName, mxHost, priority)
	}

	// Load current records for real diff.
	listZoneKey := zoneID
	if account.Provider == "spaceship" {
		listZoneKey = zoneName
	}
	current, listErr := client.ListRecords(ctx, listZoneKey)
	if listErr != nil {
		// Still allow preview with empty current (create-only).
		current = nil
	}

	// For jovemail_mx without replace, only diff against MX identity of desired names.
	diffCurrent := current
	if preset == "jovemail_mx" && !req.ReplaceMX {
		// Only consider existing MX with same name as desired names.
		names := map[string]struct{}{}
		for _, d := range desired {
			names[strings.ToLower(d.Name)] = struct{}{}
			names["@"] = struct{}{}
		}
		filtered := make([]dnsprovider.Record, 0)
		for _, r := range current {
			if !strings.EqualFold(r.Type, "MX") {
				continue
			}
			filtered = append(filtered, r)
		}
		// Diff MX only: compare desired MX with all current MX (will update/create; won't delete other MX unless ReplaceMX).
		diffCurrent = filtered
		if !req.ReplaceMX {
			// Build changes manually: only create/update, no delete.
			all := dnsprovider.DiffRecords(filtered, desired, zoneName)
			kept := make([]dnsprovider.Change, 0)
			for _, ch := range all {
				if ch.Operation != "delete" {
					kept = append(kept, ch)
				}
			}
			h.persistDNSChangeSet(c, account, zoneName, zoneID, kept, req.Summary, desired, current, listErr)
			return
		}
	}

	changes := dnsprovider.DiffRecords(diffCurrent, desired, zoneName)
	h.persistDNSChangeSet(c, account, zoneName, zoneID, changes, req.Summary, desired, current, listErr)
}

func (h *Handler) persistDNSChangeSet(
	c *gin.Context,
	account models.DNSProviderAccount,
	zoneName, zoneID string,
	changes []dnsprovider.Change,
	summary string,
	desired []dnsprovider.Record,
	current []dnsprovider.Record,
	listErr error,
) {
	userID := uint(0)
	if u, ok := c.Get("user"); ok {
		if m, ok := u.(*models.User); ok {
			userID = m.ID
		}
	}
	// Fallback from account path — request user is always required via requireLogin.
	// Use requested_by from login: re-fetch via load is unnecessary; handlers always called after requireLogin.
	// We store from c: open secret path already has user.
	// Actually createDNSChangeSet has user — pass it.
	// Fix: get user again
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	userID = user.ID
	_ = userID

	if strings.TrimSpace(summary) == "" {
		summary = dnsprovider.SummarizeChanges(changes)
	}
	meta, _ := json.Marshal(map[string]any{
		"zone_id":   zoneID,
		"zone_name": zoneName,
		"desired":   desired,
		"current":   current,
		"list_error": func() string {
			if listErr != nil {
				return listErr.Error()
			}
			return ""
		}(),
	})

	cs := models.DNSChangeSet{
		ProviderAccountID: account.ID,
		ZoneName:          zoneName,
		Status:            "previewed",
		Summary:           summary,
		RequestedByUserID: user.ID,
	}
	if err := h.DB.Create(&cs).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	opsOut := make([]models.DNSChangeOperation, 0, len(changes))
	for _, ch := range changes {
		op := models.DNSChangeOperation{
			ChangeSetID: cs.ID,
			Operation:   ch.Operation,
			Status:      "previewed",
		}
		if ch.After != nil {
			op.RecordType = ch.After.Type
			op.RecordName = ch.After.Name
			b, _ := json.Marshal(ch.After)
			op.AfterJSON = string(b)
		} else if ch.Before != nil {
			op.RecordType = ch.Before.Type
			op.RecordName = ch.Before.Name
		}
		if ch.Before != nil {
			b, _ := json.Marshal(ch.Before)
			op.BeforeJSON = string(b)
		}
		// Embed zone_id into after json for apply convenience when after is nil (delete).
		if ch.Operation == "delete" && ch.Before != nil {
			payload := map[string]any{"zone_id": zoneID, "zone_name": zoneName, "record": ch.Before}
			b, _ := json.Marshal(payload)
			op.AfterJSON = string(b)
		} else if ch.After != nil {
			payload := map[string]any{"zone_id": zoneID, "zone_name": zoneName, "record": ch.After}
			b, _ := json.Marshal(payload)
			op.AfterJSON = string(b)
		}
		_ = h.DB.Create(&op).Error
		opsOut = append(opsOut, op)
	}
	// Store zone meta on first op if no changes — still save meta-only op.
	if len(changes) == 0 {
		op := models.DNSChangeOperation{
			ChangeSetID: cs.ID,
			Operation:   "noop",
			RecordType:  "NONE",
			RecordName:  zoneName,
			AfterJSON:   string(meta),
			Status:      "previewed",
		}
		_ = h.DB.Create(&op).Error
		opsOut = append(opsOut, op)
	}

	created(c, gin.H{
		"change_set": cs,
		"operations": opsOut,
		"changes":    changes,
		"summary":    summary,
		"zone_id":    zoneID,
		"meta":       json.RawMessage(meta),
	})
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
	if cs.Status == "applied" {
		ok(c, cs)
		return
	}
	var account models.DNSProviderAccount
	if err := h.DB.Where("id = ? AND owner_id = ?", cs.ProviderAccountID, user.ID).First(&account).Error; err != nil {
		fail(c, http.StatusNotFound, "provider not found")
		return
	}
	client, err := h.dnsAdapter(account)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	var ops []models.DNSChangeOperation
	_ = h.DB.Where("change_set_id = ?", cs.ID).Find(&ops).Error

	zoneID := ""
	zoneName := cs.ZoneName
	changes := make([]dnsprovider.Change, 0, len(ops))
	for _, op := range ops {
		if op.Operation == "noop" {
			var meta struct {
				ZoneID   string `json:"zone_id"`
				ZoneName string `json:"zone_name"`
			}
			_ = json.Unmarshal([]byte(op.AfterJSON), &meta)
			if meta.ZoneID != "" {
				zoneID = meta.ZoneID
			}
			continue
		}
		var wrapped struct {
			ZoneID   string             `json:"zone_id"`
			ZoneName string             `json:"zone_name"`
			Record   dnsprovider.Record `json:"record"`
		}
		_ = json.Unmarshal([]byte(op.AfterJSON), &wrapped)
		if wrapped.ZoneID != "" {
			zoneID = wrapped.ZoneID
		}
		if wrapped.ZoneName != "" {
			zoneName = wrapped.ZoneName
		}
		ch := dnsprovider.Change{Operation: op.Operation}
		if op.BeforeJSON != "" {
			var before dnsprovider.Record
			if json.Unmarshal([]byte(op.BeforeJSON), &before) == nil {
				ch.Before = &before
			}
		}
		if wrapped.Record.Type != "" {
			rec := wrapped.Record
			ch.After = &rec
		} else if op.AfterJSON != "" && op.Operation != "delete" {
			// Legacy single-MX payload
			var legacy struct {
				ZoneID   string `json:"zone_id"`
				MXTarget string `json:"mx_target"`
				Name     string `json:"name"`
				Priority int    `json:"priority"`
			}
			if json.Unmarshal([]byte(op.AfterJSON), &legacy) == nil && legacy.MXTarget != "" {
				if legacy.ZoneID != "" {
					zoneID = legacy.ZoneID
				}
				name := legacy.Name
				if name == "" {
					name = "@"
				}
				p := legacy.Priority
				if p <= 0 {
					p = 10
				}
				rec := dnsprovider.Record{Type: "MX", Name: name, Content: legacy.MXTarget, Priority: p, TTL: 300}
				ch.After = &rec
				if ch.Operation == "" {
					ch.Operation = "create"
				}
			}
		}
		if ch.Operation == "delete" && ch.Before == nil && wrapped.Record.Type != "" {
			rec := wrapped.Record
			ch.Before = &rec
		}
		if ch.Operation != "" {
			changes = append(changes, ch)
		}
	}

	applyKey := zoneID
	if account.Provider == "spaceship" {
		applyKey = zoneName
	}
	if applyKey == "" {
		fail(c, http.StatusBadRequest, "missing zone_id/zone_name for apply")
		return
	}
	if len(changes) == 0 {
		now := time.Now()
		cs.Status = "applied"
		cs.AppliedAt = &now
		_ = h.DB.Save(&cs).Error
		ok(c, gin.H{"change_set": cs, "note": "no changes"})
		return
	}
	if err := client.ApplyChanges(c.Request.Context(), applyKey, changes); err != nil {
		cs.Status = "failed"
		_ = h.DB.Save(&cs).Error
		for i := range ops {
			ops[i].Status = "failed"
			_ = h.DB.Save(&ops[i]).Error
		}
		fail(c, http.StatusBadGateway, err.Error())
		return
	}
	now := time.Now()
	cs.Status = "applied"
	cs.AppliedAt = &now
	_ = h.DB.Save(&cs).Error
	for i := range ops {
		ops[i].Status = "applied"
		_ = h.DB.Save(&ops[i]).Error
	}
	ok(c, cs)
}

type dnsAdapter interface {
	Validate(ctx context.Context) (string, error)
	ListZones(ctx context.Context) ([]dnsprovider.Zone, error)
	ListRecords(ctx context.Context, zoneID string) ([]dnsprovider.Record, error)
	ApplyChanges(ctx context.Context, zoneID string, changes []dnsprovider.Change) error
}

func (h *Handler) loadOwnedDNSProvider(c *gin.Context, ownerID uint) (models.DNSProviderAccount, bool) {
	providerID, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil {
		fail(c, http.StatusBadRequest, "invalid id")
		return models.DNSProviderAccount{}, false
	}
	var account models.DNSProviderAccount
	if err := h.DB.Where("id = ? AND owner_id = ?", providerID, ownerID).First(&account).Error; err != nil {
		fail(c, http.StatusNotFound, "provider not found")
		return models.DNSProviderAccount{}, false
	}
	return account, true
}

func (h *Handler) dnsAdapter(account models.DNSProviderAccount) (dnsAdapter, error) {
	plain := h.openSecret(account.SecretCipher)
	if plain == "" {
		return nil, fmt.Errorf("provider secret unavailable")
	}
	// Migrate legacy spaceship dual storage in extra_json.
	if account.Provider == "spaceship" {
		if bundle, err := dnsprovider.ParseCredentials(plain); err == nil {
			if bundle.APISecret == "" && account.ExtraJSON != "" {
				var extra struct {
					APISecretCipher string `json:"api_secret_cipher"`
				}
				if json.Unmarshal([]byte(account.ExtraJSON), &extra) == nil {
					if sec := h.openSecret(extra.APISecretCipher); sec != "" {
						plain = dnsprovider.EncodeSpaceship(firstNonEmpty(bundle.APIKey, bundle.Token, plain), sec)
					}
				}
			}
		}
	}
	switch account.Provider {
	case "cloudflare":
		return dnsprovider.NewCloudflareFromPlain(plain)
	case "spaceship":
		return dnsprovider.NewSpaceshipFromPlain(plain)
	default:
		return nil, fmt.Errorf("unsupported provider %s", account.Provider)
	}
}

func looksLikeCFZoneID(v string) bool {
	// Cloudflare zone IDs are 32 hex chars.
	if len(v) != 32 {
		return false
	}
	for _, r := range v {
		if (r < '0' || r > '9') && (r < 'a' || r > 'f') && (r < 'A' || r > 'F') {
			return false
		}
	}
	return true
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}
