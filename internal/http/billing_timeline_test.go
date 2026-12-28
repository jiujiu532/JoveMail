package httpapi

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"jovemail/internal/apispec"
	"jovemail/internal/auth"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

type timelineResponseEnvelope struct {
	Success bool   `json:"success"`
	Error   string `json:"error"`
	Data    struct {
		Items      []billingTimelineItemDTO  `json:"items"`
		Page       int                       `json:"page"`
		PerPage    int                       `json:"per_page"`
		Total      int64                     `json:"total"`
		TotalPages int                       `json:"total_pages"`
		Summary    billingTimelineSummaryDTO `json:"summary"`
	} `json:"data"`
}

func billingTimelineTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	database := billingHTTPTestDB(t)
	if err := database.AutoMigrate(&models.APIKey{}, &models.APIUsageLog{}); err != nil {
		t.Fatal(err)
	}
	return database
}

func decodeTimelineResponse(t *testing.T, body []byte) timelineResponseEnvelope {
	t.Helper()
	var resp timelineResponseEnvelope
	if err := json.Unmarshal(body, &resp); err != nil {
		t.Fatalf("failed to decode timeline response: %v: %s", err, string(body))
	}
	return resp
}

// requestTimeline 使用新的路由器实例请求同一数据库，避免测试内连续查询触发 billingGroup 的 5 次突发限流。
func requestTimeline(t *testing.T, database *gorm.DB, headers map[string]string, query string) (int, []byte) {
	t.Helper()
	path := "/api/billing/timeline"
	if query != "" {
		path += "?" + query
	}
	rec := perform(testRouter(t, database), http.MethodGet, path, nil, headers)
	return rec.Code, rec.Body.Bytes()
}

func mustGetTimeline(t *testing.T, database *gorm.DB, headers map[string]string, query string) timelineResponseEnvelope {
	t.Helper()
	code, body := requestTimeline(t, database, headers, query)
	if code != http.StatusOK {
		t.Fatalf("GET /api/billing/timeline?%s = %d, want 200: %s", query, code, string(body))
	}
	return decodeTimelineResponse(t, body)
}

func seedTimelineAPIKey(t *testing.T, database *gorm.DB, ownerID uint, name string) models.APIKey {
	t.Helper()
	key := models.APIKey{
		OwnerID:   &ownerID,
		Name:      name,
		KeyPrefix: "key-jovemail-test",
		KeyHash:   "secret-hash-must-never-leak-" + name,
		KeyValue:  "enc:secret-value-must-never-leak-" + name,
		Enabled:   true,
	}
	if err := database.Create(&key).Error; err != nil {
		t.Fatal(err)
	}
	return key
}

func TestBillingTimelineAuthAndValidation(t *testing.T) {
	database := billingTimelineTestDB(t)
	billingSeedAccount(t, database, "timeline-user@example.com", models.UserRoleUser)
	router := testRouter(t, database)

	// 未登录返回 401。
	unauth := perform(router, http.MethodGet, "/api/billing/timeline", nil, nil)
	if unauth.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated status = %d, want 401: %s", unauth.Code, unauth.Body.String())
	}

	headers := billingLogin(t, router, "timeline-user@example.com")

	// 空账务时间线返回合法空数组与归零 summary。
	empty := perform(router, http.MethodGet, "/api/billing/timeline", nil, headers)
	if empty.Code != http.StatusOK {
		t.Fatalf("empty timeline status = %d: %s", empty.Code, empty.Body.String())
	}
	if strings.Contains(empty.Body.String(), `"items":null`) {
		t.Fatalf("items must be [] not null: %s", empty.Body.String())
	}
	emptyResp := decodeTimelineResponse(t, empty.Body.Bytes())
	if !emptyResp.Success || len(emptyResp.Data.Items) != 0 || emptyResp.Data.Total != 0 || emptyResp.Data.TotalPages != 1 || emptyResp.Data.Page != 1 {
		t.Fatalf("unexpected empty timeline payload: %+v", emptyResp.Data)
	}
	if emptyResp.Data.Summary != (billingTimelineSummaryDTO{}) {
		t.Fatalf("unexpected empty summary: %+v", emptyResp.Data.Summary)
	}

	// 非法 category 返回 400。
	badCategory := perform(router, http.MethodGet, "/api/billing/timeline?category=unknown", nil, headers)
	if badCategory.Code != http.StatusBadRequest {
		t.Fatalf("invalid category status = %d, want 400: %s", badCategory.Code, badCategory.Body.String())
	}
	if !strings.Contains(badCategory.Body.String(), "invalid category") {
		t.Fatalf("invalid category error = %s", badCategory.Body.String())
	}

	// 非法 status 返回 400。
	badStatus := perform(router, http.MethodGet, "/api/billing/timeline?status=paid", nil, headers)
	if badStatus.Code != http.StatusBadRequest {
		t.Fatalf("invalid status = %d, want 400: %s", badStatus.Code, badStatus.Body.String())
	}
	if !strings.Contains(badStatus.Body.String(), "invalid status") {
		t.Fatalf("invalid status error = %s", badStatus.Body.String())
	}

	// 超长 q（>120 runes）被安全截断而不报错。
	longQ := strings.Repeat("测", 150)
	longResp := perform(router, http.MethodGet, "/api/billing/timeline?q="+url.QueryEscape(longQ), nil, headers)
	if longResp.Code != http.StatusOK {
		t.Fatalf("long q status = %d, want 200: %s", longResp.Code, longResp.Body.String())
	}
}

