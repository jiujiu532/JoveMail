package httpapi

import (
	"math"
	"net/http"
	"strings"
	"time"

	"jovemail/internal/billing"
	appdb "jovemail/internal/db"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
)

// 供给保存、目录展示和成交都受接口数量类型与整小时换算上限约束。
const (
	maxMailboxBuyCount = math.MaxInt32
	maxMailboxHours    = int(math.MaxInt64 / int64(time.Hour))
)

type mailPlaneFamilyDTO struct {
	Family       string `json:"family"`
	SellEnabled  bool   `json:"sell_enabled"`
	BindEnabled  *bool  `json:"bind_enabled,omitempty"`
	ReclaimHours int    `json:"reclaim_hours"`
}

type mailPlaneSettingsDTO struct {
	DomainUnitCents   int64                `json:"domain_unit_cents"`
	DomainEnabled     bool                 `json:"domain_enabled"`
	AdvancedEnabled   bool                 `json:"advanced_enabled"`
	AdvancedBuyMin    int                  `json:"advanced_buy_min"`
	AdvancedBuyMax    int                  `json:"advanced_buy_max"`
	DomainBuyMin      int                  `json:"domain_buy_min"`
	DomainBuyMax      int                  `json:"domain_buy_max"`
	DomainTTLMinHours int                  `json:"domain_ttl_min_hours"`
	DomainTTLMaxHours int                  `json:"domain_ttl_max_hours"`
	Families          []mailPlaneFamilyDTO `json:"families"`
}

type advancedCatalogItemDTO struct {
	UnitCents   int64  `json:"unit_cents"`
	DiscountBPS int64  `json:"discount_bps"`
	AmountCents int64  `json:"amount_cents"`
	LeaseHours  int    `json:"lease_hours"`
	Family      string `json:"family"`
	SellEnabled bool   `json:"sell_enabled"`
	Available   int64  `json:"available"`
}

type advancedCatalogDTO struct {
	Items []advancedCatalogItemDTO `json:"items"`
}

func (h *Handler) pricedMailPlaneSettings(settings *models.SystemMailPlaneSettings, families []models.MailPlaneFamilySetting) (mailPlaneSettingsDTO, error) {
	price, err := billing.Pricing(h.DB)
	if err != nil {
		return mailPlaneSettingsDTO{}, err
	}
	domainBuyMin, domainBuyMax := domainBuyRange(settings)
	domainTTLMin, domainTTLMax := domainTTLRange(settings)
	out := mailPlaneSettingsDTO{
		DomainUnitCents:   price.DomainUnitCents,
		DomainEnabled:     settings.DomainEnabled,
		AdvancedEnabled:   settings.AdvancedEnabled,
		AdvancedBuyMin:    settings.AdvancedBuyMin,
		AdvancedBuyMax:    settings.AdvancedBuyMax,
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
	return out, nil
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
	out, err := h.pricedMailPlaneSettings(settings, families)
	if err != nil {
		walletFailure(c, err)
		return
	}
	ok(c, out)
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
		AdvancedBuyMin    *int                 `json:"advanced_buy_min"`
		AdvancedBuyMax    *int                 `json:"advanced_buy_max"`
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
	if input.AdvancedBuyMin != nil || input.AdvancedBuyMax != nil {
		buyMin := settings.AdvancedBuyMin
		buyMax := settings.AdvancedBuyMax
		if input.AdvancedBuyMin != nil {
			buyMin = *input.AdvancedBuyMin
		}
		if input.AdvancedBuyMax != nil {
			buyMax = *input.AdvancedBuyMax
		}
		if buyMin < 1 || buyMax < buyMin || buyMax > maxMailboxBuyCount {
			fail(c, http.StatusBadRequest, "advanced buy range must satisfy 1 <= min <= max <= 2147483647")
			return
		}
		settings.AdvancedBuyMin = buyMin
		settings.AdvancedBuyMax = buyMax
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
		if buyMin < 1 || buyMax < buyMin || buyMax > maxMailboxBuyCount {
			fail(c, http.StatusBadRequest, "domain buy range must satisfy 1 <= min <= max <= 2147483647")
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
		if ttlMin < 0 || ttlMax < ttlMin || ttlMax > maxMailboxHours {
			fail(c, http.StatusBadRequest, "domain ttl range must satisfy 0 <= min <= max <= 2562047 hours")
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
			if row.ReclaimHours < 0 || row.ReclaimHours > maxMailboxHours {
				fail(c, http.StatusBadRequest, "reclaim_hours must be between 0 and 2562047")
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
	// 前端用 PATCH 响应更新 GET 的缓存，先构造完整响应，避免读价失败时配置已生效。
	families, err := appdb.DecodeMailPlaneFamilySettings(settings.FamilySettingsJSON)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	out, err := h.pricedMailPlaneSettings(settings, families)
	if err != nil {
		walletFailure(c, err)
		return
	}
	if err := h.DB.Save(settings).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.audit("mail_planes.patch", actor(c), "system-mail-plane-settings", "")
	ok(c, out)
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
		item := advancedCatalogItemDTO{Family: family.Family, LeaseHours: family.ReclaimHours}
		if family.Family == models.RemoteFamilyOutlook {
			price, err := billing.QuoteRental(h.DB, currentUser(c).ID, family.Family, 1)
			if err != nil {
				walletFailure(c, err)
				return
			}
			item.UnitCents = price.UnitCents
			item.DiscountBPS = price.DiscountBPS
			item.AmountCents = price.AmountCents
			item.SellEnabled = price.AmountCents > 0 && poolLeaseDuration(families, family.Family) > 0
			if item.SellEnabled {
				item.Available, err = countAvailablePoolInventory(h.DB, family.Family)
				if err != nil {
					fail(c, http.StatusInternalServerError, "inventory unavailable")
					return
				}
			}
		}
		items = append(items, item)
	}
	ok(c, advancedCatalogDTO{Items: items})
}
