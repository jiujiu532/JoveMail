package httpapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/billing"
	"jovemail/internal/db"
	"jovemail/internal/models"
	quotaPkg "jovemail/internal/quota"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

const billingOrderTTL = 30 * time.Minute

const defaultManualClaimNote = "请按平台公告的转账方式完成付款后，在本页提交订单号与付款凭证备注，等待管理员核销开通。"

type checkoutInput struct {
	Kind          string `json:"kind"`
	RequestID     string `json:"request_id"`
	ExpectedCents int64  `json:"expected_cents"`
	PlanID        uint   `json:"plan_id"`
	Duration      string `json:"duration"`
	Provider      string `json:"provider"`
}

// GET /api/plans — 公开定价目录：仅返回在售且上架的套餐，QuotaJSON 原样透出。
func (h *Handler) listPublicPlans(c *gin.Context) {
	var plans []models.Plan
	if err := h.DB.Where("is_active = ? AND listed = ?", true, true).Order("sort_order ASC, id ASC").Find(&plans).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, gin.H{"plans": plans})
}

// POST /api/billing/checkout — 服务端算价建单。expected_cents 仅用于复核本次确认的金额。
func (h *Handler) createBillingCheckout(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var input checkoutInput
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	settings, err := db.EnsureBillingSettings(h.DB)
	if err != nil {
		walletFailure(c, err)
		return
	}
	duration := strings.ToLower(strings.TrimSpace(input.Duration))
	var plan models.Plan
	subject := "JoveMail wallet top-up"
	if input.Kind == "" {
		input.Kind = "plan"
	}
	switch input.Kind {
	case "topup":
		if duration != "" || input.PlanID != 0 {
			walletFailure(c, billing.ErrPriceChanged)
			return
		}
	case "plan":
		if !billing.IsValidDuration(duration) {
			fail(c, http.StatusBadRequest, "duration must be monthly, quarterly or yearly")
			return
		}
		// 此处只取展示信息。事务内先核对重放，新单再按锁定的套餐价格复核确认金额。
		if err := h.DB.Select("id", "code", "name").First(&plan, "id = ?", input.PlanID).Error; err != nil {
			walletFailure(c, err)
			return
		}
		subject = billing.OrderSubject(plan, duration)
	default:
		fail(c, http.StatusBadRequest, "invalid order kind")
		return
	}
	providerName := strings.ToLower(strings.TrimSpace(input.Provider))
	if providerName == "" {
		if billingEpayConfigured(settings) {
			providerName = models.PaymentProviderEpay
		} else {
			providerName = models.PaymentProviderManual
		}
	}
	switch providerName {
	case models.PaymentProviderWallet:
		if input.Kind != "plan" {
			walletFailure(c, billing.ErrInvalidAmount)
			return
		}
		order, err := billing.PurchasePlan(h.DB, user.ID, plan.ID, duration, input.RequestID, input.ExpectedCents)
		if err != nil {
			walletFailure(c, err)
			return
		}
		created(c, gin.H{"order": billingOrderDTO(&order), "provider": providerName})
		return
	case models.PaymentProviderEpay:
		if !billingEpayConfigured(settings) {
			fail(c, http.StatusBadRequest, "payment provider is not available")
			return
		}
	case models.PaymentProviderManual:
	default:
		fail(c, http.StatusBadRequest, "unsupported payment provider")
		return
	}

	orderNo, err := billing.NewOrderNo(h.DB)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	order := models.Order{
		Kind:        input.Kind,
		OrderNo:     orderNo,
		UserID:      user.ID,
		PlanID:      plan.ID,
		Duration:    duration,
		AmountCents: input.ExpectedCents,
		Status:      models.OrderStatusPending,
		Provider:    providerName,
		ExpireAt:    time.Now().Add(billingOrderTTL),
	}
	var epay billing.EpayProvider
	if providerName == models.PaymentProviderEpay {
		epay = billing.NewEpayProvider(settings.EpayGatewayURL, settings.EpayPID, h.openSecret(settings.EpayKey), settings.EpayChannel)
		if epay.Key == "" {
			fail(c, http.StatusBadRequest, "payment provider is not available")
			return
		}
	}
	// 重试应使用原订单编号签发跳转地址，已取消或已完成的订单不再提示付款。
	superseded, err := billing.ReplacePending(h.DB, &order, input.RequestID)
	if err != nil {
		walletFailure(c, err)
		return
	}
	data := gin.H{"order": billingOrderDTO(&order), "provider": providerName}
	if order.Status == models.OrderStatusPending && order.ExpireAt.After(time.Now()) {
		switch providerName {
		case models.PaymentProviderEpay:
			base := strings.TrimRight(strings.TrimSpace(h.Config.PublicBaseURL), "/")
			initiation, err := epay.CreatePayment(order, billing.PaymentRequest{
				NotifyURL: base + "/api/callbacks/payments/epay",
				ReturnURL: base + "/#/billing",
				Subject:   subject,
			})
			if err != nil {
				walletFailure(c, err)
				return
			}
			data["pay_url"] = initiation.PayURL
		case models.PaymentProviderManual:
			note := strings.TrimSpace(settings.ManualClaimNote)
			if note == "" {
				note = defaultManualClaimNote
			}
			data["instructions"] = note
		}
	}
	if order.OrderNo != orderNo {
		created(c, data)
		return
	}
	if len(superseded) > 0 {
		h.audit("billing.checkout_superseded", actor(c), order.OrderNo, strings.Join(superseded, ","))
	}
	h.audit("billing.checkout", actor(c), order.OrderNo,
		fmt.Sprintf("plan=%s duration=%s amount_cents=%d provider=%s", plan.Code, duration, order.AmountCents, providerName))
	created(c, data)
}

