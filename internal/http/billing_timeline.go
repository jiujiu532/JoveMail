package httpapi

import (
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"

	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

const (
	billingTimelineCategoryAll      = "all"
	billingTimelineCategoryOrders   = "orders"
	billingTimelineCategoryWallet   = "wallet"
	billingTimelineCategoryAPICalls = "api_calls"

	billingTimelineStatusAll       = "all"
	billingTimelineStatusCompleted = "completed"

	billingTimelineRecordOrder          = "order"
	billingTimelineRecordLedger         = "ledger"
	billingTimelineRecordAPICallSummary = "api_call_summary"

	billingTimelineReasonAPICall      = "api_call"
	billingTimelineReasonTopup        = "topup"
	billingTimelineReasonPlanPurchase = "plan_purchase"
	billingTimelineReasonPlanOrder    = "plan_order"

	billingTimelineQueryMaxRunes = 120
	billingTimelineIDChunkSize   = 500
)

// billingTimelineRollupBatchSize 控制流式汇总 api_call 时的单批扫描量，测试可临时调小验证分批逻辑。
var billingTimelineRollupBatchSize = 2000

type billingTimelineItemDTO struct {
	ID              string     `json:"id"`
	RecordType      string     `json:"record_type"` // "order" | "ledger" | "api_call_summary"
	Category        string     `json:"category"`    // "orders" | "wallet" | "api_calls"
	Reason          string     `json:"reason"`
	Status          string     `json:"status"` // "pending" | "manual_review" | "paid" | "cancelled" | "expired" | "completed"
	AmountCents     int64      `json:"amount_cents"`
	DeltaCents      int64      `json:"delta_cents"`
	DeltaCalls      int64      `json:"delta_calls"`
	CallCount       int64      `json:"call_count"`
	OrderID         *uint      `json:"order_id,omitempty"`
	OrderNo         string     `json:"order_no,omitempty"`
	OrderKind       string     `json:"order_kind,omitempty"`
	PlanID          *uint      `json:"plan_id,omitempty"`
	PlanName        string     `json:"plan_name,omitempty"`
	Duration        string     `json:"duration,omitempty"`
	Provider        string     `json:"provider,omitempty"`
	ExpireAt        *time.Time `json:"expire_at,omitempty"`
	RejectionReason string     `json:"rejection_reason,omitempty"`
	APIKeyID        *uint      `json:"api_key_id,omitempty"`
	APIKeyName      string     `json:"api_key_name,omitempty"`
	OperationID     *uint      `json:"operation_id,omitempty"`
	RefID           string     `json:"ref_id,omitempty"`
	Note            string     `json:"note,omitempty"`
	CreatedAt       time.Time  `json:"created_at"`
}

type billingTimelineSummaryDTO struct {
	Total         int64 `json:"total"`
	PendingAction int64 `json:"pending_action"` // pending + manual_review orders across full timeline
	CreditCount   int64 `json:"credit_count"`   // items with delta_cents > 0 || delta_calls > 0
	DebitCount    int64 `json:"debit_count"`    // items with delta_cents < 0 || delta_calls < 0 || (record_type == "order" && status == "paid" && delta_cents == 0 && amount_cents > 0)
	APICallsTotal int64 `json:"api_calls_total"`
}

type billingTimelineEntry struct {
	item         billingTimelineItemDTO
	sortPriority int
	sortID       uint
}

type apiCallRollupKey struct {
	dayKey   string
	apiKeyID uint
}

type apiCallRollupBucket struct {
	dayKey     string
	apiKeyID   uint
	callCount  int64
	deltaCalls int64
	latestAt   time.Time
	maxID      uint
}

type rawAPICallRef struct {
	id        uint
	createdAt time.Time
}

type billingTimelineBuildResult struct {
	entries            []billingTimelineEntry
	apiCallsTotal      int64
	apiKeyNames        map[uint]string
	matchedRawAPICalls []rawAPICallRef
}

// GET /api/billing/timeline — 统一账务时间线：合并订单与钱包流水、去重同单流水，并按本地自然日 + API Key 自动汇总 api_call。
func (h *Handler) getBillingTimeline(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}

	page := parsePage(c.Query("page"))
	perPage, err := parseStrictPerPage(c.Query("per_page"), 10, consoleMaxPerPage)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	createdFrom, createdBefore, err := parseConsoleTimeRange(c.Query("created_from"), c.Query("created_before"), personalTimeRangeDatasetSpec)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}

	category := strings.ToLower(strings.TrimSpace(c.Query("category")))
	if category == "" {
		category = billingTimelineCategoryAll
	}
	switch category {
	case billingTimelineCategoryAll, billingTimelineCategoryOrders, billingTimelineCategoryWallet, billingTimelineCategoryAPICalls:
	default:
		fail(c, http.StatusBadRequest, "invalid category")
		return
	}

	statusFilter := strings.ToLower(strings.TrimSpace(c.Query("status")))
	if statusFilter == "" {
		statusFilter = billingTimelineStatusAll
	}
	switch statusFilter {
	case billingTimelineStatusAll, models.OrderStatusPending, models.OrderStatusManualReview, billingTimelineStatusCompleted, models.OrderStatusCancelled:
	default:
		fail(c, http.StatusBadRequest, "invalid status")
		return
	}

	q := strings.TrimSpace(c.Query("q"))
	if runes := []rune(q); len(runes) > billingTimelineQueryMaxRunes {
		q = string(runes[:billingTimelineQueryMaxRunes])
	}
	qLower := strings.ToLower(q)

	// 当 category=api_calls 且带搜索词（未直接命中 reason="api_call"）时，在单次 api_call 分批扫描内同步筛选明细，避免双扫。
	rawSearchQuery := ""
	if category == billingTimelineCategoryAPICalls &&
		(statusFilter == billingTimelineStatusAll || statusFilter == billingTimelineStatusCompleted) &&
		qLower != "" && !strings.Contains(billingTimelineReasonAPICall, qLower) {
		rawSearchQuery = qLower
	}

	built, err := h.buildBillingTimeline(user.ID, rawSearchQuery, createdFrom, createdBefore)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	summary := summarizeBillingTimeline(built.entries, built.apiCallsTotal)

	// category=api_calls 进入逐条明细模式，展开单次 -1 扣减记录。
	if category == billingTimelineCategoryAPICalls {
		if statusFilter != billingTimelineStatusAll && statusFilter != billingTimelineStatusCompleted {
			ok(c, gin.H{
				"items":       []billingTimelineItemDTO{},
				"page":        1,
				"per_page":    perPage,
				"total":       int64(0),
				"total_pages": 1,
				"summary":     summary,
			})
			return
		}
		items, resolvedPage, total, totalPages, err := h.listRawAPICallTimeline(user.ID, page, perPage, qLower, createdFrom, createdBefore, built.apiCallsTotal, built.apiKeyNames, built.matchedRawAPICalls)
		if err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		ok(c, gin.H{
			"items":       items,
			"page":        resolvedPage,
			"per_page":    perPage,
			"total":       total,
			"total_pages": totalPages,
			"summary":     summary,
		})
		return
	}

	filtered := make([]billingTimelineEntry, 0, len(built.entries))
	for _, entry := range built.entries {
		if !matchesBillingTimelineCategory(entry.item, category) {
			continue
		}
		if !matchesBillingTimelineStatus(entry.item, statusFilter) {
			continue
		}
		if !matchesBillingTimelineQuery(entry.item, qLower) {
			continue
		}
		filtered = append(filtered, entry)
	}

	sortBillingTimelineEntries(filtered)

	total := int64(len(filtered))
	totalPages := pageCount(total, perPage)
	if page > totalPages {
		page = totalPages
	}
	start := (page - 1) * perPage
	items := make([]billingTimelineItemDTO, 0)
	if start < len(filtered) {
		end := start + perPage
		if end > len(filtered) {
			end = len(filtered)
		}
		items = make([]billingTimelineItemDTO, 0, end-start)
		for _, entry := range filtered[start:end] {
			items = append(items, entry.item)
		}
	}

	ok(c, gin.H{
		"items":       items,
		"page":        page,
		"per_page":    perPage,
		"total":       total,
		"total_pages": totalPages,
		"summary":     summary,
	})
}

