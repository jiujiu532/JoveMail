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
	"jovemail/internal/sitecal"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

const billingOrderTTL = 30 * time.Minute

const defaultManualClaimNote = "请按平台公告的转账方式完成付款后，在本页提交订单号与付款凭证备注，等待管理员核销开通。"

type checkoutInput struct {
	Kind              string `json:"kind"`
	RequestID         string `json:"request_id"`
	ExpectedCents     int64  `json:"expected_cents"`
	PlanID            uint   `json:"plan_id"`
	Duration          string `json:"duration"`
	Provider          string `json:"provider"`
	ExpectedBenefitID *uint  `json:"expected_benefit_id"`
}

type publicPlanDTO struct {
	models.Plan
	CurrentBenefitVersionNo int64 `json:"current_benefit_version_no,omitempty"`
}

func (h *Handler) benefitVersionNosByID(plans []models.Plan) map[uint]int64 {
	ids := make([]uint, 0, len(plans))
	seen := make(map[uint]struct{}, len(plans))
	for _, p := range plans {
		if p.CurrentBenefitID == nil || *p.CurrentBenefitID == 0 {
			continue
		}
		if _, ok := seen[*p.CurrentBenefitID]; ok {
			continue
		}
		seen[*p.CurrentBenefitID] = struct{}{}
		ids = append(ids, *p.CurrentBenefitID)
	}
	out := make(map[uint]int64, len(ids))
	if len(ids) == 0 {
		return out
	}
	var rows []models.PlanBenefitVersion
	if err := h.DB.Session(&gorm.Session{NewDB: true}).Select("id, version_no").Where("id IN ?", ids).Find(&rows).Error; err != nil {
		return out
	}
	for _, row := range rows {
		out[row.ID] = row.VersionNo
	}
	return out
}