// POST /api/billing/manual-claim — 对本人的 pending 单提交付款凭证，转人工审核。
func (h *Handler) createManualClaim(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var input struct {
		OrderNo string `json:"order_no"`
		Note    string `json:"note"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	orderNo := strings.TrimSpace(input.OrderNo)
	note := strings.TrimSpace(input.Note)
	if orderNo == "" || note == "" {
		fail(c, http.StatusBadRequest, "order_no and note are required")
		return
	}
	if len(note) > 500 {
		fail(c, http.StatusBadRequest, "note is too long")
		return
	}
	var order models.Order
	if err := h.DB.First(&order, "order_no = ? AND user_id = ?", orderNo, user.ID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusNotFound, "order not found")
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	metaJSON := mergeOrderMeta(order.MetaJSON, map[string]string{"claim_note": note})
	res := h.DB.Model(&models.Order{}).
		Where("id = ? AND provider = ? AND status = ? AND expire_at > ?", order.ID, models.PaymentProviderManual, models.OrderStatusPending, time.Now()).
		Updates(map[string]interface{}{
			"status":     models.OrderStatusManualReview,
			"meta_json":  metaJSON,
			"updated_at": time.Now(),
		})
	if res.Error != nil {
		fail(c, http.StatusInternalServerError, res.Error.Error())
		return
	}
	if res.RowsAffected == 0 {
		fail(c, http.StatusConflict, "order is not awaiting payment")
		return
	}
	if err := h.DB.First(&order, order.ID).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.audit("billing.manual_claim", actor(c), order.OrderNo, "")
	ok(c, billingOrderDTO(&order))
}

// GET /api/billing/orders — 本人订单分页。
func (h *Handler) listBillingOrders(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	page := parsePage(c.Query("page"))
	perPage := parseLimit(c.Query("per_page"), 10, 100)
	query := h.DB.Model(&models.Order{}).Where("user_id = ?", user.ID)
	var total int64
	if err := query.Session(&gorm.Session{}).Count(&total).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	totalPages := pageCount(total, perPage)
	if page > totalPages {
		page = totalPages
	}
	var orders []models.Order
	if err := query.Session(&gorm.Session{}).
		Order("id DESC").
		Offset((page - 1) * perPage).
		Limit(perPage).
		Find(&orders).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	planNameByID := h.planNamesByID(orders)
	items := make([]gin.H, 0, len(orders))
	for i := range orders {
		dto := billingOrderDTO(&orders[i])
		dto["plan_name"] = planNameByID[orders[i].PlanID]
		items = append(items, dto)
	}
	ok(c, gin.H{
		"items":       items,
		"page":        page,
		"per_page":    perPage,
		"total":       total,
		"total_pages": totalPages,
	})
}

// GET /api/billing/balance — 余额（SUM ledger）+ 流水分页。
func (h *Handler) getBillingBalance(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	balance, spendable, err := billing.WalletBalances(h.DB, user.ID)
	if err != nil {
		walletFailure(c, err)
		return
	}
	price, err := billing.Pricing(h.DB)
	if err != nil {
		walletFailure(c, err)
		return
	}
	now := time.Now()
	plan, expiry, err := quotaPkg.MembershipAt(h.DB, user, now)
	if err != nil {
		walletFailure(c, err)
		return
	}
	remaining, reset, err := billing.DomainAllowance(h.DB, user, now)
	if err != nil {
		walletFailure(c, err)
		return
	}
	page := parsePage(c.Query("page"))
	perPage := parseLimit(c.Query("per_page"), 10, 100)
	query := billing.WalletEntries(h.DB, user.ID)
	var total int64
	if err := query.Session(&gorm.Session{}).Count(&total).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	totalPages := pageCount(total, perPage)
	if page > totalPages {
		page = totalPages
	}
	var entries []models.CreditLedger
	if err := query.Session(&gorm.Session{}).
		Order("id DESC").
		Offset((page - 1) * perPage).
		Limit(perPage).
		Find(&entries).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	items := make([]gin.H, 0, len(entries))
	for _, entry := range entries {
		items = append(items, gin.H{
			"id":           entry.ID,
			"delta_cents":  entry.DeltaCents,
			"delta_calls":  entry.DeltaCalls,
			"api_key_id":   entry.APIKeyID,
			"operation_id": entry.OperationID,
			"order_id":     entry.OrderID,
			"note":         entry.Note,
			"reason":       entry.Reason,
			"ref_id":       entry.RefID,
			"created_at":   entry.CreatedAt,
		})
	}
	ok(c, gin.H{
		"balance_cents":         balance.Cents,
		"api_calls":             balance.Calls,
		"api_pack_calls":        price.APIPackCalls,
		"api_pack_cents":        price.APIPackCents,
		"topup_cents":           price.TopupCents,
		"domain_unit_cents":     price.DomainUnitCents,
		"outlook_unit_cents":    price.OutlookUnitCents,
		"domain_free_remaining": remaining,
		"domain_free_reset_at":  reset,
		"exchange_available":    price.APIPackCents > 0 && price.APIPackCalls > 0 && spendable.Cents >= price.APIPackCents,
		"effective_plan":        plan,
		"plan_expires_at":       expiry,
		"entries": gin.H{
			"items":       items,
			"page":        page,
			"per_page":    perPage,
			"total":       total,
			"total_pages": totalPages,
		},
	})
}

// GET /api/callbacks/payments/epay — 匿名网关回调：验签 → 金额比对 → 幂等开通 → 纯文本应答。
func (h *Handler) epayPaymentCallback(c *gin.Context) {
	settings, err := db.EnsureBillingSettings(h.DB)
	if err != nil {
		c.String(http.StatusInternalServerError, "fail")
		return
	}
	if !billingEpayConfigured(settings) {
		c.String(http.StatusBadRequest, "fail")
		return
	}
	provider := billing.NewEpayProvider(
		settings.EpayGatewayURL, settings.EpayPID, h.openSecret(settings.EpayKey), settings.EpayChannel,
	)
	params := map[string]string{}
	for key, values := range c.Request.URL.Query() {
		if len(values) > 0 {
			params[key] = values[0]
		}
	}
	result, err := provider.VerifyCallback(params)
	if err != nil {
		// 验签失败不回显内部细节，避免给伪造方任何签名信息。
		c.String(http.StatusBadRequest, "fail")
		return
	}
	if !result.Paid || result.OrderNo == "" {
		c.String(http.StatusOK, "success")
		return
	}
	var order models.Order
	if err := h.DB.First(&order, "order_no = ?", result.OrderNo).Error; err != nil {
		c.String(http.StatusBadRequest, "fail")
		return
	}
	if order.Provider != models.PaymentProviderEpay || result.AmountCents <= 0 || result.AmountCents != order.AmountCents {
		c.String(http.StatusBadRequest, "fail")
		return
	}
	_, status, err := billing.FulfillOrder(h.DB, result.OrderNo, result.ProviderTradeNo)
	if err != nil {
		c.String(http.StatusInternalServerError, "fail")
		return
	}
	switch status {
	case billing.FulfillNew:
		h.audit("billing.order_paid", "payment:"+models.PaymentProviderEpay, order.OrderNo,
			fmt.Sprintf("trade_no=%s amount_cents=%d", result.ProviderTradeNo, order.AmountCents))
		c.String(http.StatusOK, "success")
	case billing.FulfillAlready:
		// 回调重放：幂等命中，不重复入账、不重复审计。
		c.String(http.StatusOK, "success")
	default:
		c.String(http.StatusBadRequest, "fail")
	}
}

// ---- admin ----

func (h *Handler) adminListPlans(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	var plans []models.Plan
	if err := h.DB.Order("sort_order ASC, id ASC").Find(&plans).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, gin.H{"plans": plans})
}

type adminPlanInput struct {
	RentalDiscountBPS   *int64  `json:"rental_discount_bps"`
	Tier                *int    `json:"tier"`
	DomainFreeMonthly   *int64  `json:"domain_free_monthly"`
	Code                *string `json:"code"`
	Name                *string `json:"name"`
	Tagline             *string `json:"tagline"`
	SortOrder           *int    `json:"sort_order"`
	IsActive            *bool   `json:"is_active"`
	Featured            *bool   `json:"featured"`
	Listed              *bool   `json:"listed"`
	PriceMonthlyCents   *int64  `json:"price_monthly_cents"`
	PriceQuarterlyCents *int64  `json:"price_quarterly_cents"`
	PriceYearlyCents    *int64  `json:"price_yearly_cents"`
	QuotaJSON           *string `json:"quota_json"`
	DurationDays        *int64  `json:"duration_days"`
}

// POST /api/admin/plans — 套餐 CRUD。
func (h *Handler) adminCreatePlan(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	var input adminPlanInput
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if input.Code == nil || strings.TrimSpace(*input.Code) == "" {
		fail(c, http.StatusBadRequest, "code is required")
		return
	}
	code := strings.TrimSpace(*input.Code)
	if len(code) > 40 {
		fail(c, http.StatusBadRequest, "code is too long")
		return
	}
	var count int64
	if err := h.DB.Model(&models.Plan{}).Where("code = ?", code).Count(&count).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if count > 0 {
		fail(c, http.StatusBadRequest, "plan code already exists")
		return
	}
	quotaJSON, err := normalizePlanQuotaJSON(input.QuotaJSON)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	if err := validatePlanPrices(input); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	isActive := true
	if input.IsActive != nil {
		isActive = *input.IsActive
	}
	featured := false
	if input.Featured != nil {
		featured = *input.Featured
	}
	listed := true
	if input.Listed != nil {
		listed = *input.Listed
	}
	tagline := strings.TrimSpace(pointerValue(input.Tagline))
	if len(tagline) > 160 {
		fail(c, http.StatusBadRequest, "tagline is too long")
		return
	}
	plan := models.Plan{
		Tier:                pointerIntValue(input.Tier),
		DomainFreeMonthly:   pointerInt64Value(input.DomainFreeMonthly),
		RentalDiscountBPS:   pointerInt64Value(input.RentalDiscountBPS),
		Code:                code,
		Name:                strings.TrimSpace(pointerValue(input.Name)),
		Tagline:             tagline,
		SortOrder:           pointerIntValue(input.SortOrder),
		IsActive:            isActive,
		Featured:            featured,
		Listed:              listed,
		PriceMonthlyCents:   pointerInt64Value(input.PriceMonthlyCents),
		PriceQuarterlyCents: pointerInt64Value(input.PriceQuarterlyCents),
		PriceYearlyCents:    pointerInt64Value(input.PriceYearlyCents),
		QuotaJSON:           quotaJSON,
		DurationDays:        pointerInt64Value(input.DurationDays),
	}
	if plan.DurationDays < 0 {
		fail(c, http.StatusBadRequest, "duration_days must be zero or greater")
		return
	}
	if err := h.DB.Create(&plan).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	// GORM 对 default:true 会跳过显式 false，Create 后内存字段也会被默认值覆盖。
	// 必须以入参意图值补写，不能看 plan.IsActive / plan.Listed。
	if !isActive || !listed {
		updates := map[string]any{}
		if !isActive {
			updates["is_active"] = false
		}
		if !listed {
			updates["listed"] = false
		}
		if err := h.DB.Model(&plan).Updates(updates).Error; err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		plan.IsActive = isActive
		plan.Listed = listed
	}
	h.audit("billing.plan_create", actor(c), plan.Code, fmt.Sprintf("id=%d", plan.ID))
	ok(c, plan)
}

// PATCH /api/admin/plans/:id — 套餐局部更新。
func (h *Handler) adminPatchPlan(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	id, err := strconv.ParseUint(strings.TrimSpace(c.Param("id")), 10, 64)
	if err != nil {
		fail(c, http.StatusBadRequest, "invalid id")
		return
	}
	var plan models.Plan
	if err := h.DB.First(&plan, id).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusNotFound, "plan not found")
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	var input adminPlanInput
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if input.Code != nil {
		code := strings.TrimSpace(*input.Code)
		if code == "" || len(code) > 40 {
			fail(c, http.StatusBadRequest, "code must be 1-40 characters")
			return
		}
		var count int64
		if err := h.DB.Model(&models.Plan{}).Where("code = ? AND id <> ?", code, plan.ID).Count(&count).Error; err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		if count > 0 {
			fail(c, http.StatusBadRequest, "plan code already exists")
			return
		}
		plan.Code = code
	}
	if input.Name != nil {
		plan.Name = strings.TrimSpace(*input.Name)
	}
	if input.Tagline != nil {
		tagline := strings.TrimSpace(*input.Tagline)
		if len(tagline) > 160 {
			fail(c, http.StatusBadRequest, "tagline is too long")
			return
		}
		plan.Tagline = tagline
	}
	if input.RentalDiscountBPS != nil {
		plan.RentalDiscountBPS = *input.RentalDiscountBPS
	}
	if input.Tier != nil {
		plan.Tier = *input.Tier
	}
	if input.DomainFreeMonthly != nil {
		plan.DomainFreeMonthly = *input.DomainFreeMonthly
	}
	if input.SortOrder != nil {
		plan.SortOrder = *input.SortOrder
	}
	if input.IsActive != nil {
		plan.IsActive = *input.IsActive
	}
	if input.Featured != nil {
		plan.Featured = *input.Featured
	}
	if input.Listed != nil {
		plan.Listed = *input.Listed
	}
	if err := validatePlanPrices(input); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	// 局部更新语义：未携带的价格字段保持原值，不得清零。
	if input.PriceMonthlyCents != nil {
		plan.PriceMonthlyCents = *input.PriceMonthlyCents
	}
	if input.PriceQuarterlyCents != nil {
		plan.PriceQuarterlyCents = *input.PriceQuarterlyCents
	}
	if input.PriceYearlyCents != nil {
		plan.PriceYearlyCents = *input.PriceYearlyCents
	}
	if input.QuotaJSON != nil {
		quotaJSON, err := normalizePlanQuotaJSON(input.QuotaJSON)
		if err != nil {
			fail(c, http.StatusBadRequest, err.Error())
			return
		}
		plan.QuotaJSON = quotaJSON
	}
	if input.DurationDays != nil {
		if *input.DurationDays < 0 {
			fail(c, http.StatusBadRequest, "duration_days must be zero or greater")
			return
		}
		plan.DurationDays = *input.DurationDays
	}
	if err := h.DB.Save(&plan).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.audit("billing.plan_patch", actor(c), plan.Code, fmt.Sprintf("id=%d", plan.ID))
	ok(c, plan)
}

// GET /api/admin/orders — 全量订单分页，可按 status 过滤。
func (h *Handler) adminListOrders(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	page := parsePage(c.Query("page"))
	perPage := parseLimit(c.Query("per_page"), 10, 100)
	query := h.DB.Model(&models.Order{})
	if status := strings.TrimSpace(c.Query("status")); status != "" {
		query = query.Where("status = ?", status)
	}
	var total int64
	if err := query.Session(&gorm.Session{}).Count(&total).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	totalPages := pageCount(total, perPage)
	if page > totalPages {
		page = totalPages
	}
	var orders []models.Order
	if err := query.Session(&gorm.Session{}).
		Order("id DESC").
		Offset((page - 1) * perPage).
		Limit(perPage).
		Find(&orders).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	// admin 列表附 user_email / plan_name：审批场景需要一眼看出谁买了什么（UX-1）。
	userEmailByID := h.userEmailsByID(orders)
	planNameByID := h.planNamesByID(orders)
	items := make([]gin.H, 0, len(orders))
	for i := range orders {
		dto := billingOrderDTO(&orders[i])
		dto["user_email"] = userEmailByID[orders[i].UserID]
		dto["plan_name"] = planNameByID[orders[i].PlanID]
		items = append(items, dto)
	}
	ok(c, gin.H{
		"items":       items,
		"page":        page,
		"per_page":    perPage,
		"total":       total,
		"total_pages": totalPages,
	})
}

// POST /api/admin/orders/:id/manual-approve — 人工核销：manual_review → paid → 开通。
func (h *Handler) adminApproveOrderManually(c *gin.Context) {
	admin, okAdmin := h.requireAdminSession(c)
	if !okAdmin {
		return
	}
	id, err := strconv.ParseUint(strings.TrimSpace(c.Param("id")), 10, 64)
	if err != nil {
		fail(c, http.StatusBadRequest, "invalid id")
		return
	}
	var order models.Order
	if err := h.DB.First(&order, id).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusNotFound, "order not found")
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	_, status, err := billing.ApproveManualOrder(h.DB, order.ID, "MANUAL-"+order.OrderNo)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if status == billing.FulfillSkipped {
		fail(c, http.StatusConflict, "order is not awaiting manual review")
		return
	}
	if err := h.DB.First(&order, order.ID).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if status == billing.FulfillNew {
		h.audit("billing.order_approve", actor(c), order.OrderNo, fmt.Sprintf("admin=%s amount_cents=%d", admin.Email, order.AmountCents))
	}
	ok(c, billingOrderDTO(&order))
}

// GET /api/admin/billing-settings — 通道配置；密钥只回 set 布尔，不回明文/密文。
func (h *Handler) adminBillingSettings(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	settings, err := db.EnsureBillingSettings(h.DB)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, billingSettingsDTO(settings))
}

// PATCH /api/admin/billing-settings — 通道配置更新；密钥经 AES-GCM 密封落库。
func (h *Handler) adminPatchBillingSettings(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	settings, err := db.EnsureBillingSettings(h.DB)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	var input struct {
		EpayGatewayURL   *string `json:"epay_gateway_url"`
		EpayPID          *string `json:"epay_pid"`
		EpayKey          *string `json:"epay_key"`
		EpayChannel      *string `json:"epay_channel"`
		ManualClaimNote  *string `json:"manual_claim_note"`
		OutlookUnitCents *int64  `json:"outlook_unit_cents"`
		DomainUnitCents  *int64  `json:"domain_unit_cents"`
		APIPackCents     *int64  `json:"api_pack_cents"`
		APIPackCalls     *int64  `json:"api_pack_calls"`
		TopupCents       *int64  `json:"topup_cents"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if input.EpayGatewayURL != nil {
		raw := strings.TrimSpace(*input.EpayGatewayURL)
		if raw != "" {
			parsed, err := url.Parse(raw)
			if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
				fail(c, http.StatusBadRequest, "epay_gateway_url must be an http(s) URL")
				return
			}
		}
		settings.EpayGatewayURL = raw
	}
	if input.EpayPID != nil {
		settings.EpayPID = strings.TrimSpace(*input.EpayPID)
	}
	if input.EpayKey != nil && *input.EpayKey != "***" {
		plain := strings.TrimSpace(*input.EpayKey)
		if plain == "" {
			settings.EpayKey = ""
		} else {
			sealed, err := h.sealSecret(plain)
			if err != nil {
				fail(c, http.StatusInternalServerError, err.Error())
				return
			}
			settings.EpayKey = sealed
		}
	}
	if input.EpayChannel != nil {
		channel := strings.ToLower(strings.TrimSpace(*input.EpayChannel))
		if channel == "" {
			channel = models.EpayChannelAlipay
		}
		if channel != models.EpayChannelAlipay && channel != models.EpayChannelWepay {
			fail(c, http.StatusBadRequest, "unsupported payment channel")
			return
		}
		settings.EpayChannel = channel
	}
	if input.ManualClaimNote != nil {
		settings.ManualClaimNote = strings.TrimSpace(*input.ManualClaimNote)
	}
	if input.OutlookUnitCents != nil {
		settings.OutlookUnitCents = *input.OutlookUnitCents
	}
	if input.DomainUnitCents != nil {
		settings.DomainUnitCents = *input.DomainUnitCents
	}
	if input.APIPackCents != nil {
		settings.APIPackCents = *input.APIPackCents
	}
	if input.APIPackCalls != nil {
		settings.APIPackCalls = *input.APIPackCalls
	}
	if input.TopupCents != nil {
		settings.TopupCents = *input.TopupCents
	}
	if settings.OutlookUnitCents < 0 || settings.DomainUnitCents < 0 || settings.TopupCents < 0 || settings.APIPackCents < 0 || settings.APIPackCalls < 0 || (settings.APIPackCents == 0) != (settings.APIPackCalls == 0) {
		fail(c, http.StatusBadRequest, "invalid price or exchange pack")
		return
	}
	if err := h.DB.Save(settings).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.audit("billing_settings.patch", actor(c), "system-billing-settings", "")
	ok(c, billingSettingsDTO(settings))
}

