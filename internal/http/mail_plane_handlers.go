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
	BindEnabled  *bool  `json:"bind_enabled,omitempty"`
	ReclaimHours int    `json:"reclaim_hours"`
}

type mailPlaneSettingsDTO struct {
	DomainEnabled     bool                 `json:"domain_enabled"`
	AdvancedEnabled   bool                 `json:"advanced_enabled"`
	PublicEnabled     bool                 `json:"public_enabled"`
	AdvancedBuyMin    int                  `json:"advanced_buy_min"`
	AdvancedBuyMax    int                  `json:"advanced_buy_max"`
	PublicBuyMin      int                  `json:"public_buy_min"`
	PublicBuyMax      int                  `json:"public_buy_max"`
	PublicTTLMinHours int                  `json:"public_ttl_min_hours"`
	PublicTTLMaxHours int                  `json:"public_ttl_max_hours"`
	DomainBuyMin      int                  `json:"domain_buy_min"`
	DomainBuyMax      int                  `json:"domain_buy_max"`
	DomainTTLMinHours int                  `json:"domain_ttl_min_hours"`
	DomainTTLMaxHours int                  `json:"domain_ttl_max_hours"`
	Families          []mailPlaneFamilyDTO `json:"families"`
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
	buyMin, buyMax := publicBuyRange(settings)
	ttlMin, ttlMax := publicTTLRange(settings)
	domainBuyMin, domainBuyMax := domainBuyRange(settings)
	domainTTLMin, domainTTLMax := domainTTLRange(settings)
	out := mailPlaneSettingsDTO{
		DomainEnabled:     settings.DomainEnabled,
		AdvancedEnabled:   settings.AdvancedEnabled,
		PublicEnabled:     settings.PublicEnabled,
		AdvancedBuyMin:    settings.AdvancedBuyMin,
		AdvancedBuyMax:    settings.AdvancedBuyMax,
		PublicBuyMin:      buyMin,
		PublicBuyMax:      buyMax,
		PublicTTLMinHours: ttlMin,
		PublicTTLMaxHours: ttlMax,
		DomainBuyMin:      domainBuyMin,
		DomainBuyMax:      domainBuyMax,
		DomainTTLMinHours: domainTTLMin,
		DomainTTLMaxHours: domainTTLMax,
		Families:          make([]mailPlaneFamilyDTO, 0, len(families)),
	}
	for _, row := range families {
		bindEnabled := appdb.MailPlaneFamilyBindEnabled(families, row.Family)
		out.Families = append(out.Families, mailPlaneFamilyDTO{
			Family:       row.Family,
			SellEnabled:  row.SellEnabled,
			BindEnabled:  &bindEnabled,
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

func (h *Handler) requireRemoteFamilyBindEnabled(c *gin.Context, family string) bool {
	if h.DB == nil || !h.DB.Migrator().HasTable(&models.SystemMailPlaneSettings{}) {
		if !models.IsManagedRemoteFamily(family) {
			fail(c, http.StatusForbidden, "this external mail provider is disabled by administrator")
			return false
		}
		return true
	}
	_, families, err := h.loadMailPlaneSettings()
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return false
	}
	if !appdb.MailPlaneFamilyBindEnabled(families, family) {
		fail(c, http.StatusForbidden, "this external mail provider is disabled by administrator")
		return false
	}
	return true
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
		DomainEnabled     *bool                `json:"domain_enabled"`
		AdvancedEnabled   *bool                `json:"advanced_enabled"`
		PublicEnabled     *bool                `json:"public_enabled"`
		AdvancedBuyMin    *int                 `json:"advanced_buy_min"`
		AdvancedBuyMax    *int                 `json:"advanced_buy_max"`
		PublicBuyMin      *int                 `json:"public_buy_min"`
		PublicBuyMax      *int                 `json:"public_buy_max"`
		PublicTTLMinHours *int                 `json:"public_ttl_min_hours"`
		PublicTTLMaxHours *int                 `json:"public_ttl_max_hours"`
		DomainBuyMin      *int                 `json:"domain_buy_min"`
		DomainBuyMax      *int                 `json:"domain_buy_max"`
		DomainTTLMinHours *int                 `json:"domain_ttl_min_hours"`
		DomainTTLMaxHours *int                 `json:"domain_ttl_max_hours"`
		Families          []mailPlaneFamilyDTO `json:"families"`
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
	if input.PublicBuyMin != nil || input.PublicBuyMax != nil {
		buyMin := settings.PublicBuyMin
		buyMax := settings.PublicBuyMax
		if input.PublicBuyMin != nil {
			buyMin = *input.PublicBuyMin
		}
		if input.PublicBuyMax != nil {
			buyMax = *input.PublicBuyMax
		}
		if buyMin < 1 || buyMax < buyMin {
			fail(c, http.StatusBadRequest, "public buy range must satisfy min>=1 and max>=min")
			return
		}
		settings.PublicBuyMin = buyMin
		settings.PublicBuyMax = buyMax
	}
	if input.PublicTTLMinHours != nil || input.PublicTTLMaxHours != nil {
		ttlMin := settings.PublicTTLMinHours
		ttlMax := settings.PublicTTLMaxHours
		if input.PublicTTLMinHours != nil {
			ttlMin = *input.PublicTTLMinHours
		}
		if input.PublicTTLMaxHours != nil {
			ttlMax = *input.PublicTTLMaxHours
		}
		if ttlMin < 0 || ttlMax < ttlMin {
			fail(c, http.StatusBadRequest, "public ttl range must satisfy min>=0 and max>=min")
			return
		}
		settings.PublicTTLMinHours = ttlMin
		settings.PublicTTLMaxHours = ttlMax
	}
	if input.DomainBuyMin != nil || input.DomainBuyMax != nil {
		buyMin := settings.DomainBuyMin
		buyMax := settings.DomainBuyMax
		if input.DomainBuyMin != nil {
			buyMin = *input.DomainBuyMin
		}
		if input.DomainBuyMax != nil {
			buyMax = *input.DomainBuyMax
		}
		if buyMin < 1 || buyMax < buyMin {
			fail(c, http.StatusBadRequest, "domain buy range must satisfy min>=1 and max>=min")
			return
		}
		settings.DomainBuyMin = buyMin
		settings.DomainBuyMax = buyMax
	}
	if input.DomainTTLMinHours != nil || input.DomainTTLMaxHours != nil {
		ttlMin := settings.DomainTTLMinHours
		ttlMax := settings.DomainTTLMaxHours
		if input.DomainTTLMinHours != nil {
			ttlMin = *input.DomainTTLMinHours
		}
		if input.DomainTTLMaxHours != nil {
			ttlMax = *input.DomainTTLMaxHours
		}
		if ttlMin < 0 || ttlMax < ttlMin {
			fail(c, http.StatusBadRequest, "domain ttl range must satisfy min>=0 and max>=min")
			return
		}
		settings.DomainTTLMinHours = ttlMin
		settings.DomainTTLMaxHours = ttlMax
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
				if row.BindEnabled != nil {
					v := *row.BindEnabled && models.IsManagedRemoteFamily(family)
					next.BindEnabled = &v
				} else {
					next.BindEnabled = current.BindEnabled
				}
				merged[i] = next
				replaced = true
				break
			}
			if !replaced {
				if row.BindEnabled != nil {
					v := *row.BindEnabled && models.IsManagedRemoteFamily(family)
					next.BindEnabled = &v
				}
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
	settings, families, err := h.loadMailPlaneSettings()
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	items := make([]advancedCatalogItemDTO, 0)
	// 高级邮箱平面关闭时返回空目录，避免继续暴露池库存。
	if !settings.AdvancedEnabled {
		ok(c, advancedCatalogDTO{Items: items})
		return
	}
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