func (h *Handler) buildBillingTimeline(userID uint, rawAPICallQuery string, createdFrom, createdBefore *time.Time) (billingTimelineBuildResult, error) {
	var orders []models.Order
	ordersQ := applyConsoleTimeRange(h.DB.Where("user_id = ?", userID), "created_at", createdFrom, createdBefore)
	if err := ordersQ.Order("id ASC").Find(&orders).Error; err != nil {
		return billingTimelineBuildResult{}, err
	}
	planNameByID := h.timelinePlanNamesByID(orders)

	orderEntries := make([]billingTimelineEntry, 0, len(orders))
	orderIndexByID := make(map[uint]int, len(orders))
	orderNoByID := make(map[uint]string, len(orders))
	for i := range orders {
		order := &orders[i]
		orderKind := strings.TrimSpace(order.Kind)
		if orderKind == "" {
			orderKind = "plan"
		}
		reason := billingTimelineReasonPlanOrder
		switch {
		case orderKind == billingTimelineReasonTopup:
			reason = billingTimelineReasonTopup
		case order.Provider == models.PaymentProviderWallet:
			reason = billingTimelineReasonPlanPurchase
		}
		var planID *uint
		var planName string
		if order.PlanID > 0 {
			planID = uintPtr(order.PlanID)
			planName = planNameByID[order.PlanID]
		}
		var expireAt *time.Time
		if !order.ExpireAt.IsZero() {
			exp := order.ExpireAt
			expireAt = &exp
		}
		item := billingTimelineItemDTO{
			ID:              fmt.Sprintf("order-%d", order.ID),
			RecordType:      billingTimelineRecordOrder,
			Category:        billingTimelineCategoryOrders,
			Reason:          reason,
			Status:          order.Status,
			AmountCents:     order.AmountCents,
			OrderID:         uintPtr(order.ID),
			OrderNo:         order.OrderNo,
			OrderKind:       orderKind,
			PlanID:          planID,
			PlanName:        planName,
			Duration:        order.Duration,
			Provider:        order.Provider,
			ExpireAt:        expireAt,
			RejectionReason: orderMetaValue(order.MetaJSON, "rejection_reason"),
			Note:            orderMetaValue(order.MetaJSON, "claim_note"),
			CreatedAt:       order.CreatedAt,
		}
		orderIndexByID[order.ID] = len(orderEntries)
		orderNoByID[order.ID] = order.OrderNo
		orderEntries = append(orderEntries, billingTimelineEntry{
			item:         item,
			sortPriority: 3,
			sortID:       order.ID,
		})
	}

	var walletLedgers []models.CreditLedger
	walletQ := applyConsoleTimeRange(
		h.DB.Where("user_id = ? AND reason NOT IN (?, ?)", userID, models.CreditReasonOrderPaid, billingTimelineReasonAPICall),
		"created_at",
		createdFrom,
		createdBefore,
	)
	if err := walletQ.
		Order("id ASC").
		Find(&walletLedgers).Error; err != nil {
		return billingTimelineBuildResult{}, err
	}

	apiKeyIDSet := make(map[uint]struct{})
	ledgerEntries := make([]billingTimelineEntry, 0, len(walletLedgers))
	for i := range walletLedgers {
		row := &walletLedgers[i]
		if row.APIKeyID > 0 {
			apiKeyIDSet[row.APIKeyID] = struct{}{}
		}
		// 同订单的充值入账 / 余额购套餐流水合并回订单本身，避免双行重复展示。
		if row.OrderID > 0 && (row.Reason == billingTimelineReasonTopup || row.Reason == billingTimelineReasonPlanPurchase) {
			if idx, exists := orderIndexByID[row.OrderID]; exists {
				target := &orderEntries[idx].item
				target.DeltaCents += row.DeltaCents
				target.DeltaCalls += row.DeltaCalls
				if row.OperationID > 0 {
					target.OperationID = uintPtr(row.OperationID)
				}
				if note := strings.TrimSpace(row.Note); note != "" {
					target.Note = note
				}
				if target.RefID == "" && strings.TrimSpace(row.RefID) != "" {
					target.RefID = strings.TrimSpace(row.RefID)
				}
				if target.APIKeyID == nil && row.APIKeyID > 0 {
					target.APIKeyID = uintPtr(row.APIKeyID)
				}
				continue
			}
		}

		// 退款、服务补偿、人工调账等即使关联 OrderID 也保持独立钱包流水行。
		ledgerEntries = append(ledgerEntries, billingTimelineEntry{
			item: billingTimelineItemDTO{
				ID:          fmt.Sprintf("ledger-%d", row.ID),
				RecordType:  billingTimelineRecordLedger,
				Category:    billingTimelineCategoryWallet,
				Reason:      row.Reason,
				Status:      billingTimelineStatusCompleted,
				DeltaCents:  row.DeltaCents,
				DeltaCalls:  row.DeltaCalls,
				OrderID:     uintPtrOrNil(row.OrderID),
				OrderNo:     orderNoByID[row.OrderID],
				APIKeyID:    uintPtrOrNil(row.APIKeyID),
				OperationID: uintPtrOrNil(row.OperationID),
				RefID:       row.RefID,
				Note:        row.Note,
				CreatedAt:   row.CreatedAt,
			},
			sortPriority: 2,
			sortID:       row.ID,
		})
	}

	// 流式分批扫描 api_call，按站点业务自然日（h.calendar()）+ API Key 聚合；
	// 需要按关键词搜索明细时预先加载用户 API Key 名称并在同一次分批扫描中收集命中项，避免双扫全量 api_call。
	cal := h.calendar()
	var apiKeyNames map[uint]string
	var matchedRawAPICalls []rawAPICallRef
	apiCallSelectCols := []string{"id", "api_key_id", "delta_calls", "created_at"}
	if rawAPICallQuery != "" {
		apiKeyNames = h.allAPIKeyNamesForUser(userID)
		matchedRawAPICalls = make([]rawAPICallRef, 0)
		apiCallSelectCols = []string{"id", "api_key_id", "delta_calls", "ref_id", "note", "created_at"}
	}

	rollupBuckets := make(map[apiCallRollupKey]*apiCallRollupBucket)
	var apiCallsTotal int64
	var batch []models.CreditLedger
	apiCallQ := applyConsoleTimeRange(
		h.DB.Model(&models.CreditLedger{}).
			Select(apiCallSelectCols).
			Where("user_id = ? AND reason = ?", userID, billingTimelineReasonAPICall),
		"created_at",
		createdFrom,
		createdBefore,
	)
	if err := apiCallQ.
		Order("id ASC").
		FindInBatches(&batch, billingTimelineRollupBatchSize, func(_ *gorm.DB, _ int) error {
			for i := range batch {
				row := &batch[i]
				apiCallsTotal++
				dayKey := cal.DayKey(row.CreatedAt)
				key := apiCallRollupKey{dayKey: dayKey, apiKeyID: row.APIKeyID}
				bucket, exists := rollupBuckets[key]
				if !exists {
					bucket = &apiCallRollupBucket{
						dayKey:   dayKey,
						apiKeyID: row.APIKeyID,
						latestAt: row.CreatedAt,
						maxID:    row.ID,
					}
					rollupBuckets[key] = bucket
				}
				bucket.callCount++
				bucket.deltaCalls += row.DeltaCalls
				if row.CreatedAt.After(bucket.latestAt) {
					bucket.latestAt = row.CreatedAt
				}
				if row.ID > bucket.maxID {
					bucket.maxID = row.ID
				}
				if row.APIKeyID > 0 {
					apiKeyIDSet[row.APIKeyID] = struct{}{}
				}
				if rawAPICallQuery != "" && matchesRawAPICallQuery(row, apiKeyNames[row.APIKeyID], rawAPICallQuery) {
					matchedRawAPICalls = append(matchedRawAPICalls, rawAPICallRef{id: row.ID, createdAt: row.CreatedAt})
				}
			}
			return nil
		}).Error; err != nil {
		return billingTimelineBuildResult{}, err
	}

	if apiKeyNames == nil {
		apiKeyNames = h.apiKeyNamesByID(userID, apiKeyIDSet)
	}

	allEntries := make([]billingTimelineEntry, 0, len(orderEntries)+len(ledgerEntries)+len(rollupBuckets))
	for _, entry := range orderEntries {
		if entry.item.APIKeyID != nil && *entry.item.APIKeyID > 0 {
			entry.item.APIKeyName = apiKeyNames[*entry.item.APIKeyID]
		}
		allEntries = append(allEntries, entry)
	}
	for _, entry := range ledgerEntries {
		if entry.item.APIKeyID != nil && *entry.item.APIKeyID > 0 {
			entry.item.APIKeyName = apiKeyNames[*entry.item.APIKeyID]
		}
		allEntries = append(allEntries, entry)
	}
	for _, bucket := range rollupBuckets {
		allEntries = append(allEntries, billingTimelineEntry{
			item: billingTimelineItemDTO{
				ID:         fmt.Sprintf("api-rollup-%s-%d", bucket.dayKey, bucket.apiKeyID),
				RecordType: billingTimelineRecordAPICallSummary,
				Category:   billingTimelineCategoryAPICalls,
				Reason:     billingTimelineReasonAPICall,
				Status:     billingTimelineStatusCompleted,
				DeltaCalls: bucket.deltaCalls,
				CallCount:  bucket.callCount,
				APIKeyID:   uintPtrOrNil(bucket.apiKeyID),
				APIKeyName: apiKeyNames[bucket.apiKeyID],
				RefID:      bucket.dayKey,
				CreatedAt:  bucket.latestAt,
			},
			sortPriority: 1,
			sortID:       bucket.maxID,
		})
	}

	return billingTimelineBuildResult{
		entries:            allEntries,
		apiCallsTotal:      apiCallsTotal,
		apiKeyNames:        apiKeyNames,
		matchedRawAPICalls: matchedRawAPICalls,
	}, nil
}

