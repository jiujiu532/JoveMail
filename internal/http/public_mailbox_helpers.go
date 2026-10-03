package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	appdb "jovemail/internal/db"
	"jovemail/internal/models"
	"jovemail/internal/publicmail"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

type publicClientError struct {
	status  int
	message string
}

func (e publicClientError) Error() string {
	return e.message
}

type publicMailboxDTO struct {
	ID               uint       `json:"id"`
	SourceID         string     `json:"source_id"`
	Address          string     `json:"address"`
	CredentialOrigin string     `json:"credential_origin"`
	ExpiresAt        *time.Time `json:"expires_at"`
	LastError        string     `json:"last_error,omitempty"`
	CreatedAt        time.Time  `json:"created_at"`
}

type publicSourceItemDTO struct {
	SourceID       string `json:"source_id"`
	Enabled        bool   `json:"enabled"`
	CredentialMode string `json:"credential_mode"`
	UserConfigured bool   `json:"user_configured"`
	SiteConfigured bool   `json:"site_configured"`
}

type publicSourcesDTO struct {
	Items       []publicSourceItemDTO `json:"items"`
	BuyMin      int                   `json:"buy_min"`
	BuyMax      int                   `json:"buy_max"`
	TTLMinHours int                   `json:"ttl_min_hours"`
	TTLMaxHours int                   `json:"ttl_max_hours"`
}

type adminPublicSourceDTO struct {
	SourceID       string `json:"source_id"`
	Enabled        bool   `json:"enabled"`
	CredentialMode string `json:"credential_mode"`
	BaseURL        string `json:"base_url,omitempty"`
	SiteConfigured bool   `json:"site_configured"`
}

type publicRemoteDelete struct {
	box     models.PublicMailbox
	setting models.PublicSourceSetting
	cred    publicmail.Credential
}

func (h *Handler) preparePublicRemoteDelete(box models.PublicMailbox) publicRemoteDelete {
	setting, _ := h.loadPublicSourceSetting(box.SourceID)
	cred, _ := h.credentialForPublicBox(box, setting)
	return publicRemoteDelete{box: box, setting: setting, cred: cred}
}

func (h *Handler) bestEffortDeletePreparedPublicRemote(c *gin.Context, item publicRemoteDelete) {
	adapter, err := h.publicAdapter(c, item.setting)
	if err != nil {
		return
	}
	ctx := context.Background()
	if c != nil && c.Request != nil {
		ctx = c.Request.Context()
	}
	_ = adapter.DeleteRemote(ctx, h.createdBoxFrom(item.box), item.cred)
}

func (h *Handler) requirePublicOwner(c *gin.Context) (*requestActor, uint, bool) {
	actor, allowed := h.requireActor(c)
	if !allowed {
		return nil, 0, false
	}
	ownerID, ok := actor.ownerID()
	if !ok {
		fail(c, http.StatusForbidden, "api key must be bound to an active user")
		return nil, 0, false
	}
	return actor, ownerID, true
}

func isCatalogPublicSource(sourceID string) bool {
	sourceID = strings.ToLower(strings.TrimSpace(sourceID))
	for _, id := range models.AllPublicSourceIDs() {
		if id == sourceID {
			return true
		}
	}
	return false
}

func effectivePublicCredentialMode(setting models.PublicSourceSetting) string {
	mode := strings.ToLower(strings.TrimSpace(setting.CredentialMode))
	if mode == "" {
		return models.PublicCredentialModeUserOnly
	}
	return mode
}

func publicSiteConfigured(setting models.PublicSourceSetting) bool {
	return strings.TrimSpace(setting.SiteSecretCipher) != ""
}

func publicBuyRange(settings *models.SystemMailPlaneSettings) (int, int) {
	if settings == nil {
		return 1, 20
	}
	buyMin := settings.PublicBuyMin
	buyMax := settings.PublicBuyMax
	if buyMin < 1 {
		buyMin = 1
	}
	if buyMax < buyMin {
		buyMax = 20
	}
	return buyMin, buyMax
}

func publicTTLRange(settings *models.SystemMailPlaneSettings) (int, int) {
	if settings == nil {
		return 0, 72
	}
	ttlMin := settings.PublicTTLMinHours
	ttlMax := settings.PublicTTLMaxHours
	if ttlMin < 0 {
		ttlMin = 0
	}
	if ttlMax < ttlMin {
		ttlMax = 72
	}
	return ttlMin, ttlMax
}

func domainBuyRange(settings *models.SystemMailPlaneSettings) (int, int) {
	if settings == nil {
		return 1, 20
	}
	buyMin := settings.DomainBuyMin
	buyMax := settings.DomainBuyMax
	if buyMin < 1 {
		buyMin = 1
	}
	if buyMax < buyMin {
		buyMax = 20
	}
	return buyMin, buyMax
}

