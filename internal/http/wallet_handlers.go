package httpapi

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"jovemail/internal/billing"
	"jovemail/internal/models"
	"jovemail/internal/quota"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func (h *Handler) registerWalletRoutes(billingGroup, adminGroup *gin.RouterGroup) {
	billingGroup.POST("/billing/exchange", h.exchangeCalls)
	billingGroup.POST("/billing/domain-quote", h.quoteMailboxes)
	adminGroup.POST("/admin/orders/:id/manual-reject", h.rejectClaim)
	adminGroup.POST("/admin/orders/:id/compensate", h.compensateOrder)
	adminGroup.POST("/admin/wallet-operations/:id/settle", h.settleDelivery)
}

func walletFailure(c *gin.Context, err error) {
	var exhausted *quota.ErrQuotaExhausted
	var disabled *quota.ErrUserDisabled
	var status httpStatusError
	switch {
	case errors.As(err, &exhausted):
		failQuota(c, exhausted)
	case errors.As(err, &disabled), errors.Is(err, billing.ErrMailboxSpend):
		fail(c, http.StatusForbidden, "payment not authorized")
	case errors.As(err, &status):
		fail(c, status.Status, status.Message)
	case errors.Is(err, gorm.ErrRecordNotFound):
		fail(c, http.StatusNotFound, "not_found")
	case errors.Is(err, billing.ErrInvalidAmount):
		fail(c, http.StatusBadRequest, billing.ErrInvalidAmount.Error())
	case errors.Is(err, billing.ErrReplayConflict), errors.Is(err, billing.ErrPriceChanged), errors.Is(err, billing.ErrUnconfirmed), errors.Is(err, billing.ErrCoverage), errors.Is(err, billing.ErrInsufficientFunds), errors.Is(err, billing.ErrCallPending):
		fail(c, http.StatusConflict, err.Error())
	default:
		fail(c, http.StatusInternalServerError, "billing operation failed")
	}
}

func (h *Handler) exchangeCalls(c *gin.Context) {
	user, okUser := h.requireLogin(c)
	if !okUser {
		return
	}
	var in struct {
		Ref   string `json:"request_id"`
		Cents int64  `json:"expected_cents"`
		Calls int64  `json:"expected_calls"`
	}
	if c.ShouldBindJSON(&in) != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	op, err := billing.Exchange(h.DB, user.ID, in.Ref, in.Cents, in.Calls)
	if err != nil {
		walletFailure(c, err)
		return
	}
	ok(c, gin.H{"operation_id": op.ID, "request_id": op.Ref, "amount_cents": -op.Cents, "calls": op.Calls})
}

func (in domainPurchaseRequest) order(userID, keyID, domainID uint) billing.DomainOrder {
	// 随机父域、动态主机可能随请求改变。指纹绑定申请参数，重试只回读原结果。
	data, _ := json.Marshal([]string{in.Domain, in.Prefix, in.AddressType, in.Subdomain})
	return billing.DomainOrder{
		UserID: userID, KeyID: keyID, DomainID: domainID, Count: int64(in.Count), Mode: in.PaymentMode,
		RequestID: in.RequestID, ExpectedCents: in.ExpectedCents, ExpectedCovered: in.ExpectedCovered,
		ExpectedUnitCents: in.ExpectedUnitCents, TTLHours: in.TTLHours, Target: string(data),
	}
}