func (h *Handler) listRawAPICallTimeline(userID uint, page, perPage int, qLower string, createdFrom, createdBefore *time.Time, apiCallsTotal int64, apiKeyNames map[uint]string, preMatched []rawAPICallRef) ([]billingTimelineItemDTO, int, int64, int, error) {
	// 无关键词或关键词直接命中 reason="api_call" 时，所有行均匹配，走数据库直接分页避免全量加载。
	if qLower == "" || strings.Contains(billingTimelineReasonAPICall, qLower) {
		total := apiCallsTotal
		totalPages := pageCount(total, perPage)
		if page > totalPages {
			page = totalPages
		}
		if total == 0 {
			return []billingTimelineItemDTO{}, page, 0, totalPages, nil
		}
		var rows []models.CreditLedger
		rawQ := applyConsoleTimeRange(
			h.DB.Where("user_id = ? AND reason = ?", userID, billingTimelineReasonAPICall),
			"created_at",
			createdFrom,
			createdBefore,
		)
		if err := rawQ.
			Order(consoleTimestampOrderExpr(h.DB, "created_at") + " DESC, id DESC").
			Offset((page - 1) * perPage).
			Limit(perPage).
			Find(&rows).Error; err != nil {
			return nil, page, 0, totalPages, err
		}
		items := make([]billingTimelineItemDTO, 0, len(rows))
		for i := range rows {
			items = append(items, rawAPICallDTO(&rows[i], apiKeyNames))
		}
		return items, page, total, totalPages, nil
	}

	// 复用 buildBillingTimeline 单次分批扫描收集的命中引用，按 created_at DESC, id DESC 排序后仅回表当前页记录。
	matched := preMatched
	if matched == nil {
		matched = make([]rawAPICallRef, 0)
	}

	sort.Slice(matched, func(i, j int) bool {
		if !matched[i].createdAt.Equal(matched[j].createdAt) {
			return matched[i].createdAt.After(matched[j].createdAt)
		}
		return matched[i].id > matched[j].id
	})

	total := int64(len(matched))
	totalPages := pageCount(total, perPage)
	if page > totalPages {
		page = totalPages
	}
	start := (page - 1) * perPage
	if start >= len(matched) {
		return []billingTimelineItemDTO{}, page, total, totalPages, nil
	}
	end := start + perPage
	if end > len(matched) {
		end = len(matched)
	}
	pageRefs := matched[start:end]
	pageIDs := make([]uint, 0, len(pageRefs))
	for _, ref := range pageRefs {
		pageIDs = append(pageIDs, ref.id)
	}

	var rows []models.CreditLedger
	if err := h.DB.Where("user_id = ? AND id IN ?", userID, pageIDs).Find(&rows).Error; err != nil {
		return nil, page, total, totalPages, err
	}
	rowByID := make(map[uint]*models.CreditLedger, len(rows))
	for i := range rows {
		rowByID[rows[i].ID] = &rows[i]
	}

	items := make([]billingTimelineItemDTO, 0, len(pageRefs))
	for _, ref := range pageRefs {
		if row, ok := rowByID[ref.id]; ok {
			items = append(items, rawAPICallDTO(row, apiKeyNames))
		}
	}
	return items, page, total, totalPages, nil
}

