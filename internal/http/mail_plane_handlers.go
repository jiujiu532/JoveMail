package httpapi

import (
	"net/http"
	"strings"

	appdb "jovemail/internal/db"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
)

type mailPlaneFamilyDTO struct {
	Family       string `json:"family"`
	SellEnabled  bool   `json:"sell_enabled"`
	ReclaimHours int    `json:"reclaim_hours"`
}

type mailPlaneSettingsDTO struct {
	DomainEnabled   bool                 `json:"domain_enabled"`
	AdvancedEnabled bool                 `json:"advanced_enabled"`
	PublicEnabled   bool                 `json:"public_enabled"`
	AdvancedBuyMin  int                  `json:"advanced_buy_min"`
	AdvancedBuyMax  int                  `json:"advanced_buy_max"`
	Families        []mailPlaneFamilyDTO `json:"families"`
}

type advancedCatalogItemDTO struct {
	Family      string `json:"family"`
	SellEnabled bool   `json:"sell_enabled"`
	Available   int64  `json:"available"`
}

type advancedCatalogDTO struct {
	Items []advancedCatalogItemDTO `json:"items"`
}

func toMailPlaneSettingsDTO(settings *models.SystemMailPlaneSettings, families []models.MailPlaneFamilySetting) mailPlaneSettingsDTO {
	out := mailPlaneSettingsDTO{
		DomainEnabled:   settings.DomainEnabled,
		AdvancedEnabled: settings.AdvancedEnabled,
		PublicEnabled:   settings.PublicEnabled,
		AdvancedBuyMin:  settings.AdvancedBuyMin,
		AdvancedBuyMax:  settings.AdvancedBuyMax,
		Families:        make([]mailPlaneFamilyDTO, 0, len(families)),
	}
	for _, row := range families {
		out.Families = append(out.Families, mailPlaneFamilyDTO{
			Family:       row.Family,
			SellEnabled:  row.SellEnabled,
			ReclaimHours: row.ReclaimHours,
		})
	}
	return out
}

func (h *Handler) loadMailPlaneSettings() (*models.SystemMailPlaneSettings, []models.MailPlaneFamilySetting, error) {
	settings, err := appdb.EnsureSystemMailPlaneSettings(h.DB)
	if err != nil {
		return nil, nil, err
	}
	families, err := appdb.DecodeMailPlaneFamilySettings(settings.FamilySettingsJSON)
	if err != nil {
		return nil, nil, err
	}
	return settings, families, nil
}

func (h *Handler) getMailPlanes(c *gin.Context) {
	if _, loggedIn := h.requireLogin(c); !loggedIn {
		return
	}
	settings, families, err := h.loadMailPlaneSettings()
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, toMailPlaneSettingsDTO(settings, families))
}

func (h *Handler) patchAdminMailPlanes(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	settings, err := appdb.EnsureSystemMailPlaneSettings(h.DB)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	var input struct {
		DomainEnabled   *bool                `json:"domain_enabled"`
		AdvancedEnabled *bool                `json:"advanced_enabled"`
		PublicEnabled   *bool                `json:"public_enabled"`
		AdvancedBuyMin  *int                 `json:"advanced_buy_min"`
		AdvancedBuyMax  *int                 `json:"advanced_buy_max"`
		Families        []mailPlaneFamilyDTO `json:"families"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if input.DomainEnabled != nil {
		settings.DomainEnabled = *input.DomainEnabled
	}
	if input.AdvancedEnabled != nil {
		settings.AdvancedEnabled = *input.AdvancedEnabled
	}
	if input.PublicEnabled != nil {
		settings.PublicEnabled = *input.PublicEnabled
	}
	if input.AdvancedBuyMin != nil || input.AdvancedBuyMax != nil {
		buyMin := settings.AdvancedBuyMin
		buyMax := settings.AdvancedBuyMax
		if input.AdvancedBuyMin != nil {
			buyMin = *input.AdvancedBuyMin
		}
		if input.AdvancedBuyMax != nil {
			buyMax = *input.AdvancedBuyMax
		}
		if buyMin < 1 || buyMax < buyMin {
			fail(c, http.StatusBadRequest, "advanced buy range must satisfy min>=1 and max>=min")
			return
		}
		settings.AdvancedBuyMin = buyMin
		settings.AdvancedBuyMax = buyMax
	}
	if input.Families != nil {
		existing, err := appdb.DecodeMailPlaneFamilySettings(settings.FamilySettingsJSON)
		if err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		merged := existing
		for _, row := range input.Families {
			family := strings.TrimSpace(row.Family)
			if !models.IsRemoteFamily(family) {
				fail(c, http.StatusBadRequest, "unknown remote family")
				return
			}
			if row.ReclaimHours < 0 {
				fail(c, http.StatusBadRequest, "reclaim_hours must be zero or greater")
				return
			}
			next := models.MailPlaneFamilySetting{
				Family:       family,
				SellEnabled:  row.SellEnabled,
				ReclaimHours: row.ReclaimHours,
			}
			replaced := false
			for i, current := range merged {
				if current.Family != family {
					continue
				}
				merged[i] = next
				replaced = true
				break
			}
			if !replaced {
				merged = append(merged, next)
			}
		}
		encoded, err := appdb.EncodeMailPlaneFamilySettings(merged)
		if err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		settings.FamilySettingsJSON = encoded
	}
	if err := h.DB.Save(settings).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	normalized, err := appdb.EnsureSystemMailPlaneSettings(h.DB)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	families, err := appdb.DecodeMailPlaneFamilySettings(normalized.FamilySettingsJSON)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.audit("mail_planes.patch", actor(c), "system-mail-plane-settings", "")
	ok(c, toMailPlaneSettingsDTO(normalized, families))
}

func (h *Handler) getAdvancedCatalog(c *gin.Context) {
	if _, loggedIn := h.requireLogin(c); !loggedIn {
		return
	}
	_, families, err := h.loadMailPlaneSettings()
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	items := make([]advancedCatalogItemDTO, 0)
	for _, family := range families {
		if !family.SellEnabled {
			continue
		}
		kinds := models.ProviderKindsForFamily(family.Family)
		if len(kinds) == 0 {
			continue
		}
		var available int64
		if err := h.DB.Model(&models.RemoteConnection{}).
			Joins("JOIN remote_pools ON remote_pools.id = remote_connections.pool_id").
			Where("remote_connections.access_mode = ?", models.RemoteAccessModePool).
			Where("remote_connections.inventory_status = ?", models.RemotePoolInventoryAvailable).
			Where("remote_connections.provider_kind IN ?", kinds).
			Where("remote_pools.enabled = ?", true).
			Count(&available).Error; err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		items = append(items, advancedCatalogItemDTO{
			Family:      family.Family,
			SellEnabled: true,
			Available:   available,
		})
	}
	ok(c, advancedCatalogDTO{Items: items})
}