// ---- helpers ----

func billingEpayConfigured(settings *models.SystemBillingSettings) bool {
	return strings.TrimSpace(settings.EpayGatewayURL) != "" &&
		strings.TrimSpace(settings.EpayPID) != "" &&
		strings.TrimSpace(settings.EpayKey) != ""
}

func billingOrderDTO(order *models.Order) gin.H {
	return gin.H{
		"id":                order.ID,
		"order_no":          order.OrderNo,
		"user_id":           order.UserID,
		"plan_id":           order.PlanID,
		"duration":          order.Duration,
		"amount_cents":      order.AmountCents,
		"status":            order.Status,
		"provider":          order.Provider,
		"provider_trade_no": order.ProviderTradeNo,
		"paid_at":           order.PaidAt,
		"expire_at":         order.ExpireAt,
		"created_at":        order.CreatedAt,
		"claim_note":        orderMetaValue(order.MetaJSON, "claim_note"),
		"kind":              order.Kind,
		"rejection_reason":  orderMetaValue(order.MetaJSON, "rejection_reason"),
	}
}

func (h *Handler) planNamesByID(orders []models.Order) map[uint]string {
	planIDs := make([]uint, 0, len(orders))
	for i := range orders {
		planIDs = append(planIDs, orders[i].PlanID)
	}
	names := map[uint]string{}
	if len(planIDs) == 0 {
		return names
	}
	var plans []models.Plan
	if err := h.DB.Where("id IN ?", planIDs).Select("id", "code", "name").Find(&plans).Error; err != nil {
		return names
	}
	for _, plan := range plans {
		name := strings.TrimSpace(plan.Name)
		if name == "" {
			name = plan.Code
		}
		names[plan.ID] = name
	}
	return names
}