func rawAPICallDTO(row *models.CreditLedger, apiKeyNames map[uint]string) billingTimelineItemDTO {
	return billingTimelineItemDTO{
		ID:          fmt.Sprintf("ledger-%d", row.ID),
		RecordType:  billingTimelineRecordLedger,
		Category:    billingTimelineCategoryAPICalls,
		Reason:      billingTimelineReasonAPICall,
		Status:      billingTimelineStatusCompleted,
		DeltaCents:  row.DeltaCents,
		DeltaCalls:  row.DeltaCalls,
		OrderID:     uintPtrOrNil(row.OrderID),
		APIKeyID:    uintPtrOrNil(row.APIKeyID),
		APIKeyName:  apiKeyNames[row.APIKeyID],
		OperationID: uintPtrOrNil(row.OperationID),
		RefID:       row.RefID,
		Note:        row.Note,
		CreatedAt:   row.CreatedAt,
	}
}

func summarizeBillingTimeline(entries []billingTimelineEntry, apiCallsTotal int64) billingTimelineSummaryDTO {
	summary := billingTimelineSummaryDTO{
		Total:         int64(len(entries)),
		APICallsTotal: apiCallsTotal,
	}
	for _, entry := range entries {
		item := entry.item
		if item.RecordType == billingTimelineRecordOrder &&
			(item.Status == models.OrderStatusPending || item.Status == models.OrderStatusManualReview) {
			summary.PendingAction++
		}
		if item.DeltaCents > 0 || item.DeltaCalls > 0 {
			summary.CreditCount++
		}
		if item.DeltaCents < 0 || item.DeltaCalls < 0 ||
			(item.RecordType == billingTimelineRecordOrder &&
				item.Status == models.OrderStatusPaid &&
				item.OrderKind != billingTimelineReasonTopup &&
				item.DeltaCents == 0 &&
				item.AmountCents > 0) {
			summary.DebitCount++
		}
	}
	return summary
}

