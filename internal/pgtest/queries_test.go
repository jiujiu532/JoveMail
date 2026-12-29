package pgtest

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"jovemail/internal/auth"
	appdb "jovemail/internal/db"
	httpapi "jovemail/internal/http"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/ratelimit"

	"gorm.io/gorm"
)

type pgOrderItem struct {
	ID              uint       `json:"id"`
	OrderNo         string     `json:"order_no"`
	UserID          uint       `json:"user_id"`
	UserEmail       string     `json:"user_email"`
	PlanID          uint       `json:"plan_id"`
	PlanName        string     `json:"plan_name"`
	AmountCents     int64      `json:"amount_cents"`
	Status          string     `json:"status"`
	Provider        string     `json:"provider"`
	ProviderTradeNo string     `json:"provider_trade_no"`
	Kind            string     `json:"kind"`
	CreatedAt       time.Time  `json:"created_at"`
	PaidAt          *time.Time `json:"paid_at"`
}

type pgOrderPage struct {
	Items          []pgOrderItem    `json:"items"`
	Page           int              `json:"page"`
	PerPage        int              `json:"per_page"`
	Total          int64            `json:"total"`
	TotalPages     int              `json:"total_pages"`
	Summary        map[string]int64 `json:"summary"`
	EligibleCounts map[string]int64 `json:"eligible_counts"`
}

type pgQuotaAlertItem struct {
	Kind       string     `json:"kind"`
	ID         uint       `json:"id"`
	Label      string     `json:"label"`
	Owner      string     `json:"owner,omitempty"`
	Severity   string     `json:"severity"`
	Reason     string     `json:"reason"`
	DailyLimit int64      `json:"daily_limit"`
	UsedToday  int64      `json:"used_today"`
	TotalLimit int64      `json:"total_limit"`
	TotalUsed  int64      `json:"total_used"`
	LastUsedAt *time.Time `json:"last_used_at,omitempty"`
}

type pgQuotaAlertPage struct {
	Items          []pgQuotaAlertItem `json:"items"`
	Page           int                `json:"page"`
	PerPage        int                `json:"per_page"`
	Total          int64              `json:"total"`
	TotalPages     int                `json:"total_pages"`
	Summary        map[string]int64   `json:"summary"`
	EligibleCounts map[string]int64   `json:"eligible_counts"`
}

func pgAdminGET(t *testing.T, h *httpapi.Handler, router http.Handler, token, path string) *httptest.ResponseRecorder {
	t.Helper()
	h.RateLimiter = ratelimit.New()
	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, path, nil)
	req.AddCookie(&http.Cookie{Name: "jovemail_session", Value: token})
	res := httptest.NewRecorder()
	router.ServeHTTP(res, req)
	return res
}

func pgAdminGETOK(t *testing.T, h *httpapi.Handler, router http.Handler, token, path string) *httptest.ResponseRecorder {
	t.Helper()
	res := pgAdminGET(t, h, router, token, path)
	if res.Code != http.StatusOK {
		t.Fatalf("GET %s = %d, want 200: %s", path, res.Code, res.Body.String())
	}
	return res
}

func decodePGOrderPage(t *testing.T, body []byte) pgOrderPage {
	t.Helper()
	var env struct {
		Success bool        `json:"success"`
		Data    pgOrderPage `json:"data"`
	}
	requirePG(t, json.Unmarshal(body, &env))
	if !env.Success {
		t.Fatalf("expected success=true, body=%s", string(body))
	}
	return env.Data
}

func decodePGQuotaAlertPage(t *testing.T, body []byte) pgQuotaAlertPage {
	t.Helper()
	var env struct {
		Success bool             `json:"success"`
		Data    pgQuotaAlertPage `json:"data"`
	}
	requirePG(t, json.Unmarshal(body, &env))
	if !env.Success {
		t.Fatalf("expected success=true, body=%s", string(body))
	}
	return env.Data
}