func (h *Handler) userEmailsByID(orders []models.Order) map[uint]string {
	userIDs := make([]uint, 0, len(orders))
	for i := range orders {
		userIDs = append(userIDs, orders[i].UserID)
	}
	emails := map[uint]string{}
	if len(userIDs) == 0 {
		return emails
	}
	var users []models.User
	if err := h.DB.Where("id IN ?", userIDs).Select("id", "email").Find(&users).Error; err != nil {
		return emails
	}
	for _, user := range users {
		emails[user.ID] = user.Email
	}
	return emails
}

// orderMetaValue 从 meta_json 中取单键；坏 JSON / 缺键返回空串。
func orderMetaValue(metaJSON, key string) string {
	if strings.TrimSpace(metaJSON) == "" {
		return ""
	}
	meta := map[string]string{}
	if err := json.Unmarshal([]byte(metaJSON), &meta); err != nil {
		return ""
	}
	return meta[key]
}

func billingSettingsDTO(settings *models.SystemBillingSettings) gin.H {
	return gin.H{
		"id":                 settings.ID,
		"epay_gateway_url":   settings.EpayGatewayURL,
		"epay_pid":           settings.EpayPID,
		"epay_key_set":       settings.EpayKey != "",
		"epay_channel":       settings.EpayChannel,
		"manual_claim_note":  settings.ManualClaimNote,
		"domain_unit_cents":  settings.DomainUnitCents,
		"outlook_unit_cents": settings.OutlookUnitCents,
		"api_pack_cents":     settings.APIPackCents,
		"api_pack_calls":     settings.APIPackCalls,
		"topup_cents":        settings.TopupCents,
		"updated_at":         settings.UpdatedAt,
	}
}