func matchesBillingTimelineCategory(item billingTimelineItemDTO, category string) bool {
	switch category {
	case billingTimelineCategoryAll:
		return true
	case billingTimelineCategoryOrders:
		return item.RecordType == billingTimelineRecordOrder ||
			(item.RecordType == billingTimelineRecordLedger &&
				(item.Reason == billingTimelineReasonTopup || item.Reason == billingTimelineReasonPlanPurchase))
	case billingTimelineCategoryWallet:
		if item.RecordType == billingTimelineRecordLedger && item.Reason != billingTimelineReasonAPICall {
			return true
		}
		return item.RecordType == billingTimelineRecordOrder && (item.DeltaCents != 0 || item.DeltaCalls != 0)
	default:
		return false
	}
}

func matchesBillingTimelineStatus(item billingTimelineItemDTO, statusFilter string) bool {
	switch statusFilter {
	case billingTimelineStatusAll:
		return true
	case models.OrderStatusPending:
		return item.Status == models.OrderStatusPending
	case models.OrderStatusManualReview:
		return item.Status == models.OrderStatusManualReview
	case billingTimelineStatusCompleted:
		return item.Status == models.OrderStatusPaid || item.Status == billingTimelineStatusCompleted
	case models.OrderStatusCancelled:
		return item.Status == models.OrderStatusCancelled || item.Status == models.OrderStatusExpired
	default:
		return false
	}
}