// TestPostgresAdminOrdersServerQueriesAndExplain 在真实 PostgreSQL 16 中验证
// 501 条订单样本的同秒亚秒半开区间、末页唯一搜索、50/200/500 全页拼接一致、
// 跨页 summary 零值一致，并执行真实 EXPLAIN (FORMAT TEXT) 计划检验。
func TestPostgresAdminOrdersServerQueriesAndExplain(t *testing.T) {
	db := openPostgres(t)

	root := models.User{
		Email:         "pg-root-orders@example.test",
		PasswordHash:  "x",
		Role:          models.UserRoleAdmin,
		IsRoot:        true,
		Enabled:       true,
		EmailVerified: true,
	}
	requirePG(t, db.Create(&root).Error)
	buyer := catalogUser(t, db, "pg-buyer@example.test")

	// 显式插入 ID=905 与 ID=9051 的用户（避开 0001..0491 单号段），验证 q=905 不误匹配 user_id=9051。
	userShortID := models.User{ID: 905, Email: "pg-uid-short@example.test", Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
	userLongID := models.User{ID: 9051, Email: "pg-tail-needle@example.test", Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
	requirePG(t, db.Create(&userShortID).Error)
	requirePG(t, db.Create(&userLongID).Error)
	requirePG(t, db.Exec("SELECT setval(pg_get_serial_sequence('users', 'id'), COALESCE((SELECT MAX(id) FROM users), 1))").Error)

	plan := models.Plan{Code: "pg_plus", Name: "PG Plus", SortOrder: 1, IsActive: true, Listed: true, PriceMonthlyCents: 1990, QuotaJSON: `{}`}
	requirePG(t, db.Create(&plan).Error)

	cst := time.FixedZone("CST", 8*3600)
	t0 := time.Date(2026, 5, 1, 12, 0, 0, 0, time.UTC)

	orders := make([]models.Order, 0, 501)
	// 1. 末页唯一目标（最早时间，绑定 userLongID）。
	orders = append(orders, models.Order{
		OrderNo:         "PG-TAIL-UNIQUE-999",
		UserID:          userLongID.ID,
		PlanID:          plan.ID,
		Duration:        models.OrderDurationYearly,
		AmountCents:     99900,
		Status:          models.OrderStatusManualReview,
		Provider:        models.PaymentProviderManual,
		ProviderTradeNo: "PG-TRD-TAIL-777",
		Kind:            "plan",
		ExpireAt:        t0.Add(24 * time.Hour),
		CreatedAt:       t0.Add(-48 * time.Hour),
		UpdatedAt:       t0.Add(-48 * time.Hour),
	})
	// 2. user_id=905 专属订单。
	orders = append(orders, models.Order{
		OrderNo:         "PG-USER-SHORT",
		UserID:          userShortID.ID,
		PlanID:          plan.ID,
		Duration:        models.OrderDurationMonthly,
		AmountCents:     1990,
		Status:          models.OrderStatusPending,
		Provider:        models.PaymentProviderEpay,
		ProviderTradeNo: "PG-TRD-SHORT",
		Kind:            "plan",
		ExpireAt:        t0.Add(24 * time.Hour),
		CreatedAt:       t0.Add(-47 * time.Hour),
		UpdatedAt:       t0.Add(-47 * time.Hour),
	})
	// 3. 通配符字面量与干扰项。
	orders = append(orders,
		models.Order{
			OrderNo:         `PG-WILD-100%_LIT\X`,
			UserID:          buyer.ID,
			PlanID:          plan.ID,
			Duration:        models.OrderDurationMonthly,
			AmountCents:     2500,
			Status:          models.OrderStatusPaid,
			Provider:        models.PaymentProviderEpay,
			ProviderTradeNo: `PG-TRD-50%_ESC\Y`,
			Kind:            "plan",
			ExpireAt:        t0.Add(24 * time.Hour),
			CreatedAt:       t0.Add(-46 * time.Hour),
			UpdatedAt:       t0.Add(-46 * time.Hour),
		},
		models.Order{
			OrderNo:         "PG-WILD-100XXLITAX",
			UserID:          buyer.ID,
			PlanID:          plan.ID,
			Duration:        models.OrderDurationMonthly,
			AmountCents:     2500,
			Status:          models.OrderStatusPaid,
			Provider:        models.PaymentProviderEpay,
			ProviderTradeNo: "PG-TRD-50XXESCAY",
			Kind:            "plan",
			ExpireAt:        t0.Add(24 * time.Hour),
			CreatedAt:       t0.Add(-45 * time.Hour),
			UpdatedAt:       t0.Add(-45 * time.Hour),
		},
	)
	// 4. 同秒亚秒边界（混合 +08:00 与 UTC）。
	for _, spec := range []struct {
		no string
		at time.Time
	}{
		{"PG-WIN-BEFORE-1MS", t0.Add(-time.Millisecond).In(cst)},
		{"PG-WIN-000MS", t0.In(cst)},
		{"PG-WIN-500MS", t0.Add(500 * time.Millisecond).UTC()},
		{"PG-WIN-999MS", t0.Add(999 * time.Millisecond).In(cst)},
		{"PG-WIN-999999US", t0.Add(999999 * time.Microsecond).In(cst)},
		{"PG-WIN-AFTER-1S", t0.Add(time.Second).UTC()},
	} {
		orders = append(orders, models.Order{
			OrderNo:         spec.no,
			UserID:          buyer.ID,
			PlanID:          plan.ID,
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
	// 5. 1 条零元已支付套餐单（绑定 user_id=1，用于同时验证 compensatable 排除零元单与 q=0001 不误命中 user_id=1）+ 490 条常规样本。
	if root.ID != 1 {
		t.Fatalf("expected root.ID=1 in PG test, got %d", root.ID)
	}
	orders = append(orders, models.Order{
		OrderNo:         "PG-ZERO-COMP-ROOTONE",
		UserID:          root.ID,
		PlanID:          plan.ID,
		Duration:        models.OrderDurationMonthly,
		AmountCents:     0,
		Status:          models.OrderStatusPaid,
		Provider:        models.PaymentProviderManual,
		ProviderTradeNo: "PG-TRD-ZERO-ROOTONE",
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
		ts := t0.Add(time.Duration(10+i/3)*time.Second + time.Duration((i%3)*250)*time.Millisecond)
		kind := "plan"
		planID := plan.ID
		dur := models.OrderDurationMonthly
		if i%3 == 0 {
			kind = "topup"
			planID = 0
			dur = ""
		}
		orders = append(orders, models.Order{
			OrderNo:         fmt.Sprintf("PG-BULK-%04d", i+1),
			UserID:          buyer.ID,
			PlanID:          planID,
			Duration:        dur,
			AmountCents:     int64(1000 + (i%50)*100),
			Status:          statuses[i%len(statuses)],
			Provider:        providers[i%len(providers)],
			ProviderTradeNo: fmt.Sprintf("PG-TRD-BULK-%04d", i+1),
			Kind:            kind,
			ExpireAt:        ts.Add(time.Hour),
			CreatedAt:       ts,
			UpdatedAt:       ts,
		})
	}
	requirePG(t, db.CreateInBatches(&orders, 100).Error)

	var wantCompensatable int64
	for _, ord := range orders {
		if ord.Status == models.OrderStatusPaid && ord.Kind == "plan" && ord.AmountCents > 0 {
			wantCompensatable++
		}
	}

	cal, calRow, calErr := appdb.ConfirmSiteCalendar(db, "UTC", nil, models.SiteCalendarSourceInstall, time.Date(2026, 4, 1, 0, 0, 0, 0, time.UTC))
	requirePG(t, calErr)
	h := &httpapi.Handler{DB: db, Sessions: auth.NewSessionService("", db), APIKeys: auth.APIKeyService{DB: db, Calendar: cal}}
	h.SetCalendarWithRecord(cal, calRow)
	token, err := h.Sessions.Create(root.ID, root.Role, time.Hour)
	requirePG(t, err)
	router := httpapi.NewRouter(h)

	// 1) 验证 50/200/500 首页精确条数与全页拼接一致。
	collectIDs := func(perPage int) []uint {
		t.Helper()
		var ids []uint
		seen := make(map[uint]bool, 501)
		totalPages := 1
		var firstSummary map[string]int64
		for page := 1; page <= totalPages; page++ {
			res := pgAdminGET(t, h, router, token, fmt.Sprintf("/api/admin/orders?page=%d&per_page=%d", page, perPage))
			if res.Code != http.StatusOK {
				t.Fatalf("per_page=%d page=%d status=%d body=%s", perPage, page, res.Code, res.Body.String())
			}
			data := decodePGOrderPage(t, res.Body.Bytes())
			if page == 1 {
				if len(data.Items) != perPage {
					t.Fatalf("per_page=%d page=1 len=%d, want %d", perPage, len(data.Items), perPage)
				}
				totalPages = data.TotalPages
				firstSummary = data.Summary
			} else if !reflect.DeepEqual(data.Summary, firstSummary) {
				t.Fatalf("summary drifted on page=%d: got=%v want=%v", page, data.Summary, firstSummary)
			}
			for _, it := range data.Items {
				if seen[it.ID] {
					t.Fatalf("duplicate order id %d (per_page=%d)", it.ID, perPage)
				}
				seen[it.ID] = true
				ids = append(ids, it.ID)
			}
		}
		if len(ids) != 501 {
			t.Fatalf("per_page=%d total ids=%d, want 501", perPage, len(ids))
		}
		return ids
	}

	ids50 := collectIDs(50)
	ids200 := collectIDs(200)
	ids500 := collectIDs(500)
	if !slices.Equal(ids50, ids200) || !slices.Equal(ids50, ids500) {
		t.Fatal("PG order ID sequences diverged across 50/200/500 page sizes")
	}

	// 2) 末页唯一搜索（单号/流水号/邮箱/精确 user_id）+ 通配符转义 + 数字非子串校验。
	for _, q := range []string{"pg-tail-unique-999", "pg-trd-tail-777", "PG-TAIL-NEEDLE@example.test", "9051"} {
		res := pgAdminGET(t, h, router, token, "/api/admin/orders?page=1&per_page=50&q="+url.QueryEscape(q))
		if res.Code != http.StatusOK {
			t.Fatalf("search %q status=%d body=%s", q, res.Code, res.Body.String())
		}
		data := decodePGOrderPage(t, res.Body.Bytes())
		if data.Total != 1 || len(data.Items) != 1 || data.Items[0].OrderNo != "PG-TAIL-UNIQUE-999" {
			t.Fatalf("search %q got total=%d items=%+v", q, data.Total, data.Items)
		}
	}
	resShort := decodePGOrderPage(t, pgAdminGETOK(t, h, router, token, "/api/admin/orders?q=905").Body.Bytes())
	if resShort.Total != 1 || len(resShort.Items) != 1 || resShort.Items[0].OrderNo != "PG-USER-SHORT" {
		t.Fatalf("PG q=905 got total=%d items=%+v, want solely PG-USER-SHORT", resShort.Total, resShort.Items)
	}
	resWild := decodePGOrderPage(t, pgAdminGETOK(t, h, router, token, "/api/admin/orders?q="+url.QueryEscape(`100%_lit\`)).Body.Bytes())
	if resWild.Total != 1 || resWild.Items[0].OrderNo != `PG-WILD-100%_LIT\X` {
		t.Fatalf("PG wildcard search mismatch: %+v", resWild.Items)
	}
	// 大整数不报 PG int8 500、前导零不误命中 user_id=1、NUL 字节返回 400、超 4 位年边界返回 400。
	resBig := decodePGOrderPage(t, pgAdminGETOK(t, h, router, token, "/api/admin/orders?q=9223372036854775808").Body.Bytes())
	if resBig.Total != 0 {
		t.Fatalf("PG q=MaxInt64+1 total=%d, want 0", resBig.Total)
	}
	resLeadZero := decodePGOrderPage(t, pgAdminGETOK(t, h, router, token, "/api/admin/orders?q=0001").Body.Bytes())
	for _, it := range resLeadZero.Items {
		if it.OrderNo == "PG-ZERO-COMP-ROOTONE" {
			t.Fatalf("PG q=0001 falsely matched user_id=1 order: %+v", it)
		}
	}
	for _, bad := range []string{"q=%00", "created_from=" + url.QueryEscape("9999-12-31T23:59:59-08:00")} {
		res := pgAdminGET(t, h, router, token, "/api/admin/orders?"+bad)
		if res.Code != http.StatusBadRequest {
			t.Fatalf("PG orders?%s = %d, want 400", bad, res.Code)
		}
	}

	// 3) 同秒半开区间边界 [t0, t0+1s)。
	winPath := fmt.Sprintf("/api/admin/orders?created_from=%s&created_before=%s&sort=created_at&direction=asc",
		url.QueryEscape("2026-05-01T12:00:00Z"), url.QueryEscape("2026-05-01T12:00:01Z"))
	winData := decodePGOrderPage(t, pgAdminGETOK(t, h, router, token, winPath).Body.Bytes())
	gotNos := make([]string, 0, len(winData.Items))
	for _, it := range winData.Items {
		gotNos = append(gotNos, it.OrderNo)
	}
	wantNos := []string{"PG-WIN-000MS", "PG-WIN-500MS", "PG-WIN-999MS", "PG-WIN-999999US"}
	if winData.Total != 4 || !slices.Equal(gotNos, wantNos) {
		t.Fatalf("PG window got total=%d nos=%v, want %v", winData.Total, gotNos, wantNos)
	}

	// 4) 筛选 status=paid 跨页 summary 零值键一致，且 compensatable 严格排除零元单。
	paidP1 := decodePGOrderPage(t, pgAdminGETOK(t, h, router, token, "/api/admin/orders?status=paid&per_page=50&page=1").Body.Bytes())
	paidP2 := decodePGOrderPage(t, pgAdminGETOK(t, h, router, token, "/api/admin/orders?status=paid&per_page=50&page=2").Body.Bytes())
	if !reflect.DeepEqual(paidP1.Summary, paidP2.Summary) {
		t.Fatalf("PG paid summary drifted across pages: p1=%v p2=%v", paidP1.Summary, paidP2.Summary)
	}
	if paidP1.Summary["total"] != paidP1.Total || paidP1.Summary[models.OrderStatusPaid] != paidP1.Total {
		t.Fatalf("PG paid summary mismatch: total=%d summary=%v", paidP1.Total, paidP1.Summary)
	}
	if paidP1.EligibleCounts["compensatable"] != wantCompensatable {
		t.Fatalf("PG compensatable = %d, want %d (must exclude amount_cents=0)", paidP1.EligibleCounts["compensatable"], wantCompensatable)
	}
	for _, zeroKey := range []string{models.OrderStatusManualReview, models.OrderStatusPending, models.OrderStatusExpired, models.OrderStatusCancelled} {
		if paidP1.Summary[zeroKey] != 0 {
			t.Fatalf("PG paid summary[%q] = %d, want 0", zeroKey, paidP1.Summary[zeroKey])
		}
	}

	// 4b) kind / provider 筛选与非默认排序（amount_cents / status / order_no）。
	topupData := decodePGOrderPage(t, pgAdminGETOK(t, h, router, token, "/api/admin/orders?kind=topup&provider=epusdt&per_page=200").Body.Bytes())
	if topupData.Total == 0 || topupData.EligibleCounts["compensatable"] != 0 {
		t.Fatalf("PG topup+epusdt unexpected: total=%d eligible=%v", topupData.Total, topupData.EligibleCounts)
	}
	for _, it := range topupData.Items {
		if it.Kind != "topup" || it.Provider != models.PaymentProviderEpusdt {
			t.Fatalf("PG topup+epusdt leaked item: %+v", it)
		}
	}
	amtAsc := decodePGOrderPage(t, pgAdminGETOK(t, h, router, token, "/api/admin/orders?sort=amount_cents&direction=asc&per_page=50").Body.Bytes())
	if amtAsc.Items[0].AmountCents != 0 || amtAsc.Items[0].OrderNo != "PG-ZERO-COMP-ROOTONE" {
		t.Fatalf("PG sort=amount_cents asc first=%+v, want zero-cent order", amtAsc.Items[0])
	}
	statusAsc := decodePGOrderPage(t, pgAdminGETOK(t, h, router, token, "/api/admin/orders?sort=status&direction=asc&per_page=50").Body.Bytes())
	for i := 1; i < len(statusAsc.Items); i++ {
		if statusAsc.Items[i-1].Status > statusAsc.Items[i].Status {
			t.Fatalf("PG sort=status asc violated at %d", i)
		}
	}
	orderNoAsc := decodePGOrderPage(t, pgAdminGETOK(t, h, router, token, "/api/admin/orders?sort=order_no&direction=asc&per_page=50").Body.Bytes())
	for i := 1; i < len(orderNoAsc.Items); i++ {
		if orderNoAsc.Items[i-1].OrderNo > orderNoAsc.Items[i].OrderNo {
			t.Fatalf("PG sort=order_no asc violated at %d", i)
		}
	}

	// 5) 捕获真实订单分页主查询与 GROUP BY 聚合查询，执行 PostgreSQL 16 EXPLAIN (FORMAT TEXT)。
	type capturedSQL struct {
		sql  string
		vars []any
	}
	var captured []capturedSQL
	const cbQueryName = "pgtest:t06_capture_explain_query"
	const cbRowName = "pgtest:t06_capture_explain_row"
	captureCallback := func(tx *gorm.DB) {
		sqlText := strings.TrimSpace(tx.Statement.SQL.String())
		if strings.Contains(sqlText, `FROM "orders"`) || strings.Contains(sqlText, "FROM orders") {
			varsCopy := append([]any(nil), tx.Statement.Vars...)
			captured = append(captured, capturedSQL{sql: sqlText, vars: varsCopy})
		}
	}
	requirePG(t, db.Callback().Query().After("gorm:query").Register(cbQueryName, captureCallback))
	requirePG(t, db.Callback().Row().After("gorm:row").Register(cbRowName, captureCallback))
	t.Cleanup(func() {
		_ = db.Callback().Query().Remove(cbQueryName)
		_ = db.Callback().Row().Remove(cbRowName)
	})

	explainPath := fmt.Sprintf("/api/admin/orders?status=paid&q=pg-win&created_from=%s&created_before=%s&per_page=50&page=1",
		url.QueryEscape("2026-05-01T12:00:00Z"), url.QueryEscape("2026-05-01T12:00:01Z"))
	explainRes := pgAdminGET(t, h, router, token, explainPath)
	if explainRes.Code != http.StatusOK {
		t.Fatalf("explain target query status=%d body=%s", explainRes.Code, explainRes.Body.String())
	}
	requirePG(t, db.Callback().Query().Remove(cbQueryName))
	requirePG(t, db.Callback().Row().Remove(cbRowName))

	var groupQuery, pageQuery *capturedSQL
	for i := range captured {
		upper := strings.ToUpper(captured[i].sql)
		if strings.Contains(upper, "GROUP BY") {
			groupQuery = &captured[i]
		} else if strings.Contains(upper, "ORDER BY") && strings.Contains(upper, "LIMIT") {
			pageQuery = &captured[i]
		}
	}
	if groupQuery == nil || pageQuery == nil {
		t.Fatalf("failed to capture both orders queries for EXPLAIN: captured=%d (%+v)", len(captured), captured)
	}

	sqlDB, err := db.DB()
	requirePG(t, err)
	runExplain := func(label string, target *capturedSQL) {
		t.Helper()
		rows, err := sqlDB.QueryContext(t.Context(), "EXPLAIN (FORMAT TEXT) "+target.sql, target.vars...)
		requirePG(t, err)
		defer rows.Close()
		var planLines []string
		for rows.Next() {
			var line string
			requirePG(t, rows.Scan(&line))
			planLines = append(planLines, line)
		}
		requirePG(t, rows.Err())
		if len(planLines) == 0 {
			t.Fatalf("PostgreSQL EXPLAIN %s returned empty plan", label)
		}
		t.Logf("PostgreSQL 16 EXPLAIN (FORMAT TEXT) [%s]:\n  SQL: %s\n  PLAN:\n    %s", label, target.sql, strings.Join(planLines, "\n    "))
	}
	runExplain("admin_orders_summary_group_by", groupQuery)
	runExplain("admin_orders_page", pageQuery)
}

// TestPostgresAdminQuotaAlertsServerQueries 在真实 PostgreSQL 16 中验证额度告警
// 跨页过滤、排序、汇总一致、页码校正与拒绝时间参数。
func TestPostgresAdminQuotaAlertsServerQueries(t *testing.T) {
	db := openPostgres(t)

	root := models.User{
		Email:         "pg-root-alerts@example.test",
		PasswordHash:  "x",
		Role:          models.UserRoleAdmin,
		IsRoot:        true,
		Enabled:       true,
		EmailVerified: true,
	}
	requirePG(t, db.Create(&root).Error)
	var freePlan models.Plan
	requirePG(t, db.First(&freePlan, "code = ?", models.PlanCodeFree).Error)
	requirePG(t, db.Model(&freePlan).Update("quota_json", `{"domain_mailbox_daily":10}`).Error)
	freePlan.QuotaJSON = `{"domain_mailbox_daily":10}`
	_, _, benefitErr := quota.PublishPlanBenefitVersionIfChanged(db, &freePlan, 0, time.Now().UTC())
	requirePG(t, benefitErr)

	fixedNow := time.Date(2026, 5, 1, 18, 0, 0, 0, time.UTC)
	cal, calRow, calErr := appdb.ConfirmSiteCalendar(db, "UTC", nil, models.SiteCalendarSourceInstall, fixedNow)
	requirePG(t, calErr)
	today := cal.DayKey(fixedNow)
	baseUsedAt := time.Date(2026, 5, 1, 10, 0, 0, 0, time.UTC)

	users := make([]models.User, 0, 60)
	for i := 0; i < 60; i++ {
		used := int64(8)
		if i%2 == 0 {
			used = 10 + int64(i%4)
		}
		var lastUsed *time.Time
		if i%4 != 0 {
			ts := baseUsedAt.Add(time.Duration(i) * time.Minute)
			lastUsed = &ts
		}
		email := fmt.Sprintf("pg-alert-user-%03d@example.test", i+1)
		if i == 59 {
			email = "zzz-pg-tail-user@example.test"
			used = 8
			lastUsed = nil
		}
		users = append(users, models.User{
			Email:              email,
			PasswordHash:       "x",
			Role:               models.UserRoleUser,
			Enabled:            true,
			EmailVerified:      true,
			DomainMailboxToday: used,
			DomainMailboxDate:  today,
			TotalUsed:          used,
			LastUsedAt:         lastUsed,
		})
	}
	requirePG(t, db.CreateInBatches(&users, 50).Error)

	keys := make([]models.APIKey, 0, 60)
	for i := 0; i < 60; i++ {
		dailyLimit := int64(100)
		used := int64(85)
		totalLimit := int64(0)
		totalUsed := used * 2
		if i%3 == 0 {
			used = 105
			totalUsed = used * 2
		}
		if i == 0 {
			// 总配额触发 250% total_exceeded（同时覆盖 TotalLimit > 0 与前导零 q=0001 守护）。
			dailyLimit = 0
			used = 0
			totalLimit = 100
			totalUsed = 250
		}
		var lastUsed *time.Time
		if i%5 != 0 {
			ts := baseUsedAt.Add(time.Duration(100+i) * time.Minute)
			lastUsed = &ts
		} else if i != 0 {
			// T08 跨日归零修复后，last_used_at 为空的 API Key 不计入当日日额度告警，改由总配额维持相同占比与 nil 时间样本。
			totalLimit = 100
			totalUsed = used
		}
		ownerID := users[i%len(users)].ID
		keys = append(keys, models.APIKey{
			Name:       fmt.Sprintf("pg-alert-key-%03d", i+1),
			KeyHash:    fmt.Sprintf("pg-alert-hash-%03d", i+1),
			KeyPrefix:  "key-jm",
			OwnerID:    &ownerID,
			Enabled:    true,
			DailyLimit: dailyLimit,
			UsedToday:  used,
			TotalLimit: totalLimit,
			TotalUsed:  totalUsed,
			LastUsedAt: lastUsed,
		})
	}
	requirePG(t, db.CreateInBatches(&keys, 50).Error)

	h := &httpapi.Handler{
		DB:       db,
		Sessions: auth.NewSessionService("", db),
		APIKeys:  auth.APIKeyService{DB: db, Calendar: cal, Clock: localday.NewFixedClock(fixedNow)},
		Clock:    localday.NewFixedClock(fixedNow),
	}
	h.SetCalendarWithRecord(cal, calRow)
	token, err := h.Sessions.Create(root.ID, root.Role, time.Hour)
	requirePG(t, err)
	router := httpapi.NewRouter(h)

	// 1) 拒绝任何时间过滤参数与非法控制字符。
	for _, raw := range []string{"created_from=2026-05-01T00:00:00Z", "created_before=2026-05-02T00:00:00Z", "q=%00"} {
		res := pgAdminGET(t, h, router, token, "/api/admin/quota-alerts?"+raw)
		if res.Code != http.StatusBadRequest {
			t.Fatalf("PG quota-alerts?%s = %d, want 400", raw, res.Code)
		}
	}

	// 2) 全集拼接与汇总跨页一致（per_page=50 vs per_page=200）。
	p1 := decodePGQuotaAlertPage(t, pgAdminGETOK(t, h, router, token, "/api/admin/quota-alerts?per_page=50&page=1").Body.Bytes())
	p2 := decodePGQuotaAlertPage(t, pgAdminGETOK(t, h, router, token, "/api/admin/quota-alerts?per_page=50&page=2").Body.Bytes())
	p3 := decodePGQuotaAlertPage(t, pgAdminGETOK(t, h, router, token, "/api/admin/quota-alerts?per_page=50&page=3").Body.Bytes())
	all200 := decodePGQuotaAlertPage(t, pgAdminGETOK(t, h, router, token, "/api/admin/quota-alerts?per_page=200&page=1").Body.Bytes())

	if p1.Total != 120 || p1.TotalPages != 3 || len(p1.Items) != 50 || len(p2.Items) != 50 || len(p3.Items) != 20 {
		t.Fatalf("PG alerts paging mismatch: total=%d pages=%d lens=(%d,%d,%d)", p1.Total, p1.TotalPages, len(p1.Items), len(p2.Items), len(p3.Items))
	}
	if !reflect.DeepEqual(p1.Summary, p2.Summary) || !reflect.DeepEqual(p1.Summary, all200.Summary) {
		t.Fatalf("PG alerts summary drifted: p1=%v p2=%v all=%v", p1.Summary, p2.Summary, all200.Summary)
	}

	var keys50, keys200 []string
	for _, it := range append(append(slices.Clone(p1.Items), p2.Items...), p3.Items...) {
		keys50 = append(keys50, fmt.Sprintf("%s:%d", it.Kind, it.ID))
	}
	for _, it := range all200.Items {
		keys200 = append(keys200, fmt.Sprintf("%s:%d", it.Kind, it.ID))
	}
	if !slices.Equal(keys50, keys200) {
		t.Fatal("PG alerts sequence diverged between per_page=50 and per_page=200")
	}

	// 3) 跨页过滤与排序（含 TotalLimit > 0 占比排序、sort=target、sort=last-used、大整数与前导零搜索）。
	usageDesc := decodePGQuotaAlertPage(t, pgAdminGETOK(t, h, router, token, "/api/admin/quota-alerts?sort=usage&direction=desc&per_page=10").Body.Bytes())
	if usageDesc.Items[0].Label != "pg-alert-key-001" || usageDesc.Items[0].Reason != "total_exceeded" {
		t.Fatalf("PG sort=usage desc first = %+v, want pg-alert-key-001 total_exceeded", usageDesc.Items[0])
	}
	// zzz-pg-tail-user 同时是用户告警与 pg-alert-key-060 的 owner，因此不限 kind 应命中 2 条（1 user + 1 api_key），限定 kind=user 应命中 1 条。
	tailAll := decodePGQuotaAlertPage(t, pgAdminGETOK(t, h, router, token, "/api/admin/quota-alerts?q=zzz-pg-tail-user").Body.Bytes())
	if tailAll.Total != 2 || len(tailAll.Items) != 2 || tailAll.Summary["user"] != 1 || tailAll.Summary["api_key"] != 1 {
		t.Fatalf("PG alerts q search (all kinds) mismatch: %+v", tailAll)
	}
	tailUser := decodePGQuotaAlertPage(t, pgAdminGETOK(t, h, router, token, "/api/admin/quota-alerts?q=zzz-pg-tail-user&kind=user").Body.Bytes())
	if tailUser.Total != 1 || len(tailUser.Items) != 1 || tailUser.Items[0].Label != "zzz-pg-tail-user@example.test" {
		t.Fatalf("PG alerts q search (kind=user) mismatch: %+v", tailUser)
	}
	lastUsedAsc := decodePGQuotaAlertPage(t, pgAdminGETOK(t, h, router, token, "/api/admin/quota-alerts?sort=last-used&direction=asc&per_page=10").Body.Bytes())
	if lastUsedAsc.Items[0].LastUsedAt != nil {
		t.Fatalf("PG sort=last-used asc should place nil first, got %+v", lastUsedAsc.Items[0])
	}
	targetDesc := decodePGQuotaAlertPage(t, pgAdminGETOK(t, h, router, token, "/api/admin/quota-alerts?sort=target&direction=desc&per_page=5").Body.Bytes())
	if targetDesc.Items[0].Label != "zzz-pg-tail-user@example.test" {
		t.Fatalf("PG sort=target desc first = %+v", targetDesc.Items[0])
	}
	_ = decodePGQuotaAlertPage(t, pgAdminGETOK(t, h, router, token, "/api/admin/quota-alerts?q=9223372036854775808").Body.Bytes())
	lzAlerts := decodePGQuotaAlertPage(t, pgAdminGETOK(t, h, router, token, "/api/admin/quota-alerts?q=0001").Body.Bytes())
	for _, it := range lzAlerts.Items {
		if it.Kind == "api_key" && it.ID == keys[0].ID {
			t.Fatalf("PG quota-alerts q=0001 falsely matched api_key id=%d", keys[0].ID)
		}
	}

	// 4) 越界页钳位与零匹配。
	clamped := decodePGQuotaAlertPage(t, pgAdminGETOK(t, h, router, token, "/api/admin/quota-alerts?page=99&per_page=50").Body.Bytes())
	if clamped.Page != 3 || len(clamped.Items) != 20 {
		t.Fatalf("PG clamped alerts page=%d len=%d, want page=3 len=20", clamped.Page, len(clamped.Items))
	}
	empty := decodePGQuotaAlertPage(t, pgAdminGETOK(t, h, router, token, "/api/admin/quota-alerts?q=no-such-alert-xyz&page=5").Body.Bytes())
	if empty.Total != 0 || empty.Page != 1 || empty.TotalPages != 1 || len(empty.Items) != 0 || empty.Summary["total"] != 0 {
		t.Fatalf("PG empty alerts mismatch: %+v", empty)
	}
}
