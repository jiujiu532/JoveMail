package httpapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/billing"
	"jovemail/internal/config"
	appdb "jovemail/internal/db"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/ratelimit"
	"jovemail/internal/secret"

	"gorm.io/gorm"
)

func newT10HTTPFixture(t *testing.T, start time.Time) (*gorm.DB, *localday.FixedClock, *Handler, http.Handler, models.User, map[string]string) {
	t.Helper()
	db, err := appdb.Open(config.Config{
		DatabaseDriver: "sqlite",
		DatabaseURL:    filepath.Join(t.TempDir(), "t10-e2e.db"),
	})
	if err != nil {
		t.Fatalf("open sqlite db: %v", err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := appdb.AutoMigrate(db); err != nil {
		t.Fatalf("AutoMigrate: %v", err)
	}
	cal := seedConfirmedSiteCalendar(t, db, "Asia/Shanghai", start)
	clock := localday.NewFixedClock(start)

	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	root := models.User{
		Email: "t10-root@example.test", PasswordHash: hash,
		Role: models.UserRoleAdmin, IsRoot: true, Enabled: true, EmailVerified: true,
	}
	if err := db.Create(&root).Error; err != nil {
		t.Fatal(err)
	}
	ciph, err := secret.New("t10-test-encryption-key-0123456789")
	if err != nil {
		t.Fatal(err)
	}
	h := &Handler{
		Config: config.Config{
			DevMode:       false,
			SessionSecret: "t10-session-secret-0123456789abcdef",
			PublicBaseURL: "https://mail.example.test",
		},
		DB:       db,
		Sessions: auth.NewSessionService("t10-session-secret-0123456789abcdef", db),
		Secrets:  ciph,
		Clock:    clock,
	}
	h.SetCalendar(cal)
	// 每次请求使用独立 RateLimiter 的浅拷贝 Handler（共享同一 DB / Sessions / Clock），
	// 既避免高频测试触发默认 burst=5 429，又在并发 -race 下零共享状态竞争。
	router := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		clone := &Handler{
			Config:      h.Config,
			DB:          h.DB,
			Sessions:    h.Sessions,
			Secrets:     h.Secrets,
			Clock:       h.Clock,
			RateLimiter: ratelimit.New(),
		}
		clone.SetCalendar(cal)
		NewRouter(clone).ServeHTTP(w, r)
	})
	rootHeaders := t10SessionHeaders(t, h, root)
	return db, clock, h, router, root, rootHeaders
}

func t10SessionHeaders(t *testing.T, h *Handler, u models.User) map[string]string {
	t.Helper()
	tok, err := h.Sessions.Create(u.ID, u.Role, time.Hour)
	if err != nil {
		t.Fatalf("create session for %s: %v", u.Email, err)
	}
	return map[string]string{
		"Cookie":              sessionCookieName + "=" + tok,
		"Sec-Fetch-Site":      "same-origin",
		ConsoleContractHeader: ConsoleContractVersion,
	}
}

func t10CreateUser(t *testing.T, db *gorm.DB, email, role string, perms models.AdminPermissions) models.User {
	t.Helper()
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	u := models.User{
		Email:            email,
		PasswordHash:     hash,
		Role:             role,
		AdminPermissions: perms,
		Enabled:          true,
		EmailVerified:    true,
	}
	if err := db.Create(&u).Error; err != nil {
		t.Fatalf("create user %s: %v", email, err)
	}
	return u
}