func matchesBillingTimelineQuery(item billingTimelineItemDTO, qLower string) bool {
	if qLower == "" {
		return true
	}
	if containsFold(item.OrderNo, qLower) ||
		containsFold(item.PlanName, qLower) ||
		containsFold(item.RefID, qLower) ||
		containsFold(item.Note, qLower) ||
		containsFold(item.APIKeyName, qLower) ||
		containsFold(item.Reason, qLower) ||
		containsFold(item.Provider, qLower) ||
		containsFold(item.RejectionReason, qLower) {
		return true
	}
	if item.APIKeyID != nil && *item.APIKeyID > 0 {
		if strings.Contains(fmt.Sprintf("key #%d", *item.APIKeyID), qLower) {
			return true
		}
	}
	return false
}

func matchesRawAPICallQuery(row *models.CreditLedger, apiKeyName, qLower string) bool {
	if containsFold(row.RefID, qLower) ||
		containsFold(row.Note, qLower) ||
		containsFold(apiKeyName, qLower) {
		return true
	}
	if row.APIKeyID > 0 && strings.Contains(fmt.Sprintf("key #%d", row.APIKeyID), qLower) {
		return true
	}
	return false
}

func containsFold(value, qLower string) bool {
	if value == "" {
		return false
	}
	return strings.Contains(strings.ToLower(value), qLower)
}

