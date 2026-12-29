package httpapi

import (
	"encoding/json"
	"fmt"
	"math"
	"math/big"
	"net/http"
	"net/url"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	"jovemail/internal/domain"
	"jovemail/internal/emaildelivery"
	"jovemail/internal/events"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/ratelimit"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func t06TestRouter(t *testing.T, db *gorm.DB) (*Handler, http.Handler) {
	t.Helper()
	gin.SetMode(gin.ReleaseMode)
	cfg := config.Config{
		DevMode:               true,
		ExpectedMX:            "mail.example.com",
		MailHostname:          "mail.example.com",
		InboxTokenSecret:      "test-secret",
		SessionSecret:         "test-session",
		APIKeyDefaultDailyCap: 200000,
		WebhooksEnabled:       true,
		FrontendDist:          t.TempDir(),
		DatabaseDriver:        "sqlite",
		DatabaseURL:           ":memory:",
		EnvPath:               t.TempDir() + "/.env",
	}
	if err := db.Model(&models.User{}).Where("email_verified = ?", false).Update("email_verified", true).Error; err != nil {
		t.Fatal(err)
	}
	h := &Handler{
		Config:      cfg,
		DB:          db,
		Resolver:    domain.Resolver{DB: db},
		DNSChecker:  domain.DNSChecker{DB: db, Config: cfg},
		APIKeys:     auth.APIKeyService{DB: db},
		Sessions:    auth.NewSessionService(cfg.SessionSecret, db),
		Hub:         events.NewHub(),
		Mailer:      noopMailer{},
		RateLimiter: ratelimit.New(),
	}
	h.EmailWorker = emaildelivery.NewWorker(db, noopMailer{})
	h.EmailWorker.OnSuccess = EmailDeliverySuccessCallback(cfg)
	h.SetCalendar(localday.SystemLocal())
	router := NewRouter(h)
	// 多页遍历测试会连续触发 10+ 次请求，每次请求前重置限流桶避免命中默认 burst=5。
	return h, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.RateLimiter = ratelimit.New()
		router.ServeHTTP(w, r)
	})
}

type t06OrderItemResp struct {
	ID              uint       `json:"id"`
	OrderNo         string     `json:"order_no"`
	UserID          uint       `json:"user_id"`
	UserEmail       string     `json:"user_email"`
	PlanID          uint       `json:"plan_id"`
	PlanName        string     `json:"plan_name"`
	Duration        string     `json:"duration"`
	AmountCents     int64      `json:"amount_cents"`
	Status          string     `json:"status"`
	Provider        string     `json:"provider"`
	ProviderTradeNo string     `json:"provider_trade_no"`
	PaidAt          *time.Time `json:"paid_at"`
	ExpireAt        time.Time  `json:"expire_at"`
	CreatedAt       time.Time  `json:"created_at"`
	ClaimNote       string     `json:"claim_note"`
	Kind            string     `json:"kind"`
	RejectionReason string     `json:"rejection_reason"`
}

type t06OrderPageResp struct {
	Items          []t06OrderItemResp `json:"items"`
	Page           int                `json:"page"`
	PerPage        int                `json:"per_page"`
	Total          int64              `json:"total"`
	TotalPages     int                `json:"total_pages"`
	Summary        map[string]int64   `json:"summary"`
	EligibleCounts map[string]int64   `json:"eligible_counts"`
}

func decodeT06OrderPage(t *testing.T, body []byte) t06OrderPageResp {
	t.Helper()
	var env struct {
		Success bool             `json:"success"`
		Data    t06OrderPageResp `json:"data"`
		Error   *string          `json:"error"`
	}
	if err := json.Unmarshal(body, &env); err != nil {
		t.Fatalf("decode order page failed: %v body=%s", err, string(body))
	}
	if !env.Success {
		t.Fatalf("expected success=true, got body=%s", string(body))
	}
	return env.Data
}

func t06SeedUserWithPerms(t *testing.T, database *gorm.DB, email, role string, isRoot bool, perms models.AdminPermissions) models.User {
	t.Helper()
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	user := models.User{
		Email:            email,
		PasswordHash:     hash,
		Role:             role,
		IsRoot:           isRoot,
		AdminPermissions: perms,
		Enabled:          true,
		EmailVerified:    true,
	}
	if err := database.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	return user
}

func t06Login(t *testing.T, router http.Handler, email string) map[string]string {
	t.Helper()
	res := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email":    email,
		"password": "password123",
	}, nil)
	if res.Code != http.StatusOK {
		t.Fatalf("login %s = %d: %s", email, res.Code, res.Body.String())
	}
	return sessionHeaders(res)
}