func domainTTLRange(settings *models.SystemMailPlaneSettings) (int, int) {
	if settings == nil {
		return 0, 72
	}
	ttlMin := settings.DomainTTLMinHours
	ttlMax := settings.DomainTTLMaxHours
	if ttlMin < 0 {
		ttlMin = 0
	}
	if ttlMax < ttlMin {
		ttlMax = 72
	}
	return ttlMin, ttlMax
}

func parsePublicUint(raw string) (uint, bool) {
	n, err := strconv.ParseUint(strings.TrimSpace(raw), 10, 64)
	if err != nil || n == 0 {
		return 0, false
	}
	return uint(n), true
}

func splitPublicAddress(address string) (local, host string) {
	address = strings.TrimSpace(address)
	at := strings.LastIndex(address, "@")
	if at < 0 {
		return address, ""
	}
	return address[:at], address[at+1:]
}

func failPublicSource(c *gin.Context, err error) {
	msg := publicmail.PublicError(err)
	status := publicSourceHTTPStatus(err)
	c.JSON(status, envelope{
		Success: false,
		Data:    nil,
		Error:   msg,
		Usage:   usage(c),
	})
}

func publicSourceHTTPStatus(err error) int {
	switch {
	case errors.Is(err, publicmail.ErrCredentialRejected), errors.Is(err, publicmail.ErrCaptchaRequired):
		return http.StatusConflict
	case errors.Is(err, publicmail.ErrSourceBusy):
		return http.StatusServiceUnavailable
	case errors.Is(err, publicmail.ErrUnsupportedSource):
		return http.StatusBadRequest
	default:
		return http.StatusBadGateway
	}
}

func publicMailboxToDTO(box models.PublicMailbox) publicMailboxDTO {
	return publicMailboxDTO{
		ID:               box.ID,
		SourceID:         box.SourceID,
		Address:          box.Address,
		CredentialOrigin: box.CredentialOrigin,
		ExpiresAt:        box.ExpiresAt,
		LastError:        box.LastError,
		CreatedAt:        box.CreatedAt,
	}
}

func (h *Handler) loadPublicSourceSetting(sourceID string) (models.PublicSourceSetting, error) {
	sourceID = strings.ToLower(strings.TrimSpace(sourceID))
	var setting models.PublicSourceSetting
	if sourceID == "" || !isCatalogPublicSource(sourceID) {
		return setting, gorm.ErrRecordNotFound
	}
	if err := appdb.EnsurePublicSourceSettings(h.DB); err != nil {
		return setting, err
	}
	err := h.DB.Where("source_id = ?", sourceID).First(&setting).Error
	return setting, err
}

func (h *Handler) loadOwnedPublicMailbox(ownerID uint, id uint) (models.PublicMailbox, error) {
	var box models.PublicMailbox
	err := h.DB.Where("id = ? AND owner_id = ?", id, ownerID).First(&box).Error
	return box, err
}

func (h *Handler) publicAdapter(c *gin.Context, setting models.PublicSourceSetting) (publicmail.Adapter, error) {
	opts := publicmail.AdapterOptions{BaseURL: strings.TrimSpace(setting.BaseURL)}
	if setting.SourceID == models.PublicSourceGuerrilla && c != nil && c.Request != nil {
		opts.ClientIP = c.ClientIP()
		opts.UserAgent = c.Request.UserAgent()
	}
	return publicmail.AdapterForWithOptions(setting.SourceID, opts)
}

func (h *Handler) createdBoxFrom(box models.PublicMailbox) publicmail.CreatedBox {
	return publicmail.CreatedBox{
		Address:  box.Address,
		Secret:   h.openSecret(box.ProviderSecretCipher),
		MetaJSON: box.ProviderMetaJSON,
	}
}

func (h *Handler) credentialForPublicBox(box models.PublicMailbox, setting models.PublicSourceSetting) (publicmail.Credential, error) {
	cred := publicmail.Credential{Origin: strings.ToLower(strings.TrimSpace(box.CredentialOrigin))}
	switch cred.Origin {
	case publicmail.OriginSite:
		cred.Secret = h.openSecret(setting.SiteSecretCipher)
	case publicmail.OriginUser:
		var row models.PublicUserCredential
		query := h.DB.Where("owner_id = ? AND source_id = ?", box.OwnerID, box.SourceID)
		if box.UserCredentialID != nil {
			query = h.DB.Where("id = ?", *box.UserCredentialID)
		}
		if err := query.First(&row).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return cred, nil
			}
			return cred, err
		}
		secret := h.openSecret(row.SecretCipher)
		cred.Secret = secret
		cred.UserSecret = secret
	}
	return cred, nil
}

func (h *Handler) userCredentialConfigured(ownerID uint, sourceID string) (bool, error) {
	var row models.PublicUserCredential
	err := h.DB.Select("id", "secret_cipher").Where("owner_id = ? AND source_id = ?", ownerID, sourceID).First(&row).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return strings.TrimSpace(row.SecretCipher) != "", nil
}

func notFoundPublic(c *gin.Context) {
	fail(c, http.StatusNotFound, "not_found")
}