func sortBillingTimelineEntries(entries []billingTimelineEntry) {
	sort.Slice(entries, func(i, j int) bool {
		a, b := entries[i], entries[j]
		if !a.item.CreatedAt.Equal(b.item.CreatedAt) {
			return a.item.CreatedAt.After(b.item.CreatedAt)
		}
		if a.sortPriority != b.sortPriority {
			return a.sortPriority > b.sortPriority
		}
		if a.sortID != b.sortID {
			return a.sortID > b.sortID
		}
		return a.item.ID > b.item.ID
	})
}

func (h *Handler) timelinePlanNamesByID(orders []models.Order) map[uint]string {
	seen := make(map[uint]struct{}, len(orders))
	planIDs := make([]uint, 0, len(orders))
	for i := range orders {
		id := orders[i].PlanID
		if id == 0 {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		planIDs = append(planIDs, id)
	}
	names := make(map[uint]string, len(planIDs))
	if len(planIDs) == 0 {
		return names
	}
	for start := 0; start < len(planIDs); start += billingTimelineIDChunkSize {
		end := start + billingTimelineIDChunkSize
		if end > len(planIDs) {
			end = len(planIDs)
		}
		var plans []models.Plan
		if err := h.DB.Where("id IN ?", planIDs[start:end]).Select("id", "code", "name").Find(&plans).Error; err != nil {
			return names
		}
		for _, plan := range plans {
			name := strings.TrimSpace(plan.Name)
			if name == "" {
				name = plan.Code
			}
			names[plan.ID] = name
		}
	}
	return names
}

// allAPIKeyNamesForUser 仅查询本人全部 API Key 的 id 与 name，绝不读取或暴露密钥哈希与密文。
func (h *Handler) allAPIKeyNamesForUser(userID uint) map[uint]string {
	var keys []models.APIKey
	if err := h.DB.Model(&models.APIKey{}).
		Select("id", "name").
		Where("owner_id = ?", userID).
		Find(&keys).Error; err != nil {
		return map[uint]string{}
	}
	names := make(map[uint]string, len(keys))
	for _, key := range keys {
		names[key.ID] = strings.TrimSpace(key.Name)
	}
	return names
}

// apiKeyNamesByID 仅查询本人 API Key 的 id 与 name，绝不读取或暴露密钥哈希与密文。
func (h *Handler) apiKeyNamesByID(userID uint, idSet map[uint]struct{}) map[uint]string {
	names := make(map[uint]string, len(idSet))
	if len(idSet) == 0 {
		return names
	}
	ids := make([]uint, 0, len(idSet))
	for id := range idSet {
		if id > 0 {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return names
	}
	for start := 0; start < len(ids); start += billingTimelineIDChunkSize {
		end := start + billingTimelineIDChunkSize
		if end > len(ids) {
			end = len(ids)
		}
		var keys []models.APIKey
		if err := h.DB.Model(&models.APIKey{}).
			Select("id", "name").
			Where("owner_id = ? AND id IN ?", userID, ids[start:end]).
			Find(&keys).Error; err != nil {
			return names
		}
		for _, key := range keys {
			names[key.ID] = strings.TrimSpace(key.Name)
		}
	}
	return names
}

func uintPtr(value uint) *uint {
	v := value
	return &v
}

func uintPtrOrNil(value uint) *uint {
	if value == 0 {
		return nil
	}
	v := value
	return &v
}
