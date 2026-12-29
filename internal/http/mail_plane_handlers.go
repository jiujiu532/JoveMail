package httpapi

import (
	"fmt"
	"math"
	"net/http"
	"strings"
	"time"

	"jovemail/internal/billing"
	appdb "jovemail/internal/db"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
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

type mailPlaneFamilyPatchDTO struct {
	Family       string `json:"family"`
	SellEnabled  *bool  `json:"sell_enabled,omitempty"`
	BindEnabled  *bool  `json:"bind_enabled,omitempty"`
	ReclaimHours *int   `json:"reclaim_hours,omitempty"`
}

type adminMailPlaneSettingsDTO struct {
	Version int64 `json:"version"`
	mailPlaneSettingsDTO
	UpdatedAt time.Time `json:"updated_at"`
}

func (h *Handler) adminMailPlaneSettingsDTO(tx *gorm.DB, settings *models.SystemMailPlaneSettings, families []models.MailPlaneFamilySetting) (adminMailPlaneSettingsDTO, error) {
	base, err := pricedMailPlaneSettingsTx(tx, settings, families)
	if err != nil {
		return adminMailPlaneSettingsDTO{}, err
	}
	return adminMailPlaneSettingsDTO{
		Version:              normalizedPositiveVersion(settings.Revision),
		mailPlaneSettingsDTO: base,
		UpdatedAt:            settings.UpdatedAt,
	}, nil
}

func pricedMailPlaneSettingsTx(tx *gorm.DB, settings *models.SystemMailPlaneSettings, families []models.MailPlaneFamilySetting) (mailPlaneSettingsDTO, error) {
	price, err := billing.Pricing(tx)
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

func (h *Handler) pricedMailPlaneSettings(settings *models.SystemMailPlaneSettings, families []models.MailPlaneFamilySetting) (mailPlaneSettingsDTO, error) {
	return pricedMailPlaneSettingsTx(h.DB, settings, families)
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

func (h *Handler) getAdminMailPlanes(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	settings, families, err := h.loadMailPlaneSettings()
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	out, err := h.adminMailPlaneSettingsDTO(h.DB, settings, families)
	if err != nil {
		walletFailure(c, err)
		return
	}
	ok(c, out)
}

func (h *Handler) patchAdminMailPlanes(c *gin.Context) {
	admin, allowed := h.requireAdminSession(c)
	if !allowed {
		return
	}
	var input struct {
		ExpectedVersion     *int64                    `json:"expected_version"`
		RestoredFromVersion *int64                    `json:"restored_from_version"`
		DomainEnabled       *bool                     `json:"domain_enabled"`
		AdvancedEnabled     *bool                     `json:"advanced_enabled"`
		AdvancedBuyMin      *int                      `json:"advanced_buy_min"`
		AdvancedBuyMax      *int                      `json:"advanced_buy_max"`
		DomainBuyMin        *int                      `json:"domain_buy_min"`
		DomainBuyMax        *int                      `json:"domain_buy_max"`
		DomainTTLMinHours   *int                      `json:"domain_ttl_min_hours"`
		DomainTTLMaxHours   *int                      `json:"domain_ttl_max_hours"`
		Families            []mailPlaneFamilyPatchDTO `json:"families"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	expectedVersion, err := requirePositiveExpectedVersion(input.ExpectedVersion)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	restoredFrom, err := validateRestoredFromVersion(input.RestoredFromVersion, expectedVersion)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	if _, err := appdb.EnsureSystemMailPlaneSettings(h.DB); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	var out adminMailPlaneSettingsDTO
	err = h.DB.Transaction(func(tx *gorm.DB) error {
		var current models.SystemMailPlaneSettings
		if err := lockForUpdate(tx).First(&current, "id = ?", 1).Error; err != nil {
			return err
		}
		currentFamilies, err := appdb.DecodeMailPlaneFamilySettings(current.FamilySettingsJSON)
		if err != nil {
			return err
		}
		currentRev := normalizedPositiveVersion(current.Revision)
		if currentRev != expectedVersion {
			latestDTO, dtoErr := h.adminMailPlaneSettingsDTO(tx, &current, currentFamilies)
			if dtoErr != nil {
				return dtoErr
			}
			return &settingsVersionConflictError{
				CurrentVersion: currentRev,
				Latest:         latestDTO,
				Message:        "mail plane settings changed, reload before saving",
			}
		}

		next := current
		if input.DomainEnabled != nil {
			next.DomainEnabled = *input.DomainEnabled
		}
		if input.AdvancedEnabled != nil {
			next.AdvancedEnabled = *input.AdvancedEnabled
		}
		if input.AdvancedBuyMin != nil || input.AdvancedBuyMax != nil {
			buyMin := next.AdvancedBuyMin
			buyMax := next.AdvancedBuyMax
			if input.AdvancedBuyMin != nil {
				buyMin = *input.AdvancedBuyMin
			}
			if input.AdvancedBuyMax != nil {
				buyMax = *input.AdvancedBuyMax
			}
			if buyMin < 1 || buyMax < buyMin || buyMax > maxMailboxBuyCount {
				return httpStatusError{Status: http.StatusBadRequest, Message: "advanced buy range must satisfy 1 <= min <= max <= 2147483647"}
			}
			next.AdvancedBuyMin = buyMin
			next.AdvancedBuyMax = buyMax
		}
		if input.DomainBuyMin != nil || input.DomainBuyMax != nil {
			buyMin := next.DomainBuyMin
			buyMax := next.DomainBuyMax
			if input.DomainBuyMin != nil {
				buyMin = *input.DomainBuyMin
			}
			if input.DomainBuyMax != nil {
				buyMax = *input.DomainBuyMax
			}
			if buyMin < 1 || buyMax < buyMin || buyMax > maxMailboxBuyCount {
				return httpStatusError{Status: http.StatusBadRequest, Message: "domain buy range must satisfy 1 <= min <= max <= 2147483647"}
			}
			next.DomainBuyMin = buyMin
			next.DomainBuyMax = buyMax
		}
		if input.DomainTTLMinHours != nil || input.DomainTTLMaxHours != nil {
			ttlMin := next.DomainTTLMinHours
			ttlMax := next.DomainTTLMaxHours
			if input.DomainTTLMinHours != nil {
				ttlMin = *input.DomainTTLMinHours
			}
			if input.DomainTTLMaxHours != nil {
				ttlMax = *input.DomainTTLMaxHours
			}
			if ttlMin < 0 || ttlMax < ttlMin || ttlMax > maxMailboxHours {
				return httpStatusError{Status: http.StatusBadRequest, Message: "domain ttl range must satisfy 0 <= min <= max <= 2562047 hours"}
			}
			next.DomainTTLMinHours = ttlMin
			next.DomainTTLMaxHours = ttlMax
		}
		if input.Families != nil {
			merged := append([]models.MailPlaneFamilySetting(nil), currentFamilies...)
			for _, row := range input.Families {
				family := strings.TrimSpace(row.Family)
				if !models.IsRemoteFamily(family) {
					return httpStatusError{Status: http.StatusBadRequest, Message: "unknown remote family"}
				}
				if row.SellEnabled != nil && *row.SellEnabled && family != models.RemoteFamilyOutlook {
					return httpStatusError{Status: http.StatusBadRequest, Message: "only outlook inventory can be enabled for sale"}
				}
				if row.ReclaimHours != nil && (*row.ReclaimHours < 0 || *row.ReclaimHours > maxMailboxHours) {
					return httpStatusError{Status: http.StatusBadRequest, Message: "reclaim_hours must be between 0 and 2562047"}
				}
				replaced := false
				for i, cur := range merged {
					if cur.Family != family {
						continue
					}
					// 按字段精确合并：仅改 bind_enabled 时保持原 sell_enabled 与 reclaim_hours 不变。
					updatedRow := cur
					if row.SellEnabled != nil {
						updatedRow.SellEnabled = *row.SellEnabled
					}
					if row.ReclaimHours != nil {
						updatedRow.ReclaimHours = *row.ReclaimHours
					}
					if row.BindEnabled != nil {
						v := *row.BindEnabled && models.IsManagedRemoteFamily(family)
						updatedRow.BindEnabled = &v
					}
					merged[i] = updatedRow
					replaced = true
					break
				}
				if !replaced {
					newRow := models.MailPlaneFamilySetting{Family: family}
					if row.SellEnabled != nil {
						newRow.SellEnabled = *row.SellEnabled
					}
					if row.ReclaimHours != nil {
						newRow.ReclaimHours = *row.ReclaimHours
					}
					if row.BindEnabled != nil {
						v := *row.BindEnabled && models.IsManagedRemoteFamily(family)
						newRow.BindEnabled = &v
					}
					merged = append(merged, newRow)
				}
			}
			encoded, encErr := appdb.EncodeMailPlaneFamilySettings(merged)
			if encErr != nil {
				return encErr
			}
			next.FamilySettingsJSON = encoded
		}

		// 前端用 PATCH 响应更新缓存；先读定价确保读价失败时整笔事务回滚不落库。
		nextFamilies, decErr := appdb.DecodeMailPlaneFamilySettings(next.FamilySettingsJSON)
		if decErr != nil {
			return decErr
		}
		if _, priceErr := billing.Pricing(tx); priceErr != nil {
			return priceErr
		}

		now := time.Now().UTC()
		baseJSON, snapErr := marshalSafeSnapshot(buildMailPlanesSafeSnapshot(&current, currentFamilies))
		if snapErr != nil {
			return snapErr
		}
		if err := appdb.EnsureSettingsBaselineHistory(tx, models.SettingsConfigHistory{
			Scope:         models.SettingsHistoryScopeMailPlanes,
			ObjectID:      1,
			Version:       currentRev,
			SchemaVersion: models.SettingsHistorySchemaVersionV1,
			SafeSnapshot:  baseJSON,
			ActorID:       0,
			ActorEmail:    "system",
			SavedAt:       baselineSavedAt(current.UpdatedAt, current.CreatedAt, now),
		}); err != nil {
			return err
		}
		if restoredFrom != nil {
			if _, histErr := appdb.GetSettingsHistoryVersion(tx, models.SettingsHistoryScopeMailPlanes, 1, *restoredFrom); histErr != nil {
				return httpStatusError{Status: http.StatusBadRequest, Message: "restored_from_version does not exist"}
			}
		}

		nextRev := currentRev + 1
		res := tx.Model(&models.SystemMailPlaneSettings{}).
			Where("id = ? AND revision = ?", current.ID, current.Revision).
			Updates(map[string]any{
				"domain_enabled":       next.DomainEnabled,
				"advanced_enabled":     next.AdvancedEnabled,
				"advanced_buy_min":     next.AdvancedBuyMin,
				"advanced_buy_max":     next.AdvancedBuyMax,
				"domain_buy_min":       next.DomainBuyMin,
				"domain_buy_max":       next.DomainBuyMax,
				"domain_ttl_min_hours": next.DomainTTLMinHours,
				"domain_ttl_max_hours": next.DomainTTLMaxHours,
				"family_settings_json": next.FamilySettingsJSON,
				"revision":             nextRev,
			})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected != 1 {
			var latest models.SystemMailPlaneSettings
			if reloadErr := tx.First(&latest, "id = ?", 1).Error; reloadErr != nil {
				return reloadErr
			}
			latestFamilies, decLatestErr := appdb.DecodeMailPlaneFamilySettings(latest.FamilySettingsJSON)
			if decLatestErr != nil {
				return decLatestErr
			}
			latestDTO, dtoErr := h.adminMailPlaneSettingsDTO(tx, &latest, latestFamilies)
			if dtoErr != nil {
				return dtoErr
			}
			return &settingsVersionConflictError{
				CurrentVersion: normalizedPositiveVersion(latest.Revision),
				Latest:         latestDTO,
				Message:        "mail plane settings changed, reload before saving",
			}
		}

		var reloaded models.SystemMailPlaneSettings
		if err := tx.First(&reloaded, "id = ?", 1).Error; err != nil {
			return err
		}
		nextJSON, snapErr := marshalSafeSnapshot(buildMailPlanesSafeSnapshot(&reloaded, nextFamilies))
		if snapErr != nil {
			return snapErr
		}
		if err := appdb.RecordSettingsHistory(tx, models.SettingsConfigHistory{
			Scope:               models.SettingsHistoryScopeMailPlanes,
			ObjectID:            1,
			Version:             nextRev,
			SchemaVersion:       models.SettingsHistorySchemaVersionV1,
			SafeSnapshot:        nextJSON,
			ActorID:             admin.ID,
			ActorEmail:          admin.Email,
			RestoredFromVersion: restoredFrom,
			SavedAt:             now,
		}); err != nil {
			return err
		}
		out, err = h.adminMailPlaneSettingsDTO(tx, &reloaded, nextFamilies)
		return err
	})
	if err != nil {
		handleSettingsWriteError(c, err)
		return
	}
	meta := fmt.Sprintf("version=%d", out.Version)
	if restoredFrom != nil {
		meta = fmt.Sprintf("version=%d restored_from=%d", out.Version, *restoredFrom)
	}
	h.audit("mail_planes.patch", actor(c), "system-mail-plane-settings", meta)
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
		// 仅 Outlook 支持库存开售；非 Outlook 类型绝不进入可购目录。
		if family.Family != models.RemoteFamilyOutlook || !family.SellEnabled {
			continue
		}
		kinds := models.ProviderKindsForFamily(family.Family)
		if len(kinds) == 0 {
			continue
		}
		price, err := billing.QuoteRental(h.DB, currentUser(c).ID, family.Family, 1)
		if err != nil {
			walletFailure(c, err)
			return
		}
		item := advancedCatalogItemDTO{
			Family:      family.Family,
			LeaseHours:  family.ReclaimHours,
			UnitCents:   price.UnitCents,
			DiscountBPS: price.DiscountBPS,
			AmountCents: price.AmountCents,
			SellEnabled: price.AmountCents > 0 && poolLeaseDuration(families, family.Family) > 0,
		}
		if item.SellEnabled {
			item.Available, err = countAvailablePoolInventory(h.DB, family.Family)
			if err != nil {
				fail(c, http.StatusInternalServerError, "inventory unavailable")
				return
			}
		}
		items = append(items, item)
	}
	ok(c, advancedCatalogDTO{Items: items})
}