// GET /api/plans — 公开定价目录：仅返回在售且上架的套餐，透出当前不可变权益版本 ID 与版本号。
func (h *Handler) listPublicPlans(c *gin.Context) {
	var plans []models.Plan
	if err := h.DB.Where("is_active = ? AND listed = ?", true, true).Order("sort_order ASC, id ASC").Find(&plans).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	verMap := h.benefitVersionNosByID(plans)
	dtos := make([]publicPlanDTO, 0, len(plans))
	for _, p := range plans {
		var verNo int64
		if p.CurrentBenefitID != nil {
			verNo = verMap[*p.CurrentBenefitID]
		}
		dtos = append(dtos, publicPlanDTO{Plan: p, CurrentBenefitVersionNo: verNo})
	}
	ok(c, gin.H{"plans": dtos})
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
	now := h.now()
	switch providerName {
	case models.PaymentProviderWallet:
		if input.Kind != "plan" {
			walletFailure(c, billing.ErrInvalidAmount)
			return
		}
		order, err := billing.PurchasePlanAt(h.dbWithCalendar(), user.ID, plan.ID, duration, input.RequestID, input.ExpectedCents, input.ExpectedBenefitID, now)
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
		ExpireAt:    now.UTC().Add(billingOrderTTL),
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
	superseded, err := billing.ReplacePendingAt(h.dbWithCalendar(), &order, input.RequestID, input.ExpectedBenefitID, now)
	if err != nil {
		walletFailure(c, err)
		return
	}
	data := gin.H{"order": billingOrderDTO(&order), "provider": providerName}
	if order.Status == models.OrderStatusPending && order.ExpireAt.After(now) {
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
	now := h.now().UTC()
	expireCond, expireArg := sitecal.TimestampAfterExpr(h.DB, "expire_at", now)
	metaJSON := mergeOrderMeta(order.MetaJSON, map[string]string{"claim_note": note})
	res := h.DB.Model(&models.Order{}).
		Where("id = ? AND provider = ? AND status = ? AND "+expireCond, order.ID, models.PaymentProviderManual, models.OrderStatusPending, expireArg).
		Updates(map[string]interface{}{
			"status":     models.OrderStatusManualReview,
			"meta_json":  metaJSON,
			"updated_at": now,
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
	now := h.now()
	plan, expiry, err := quotaPkg.MembershipAt(h.DB, user, now)
	if err != nil {
		walletFailure(c, err)
		return
	}
	remaining, reset, err := billing.DomainAllowanceWithCalendar(h.DB, h.calendar(), user, now)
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
	_, status, err := billing.FulfillOrderAt(h.dbWithCalendar(), result.OrderNo, result.ProviderTradeNo, h.now())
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

type adminPlanDTO struct {
	ID                      uint      `json:"id"`
	Version                 int64     `json:"version"`
	Code                    string    `json:"code"`
	Name                    string    `json:"name"`
	Tagline                 string    `json:"tagline"`
	SortOrder               int       `json:"sort_order"`
	IsActive                bool      `json:"is_active"`
	Featured                bool      `json:"featured"`
	Listed                  bool      `json:"listed"`
	PriceMonthlyCents       int64     `json:"price_monthly_cents"`
	PriceQuarterlyCents     int64     `json:"price_quarterly_cents"`
	PriceYearlyCents        int64     `json:"price_yearly_cents"`
	QuotaJSON               string    `json:"quota_json"`
	DurationDays            int64     `json:"duration_days"`
	Tier                    int       `json:"tier"`
	DomainFreeMonthly       int64     `json:"domain_free_monthly"`
	RentalDiscountBPS       int64     `json:"rental_discount_bps"`
	CurrentBenefitID        *uint     `json:"current_benefit_id,omitempty"`
	CurrentBenefitVersionNo int64     `json:"current_benefit_version_no,omitempty"`
	CreatedAt               time.Time `json:"created_at"`
	UpdatedAt               time.Time `json:"updated_at"`
}

func benefitVersionNoTx(tx *gorm.DB, benefitID *uint) int64 {
	if tx == nil || benefitID == nil || *benefitID == 0 {
		return 0
	}
	var row models.PlanBenefitVersion
	if err := tx.Session(&gorm.Session{NewDB: true}).Select("version_no").Where("id = ?", *benefitID).First(&row).Error; err != nil {
		return 0
	}
	return row.VersionNo
}

func makeAdminPlanDTO(plan models.Plan, benefitVersionNo ...int64) adminPlanDTO {
	var verNo int64
	if len(benefitVersionNo) > 0 {
		verNo = benefitVersionNo[0]
	}
	return adminPlanDTO{
		ID:                      plan.ID,
		Version:                 normalizedPositiveVersion(plan.ConfigRev),
		Code:                    plan.Code,
		Name:                    plan.Name,
		Tagline:                 plan.Tagline,
		SortOrder:               plan.SortOrder,
		IsActive:                plan.IsActive,
		Featured:                plan.Featured,
		Listed:                  plan.Listed,
		PriceMonthlyCents:       plan.PriceMonthlyCents,
		PriceQuarterlyCents:     plan.PriceQuarterlyCents,
		PriceYearlyCents:        plan.PriceYearlyCents,
		QuotaJSON:               plan.QuotaJSON,
		DurationDays:            plan.DurationDays,
		Tier:                    plan.Tier,
		DomainFreeMonthly:       plan.DomainFreeMonthly,
		RentalDiscountBPS:       plan.RentalDiscountBPS,
		CurrentBenefitID:        plan.CurrentBenefitID,
		CurrentBenefitVersionNo: verNo,
		CreatedAt:               plan.CreatedAt,
		UpdatedAt:               plan.UpdatedAt,
	}
}

func (h *Handler) adminListPlans(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	var plans []models.Plan
	if err := h.DB.Order("sort_order ASC, id ASC").Find(&plans).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	verMap := h.benefitVersionNosByID(plans)
	dtos := make([]adminPlanDTO, 0, len(plans))
	for _, plan := range plans {
		var verNo int64
		if plan.CurrentBenefitID != nil {
			verNo = verMap[*plan.CurrentBenefitID]
		}
		dtos = append(dtos, makeAdminPlanDTO(plan, verNo))
	}
	ok(c, gin.H{"plans": dtos})
}

// GET /api/admin/plans/:id — 单套餐管理详情（含配置版本 version 与当前不可变权益版本）。
func (h *Handler) adminGetPlan(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	id, err := strconv.ParseUint(strings.TrimSpace(c.Param("id")), 10, 64)
	if err != nil || id == 0 {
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
	verMap := h.benefitVersionNosByID([]models.Plan{plan})
	var verNo int64
	if plan.CurrentBenefitID != nil {
		verNo = verMap[*plan.CurrentBenefitID]
	}
	ok(c, makeAdminPlanDTO(plan, verNo))
}

type adminPlanInput struct {
	ExpectedVersion     *int64  `json:"expected_version"`
	RestoredFromVersion *int64  `json:"restored_from_version"`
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

// POST /api/admin/plans — 创建套餐并在同事务内记录初版配置历史（config_rev=1）。
func (h *Handler) adminCreatePlan(c *gin.Context) {
	admin, allowed := h.requireAdminSession(c)
	if !allowed {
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
		ConfigRev:           1,
	}
	if plan.DurationDays < 0 {
		fail(c, http.StatusBadRequest, "duration_days must be zero or greater")
		return
	}
	err = h.DB.Transaction(func(tx *gorm.DB) error {
		var count int64
		if err := tx.Model(&models.Plan{}).Where("code = ?", code).Count(&count).Error; err != nil {
			return err
		}
		if count > 0 {
			return httpStatusError{Status: http.StatusBadRequest, Message: "plan code already exists"}
		}
		if err := tx.Create(&plan).Error; err != nil {
			if isUniqueConstraintError(err) {
				return httpStatusError{Status: http.StatusBadRequest, Message: "plan code already exists"}
			}
			return err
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
			if err := tx.Model(&plan).Updates(updates).Error; err != nil {
				return err
			}
			plan.IsActive = isActive
			plan.Listed = listed
		}
		plan.ConfigRev = 1
		now := h.now().UTC()
		benefit, bErr := quotaPkg.CreateInitialPlanBenefitVersion(tx, &plan, admin.ID, now)
		if bErr != nil {
			return bErr
		}
		benefitID := benefit.ID
		snapJSON, snapErr := marshalSafeSnapshot(buildPlanSafeSnapshot(plan))
		if snapErr != nil {
			return snapErr
		}
		return db.RecordPlanConfigHistory(tx, models.PlanConfigHistory{
			PlanID:        plan.ID,
			ConfigRev:     1,
			SchemaVersion: models.SettingsHistorySchemaVersionV1,
			SafeSnapshot:  snapJSON,
			BenefitID:     &benefitID,
			ActorID:       admin.ID,
			ActorEmail:    admin.Email,
			SavedAt:       now,
		})
	})
	if err != nil {
		handleSettingsWriteError(c, err)
		return
	}
	h.audit("billing.plan_create", actor(c), plan.Code, fmt.Sprintf("id=%d version=%d", plan.ID, plan.ConfigRev))
	ok(c, makeAdminPlanDTO(plan, 1))
}

// PATCH /api/admin/plans/:id — 套餐局部更新（强校验 expected_version，条件递增 config_rev 并同事务记历史）。
func (h *Handler) adminPatchPlan(c *gin.Context) {
	admin, allowed := h.requireAdminSession(c)
	if !allowed {
		return
	}
	id, err := strconv.ParseUint(strings.TrimSpace(c.Param("id")), 10, 64)
	if err != nil || id == 0 {
		fail(c, http.StatusBadRequest, "invalid id")
		return
	}
	var input adminPlanInput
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

	var updated models.Plan
	var updatedBenefitVerNo int64
	err = h.DB.Transaction(func(tx *gorm.DB) error {
		var current models.Plan
		if err := lockForUpdate(tx).First(&current, id).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return httpStatusError{Status: http.StatusNotFound, Message: "plan not found"}
			}
			return err
		}
		currentRev := normalizedPositiveVersion(current.ConfigRev)
		if currentRev != expectedVersion {
			return &settingsVersionConflictError{
				CurrentVersion: currentRev,
				Latest:         makeAdminPlanDTO(current, benefitVersionNoTx(tx, current.CurrentBenefitID)),
				Message:        "plan changed, reload before saving",
			}
		}

		next := current
		if input.Code != nil {
			code := strings.TrimSpace(*input.Code)
			if code == "" || len(code) > 40 {
				return httpStatusError{Status: http.StatusBadRequest, Message: "code must be 1-40 characters"}
			}
			// 内置回落档 free 与管理员保底锚点 plus 的 code 不可在线篡改（§2.2 / §9.3）。
			if (current.Code == models.PlanCodeFree || current.Code == models.PlanCodePlus) && code != current.Code {
				return httpStatusError{Status: http.StatusBadRequest, Message: "built-in plan code cannot be changed"}
			}
			var count int64
			if err := tx.Model(&models.Plan{}).Where("code = ? AND id <> ?", code, current.ID).Count(&count).Error; err != nil {
				return err
			}
			if count > 0 {
				return httpStatusError{Status: http.StatusBadRequest, Message: "plan code already exists"}
			}
			next.Code = code
		}
		if input.Name != nil {
			next.Name = strings.TrimSpace(*input.Name)
		}
		if input.Tagline != nil {
			tagline := strings.TrimSpace(*input.Tagline)
			if len(tagline) > 160 {
				return httpStatusError{Status: http.StatusBadRequest, Message: "tagline is too long"}
			}
			next.Tagline = tagline
		}
		if input.RentalDiscountBPS != nil {
			next.RentalDiscountBPS = *input.RentalDiscountBPS
		}
		if input.Tier != nil {
			next.Tier = *input.Tier
		}
		if input.DomainFreeMonthly != nil {
			next.DomainFreeMonthly = *input.DomainFreeMonthly
		}
		if input.SortOrder != nil {
			next.SortOrder = *input.SortOrder
		}
		if input.IsActive != nil {
			next.IsActive = *input.IsActive
		}
		if input.Featured != nil {
			next.Featured = *input.Featured
		}
		if input.Listed != nil {
			next.Listed = *input.Listed
		}
		if err := validatePlanPrices(input); err != nil {
			return httpStatusError{Status: http.StatusBadRequest, Message: err.Error()}
		}
		// 局部更新语义：未携带的价格字段保持原值，不得清零。
		if input.PriceMonthlyCents != nil {
			next.PriceMonthlyCents = *input.PriceMonthlyCents
		}
		if input.PriceQuarterlyCents != nil {
			next.PriceQuarterlyCents = *input.PriceQuarterlyCents
		}
		if input.PriceYearlyCents != nil {
			next.PriceYearlyCents = *input.PriceYearlyCents
		}
		if input.QuotaJSON != nil {
			quotaJSON, qErr := normalizePlanQuotaJSON(input.QuotaJSON)
			if qErr != nil {
				return httpStatusError{Status: http.StatusBadRequest, Message: qErr.Error()}
			}
			next.QuotaJSON = quotaJSON
		}
		if input.DurationDays != nil {
			if *input.DurationDays < 0 {
				return httpStatusError{Status: http.StatusBadRequest, Message: "duration_days must be zero or greater"}
			}
			next.DurationDays = *input.DurationDays
		}

		now := h.now().UTC()
		baseJSON, snapErr := marshalSafeSnapshot(buildPlanSafeSnapshot(current))
		if snapErr != nil {
			return snapErr
		}
		if err := db.EnsurePlanBaselineHistory(tx, models.PlanConfigHistory{
			PlanID:        current.ID,
			ConfigRev:     currentRev,
			SchemaVersion: models.SettingsHistorySchemaVersionV1,
			SafeSnapshot:  baseJSON,
			BenefitID:     current.CurrentBenefitID,
			ActorID:       0,
			ActorEmail:    "system",
			SavedAt:       baselineSavedAt(current.UpdatedAt, current.CreatedAt, now),
		}); err != nil {
			return err
		}
		if restoredFrom != nil {
			if _, histErr := db.GetPlanConfigHistoryVersion(tx, current.ID, *restoredFrom); histErr != nil {
				return httpStatusError{Status: http.StatusBadRequest, Message: "restored_from_version does not exist"}
			}
		}

		nextRev := currentRev + 1
		res := tx.Model(&models.Plan{}).
			Where("id = ? AND config_rev = ?", current.ID, current.ConfigRev).
			Updates(map[string]any{
				"code":                  next.Code,
				"name":                  next.Name,
				"tagline":               next.Tagline,
				"sort_order":            next.SortOrder,
				"is_active":             next.IsActive,
				"featured":              next.Featured,
				"listed":                next.Listed,
				"price_monthly_cents":   next.PriceMonthlyCents,
				"price_quarterly_cents": next.PriceQuarterlyCents,
				"price_yearly_cents":    next.PriceYearlyCents,
				"quota_json":            next.QuotaJSON,
				"duration_days":         next.DurationDays,
				"tier":                  next.Tier,
				"domain_free_monthly":   next.DomainFreeMonthly,
				"rental_discount_bps":   next.RentalDiscountBPS,
				"config_rev":            nextRev,
			})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected != 1 {
			var latest models.Plan
			if reloadErr := tx.First(&latest, current.ID).Error; reloadErr != nil {
				return reloadErr
			}
			return &settingsVersionConflictError{
				CurrentVersion: normalizedPositiveVersion(latest.ConfigRev),
				Latest:         makeAdminPlanDTO(latest, benefitVersionNoTx(tx, latest.CurrentBenefitID)),
				Message:        "plan changed, reload before saving",
			}
		}
		if err := tx.First(&updated, current.ID).Error; err != nil {
			return err
		}
		benefit, _, bErr := quotaPkg.PublishPlanBenefitVersionIfChanged(tx, &updated, admin.ID, now)
		if bErr != nil {
			return bErr
		}
		updatedBenefitVerNo = benefit.VersionNo
		benefitID := benefit.ID
		nextJSON, snapErr := marshalSafeSnapshot(buildPlanSafeSnapshot(updated))
		if snapErr != nil {
			return snapErr
		}
		return db.RecordPlanConfigHistory(tx, models.PlanConfigHistory{
			PlanID:          updated.ID,
			ConfigRev:       nextRev,
			SchemaVersion:   models.SettingsHistorySchemaVersionV1,
			SafeSnapshot:    nextJSON,
			BenefitID:       &benefitID,
			ActorID:         admin.ID,
			ActorEmail:      admin.Email,
			RestoredFromRev: restoredFrom,
			SavedAt:         now,
		})
	})
	if err != nil {
		handleSettingsWriteError(c, err)
		return
	}
	meta := fmt.Sprintf("id=%d version=%d", updated.ID, updated.ConfigRev)
	if restoredFrom != nil {
		meta = fmt.Sprintf("id=%d version=%d restored_from=%d", updated.ID, updated.ConfigRev, *restoredFrom)
	}
	h.audit("billing.plan_patch", actor(c), updated.Code, meta)
	ok(c, makeAdminPlanDTO(updated, updatedBenefitVerNo))
}

type adminOrdersQueryFilter struct {
	Status        string
	Kind          string
	Provider      string
	Query         string
	CreatedFrom   *time.Time
	CreatedBefore *time.Time
	Sort          string
	Direction     string
}

type adminOrderGroupCount struct {
	Status             string
	Kind               string
	Provider           string
	Count              int64
	CompensatableCount int64
}

func parseAdminOrdersQuery(c *gin.Context) (page, perPage int, filter adminOrdersQueryFilter, err error) {
	page, err = parseConsolePage(c.Query("page"))
	if err != nil {
		return 0, 0, adminOrdersQueryFilter{}, err
	}
	perPage, err = parseConsolePerPage(c.Query("per_page"), adminOrdersDatasetSpec)
	if err != nil {
		return 0, 0, adminOrdersQueryFilter{}, err
	}
	status, err := parseConsoleEnumFilter("status", c.Query("status"), adminOrdersDatasetSpec)
	if err != nil {
		return 0, 0, adminOrdersQueryFilter{}, err
	}
	kind, err := parseConsoleEnumFilter("kind", c.Query("kind"), adminOrdersDatasetSpec)
	if err != nil {
		return 0, 0, adminOrdersQueryFilter{}, err
	}
	provider, err := parseConsoleEnumFilter("provider", c.Query("provider"), adminOrdersDatasetSpec)
	if err != nil {
		return 0, 0, adminOrdersQueryFilter{}, err
	}
	q, err := parseConsoleSearch(c.Query("q"))
	if err != nil {
		return 0, 0, adminOrdersQueryFilter{}, err
	}
	createdFrom, createdBefore, err := parseConsoleTimeRange(c.Query("created_from"), c.Query("created_before"), adminOrdersDatasetSpec)
	if err != nil {
		return 0, 0, adminOrdersQueryFilter{}, err
	}
	sortKey, direction, err := parseConsoleSort(c.Query("sort"), c.Query("direction"), adminOrdersDatasetSpec)
	if err != nil {
		return 0, 0, adminOrdersQueryFilter{}, err
	}
	return page, perPage, adminOrdersQueryFilter{
		Status:        status,
		Kind:          kind,
		Provider:      provider,
		Query:         q,
		CreatedFrom:   createdFrom,
		CreatedBefore: createdBefore,
		Sort:          sortKey,
		Direction:     direction,
	}, nil
}

// buildAdminOrdersQuery 构造管理订单的可复用筛选查询，供列表分页与后续导出共享。
// 搜索通过单组 OR + EXISTS 做多字段并集去重，避免关联 users 表导致重复行或统计膨胀。
func buildAdminOrdersQuery(tx *gorm.DB, filter adminOrdersQueryFilter) *gorm.DB {
	query := tx.Model(&models.Order{})
	if filter.Status != "" {
		query = query.Where("orders.status = ?", filter.Status)
	}
	if filter.Kind != "" {
		query = query.Where("orders.kind = ?", filter.Kind)
	}
	if filter.Provider != "" {
		query = query.Where("orders.provider = ?", filter.Provider)
	}
	query = applyConsoleTimeRange(query, "orders.created_at", filter.CreatedFrom, filter.CreatedBefore)
	if filter.Query != "" {
		pattern := likeContainsLiteral(strings.ToLower(filter.Query))
		cond := "LOWER(orders.order_no) LIKE ?" + likeEscapeClause +
			" OR LOWER(orders.provider_trade_no) LIKE ?" + likeEscapeClause +
			" OR EXISTS (SELECT 1 FROM users WHERE users.id = orders.user_id AND LOWER(users.email) LIKE ?" + likeEscapeClause + ")"
		args := []any{pattern, pattern, pattern}
		if uid, ok := parseConsolePositiveInt64(filter.Query); ok {
			cond += " OR orders.user_id = ?"
			args = append(args, uid)
		}
		query = query.Where("("+cond+")", args...)
	}
	return query
}

// applyAdminOrdersOrder 应用白名单排序，并始终追加 orders.id 作为唯一平局决胜键。
func applyAdminOrdersOrder(query *gorm.DB, sortKey, direction string) *gorm.DB {
	dirSQL := "DESC"
	if direction == "asc" {
		dirSQL = "ASC"
	}
	switch sortKey {
	case "amount_cents":
		return query.Order("orders.amount_cents " + dirSQL + ", orders.id " + dirSQL)
	case "status":
		return query.Order("orders.status " + dirSQL + ", orders.id " + dirSQL)
	case "order_no":
		return query.Order("orders.order_no " + dirSQL + ", orders.id " + dirSQL)
	default:
		timeExpr := consoleTimestampOrderExpr(query, "orders.created_at")
		return query.Order(timeExpr + " " + dirSQL + ", orders.id " + dirSQL)
	}
}

func summarizeAdminOrderGroups(groups []adminOrderGroupCount, isRoot bool) (int64, map[string]int64, map[string]int64) {
	summary := map[string]int64{
		"total":                        0,
		models.OrderStatusManualReview: 0,
		models.OrderStatusPaid:         0,
		models.OrderStatusPending:      0,
		models.OrderStatusExpired:      0,
		models.OrderStatusCancelled:    0,
	}
	eligibleCounts := map[string]int64{
		"manual_review": 0,
	}
	if isRoot {
		eligibleCounts["compensatable"] = 0
	}

	var total int64
	for _, row := range groups {
		total += row.Count
		summary["total"] += row.Count
		if _, known := summary[row.Status]; known {
			summary[row.Status] += row.Count
		}
		if row.Status == models.OrderStatusManualReview && row.Provider == models.PaymentProviderManual {
			eligibleCounts["manual_review"] += row.Count
		}
		// 仅统计 status=paid、kind=plan 且 amount_cents>0 的可补偿候选订单（零元单不可补偿）。
		if isRoot {
			eligibleCounts["compensatable"] += row.CompensatableCount
		}
	}
	return total, summary, eligibleCounts
}

// GET /api/admin/orders — 全量订单服务端查询、过滤、排序、分页与全集统计。
func (h *Handler) adminListOrders(c *gin.Context) {
	admin, okAdmin := h.requireAdminSession(c)
	if !okAdmin {
		return
	}
	page, perPage, filter, err := parseAdminOrdersQuery(c)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	isRoot := admin.IsSiteRoot()

	var (
		total          int64
		totalPages     int
		summary        map[string]int64
		eligibleCounts map[string]int64
		items          []gin.H
	)
	if err := withReadView(h.DB, func(tx *gorm.DB) error {
		base := buildAdminOrdersQuery(tx, filter)

		var groups []adminOrderGroupCount
		if err := base.Session(&gorm.Session{}).
			Select(
				"orders.status AS status, orders.kind AS kind, orders.provider AS provider, COUNT(*) AS count, "+
					"SUM(CASE WHEN orders.status = ? AND orders.kind = 'plan' AND orders.amount_cents > 0 THEN 1 ELSE 0 END) AS compensatable_count",
				models.OrderStatusPaid,
			).
			Group("orders.status, orders.kind, orders.provider").
			Scan(&groups).Error; err != nil {
			return err
		}
		total, summary, eligibleCounts = summarizeAdminOrderGroups(groups, isRoot)
		totalPages = pageCount(total, perPage)
		if page > totalPages {
			page = totalPages
		}
		if total == 0 {
			items = []gin.H{}
			return nil
		}

		var orders []models.Order
		if err := applyAdminOrdersOrder(base.Session(&gorm.Session{}), filter.Sort, filter.Direction).
			Offset((page - 1) * perPage).
			Limit(perPage).
			Find(&orders).Error; err != nil {
			return err
		}

		// admin 列表在同一读视图内补齐 user_email / plan_name，便于审批与排障。
		userEmailByID, err := userEmailsByIDTx(tx, orders)
		if err != nil {
			return err
		}
		planNameByID, err := planNamesByIDTx(tx, orders)
		if err != nil {
			return err
		}
		items = make([]gin.H, 0, len(orders))
		for i := range orders {
			dto := billingOrderDTO(&orders[i])
			dto["user_email"] = userEmailByID[orders[i].UserID]
			dto["plan_name"] = planNameByID[orders[i].PlanID]
			items = append(items, dto)
		}
		return nil
	}); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	ok(c, gin.H{
		"items":           items,
		"page":            page,
		"per_page":        perPage,
		"total":           total,
		"total_pages":     totalPages,
		"summary":         summary,
		"eligible_counts": eligibleCounts,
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
	_, status, err := billing.ApproveManualOrderAt(h.dbWithCalendar(), order.ID, "MANUAL-"+order.OrderNo, h.now())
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

// PATCH /api/admin/billing-settings — 过渡期兼容混写端点（兼容至 T10/T13 切页后停用）。
// 仅按实际触达的分组限定列更新并递增对应版本号；若携带预期版本号则执行严格冲突校验。
func (h *Handler) adminPatchBillingSettings(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	var input struct {
		ExpectedVersion        *int64  `json:"expected_version"`
		ExpectedPricingVersion *int64  `json:"expected_pricing_version"`
		ExpectedPaymentVersion *int64  `json:"expected_payment_version"`
		EpayGatewayURL         *string `json:"epay_gateway_url"`
		EpayPID                *string `json:"epay_pid"`
		EpayKey                *string `json:"epay_key"`
		ClearEpayKey           *bool   `json:"clear_epay_key"`
		EpayChannel            *string `json:"epay_channel"`
		ManualClaimNote        *string `json:"manual_claim_note"`
		OutlookUnitCents       *int64  `json:"outlook_unit_cents"`
		DomainUnitCents        *int64  `json:"domain_unit_cents"`
		APIPackCents           *int64  `json:"api_pack_cents"`
		APIPackCalls           *int64  `json:"api_pack_calls"`
		TopupCents             *int64  `json:"topup_cents"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if (input.ExpectedVersion != nil && *input.ExpectedVersion < 1) ||
		(input.ExpectedPricingVersion != nil && *input.ExpectedPricingVersion < 1) ||
		(input.ExpectedPaymentVersion != nil && *input.ExpectedPaymentVersion < 1) {
		fail(c, http.StatusBadRequest, "expected version must be a positive integer")
		return
	}
	if _, err := db.EnsureBillingSettings(h.DB); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	touchesPayment := input.EpayGatewayURL != nil || input.EpayPID != nil || input.EpayKey != nil ||
		input.ClearEpayKey != nil || input.EpayChannel != nil || input.ManualClaimNote != nil
	touchesPricing := input.OutlookUnitCents != nil || input.DomainUnitCents != nil ||
		input.APIPackCents != nil || input.APIPackCalls != nil || input.TopupCents != nil

	// 过渡期内：若请求显式携带了任意分项预期版本号，则对本次实际触达的每个分组均强制要求对应版本号。
	hasAnyVersion := input.ExpectedVersion != nil || input.ExpectedPricingVersion != nil || input.ExpectedPaymentVersion != nil
	if hasAnyVersion && input.ExpectedVersion == nil {
		if touchesPricing && input.ExpectedPricingVersion == nil {
			fail(c, http.StatusBadRequest, "expected_pricing_version is required when updating pricing fields with version check")
			return
		}
		if touchesPayment && input.ExpectedPaymentVersion == nil {
			fail(c, http.StatusBadRequest, "expected_payment_version is required when updating payment fields with version check")
			return
		}
	}

	var updated models.SystemBillingSettings
	err := h.DB.Transaction(func(tx *gorm.DB) error {
		var current models.SystemBillingSettings
		if err := lockForUpdate(tx).First(&current, "id = ?", 1).Error; err != nil {
			return err
		}
		curPricing := normalizedPositiveVersion(current.PricingRev)
		curPayment := normalizedPositiveVersion(current.PaymentRev)

		// 若客户端携带预期版本号则严格核对（含无字段写出的 no-op 请求），防止静默覆写或放过过期版本。
		if input.ExpectedPricingVersion != nil && *input.ExpectedPricingVersion != curPricing {
			return &settingsVersionConflictError{
				CurrentVersion: curPricing,
				Latest:         billingSettingsDTO(&current),
				Message:        "billing rules changed, reload before saving",
			}
		}
		if input.ExpectedPaymentVersion != nil && *input.ExpectedPaymentVersion != curPayment {
			return &settingsVersionConflictError{
				CurrentVersion: curPayment,
				Latest:         billingSettingsDTO(&current),
				Message:        "payment settings changed, reload before saving",
			}
		}
		if input.ExpectedVersion != nil {
			if touchesPricing && !touchesPayment && *input.ExpectedVersion != curPricing {
				return &settingsVersionConflictError{
					CurrentVersion: curPricing,
					Latest:         billingSettingsDTO(&current),
					Message:        "billing rules changed, reload before saving",
				}
			}
			if touchesPayment && !touchesPricing && *input.ExpectedVersion != curPayment {
				return &settingsVersionConflictError{
					CurrentVersion: curPayment,
					Latest:         billingSettingsDTO(&current),
					Message:        "payment settings changed, reload before saving",
				}
			}
			if (!touchesPricing && !touchesPayment || (touchesPricing && touchesPayment)) &&
				(*input.ExpectedVersion != curPricing || *input.ExpectedVersion != curPayment) {
				return &settingsVersionConflictError{
					CurrentVersion: max(curPricing, curPayment),
					Latest:         billingSettingsDTO(&current),
					Message:        "billing settings changed, reload before saving",
				}
			}
		}

		updates := map[string]any{}
		where := tx.Model(&models.SystemBillingSettings{}).Where("id = ?", current.ID)

		if touchesPayment {
			nextGateway := current.EpayGatewayURL
			if input.EpayGatewayURL != nil {
				raw := strings.TrimSpace(*input.EpayGatewayURL)
				if raw != "" {
					parsed, parseErr := url.Parse(raw)
					if parseErr != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
						return httpStatusError{Status: http.StatusBadRequest, Message: "epay_gateway_url must be an http(s) URL"}
					}
				}
				nextGateway = raw
			}
			nextPID := current.EpayPID
			if input.EpayPID != nil {
				nextPID = strings.TrimSpace(*input.EpayPID)
			}
			nextKey, _, secretStatus, secretErr := h.resolveSecretField(current.EpayKey, input.EpayKey, input.ClearEpayKey, "epay_key")
			if secretErr != nil {
				return httpStatusError{Status: secretStatus, Message: secretErr.Error()}
			}
			nextChannel := current.EpayChannel
			if input.EpayChannel != nil {
				channel := strings.ToLower(strings.TrimSpace(*input.EpayChannel))
				if channel == "" {
					channel = models.EpayChannelAlipay
				}
				if channel != models.EpayChannelAlipay && channel != models.EpayChannelWepay {
					return httpStatusError{Status: http.StatusBadRequest, Message: "unsupported payment channel"}
				}
				nextChannel = channel
			}
			nextNote := current.ManualClaimNote
			if input.ManualClaimNote != nil {
				nextNote = strings.TrimSpace(*input.ManualClaimNote)
			}
			updates["epay_gateway_url"] = nextGateway
			// GORM 默认将 EpayPID 映射为 epay_p_id 列。
			updates["epay_p_id"] = nextPID
			updates["epay_key"] = nextKey
			updates["epay_channel"] = nextChannel
			updates["manual_claim_note"] = nextNote
			updates["payment_rev"] = curPayment + 1
			where = where.Where("payment_rev = ?", current.PaymentRev)
		}

		if touchesPricing {
			nextOutlook := current.OutlookUnitCents
			nextDomain := current.DomainUnitCents
			nextPackCents := current.APIPackCents
			nextPackCalls := current.APIPackCalls
			nextTopup := current.TopupCents
			if input.OutlookUnitCents != nil {
				nextOutlook = *input.OutlookUnitCents
			}
			if input.DomainUnitCents != nil {
				nextDomain = *input.DomainUnitCents
			}
			if input.APIPackCents != nil {
				nextPackCents = *input.APIPackCents
			}
			if input.APIPackCalls != nil {
				nextPackCalls = *input.APIPackCalls
			}
			if input.TopupCents != nil {
				nextTopup = *input.TopupCents
			}
			if nextOutlook < 0 || nextDomain < 0 || nextTopup < 0 || nextPackCents < 0 || nextPackCalls < 0 || (nextPackCents == 0) != (nextPackCalls == 0) {
				return httpStatusError{Status: http.StatusBadRequest, Message: "invalid price or exchange pack"}
			}
			updates["outlook_unit_cents"] = nextOutlook
			updates["domain_unit_cents"] = nextDomain
			updates["api_pack_cents"] = nextPackCents
			updates["api_pack_calls"] = nextPackCalls
			updates["topup_cents"] = nextTopup
			updates["pricing_rev"] = curPricing + 1
			where = where.Where("pricing_rev = ?", current.PricingRev)
		}

		if len(updates) == 0 {
			updated = current
			return nil
		}
		res := where.Updates(updates)
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected != 1 {
			var latest models.SystemBillingSettings
			if reloadErr := tx.First(&latest, "id = ?", 1).Error; reloadErr != nil {
				return reloadErr
			}
			return &settingsVersionConflictError{
				CurrentVersion: max(normalizedPositiveVersion(latest.PricingRev), normalizedPositiveVersion(latest.PaymentRev)),
				Latest:         billingSettingsDTO(&latest),
				Message:        "billing settings changed, reload before saving",
			}
		}
		return tx.First(&updated, "id = ?", 1).Error
	})
	if err != nil {
		handleSettingsWriteError(c, err)
		return
	}
	h.audit("billing_settings.patch", actor(c), "system-billing-settings", "")
	ok(c, billingSettingsDTO(&updated))
}

// ---- helpers ----

func billingEpayConfigured(settings *models.SystemBillingSettings) bool {
	return strings.TrimSpace(settings.EpayGatewayURL) != "" &&
		strings.TrimSpace(settings.EpayPID) != "" &&
		strings.TrimSpace(settings.EpayKey) != ""
}

func billingOrderDTO(order *models.Order) gin.H {
	dto := gin.H{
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
	if order.BenefitID != nil {
		dto["benefit_id"] = order.BenefitID
	}
	if order.ConfirmedDurationDays > 0 {
		dto["confirmed_duration_days"] = order.ConfirmedDurationDays
	}
	if order.DurationPolicy != "" {
		dto["duration_policy"] = order.DurationPolicy
	}
	if order.SaleConfigRev > 0 {
		dto["sale_config_rev"] = order.SaleConfigRev
	}
	return dto
}

func (h *Handler) planNamesByID(orders []models.Order) map[uint]string {
	names, err := planNamesByIDTx(h.DB, orders)
	if err != nil {
		return map[uint]string{}
	}
	return names
}

func planNamesByIDTx(tx *gorm.DB, orders []models.Order) (map[uint]string, error) {
	seen := make(map[uint]struct{}, len(orders))
	planIDs := make([]uint, 0, len(orders))
	for i := range orders {
		id := orders[i].PlanID
		if id == 0 {
			continue
		}
		if _, exists := seen[id]; exists {
			continue
		}
		seen[id] = struct{}{}
		planIDs = append(planIDs, id)
	}
	names := make(map[uint]string, len(planIDs))
	if len(planIDs) == 0 {
		return names, nil
	}
	var plans []models.Plan
	if err := tx.Where("id IN ?", planIDs).Select("id", "code", "name").Find(&plans).Error; err != nil {
		return nil, err
	}
	for _, plan := range plans {
		name := strings.TrimSpace(plan.Name)
		if name == "" {
			name = plan.Code
		}
		names[plan.ID] = name
	}
	return names, nil
}

func (h *Handler) userEmailsByID(orders []models.Order) map[uint]string {
	emails, err := userEmailsByIDTx(h.DB, orders)
	if err != nil {
		return map[uint]string{}
	}
	return emails
}

func userEmailsByIDTx(tx *gorm.DB, orders []models.Order) (map[uint]string, error) {
	seen := make(map[uint]struct{}, len(orders))
	userIDs := make([]uint, 0, len(orders))
	for i := range orders {
		id := orders[i].UserID
		if id == 0 {
			continue
		}
		if _, exists := seen[id]; exists {
			continue
		}
		seen[id] = struct{}{}
		userIDs = append(userIDs, id)
	}
	emails := make(map[uint]string, len(userIDs))
	if len(userIDs) == 0 {
		return emails, nil
	}
	var users []models.User
	if err := tx.Where("id IN ?", userIDs).Select("id", "email").Find(&users).Error; err != nil {
		return nil, err
	}
	for _, user := range users {
		emails[user.ID] = user.Email
	}
	return emails, nil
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
		"pricing_version":    normalizedPositiveVersion(settings.PricingRev),
		"payment_version":    normalizedPositiveVersion(settings.PaymentRev),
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
