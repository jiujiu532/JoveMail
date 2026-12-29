package httpapi

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"jovemail/internal/billing"
	appdb "jovemail/internal/db"
	"jovemail/internal/models"
	"jovemail/internal/remotepool"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

type advancedPurchaseRequest struct {
	RequestID     string `json:"request_id"`
	ExpectedCents int64  `json:"expected_cents"`
	ExpectedHours int    `json:"expected_hours"`
	TermsVersion  string `json:"terms_version"`
	Family        string `json:"family"`
	Count         int    `json:"count"`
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

// 只接受站点为该类型配置的正时长，不能由购买者指定，也不把配置缺失解释为永久租用。
func poolLeaseDuration(families []models.MailPlaneFamilySetting, family string) time.Duration {
	for _, row := range families {
		if row.Family == family && row.ReclaimHours > 0 && row.ReclaimHours <= maxMailboxHours {
			return time.Duration(row.ReclaimHours) * time.Hour
		}
	}
	return 0
}

// 只有新单才受当前货架、数量范围和固定租期约束。使用调用方的事务连接。
func (in advancedPurchaseRequest) rentalLease(tx *gorm.DB) (time.Duration, error) {
	settings, families, err := (&Handler{DB: tx}).loadMailPlaneSettings()
	if err != nil {
		return 0, err
	}
	if !settings.AdvancedEnabled {
		return 0, httpStatusError{Status: http.StatusConflict, Message: "advanced plane is disabled"}
	}
	if !appdb.MailPlaneFamilySellEnabled(families, in.Family) {
		return 0, httpStatusError{Status: http.StatusConflict, Message: "family is not on sale"}
	}
	lease := poolLeaseDuration(families, in.Family)
	if lease <= 0 {
		return 0, httpStatusError{Status: http.StatusConflict, Message: "fixed lease duration is not configured"}
	}
	if in.Count < settings.AdvancedBuyMin || in.Count > settings.AdvancedBuyMax {
		return 0, httpStatusError{Status: http.StatusConflict, Message: "count is outside the allowed range"}
	}
	return lease, nil
}

func (h *Handler) purchaseAdvancedCatalog(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var input advancedPurchaseRequest
	decoder := json.NewDecoder(c.Request.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&input); err != nil || decoder.Decode(new(any)) != io.EOF {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	input.Family = strings.TrimSpace(input.Family)
	if input.Family != models.RemoteFamilyOutlook {
		fail(c, http.StatusBadRequest, "outlook is the only purchasable family in this period")
		return
	}

	if !h.allowWalletRPS(c, walletRPSPlaneAdvanced) {
		return
	}
	// 未提供请求号时不可能是已付重试，保留原有的停售和数量错误提示。
	if input.RequestID == "" {
		if _, err := input.rentalLease(h.DB); err != nil {
			walletFailure(c, err)
		} else {
			fail(c, http.StatusBadRequest, "request_id is required")
		}
		return
	}
	if !h.requirePurchaseConsent(c, "inventory", input.TermsVersion) {
		return
	}
	var assignments []models.RemotePoolAssignment
	cal := h.calendar()
	now := h.now()
	txErr := h.DB.Transaction(func(tx *gorm.DB) error {
		order := billing.RentalOrder{
			UserID: user.ID, Family: input.Family, Count: input.Count, RequestID: input.RequestID,
			ExpectedCents: input.ExpectedCents, ExpectedHours: input.ExpectedHours, LeaseForNewOrder: input.rentalLease,
		}
		rows, err := billing.RentInventoryAt(appdb.WithCalendar(tx, cal), order, now, func(lease time.Duration) ([]models.RemotePoolAssignment, error) {
			return remotepool.NewService(tx).AssignManyFor(user.ID, input.Family, input.Count, lease)
		})
		if err != nil {
			return err
		}
		assignments = rows
		return nil
	})
	if txErr != nil {
		if errors.Is(txErr, remotepool.ErrInsufficientInventory) || errors.Is(txErr, remotepool.ErrPoolUnavailable) || errors.Is(txErr, remotepool.ErrConnectionBusy) {
			fail(c, http.StatusConflict, "not enough available inventory")
			return
		}
		if errors.Is(txErr, remotepool.ErrInvalidAssignment) {
			fail(c, http.StatusBadRequest, "invalid purchase")
			return
		}
		walletFailure(c, txErr)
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
		if err := h.DB.Select("id, address, provider_kind, pool_id, access_mode, access_generation, inventory_status").Where("id IN ?", connIDs).Find(&conns).Error; err != nil {
			fail(c, http.StatusInternalServerError, "failed to load inventory")
			return
		}
	}
	if len(conns) != input.Count {
		walletFailure(c, billing.ErrUnconfirmed)
		return
	}
	items := make([]advancedPurchaseItemDTO, 0, len(conns))
	for _, conn := range conns {
		assignment := byConn[conn.ID]
		if !assignment.IsActive() || !assignment.Matches(conn) {
			walletFailure(c, billing.ErrUnconfirmed)
			return
		}
		items = append(items, advancedPurchaseItemDTO{
			ID:           conn.ID,
			Address:      conn.Address,
			Family:       models.RemoteProviderFamily(conn.ProviderKind),
			ProviderKind: conn.ProviderKind,
			ExpiresAt:    remoteLeaseExpiry(assignment.ExpiresAt),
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
	err := remotepool.AvailableInventory(db, family).Count(&available).Error
	return available, err
}