func TestT10_1_PermissionIsolationMatrixAndLegacyRetirement(t *testing.T) {
	now := time.Date(2026, 6, 10, 10, 0, 0, 0, time.UTC)
	db, _, h, router, _, rootHeaders := newT10HTTPFixture(t, now)

	plansAdmin := t10CreateUser(t, db, "t10-plans@example.test", models.UserRoleAdmin, models.AdminPermissions{models.AdminPlans})
	ordersAdmin := t10CreateUser(t, db, "t10-orders@example.test", models.UserRoleAdmin, models.AdminPermissions{models.AdminOrders})
	txAdmin := t10CreateUser(t, db, "t10-tx@example.test", models.UserRoleAdmin, models.AdminPermissions{models.AdminTransactions})
	codesAdmin := t10CreateUser(t, db, "t10-codes@example.test", models.UserRoleAdmin, models.AdminPermissions{models.AdminCodes})
	auditAdmin := t10CreateUser(t, db, "t10-audit@example.test", models.UserRoleAdmin, models.AdminPermissions{models.AdminAudit})
	exportsAdmin := t10CreateUser(t, db, "t10-exports@example.test", models.UserRoleAdmin, models.AdminPermissions{models.AdminExports})
	buyer := t10CreateUser(t, db, "t10-buyer@example.test", models.UserRoleUser, nil)

	plansHeaders := t10SessionHeaders(t, h, plansAdmin)
	ordersHeaders := t10SessionHeaders(t, h, ordersAdmin)
	txHeaders := t10SessionHeaders(t, h, txAdmin)
	codesHeaders := t10SessionHeaders(t, h, codesAdmin)
	auditHeaders := t10SessionHeaders(t, h, auditAdmin)
	exportsHeaders := t10SessionHeaders(t, h, exportsAdmin)
	buyerHeaders := t10SessionHeaders(t, h, buyer)

	var plus models.Plan
	if err := db.First(&plus, "code = ?", models.PlanCodePlus).Error; err != nil {
		t.Fatal(err)
	}
	// 创建一笔待核实扣款流水 + 一笔已付套餐订单。
	if err := db.Create(&models.CreditLedger{
		UserID: buyer.ID, Reason: models.CreditReasonManualAdjust, RefID: "t10-seed-fund", DeltaCents: 3000, CreatedAt: now,
	}).Error; err != nil {
		t.Fatal(err)
	}
	var op models.WalletOperation
	if err := db.Transaction(func(tx *gorm.DB) error {
		var err error
		op, _, err = billing.PendingDelivery(tx, buyer.ID, "t10-perm-deliv", 500, true)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	var delivLedger models.CreditLedger
	if err := db.First(&delivLedger, "operation_id = ? AND reason = ?", op.ID, "delivery").Error; err != nil {
		t.Fatal(err)
	}

	paidOrder := models.Order{
		OrderNo:               "JM-T10-PAID-1",
		UserID:                buyer.ID,
		Kind:                  "plan",
		PlanID:                plus.ID,
		BenefitID:             plus.CurrentBenefitID,
		ConfirmedDurationDays: 30,
		DurationPolicy:        models.DurationPolicyCalendarDays,
		SaleConfigRev:         plus.ConfigRev,
		DisplayLabelAtSale:    "Plus Monthly (Locked)",
		Duration:              models.OrderDurationMonthly,
		AmountCents:           990,
		Status:                models.OrderStatusPaid,
		Provider:              models.PaymentProviderManual,
		ExpireAt:              now.Add(time.Hour),
		CreatedAt:             now,
	}
	if err := db.Create(&paidOrder).Error; err != nil {
		t.Fatal(err)
	}

	// 1. 已退役的 /api/admin/billing-settings 即便对 Root 也返回 404。
	for _, m := range []string{http.MethodGet, http.MethodPatch} {
		var body any
		if m == http.MethodPatch {
			body = map[string]any{"topup_cents": 100}
		}
		if res := perform(router, m, "/api/admin/billing-settings", body, rootHeaders); res.Code != http.StatusNotFound {
			t.Fatalf("retired %s /api/admin/billing-settings = %d, want 404", m, res.Code)
		}
	}

	// 2. 六页与各权限严格隔离矩阵。
	orderDetailPath := fmt.Sprintf("/api/admin/orders/%d", paidOrder.ID)
	txDetailPath := fmt.Sprintf("/api/admin/transactions/%d", delivLedger.ID)
	settlePath := fmt.Sprintf("/api/admin/wallet-operations/%d/settle", op.ID)
	compensatePath := fmt.Sprintf("/api/admin/orders/%d/compensate", paidOrder.ID)
	planDetailPath := fmt.Sprintf("/api/admin/plans/%d", plus.ID)

	assertStatus := func(label, method, path string, body any, headers map[string]string, want int) []byte {
		t.Helper()
		res := perform(router, method, path, body, headers)
		if res.Code != want {
			t.Fatalf("%s %s %s = %d, want %d: %s", label, method, path, res.Code, want, res.Body.String())
		}
		return res.Body.Bytes()
	}

	// plans-only：可读写套餐，不可访问订单/流水/CDK(含 plan-options)/计费/支付。
	assertStatus("plans-only list plans", http.MethodGet, "/api/admin/plans", nil, plansHeaders, http.StatusOK)
	assertStatus("plans-only get plan", http.MethodGet, planDetailPath, nil, plansHeaders, http.StatusOK)
	for _, denied := range []string{
		"/api/admin/orders", orderDetailPath, "/api/admin/transactions", txDetailPath,
		"/api/admin/cdks", "/api/admin/cdks/plan-options", "/api/admin/billing-rules", "/api/admin/payment-settings",
	} {
		assertStatus("plans-only denied "+denied, http.MethodGet, denied, nil, plansHeaders, http.StatusNotFound)
	}
	assertStatus("plans-only denied issue cdk", http.MethodPost, "/api/admin/cdks", map[string]any{"type": "balance", "payload": map[string]any{"cents": 100}, "max_uses": 1}, plansHeaders, http.StatusNotFound)

	// orders-only：可读订单列表与详情（不含补偿汇总与流水），不可看流水、不可补偿、不可核实、不可管理套餐或发码。
	assertStatus("orders-only list orders", http.MethodGet, "/api/admin/orders", nil, ordersHeaders, http.StatusOK)
	ordersDetailBody := assertStatus("orders-only get order", http.MethodGet, orderDetailPath, nil, ordersHeaders, http.StatusOK)
	ordersDetailData := decodeEnvelope(t, ordersDetailBody)["order"].(map[string]any)
	if ordersDetailData["display_label_at_sale"] != "Plus Monthly (Locked)" || ordersDetailData["benefit_version_no"] != float64(1) {
		t.Fatalf("orders-only detail missing lock metadata: %+v", ordersDetailData)
	}
	if _, hasComp := ordersDetailData["compensated_cents"]; hasComp {
		t.Fatalf("non-root orders detail leaked compensated_cents: %+v", ordersDetailData)
	}
	if _, hasRem := ordersDetailData["remaining_compensatable_cents"]; hasRem {
		t.Fatalf("non-root orders detail leaked remaining_compensatable_cents: %+v", ordersDetailData)
	}
	for _, denied := range []string{
		"/api/admin/transactions", txDetailPath, "/api/admin/plans", "/api/admin/cdks", "/api/admin/cdks/plan-options",
		"/api/admin/billing-rules", "/api/admin/payment-settings",
	} {
		assertStatus("orders-only denied "+denied, http.MethodGet, denied, nil, ordersHeaders, http.StatusNotFound)
	}
	assertStatus("orders-only denied compensate", http.MethodPost, compensatePath, map[string]any{"amount_cents": 100, "reason": "r", "request_id": "req-1"}, ordersHeaders, http.StatusNotFound)
	assertStatus("orders-only denied settle", http.MethodPost, settlePath, map[string]any{"due_cents": 500, "reason": "r"}, ordersHeaders, http.StatusNotFound)

	// transactions-only：可读全站流水与详情，但 can_verify 恒为 false，且不可核实交付、不可看订单/套餐/发码。
	txListBody := assertStatus("tx-only list", http.MethodGet, "/api/admin/transactions", nil, txHeaders, http.StatusOK)
	var txListEnv testEnvelope[struct {
		Items []adminTransactionItemDTO `json:"items"`
	}]
	if err := json.Unmarshal(txListBody, &txListEnv); err != nil {
		t.Fatal(err)
	}
	for _, item := range txListEnv.Data.Items {
		if item.CanVerify {
			t.Fatalf("non-root transactions admin received can_verify=true on ledger %d", item.ID)
		}
	}
	txDetailBody := assertStatus("tx-only detail", http.MethodGet, txDetailPath, nil, txHeaders, http.StatusOK)
	var txDetailEnv testEnvelope[adminTransactionDetailDTO]
	if err := json.Unmarshal(txDetailBody, &txDetailEnv); err != nil {
		t.Fatal(err)
	}
	if txDetailEnv.Data.CanVerify || txDetailEnv.Data.Transaction.CanVerify {
		t.Fatalf("non-root transactions detail received can_verify=true: %+v", txDetailEnv.Data)
	}
	assertStatus("tx-only denied settle", http.MethodPost, settlePath, map[string]any{"due_cents": 500, "reason": "r"}, txHeaders, http.StatusNotFound)
	for _, denied := range []string{"/api/admin/orders", orderDetailPath, "/api/admin/plans", "/api/admin/cdks", "/api/admin/cdks/plan-options"} {
		assertStatus("tx-only denied "+denied, http.MethodGet, denied, nil, txHeaders, http.StatusNotFound)
	}

	// codes-only：可读受限 plan-options 并签发套餐 CDK，不可管理或读取 /api/admin/plans*。
	planOptsBody := assertStatus("codes-only plan-options", http.MethodGet, "/api/admin/cdks/plan-options", nil, codesHeaders, http.StatusOK)
	var planOptsRaw struct {
		Data struct {
			Plans []map[string]any `json:"plans"`
		} `json:"data"`
	}
	if err := json.Unmarshal(planOptsBody, &planOptsRaw); err != nil {
		t.Fatal(err)
	}
	if len(planOptsRaw.Data.Plans) == 0 {
		t.Fatal("expected non-empty plan-options")
	}
	allowedOptKeys := map[string]bool{
		"id": true, "code": true, "name": true, "current_benefit_id": true, "current_benefit_version_no": true,
	}
	for _, p := range planOptsRaw.Data.Plans {
		if p["code"] == models.PlanCodeFree {
			t.Fatalf("plan-options must exclude free plan: %+v", p)
		}
		for k := range p {
			if !allowedOptKeys[k] {
				t.Fatalf("plan-options leaked restricted plan field %q: %+v", k, p)
			}
		}
	}
	for _, denied := range []string{"/api/admin/plans", planDetailPath, planDetailPath + "/history", "/api/admin/orders", "/api/admin/transactions"} {
		assertStatus("codes-only denied "+denied, http.MethodGet, denied, nil, codesHeaders, http.StatusNotFound)
	}

	// audit-only / exports-only / buyer：全商业端点一律 404。
	for label, hdrs := range map[string]map[string]string{
		"audit-only":   auditHeaders,
		"exports-only": exportsHeaders,
		"ordinary":     buyerHeaders,
	} {
		for _, p := range []string{"/api/admin/transactions", txDetailPath, "/api/admin/orders", orderDetailPath, "/api/admin/plans", "/api/admin/cdks/plan-options"} {
			assertStatus(label+" denied "+p, http.MethodGet, p, nil, hdrs, http.StatusNotFound)
		}
	}

	// Root 订单详情含补偿金额汇总，补偿后扣减剩余可补金额并写审计。
	rootDetailBefore := decodeEnvelope(t, assertStatus("root order detail before", http.MethodGet, orderDetailPath, nil, rootHeaders, http.StatusOK))["order"].(map[string]any)
	if rootDetailBefore["compensated_cents"] != float64(0) || rootDetailBefore["remaining_compensatable_cents"] != float64(990) {
		t.Fatalf("root order detail before compensate = %+v", rootDetailBefore)
	}
	assertStatus("root compensate", http.MethodPost, compensatePath, map[string]any{
		"amount_cents": 300, "reason": "service delay", "request_id": "comp-t10-1",
	}, rootHeaders, http.StatusOK)
	// 同 request_id 幂等重放补偿只返回 200，绝不重复追加审计日志。
	assertStatus("root compensate idempotent replay", http.MethodPost, compensatePath, map[string]any{
		"amount_cents": 300, "reason": "service delay", "request_id": "comp-t10-1",
	}, rootHeaders, http.StatusOK)
	rootDetailAfter := decodeEnvelope(t, assertStatus("root order detail after", http.MethodGet, orderDetailPath, nil, rootHeaders, http.StatusOK))["order"].(map[string]any)
	if rootDetailAfter["compensated_cents"] != float64(300) || rootDetailAfter["remaining_compensatable_cents"] != float64(690) {
		t.Fatalf("root order detail after compensate = %+v", rootDetailAfter)
	}
	var compAudit int64
	if err := db.Model(&models.AuditLog{}).Where("action = ? AND target = ?", "billing.order_compensate", strconv.FormatUint(uint64(paidOrder.ID), 10)).Count(&compAudit).Error; err != nil || compAudit != 1 {
		t.Fatalf("expected 1 billing.order_compensate audit log after idempotent replay, got %d err=%v", compAudit, err)
	}
}

func TestT10_1_AdminTransactionsFilteringSortingSummaryAndDeletedUser(t *testing.T) {
	baseTime := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	db, _, _, router, _, rootHeaders := newT10HTTPFixture(t, baseTime)

	alice := t10CreateUser(t, db, "alice.money@example.test", models.UserRoleUser, nil)
	bob := t10CreateUser(t, db, "bob.money@example.test", models.UserRoleUser, nil)
	ghost := t10CreateUser(t, db, "ghost.deleted@example.test", models.UserRoleUser, nil)

	orderLinked := models.Order{
		OrderNo: "JM-TX-SEARCH-99", UserID: alice.ID, Kind: "topup", AmountCents: 1000,
		Status: models.OrderStatusPaid, Provider: models.PaymentProviderManual, ExpireAt: baseTime.Add(time.Hour), CreatedAt: baseTime,
	}
	if err := db.Create(&orderLinked).Error; err != nil {
		t.Fatal(err)
	}

	// 噪声 1：order_paid 即使带非零 delta_cents=990 也绝不得进入资金流水或汇总。
	// 噪声 2：纯次数 api_call / donate_reward (delta_cents=0) 绝不得进入资金流水。
	// 噪声 3：在途 APICallHold 绝不得影响资金流水汇总。
	orderPaidNoise := models.CreditLedger{
		UserID: alice.ID, OrderID: orderLinked.ID, Reason: models.CreditReasonOrderPaid, RefID: orderLinked.OrderNo, DeltaCents: 990, CreatedAt: baseTime.Add(1 * time.Minute),
	}
	apiCallNoise := models.CreditLedger{
		UserID: alice.ID, Reason: "api_call", RefID: "call-1", DeltaCents: 0, DeltaCalls: -1, CreatedAt: baseTime.Add(2 * time.Minute),
	}
	pureCallsReward := models.CreditLedger{
		UserID: alice.ID, Reason: models.CreditReasonDonateReward, RefID: "calls-only-1", DeltaCents: 0, DeltaCalls: 50, CreatedAt: baseTime.Add(3 * time.Minute),
	}
	holdNoise := models.APICallHold{
		ID: "hold-noise-1", UserID: alice.ID, APIKeyID: 1, Source: "auto_exchange", Cents: 888, Calls: 100, Path: "/api/emails", Method: "GET", CreatedAt: baseTime.Add(3 * time.Minute),
	}

	// 有效资金行（共 6 行）：
	// Inflow: +1000 (topup), +500 (cdk_redeem), +250 (manual_adjust for deleted user) -> inflow=1750, count=3
	// Outflow: -100 (exchange, mixed +25 calls), -200 (auto_exchange, mixed +50 calls), -350 (plan_purchase) -> outflow=650, count=3
	// Net = 1750 - 650 = 1100
	rows := []models.CreditLedger{
		orderPaidNoise,
		apiCallNoise,
		pureCallsReward,
		{UserID: alice.ID, OrderID: orderLinked.ID, Reason: "topup", RefID: "REF_TOPUP_50%", DeltaCents: 1000, Note: "secret-note-token", CreatedAt: baseTime.Add(10 * time.Minute)},
		{UserID: alice.ID, Reason: "exchange", RefID: "ex-mix-1", DeltaCents: -100, DeltaCalls: 25, OperationID: 777, CreatedAt: baseTime.Add(20 * time.Minute)},
		{UserID: bob.ID, Reason: "auto_exchange", RefID: "aex-mix-1", DeltaCents: -200, DeltaCalls: 50, CreatedAt: baseTime.Add(30 * time.Minute)},
		{UserID: bob.ID, Reason: models.CreditReasonCdkRedeem, RefID: "cdk-ref-1", DeltaCents: 500, CreatedAt: baseTime.Add(40 * time.Minute)},
		{UserID: alice.ID, Reason: "plan_purchase", RefID: "pp-1", DeltaCents: -350, CreatedAt: baseTime.Add(50 * time.Minute)},
		{UserID: ghost.ID, Reason: models.CreditReasonManualAdjust, RefID: "ghost-ref", DeltaCents: 250, CreatedAt: baseTime.Add(60 * time.Minute)},
	}
	for i := range rows {
		if err := db.Create(&rows[i]).Error; err != nil {
			t.Fatalf("seed ledger %d: %v", i, err)
		}
	}
	if err := db.Create(&holdNoise).Error; err != nil {
		t.Fatal(err)
	}
	// 删除 ghost 用户，验证流水事实不得因 INNER JOIN 丢失。
	if err := db.Delete(&ghost).Error; err != nil {
		t.Fatal(err)
	}

	// 1. 排除噪声项详情读取：order_paid 与 api_call 均返回 404。
	for _, hiddenID := range []uint{rows[0].ID, rows[1].ID, rows[2].ID} {
		res := perform(router, http.MethodGet, fmt.Sprintf("/api/admin/transactions/%d", hiddenID), nil, rootHeaders)
		if res.Code != http.StatusNotFound {
			t.Fatalf("excluded ledger %d detail = %d, want 404: %s", hiddenID, res.Code, res.Body.String())
		}
	}

	// 2. 参数白名单与边界校验：400。
	for _, badQuery := range []string{
		"per_page=0",
		"per_page=501",
		"reason=order_paid",
		"reason=api_call",
		"reason=unknown_reason",
		"flow=sideways",
		"sort=note",
		"direction=up",
		"created_from=2026-06-01",
		"created_from=2026-06-02T00:00:00Z&created_before=2026-06-01T00:00:00Z",
	} {
		res := perform(router, http.MethodGet, "/api/admin/transactions?"+badQuery, nil, rootHeaders)
		if res.Code != http.StatusBadRequest {
			t.Fatalf("invalid query %q = %d, want 400: %s", badQuery, res.Code, res.Body.String())
		}
	}
	// 50/200/500 标准档位全部放行。
	for _, pp := range []int{50, 200, 500} {
		res := perform(router, http.MethodGet, fmt.Sprintf("/api/admin/transactions?per_page=%d", pp), nil, rootHeaders)
		if res.Code != http.StatusOK {
			t.Fatalf("per_page=%d status = %d: %s", pp, res.Code, res.Body.String())
		}
	}

	type txPage struct {
		Items      []adminTransactionItemDTO   `json:"items"`
		Page       int                         `json:"page"`
		PerPage    int                         `json:"per_page"`
		Total      int64                       `json:"total"`
		TotalPages int                         `json:"total_pages"`
		Summary    adminTransactionsSummaryDTO `json:"summary"`
	}
	fetchPage := func(q string) txPage {
		t.Helper()
		res := perform(router, http.MethodGet, "/api/admin/transactions?"+q, nil, rootHeaders)
		if res.Code != http.StatusOK {
			t.Fatalf("GET transactions?%s = %d: %s", q, res.Code, res.Body.String())
		}
		var env testEnvelope[txPage]
		if err := json.Unmarshal(res.Body.Bytes(), &env); err != nil {
			t.Fatal(err)
		}
		return env.Data
	}

	// 3. 跨页汇总恒定且准确（含已删除用户、混合资金+次数行仅计资金一次、排除 order_paid/api_call/hold）。
	p1 := fetchPage("page=1&per_page=2")
	p2 := fetchPage("page=2&per_page=2")
	if p1.Total != 6 || p1.TotalPages != 3 || p1.Summary != p2.Summary {
		t.Fatalf("cross-page summary mismatch: p1=%+v p2=%+v", p1.Summary, p2.Summary)
	}
	wantSummary := adminTransactionsSummaryDTO{
		Total: 6, InflowCents: 1750, OutflowCents: 650, NetCents: 1100, InflowCount: 3, OutflowCount: 3,
	}
	if p1.Summary != wantSummary {
		t.Fatalf("summary = %+v, want %+v", p1.Summary, wantSummary)
	}
	// 最新一条是已删除用户 ghost 的流水，user_email 为空且未丢行。
	if len(p1.Items) != 2 || p1.Items[0].UserID != ghost.ID || p1.Items[0].UserEmail != "" {
		t.Fatalf("deleted user row dropped or malformed: %+v", p1.Items)
	}

	// 4. 筛选 flow / reason / 时间区间 / q（含 LIKE 转义、邮箱、订单号、正整数 ID、排除 note）。
	inOnly := fetchPage("flow=in")
	if inOnly.Total != 3 || inOnly.Summary.InflowCents != 1750 || inOnly.Summary.OutflowCents != 0 || inOnly.Summary.NetCents != 1750 {
		t.Fatalf("flow=in summary = %+v", inOnly.Summary)
	}
	exOnly := fetchPage("reason=exchange")
	if exOnly.Total != 1 || exOnly.Items[0].DeltaCents != -100 || exOnly.Items[0].DeltaCalls != 25 || exOnly.Summary.OutflowCents != 100 {
		t.Fatalf("reason=exchange = %+v", exOnly)
	}
	byLike := fetchPage("q=" + url.QueryEscape("_50%"))
	if byLike.Total != 1 || byLike.Items[0].RefID != "REF_TOPUP_50%" {
		t.Fatalf("LIKE escape search = %+v", byLike)
	}
	byOrderNo := fetchPage("q=" + url.QueryEscape("JM-TX-SEARCH-99"))
	if byOrderNo.Total != 1 || byOrderNo.Items[0].OrderNo != "JM-TX-SEARCH-99" {
		t.Fatalf("order_no search = %+v", byOrderNo)
	}
	byOpID := fetchPage("q=777")
	if byOpID.Total != 1 || byOpID.Items[0].RefID != "ex-mix-1" {
		t.Fatalf("operation_id int search = %+v", byOpID)
	}
	byEmail := fetchPage("q=" + url.QueryEscape("bob.money@example.test"))
	if byEmail.Total != 2 {
		t.Fatalf("user email search total = %d, want 2", byEmail.Total)
	}
	byNote := fetchPage("q=" + url.QueryEscape("secret-note-token"))
	if byNote.Total != 0 {
		t.Fatalf("sensitive note must not be searchable, got %d hits", byNote.Total)
	}

	window := fetchPage("created_from=" + url.QueryEscape(baseTime.Add(20*time.Minute).Format(time.RFC3339)) +
		"&created_before=" + url.QueryEscape(baseTime.Add(50*time.Minute).Format(time.RFC3339)))
	if window.Total != 3 {
		t.Fatalf("time window [20m,50m) total = %d, want 3", window.Total)
	}

	// 5. 排序验证（delta_cents asc）。
	sorted := fetchPage("sort=delta_cents&direction=asc")
	for i := 1; i < len(sorted.Items); i++ {
		if sorted.Items[i].DeltaCents < sorted.Items[i-1].DeltaCents {
			t.Fatalf("delta_cents asc broken at %d: %+v", i, sorted.Items)
		}
	}
}

func TestT10_1_ConcurrentDeliverySettleFullDeliveryAndBrokenLinkGuards(t *testing.T) {
	now := time.Date(2026, 6, 12, 8, 0, 0, 0, time.UTC)
	db, _, h, router, root, rootHeaders := newT10HTTPFixture(t, now)

	txAdmin := t10CreateUser(t, db, "t10-settle-tx@example.test", models.UserRoleAdmin, models.AdminPermissions{models.AdminTransactions})
	txHeaders := t10SessionHeaders(t, h, txAdmin)
	user := t10CreateUser(t, db, "t10-settle-user@example.test", models.UserRoleUser, nil)

	if err := db.Create(&models.CreditLedger{
		UserID: user.ID, Reason: models.CreditReasonManualAdjust, RefID: "settle-seed", DeltaCents: 2000, CreatedAt: now,
	}).Error; err != nil {
		t.Fatal(err)
	}

	// Case A: 部分交付并发核实 -> 仅 1 次退款 + 1 条凭据 + 1 条审计，重放幂等不覆写 reason/actor，冲突 due_cents 返 409。
	var partialOp models.WalletOperation
	if err := db.Transaction(func(tx *gorm.DB) error {
		var err error
		partialOp, _, err = billing.PendingDelivery(tx, user.ID, "deliv-concurrent-1", 500, true)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	var origLedger models.CreditLedger
	if err := db.First(&origLedger, "operation_id = ? AND reason = ?", partialOp.ID, "delivery").Error; err != nil {
		t.Fatal(err)
	}

	// 核实前：Root 详情 can_verify=true，非 Root transactions 管理员 can_verify=false。
	rootDetail := perform(router, http.MethodGet, fmt.Sprintf("/api/admin/transactions/%d", origLedger.ID), nil, rootHeaders)
	if rootDetail.Code != http.StatusOK {
		t.Fatalf("root detail = %d: %s", rootDetail.Code, rootDetail.Body.String())
	}
	var rootDetailEnv testEnvelope[adminTransactionDetailDTO]
	if err := json.Unmarshal(rootDetail.Body.Bytes(), &rootDetailEnv); err != nil {
		t.Fatal(err)
	}
	if !rootDetailEnv.Data.CanVerify || rootDetailEnv.Data.Operation == nil || !rootDetailEnv.Data.Operation.Partial {
		t.Fatalf("expected can_verify=true & partial=true for root: %+v", rootDetailEnv.Data)
	}

	nonRootDetail := perform(router, http.MethodGet, fmt.Sprintf("/api/admin/transactions/%d", origLedger.ID), nil, txHeaders)
	var nonRootEnv testEnvelope[adminTransactionDetailDTO]
	if err := json.Unmarshal(nonRootDetail.Body.Bytes(), &nonRootEnv); err != nil {
		t.Fatal(err)
	}
	if nonRootEnv.Data.CanVerify {
		t.Fatal("non-root transactions admin must see can_verify=false")
	}

	// 错误 original_ledger_id 被服务端拒绝（409）。
	settleURL := fmt.Sprintf("/api/admin/wallet-operations/%d/settle", partialOp.ID)
	badOrig := perform(router, http.MethodPost, settleURL, map[string]any{
		"original_ledger_id": origLedger.ID + 999,
		"due_cents":          300,
		"reason":             "wrong ledger",
	}, rootHeaders)
	if badOrig.Code != http.StatusConflict {
		t.Fatalf("mismatched original_ledger_id = %d, want 409: %s", badOrig.Code, badOrig.Body.String())
	}

	// 6 路并发核实同一 operation_id（省略 user_id，验证服务端按 opID 查真值）。
	const workers = 6
	start := make(chan struct{})
	var wg sync.WaitGroup
	var freshCount, idempotentCount atomic.Int32
	errs := make(chan string, workers)
	for i := range workers {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			rec := perform(router, http.MethodPost, settleURL, map[string]any{
				"original_ledger_id": origLedger.ID,
				"due_cents":          300,
				"reason":             fmt.Sprintf("verified-worker-%d", idx),
			}, rootHeaders)
			if rec.Code != http.StatusOK {
				errs <- fmt.Sprintf("worker %d status=%d body=%s", idx, rec.Code, rec.Body.String())
				return
			}
			var env struct {
				Success bool           `json:"success"`
				Data    map[string]any `json:"data"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
				errs <- fmt.Sprintf("worker %d unmarshal failed: %v body=%s", idx, err, rec.Body.String())
				return
			}
			if !env.Success || env.Data == nil {
				errs <- fmt.Sprintf("worker %d unexpected envelope: %s", idx, rec.Body.String())
				return
			}
			data := env.Data
			if data["refund_cents"] != float64(200) || data["due_cents"] != float64(300) || data["status"] != "refunded" {
				errs <- fmt.Sprintf("worker %d bad payload: %+v", idx, data)
				return
			}
			if idem, _ := data["idempotent"].(bool); idem {
				idempotentCount.Add(1)
			} else {
				freshCount.Add(1)
			}
		}(i)
	}
	close(start)
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Fatal(e)
	}
	if freshCount.Load() != 1 || idempotentCount.Load() != workers-1 {
		t.Fatalf("concurrent settle fresh=%d idempotent=%d, want 1/%d", freshCount.Load(), idempotentCount.Load(), workers-1)
	}

	var refundRows []models.CreditLedger
	if err := db.Where("operation_id = ? AND reason = ?", partialOp.ID, "refund").Find(&refundRows).Error; err != nil || len(refundRows) != 1 || refundRows[0].DeltaCents != 200 {
		t.Fatalf("refund rows = %+v err=%v, want exactly 1 row of +200", refundRows, err)
	}
	var settlements []models.WalletDeliverySettlement
	if err := db.Where("operation_id = ?", partialOp.ID).Find(&settlements).Error; err != nil || len(settlements) != 1 {
		t.Fatalf("settlements = %+v err=%v, want 1", settlements, err)
	}
	if settlements[0].DueCents != 300 || settlements[0].RefundCents != 200 || settlements[0].ActorKind != billing.SettlementActorRoot ||
		settlements[0].ActorID == nil || *settlements[0].ActorID != root.ID ||
		settlements[0].RefundLedgerID == nil || *settlements[0].RefundLedgerID != refundRows[0].ID {
		t.Fatalf("settlement evidence mismatch: %+v", settlements[0])
	}
	var settleAuditCount int64
	if err := db.Model(&models.AuditLog{}).Where("action = ? AND target = ?", "billing.delivery_settle", strconv.FormatUint(uint64(partialOp.ID), 10)).Count(&settleAuditCount).Error; err != nil || settleAuditCount != 1 {
		t.Fatalf("settle audit count = %d err=%v, want 1", settleAuditCount, err)
	}

	// 同金额再次重放不得覆写原始 reason；冲突 due_cents 返回 409。
	firstReason := settlements[0].Reason
	replay := perform(router, http.MethodPost, settleURL, map[string]any{"due_cents": 300, "reason": "attempt-overwrite"}, rootHeaders)
	if replay.Code != http.StatusOK || decodeEnvelope(t, replay.Body.Bytes())["idempotent"] != true {
		t.Fatalf("idempotent replay = %d %s", replay.Code, replay.Body.String())
	}
	var afterReplay models.WalletDeliverySettlement
	if err := db.First(&afterReplay, "operation_id = ?", partialOp.ID).Error; err != nil || afterReplay.Reason != firstReason {
		t.Fatalf("idempotent replay overwrote settlement reason: got %q want %q", afterReplay.Reason, firstReason)
	}
	conflict := perform(router, http.MethodPost, settleURL, map[string]any{"due_cents": 0, "reason": "different due"}, rootHeaders)
	if conflict.Code != http.StatusConflict {
		t.Fatalf("conflicting due_cents = %d, want 409: %s", conflict.Code, conflict.Body.String())
	}

	// 核实后原扣款详情 can_verify=false 且包含 settlement 凭据。
	afterDetail := perform(router, http.MethodGet, fmt.Sprintf("/api/admin/transactions/%d", origLedger.ID), nil, rootHeaders)
	var afterDetailEnv testEnvelope[adminTransactionDetailDTO]
	if err := json.Unmarshal(afterDetail.Body.Bytes(), &afterDetailEnv); err != nil {
		t.Fatal(err)
	}
	if afterDetailEnv.Data.CanVerify || afterDetailEnv.Data.Settlement == nil || afterDetailEnv.Data.Settlement.RefundCents != 200 {
		t.Fatalf("post-settle detail unexpected: %+v", afterDetailEnv.Data)
	}

	// Case B: 全额交付（due_cents == 250, refund == 0）-> 不创建零金额 credit_ledgers，但写入 wallet_delivery_settlements。
	var fullOp models.WalletOperation
	if err := db.Transaction(func(tx *gorm.DB) error {
		var err error
		fullOp, _, err = billing.PendingDelivery(tx, user.ID, "deliv-full-1", 250, false)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	// 非 partial 操作不允许部分应收（100 -> 400）。
	if badPartial := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/wallet-operations/%d/settle", fullOp.ID), map[string]any{
		"due_cents": 100, "reason": "partial not allowed",
	}, rootHeaders); badPartial.Code != http.StatusBadRequest {
		t.Fatalf("non-partial with partial due_cents = %d, want 400", badPartial.Code)
	}
	fullRes := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/wallet-operations/%d/settle", fullOp.ID), map[string]any{
		"due_cents": 250, "reason": "confirmed full delivery",
	}, rootHeaders)
	if fullRes.Code != http.StatusOK {
		t.Fatalf("full delivery settle = %d: %s", fullRes.Code, fullRes.Body.String())
	}
	fullData := decodeEnvelope(t, fullRes.Body.Bytes())
	if fullData["status"] != "delivered" || fullData["refund_cents"] != float64(0) || fullData["refund_ledger_id"] != nil {
		t.Fatalf("full delivery payload = %+v", fullData)
	}
	var fullRefundCount int64
	if err := db.Model(&models.CreditLedger{}).Where("operation_id = ? AND reason = ?", fullOp.ID, "refund").Count(&fullRefundCount).Error; err != nil || fullRefundCount != 0 {
		t.Fatalf("full delivery must not create 0-cent refund ledger, got %d", fullRefundCount)
	}
	var fullEv models.WalletDeliverySettlement
	if err := db.First(&fullEv, "operation_id = ?", fullOp.ID).Error; err != nil || fullEv.DueCents != 250 || fullEv.RefundCents != 0 || fullEv.RefundLedgerID != nil {
		t.Fatalf("full delivery missing settlement evidence: %+v err=%v", fullEv, err)
	}

	// Case C: 同一 operation_id 存在异常多条 delivery 流水 -> can_verify=false 且 settle 返 409。
	var brokenOp models.WalletOperation
	if err := db.Transaction(func(tx *gorm.DB) error {
		var err error
		brokenOp, _, err = billing.PendingDelivery(tx, user.ID, "deliv-broken-1", 150, true)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	var brokenLedger models.CreditLedger
	if err := db.First(&brokenLedger, "operation_id = ? AND reason = ?", brokenOp.ID, "delivery").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.CreditLedger{
		UserID: user.ID, OperationID: brokenOp.ID, Reason: "delivery", RefID: "tampered-dup", DeltaCents: -150, CreatedAt: now,
	}).Error; err != nil {
		t.Fatal(err)
	}
	brokenDetail := perform(router, http.MethodGet, fmt.Sprintf("/api/admin/transactions/%d", brokenLedger.ID), nil, rootHeaders)
	var brokenEnv testEnvelope[adminTransactionDetailDTO]
	if err := json.Unmarshal(brokenDetail.Body.Bytes(), &brokenEnv); err != nil {
		t.Fatal(err)
	}
	if brokenEnv.Data.CanVerify {
		t.Fatal("duplicate delivery ledger for same operation must have can_verify=false")
	}
	if res := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/wallet-operations/%d/settle", brokenOp.ID), map[string]any{
		"due_cents": 150, "reason": "should fail",
	}, rootHeaders); res.Code != http.StatusConflict {
		t.Fatalf("broken link settle = %d, want 409: %s", res.Code, res.Body.String())
	}

	// Case D: 已删除用户的待核实扣款流水必须保留可见，但 can_verify 在列表与详情对 Root 均为 false（因 BilledUser 会返回 404）。
	deletedUser := t10CreateUser(t, db, "t10-del-pending@example.test", models.UserRoleUser, nil)
	if err := db.Create(&models.CreditLedger{
		UserID: deletedUser.ID, Reason: models.CreditReasonManualAdjust, RefID: "del-user-seed", DeltaCents: 500, CreatedAt: now,
	}).Error; err != nil {
		t.Fatal(err)
	}
	var deletedOp models.WalletOperation
	if err := db.Transaction(func(tx *gorm.DB) error {
		var err error
		deletedOp, _, err = billing.PendingDelivery(tx, deletedUser.ID, "deliv-deleted-user-1", 120, true)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	var deletedLedger models.CreditLedger
	if err := db.First(&deletedLedger, "operation_id = ? AND reason = ?", deletedOp.ID, "delivery").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Delete(&deletedUser).Error; err != nil {
		t.Fatal(err)
	}

	delListRes := perform(router, http.MethodGet, fmt.Sprintf("/api/admin/transactions?q=%d", deletedLedger.ID), nil, rootHeaders)
	if delListRes.Code != http.StatusOK {
		t.Fatalf("deleted user pending list = %d: %s", delListRes.Code, delListRes.Body.String())
	}
	var delListEnv testEnvelope[struct {
		Items []adminTransactionItemDTO `json:"items"`
	}]
	if err := json.Unmarshal(delListRes.Body.Bytes(), &delListEnv); err != nil {
		t.Fatal(err)
	}
	if len(delListEnv.Data.Items) != 1 || delListEnv.Data.Items[0].ID != deletedLedger.ID || delListEnv.Data.Items[0].CanVerify {
		t.Fatalf("deleted user pending debit must be visible with can_verify=false in list: %+v", delListEnv.Data.Items)
	}
	delDetailRes := perform(router, http.MethodGet, fmt.Sprintf("/api/admin/transactions/%d", deletedLedger.ID), nil, rootHeaders)
	if delDetailRes.Code != http.StatusOK {
		t.Fatalf("deleted user pending detail = %d: %s", delDetailRes.Code, delDetailRes.Body.String())
	}
	var delDetailEnv testEnvelope[adminTransactionDetailDTO]
	if err := json.Unmarshal(delDetailRes.Body.Bytes(), &delDetailEnv); err != nil {
		t.Fatal(err)
	}
	if delDetailEnv.Data.CanVerify || delDetailEnv.Data.Transaction.CanVerify {
		t.Fatalf("deleted user pending debit must have can_verify=false in detail: %+v", delDetailEnv.Data)
	}
	if settleDel := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/wallet-operations/%d/settle", deletedOp.ID), map[string]any{
		"due_cents": 120, "reason": "deleted user",
	}, rootHeaders); settleDel.Code != http.StatusNotFound {
		t.Fatalf("settle deleted user op = %d, want 404: %s", settleDel.Code, settleDel.Body.String())
	}
}

func TestT10_1_PlanHistoryBenefitVersionAndParallelSettingsWithInFlightEpayGuard(t *testing.T) {
	now := time.Date(2026, 6, 15, 10, 0, 0, 0, time.UTC)
	db, clock, _, router, _, rootHeaders := newT10HTTPFixture(t, now)

	var plus models.Plan
	if err := db.First(&plus, "code = ?", models.PlanCodePlus).Error; err != nil {
		t.Fatal(err)
	}

	// 1. 单套餐 PATCH 严格拒绝跨页未知字段（decodeStrictJSON）。
	if bad := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", plus.ID), map[string]any{
		"expected_version": 1, "epay_key": "cross-page-field",
	}, rootHeaders); bad.Code != http.StatusBadRequest {
		t.Fatalf("unknown field on plan patch = %d, want 400", bad.Code)
	}

	// 文案变更只增 config_rev，不增 benefit_version_no；权益变更同时递增 benefit_version_no。
	if res := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", plus.ID), map[string]any{
		"expected_version": 1, "tagline": "仅改展示文案",
	}, rootHeaders); res.Code != http.StatusOK {
		t.Fatalf("copy-only plan patch = %d: %s", res.Code, res.Body.String())
	}
	if res := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", plus.ID), map[string]any{
		"expected_version": 2, "domain_free_monthly": 15,
	}, rootHeaders); res.Code != http.StatusOK {
		t.Fatalf("benefit plan patch = %d: %s", res.Code, res.Body.String())
	}
	histRes := perform(router, http.MethodGet, fmt.Sprintf("/api/admin/plans/%d/history", plus.ID), nil, rootHeaders)
	if histRes.Code != http.StatusOK {
		t.Fatalf("plan history = %d: %s", histRes.Code, histRes.Body.String())
	}
	var histEnv testEnvelope[struct {
		Items []configHistorySummaryDTO `json:"items"`
	}]
	if err := json.Unmarshal(histRes.Body.Bytes(), &histEnv); err != nil {
		t.Fatal(err)
	}
	if len(histEnv.Data.Items) != 3 ||
		histEnv.Data.Items[0].Version != 3 || histEnv.Data.Items[0].BenefitVersionNo != 2 ||
		histEnv.Data.Items[1].Version != 2 || histEnv.Data.Items[1].BenefitVersionNo != 1 ||
		histEnv.Data.Items[2].Version != 1 || histEnv.Data.Items[2].BenefitVersionNo != 1 {
		t.Fatalf("plan history benefit_version_no mismatch: %+v", histEnv.Data.Items)
	}
	histDetailRes := perform(router, http.MethodGet, fmt.Sprintf("/api/admin/plans/%d/history/3", plus.ID), nil, rootHeaders)
	var histDetailEnv testEnvelope[configHistoryDetailDTO]
	if err := json.Unmarshal(histDetailRes.Body.Bytes(), &histDetailEnv); err != nil {
		t.Fatal(err)
	}
	if histDetailEnv.Data.BenefitVersionNo != 2 {
		t.Fatalf("plan history v3 detail benefit_version_no = %d, want 2", histDetailEnv.Data.BenefitVersionNo)
	}

	// 2. 配置易支付并测试在途订单守卫：
	//    - 修改易支付凭据/网关/通道时，若存在 pending 或 30h 补偿窗口内的 expired 易支付订单，返 409 EPAY_IN_FLIGHT_ORDERS 且不落库；
	//    - 仅修改 manual_claim_note（即使表单携带未改动的 epay 字段）放行；
	//    - 计费规则与支付配置并行保存互不覆盖。
	if res := perform(router, http.MethodPatch, "/api/admin/payment-settings", map[string]any{
		"expected_version":  1,
		"epay_gateway_url":  "https://pay-old.example.test",
		"epay_pid":          "1001",
		"epay_key":          "old-epay-secret",
		"epay_channel":      models.EpayChannelAlipay,
		"manual_claim_note": "初始转账说明",
	}, rootHeaders); res.Code != http.StatusOK {
		t.Fatalf("init payment settings = %d: %s", res.Code, res.Body.String())
	}

	pendingEpay := models.Order{
		OrderNo: "JM-EPAY-INFLIGHT-1", UserID: 99, Kind: "topup", AmountCents: 500,
		Status: models.OrderStatusPending, Provider: models.PaymentProviderEpay,
		ExpireAt: now.Add(30 * time.Minute), CreatedAt: now,
	}
	if err := db.Create(&pendingEpay).Error; err != nil {
		t.Fatal(err)
	}

	for _, attempt := range []map[string]any{
		{"expected_version": 2, "epay_pid": "2002"},
		{"expected_version": 2, "epay_gateway_url": "https://pay-new.example.test"},
		{"expected_version": 2, "epay_channel": models.EpayChannelWepay},
		{"expected_version": 2, "epay_key": "new-epay-secret"},
		{"expected_version": 2, "clear_epay_key": true},
	} {
		rec := perform(router, http.MethodPatch, "/api/admin/payment-settings", attempt, rootHeaders)
		if rec.Code != http.StatusConflict {
			t.Fatalf("in-flight epay mutation %+v = %d, want 409: %s", attempt, rec.Code, rec.Body.String())
		}
		var errEnv struct {
			Code string `json:"code"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &errEnv); err != nil || errEnv.Code != ErrorCodeEpayInFlightOrders {
			t.Fatalf("expected code=%s, got %s body=%s", ErrorCodeEpayInFlightOrders, errEnv.Code, rec.Body.String())
		}
	}

	// 仅改 manual_claim_note（即使附带与当前完全一致的 epay 字段）必须放行，且版本由 2->3。
	noteOnly := perform(router, http.MethodPatch, "/api/admin/payment-settings", map[string]any{
		"expected_version":  2,
		"epay_gateway_url":  "https://pay-old.example.test",
		"epay_pid":          "1001",
		"epay_channel":      models.EpayChannelAlipay,
		"manual_claim_note": "仅更新人工说明（允许在途易支付单存在）",
	}, rootHeaders)
	if noteOnly.Code != http.StatusOK || decodeEnvelope(t, noteOnly.Body.Bytes())["version"] != float64(3) {
		t.Fatalf("manual_claim_note edit during in-flight epay = %d: %s", noteOnly.Code, noteOnly.Body.String())
	}

	// 并行修改计费规则互不覆盖。
	if res := perform(router, http.MethodPatch, "/api/admin/billing-rules", map[string]any{
		"expected_version": 1, "domain_unit_cents": 88, "topup_cents": 1500,
	}, rootHeaders); res.Code != http.StatusOK || decodeEnvelope(t, res.Body.Bytes())["version"] != float64(2) {
		t.Fatalf("billing-rules patch = %d: %s", res.Code, res.Body.String())
	}

	// 订单转为 expired 但在 30h 补偿窗口内（now + 29h > expire_at -> expire_at = now+30m, 推进 29h => 过期 28.5h < 30h）仍拦截。
	if err := db.Model(&pendingEpay).Update("status", models.OrderStatusExpired).Error; err != nil {
		t.Fatal(err)
	}
	clock.Advance(29 * time.Hour)
	stillBlocked := perform(router, http.MethodPatch, "/api/admin/payment-settings", map[string]any{
		"expected_version": 3, "epay_pid": "2002",
	}, rootHeaders)
	if stillBlocked.Code != http.StatusConflict {
		t.Fatalf("expired epay order inside 30h grace should block, got %d: %s", stillBlocked.Code, stillBlocked.Body.String())
	}

	// 再推进 2h（已超过 30h 迟到回调宽限窗口），允许修改易支付配置。
	clock.Advance(2 * time.Hour)
	unblocked := perform(router, http.MethodPatch, "/api/admin/payment-settings", map[string]any{
		"expected_version": 3, "epay_pid": "2002",
	}, rootHeaders)
	if unblocked.Code != http.StatusOK || decodeEnvelope(t, unblocked.Body.Bytes())["epay_pid"] != "2002" {
		t.Fatalf("expired epay order outside 30h grace should allow edit, got %d: %s", unblocked.Code, unblocked.Body.String())
	}
	var finalSettings models.SystemBillingSettings
	if err := db.First(&finalSettings, 1).Error; err != nil {
		t.Fatal(err)
	}
	if finalSettings.DomainUnitCents != 88 || finalSettings.TopupCents != 1500 || finalSettings.PricingRev != 2 ||
		finalSettings.EpayPID != "2002" || finalSettings.ManualClaimNote != "仅更新人工说明（允许在途易支付单存在）" || finalSettings.PaymentRev != 4 {
		t.Fatalf("parallel settings clobbered each other: %+v", finalSettings)
	}
}

func TestT10_2_RepricingBlocksStaleQuotesLockedOrderKeepsOriginalPriceAndCDKPrefixBatchSearch(t *testing.T) {
	now := time.Date(2026, 6, 20, 9, 0, 0, 0, time.UTC)
	db, clock, h, router, _, rootHeaders := newT10HTTPFixture(t, now)

	buyer := t10CreateUser(t, db, "t10-reprice-buyer@example.test", models.UserRoleUser, nil)
	buyerHeaders := t10SessionHeaders(t, h, buyer)
	codesAdmin := t10CreateUser(t, db, "t10-reprice-codes@example.test", models.UserRoleAdmin, models.AdminPermissions{models.AdminCodes})
	codesHeaders := t10SessionHeaders(t, h, codesAdmin)

	// 1. 配置易支付与次数包单价，锁一笔 990 分的 Plus V1 易支付订单。
	const epayKey = "t10-epay-sign-key"
	if res := perform(router, http.MethodPatch, "/api/admin/payment-settings", map[string]any{
		"expected_version": 1, "epay_gateway_url": "https://epay.example.test", "epay_pid": "77", "epay_key": epayKey, "epay_channel": models.EpayChannelAlipay,
	}, rootHeaders); res.Code != http.StatusOK {
		t.Fatalf("setup epay = %d: %s", res.Code, res.Body.String())
	}
	if res := perform(router, http.MethodPatch, "/api/admin/billing-rules", map[string]any{
		"expected_version": 1, "api_pack_cents": 100, "api_pack_calls": 20, "topup_cents": 500,
	}, rootHeaders); res.Code != http.StatusOK {
		t.Fatalf("setup billing rules = %d: %s", res.Code, res.Body.String())
	}
	if err := db.Create(&models.CreditLedger{
		UserID: buyer.ID, Reason: models.CreditReasonManualAdjust, RefID: "reprice-bal", DeltaCents: 1000, CreatedAt: now,
	}).Error; err != nil {
		t.Fatal(err)
	}

	var plus models.Plan
	if err := db.First(&plus, "code = ?", models.PlanCodePlus).Error; err != nil {
		t.Fatal(err)
	}
	v1ID := *plus.CurrentBenefitID

	checkoutLocked := perform(router, http.MethodPost, "/api/billing/checkout", map[string]any{
		"kind":                "plan",
		"plan_id":             plus.ID,
		"duration":            models.OrderDurationMonthly,
		"provider":            models.PaymentProviderEpay,
		"expected_cents":      990,
		"expected_benefit_id": v1ID,
		"request_id":          "locked-epay-1",
	}, buyerHeaders)
	if checkoutLocked.Code != http.StatusCreated {
		t.Fatalf("locked checkout = %d: %s", checkoutLocked.Code, checkoutLocked.Body.String())
	}
	lockedOrderNo := decodeEnvelope(t, checkoutLocked.Body.Bytes())["order"].(map[string]any)["order_no"].(string)

	// 2. 运营改价（990 -> 1590）并更新权益版本（v1 -> v2）及修改次数包/充值额。
	patchPlan := perform(router, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", plus.ID), map[string]any{
		"expected_version":    1,
		"price_monthly_cents": 1590,
		"domain_free_monthly": 25,
	}, rootHeaders)
	if patchPlan.Code != http.StatusOK {
		t.Fatalf("reprice plan = %d: %s", patchPlan.Code, patchPlan.Body.String())
	}
	v2ID := uint(decodeEnvelope(t, patchPlan.Body.Bytes())["current_benefit_id"].(float64))
	if v2ID == v1ID {
		t.Fatal("expected new benefit_id after domain_free_monthly change")
	}
	if res := perform(router, http.MethodPatch, "/api/admin/billing-rules", map[string]any{
		"expected_version": 2, "api_pack_cents": 200, "api_pack_calls": 20, "topup_cents": 800,
	}, rootHeaders); res.Code != http.StatusOK {
		t.Fatalf("reprice rules = %d: %s", res.Code, res.Body.String())
	}

	// 旧报价与旧权益版本均不得静默成交（全部 409）。
	if stalePrice := perform(router, http.MethodPost, "/api/billing/checkout", map[string]any{
		"kind": "plan", "plan_id": plus.ID, "duration": models.OrderDurationMonthly, "provider": models.PaymentProviderManual,
		"expected_cents": 990, "expected_benefit_id": v2ID, "request_id": "stale-price-1",
	}, buyerHeaders); stalePrice.Code != http.StatusConflict {
		t.Fatalf("stale plan price = %d, want 409: %s", stalePrice.Code, stalePrice.Body.String())
	}
	if staleBenefit := perform(router, http.MethodPost, "/api/billing/checkout", map[string]any{
		"kind": "plan", "plan_id": plus.ID, "duration": models.OrderDurationMonthly, "provider": models.PaymentProviderManual,
		"expected_cents": 1590, "expected_benefit_id": v1ID, "request_id": "stale-benefit-1",
	}, buyerHeaders); staleBenefit.Code != http.StatusConflict {
		t.Fatalf("stale benefit_id = %d, want 409: %s", staleBenefit.Code, staleBenefit.Body.String())
	}
	if staleExchange := perform(router, http.MethodPost, "/api/billing/exchange", map[string]any{
		"request_id": "stale-ex-1", "expected_cents": 100, "expected_calls": 20,
	}, buyerHeaders); staleExchange.Code != http.StatusConflict {
		t.Fatalf("stale exchange = %d, want 409: %s", staleExchange.Code, staleExchange.Body.String())
	}

	// 已锁订单按原价 990 核额：传新价 15.90 失败，传原价 9.90 履约成功并按锁定的 V1 生效。
	buildCallback := func(money, tradeNo string) string {
		params := map[string]string{
			"pid":          "77",
			"trade_no":     tradeNo,
			"out_trade_no": lockedOrderNo,
			"type":         models.EpayChannelAlipay,
			"name":         "Plus",
			"money":        money,
			"trade_status": "TRADE_SUCCESS",
		}
		params["sign"] = billing.SignParams(params, epayKey)
		params["sign_type"] = "MD5"
		q := url.Values{}
		for k, v := range params {
			q.Set(k, v)
		}
		return "/api/callbacks/payments/epay?" + q.Encode()
	}
	if wrongPriceCB := perform(router, http.MethodGet, buildCallback("15.90", "TR-WRONG"), nil, nil); wrongPriceCB.Code != http.StatusBadRequest {
		t.Fatalf("locked order callback with repriced amount = %d, want 400: %s", wrongPriceCB.Code, wrongPriceCB.Body.String())
	}
	if origPriceCB := perform(router, http.MethodGet, buildCallback("9.90", "TR-ORIG"), nil, nil); origPriceCB.Code != http.StatusOK || origPriceCB.Body.String() != "success" {
		t.Fatalf("locked order callback with original amount = %d %q", origPriceCB.Code, origPriceCB.Body.String())
	}
	var grant models.MembershipGrant
	if err := db.First(&grant, "user_id = ? AND source_kind = ?", buyer.ID, models.EntitlementSourceOrder).Error; err != nil || grant.BenefitID != v1ID {
		t.Fatalf("locked order granted wrong benefit: %+v err=%v want v1=%d", grant, err, v1ID)
	}

	// 3. CDK 仅 codes 权限：旧 expected_benefit_id 返回 409 VERSION_CONFLICT + 受限 data.latest；
	//    issue_id 碰撞返 409；前缀/批次检索与四态汇总精准且永不泄露明码或哈希。
	staleIssue := perform(router, http.MethodPost, "/api/admin/cdks", map[string]any{
		"type":                models.CDKTypePlan,
		"payload":             map[string]any{"plan_id": plus.ID, "duration_days": 30},
		"max_uses":            2,
		"count":               1,
		"expected_benefit_id": v1ID,
		"batch":               "STALE-BATCH",
	}, codesHeaders)
	if staleIssue.Code != http.StatusConflict {
		t.Fatalf("stale benefit cdk issue = %d, want 409: %s", staleIssue.Code, staleIssue.Body.String())
	}
	var staleIssueEnv struct {
		Code string `json:"code"`
		Data struct {
			Latest map[string]any `json:"latest"`
		} `json:"data"`
	}
	if err := json.Unmarshal(staleIssue.Body.Bytes(), &staleIssueEnv); err != nil {
		t.Fatal(err)
	}
	if staleIssueEnv.Code != ErrorCodeVersionConflict || staleIssueEnv.Data.Latest["current_benefit_id"] != float64(v2ID) || staleIssueEnv.Data.Latest["current_benefit_version_no"] != float64(2) {
		t.Fatalf("stale benefit 409 latest mismatch: %+v", staleIssueEnv)
	}
	if _, hasPrice := staleIssueEnv.Data.Latest["price_monthly_cents"]; hasPrice {
		t.Fatalf("cdk conflict latest leaked pricing field: %+v", staleIssueEnv.Data.Latest)
	}

	// 用最新 v2ID + 显式 issue_id 成功签发 2 张套餐码（批次含通配符 VIP_50%）。
	issuePlan := perform(router, http.MethodPost, "/api/admin/cdks", map[string]any{
		"type":                models.CDKTypePlan,
		"payload":             map[string]any{"plan_id": plus.ID, "duration_days": 30},
		"max_uses":            1,
		"count":               2,
		"expected_benefit_id": v2ID,
		"issue_id":            "t10-issue-uniq-1",
		"batch":               "VIP_50%",
	}, codesHeaders)
	if issuePlan.Code != http.StatusCreated {
		t.Fatalf("issue plan cdk = %d: %s", issuePlan.Code, issuePlan.Body.String())
	}
	var issuedEnv testEnvelope[struct {
		Items []adminCDKCreatedDTO `json:"items"`
	}]
	if err := json.Unmarshal(issuePlan.Body.Bytes(), &issuedEnv); err != nil || len(issuedEnv.Data.Items) != 2 {
		t.Fatalf("unmarshal issued cdks: %v %+v", err, issuedEnv)
	}
	plain1 := issuedEnv.Data.Items[0].Code
	prefix1 := issuedEnv.Data.Items[0].Prefix
	if !strings.HasPrefix(plain1, "cdk-jovemail-") || len(plain1) <= len(prefix1) {
		t.Fatalf("unexpected plain=%q prefix=%q", plain1, prefix1)
	}

	// 复用同一 issue_id 必须返回 409（非 500）。
	dupIssue := perform(router, http.MethodPost, "/api/admin/cdks", map[string]any{
		"type":                models.CDKTypePlan,
		"payload":             map[string]any{"plan_id": plus.ID, "duration_days": 30},
		"max_uses":            1,
		"count":               1,
		"expected_benefit_id": v2ID,
		"issue_id":            "t10-issue-uniq-1",
	}, codesHeaders)
	if dupIssue.Code != http.StatusConflict {
		t.Fatalf("duplicate issue_id = %d, want 409: %s", dupIssue.Code, dupIssue.Body.String())
	}

	// 构造 4 态样本：
	// - items[0] 作废 (void)
	// - items[1] 兑满 (exhausted)
	// - 新增 1 张余额码（未过期，active）
	// - 新增 1 张余额码（将在 1h 后过期，推进时钟变成 expired）
	if res := perform(router, http.MethodPost, fmt.Sprintf("/api/admin/cdks/%d/void", issuedEnv.Data.Items[0].ID), nil, codesHeaders); res.Code != http.StatusOK {
		t.Fatalf("void cdk = %d: %s", res.Code, res.Body.String())
	}
	if err := db.Model(&models.CDK{}).Where("id = ?", issuedEnv.Data.Items[1].ID).Update("redeem_count", 1).Error; err != nil {
		t.Fatal(err)
	}
	expSoon := now.Add(time.Hour).Format(time.RFC3339)
	if res := perform(router, http.MethodPost, "/api/admin/cdks", map[string]any{
		"type": models.CDKTypeBalance, "payload": map[string]any{"cents": 500}, "max_uses": 5, "count": 1, "batch": "CASH-ACTIVE",
	}, codesHeaders); res.Code != http.StatusCreated {
		t.Fatalf("issue active balance cdk = %d: %s", res.Code, res.Body.String())
	}
	if res := perform(router, http.MethodPost, "/api/admin/cdks", map[string]any{
		"type": models.CDKTypeBalance, "payload": map[string]any{"cents": 300}, "max_uses": 5, "count": 1, "batch": "CASH-EXPIRED", "expires_at": expSoon,
	}, codesHeaders); res.Code != http.StatusCreated {
		t.Fatalf("issue expiring balance cdk = %d: %s", res.Code, res.Body.String())
	}
	clock.Advance(2 * time.Hour)

	type cdkPage struct {
		Items      []adminCDKDTO       `json:"items"`
		Total      int64               `json:"total"`
		TotalPages int                 `json:"total_pages"`
		Summary    adminCDKsSummaryDTO `json:"summary"`
	}
	fetchCDKs := func(q string) (cdkPage, string) {
		t.Helper()
		res := perform(router, http.MethodGet, "/api/admin/cdks?"+q, nil, codesHeaders)
		if res.Code != http.StatusOK {
			t.Fatalf("GET cdks?%s = %d: %s", q, res.Code, res.Body.String())
		}
		var env testEnvelope[cdkPage]
		if err := json.Unmarshal(res.Body.Bytes(), &env); err != nil {
			t.Fatal(err)
		}
		return env.Data, res.Body.String()
	}

	allCDKs, allRaw := fetchCDKs("per_page=50")
	wantCDKSum := adminCDKsSummaryDTO{Total: 4, Active: 1, Void: 1, Exhausted: 1, Expired: 1}
	if allCDKs.Summary != wantCDKSum {
		t.Fatalf("cdk summary = %+v, want %+v", allCDKs.Summary, wantCDKSum)
	}
	if strings.Contains(allRaw, plain1) || strings.Contains(allRaw, `"code"`) || strings.Contains(allRaw, `"code_hash"`) {
		t.Fatalf("cdk list leaked plaintext/code/hash: %s", allRaw)
	}

	// 验证四态过滤、批次转义搜索、前缀搜索、明码尾段与哈希零命中。
	for _, st := range []string{"active", "void", "exhausted", "expired"} {
		pg, _ := fetchCDKs("status=" + st)
		if pg.Total != 1 || pg.Items[0].EffectiveStatus != st {
			t.Fatalf("status=%s got total=%d items=%+v", st, pg.Total, pg.Items)
		}
	}
	byBatch, _ := fetchCDKs("q=" + url.QueryEscape("VIP_50%"))
	if byBatch.Total != 2 || byBatch.Items[0].BenefitVersionNo != 2 || byBatch.Items[0].PlanName == "" || byBatch.Items[0].TermKind != models.EntitlementTermFinite {
		t.Fatalf("batch search = %+v", byBatch)
	}
	byPrefix, _ := fetchCDKs("q=" + url.QueryEscape(prefix1))
	if byPrefix.Total != 1 || byPrefix.Items[0].Prefix != prefix1 {
		t.Fatalf("prefix search = %+v", byPrefix)
	}
	// 用明文尾段（超过 24 字前缀的部分）和数据库中的 code_hash 搜索必须零命中。
	plainSuffix := plain1[len(prefix1):]
	if sufPg, _ := fetchCDKs("q=" + url.QueryEscape(plainSuffix)); sufPg.Total != 0 {
		t.Fatalf("plain suffix search must return 0, got %d", sufPg.Total)
	}
	var cdkRow models.CDK
	if err := db.First(&cdkRow, issuedEnv.Data.Items[0].ID).Error; err != nil {
		t.Fatal(err)
	}
	if hashPg, _ := fetchCDKs("q=" + url.QueryEscape(cdkRow.CodeHash[:16])); hashPg.Total != 0 {
		t.Fatalf("code_hash search must return 0, got %d", hashPg.Total)
	}

	// batch 超过 80 字符返回 400（避免 PG16 varchar(80) 溢出 500）。
	if tooLong := perform(router, http.MethodPost, "/api/admin/cdks", map[string]any{
		"type": models.CDKTypeBalance, "payload": map[string]any{"cents": 100}, "max_uses": 1, "count": 1,
		"batch": strings.Repeat("批", 81),
	}, codesHeaders); tooLong.Code != http.StatusBadRequest {
		t.Fatalf("81-rune batch cdk issue = %d, want 400: %s", tooLong.Code, tooLong.Body.String())
	}
}

func TestT10_2_CheckoutEpayPaymentSettingsRaceReturns409AndRollsBack(t *testing.T) {
	now := time.Date(2026, 6, 21, 9, 0, 0, 0, time.UTC)
	db, _, h, router, _, rootHeaders := newT10HTTPFixture(t, now)

	buyer := t10CreateUser(t, db, "t10-epay-race-buyer@example.test", models.UserRoleUser, nil)
	buyerHeaders := t10SessionHeaders(t, h, buyer)

	// 初始化易支付配置与充值额（PaymentRev: 1 -> 2）。
	if res := perform(router, http.MethodPatch, "/api/admin/payment-settings", map[string]any{
		"expected_version": 1,
		"epay_gateway_url": "https://epay-race.example.test",
		"epay_pid":         "501",
		"epay_key":         "race-epay-key-v1",
		"epay_channel":     models.EpayChannelAlipay,
	}, rootHeaders); res.Code != http.StatusOK {
		t.Fatalf("init payment settings = %d: %s", res.Code, res.Body.String())
	}
	if res := perform(router, http.MethodPatch, "/api/admin/billing-rules", map[string]any{
		"expected_version": 1, "topup_cents": 600,
	}, rootHeaders); res.Code != http.StatusOK {
		t.Fatalf("init billing rules = %d: %s", res.Code, res.Body.String())
	}

	var plus models.Plan
	if err := db.First(&plus, "code = ?", models.PlanCodePlus).Error; err != nil {
		t.Fatal(err)
	}
	v1ID := *plus.CurrentBenefitID

	// 场景 1：在 createBillingCheckout 读完 EnsureBillingSettings（rev=2）之后、进入 ReplacePendingWithOptions 之前，
	// 并发管理员将 payment_rev 推进至 3 并切换商户号/密钥 -> 结账事务必须感知版本变化返 409 并完整回滚。
	var mutatedKey atomic.Bool
	const cbRotate = "test:t10_epay_race_rotate"
	if err := db.Callback().Query().After("gorm:query").Register(cbRotate, func(tx *gorm.DB) {
		if tx.Statement == nil || tx.Statement.Table != "plans" {
			return
		}
		if !mutatedKey.CompareAndSwap(false, true) {
			return
		}
		_ = db.Session(&gorm.Session{NewDB: true}).
			Model(&models.SystemBillingSettings{}).
			Where("id = ?", 1).
			Updates(map[string]any{
				"epay_p_id":   "502",
				"payment_rev": 3,
			}).Error
	}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Callback().Query().Remove(cbRotate) })

	racePlan := perform(router, http.MethodPost, "/api/billing/checkout", map[string]any{
		"kind":                "plan",
		"plan_id":             plus.ID,
		"duration":            models.OrderDurationMonthly,
		"provider":            models.PaymentProviderEpay,
		"expected_cents":      990,
		"expected_benefit_id": v1ID,
		"request_id":          "epay-race-rotate-1",
	}, buyerHeaders)
	_ = db.Callback().Query().Remove(cbRotate)
	if !mutatedKey.Load() {
		t.Fatal("expected race callback to trigger before ReplacePendingWithOptions")
	}
	if racePlan.Code != http.StatusConflict {
		t.Fatalf("epay payment_rev race checkout = %d, want 409: %s", racePlan.Code, racePlan.Body.String())
	}

	var orderCount, opCount int64
	if err := db.Model(&models.Order{}).Count(&orderCount).Error; err != nil || orderCount != 0 {
		t.Fatalf("raced checkout left %d order(s), want 0 (err=%v)", orderCount, err)
	}
	if err := db.Model(&models.WalletOperation{}).Count(&opCount).Error; err != nil || opCount != 0 {
		t.Fatalf("raced checkout left %d wallet_operation(s), want 0 (err=%v)", opCount, err)
	}

	// 场景 2：直接测试易支付被清空为未配置状态（即使 payment_rev 未变更或已变更）-> ReplacePendingWithOptions 返 ErrPriceChanged 并零写入。
	if err := db.Model(&models.SystemBillingSettings{}).Where("id = ?", 1).Update("epay_key", "").Error; err != nil {
		t.Fatal(err)
	}
	unconfiguredOrder := models.Order{
		Kind:        "topup",
		OrderNo:     "JM-EPAY-UNCONFIG-1",
		UserID:      buyer.ID,
		AmountCents: 600,
		Status:      models.OrderStatusPending,
		Provider:    models.PaymentProviderEpay,
		ExpireAt:    now.Add(30 * time.Minute),
	}
	if _, err := billing.ReplacePendingWithOptions(h.dbWithCalendar(), &unconfiguredOrder, billing.ReplacePendingOptions{
		RequestID:          "epay-race-cleared-1",
		ExpectedPaymentRev: 3,
		Now:                now,
	}); !errors.Is(err, billing.ErrPriceChanged) {
		t.Fatalf("unconfigured epay ReplacePendingWithOptions err = %v, want ErrPriceChanged", err)
	}
	if err := db.Model(&models.Order{}).Count(&orderCount).Error; err != nil || orderCount != 0 {
		t.Fatalf("unconfigured epay left %d order(s), want 0 (err=%v)", orderCount, err)
	}
}
