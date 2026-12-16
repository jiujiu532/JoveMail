package httpapi

import (
	"errors"
	"net/http"
	"strings"
	"time"

	appdb "jovemail/internal/db"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/remotepool"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

type advancedPurchaseRequest struct {
	Family string `json:"family"`
	Count  int    `json:"count"`
}

type advancedPurchaseItemDTO struct {
	ID           uint       `json:"id"`
	Address      string     `json:"address"`
	Family       string     `json:"family"`
	ProviderKind string     `json:"provider_kind"`
	ExpiresAt    *time.Time `json:"expires_at"`
}

type advancedPurchaseDTO struct {
	Items []advancedPurchaseItemDTO `json:"items"`
}

func (h *Handler) purchaseAdvancedCatalog(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var input advancedPurchaseRequest
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	family := strings.TrimSpace(input.Family)
	if family != models.RemoteFamilyOutlook {
		fail(c, http.StatusBadRequest, "outlook is the only purchasable family in this period")
		return
	}

	settings, families, err := h.loadMailPlaneSettings()
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if !settings.AdvancedEnabled {
		fail(c, http.StatusConflict, "advanced plane is disabled")
		return
	}
	if !appdb.MailPlaneFamilySellEnabled(families, family) {
		fail(c, http.StatusConflict, "family is not on sale")
		return
	}

	buyMin := settings.AdvancedBuyMin
	buyMax := settings.AdvancedBuyMax
	if buyMin < 1 {
		buyMin = 1
	}
	if buyMax < buyMin {
		buyMax = 20
	}
	if input.Count < buyMin || input.Count > buyMax {
		fail(c, http.StatusConflict, "count is outside the allowed range")
		return
	}

	available, err := countAvailablePoolInventory(h.DB, family)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if int64(input.Count) > available {
		fail(c, http.StatusConflict, "not enough available inventory")
		return
	}
	if !h.allowWalletRPS(c, walletRPSPlaneAdvanced) {
		return
	}
	n := int64(input.Count)
	if user.Role != models.UserRoleAdmin {
		if err := quota.CanBuy(h.DB, user.ID, quota.PlaneAdvancedSite, n); err != nil {
			var exhausted *quota.ErrQuotaExhausted
			if errors.As(err, &exhausted) {
				failQuota(c, exhausted)
				return
			}
			var disabled *quota.ErrUserDisabled
			if errors.As(err, &disabled) {
				fail(c, http.StatusForbidden, "user disabled")
				return
			}
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
	}

	var expiresAt *time.Time
	reclaimHours := 0
	for _, row := range families {
		if row.Family == family {
			reclaimHours = row.ReclaimHours
			break
		}
	}
	if reclaimHours > 0 {
		t := time.Now().Add(time.Duration(reclaimHours) * time.Hour)
		expiresAt = &t
	}

	var assignments []models.RemotePoolAssignment
	txErr := h.DB.Transaction(func(tx *gorm.DB) error {
		if user.Role != models.UserRoleAdmin {
			if err := quota.Consume(tx, user.ID, quota.DimAdvancedLeaseDaily, n); err != nil {
				return err
			}
		}
		rows, err := remotepool.NewService(tx).AssignMany(user.ID, family, input.Count, expiresAt)
		if err != nil {
			return err
		}
		assignments = rows
		return nil
	})
	if txErr != nil {
		if errors.Is(txErr, remotepool.ErrInsufficientInventory) || errors.Is(txErr, remotepool.ErrPoolUnavailable) {
			fail(c, http.StatusConflict, "not enough available inventory")
			return
		}
		if errors.Is(txErr, remotepool.ErrInvalidAssignment) {
			fail(c, http.StatusBadRequest, "invalid purchase")
			return
		}
		var exhausted *quota.ErrQuotaExhausted
		if errors.As(txErr, &exhausted) {
			failQuota(c, exhausted)
			return
		}
		fail(c, http.StatusInternalServerError, txErr.Error())
		return
	}

	connIDs := make([]uint, 0, len(assignments))
	byConn := make(map[uint]models.RemotePoolAssignment, len(assignments))
	for _, row := range assignments {
		connIDs = append(connIDs, row.RemoteConnectionID)
		byConn[row.RemoteConnectionID] = row
	}
	var conns []models.RemoteConnection
	if len(connIDs) > 0 {
		if err := h.DB.Where("id IN ?", connIDs).Find(&conns).Error; err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
	}
	items := make([]advancedPurchaseItemDTO, 0, len(conns))
	for _, conn := range conns {
		assignment := byConn[conn.ID]
		items = append(items, advancedPurchaseItemDTO{
			ID:           conn.ID,
			Address:      conn.Address,
			Family:       models.RemoteProviderFamily(conn.ProviderKind),
			ProviderKind: conn.ProviderKind,
			ExpiresAt:    assignment.ExpiresAt,
		})
	}
	ok(c, advancedPurchaseDTO{Items: items})
}

func countAvailablePoolInventory(db *gorm.DB, family string) (int64, error) {
	kinds := models.ProviderKindsForFamily(family)
	if db == nil || len(kinds) == 0 {
		return 0, nil
	}
	var available int64
	err := db.Model(&models.RemoteConnection{}).
		Joins("JOIN remote_pools ON remote_pools.id = remote_connections.pool_id").
		Where("remote_connections.access_mode = ?", models.RemoteAccessModePool).
		Where("remote_connections.inventory_status = ?", models.RemotePoolInventoryAvailable).
		Where("remote_connections.provider_kind IN ?", kinds).
		Where("remote_pools.enabled = ?", true).
		Count(&available).Error
	return available, err
}