func (h *Handler) quoteMailboxes(c *gin.Context) {
	user, logged := h.requireLogin(c)
	if !logged {
		return
	}
	var in domainPurchaseRequest
	if c.ShouldBindJSON(&in) != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	settings, _, err := h.loadMailPlaneSettings()
	if err != nil {
		walletFailure(c, err)
		return
	}
	lo, hi := domainBuyRange(settings)
	minTTL, maxTTL := domainTTLRange(settings)
	if !settings.DomainEnabled || in.Count < lo || in.Count > hi || in.TTLHours < minTTL || in.TTLHours > maxTTL {
		fail(c, http.StatusConflict, "domain purchase unavailable")
		return
	}
	target, err := h.domainPurchaseTarget(in, &requestActor{User: user}, true)
	if err != nil {
		var status httpStatusError
		if errors.As(err, &status) {
			walletFailure(c, err)
		} else {
			fail(c, http.StatusBadRequest, "domain unavailable")
		}
		return
	}
	q, err := billing.QuoteDomainWithCalendar(h.DB, h.calendar(), in.order(user.ID, 0, target.Domain.ID), h.now())
	if err != nil {
		walletFailure(c, err)
		return
	}
	ok(c, q)
}

func (h *Handler) rejectClaim(c *gin.Context) {
	admin, allowed := h.requireAdminSession(c)
	if !allowed {
		return
	}
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	var in struct {
		Reason string `json:"reason"`
	}
	if err != nil || id == 0 || c.ShouldBindJSON(&in) != nil || strings.TrimSpace(in.Reason) == "" || len(in.Reason) > 240 {
		fail(c, http.StatusBadRequest, "invalid order or reason")
		return
	}
	var order models.Order
	if err := h.DB.First(&order, "id = ? AND provider = ?", id, models.PaymentProviderManual).Error; err != nil {
		walletFailure(c, err)
		return
	}
	meta := mergeOrderMeta(order.MetaJSON, map[string]string{"rejection_reason": strings.TrimSpace(in.Reason), "reviewer_id": strconv.FormatUint(uint64(admin.ID), 10)})
	res := h.DB.Model(&order).Where("status = ?", models.OrderStatusManualReview).Updates(map[string]any{"status": models.OrderStatusCancelled, "meta_json": meta})
	if res.Error != nil {
		walletFailure(c, res.Error)
		return
	}
	if res.RowsAffected != 1 {
		fail(c, http.StatusConflict, "order is not awaiting review")
		return
	}
	order.MetaJSON, order.Status = meta, models.OrderStatusCancelled
	h.audit("billing.order_reject", actor(c), order.OrderNo, "")
	ok(c, billingOrderDTO(&order))
}

func (h *Handler) compensateOrder(c *gin.Context) {
	admin, allowed := h.requireAdminSession(c)
	if !allowed {
		return
	}
	if !admin.IsSiteRoot() {
		apiRouteNotFound(c)
		return
	}
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	var in struct {
		Amount    int64  `json:"amount_cents"`
		Reason    string `json:"reason"`
		RequestID string `json:"request_id"`
	}
	if err != nil || id == 0 || c.ShouldBindJSON(&in) != nil {
		fail(c, http.StatusBadRequest, "invalid compensation")
		return
	}
	op, err := billing.CompensateOrder(h.DB, uint(id), admin.ID, in.RequestID, in.Amount, in.Reason)
	if err != nil {
		walletFailure(c, err)
		return
	}
	ok(c, gin.H{"order_id": id, "operation_id": op.ID, "amount_cents": op.Cents})
}

func (h *Handler) settleDelivery(c *gin.Context) {
	admin, allowed := h.requireAdminSession(c)
	if !allowed {
		return
	}
	if !admin.IsSiteRoot() {
		apiRouteNotFound(c)
		return
	}
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	var in struct {
		UserID uint   `json:"user_id"`
		Due    *int64 `json:"due_cents"`
		Reason string `json:"reason"`
	}
	if err != nil || id == 0 || c.ShouldBindJSON(&in) != nil || in.UserID == 0 {
		fail(c, http.StatusBadRequest, "invalid settlement")
		return
	}
	if err := billing.SettleDelivery(h.DB, in.UserID, uint(id), in.Due, admin.ID, strings.TrimSpace(in.Reason)); err != nil {
		walletFailure(c, err)
		return
	}
	ok(c, gin.H{"operation_id": id, "settled": true})
}