func mergeOrderMeta(existing string, patch map[string]string) string {
	meta := map[string]string{}
	if strings.TrimSpace(existing) != "" {
		_ = json.Unmarshal([]byte(existing), &meta)
	}
	for key, value := range patch {
		meta[key] = value
	}
	encoded, err := json.Marshal(meta)
	if err != nil {
		return existing
	}
	return string(encoded)
}

// normalizePlanQuotaJSON 校验并规范化 QuotaJSON：键名必须落在 quota 白名单
// （防 typo 后 fail-open 成无限），值必须为非负整数（0=无限；负值在数量维度
// 与日额度维度语义相反，一律拒绝）。
func normalizePlanQuotaJSON(raw *string) (string, error) {
	value := "{}"
	if raw != nil {
		value = strings.TrimSpace(*raw)
	}
	if value == "" {
		value = "{}"
	}
	var quota map[string]int64
	if err := json.Unmarshal([]byte(value), &quota); err != nil || quota == nil {
		return "", errors.New("quota_json must be a JSON object of string -> integer")
	}
	for key, limit := range quota {
		if !quotaPkg.IsValid(quotaPkg.Dimension(key)) {
			return "", fmt.Errorf("quota_json has unknown dimension %q", key)
		}
		if limit < 0 {
			return "", fmt.Errorf("quota_json limit for %q must be zero or greater", key)
		}
	}
	encoded, err := json.Marshal(quota)
	if err != nil {
		return "", err
	}
	return string(encoded), nil
}

func validatePlanPrices(input adminPlanInput) error {
	if input.RentalDiscountBPS != nil && (*input.RentalDiscountBPS < 0 || *input.RentalDiscountBPS >= 10000) {
		return errors.New("invalid rental discount")
	}
	if pointerIntValue(input.Tier) < 0 || pointerInt64Value(input.DomainFreeMonthly) < 0 {
		return errors.New("tier and free allowance must be non-negative")
	}
	fields := []*int64{input.PriceMonthlyCents, input.PriceQuarterlyCents, input.PriceYearlyCents}
	for _, field := range fields {
		if field == nil {
			continue
		}
		if *field < 0 {
			return errors.New("plan prices must be zero or greater")
		}
	}
	return nil
}

func pointerValue(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

func pointerIntValue(value *int) int {
	if value == nil {
		return 0
	}
	return *value
}

func pointerInt64Value(value *int64) int64 {
	if value == nil {
		return 0
	}
	return *value
}
