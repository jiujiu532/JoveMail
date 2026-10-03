package httpapi

import (
	"errors"
	"net/http"
	"strings"

	appdb "jovemail/internal/db"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

type putPublicSourceCredentialRequest struct {
	Secret string `json:"secret"`
}

type patchAdminPublicSourceRequest struct {
	Enabled         *bool   `json:"enabled"`
	CredentialMode  *string `json:"credential_mode"`
	SiteSecret      *string `json:"site_secret"`
	SiteSecretClear *bool   `json:"site_secret_clear"`
	BaseURL         *string `json:"base_url"`
}

func (h *Handler) listPublicSources(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	if err := appdb.EnsurePublicSourceSettings(h.DB); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	settings, _, err := h.loadMailPlaneSettings()
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	var rows []models.PublicSourceSetting
	if err := h.DB.Where("source_id IN ?", models.AllPublicSourceIDs()).Find(&rows).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	byID := make(map[string]models.PublicSourceSetting, len(rows))
	for _, row := range rows {
		byID[row.SourceID] = row
	}
	buyMin, buyMax := publicBuyRange(settings)
	ttlMin, ttlMax := publicTTLRange(settings)
	out := publicSourcesDTO{
		Items:       make([]publicSourceItemDTO, 0, len(models.AllPublicSourceIDs())),
		BuyMin:      buyMin,
		BuyMax:      buyMax,
		TTLMinHours: ttlMin,
		TTLMaxHours: ttlMax,
	}
	for _, sourceID := range models.AllPublicSourceIDs() {
		row, ok := byID[sourceID]
		if !ok {
			continue
		}
		configured, err := h.userCredentialConfigured(user.ID, sourceID)
		if err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		out.Items = append(out.Items, publicSourceItemDTO{
			SourceID:       row.SourceID,
			Enabled:        row.Enabled,
			CredentialMode: effectivePublicCredentialMode(row),
			UserConfigured: configured,
			SiteConfigured: publicSiteConfigured(row),
		})
	}
	ok(c, out)
}

func (h *Handler) putPublicSourceCredential(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	sourceID := strings.ToLower(strings.TrimSpace(c.Param("id")))
	if !isCatalogPublicSource(sourceID) {
		notFoundPublic(c)
		return
	}
	if _, err := h.loadPublicSourceSetting(sourceID); err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			notFoundPublic(c)
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	var input putPublicSourceCredentialRequest
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	secret := strings.TrimSpace(input.Secret)
	if secret == "" {
		if err := h.DB.Where("owner_id = ? AND source_id = ?", user.ID, sourceID).Delete(&models.PublicUserCredential{}).Error; err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		ok(c, gin.H{"configured": false})
		return
	}
	sealed, err := h.sealSecret(secret)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	var existing models.PublicUserCredential
	err = h.DB.Where("owner_id = ? AND source_id = ?", user.ID, sourceID).First(&existing).Error
	if err == nil {
		if err := h.DB.Model(&existing).Update("secret_cipher", sealed).Error; err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		ok(c, gin.H{"configured": true})
		return
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	row := models.PublicUserCredential{OwnerID: user.ID, SourceID: sourceID, SecretCipher: sealed}
	if err := h.DB.Create(&row).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, gin.H{"configured": true})
}

func (h *Handler) patchAdminPublicSource(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	sourceID := strings.ToLower(strings.TrimSpace(c.Param("id")))
	setting, err := h.loadPublicSourceSetting(sourceID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			notFoundPublic(c)
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	var input patchAdminPublicSourceRequest
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	updates := map[string]any{}
	if input.Enabled != nil {
		updates["enabled"] = *input.Enabled
	}
	if input.CredentialMode != nil {
		mode := strings.ToLower(strings.TrimSpace(*input.CredentialMode))
		switch mode {
		case models.PublicCredentialModeNone, models.PublicCredentialModeSiteOrUser, models.PublicCredentialModeUserOnly:
			updates["credential_mode"] = mode
		default:
			fail(c, http.StatusBadRequest, "invalid credential_mode")
			return
		}
	}
	if input.BaseURL != nil {
		updates["base_url"] = strings.TrimSpace(*input.BaseURL)
	}
	if input.SiteSecret != nil && strings.TrimSpace(*input.SiteSecret) != "" {
		sealed, err := h.sealSecret(strings.TrimSpace(*input.SiteSecret))
		if err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		updates["site_secret_cipher"] = sealed
	} else if input.SiteSecretClear != nil && *input.SiteSecretClear {
		updates["site_secret_cipher"] = ""
	}
	if len(updates) > 0 {
		if err := h.DB.Model(&setting).Updates(updates).Error; err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		if err := h.DB.Where("source_id = ?", setting.SourceID).First(&setting).Error; err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
	}
	ok(c, adminPublicSourceDTO{
		SourceID:       setting.SourceID,
		Enabled:        setting.Enabled,
		CredentialMode: setting.CredentialMode,
		BaseURL:        setting.BaseURL,
		SiteConfigured: publicSiteConfigured(setting),
	})
}