func TestBillingTimelineDedupCategoriesStatusesAndIsolation(t *testing.T) {
	database := billingTimelineTestDB(t)
	user := billingSeedAccount(t, database, "alice@example.com", models.UserRoleUser)
	other := billingSeedAccount(t, database, "bob@example.com", models.UserRoleUser)
	plus := billingSeedPlan(t, database, "plus", 990, true)
	pro := billingSeedPlan(t, database, "pro", 1990, true)

	base := time.Date(2026, 5, 10, 10, 0, 0, 0, time.Local)
	exp := base.Add(30 * time.Minute)
	paidAt := base.Add(time.Minute)

	// 1. 已支付充值订单 + 同单 topup 流水 → 应合并为 1 条 order，归属 all/orders/wallet，计入 credit_count。
	topupOrder := models.Order{
		Kind:        "topup",
		OrderNo:     "JM-TOPUP-001",
		UserID:      user.ID,
		AmountCents: 2000,
		Status:      models.OrderStatusPaid,
		Provider:    models.PaymentProviderEpay,
		PaidAt:      &paidAt,
		ExpireAt:    exp,
		CreatedAt:   base.Add(1 * time.Minute),
	}
	if err := database.Create(&topupOrder).Error; err != nil {
		t.Fatal(err)
	}
	if err := database.Create(&models.CreditLedger{
		UserID:     user.ID,
		OrderID:    topupOrder.ID,
		Reason:     "topup",
		RefID:      topupOrder.OrderNo,
		DeltaCents: 2000,
		Note:       "充值自动到账",
		CreatedAt:  base.Add(1*time.Minute + 5*time.Second),
	}).Error; err != nil {
		t.Fatal(err)
	}

	// 2. 余额购买套餐订单 + 同单 plan_purchase 流水 + order_paid 凭据 → 合并为 1 条 order，计入 debit_count。
	walletPlanOrder := models.Order{
		Kind:        "plan",
		OrderNo:     "JM-WALLET-002",
		UserID:      user.ID,
		PlanID:      plus.ID,
		Duration:    models.OrderDurationMonthly,
		AmountCents: 990,
		Status:      models.OrderStatusPaid,
		Provider:    models.PaymentProviderWallet,
		PaidAt:      &paidAt,
		ExpireAt:    exp,
		CreatedAt:   base.Add(2 * time.Minute),
	}
	if err := database.Create(&walletPlanOrder).Error; err != nil {
		t.Fatal(err)
	}
	if err := database.Create(&models.CreditLedger{
		UserID:      user.ID,
		OrderID:     walletPlanOrder.ID,
		OperationID: 88,
		Reason:      "plan_purchase",
		RefID:       "req-wallet-plan-2",
		DeltaCents:  -990,
		CreatedAt:   base.Add(2*time.Minute + 2*time.Second),
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := database.Create(&models.CreditLedger{
		UserID:    user.ID,
		OrderID:   walletPlanOrder.ID,
		Reason:    models.CreditReasonOrderPaid,
		RefID:     walletPlanOrder.OrderNo,
		CreatedAt: base.Add(2*time.Minute + 2*time.Second),
	}).Error; err != nil {
		t.Fatal(err)
	}

	// 3. 外部直购套餐订单（epay）+ order_paid 凭据 → amount_cents=1990, delta_cents=0；
	// 出现在 all/orders，不出现在 wallet；计入 summary.debit_count。
	extPlanOrder := models.Order{
		Kind:        "plan",
		OrderNo:     "JM-EPAY-003",
		UserID:      user.ID,
		PlanID:      pro.ID,
		Duration:    models.OrderDurationMonthly,
		AmountCents: 1990,
		Status:      models.OrderStatusPaid,
		Provider:    models.PaymentProviderEpay,
		PaidAt:      &paidAt,
		ExpireAt:    exp,
		CreatedAt:   base.Add(3 * time.Minute),
	}
	if err := database.Create(&extPlanOrder).Error; err != nil {
		t.Fatal(err)
	}
	if err := database.Create(&models.CreditLedger{
		UserID:    user.ID,
		OrderID:   extPlanOrder.ID,
		Reason:    models.CreditReasonOrderPaid,
		RefID:     extPlanOrder.OrderNo,
		CreatedAt: base.Add(3*time.Minute + 3*time.Second),
	}).Error; err != nil {
		t.Fatal(err)
	}

	// 4. 关联到 extPlanOrder 的 refund 流水 → 不得合并，必须保留为独立 ledger/wallet 行！
	refundLedger := models.CreditLedger{
		UserID:     user.ID,
		OrderID:    extPlanOrder.ID,
		Reason:     "refund",
		RefID:      "REFUND-003",
		DeltaCents: 500,
		Note:       "故障退差价",
		CreatedAt:  base.Add(4 * time.Minute),
	}
	if err := database.Create(&refundLedger).Error; err != nil {
		t.Fatal(err)
	}

	// 5. 待支付订单（pending）→ 计入 pending_action，不含在 wallet。
	pendingOrder := models.Order{
		Kind:        "plan",
		OrderNo:     "JM-PENDING-004",
		UserID:      user.ID,
		PlanID:      plus.ID,
		Duration:    models.OrderDurationQuarterly,
		AmountCents: 2800,
		Status:      models.OrderStatusPending,
		Provider:    models.PaymentProviderEpay,
		ExpireAt:    exp,
		CreatedAt:   base.Add(5 * time.Minute),
	}
	if err := database.Create(&pendingOrder).Error; err != nil {
		t.Fatal(err)
	}

	// 6. 人工审核中订单（manual_review）→ 计入 pending_action，带 claim_note。
	reviewOrder := models.Order{
		Kind:        "topup",
		OrderNo:     "JM-REVIEW-005",
		UserID:      user.ID,
		AmountCents: 3000,
		Status:      models.OrderStatusManualReview,
		Provider:    models.PaymentProviderManual,
		ExpireAt:    exp,
		MetaJSON:    `{"claim_note":"银行回单尾号 6688"}`,
		CreatedAt:   base.Add(6 * time.Minute),
	}
	if err := database.Create(&reviewOrder).Error; err != nil {
		t.Fatal(err)
	}

	// 7. 审核驳回订单（cancelled）→ 带 rejection_reason。
	cancelledOrder := models.Order{
		Kind:        "topup",
		OrderNo:     "JM-CANCEL-006",
		UserID:      user.ID,
		AmountCents: 1500,
		Status:      models.OrderStatusCancelled,
		Provider:    models.PaymentProviderManual,
		ExpireAt:    exp,
		MetaJSON:    `{"rejection_reason":"转账金额与订单不一致"}`,
		CreatedAt:   base.Add(7 * time.Minute),
	}
	if err := database.Create(&cancelledOrder).Error; err != nil {
		t.Fatal(err)
	}

	// 8. 过期订单（expired）→ 命中 status=cancelled 过滤。
	expiredOrder := models.Order{
		Kind:        "plan",
		OrderNo:     "JM-EXPIRED-007",
		UserID:      user.ID,
		PlanID:      pro.ID,
		Duration:    models.OrderDurationYearly,
		AmountCents: 19900,
		Status:      models.OrderStatusExpired,
		Provider:    models.PaymentProviderEpay,
		ExpireAt:    exp,
		CreatedAt:   base.Add(8 * time.Minute),
	}
	if err := database.Create(&expiredOrder).Error; err != nil {
		t.Fatal(err)
	}

	// 9. 兑换流水（exchange：delta_cents=-100, delta_calls=+1000）→ 同时计入 credit_count 和 debit_count。
	exchangeLedger := models.CreditLedger{
		UserID:     user.ID,
		Reason:     "exchange",
		RefID:      "EX-001",
		DeltaCents: -100,
		DeltaCalls: 1000,
		Note:       "兑换调用包",
		CreatedAt:  base.Add(9 * time.Minute),
	}
	if err := database.Create(&exchangeLedger).Error; err != nil {
		t.Fatal(err)
	}

	// 10. 孤儿 topup 流水（order_id=0）→ 出现在 all / orders / wallet。
	orphanTopup := models.CreditLedger{
		UserID:     user.ID,
		Reason:     "topup",
		RefID:      "ORPHAN-TOPUP-1",
		DeltaCents: 300,
		Note:       "历史迁移充值",
		CreatedAt:  base.Add(10 * time.Minute),
	}
	if err := database.Create(&orphanTopup).Error; err != nil {
		t.Fatal(err)
	}

	// 11. 其他用户的订单与流水，用于验证严格租户隔离。
	if err := database.Create(&models.Order{
		Kind:        "topup",
		OrderNo:     "JM-OTHER-999",
		UserID:      other.ID,
		AmountCents: 9999,
		Status:      models.OrderStatusPaid,
		Provider:    models.PaymentProviderEpay,
		ExpireAt:    exp,
		CreatedAt:   base.Add(11 * time.Minute),
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := database.Create(&models.CreditLedger{
		UserID:     other.ID,
		Reason:     models.CreditReasonManualAdjust,
		RefID:      "OTHER-ADJ",
		DeltaCents: 888,
		CreatedAt:  base.Add(11 * time.Minute),
	}).Error; err != nil {
		t.Fatal(err)
	}

	router := testRouter(t, database)
	headers := billingLogin(t, router, "alice@example.com")

	// 全量视图：7 条订单 + 3 条独立流水（refund + exchange + orphanTopup）= 10 条（topup & plan_purchase 已去重）。
	allResp := mustGetTimeline(t, database, headers, "per_page=50")
	if allResp.Data.Total != 10 || len(allResp.Data.Items) != 10 {
		t.Fatalf("all total = %d (len %d), want 10", allResp.Data.Total, len(allResp.Data.Items))
	}

	// 验证 summary：
	// total = 10
	// pending_action = 2 (pendingOrder + reviewOrder)
	// credit_count = 4 (topupOrder +2000, refundLedger +500, exchangeLedger +1000 calls, orphanTopup +300)
	// debit_count = 3 (walletPlanOrder -990, extPlanOrder paid/amount=1990/delta=0, exchangeLedger -100)
	// api_calls_total = 0
	wantSummary := billingTimelineSummaryDTO{
		Total:         10,
		PendingAction: 2,
		CreditCount:   4,
		DebitCount:    3,
		APICallsTotal: 0,
	}
	if allResp.Data.Summary != wantSummary {
		t.Fatalf("summary = %+v, want %+v", allResp.Data.Summary, wantSummary)
	}

	byID := make(map[string]billingTimelineItemDTO, len(allResp.Data.Items))
	for _, item := range allResp.Data.Items {
		if item.OrderNo == "JM-OTHER-999" || item.RefID == "OTHER-ADJ" {
			t.Fatalf("leaked other user's record: %+v", item)
		}
		byID[item.ID] = item
	}

	// 检查合并后的 topupOrder。
	gotTopup, ok := byID[fmt.Sprintf("order-%d", topupOrder.ID)]
	if !ok {
		t.Fatalf("missing merged topup order")
	}
	if gotTopup.RecordType != "order" || gotTopup.Reason != "topup" || gotTopup.AmountCents != 2000 || gotTopup.DeltaCents != 2000 || gotTopup.Note != "充值自动到账" {
		t.Fatalf("unexpected merged topup order: %+v", gotTopup)
	}

	// 检查合并后的 walletPlanOrder。
	gotWalletPlan, ok := byID[fmt.Sprintf("order-%d", walletPlanOrder.ID)]
	if !ok {
		t.Fatalf("missing merged wallet plan order")
	}
	if gotWalletPlan.Reason != "plan_purchase" || gotWalletPlan.AmountCents != 990 || gotWalletPlan.DeltaCents != -990 ||
		gotWalletPlan.PlanName != "Plus" || gotWalletPlan.OperationID == nil || *gotWalletPlan.OperationID != 88 {
		t.Fatalf("unexpected merged wallet plan order: %+v", gotWalletPlan)
	}

	// 检查外部直购订单。
	gotExtPlan, ok := byID[fmt.Sprintf("order-%d", extPlanOrder.ID)]
	if !ok {
		t.Fatalf("missing external plan order")
	}
	if gotExtPlan.Reason != "plan_order" || gotExtPlan.AmountCents != 1990 || gotExtPlan.DeltaCents != 0 || gotExtPlan.PlanName != "Pro" {
		t.Fatalf("unexpected external plan order: %+v", gotExtPlan)
	}

	// 检查 refund 保留为独立 ledger 行并关联订单。
	gotRefund, ok := byID[fmt.Sprintf("ledger-%d", refundLedger.ID)]
	if !ok {
		t.Fatalf("refund referencing order should stay as separate ledger row")
	}
	if gotRefund.RecordType != "ledger" || gotRefund.Category != "wallet" || gotRefund.DeltaCents != 500 ||
		gotRefund.OrderID == nil || *gotRefund.OrderID != extPlanOrder.ID || gotRefund.OrderNo != extPlanOrder.OrderNo {
		t.Fatalf("unexpected refund ledger item: %+v", gotRefund)
	}

	// 检查 manual_review 与 cancelled 订单的备注及驳回原因。
	gotReview := byID[fmt.Sprintf("order-%d", reviewOrder.ID)]
	if gotReview.Status != models.OrderStatusManualReview || gotReview.Note != "银行回单尾号 6688" {
		t.Fatalf("unexpected manual_review order: %+v", gotReview)
	}
	gotCancelled := byID[fmt.Sprintf("order-%d", cancelledOrder.ID)]
	if gotCancelled.Status != models.OrderStatusCancelled || gotCancelled.RejectionReason != "转账金额与订单不一致" {
		t.Fatalf("unexpected cancelled order: %+v", gotCancelled)
	}

	// 验证 category=orders：7 条订单 + 1 条孤儿 topup 流水 = 8 条。
	ordersResp := mustGetTimeline(t, database, headers, "category=orders&per_page=50")
	if ordersResp.Data.Total != 8 {
		t.Fatalf("category=orders total = %d, want 8", ordersResp.Data.Total)
	}
	if ordersResp.Data.Summary != wantSummary {
		t.Fatalf("orders summary drifted: %+v", ordersResp.Data.Summary)
	}
	for _, item := range ordersResp.Data.Items {
		if item.ID == fmt.Sprintf("ledger-%d", refundLedger.ID) || item.ID == fmt.Sprintf("ledger-%d", exchangeLedger.ID) {
			t.Fatalf("unexpected non-order ledger in category=orders: %+v", item)
		}
	}

	// 验证 category=wallet：合并后的 topupOrder + walletPlanOrder + refund + exchange + orphanTopup = 5 条；
	// 外部直购订单（delta=0）与未支付订单必须被排除。
	walletResp := mustGetTimeline(t, database, headers, "category=wallet&per_page=50")
	if walletResp.Data.Total != 5 {
		t.Fatalf("category=wallet total = %d, want 5", walletResp.Data.Total)
	}
	for _, item := range walletResp.Data.Items {
		if item.ID == fmt.Sprintf("order-%d", extPlanOrder.ID) ||
			item.ID == fmt.Sprintf("order-%d", pendingOrder.ID) ||
			item.ID == fmt.Sprintf("order-%d", reviewOrder.ID) ||
			item.ID == fmt.Sprintf("order-%d", cancelledOrder.ID) ||
			item.ID == fmt.Sprintf("order-%d", expiredOrder.ID) {
			t.Fatalf("order without wallet delta leaked into category=wallet: %+v", item)
		}
	}

	// 验证 status 过滤。
	for _, tc := range []struct {
		status string
		want   int64
	}{
		{status: "pending", want: 1},
		{status: "manual_review", want: 1},
		{status: "cancelled", want: 2}, // cancelled + expired
		{status: "completed", want: 6}, // 3 paid orders + 3 completed ledgers
	} {
		resp := mustGetTimeline(t, database, headers, "status="+tc.status+"&per_page=50")
		if resp.Data.Total != tc.want {
			t.Fatalf("status=%s total = %d, want %d", tc.status, resp.Data.Total, tc.want)
		}
		if resp.Data.Summary != wantSummary {
			t.Fatalf("status=%s summary drifted: %+v", tc.status, resp.Data.Summary)
		}
	}

	// 验证关键词搜索 q（大小写不敏感，覆盖 order_no / plan_name / rejection_reason / provider / note / ref_id / reason）。
	for _, tc := range []struct {
		q      string
		wantID string
	}{
		{q: "jm-epay-003", wantID: fmt.Sprintf("order-%d", extPlanOrder.ID)},
		{q: "金额与订单不一致", wantID: fmt.Sprintf("order-%d", cancelledOrder.ID)},
		{q: "故障退差价", wantID: fmt.Sprintf("ledger-%d", refundLedger.ID)},
		{q: "orphan-topup-1", wantID: fmt.Sprintf("ledger-%d", orphanTopup.ID)},
		{q: "exchange", wantID: fmt.Sprintf("ledger-%d", exchangeLedger.ID)},
		{q: "pro", wantID: fmt.Sprintf("order-%d", extPlanOrder.ID)},
		{q: "manual", wantID: fmt.Sprintf("order-%d", reviewOrder.ID)},
	} {
		resp := mustGetTimeline(t, database, headers, "q="+url.QueryEscape(tc.q))
		found := false
		for _, item := range resp.Data.Items {
			if item.ID == tc.wantID {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("search q=%q did not find %s; got %+v", tc.q, tc.wantID, resp.Data.Items)
		}
	}
}

func TestBillingTimelineEffectBRollupAndRawAPICalls(t *testing.T) {
	database := billingTimelineTestDB(t)
	user := billingSeedAccount(t, database, "rollup@example.com", models.UserRoleUser)
	other := billingSeedAccount(t, database, "other-rollup@example.com", models.UserRoleUser)

	keyA := seedTimelineAPIKey(t, database, user.ID, "Prod Worker")
	keyB := seedTimelineAPIKey(t, database, user.ID, "CI Bot")
	otherKey := seedTimelineAPIKey(t, database, other.ID, "Other Private Key")

	// 强制分批扫描（每批 2 条，6 条数据走 3 批），验证 FindInBatches 多批次聚合无遗漏。
	prevBatch := billingTimelineRollupBatchSize
	billingTimelineRollupBatchSize = 2
	t.Cleanup(func() { billingTimelineRollupBatchSize = prevBatch })

	day1 := time.Date(2026, 6, 1, 0, 0, 0, 0, time.Local)
	day2 := time.Date(2026, 6, 2, 0, 0, 0, 0, time.Local)
	day1Key := day1.Format("2006-01-02")
	day2Key := day2.Format("2006-01-02")

	// 放一条同时间点的普通充值流水，用于检验分页和混合排序。
	if err := database.Create(&models.CreditLedger{
		UserID:     user.ID,
		Reason:     models.CreditReasonCdkRedeem,
		RefID:      "CDK-ROLLUP-1",
		DeltaCents: 1000,
		CreatedAt:  day2.Add(10 * time.Hour),
	}).Error; err != nil {
		t.Fatal(err)
	}

	// 6 条 api_call 分布在 2 个本地自然日、2 把已存在 Key 与 1 把已删除 Key（ID=99999）。
	apiRows := []models.CreditLedger{
		{UserID: user.ID, APIKeyID: keyA.ID, Reason: "api_call", RefID: "call-1", DeltaCalls: -1, Note: "fetch-inbox", CreatedAt: day1.Add(9 * time.Hour)},
		{UserID: user.ID, APIKeyID: keyA.ID, Reason: "api_call", RefID: "call-2", DeltaCalls: -1, Note: "fetch-code", CreatedAt: day1.Add(15 * time.Hour)},
		{UserID: user.ID, APIKeyID: keyB.ID, Reason: "api_call", RefID: "call-3", DeltaCalls: -1, Note: "ci-smoke", CreatedAt: day1.Add(11 * time.Hour)},
		{UserID: user.ID, APIKeyID: keyA.ID, Reason: "api_call", RefID: "call-4", DeltaCalls: -1, Note: "prod-morning", CreatedAt: day2.Add(8 * time.Hour)},
		{UserID: user.ID, APIKeyID: keyA.ID, Reason: "api_call", RefID: "call-5", DeltaCalls: -1, Note: "prod-evening", CreatedAt: day2.Add(18 * time.Hour)},
		{UserID: user.ID, APIKeyID: 99999, Reason: "api_call", RefID: "call-deleted-key", DeltaCalls: -1, Note: "legacy-call", CreatedAt: day2.Add(12 * time.Hour)},
		// 其他用户的 api_call 不应混入。
		{UserID: other.ID, APIKeyID: otherKey.ID, Reason: "api_call", RefID: "other-call-1", DeltaCalls: -1, CreatedAt: day2.Add(20 * time.Hour)},
	}
	for i := range apiRows {
		if err := database.Create(&apiRows[i]).Error; err != nil {
			t.Fatal(err)
		}
	}

	router := testRouter(t, database)
	headers := billingLogin(t, router, "rollup@example.com")

	// 1. category=all：1 条 cdk_redeem + 4 条 api_call_summary = 5 条；summary.api_calls_total = 6。
	allCode, allBody := requestTimeline(t, database, headers, "per_page=20")
	if allCode != http.StatusOK {
		t.Fatalf("all rollup status = %d: %s", allCode, string(allBody))
	}
	if strings.Contains(string(allBody), "secret-hash") || strings.Contains(string(allBody), "enc:secret-value") || strings.Contains(string(allBody), "Other Private Key") {
		t.Fatalf("response leaked key secret or other user key name: %s", string(allBody))
	}
	allResp := decodeTimelineResponse(t, allBody)
	if allResp.Data.Total != 5 || len(allResp.Data.Items) != 5 {
		t.Fatalf("all rollup total = %d (len %d), want 5", allResp.Data.Total, len(allResp.Data.Items))
	}
	wantSummary := billingTimelineSummaryDTO{
		Total:         5,
		PendingAction: 0,
		CreditCount:   1,
		DebitCount:    4, // 4 个 api_call_summary 均为负调用次数
		APICallsTotal: 6,
	}
	if allResp.Data.Summary != wantSummary {
		t.Fatalf("rollup summary = %+v, want %+v", allResp.Data.Summary, wantSummary)
	}

	// 验证顺序（CreatedAt DESC）：
	// [0] day2+keyA (18:00), [1] day2+99999 (12:00), [2] cdk_redeem (10:00), [3] day1+keyA (15:00), [4] day1+keyB (11:00)
	wantOrderIDs := []string{
		fmt.Sprintf("api-rollup-%s-%d", day2Key, keyA.ID),
		fmt.Sprintf("api-rollup-%s-99999", day2Key),
		"ledger-1",
		fmt.Sprintf("api-rollup-%s-%d", day1Key, keyA.ID),
		fmt.Sprintf("api-rollup-%s-%d", day1Key, keyB.ID),
	}
	for i, wantID := range wantOrderIDs {
		if i == 2 {
			if allResp.Data.Items[i].Reason != models.CreditReasonCdkRedeem {
				t.Fatalf("item[%d] reason = %q, want cdk_redeem", i, allResp.Data.Items[i].Reason)
			}
			continue
		}
		if allResp.Data.Items[i].ID != wantID {
			t.Fatalf("item[%d].ID = %q, want %q", i, allResp.Data.Items[i].ID, wantID)
		}
	}

	day2KeyA := allResp.Data.Items[0]
	if day2KeyA.RecordType != "api_call_summary" || day2KeyA.Category != "api_calls" || day2KeyA.Status != "completed" ||
		day2KeyA.CallCount != 2 || day2KeyA.DeltaCalls != -2 || day2KeyA.APIKeyName != "Prod Worker" ||
		day2KeyA.APIKeyID == nil || *day2KeyA.APIKeyID != keyA.ID || day2KeyA.RefID != day2Key ||
		!day2KeyA.CreatedAt.Equal(day2.Add(18*time.Hour)) {
		t.Fatalf("unexpected day2+keyA rollup: %+v", day2KeyA)
	}

	day1KeyB := allResp.Data.Items[4]
	if day1KeyB.CallCount != 1 || day1KeyB.DeltaCalls != -1 || day1KeyB.APIKeyName != "CI Bot" || day1KeyB.RefID != day1Key {
		t.Fatalf("unexpected day1+keyB rollup: %+v", day1KeyB)
	}

	// 验证在 all 模式下按 API Key 名称及 "key #<id>" 搜索汇总行。
	searchRollupResp := mustGetTimeline(t, database, headers, "q="+url.QueryEscape("prod worker"))
	if searchRollupResp.Data.Total != 2 {
		t.Fatalf("search 'prod worker' in all = %d, want 2 rollups", searchRollupResp.Data.Total)
	}
	searchDeletedKeyResp := mustGetTimeline(t, database, headers, "q="+url.QueryEscape("Key #99999"))
	if searchDeletedKeyResp.Data.Total != 1 || searchDeletedKeyResp.Data.Items[0].ID != fmt.Sprintf("api-rollup-%s-99999", day2Key) {
		t.Fatalf("search 'Key #99999' in all = %+v", searchDeletedKeyResp.Data.Items)
	}

	// 2. category=api_calls 展开为逐条 -1 原始明细（6 条），按 created_at DESC, id DESC 排序。
	rawPage1 := mustGetTimeline(t, database, headers, "category=api_calls&per_page=2&page=1")
	if rawPage1.Data.Total != 6 || rawPage1.Data.TotalPages != 3 || rawPage1.Data.Page != 1 || len(rawPage1.Data.Items) != 2 {
		t.Fatalf("raw page1 meta = total:%d total_pages:%d page:%d len:%d", rawPage1.Data.Total, rawPage1.Data.TotalPages, rawPage1.Data.Page, len(rawPage1.Data.Items))
	}
	if rawPage1.Data.Summary != wantSummary {
		t.Fatalf("raw api_calls summary = %+v, want %+v", rawPage1.Data.Summary, wantSummary)
	}
	if rawPage1.Data.Items[0].RecordType != "ledger" || rawPage1.Data.Items[0].Category != "api_calls" ||
		rawPage1.Data.Items[0].Reason != "api_call" || rawPage1.Data.Items[0].Status != "completed" ||
		rawPage1.Data.Items[0].DeltaCalls != -1 || rawPage1.Data.Items[0].RefID != "call-5" ||
		rawPage1.Data.Items[0].APIKeyName != "Prod Worker" || !strings.HasPrefix(rawPage1.Data.Items[0].ID, "ledger-") {
		t.Fatalf("unexpected raw item[0]: %+v", rawPage1.Data.Items[0])
	}
	if rawPage1.Data.Items[1].RefID != "call-deleted-key" || rawPage1.Data.Items[1].APIKeyID == nil || *rawPage1.Data.Items[1].APIKeyID != 99999 {
		t.Fatalf("unexpected raw item[1]: %+v", rawPage1.Data.Items[1])
	}

	// 翻到超出总页数时应钳制到最后一页（第 3 页）。
	rawLast := mustGetTimeline(t, database, headers, "category=api_calls&per_page=2&page=99")
	if rawLast.Data.Page != 3 || len(rawLast.Data.Items) != 2 || rawLast.Data.Items[1].RefID != "call-1" {
		t.Fatalf("raw clamped last page = %+v", rawLast.Data)
	}

	// category=api_calls + status=pending 返回 0 条，但仍保留全量 summary。
	rawPending := mustGetTimeline(t, database, headers, "category=api_calls&status=pending")
	if rawPending.Data.Total != 0 || len(rawPending.Data.Items) != 0 || rawPending.Data.Summary != wantSummary {
		t.Fatalf("raw api_calls status=pending unexpected: %+v", rawPending.Data)
	}

	// category=api_calls + status=completed 返回全部 6 条。
	rawCompleted := mustGetTimeline(t, database, headers, "category=api_calls&status=completed&per_page=10")
	if rawCompleted.Data.Total != 6 || len(rawCompleted.Data.Items) != 6 {
		t.Fatalf("raw api_calls status=completed total = %d, want 6", rawCompleted.Data.Total)
	}

	// category=api_calls + 搜索 q（覆盖 api_key_name / ref_id / note / key #id / reason）。
	rawSearchKey := mustGetTimeline(t, database, headers, "category=api_calls&q="+url.QueryEscape("CI Bot"))
	if rawSearchKey.Data.Total != 1 || rawSearchKey.Data.Items[0].RefID != "call-3" {
		t.Fatalf("raw api_calls search 'CI Bot' = %+v", rawSearchKey.Data.Items)
	}

	rawSearchKeyID := mustGetTimeline(t, database, headers, "category=api_calls&q="+url.QueryEscape("key #99999"))
	if rawSearchKeyID.Data.Total != 1 || rawSearchKeyID.Data.Items[0].RefID != "call-deleted-key" {
		t.Fatalf("raw api_calls search 'key #99999' = %+v", rawSearchKeyID.Data.Items)
	}

	rawSearchReason := mustGetTimeline(t, database, headers, "category=api_calls&q=api_call&per_page=10")
	if rawSearchReason.Data.Total != 6 {
		t.Fatalf("raw api_calls search 'api_call' total = %d, want 6", rawSearchReason.Data.Total)
	}
}

func TestBillingTimelinePaginationAndDeterministicTieBreak(t *testing.T) {
	database := billingTimelineTestDB(t)
	user := billingSeedAccount(t, database, "tie@example.com", models.UserRoleUser)
	sameTime := time.Date(2026, 7, 1, 12, 0, 0, 0, time.Local)
	exp := sameTime.Add(30 * time.Minute)

	// 同一时间戳下的订单、普通流水与 api_call 汇总应按确定优先级 order > ledger > api_call_summary 排序。
	order := models.Order{
		Kind:        "topup",
		OrderNo:     "JM-TIE-1",
		UserID:      user.ID,
		AmountCents: 100,
		Status:      models.OrderStatusPending,
		Provider:    models.PaymentProviderEpay,
		ExpireAt:    exp,
		CreatedAt:   sameTime,
	}
	if err := database.Create(&order).Error; err != nil {
		t.Fatal(err)
	}
	ledger := models.CreditLedger{
		UserID:     user.ID,
		Reason:     models.CreditReasonManualAdjust,
		RefID:      "TIE-LEDGER",
		DeltaCents: 50,
		CreatedAt:  sameTime,
	}
	if err := database.Create(&ledger).Error; err != nil {
		t.Fatal(err)
	}
	apiCall := models.CreditLedger{
		UserID:     user.ID,
		Reason:     "api_call",
		RefID:      "TIE-API",
		DeltaCalls: -1,
		CreatedAt:  sameTime,
	}
	if err := database.Create(&apiCall).Error; err != nil {
		t.Fatal(err)
	}

	router := testRouter(t, database)
	headers := billingLogin(t, router, "tie@example.com")

	page1 := decodeTimelineResponse(t, perform(router, http.MethodGet, "/api/billing/timeline?page=1&per_page=2", nil, headers).Body.Bytes())
	if page1.Data.Total != 3 || page1.Data.TotalPages != 2 || len(page1.Data.Items) != 2 {
		t.Fatalf("tie page1 unexpected: %+v", page1.Data)
	}
	if page1.Data.Items[0].RecordType != "order" || page1.Data.Items[1].RecordType != "ledger" {
		t.Fatalf("tie page1 order = [%s, %s], want [order, ledger]", page1.Data.Items[0].RecordType, page1.Data.Items[1].RecordType)
	}

	page2 := decodeTimelineResponse(t, perform(router, http.MethodGet, "/api/billing/timeline?page=99&per_page=2", nil, headers).Body.Bytes())
	if page2.Data.Page != 2 || len(page2.Data.Items) != 1 || page2.Data.Items[0].RecordType != "api_call_summary" {
		t.Fatalf("tie clamped page2 unexpected: %+v", page2.Data)
	}
}

func TestBillingTimelineOpenAPIContract(t *testing.T) {
	doc := apispec.OpenAPIDocument(apispec.Config{BaseURL: "https://mail.example.com", Version: "test"})
	op, ok := doc.Paths["/api/billing/timeline"]["get"]
	if !ok {
		t.Fatal("missing GET /api/billing/timeline in OpenAPI document")
	}
	if op.OperationID != "getBillingTimeline" {
		t.Fatalf("operationId = %q, want getBillingTimeline", op.OperationID)
	}
	if op.Responses["200"].Content["application/json"].Schema["$ref"] != "#/components/schemas/EnvelopeBillingTimelinePage" {
		t.Fatalf("unexpected 200 schema ref: %+v", op.Responses["200"])
	}
	for _, schemaName := range []string{"BillingTimelineItem", "BillingTimelineSummary", "BillingTimelinePage", "EnvelopeBillingTimelinePage"} {
		if _, exists := doc.Components.Schemas[schemaName]; !exists {
			t.Fatalf("missing OpenAPI schema %q", schemaName)
		}
	}
	for _, autoOp := range apispec.AutomationOperations() {
		if autoOp.Path == "/api/billing/timeline" || autoOp.ID == "getBillingTimeline" {
			t.Fatalf("session-only billing timeline leaked into automation surface")
		}
	}
}

func TestBillingTimelineRejectsValidAPIKeyWithoutConsumingQuota(t *testing.T) {
	database := billingTimelineTestDB(t)
	user := billingSeedAccount(t, database, "timeline-apikey@example.com", models.UserRoleUser)

	key, plainKey, err := (auth.APIKeyService{DB: database}).CreateFor(&user.ID, "valid-timeline-key", 10, 100, nil)
	if err != nil {
		t.Fatal(err)
	}

	router := testRouter(t, database)
	for _, path := range []string{
		"/api/billing/timeline",
		"/api/billing/timeline?category=api_calls&q=test",
	} {
		rec := perform(router, http.MethodGet, path, nil, map[string]string{
			"X-API-Key": plainKey,
		})
		if rec.Code != http.StatusUnauthorized && rec.Code != http.StatusForbidden {
			t.Fatalf("GET %s with valid X-API-Key only = %d, want 401 or 403: %s", path, rec.Code, rec.Body.String())
		}
	}

	var refreshed models.APIKey
	if err := database.First(&refreshed, key.ID).Error; err != nil {
		t.Fatal(err)
	}
	if refreshed.UsedToday != 0 || refreshed.TotalUsed != 0 || refreshed.LastUsedAt != nil {
		t.Fatalf("rejected timeline request consumed API key quota: used_today=%d total_used=%d last_used_at=%v",
			refreshed.UsedToday, refreshed.TotalUsed, refreshed.LastUsedAt)
	}
	var usageLogs int64
	if err := database.Model(&models.APIUsageLog{}).Where("api_key_id = ?", key.ID).Count(&usageLogs).Error; err != nil {
		t.Fatal(err)
	}
	if usageLogs != 0 {
		t.Fatalf("rejected timeline request created %d APIUsageLog rows", usageLogs)
	}
	var holds int64
	if err := database.Model(&models.APICallHold{}).Where("api_key_id = ?", key.ID).Count(&holds).Error; err != nil {
		t.Fatal(err)
	}
	if holds != 0 {
		t.Fatalf("rejected timeline request created %d APICallHold rows", holds)
	}
}

func TestBillingTimelineRawAPICallSearchAvoidsDoubleScan(t *testing.T) {
	database := billingTimelineTestDB(t)
	user := billingSeedAccount(t, database, "single-scan@example.com", models.UserRoleUser)
	keyA := seedTimelineAPIKey(t, database, user.ID, "Prod Worker")
	keyB := seedTimelineAPIKey(t, database, user.ID, "CI Bot")

	day := time.Date(2026, 6, 10, 9, 0, 0, 0, time.Local)
	rows := []models.CreditLedger{
		{UserID: user.ID, APIKeyID: keyA.ID, Reason: "api_call", RefID: "scan-1", DeltaCalls: -1, Note: "job-a", CreatedAt: day.Add(1 * time.Minute)},
		{UserID: user.ID, APIKeyID: keyA.ID, Reason: "api_call", RefID: "scan-2", DeltaCalls: -1, Note: "job-b", CreatedAt: day.Add(2 * time.Minute)},
		{UserID: user.ID, APIKeyID: keyA.ID, Reason: "api_call", RefID: "scan-3", DeltaCalls: -1, Note: "job-c", CreatedAt: day.Add(3 * time.Minute)},
		{UserID: user.ID, APIKeyID: keyB.ID, Reason: "api_call", RefID: "scan-4", DeltaCalls: -1, Note: "ci-run", CreatedAt: day.Add(4 * time.Minute)},
	}
	for i := range rows {
		if err := database.Create(&rows[i]).Error; err != nil {
			t.Fatal(err)
		}
	}

	router := testRouter(t, database)
	headers := billingLogin(t, router, "single-scan@example.com")

	// 统计针对 credit_ledgers 的 api_call 全量分批扫描查询次数（batchSize=100 下单次扫描仅 1 条 SELECT）。
	prevBatch := billingTimelineRollupBatchSize
	billingTimelineRollupBatchSize = 100
	t.Cleanup(func() { billingTimelineRollupBatchSize = prevBatch })

	apiCallBatchScans := 0
	const cbName = "test:count_api_call_scans"
	if err := database.Callback().Query().After("gorm:query").Register(cbName, func(tx *gorm.DB) {
		sql := tx.Statement.SQL.String()
		if strings.Contains(sql, "credit_ledgers") && strings.Contains(sql, "reason = ?") && strings.Contains(sql, "ORDER BY id ASC") {
			apiCallBatchScans++
		}
	}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = database.Callback().Query().Remove(cbName) })

	resp := mustGetTimeline(t, database, headers, "category=api_calls&q="+url.QueryEscape("Prod Worker")+"&per_page=2&page=1")
	if resp.Data.Total != 3 || resp.Data.TotalPages != 2 || len(resp.Data.Items) != 2 {
		t.Fatalf("raw search page1 mismatch: %+v", resp.Data)
	}
	if resp.Data.Items[0].RefID != "scan-3" || resp.Data.Items[1].RefID != "scan-2" {
		t.Fatalf("raw search ordering mismatch: %+v", resp.Data.Items)
	}
	if resp.Data.Summary.APICallsTotal != 4 {
		t.Fatalf("summary.api_calls_total = %d, want 4", resp.Data.Summary.APICallsTotal)
	}
	if apiCallBatchScans != 1 {
		t.Fatalf("api_call batch scan count = %d, want 1 (must avoid double scan)", apiCallBatchScans)
	}
}