func TestT06QueryScopeValidationAndSQLiteTimestampPrecision(t *testing.T) {
	// 验证试点数据集注册表元数据完整。
	ordersSpec, ok := consoleDatasetSpec("admin_orders")
	if !ok || !ordersSpec.SupportsTimeRange || ordersSpec.TimeField != "created_at" || ordersSpec.DefaultPerPage != 50 || ordersSpec.MaxPerPage != 500 {
		t.Fatalf("unexpected admin_orders spec: %+v ok=%v", ordersSpec, ok)
	}
	alertsSpec, ok := consoleDatasetSpec("admin_quota_alerts")
	if !ok || alertsSpec.SupportsTimeRange || alertsSpec.TimeField != "" || alertsSpec.DefaultPerPage != 50 || alertsSpec.MaxPerPage != 500 {
		t.Fatalf("unexpected admin_quota_alerts spec: %+v ok=%v", alertsSpec, ok)
	}

	// 验证范围动作协议：selected / matching 互斥，空选/零匹配/非法模式一律拒绝且绝不回退全量。
	gotSel, err := validateConsoleScopeSelection(ConsoleScopeSelection{
		ScopeMode:   ConsoleScopeModeSelected,
		SelectedIDs: []string{"10", " 20 ", "10", "30"},
	}, 0)
	if err != nil || gotSel.Mode != ConsoleScopeModeSelected || !slices.Equal(gotSel.SelectedIDs, []string{"10", "20", "30"}) {
		t.Fatalf("valid selected scope failed: got=%+v err=%v", gotSel, err)
	}

	gotMatch, err := validateConsoleScopeSelection(ConsoleScopeSelection{
		ScopeMode: ConsoleScopeModeMatching,
		Filters:   map[string]any{"status": "paid"},
	}, 42)
	if err != nil || gotMatch.Mode != ConsoleScopeModeMatching {
		t.Fatalf("valid matching scope failed: got=%+v err=%v", gotMatch, err)
	}
	// matching 允许显式空对象 map[string]any{}，但禁止省略（nil）。
	if _, err := validateConsoleScopeSelection(ConsoleScopeSelection{
		ScopeMode: ConsoleScopeModeMatching,
		Filters:   map[string]any{},
	}, 5); err != nil {
		t.Fatalf("matching scope with explicit empty filters failed: %v", err)
	}

	invalidScopes := []struct {
		name  string
		sel   ConsoleScopeSelection
		count int64
	}{
		{"empty_mode", ConsoleScopeSelection{}, 10},
		{"all_mode_forbidden", ConsoleScopeSelection{ScopeMode: "all"}, 10},
		{"selected_empty_ids", ConsoleScopeSelection{ScopeMode: ConsoleScopeModeSelected}, 10},
		{"selected_blank_id", ConsoleScopeSelection{ScopeMode: ConsoleScopeModeSelected, SelectedIDs: []string{"1", "   "}}, 10},
		{"selected_with_filters", ConsoleScopeSelection{ScopeMode: ConsoleScopeModeSelected, SelectedIDs: []string{"1"}, Filters: map[string]any{"status": "paid"}}, 10},
		{"matching_nil_filters", ConsoleScopeSelection{ScopeMode: ConsoleScopeModeMatching}, 10},
		{"matching_zero_rows", ConsoleScopeSelection{ScopeMode: ConsoleScopeModeMatching, Filters: map[string]any{"status": "paid"}}, 0},
		{"matching_negative_rows", ConsoleScopeSelection{ScopeMode: ConsoleScopeModeMatching, Filters: map[string]any{}}, -1},
		{"matching_with_selected_ids", ConsoleScopeSelection{ScopeMode: ConsoleScopeModeMatching, SelectedIDs: []string{"1"}, Filters: map[string]any{}}, 5},
	}
	for _, tc := range invalidScopes {
		if _, err := validateConsoleScopeSelection(tc.sel, tc.count); err == nil {
			t.Errorf("scope case %s unexpectedly succeeded", tc.name)
		}
	}

	// 验证正整数解析器拒绝前导零与超过 int64 上界的大整数，且无溢出加法比较正确。
	if v, ok := parseConsolePositiveInt64("9223372036854775807"); !ok || v != math.MaxInt64 {
		t.Fatalf("parseConsolePositiveInt64(MaxInt64) = (%d, %v), want (MaxInt64, true)", v, ok)
	}
	for _, bad := range []string{"", "0", "0001", "-1", "9223372036854775808", "+12", "12a"} {
		if v, ok := parseConsolePositiveInt64(bad); ok {
			t.Errorf("parseConsolePositiveInt64(%q) = (%d, true), want false", bad, v)
		}
	}
	if compareNonNegSum(math.MaxInt64, math.MaxInt64, math.MaxInt64, math.MaxInt64-1) <= 0 {
		t.Fatal("compareNonNegSum overflowed on MaxInt64 inputs")
	}

	// 实测 glebarez/sqlite 在 +08:00、-05:00、+00:00、Z、非整点偏移(+05:30/-03:30)、无偏移 UTC、
	// 偏移前带空格、NULL、跨年翻转及 .999 / .999999 / .999999999 边界下的精确时刻比较。
	db := httpTestDB(t)
	var sqliteVersion string
	if err := db.Raw("SELECT sqlite_version()").Scan(&sqliteVersion).Error; err != nil {
		t.Fatal(err)
	}
	t.Logf("SQLite runtime version: %s", sqliteVersion)

	type rawTimeCase struct {
		orderNo   string
		rawTime   *string
		wantInWin bool
	}
	strPtr := func(s string) *string { return &s }
	cases := []rawTimeCase{
		{"TS-NULL-CREATED", nil, false},
		{"TS-BEFORE-1MS-CST", strPtr("2026-05-01 19:59:59.999+08:00"), false},
		{"TS-START-EXACT-CST", strPtr("2026-05-01 20:00:00+08:00"), true},
		{"TS-START-EXACT-Z", strPtr("2026-05-01T12:00:00Z"), true},
		{"TS-START-NAIVE", strPtr("2026-05-01 12:00:00"), true},
		{"TS-START-SPACE-TZ", strPtr("2026-05-01 20:00:00 +08:00"), true},
		{"TS-PLUS0000-250MS", strPtr("2026-05-01 12:00:00.250+00:00"), true},
		{"TS-NAIVE-300MS", strPtr("2026-05-01 12:00:00.300"), true},
		{"TS-OFFSET-PLUS0530", strPtr("2026-05-01 17:30:00.400+05:30"), true},
		{"TS-MID-EST", strPtr("2026-05-01 07:00:00.5-05:00"), true},
		{"TS-OFFSET-MINUS0330", strPtr("2026-05-01 08:30:00.600-03:30"), true},
		{"TS-SPACE-BEFORE-TZ-700MS", strPtr("2026-05-01 20:00:00.700 +08:00"), true},
		{"TS-999MS-CST", strPtr("2026-05-01 20:00:00.999+08:00"), true},
		// 关键回归点：SQLite 内置 julianday/unixepoch(..., 'subsec') 会把 .999999 四舍五入进位成 12:00:01.000Z，
		// 我们的定长 UTC 纳秒规范串必须精确保留其仍在 [12:00:00Z, 12:00:01Z) 区间内。
		{"TS-999999US-CST", strPtr("2026-05-01 20:00:00.999999+08:00"), true},
		{"TS-999999US-Z", strPtr("2026-05-01T12:00:00.999999Z"), true},
		{"TS-999999999NS-Z", strPtr("2026-05-01T12:00:00.999999999Z"), true},
		{"TS-END-EXACT-Z", strPtr("2026-05-01T12:00:01.000Z"), false},
		{"TS-END-EXACT-CST", strPtr("2026-05-01 20:00:01+08:00"), false},
	}
	wantNos := make([]string, 0, len(cases))
	for _, tc := range cases {
		if tc.wantInWin {
			wantNos = append(wantNos, tc.orderNo)
		}
		if err := db.Exec(
			`INSERT INTO orders (order_no, user_id, plan_id, duration, amount_cents, status, provider, provider_trade_no, kind, expire_at, created_at, updated_at)
			 VALUES (?, 1, 1, 'monthly', 100, 'paid', 'manual', '', 'plan', '2026-05-02T00:00:00Z', ?, ?)`,
			tc.orderNo, tc.rawTime, tc.rawTime,
		).Error; err != nil {
			t.Fatalf("insert %s failed: %v", tc.orderNo, err)
		}
	}

	from := time.Date(2026, 5, 1, 12, 0, 0, 0, time.UTC)
	before := time.Date(2026, 5, 1, 12, 0, 1, 0, time.UTC)
	var gotNos []string
	// 只投影 order_no：含偏移前空格的原始文本用于验证 SQL 表达式兼容，避免驱动层 time.Time 反序列化拒收。
	if err := applyAdminOrdersOrder(
		applyConsoleTimeRange(db.Model(&models.Order{}), "orders.created_at", &from, &before),
		"created_at",
		"asc",
	).Pluck("orders.order_no", &gotNos).Error; err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(gotNos, wantNos) {
		t.Fatalf("SQLite subsecond mixed-tz window = %v, want %v", gotNos, wantNos)
	}

	// 跨年翻转测试：2026-01-01 00:30:00.5+08:00（2025-12-31T16:30:00.5Z）必须排在
	// 2025-12-31 23:30:00.5-05:00（2026-01-01T04:30:00.5Z）之前，而非按文本年份错排。
	crossYearCases := []struct {
		no  string
		raw string
	}{
		{"TS-YEAR-2026-START-EST", "2025-12-31 23:30:00.5-05:00"},
		{"TS-YEAR-2025-END-CST", "2026-01-01 00:30:00.5+08:00"},
	}
	for _, tc := range crossYearCases {
		if err := db.Exec(
			`INSERT INTO orders (order_no, user_id, plan_id, duration, amount_cents, status, provider, provider_trade_no, kind, expire_at, created_at, updated_at)
			 VALUES (?, 1, 1, 'monthly', 100, 'paid', 'manual', '', 'plan', '2026-01-02T00:00:00Z', ?, ?)`,
			tc.no, tc.raw, tc.raw,
		).Error; err != nil {
			t.Fatalf("insert cross-year %s failed: %v", tc.no, err)
		}
	}
	cyFrom := time.Date(2025, 12, 31, 16, 0, 0, 0, time.UTC)
	cyBefore := time.Date(2026, 1, 1, 5, 0, 0, 0, time.UTC)
	var cyMatched []models.Order
	if err := applyAdminOrdersOrder(
		applyConsoleTimeRange(db.Model(&models.Order{}), "orders.created_at", &cyFrom, &cyBefore),
		"created_at",
		"asc",
	).Find(&cyMatched).Error; err != nil {
		t.Fatal(err)
	}
	cyNos := make([]string, 0, len(cyMatched))
	for _, row := range cyMatched {
		cyNos = append(cyNos, row.OrderNo)
	}
	if !slices.Equal(cyNos, []string{"TS-YEAR-2025-END-CST", "TS-YEAR-2026-START-EST"}) {
		t.Fatalf("SQLite cross-year order = %v, want [TS-YEAR-2025-END-CST TS-YEAR-2026-START-EST]", cyNos)
	}
}

func TestT06AdminOrders501SamplesBoundariesSearchAndExplain(t *testing.T) {
	db := httpTestDB(t)
	root := t06SeedUserWithPerms(t, db, "root-t06@example.test", models.UserRoleAdmin, true, nil)
	ordersAdmin := t06SeedUserWithPerms(t, db, "orders-admin-t06@example.test", models.UserRoleAdmin, false, models.AdminPermissions{models.AdminOrders})
	overviewAdmin := t06SeedUserWithPerms(t, db, "overview-admin-t06@example.test", models.UserRoleAdmin, false, models.AdminPermissions{models.AdminOverview})
	exportsOnlyAdmin := t06SeedUserWithPerms(t, db, "exports-only-t06@example.test", models.UserRoleAdmin, false, models.AdminPermissions{models.AdminExports})
	regularUser := t06SeedUserWithPerms(t, db, "regular-t06@example.test", models.UserRoleUser, false, nil)

	// 显式指定 ID=905 与 ID=9051 的两个用户（避开 0001..0491 订单编号段），
	// 用于验证搜索 "905" 仅精确匹配 user_id=905，绝不子串误匹配 user_id=9051。
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	userShortID := models.User{ID: 905, Email: "uid-short@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
	userLongID := models.User{ID: 9051, Email: "needle-lastpage@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
	if err := db.Create(&userShortID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&userLongID).Error; err != nil {
		t.Fatal(err)
	}

	planPlus := models.Plan{Code: "plus", Name: "Plus Plan", SortOrder: 1, IsActive: true, Listed: true, PriceMonthlyCents: 1990, QuotaJSON: `{}`}
	if err := db.Create(&planPlus).Error; err != nil {
		t.Fatal(err)
	}

	cst := time.FixedZone("CST", 8*3600)
	t0 := time.Date(2026, 5, 1, 12, 0, 0, 0, time.UTC)

	// 共构造 501 条静态订单样本：
	// - 1 条末页唯一目标（最早时间，绑定 user105）
	// - 1 条 user10 专属订单（用于区分 q=10 与 q=105）
	// - 2 条字面量转义测试订单（真实含 %/_/\ 与干扰项）
	// - 6 条同秒亚秒跨时区边界订单（t0-1ms、t0+0ms、t0+500ms、t0+999ms、t0+999999us、t0+1s）
	// - 491 条常规混合状态/类型/渠道订单
	orders := make([]models.Order, 0, 501)

	// 1. 末页唯一目标（时间最旧，保证默认倒序落在末页）。
	orders = append(orders, models.Order{
		OrderNo:         "JM-TAIL-UNIQUE-999",
		UserID:          userLongID.ID,
		PlanID:          planPlus.ID,
		Duration:        models.OrderDurationYearly,
		AmountCents:     99900,
		Status:          models.OrderStatusManualReview,
		Provider:        models.PaymentProviderManual,
		ProviderTradeNo: "TRD-TAIL-NEEDLE-777",
		Kind:            "plan",
		ExpireAt:        t0.Add(24 * time.Hour),
		MetaJSON:        `{"claim_note":"tail-receipt-888"}`,
		CreatedAt:       t0.Add(-48 * time.Hour),
		UpdatedAt:       t0.Add(-48 * time.Hour),
	})

	// 2. user_id=905 订单（确保 q=905 只命中该单而非 user_id=9051）。
	orders = append(orders, models.Order{
		OrderNo:         "JM-USER-SHORT-ONLY",
		UserID:          userShortID.ID,
		PlanID:          planPlus.ID,
		Duration:        models.OrderDurationMonthly,
		AmountCents:     1990,
		Status:          models.OrderStatusPending,
		Provider:        models.PaymentProviderEpay,
		ProviderTradeNo: "TRD-USER-SHORT-ONLY",
		Kind:            "plan",
		ExpireAt:        t0.Add(24 * time.Hour),
		CreatedAt:       t0.Add(-47 * time.Hour),
		UpdatedAt:       t0.Add(-47 * time.Hour),
	})

	// 3. 通配符转义真实命中与干扰项。
	orders = append(orders,
		models.Order{
			OrderNo:         `JM-WILD-100%_LIT\X`,
			UserID:          regularUser.ID,
			PlanID:          planPlus.ID,
			Duration:        models.OrderDurationMonthly,
			AmountCents:     2500,
			Status:          models.OrderStatusPaid,
			Provider:        models.PaymentProviderEpay,
			ProviderTradeNo: `TRD-50%_ESC\Y`,
			Kind:            "plan",
			ExpireAt:        t0.Add(24 * time.Hour),
			CreatedAt:       t0.Add(-46 * time.Hour),
			UpdatedAt:       t0.Add(-46 * time.Hour),
		},
		models.Order{
			OrderNo:         "JM-WILD-100XXLITAX",
			UserID:          regularUser.ID,
			PlanID:          planPlus.ID,
			Duration:        models.OrderDurationMonthly,
			AmountCents:     2500,
			Status:          models.OrderStatusPaid,
			Provider:        models.PaymentProviderEpay,
			ProviderTradeNo: "TRD-50XXESCAY",
			Kind:            "plan",
			ExpireAt:        t0.Add(24 * time.Hour),
			CreatedAt:       t0.Add(-45 * time.Hour),
			UpdatedAt:       t0.Add(-45 * time.Hour),
		},
	)

	// 4. 同秒半开区间边界（混存 +08:00 与 UTC）。
	boundarySpecs := []struct {
		no string
		at time.Time
	}{
		{"JM-WIN-BEFORE-1MS", t0.Add(-time.Millisecond).In(cst)},
		{"JM-WIN-000MS", t0.In(cst)},
		{"JM-WIN-500MS", t0.Add(500 * time.Millisecond).UTC()},
		{"JM-WIN-999MS", t0.Add(999 * time.Millisecond).In(cst)},
		{"JM-WIN-999999US", t0.Add(999999 * time.Microsecond).In(cst)},
		{"JM-WIN-AFTER-1S", t0.Add(time.Second).UTC()},
	}
	for _, spec := range boundarySpecs {
		orders = append(orders, models.Order{
			OrderNo:         spec.no,
			UserID:          regularUser.ID,
			PlanID:          planPlus.ID,
			Duration:        models.OrderDurationMonthly,
			AmountCents:     1990,
			Status:          models.OrderStatusPaid,
			Provider:        models.PaymentProviderManual,
			ProviderTradeNo: "TRD-" + spec.no,
			Kind:            "plan",
			ExpireAt:        t0.Add(24 * time.Hour),
			CreatedAt:       spec.at,
			UpdatedAt:       spec.at,
		})
	}

	// 5. 1 条零元已支付套餐单（绑定 user_id=1，用于同时验证：a) compensatable 排除零元单；b) q=0001 不误匹配 user_id=1）
	// + 490 条常规混合订单，总计严格 501 条。
	if root.ID != 1 {
		t.Fatalf("expected root.ID=1 for leading-zero search guard, got %d", root.ID)
	}
	orders = append(orders, models.Order{
		OrderNo:         "JM-ZERO-COMP-ROOTONE",
		UserID:          root.ID,
		PlanID:          planPlus.ID,
		Duration:        models.OrderDurationMonthly,
		AmountCents:     0,
		Status:          models.OrderStatusPaid,
		Provider:        models.PaymentProviderManual,
		ProviderTradeNo: "TRD-ZERO-COMP-ROOTONE",
		Kind:            "plan",
		ExpireAt:        t0.Add(24 * time.Hour),
		CreatedAt:       t0.Add(-44 * time.Hour),
		UpdatedAt:       t0.Add(-44 * time.Hour),
	})

	statuses := []string{
		models.OrderStatusPending,
		models.OrderStatusManualReview,
		models.OrderStatusPaid,
		models.OrderStatusExpired,
		models.OrderStatusCancelled,
	}
	providers := []string{
		models.PaymentProviderManual,
		models.PaymentProviderEpay,
		models.PaymentProviderEpusdt,
		models.PaymentProviderWallet,
	}
	for i := 0; i < 490; i++ {
		st := statuses[i%len(statuses)]
		pv := providers[i%len(providers)]
		kind := "plan"
		planID := planPlus.ID
		dur := models.OrderDurationMonthly
		if i%3 == 0 {
			kind = "topup"
			planID = 0
			dur = ""
		}
		// 每 3 条共享同一秒但不同毫秒，且交替使用 +08:00 与 UTC。
		ts := t0.Add(time.Duration(10+i/3)*time.Second + time.Duration((i%3)*250)*time.Millisecond)
		if i%2 == 0 {
			ts = ts.In(cst)
		} else {
			ts = ts.UTC()
		}
		orders = append(orders, models.Order{
			OrderNo:         fmt.Sprintf("JM-BULK-%04d", i+1),
			UserID:          regularUser.ID,
			PlanID:          planID,
			Duration:        dur,
			AmountCents:     int64(1000 + (i%50)*100),
			Status:          st,
			Provider:        pv,
			ProviderTradeNo: fmt.Sprintf("TRD-BULK-%04d", i+1),
			Kind:            kind,
			ExpireAt:        ts.Add(time.Hour),
			CreatedAt:       ts,
			UpdatedAt:       ts,
		})
	}
	if len(orders) != 501 {
		t.Fatalf("seed count = %d, want 501", len(orders))
	}
	if err := db.CreateInBatches(&orders, 100).Error; err != nil {
		t.Fatal(err)
	}

	// 计算期望的全局统计口径（compensatable 严格排除 amount_cents <= 0 零元单）。
	wantSummary := map[string]int64{
		"total":                        501,
		models.OrderStatusManualReview: 0,
		models.OrderStatusPaid:         0,
		models.OrderStatusPending:      0,
		models.OrderStatusExpired:      0,
		models.OrderStatusCancelled:    0,
	}
	var wantManualReviewEligible, wantCompensatable int64
	for _, ord := range orders {
		wantSummary[ord.Status]++
		if ord.Status == models.OrderStatusManualReview && ord.Provider == models.PaymentProviderManual {
			wantManualReviewEligible++
		}
		if ord.Status == models.OrderStatusPaid && ord.Kind == "plan" && ord.AmountCents > 0 {
			wantCompensatable++
		}
	}

	_, router := t06TestRouter(t, db)
	rootHeaders := t06Login(t, router, root.Email)
	ordersAdminHeaders := t06Login(t, router, ordersAdmin.Email)
	overviewHeaders := t06Login(t, router, overviewAdmin.Email)
	exportsHeaders := t06Login(t, router, exportsOnlyAdmin.Email)
	regularHeaders := t06Login(t, router, regularUser.Email)

	// 1) 验证 50 / 200 / 500 三档分页首页精确数量与全页拼接 ID 序列 100% 一致无重无漏。
	collectAllIDs := func(perPage int) []uint {
		t.Helper()
		var ids []uint
		seen := make(map[uint]bool, 501)
		totalPages := 1
		for page := 1; page <= totalPages; page++ {
			path := fmt.Sprintf("/api/admin/orders?page=%d&per_page=%d", page, perPage)
			res := perform(router, http.MethodGet, path, nil, rootHeaders)
			if res.Code != http.StatusOK {
				t.Fatalf("GET %s = %d: %s", path, res.Code, res.Body.String())
			}
			data := decodeT06OrderPage(t, res.Body.Bytes())
			if page == 1 {
				if len(data.Items) != perPage {
					t.Fatalf("per_page=%d page=1 len(items)=%d, want %d", perPage, len(data.Items), perPage)
				}
				totalPages = data.TotalPages
			}
			if data.Total != 501 || data.Page != page || data.PerPage != perPage {
				t.Fatalf("per_page=%d page=%d meta=(total=%d page=%d per_page=%d)", perPage, page, data.Total, data.Page, data.PerPage)
			}
			if !reflect.DeepEqual(data.Summary, wantSummary) {
				t.Fatalf("per_page=%d page=%d summary=%v, want %v", perPage, page, data.Summary, wantSummary)
			}
			if data.EligibleCounts["manual_review"] != wantManualReviewEligible || data.EligibleCounts["compensatable"] != wantCompensatable {
				t.Fatalf("per_page=%d page=%d eligible=%v, want manual_review=%d compensatable=%d",
					perPage, page, data.EligibleCounts, wantManualReviewEligible, wantCompensatable)
			}
			for _, item := range data.Items {
				if seen[item.ID] {
					t.Fatalf("duplicate order id %d across pages (per_page=%d)", item.ID, perPage)
				}
				seen[item.ID] = true
				ids = append(ids, item.ID)
			}
		}
		if len(ids) != 501 {
			t.Fatalf("per_page=%d concatenated len=%d, want 501", perPage, len(ids))
		}
		return ids
	}

	ids50 := collectAllIDs(50)
	ids200 := collectAllIDs(200)
	ids500 := collectAllIDs(500)
	if !slices.Equal(ids50, ids200) || !slices.Equal(ids50, ids500) {
		t.Fatalf("concatenated order ID sequences diverged across 50/200/500 page sizes")
	}

	// 2) 第 1 页搜末页唯一目标（单号、三方流水号、用户邮箱、精确 user_id）。
	for _, tc := range []struct {
		name  string
		query string
	}{
		{"order_no", "jm-tail-unique-999"},
		{"provider_trade_no", "trd-tail-needle-777"},
		{"user_email", "NEEDLE-LASTPAGE@example.test"},
		{"exact_user_id", "9051"},
	} {
		path := "/api/admin/orders?page=1&per_page=50&q=" + url.QueryEscape(tc.query)
		res := perform(router, http.MethodGet, path, nil, rootHeaders)
		if res.Code != http.StatusOK {
			t.Fatalf("search %s = %d: %s", tc.name, res.Code, res.Body.String())
		}
		data := decodeT06OrderPage(t, res.Body.Bytes())
		if data.Total != 1 || len(data.Items) != 1 || data.Items[0].OrderNo != "JM-TAIL-UNIQUE-999" {
			t.Fatalf("search %s got total=%d items=%+v, want JM-TAIL-UNIQUE-999", tc.name, data.Total, data.Items)
		}
		if data.Items[0].UserEmail != userLongID.Email || data.Items[0].PlanName != "Plus Plan" || data.Items[0].ClaimNote != "tail-receipt-888" {
			t.Fatalf("search %s hydrated fields mismatch: %+v", tc.name, data.Items[0])
		}
	}

	// 验证数字 "905" 仅精确匹配 user_id=905，不误匹配 user_id=9051。
	resShort := perform(router, http.MethodGet, "/api/admin/orders?q=905", nil, rootHeaders)
	if resShort.Code != http.StatusOK {
		t.Fatalf("search q=905 = %d: %s", resShort.Code, resShort.Body.String())
	}
	dataShort := decodeT06OrderPage(t, resShort.Body.Bytes())
	if dataShort.Total != 1 || len(dataShort.Items) != 1 || dataShort.Items[0].OrderNo != "JM-USER-SHORT-ONLY" {
		t.Fatalf("q=905 got total=%d items=%+v, want solely JM-USER-SHORT-ONLY (must not substring-match user_id=9051)", dataShort.Total, dataShort.Items)
	}

	// 验证 LIKE 通配符 % / _ / \ 按字面量转义，不匹配干扰项。
	for _, q := range []string{`100%_lit\`, `50%_esc\`} {
		res := perform(router, http.MethodGet, "/api/admin/orders?q="+url.QueryEscape(q), nil, rootHeaders)
		if res.Code != http.StatusOK {
			t.Fatalf("wildcard search %q = %d: %s", q, res.Code, res.Body.String())
		}
		data := decodeT06OrderPage(t, res.Body.Bytes())
		if data.Total != 1 || len(data.Items) != 1 || data.Items[0].OrderNo != `JM-WILD-100%_LIT\X` {
			t.Fatalf("wildcard search %q got total=%d items=%+v", q, data.Total, data.Items)
		}
	}

	// 3) 验证同秒半开区间 [t0, t0+1s) 包含 .000/.500/.999/.999999，排除 t0-1ms 与 t0+1s；并验证 +08:00 查询参数等价。
	for _, pair := range [][2]string{
		{"2026-05-01T12:00:00Z", "2026-05-01T12:00:01Z"},
		{"2026-05-01T20:00:00+08:00", "2026-05-01T20:00:01+08:00"},
	} {
		path := fmt.Sprintf("/api/admin/orders?created_from=%s&created_before=%s&sort=created_at&direction=asc",
			url.QueryEscape(pair[0]), url.QueryEscape(pair[1]))
		res := perform(router, http.MethodGet, path, nil, rootHeaders)
		if res.Code != http.StatusOK {
			t.Fatalf("window query %v = %d: %s", pair, res.Code, res.Body.String())
		}
		data := decodeT06OrderPage(t, res.Body.Bytes())
		gotNos := make([]string, 0, len(data.Items))
		for _, it := range data.Items {
			gotNos = append(gotNos, it.OrderNo)
		}
		wantNos := []string{"JM-WIN-000MS", "JM-WIN-500MS", "JM-WIN-999MS", "JM-WIN-999999US"}
		if data.Total != 4 || !slices.Equal(gotNos, wantNos) {
			t.Fatalf("window query %v got total=%d nos=%v, want %v", pair, data.Total, gotNos, wantNos)
		}
	}

	// 4) 验证零匹配响应与越界页钳位。
	zeroRes := perform(router, http.MethodGet, "/api/admin/orders?q=nonexistent-order-zzzz&page=9", nil, rootHeaders)
	if zeroRes.Code != http.StatusOK {
		t.Fatalf("zero match = %d: %s", zeroRes.Code, zeroRes.Body.String())
	}
	zeroData := decodeT06OrderPage(t, zeroRes.Body.Bytes())
	if zeroData.Items == nil || len(zeroData.Items) != 0 || zeroData.Total != 0 || zeroData.TotalPages != 1 || zeroData.Page != 1 {
		t.Fatalf("zero match meta mismatch: %+v", zeroData)
	}
	for _, k := range adminOrdersDatasetSpec.SummaryKeys {
		if v, exists := zeroData.Summary[k]; !exists || v != 0 {
			t.Fatalf("zero match summary[%q] = (%d, %v), want (0, true)", k, v, exists)
		}
	}
	if zeroData.EligibleCounts["manual_review"] != 0 || zeroData.EligibleCounts["compensatable"] != 0 {
		t.Fatalf("zero match eligible_counts = %v, want zeros", zeroData.EligibleCounts)
	}

	clampedRes := perform(router, http.MethodGet, "/api/admin/orders?page=999&per_page=500", nil, rootHeaders)
	if clampedRes.Code != http.StatusOK {
		t.Fatalf("clamped orders = %d: %s", clampedRes.Code, clampedRes.Body.String())
	}
	clampedData := decodeT06OrderPage(t, clampedRes.Body.Bytes())
	if clampedData.Page != 2 || clampedData.TotalPages != 2 || len(clampedData.Items) != 1 || clampedData.Items[0].OrderNo != "JM-TAIL-UNIQUE-999" {
		t.Fatalf("clamped orders mismatch: page=%d total_pages=%d items=%+v", clampedData.Page, clampedData.TotalPages, clampedData.Items)
	}

	// 5) 越权隔离与非 Root orders 管理员不暴露 Root 专属字段 compensatable。
	for name, hdr := range map[string]map[string]string{
		"anonymous":     nil,
		"regular_user":  regularHeaders,
		"overview_only": overviewHeaders,
		"exports_only":  exportsHeaders,
	} {
		res := perform(router, http.MethodGet, "/api/admin/orders", nil, hdr)
		if res.Code != http.StatusNotFound {
			t.Fatalf("unauthorized %s got %d, want 404: %s", name, res.Code, res.Body.String())
		}
	}
	nonRootRes := perform(router, http.MethodGet, "/api/admin/orders?per_page=50", nil, ordersAdminHeaders)
	if nonRootRes.Code != http.StatusOK {
		t.Fatalf("non-root orders admin got %d: %s", nonRootRes.Code, nonRootRes.Body.String())
	}
	nonRootData := decodeT06OrderPage(t, nonRootRes.Body.Bytes())
	if _, hasCompensatable := nonRootData.EligibleCounts["compensatable"]; hasCompensatable {
		t.Fatalf("non-root orders admin must not receive root-only eligible_counts.compensatable: %v", nonRootData.EligibleCounts)
	}
	if nonRootData.EligibleCounts["manual_review"] != wantManualReviewEligible {
		t.Fatalf("non-root manual_review = %d, want %d", nonRootData.EligibleCounts["manual_review"], wantManualReviewEligible)
	}

	// 6) 非法参数严格返回 400（禁止静默截断或放过）。
	invalidQueries := []string{
		"per_page=501",
		"per_page=0",
		"per_page=-10",
		"per_page=abc",
		"page=0",
		"page=-1",
		"page=notanumber",
		"status=unknown",
		"kind=subscription",
		"provider=stripe",
		"sort=user_id",
		"direction=up",
		"q=" + strings.Repeat("a", 201),
		"created_from=2026-05-01T12:00:00",
		"created_before=2026-05-01",
		"created_from=2026-05-01T12:00:00Z&created_before=2026-05-01T12:00:00Z",
		"created_from=2026-05-02T00:00:00Z&created_before=2026-05-01T00:00:00Z",
		"created_from=" + url.QueryEscape("9999-12-31T23:59:59-08:00"),
		"created_before=" + url.QueryEscape("0001-01-01T00:00:00+08:00"),
		"q=%00",
		"q=%ff",
	}
	for _, rawQuery := range invalidQueries {
		res := perform(router, http.MethodGet, "/api/admin/orders?"+rawQuery, nil, rootHeaders)
		if res.Code != http.StatusBadRequest {
			t.Errorf("GET /api/admin/orders?%s = %d, want 400 (body=%s)", rawQuery, res.Code, res.Body.String())
		}
	}

	// 6b) 边界搜索值回归：超 int64 大整数不报 500；前导零 "0001" 不误匹配 user_id=1；负数 "-1" 安全返回 200。
	bigRes := perform(router, http.MethodGet, "/api/admin/orders?q=9223372036854775808", nil, rootHeaders)
	if bigRes.Code != http.StatusOK {
		t.Fatalf("q=MaxInt64+1 got %d, want 200: %s", bigRes.Code, bigRes.Body.String())
	}
	if bigData := decodeT06OrderPage(t, bigRes.Body.Bytes()); bigData.Total != 0 {
		t.Fatalf("q=MaxInt64+1 total=%d, want 0", bigData.Total)
	}
	leadZeroRes := perform(router, http.MethodGet, "/api/admin/orders?q=0001", nil, rootHeaders)
	if leadZeroRes.Code != http.StatusOK {
		t.Fatalf("q=0001 got %d, want 200: %s", leadZeroRes.Code, leadZeroRes.Body.String())
	}
	leadZeroData := decodeT06OrderPage(t, leadZeroRes.Body.Bytes())
	for _, it := range leadZeroData.Items {
		if it.OrderNo == "JM-ZERO-COMP-ROOTONE" {
			t.Fatalf("q=0001 falsely matched user_id=1 order: %+v", it)
		}
	}
	negRes := perform(router, http.MethodGet, "/api/admin/orders?q=-1", nil, rootHeaders)
	if negRes.Code != http.StatusOK {
		t.Fatalf("q=-1 got %d, want 200: %s", negRes.Code, negRes.Body.String())
	}

	// 6c) kind / provider 筛选与非默认排序（amount_cents / status / order_no）验证。
	topupRes := perform(router, http.MethodGet, "/api/admin/orders?kind=topup&provider=epusdt&per_page=200", nil, rootHeaders)
	if topupRes.Code != http.StatusOK {
		t.Fatalf("kind=topup&provider=epusdt got %d: %s", topupRes.Code, topupRes.Body.String())
	}
	topupData := decodeT06OrderPage(t, topupRes.Body.Bytes())
	if topupData.Total == 0 || topupData.Summary["total"] != topupData.Total || topupData.EligibleCounts["compensatable"] != 0 {
		t.Fatalf("topup+epusdt unexpected summary/eligible: total=%d summary=%v eligible=%v", topupData.Total, topupData.Summary, topupData.EligibleCounts)
	}
	for _, it := range topupData.Items {
		if it.Kind != "topup" || it.Provider != models.PaymentProviderEpusdt {
			t.Fatalf("topup+epusdt leaked item: %+v", it)
		}
	}

	amtDescRes := perform(router, http.MethodGet, "/api/admin/orders?sort=amount_cents&direction=desc&per_page=50", nil, rootHeaders)
	if amtDescRes.Code != http.StatusOK {
		t.Fatalf("sort=amount_cents desc got %d: %s", amtDescRes.Code, amtDescRes.Body.String())
	}
	amtDesc := decodeT06OrderPage(t, amtDescRes.Body.Bytes())
	if amtDesc.Items[0].AmountCents != 99900 {
		t.Fatalf("sort=amount_cents desc first=%d, want 99900", amtDesc.Items[0].AmountCents)
	}
	for i := 1; i < len(amtDesc.Items); i++ {
		prev, cur := amtDesc.Items[i-1], amtDesc.Items[i]
		if prev.AmountCents < cur.AmountCents || (prev.AmountCents == cur.AmountCents && prev.ID < cur.ID) {
			t.Fatalf("sort=amount_cents desc violated at %d: %+v before %+v", i, prev, cur)
		}
	}

	amtAscRes := perform(router, http.MethodGet, "/api/admin/orders?sort=amount_cents&direction=asc&per_page=50", nil, rootHeaders)
	if amtAscRes.Code != http.StatusOK {
		t.Fatalf("sort=amount_cents asc got %d: %s", amtAscRes.Code, amtAscRes.Body.String())
	}
	amtAsc := decodeT06OrderPage(t, amtAscRes.Body.Bytes())
	if amtAsc.Items[0].AmountCents != 0 || amtAsc.Items[0].OrderNo != "JM-ZERO-COMP-ROOTONE" {
		t.Fatalf("sort=amount_cents asc first=%+v, want zero-cent order", amtAsc.Items[0])
	}

	statusAscRes := perform(router, http.MethodGet, "/api/admin/orders?sort=status&direction=asc&per_page=50", nil, rootHeaders)
	if statusAscRes.Code != http.StatusOK {
		t.Fatalf("sort=status asc got %d: %s", statusAscRes.Code, statusAscRes.Body.String())
	}
	statusAsc := decodeT06OrderPage(t, statusAscRes.Body.Bytes())
	for i := 1; i < len(statusAsc.Items); i++ {
		prev, cur := statusAsc.Items[i-1], statusAsc.Items[i]
		if prev.Status > cur.Status || (prev.Status == cur.Status && prev.ID > cur.ID) {
			t.Fatalf("sort=status asc violated at %d: %+v before %+v", i, prev, cur)
		}
	}

	orderNoAscRes := perform(router, http.MethodGet, "/api/admin/orders?sort=order_no&direction=asc&per_page=50", nil, rootHeaders)
	if orderNoAscRes.Code != http.StatusOK {
		t.Fatalf("sort=order_no asc got %d: %s", orderNoAscRes.Code, orderNoAscRes.Body.String())
	}
	orderNoAsc := decodeT06OrderPage(t, orderNoAscRes.Body.Bytes())
	for i := 1; i < len(orderNoAsc.Items); i++ {
		prev, cur := orderNoAsc.Items[i-1], orderNoAsc.Items[i]
		if prev.OrderNo > cur.OrderNo || (prev.OrderNo == cur.OrderNo && prev.ID > cur.ID) {
			t.Fatalf("sort=order_no asc violated at %d: %+v before %+v", i, prev, cur)
		}
	}

	// 7) SQLite 真实 EXPLAIN QUERY PLAN 检验与日志留证（分页主查询 + GROUP BY 聚合查询）。
	fromWin := t0
	beforeWin := t0.Add(time.Second)
	planFilter := adminOrdersQueryFilter{
		Status:        models.OrderStatusPaid,
		Query:         "jm-win",
		CreatedFrom:   &fromWin,
		CreatedBefore: &beforeWin,
		Sort:          "created_at",
		Direction:     "desc",
	}
	explainPlan := func(label string, build func(*gorm.DB) *gorm.DB) {
		t.Helper()
		dry := build(db.Session(&gorm.Session{DryRun: true}))
		rawSQL := dry.Statement.SQL.String()
		vars := dry.Statement.Vars
		rows, err := db.Raw("EXPLAIN QUERY PLAN "+rawSQL, vars...).Rows()
		if err != nil {
			t.Fatalf("EXPLAIN QUERY PLAN %s failed: %v (sql=%s)", label, err, rawSQL)
		}
		defer rows.Close()
		var lines []string
		for rows.Next() {
			var id, parent, notused int
			var detail string
			if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
				t.Fatalf("scan explain row for %s failed: %v", label, err)
			}
			lines = append(lines, fmt.Sprintf("id=%d parent=%d detail=%s", id, parent, detail))
		}
		if err := rows.Err(); err != nil {
			t.Fatalf("explain rows error for %s: %v", label, err)
		}
		if len(lines) == 0 {
			t.Fatalf("EXPLAIN QUERY PLAN %s returned empty plan", label)
		}
		t.Logf("SQLite EXPLAIN QUERY PLAN [%s]:\n  SQL: %s\n  PLAN:\n    %s", label, rawSQL, strings.Join(lines, "\n    "))
	}

	explainPlan("admin_orders_page", func(s *gorm.DB) *gorm.DB {
		var dst []models.Order
		return applyAdminOrdersOrder(buildAdminOrdersQuery(s, planFilter), planFilter.Sort, planFilter.Direction).
			Offset(0).Limit(50).Find(&dst)
	})
	explainPlan("admin_orders_summary_group_by", func(s *gorm.DB) *gorm.DB {
		var dst []adminOrderGroupCount
		return buildAdminOrdersQuery(s, planFilter).
			Select(
				"orders.status AS status, orders.kind AS kind, orders.provider AS provider, COUNT(*) AS count, "+
					"SUM(CASE WHEN orders.status = ? AND orders.kind = 'plan' AND orders.amount_cents > 0 THEN 1 ELSE 0 END) AS compensatable_count",
				models.OrderStatusPaid,
			).
			Group("orders.status, orders.kind, orders.provider").
			Scan(&dst)
	})
}

func TestT06AdminOrders980PaidSummaryAcrossPages(t *testing.T) {
	db := httpTestDB(t)
	root := t06SeedUserWithPerms(t, db, "root-980@example.test", models.UserRoleAdmin, true, nil)
	buyer := t06SeedUserWithPerms(t, db, "buyer-980@example.test", models.UserRoleUser, false, nil)
	plan := models.Plan{Code: "pro", Name: "Pro", SortOrder: 1, IsActive: true, Listed: true, PriceMonthlyCents: 2990, QuotaJSON: `{}`}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}

	baseTime := time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC)
	orders := make([]models.Order, 0, 1000)
	for i := 0; i < 980; i++ {
		ts := baseTime.Add(time.Duration(i) * time.Second)
		orders = append(orders, models.Order{
			OrderNo:     fmt.Sprintf("JM-PAID-%04d", i+1),
			UserID:      buyer.ID,
			PlanID:      plan.ID,
			Duration:    models.OrderDurationMonthly,
			AmountCents: 2990,
			Status:      models.OrderStatusPaid,
			Provider:    models.PaymentProviderEpay,
			Kind:        "plan",
			ExpireAt:    ts.Add(time.Hour),
			CreatedAt:   ts,
			UpdatedAt:   ts,
		})
	}
	for i := 0; i < 12; i++ {
		ts := baseTime.Add(time.Duration(1000+i) * time.Second)
		orders = append(orders, models.Order{
			OrderNo:     fmt.Sprintf("JM-MR-%04d", i+1),
			UserID:      buyer.ID,
			PlanID:      plan.ID,
			Duration:    models.OrderDurationMonthly,
			AmountCents: 2990,
			Status:      models.OrderStatusManualReview,
			Provider:    models.PaymentProviderManual,
			Kind:        "plan",
			ExpireAt:    ts.Add(time.Hour),
			CreatedAt:   ts,
			UpdatedAt:   ts,
		})
	}
	for i := 0; i < 8; i++ {
		ts := baseTime.Add(time.Duration(2000+i) * time.Second)
		orders = append(orders, models.Order{
			OrderNo:     fmt.Sprintf("JM-PEND-%04d", i+1),
			UserID:      buyer.ID,
			PlanID:      plan.ID,
			Duration:    models.OrderDurationMonthly,
			AmountCents: 2990,
			Status:      models.OrderStatusPending,
			Provider:    models.PaymentProviderEpay,
			Kind:        "plan",
			ExpireAt:    ts.Add(time.Hour),
			CreatedAt:   ts,
			UpdatedAt:   ts,
		})
	}
	if err := db.CreateInBatches(&orders, 200).Error; err != nil {
		t.Fatal(err)
	}

	_, router := t06TestRouter(t, db)
	headers := t06Login(t, router, root.Email)

	wantPaidSummary := map[string]int64{
		"total":                        980,
		models.OrderStatusPaid:         980,
		models.OrderStatusManualReview: 0,
		models.OrderStatusPending:      0,
		models.OrderStatusExpired:      0,
		models.OrderStatusCancelled:    0,
	}

	for _, tc := range []struct {
		page    int
		wantLen int
	}{
		{1, 50},
		{2, 50},
		{20, 30},
	} {
		path := fmt.Sprintf("/api/admin/orders?status=paid&per_page=50&page=%d", tc.page)
		res := perform(router, http.MethodGet, path, nil, headers)
		if res.Code != http.StatusOK {
			t.Fatalf("GET %s = %d: %s", path, res.Code, res.Body.String())
		}
		data := decodeT06OrderPage(t, res.Body.Bytes())
		if data.Total != 980 || data.TotalPages != 20 || data.Page != tc.page || len(data.Items) != tc.wantLen {
			t.Fatalf("page=%d got total=%d total_pages=%d page=%d len=%d", tc.page, data.Total, data.TotalPages, data.Page, len(data.Items))
		}
		if !reflect.DeepEqual(data.Summary, wantPaidSummary) {
			t.Fatalf("page=%d summary=%v, want %v", tc.page, data.Summary, wantPaidSummary)
		}
		if data.EligibleCounts["manual_review"] != 0 || data.EligibleCounts["compensatable"] != 980 {
			t.Fatalf("page=%d eligible_counts=%v, want manual_review=0 compensatable=980", tc.page, data.EligibleCounts)
		}
	}
}

func TestT06AdminQuotaAlerts501SamplesSortFilterAndCompatGuards(t *testing.T) {
	db := httpTestDB(t)
	root := t06SeedUserWithPerms(t, db, "root-alerts@example.test", models.UserRoleAdmin, true, nil)
	overviewAdmin := t06SeedUserWithPerms(t, db, "overview-alerts@example.test", models.UserRoleAdmin, false, models.AdminPermissions{models.AdminOverview})
	ordersAdmin := t06SeedUserWithPerms(t, db, "orders-alerts@example.test", models.UserRoleAdmin, false, models.AdminPermissions{models.AdminOrders})
	exportsAdmin := t06SeedUserWithPerms(t, db, "exports-alerts@example.test", models.UserRoleAdmin, false, models.AdminPermissions{models.AdminExports})
	normalUser := t06SeedUserWithPerms(t, db, "normal-alerts@example.test", models.UserRoleUser, false, nil)

	quotaSeedPlan(t, db, models.PlanCodeFree, `{"domain_mailbox_daily":10}`)
	todayStart, _ := localday.SystemLocal().DayBounds(time.Now())
	today := localday.SystemLocal().DayKey(todayStart)
	baseUsedAt := todayStart

	// 造 501 条实时额度告警：260 条 user + 241 条 api_key，涵盖 critical/warning、不同占比、含 nil 的 last_used_at，以及末页唯一目标。
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	users := make([]models.User, 0, 260)
	for i := 0; i < 260; i++ {
		usedToday := int64(8) // 80% warning
		if i%2 == 0 {
			usedToday = 10 + int64(i%5) // >=100% critical
		}
		var lastUsed *time.Time
		if i%5 != 0 {
			ts := baseUsedAt.Add(time.Duration(i) * time.Minute)
			lastUsed = &ts
		}
		email := fmt.Sprintf("quota-user-%03d@example.test", i+1)
		if i == 259 {
			// 末页唯一目标（warning 80%，label 字母序靠后）。
			usedToday = 8
			email = "zzz-tail-user-needle@example.test"
			lastUsed = nil
		}
		users = append(users, models.User{
			Email:              email,
			PasswordHash:       hash,
			Role:               models.UserRoleUser,
			Enabled:            true,
			EmailVerified:      true,
			DomainMailboxToday: usedToday,
			DomainMailboxDate:  today,
			TotalLimit:         0,
			TotalUsed:          usedToday,
			LastUsedAt:         lastUsed,
		})
	}
	if err := db.CreateInBatches(&users, 100).Error; err != nil {
		t.Fatal(err)
	}

	keys := make([]models.APIKey, 0, 241)
	for i := 0; i < 241; i++ {
		dailyLimit := int64(100)
		usedToday := int64(85) // warning
		totalLimit := int64(0)
		totalUsed := usedToday * 2
		if i%3 == 0 {
			usedToday = 100 + int64(i%20) // critical
			totalUsed = usedToday * 2
		}
		var lastUsed *time.Time
		if i%7 != 0 {
			ts := baseUsedAt.Add(time.Duration(300+i) * time.Minute)
			lastUsed = &ts
		} else if i != 0 {
			// T08 跨日归零修复后，last_used_at 为空的 API Key 不计入当日日额度告警，改由总配额维持相同占比与 nil 时间样本。
			totalLimit = 100
			totalUsed = usedToday
		}
		ownerID := users[i%len(users)].ID
		name := fmt.Sprintf("quota-key-%03d", i+1)
		switch i {
		case 0:
			// 首条 API Key（ID=1）设为总配额触发的最高占比（250% total_exceeded），覆盖日/总双维占比与前导零守护。
			dailyLimit = 0
			usedToday = 0
			totalLimit = 100
			totalUsed = 250
		case 1:
			// 日配额 80% 但总配额 95%，验证 max(日占比, 总占比) 取较大值 95%。
			dailyLimit = 10
			usedToday = 8
			totalLimit = 100
			totalUsed = 95
		case 240:
			name = "zzz-tail-key-needle"
			dailyLimit = 0
			usedToday = 0
			totalLimit = 100
			totalUsed = 80
			lastUsed = nil
			ownerID = normalUser.ID
		}
		keys = append(keys, models.APIKey{
			Name:       name,
			KeyHash:    fmt.Sprintf("t06-key-hash-%04d", i+1),
			KeyPrefix:  "key-jm",
			OwnerID:    &ownerID,
			Enabled:    true,
			DailyLimit: dailyLimit,
			UsedToday:  usedToday,
			TotalLimit: totalLimit,
			TotalUsed:  totalUsed,
			LastUsedAt: lastUsed,
		})
	}
	if err := db.CreateInBatches(&keys, 100).Error; err != nil {
		t.Fatal(err)
	}

	_, router := t06TestRouter(t, db)
	rootHeaders := t06Login(t, router, root.Email)
	overviewHeaders := t06Login(t, router, overviewAdmin.Email)
	ordersHeaders := t06Login(t, router, ordersAdmin.Email)
	exportsHeaders := t06Login(t, router, exportsAdmin.Email)
	normalHeaders := t06Login(t, router, normalUser.Email)

	// 1) 50 / 200 / 500 三档分页首页条数与全页拼接复合键 (kind, id) 序列 100% 一致。
	collectAlertKeys := func(perPage int, extraQuery string) ([]string, map[string]int64) {
		t.Helper()
		var seq []string
		seen := make(map[string]bool, 501)
		var firstSummary map[string]int64
		totalPages := 1
		for page := 1; page <= totalPages; page++ {
			path := fmt.Sprintf("/api/admin/quota-alerts?page=%d&per_page=%d%s", page, perPage, extraQuery)
			res := perform(router, http.MethodGet, path, nil, overviewHeaders)
			if res.Code != http.StatusOK {
				t.Fatalf("GET %s = %d: %s", path, res.Code, res.Body.String())
			}
			data := decodeQuotaAlertEnvelope(t, res.Body.Bytes())
			if page == 1 {
				totalPages = data.TotalPages
				firstSummary = data.Summary
				if extraQuery == "" && len(data.Items) != perPage {
					t.Fatalf("per_page=%d page=1 len=%d, want %d", perPage, len(data.Items), perPage)
				}
			} else if !reflect.DeepEqual(data.Summary, firstSummary) {
				t.Fatalf("summary drifted on page=%d: got=%v want=%v", page, data.Summary, firstSummary)
			}
			for _, it := range data.Items {
				ck := fmt.Sprintf("%s:%d", it.Kind, it.ID)
				if seen[ck] {
					t.Fatalf("duplicate alert key %s across pages", ck)
				}
				seen[ck] = true
				seq = append(seq, ck)
			}
		}
		return seq, firstSummary
	}

	seq50, summary50 := collectAlertKeys(50, "")
	seq200, summary200 := collectAlertKeys(200, "")
	seq500, summary500 := collectAlertKeys(500, "")
	if len(seq50) != 501 {
		t.Fatalf("total alerts = %d, want 501", len(seq50))
	}
	if !slices.Equal(seq50, seq200) || !slices.Equal(seq50, seq500) {
		t.Fatalf("quota alerts composite key sequence diverged across 50/200/500 page sizes")
	}
	if !reflect.DeepEqual(summary50, summary200) || !reflect.DeepEqual(summary50, summary500) {
		t.Fatalf("quota alerts summary diverged across page sizes")
	}
	if summary50["total"] != 501 || summary50["user"] != 260 || summary50["api_key"] != 241 || summary50["critical"]+summary50["warning"] != 501 {
		t.Fatalf("unexpected alerts summary: %v", summary50)
	}

	// 2) 严禁时间过滤：created_from 或 created_before 一律返回 400。
	for _, raw := range []string{
		"created_from=2026-05-01T00:00:00Z",
		"created_before=2026-05-02T00:00:00Z",
		"created_from=2026-05-01T00:00:00Z&created_before=2026-05-02T00:00:00Z",
	} {
		res := perform(router, http.MethodGet, "/api/admin/quota-alerts?"+raw, nil, rootHeaders)
		if res.Code != http.StatusBadRequest {
			t.Fatalf("GET /api/admin/quota-alerts?%s = %d, want 400: %s", raw, res.Code, res.Body.String())
		}
		if !strings.Contains(res.Body.String(), "quota alerts do not support creation time filtering") {
			t.Fatalf("unexpected error body for %s: %s", raw, res.Body.String())
		}
	}

	// 3) 跨页排序（severity / usage / last-used / target 的 asc 与 desc）。
	// 3a. sort=target 默认升序，显式 desc 倒序。
	targetAscRes := perform(router, http.MethodGet, "/api/admin/quota-alerts?sort=target&per_page=5", nil, rootHeaders)
	if targetAscRes.Code != http.StatusOK {
		t.Fatalf("target default asc = %d: %s", targetAscRes.Code, targetAscRes.Body.String())
	}
	targetAsc := decodeQuotaAlertEnvelope(t, targetAscRes.Body.Bytes())
	if len(targetAsc.Items) != 5 || targetAsc.Items[0].Label != "quota-key-001" {
		t.Fatalf("sort=target default asc first item = %+v, want quota-key-001", targetAsc.Items[0])
	}
	targetDescRes := perform(router, http.MethodGet, "/api/admin/quota-alerts?sort=target&direction=desc&per_page=5", nil, rootHeaders)
	if targetDescRes.Code != http.StatusOK {
		t.Fatalf("target desc = %d: %s", targetDescRes.Code, targetDescRes.Body.String())
	}
	targetDesc := decodeQuotaAlertEnvelope(t, targetDescRes.Body.Bytes())
	if targetDesc.Items[0].Label != "zzz-tail-user-needle@example.test" {
		t.Fatalf("sort=target desc first item = %+v, want zzz-tail-user-needle@example.test", targetDesc.Items[0])
	}

	// 3b. sort=usage 降序与升序（独立用 big.Rat 计算期望比例，绝不调用生产比较函数自证）。
	independentUsageRatio := func(a adminQuotaAlert) *big.Rat {
		best := big.NewRat(0, 1)
		if a.DailyLimit > 0 {
			r := big.NewRat(max(a.UsedToday, 0), a.DailyLimit)
			if r.Cmp(best) > 0 {
				best = r
			}
		}
		if a.TotalLimit > 0 {
			r := big.NewRat(max(a.TotalUsed, 0), a.TotalLimit)
			if r.Cmp(best) > 0 {
				best = r
			}
		}
		return best
	}

	usageDescRes := perform(router, http.MethodGet, "/api/admin/quota-alerts?sort=usage&direction=desc&per_page=50", nil, rootHeaders)
	if usageDescRes.Code != http.StatusOK {
		t.Fatalf("usage desc = %d: %s", usageDescRes.Code, usageDescRes.Body.String())
	}
	usageDesc := decodeQuotaAlertEnvelope(t, usageDescRes.Body.Bytes())
	if usageDesc.Items[0].Label != "quota-key-001" || usageDesc.Items[0].Reason != "total_exceeded" || independentUsageRatio(usageDesc.Items[0]).Cmp(big.NewRat(250, 100)) != 0 {
		t.Fatalf("sort=usage desc first item = %+v, want 250%% total_exceeded quota-key-001", usageDesc.Items[0])
	}
	for i := 1; i < len(usageDesc.Items); i++ {
		if independentUsageRatio(usageDesc.Items[i-1]).Cmp(independentUsageRatio(usageDesc.Items[i])) < 0 {
			t.Fatalf("sort=usage desc violated at %d: %+v before %+v", i, usageDesc.Items[i-1], usageDesc.Items[i])
		}
	}
	usageAscRes := perform(router, http.MethodGet, "/api/admin/quota-alerts?sort=usage&direction=asc&per_page=50", nil, rootHeaders)
	if usageAscRes.Code != http.StatusOK {
		t.Fatalf("usage asc = %d: %s", usageAscRes.Code, usageAscRes.Body.String())
	}
	usageAsc := decodeQuotaAlertEnvelope(t, usageAscRes.Body.Bytes())
	if independentUsageRatio(usageAsc.Items[0]).Cmp(big.NewRat(80, 100)) != 0 {
		t.Fatalf("sort=usage asc first item ratio = %v, want 80%% (%+v)", independentUsageRatio(usageAsc.Items[0]), usageAsc.Items[0])
	}
	for i := 1; i < len(usageAsc.Items); i++ {
		if independentUsageRatio(usageAsc.Items[i-1]).Cmp(independentUsageRatio(usageAsc.Items[i])) > 0 {
			t.Fatalf("sort=usage asc violated at %d: %+v before %+v", i, usageAsc.Items[i-1], usageAsc.Items[i])
		}
	}
	// 验证日占比 80% 但总占比 95% 的 quota-key-002 按 max(日, 总)=95% 排在普通 85% warning 之前。
	warnDescRes := perform(router, http.MethodGet, "/api/admin/quota-alerts?severity=warning&sort=usage&direction=desc&per_page=10", nil, rootHeaders)
	if warnDescRes.Code != http.StatusOK {
		t.Fatalf("warning usage desc = %d: %s", warnDescRes.Code, warnDescRes.Body.String())
	}
	warnDesc := decodeQuotaAlertEnvelope(t, warnDescRes.Body.Bytes())
	if warnDesc.Items[0].Label != "quota-key-002" || warnDesc.Items[0].Reason != "total_warning" {
		t.Fatalf("warning sort=usage desc first = %+v, want 95%% total_warning quota-key-002", warnDesc.Items[0])
	}

	// 3c. sort=last-used（nil 视为最旧 0：asc 时 nil 在最前，desc 时最新时间在最前且 nil 在末页）。
	lastUsedAscRes := perform(router, http.MethodGet, "/api/admin/quota-alerts?sort=last-used&direction=asc&per_page=50", nil, rootHeaders)
	if lastUsedAscRes.Code != http.StatusOK {
		t.Fatalf("last-used asc = %d: %s", lastUsedAscRes.Code, lastUsedAscRes.Body.String())
	}
	lastUsedAsc := decodeQuotaAlertEnvelope(t, lastUsedAscRes.Body.Bytes())
	if lastUsedAsc.Items[0].LastUsedAt != nil {
		t.Fatalf("sort=last-used asc should place nil first, got %+v", lastUsedAsc.Items[0])
	}
	lastUsedDescRes := perform(router, http.MethodGet, "/api/admin/quota-alerts?sort=last-used&direction=desc&per_page=50", nil, rootHeaders)
	if lastUsedDescRes.Code != http.StatusOK {
		t.Fatalf("last-used desc = %d: %s", lastUsedDescRes.Code, lastUsedDescRes.Body.String())
	}
	lastUsedDesc := decodeQuotaAlertEnvelope(t, lastUsedDescRes.Body.Bytes())
	if lastUsedDesc.Items[0].LastUsedAt == nil {
		t.Fatalf("sort=last-used desc should place newest non-nil first, got %+v", lastUsedDesc.Items[0])
	}

	// 3d. sort=severity asc 将 warning 排在 critical 前。
	sevAscRes := perform(router, http.MethodGet, "/api/admin/quota-alerts?sort=severity&direction=asc&per_page=10", nil, rootHeaders)
	if sevAscRes.Code != http.StatusOK {
		t.Fatalf("severity asc = %d: %s", sevAscRes.Code, sevAscRes.Body.String())
	}
	sevAsc := decodeQuotaAlertEnvelope(t, sevAscRes.Body.Bytes())
	if sevAsc.Items[0].Severity != "warning" {
		t.Fatalf("sort=severity asc first item = %+v, want warning", sevAsc.Items[0])
	}

	// 4) 全集搜索与筛选（第 1 页命中末页目标，按 label / owner / exact ID），翻页 summary 不变。
	tailKey := keys[len(keys)-1]
	for _, q := range []string{"zzz-tail-key-needle", normalUser.Email, fmt.Sprintf("%d", tailKey.ID)} {
		res := perform(router, http.MethodGet, "/api/admin/quota-alerts?kind=api_key&severity=warning&q="+url.QueryEscape(q), nil, rootHeaders)
		if res.Code != http.StatusOK {
			t.Fatalf("search alert q=%s = %d: %s", q, res.Code, res.Body.String())
		}
		data := decodeQuotaAlertEnvelope(t, res.Body.Bytes())
		if !slices.ContainsFunc(data.Items, func(a adminQuotaAlert) bool { return a.Kind == "api_key" && a.ID == tailKey.ID }) {
			t.Fatalf("search alert q=%s missed tail key %d: %+v", q, tailKey.ID, data.Items)
		}
	}
	// 筛选 kind=api_key 跨页翻页 summary 一致。
	p1Res := perform(router, http.MethodGet, "/api/admin/quota-alerts?kind=api_key&per_page=50&page=1", nil, rootHeaders)
	if p1Res.Code != http.StatusOK {
		t.Fatalf("kind=api_key p1 = %d: %s", p1Res.Code, p1Res.Body.String())
	}
	p2Res := perform(router, http.MethodGet, "/api/admin/quota-alerts?kind=api_key&per_page=50&page=2", nil, rootHeaders)
	if p2Res.Code != http.StatusOK {
		t.Fatalf("kind=api_key p2 = %d: %s", p2Res.Code, p2Res.Body.String())
	}
	p1 := decodeQuotaAlertEnvelope(t, p1Res.Body.Bytes())
	p2 := decodeQuotaAlertEnvelope(t, p2Res.Body.Bytes())
	if p1.Total != 241 || !reflect.DeepEqual(p1.Summary, p2.Summary) || p1.Summary["user"] != 0 || p1.Summary["api_key"] != 241 {
		t.Fatalf("kind=api_key summary mismatch across pages: p1=%v p2=%v", p1.Summary, p2.Summary)
	}

	// 4b) 边界搜索值回归：超 int64 大整数与负数安全 200；前导零 "0001" 不误命中 ID=1 的 key。
	for _, q := range []string{"9223372036854775808", "-1"} {
		res := perform(router, http.MethodGet, "/api/admin/quota-alerts?q="+url.QueryEscape(q), nil, rootHeaders)
		if res.Code != http.StatusOK {
			t.Fatalf("quota-alerts q=%s = %d, want 200: %s", q, res.Code, res.Body.String())
		}
	}
	lzRes := perform(router, http.MethodGet, "/api/admin/quota-alerts?q=0001", nil, rootHeaders)
	if lzRes.Code != http.StatusOK {
		t.Fatalf("quota-alerts q=0001 = %d, want 200: %s", lzRes.Code, lzRes.Body.String())
	}
	lzData := decodeQuotaAlertEnvelope(t, lzRes.Body.Bytes())
	for _, it := range lzData.Items {
		if it.Kind == "api_key" && it.ID == keys[0].ID {
			t.Fatalf("quota-alerts q=0001 falsely matched api_key id=%d: %+v", keys[0].ID, it)
		}
	}

	// 5) 非法参数返回 400（含 NUL 字节与非法 UTF-8）。
	for _, raw := range []string{"per_page=501", "per_page=0", "page=0", "severity=urgent", "kind=domain", "sort=created_at", "direction=side", "q=" + strings.Repeat("x", 201), "q=%00", "q=%ff"} {
		res := perform(router, http.MethodGet, "/api/admin/quota-alerts?"+raw, nil, rootHeaders)
		if res.Code != http.StatusBadRequest {
			t.Errorf("GET /api/admin/quota-alerts?%s = %d, want 400", raw, res.Code)
		}
	}

	// 6) 越权隔离（orders 管理员、仅 exports 管理员、普通用户、匿名均返回 404）。
	for name, hdr := range map[string]map[string]string{
		"anonymous":    nil,
		"normal_user":  normalHeaders,
		"orders_only":  ordersHeaders,
		"exports_only": exportsHeaders,
	} {
		res := perform(router, http.MethodGet, "/api/admin/quota-alerts", nil, hdr)
		if res.Code != http.StatusNotFound {
			t.Fatalf("unauthorized %s on quota-alerts got %d, want 404", name, res.Code)
		}
	}

	// 7) 兼容守护：
	// 7a. 全局 parseLimit 绝对未放宽。
	if got := parseLimit("500", 10, 100); got != 100 {
		t.Fatalf("parseLimit(500, 10, 100) = %d, want 100 (must not relax globally)", got)
	}

	// 7b. 51 条远程连接批量导入仍严格返回 400 且零写入。
	batchConns := make([]map[string]any, models.RemoteBatchMaxItems+1)
	for i := range batchConns {
		batchConns[i] = map[string]any{
			"provider_kind": "gmail_imap",
			"address":       fmt.Sprintf("batch-%d@gmail.com", i),
			"secret":        "app-password-secret",
		}
	}
	batchConnRes := perform(router, http.MethodPost, "/api/remote-connections/batch?family=gmail", map[string]any{"connections": batchConns}, normalHeaders)
	if batchConnRes.Code != http.StatusBadRequest {
		t.Fatalf("51 remote batch create = %d, want 400: %s", batchConnRes.Code, batchConnRes.Body.String())
	}
	var connCount int64
	if err := db.Model(&models.RemoteConnection{}).Count(&connCount).Error; err != nil {
		t.Fatal(err)
	}
	if connCount != 0 {
		t.Fatalf("51 remote batch create wrote %d rows, want 0", connCount)
	}

	// 7c. 51 条远程连接批量删除仍严格返回 400 且不删除已有连接。
	existingConn := models.RemoteConnection{
		OwnerID:      normalUser.ID,
		ProviderKind: "gmail_imap",
		Address:      "keep-me@gmail.com",
		SecretCipher: "enc:dummy",
		Status:       "healthy",
	}
	if err := db.Create(&existingConn).Error; err != nil {
		t.Fatal(err)
	}
	delIDs := make([]uint, models.RemoteBulkMaxItems+1)
	delIDs[0] = existingConn.ID
	for i := 1; i < len(delIDs); i++ {
		delIDs[i] = uint(10000 + i)
	}
	bulkDelRes := perform(router, http.MethodPost, "/api/remote-connections/bulk-delete?family=gmail", map[string]any{"connection_ids": delIDs}, normalHeaders)
	if bulkDelRes.Code != http.StatusBadRequest {
		t.Fatalf("51 remote bulk delete = %d, want 400: %s", bulkDelRes.Code, bulkDelRes.Body.String())
	}
	if err := db.Model(&models.RemoteConnection{}).Where("id = ?", existingConn.ID).Count(&connCount).Error; err != nil {
		t.Fatal(err)
	}
	if connCount != 1 {
		t.Fatalf("51 remote bulk delete deleted existing row, remaining=%d", connCount)
	}

	// 7d. 51 条批量域名申请仍严格返回 400 且零写入。
	batchDomains := make([]map[string]any, domainBatchMaxItems+1)
	for i := range batchDomains {
		batchDomains[i] = map[string]any{"domain": fmt.Sprintf("guard-%d.example.test", i)}
	}
	batchDomRes := perform(router, http.MethodPost, "/api/domains/batch-request", map[string]any{"domains": batchDomains, "mode": "private"}, normalHeaders)
	if batchDomRes.Code != http.StatusBadRequest {
		t.Fatalf("51 batch domain request = %d, want 400: %s", batchDomRes.Code, batchDomRes.Body.String())
	}
	var domCount int64
	if err := db.Model(&models.Domain{}).Count(&domCount).Error; err != nil {
		t.Fatal(err)
	}
	if domCount != 0 {
		t.Fatalf("51 batch domain request wrote %d rows, want 0", domCount)
	}
}
