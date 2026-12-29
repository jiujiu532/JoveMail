package pgtest

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/billing"
	"jovemail/internal/config"
	"jovemail/internal/db"
	httpapi "jovemail/internal/http"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/ratelimit"
	"jovemail/internal/secret"

	"gorm.io/gorm"
)

type pgT10Fixture struct {
	conn   *gorm.DB
	clock  *localday.FixedClock
	cal    *localday.Calendar
	calRow *models.SiteCalendar
	h      *httpapi.Handler
	root   models.User
}

func newPGT10Fixture(t *testing.T, start time.Time) *pgT10Fixture {
	t.Helper()
	conn := openPostgres(t)
	root := models.User{
		Email:         "pg-t10-root@example.test",
		PasswordHash:  "x",
		Role:          models.UserRoleAdmin,
		IsRoot:        true,
		Enabled:       true,
		EmailVerified: true,
	}
	requirePG(t, conn.Create(&root).Error)
	cal, calRow, err := db.ConfirmSiteCalendar(conn, "UTC", &root.ID, models.SiteCalendarSourceInstall, start)
	requirePG(t, err)
	_, err = db.EnsureBillingSettings(conn)
	requirePG(t, err)
	ciph, err := secret.New("pg-t10-secret-key-0123456789abcdef")
	requirePG(t, err)
	clock := localday.NewFixedClock(start)

	h := &httpapi.Handler{
		Config: config.Config{
			DevMode:             false,
			PublicBaseURL:       "https://mail.example.test",
			SessionSecret:       "pg-t10-session-secret",
			SecretEncryptionKey: "pg-t10-secret-key-0123456789abcdef",
			FrontendDist:        t.TempDir(),
		},
		DB:       conn,
		Sessions: auth.NewSessionService("pg-t10-session-secret", conn),
		APIKeys:  auth.APIKeyService{DB: conn, Calendar: cal},
		Secrets:  ciph,
		Clock:    clock,
	}
	h.SetCalendarWithRecord(cal, calRow)
	return &pgT10Fixture{
		conn:   conn,
		clock:  clock,
		cal:    cal,
		calRow: calRow,
		h:      h,
		root:   root,
	}
}

func (f *pgT10Fixture) sessionToken(t *testing.T, u models.User) string {
	t.Helper()
	tok, err := f.h.Sessions.Create(u.ID, u.Role, time.Hour)
	requirePG(t, err)
	return tok
}

func (f *pgT10Fixture) doNoFatal(ctx context.Context, token, method, path string, body any) (*httptest.ResponseRecorder, error) {
	var reader *bytes.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		reader = bytes.NewReader(raw)
	} else {
		reader = bytes.NewReader(nil)
	}
	req := httptest.NewRequestWithContext(ctx, method, path, reader)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	req.Header.Set(httpapi.ConsoleContractHeader, httpapi.ConsoleContractVersion)
	if token != "" {
		req.AddCookie(&http.Cookie{Name: "jovemail_session", Value: token})
	}
	clone := &httpapi.Handler{
		Config:      f.h.Config,
		DB:          f.h.DB,
		Sessions:    f.h.Sessions,
		APIKeys:     f.h.APIKeys,
		Secrets:     f.h.Secrets,
		Clock:       f.h.Clock,
		RateLimiter: ratelimit.New(),
	}
	clone.SetCalendarWithRecord(f.cal, f.calRow)
	rec := httptest.NewRecorder()
	httpapi.NewRouter(clone).ServeHTTP(rec, req)
	return rec, nil
}

func (f *pgT10Fixture) do(t *testing.T, token, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	rec, err := f.doNoFatal(t.Context(), token, method, path, body)
	requirePG(t, err)
	return rec
}

func TestPostgresT10PlanHistoryRestoreAndConcurrentEdit(t *testing.T) {
	now := time.Date(2026, 6, 15, 8, 0, 0, 0, time.UTC)
	f := newPGT10Fixture(t, now)
	rootTok := f.sessionToken(t, f.root)

	var plus models.Plan
	requirePG(t, f.conn.First(&plus, "code = ?", models.PlanCodePlus).Error)
	path := fmt.Sprintf("/api/admin/plans/%d", plus.ID)

	// 1. 双并发基于 expected_version=1 竞争编辑同一套餐 -> 严格 1×200 + 1×409 VERSION_CONFLICT。
	ctx := t.Context()
	start := make(chan struct{})
	recs := make([]*httptest.ResponseRecorder, 2)
	reqErrs := make([]error, 2)
	var wg sync.WaitGroup
	for i := range 2 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			recs[idx], reqErrs[idx] = f.doNoFatal(ctx, rootTok, http.MethodPatch, path, map[string]any{
				"expected_version":    1,
				"price_monthly_cents": 1200 + idx*100,
				"domain_free_monthly": 10 + idx*5,
			})
		}(i)
	}
	close(start)
	wg.Wait()
	for i, err := range reqErrs {
		if err != nil {
			t.Fatalf("concurrent plan patch worker %d failed: %v", i, err)
		}
	}

	okCount, conflictCount := 0, 0
	for _, rec := range recs {
		switch rec.Code {
		case http.StatusOK:
			okCount++
		case http.StatusConflict:
			conflictCount++
		default:
			t.Fatalf("unexpected concurrent plan patch status %d: %s", rec.Code, rec.Body.String())
		}
	}
	if okCount != 1 || conflictCount != 1 {
		t.Fatalf("concurrent plan edit ok=%d conflict=%d, want 1/1", okCount, conflictCount)
	}

	// 2. 读取单品历史 v1 并以当前基线 v2 恢复生成 v3（携带 benefit_version_no）。
	hist := f.do(t, rootTok, http.MethodGet, path+"/history", nil)
	if hist.Code != http.StatusOK {
		t.Fatalf("plan history = %d: %s", hist.Code, hist.Body.String())
	}
	var histEnv struct {
		Data struct {
			Items []struct {
				Version          int64 `json:"version"`
				BenefitVersionNo int64 `json:"benefit_version_no"`
			} `json:"items"`
		} `json:"data"`
	}
	requirePG(t, json.Unmarshal(hist.Body.Bytes(), &histEnv))
	if len(histEnv.Data.Items) != 2 || histEnv.Data.Items[0].Version != 2 || histEnv.Data.Items[0].BenefitVersionNo != 2 || histEnv.Data.Items[1].BenefitVersionNo != 1 {
		t.Fatalf("pg plan history unexpected: %+v", histEnv.Data.Items)
	}

	restore := f.do(t, rootTok, http.MethodPatch, path, map[string]any{
		"expected_version":      2,
		"restored_from_version": 1,
		"price_monthly_cents":   990,
		"domain_free_monthly":   0,
	})
	if restore.Code != http.StatusOK {
		t.Fatalf("restore plan v1->v3 = %d: %s", restore.Code, restore.Body.String())
	}
	histV3 := f.do(t, rootTok, http.MethodGet, path+"/history/3", nil)
	if histV3.Code != http.StatusOK || !strings.Contains(histV3.Body.String(), `"restored_from_version":1`) {
		t.Fatalf("plan history v3 = %d: %s", histV3.Code, histV3.Body.String())
	}
}

func TestPostgresT10BillingRulesVsPaymentSettingsParallelAndInFlightEpayGuard(t *testing.T) {
	now := time.Date(2026, 6, 16, 10, 0, 0, 0, time.UTC)
	f := newPGT10Fixture(t, now)
	rootTok := f.sessionToken(t, f.root)

	// 1. 并发同时保存 billing-rules 与 payment-settings -> 双方均 200 且互不覆盖。
	ctx := t.Context()
	start := make(chan struct{})
	var (
		rulesRec, payRec *httptest.ResponseRecorder
		rulesErr, payErr error
	)
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		<-start
		rulesRec, rulesErr = f.doNoFatal(ctx, rootTok, http.MethodPatch, "/api/admin/billing-rules", map[string]any{
			"expected_version": 1, "domain_unit_cents": 66, "topup_cents": 1200, "api_pack_cents": 100, "api_pack_calls": 50,
		})
	}()
	go func() {
		defer wg.Done()
		<-start
		payRec, payErr = f.doNoFatal(ctx, rootTok, http.MethodPatch, "/api/admin/payment-settings", map[string]any{
			"expected_version":  1,
			"epay_gateway_url":  "https://pg-epay.example.test",
			"epay_pid":          "pg-100",
			"epay_key":          "pg-epay-secret",
			"epay_channel":      models.EpayChannelAlipay,
			"manual_claim_note": "pg-note-v1",
		})
	}()
	close(start)
	wg.Wait()
	requirePG(t, rulesErr)
	requirePG(t, payErr)
	if rulesRec.Code != http.StatusOK || payRec.Code != http.StatusOK {
		t.Fatalf("parallel billing-rules=%d payment-settings=%d", rulesRec.Code, payRec.Code)
	}
	var settings models.SystemBillingSettings
	requirePG(t, f.conn.First(&settings, 1).Error)
	if settings.DomainUnitCents != 66 || settings.TopupCents != 1200 ||
		settings.APIPackCents != 100 || settings.APIPackCalls != 50 || settings.PricingRev != 2 ||
		settings.EpayGatewayURL != "https://pg-epay.example.test" ||
		settings.EpayPID != "pg-100" || strings.TrimSpace(settings.EpayKey) == "" ||
		settings.EpayChannel != models.EpayChannelAlipay ||
		settings.ManualClaimNote != "pg-note-v1" || settings.PaymentRev != 2 {
		t.Fatalf("parallel save overwrote settings fields: %+v", settings)
	}

	// 2. 在途易支付订单阻断 epay 配置修改（409 EPAY_IN_FLIGHT_ORDERS），仅改 manual_claim_note 放行。
	inFlight := models.Order{
		OrderNo: "PG-EPAY-INFLIGHT-1", UserID: f.root.ID, Kind: "topup", AmountCents: 1200,
		Status: models.OrderStatusPending, Provider: models.PaymentProviderEpay,
		ExpireAt: now.Add(30 * time.Minute), CreatedAt: now,
	}
	requirePG(t, f.conn.Create(&inFlight).Error)

	blocked := f.do(t, rootTok, http.MethodPatch, "/api/admin/payment-settings", map[string]any{
		"expected_version": 2, "epay_pid": "pg-200",
	})
	if blocked.Code != http.StatusConflict || !strings.Contains(blocked.Body.String(), httpapi.ErrorCodeEpayInFlightOrders) {
		t.Fatalf("expected 409 %s, got %d: %s", httpapi.ErrorCodeEpayInFlightOrders, blocked.Code, blocked.Body.String())
	}
	noteOK := f.do(t, rootTok, http.MethodPatch, "/api/admin/payment-settings", map[string]any{
		"expected_version": 2, "manual_claim_note": "pg-note-v2",
	})
	if noteOK.Code != http.StatusOK {
		t.Fatalf("manual_claim_note update blocked unexpectedly: %d %s", noteOK.Code, noteOK.Body.String())
	}

	// 3. 已退役的 /api/admin/billing-settings 在 PG16 同样返回 404。
	if retired := f.do(t, rootTok, http.MethodGet, "/api/admin/billing-settings", nil); retired.Code != http.StatusNotFound {
		t.Fatalf("retired billing-settings = %d, want 404", retired.Code)
	}
}

func TestPostgresT10Transactions501ExplainIndexAndPermissionIsolation(t *testing.T) {
	now := time.Date(2026, 6, 17, 12, 0, 0, 0, time.UTC)
	f := newPGT10Fixture(t, now)
	rootTok := f.sessionToken(t, f.root)

	ordersOnly := models.User{
		Email: "pg-orders-only@example.test", PasswordHash: "x", Role: models.UserRoleAdmin,
		AdminPermissions: models.AdminPermissions{models.AdminOrders}, Enabled: true, EmailVerified: true,
	}
	txOnly := models.User{
		Email: "pg-tx-only@example.test", PasswordHash: "x", Role: models.UserRoleAdmin,
		AdminPermissions: models.AdminPermissions{models.AdminTransactions}, Enabled: true, EmailVerified: true,
	}
	member := models.User{
		Email: "pg-tx-member@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true, EmailVerified: true,
	}
	requirePG(t, f.conn.Create(&ordersOnly).Error)
	requirePG(t, f.conn.Create(&txOnly).Error)
	requirePG(t, f.conn.Create(&member).Error)

	// 写入 501 条资金流水（300 条入账 +100、201 条出账 -50）以及 200 条 order_paid / api_call 噪声行。
	batch := make([]models.CreditLedger, 0, 701)
	for i := range 501 {
		ts := now.Add(time.Duration(i) * time.Second)
		if i < 300 {
			batch = append(batch, models.CreditLedger{
				UserID: member.ID, Reason: "topup", RefID: fmt.Sprintf("pg-in-%04d", i), DeltaCents: 100, CreatedAt: ts,
			})
		} else {
			batch = append(batch, models.CreditLedger{
				UserID: member.ID, Reason: "exchange", RefID: fmt.Sprintf("pg-out-%04d", i), DeltaCents: -50, DeltaCalls: 10, CreatedAt: ts,
			})
		}
	}
	for i := range 100 {
		batch = append(batch,
			models.CreditLedger{UserID: member.ID, Reason: models.CreditReasonOrderPaid, RefID: fmt.Sprintf("pg-op-%04d", i), DeltaCents: 990, CreatedAt: now},
			models.CreditLedger{UserID: member.ID, Reason: "api_call", RefID: fmt.Sprintf("pg-call-%04d", i), DeltaCents: 0, DeltaCalls: -1, CreatedAt: now},
		)
	}
	requirePG(t, f.conn.CreateInBatches(&batch, 200).Error)
	requirePG(t, f.conn.Exec("ANALYZE credit_ledgers").Error)

	// 捕获 GET /api/admin/transactions 真实执行的 GORM SQL，并在关闭顺序扫描的事务内执行 EXPLAIN (FORMAT TEXT) 确认命中部分索引。
	type capturedSQL struct {
		sql  string
		vars []any
	}
	var captured []capturedSQL
	const cbQueryName = "pgtest:t10_capture_tx_explain_query"
	const cbRowName = "pgtest:t10_capture_tx_explain_row"
	captureCallback := func(tx *gorm.DB) {
		sqlText := strings.TrimSpace(tx.Statement.SQL.String())
		if strings.Contains(sqlText, `FROM "credit_ledgers"`) || strings.Contains(sqlText, "FROM credit_ledgers") {
			varsCopy := append([]any(nil), tx.Statement.Vars...)
			captured = append(captured, capturedSQL{sql: sqlText, vars: varsCopy})
		}
	}
	requirePG(t, f.conn.Callback().Query().After("gorm:query").Register(cbQueryName, captureCallback))
	requirePG(t, f.conn.Callback().Row().After("gorm:row").Register(cbRowName, captureCallback))
	t.Cleanup(func() {
		_ = f.conn.Callback().Query().Remove(cbQueryName)
		_ = f.conn.Callback().Row().Remove(cbRowName)
	})

	explainRec := f.do(t, rootTok, http.MethodGet, "/api/admin/transactions?page=1&per_page=50", nil)
	if explainRec.Code != http.StatusOK {
		t.Fatalf("explain target GET /api/admin/transactions = %d: %s", explainRec.Code, explainRec.Body.String())
	}
	requirePG(t, f.conn.Callback().Query().Remove(cbQueryName))
	requirePG(t, f.conn.Callback().Row().Remove(cbRowName))

	var pageQuery *capturedSQL
	for i := range captured {
		upper := strings.ToUpper(captured[i].sql)
		if strings.Contains(upper, "ORDER BY") && strings.Contains(upper, "LIMIT") {
			pageQuery = &captured[i]
			break
		}
	}
	if pageQuery == nil {
		t.Fatalf("failed to capture GET /api/admin/transactions page SQL for EXPLAIN: captured=%d (%+v)", len(captured), captured)
	}

	sqlDB, err := f.conn.DB()
	requirePG(t, err)
	sqlTx, err := sqlDB.BeginTx(t.Context(), nil)
	requirePG(t, err)
	defer func() { _ = sqlTx.Rollback() }()
	_, err = sqlTx.ExecContext(t.Context(), "SET LOCAL enable_seqscan = off")
	requirePG(t, err)
	rows, err := sqlTx.QueryContext(t.Context(), "EXPLAIN (FORMAT TEXT) "+pageQuery.sql, pageQuery.vars...)
	requirePG(t, err)
	defer rows.Close()
	var planLines []string
	for rows.Next() {
		var line string
		requirePG(t, rows.Scan(&line))
		planLines = append(planLines, line)
	}
	requirePG(t, rows.Err())
	planText := strings.Join(planLines, "\n")
	t.Logf("PostgreSQL 16 EXPLAIN (FORMAT TEXT) [admin_transactions_page]:\n  SQL: %s\n  PLAN:\n    %s", pageQuery.sql, strings.Join(planLines, "\n    "))
	if !strings.Contains(planText, "idx_credit_ledgers_money_created") {
		t.Fatalf("expected PG planner to use idx_credit_ledgers_money_created on captured GORM SQL:\nSQL: %s\nPLAN:\n%s", pageQuery.sql, planText)
	}

	// 验证 500/页翻页与跨页全集汇总一致（inflow=30000, outflow=10050, net=19950）。
	txTok := f.sessionToken(t, txOnly)
	ordersTok := f.sessionToken(t, ordersOnly)
	if denied := f.do(t, ordersTok, http.MethodGet, "/api/admin/transactions", nil); denied.Code != http.StatusNotFound {
		t.Fatalf("orders-only GET transactions = %d, want 404", denied.Code)
	}
	p1 := f.do(t, txTok, http.MethodGet, "/api/admin/transactions?page=1&per_page=500", nil)
	p2 := f.do(t, rootTok, http.MethodGet, "/api/admin/transactions?page=2&per_page=500", nil)
	if p1.Code != http.StatusOK || p2.Code != http.StatusOK {
		t.Fatalf("transactions p1=%d p2=%d", p1.Code, p2.Code)
	}
	var env1, env2 struct {
		Data struct {
			Items      []json.RawMessage `json:"items"`
			Total      int64             `json:"total"`
			TotalPages int               `json:"total_pages"`
			Summary    struct {
				Total        int64 `json:"total"`
				InflowCents  int64 `json:"inflow_cents"`
				OutflowCents int64 `json:"outflow_cents"`
				NetCents     int64 `json:"net_cents"`
				InflowCount  int64 `json:"inflow_count"`
				OutflowCount int64 `json:"outflow_count"`
			} `json:"summary"`
		} `json:"data"`
	}
	requirePG(t, json.Unmarshal(p1.Body.Bytes(), &env1))
	requirePG(t, json.Unmarshal(p2.Body.Bytes(), &env2))
	if env1.Data.Total != 501 || env1.Data.TotalPages != 2 || len(env1.Data.Items) != 500 || len(env2.Data.Items) != 1 {
		t.Fatalf("pagination mismatch: p1=%d/%d p2=%d", len(env1.Data.Items), env1.Data.Total, len(env2.Data.Items))
	}
	if env1.Data.Summary != env2.Data.Summary ||
		env1.Data.Summary.InflowCents != 30000 || env1.Data.Summary.OutflowCents != 10050 || env1.Data.Summary.NetCents != 19950 {
		t.Fatalf("summary mismatch: p1=%+v p2=%+v", env1.Data.Summary, env2.Data.Summary)
	}

	// 验证单笔详情 GET /api/admin/transactions/:id：待核实扣款对 Root 返 can_verify=true，对仅 transactions 管理员返 can_verify=false，orders-only 返 404。
	var pendingOp models.WalletOperation
	requirePG(t, f.conn.Transaction(func(tx *gorm.DB) error {
		var opErr error
		pendingOp, _, opErr = billing.PendingDelivery(tx, member.ID, "pg-tx-detail-pending", 200, true)
		return opErr
	}))
	var pendingLedger models.CreditLedger
	requirePG(t, f.conn.First(&pendingLedger, "operation_id = ? AND reason = ?", pendingOp.ID, "delivery").Error)
	detailPath := fmt.Sprintf("/api/admin/transactions/%d", pendingLedger.ID)

	if deniedDetail := f.do(t, ordersTok, http.MethodGet, detailPath, nil); deniedDetail.Code != http.StatusNotFound {
		t.Fatalf("orders-only GET transaction detail = %d, want 404", deniedDetail.Code)
	}
	type pgTxDetailEnv struct {
		Data struct {
			CanVerify   bool `json:"can_verify"`
			Transaction struct {
				ID        uint `json:"id"`
				CanVerify bool `json:"can_verify"`
			} `json:"transaction"`
		} `json:"data"`
	}
	rootDetailRec := f.do(t, rootTok, http.MethodGet, detailPath, nil)
	if rootDetailRec.Code != http.StatusOK {
		t.Fatalf("root GET transaction detail = %d: %s", rootDetailRec.Code, rootDetailRec.Body.String())
	}
	var rootDetail pgTxDetailEnv
	requirePG(t, json.Unmarshal(rootDetailRec.Body.Bytes(), &rootDetail))
	if rootDetail.Data.Transaction.ID != pendingLedger.ID || !rootDetail.Data.CanVerify || !rootDetail.Data.Transaction.CanVerify {
		t.Fatalf("root pending delivery detail expected can_verify=true, got %+v", rootDetail.Data)
	}

	txDetailRec := f.do(t, txTok, http.MethodGet, detailPath, nil)
	if txDetailRec.Code != http.StatusOK {
		t.Fatalf("transactions-only GET transaction detail = %d: %s", txDetailRec.Code, txDetailRec.Body.String())
	}
	var txDetail pgTxDetailEnv
	requirePG(t, json.Unmarshal(txDetailRec.Body.Bytes(), &txDetail))
	if txDetail.Data.Transaction.ID != pendingLedger.ID || txDetail.Data.CanVerify || txDetail.Data.Transaction.CanVerify {
		t.Fatalf("transactions-only pending delivery detail expected can_verify=false, got %+v", txDetail.Data)
	}
}

func TestPostgresT10ConcurrentSettleDeliverySingleRefund(t *testing.T) {
	conn := openPostgres(t)
	now := time.Date(2026, 6, 18, 9, 0, 0, 0, time.UTC)
	u := models.User{Email: "pg-settle-race@example.test", Role: models.UserRoleUser, Enabled: true}
	root := models.User{Email: "pg-settle-root@example.test", Role: models.UserRoleAdmin, IsRoot: true, Enabled: true}
	requirePG(t, conn.Create(&u).Error)
	requirePG(t, conn.Create(&root).Error)
	requirePG(t, conn.Create(&models.CreditLedger{
		UserID: u.ID, Reason: models.CreditReasonManualAdjust, RefID: "pg-settle-bal", DeltaCents: 1000, CreatedAt: now,
	}).Error)

	var op models.WalletOperation
	requirePG(t, conn.Transaction(func(tx *gorm.DB) error {
		var err error
		op, _, err = billing.PendingDelivery(tx, u.ID, "pg-race-deliv", 500, true)
		return err
	}))

	// 真实两条数据库连接在用户行锁上严格同步并发核实同一 operation_id。
	due := int64(300)
	actorID := root.ID
	var res [2]*billing.SettleDeliveryResult
	errs := raceOnRow(t, conn, &models.User{ID: u.ID}, func(txConn *gorm.DB, i int) error {
		r, err := billing.SettleDeliveryWithEvidence(txConn, billing.SettleDeliveryInput{
			OperationID: op.ID,
			DueCents:    &due,
			ActorID:     &actorID,
			ActorKind:   billing.SettlementActorRoot,
			Reason:      fmt.Sprintf("pg-worker-%d", i),
			Now:         now,
		})
		res[i] = r
		return err
	})
	requirePG(t, errs[0])
	requirePG(t, errs[1])
	if res[0].Idempotent == res[1].Idempotent {
		t.Fatalf("expected exactly one fresh and one idempotent settlement, got %+v / %+v", res[0], res[1])
	}

	var refunds []models.CreditLedger
	requirePG(t, conn.Where("operation_id = ? AND reason = ?", op.ID, "refund").Find(&refunds).Error)
	if len(refunds) != 1 || refunds[0].DeltaCents != 200 {
		t.Fatalf("expected exactly 1 refund of +200, got %+v", refunds)
	}
	var settlements []models.WalletDeliverySettlement
	requirePG(t, conn.Where("operation_id = ?", op.ID).Find(&settlements).Error)
	if len(settlements) != 1 || settlements[0].RefundCents != 200 || settlements[0].DueCents != 300 {
		t.Fatalf("expected exactly 1 settlement row, got %+v", settlements)
	}

	// 冲突 due_cents 必须返回 ErrReplayConflict。
	badDue := int64(0)
	if _, err := billing.SettleDeliveryWithEvidence(conn, billing.SettleDeliveryInput{
		OperationID: op.ID, DueCents: &badDue, ActorID: &actorID, ActorKind: billing.SettlementActorRoot, Reason: "conflict", Now: now,
	}); !errors.Is(err, billing.ErrReplayConflict) {
		t.Fatalf("conflicting due_cents err = %v, want ErrReplayConflict", err)
	}

	// 全额交付（refund == 0）写入凭据且零 refund 资金行。
	var fullOp models.WalletOperation
	requirePG(t, conn.Transaction(func(tx *gorm.DB) error {
		var err error
		fullOp, _, err = billing.PendingDelivery(tx, u.ID, "pg-full-deliv", 200, false)
		return err
	}))
	fullDue := int64(200)
	fullRes, err := billing.SettleDeliveryWithEvidence(conn, billing.SettleDeliveryInput{
		OperationID: fullOp.ID, DueCents: &fullDue, ActorID: &actorID, ActorKind: billing.SettlementActorRoot, Reason: "full ok", Now: now,
	})
	requirePG(t, err)
	if fullRes.Status != "delivered" || fullRes.RefundCents != 0 || fullRes.RefundLedgerID != nil {
		t.Fatalf("unexpected full delivery result: %+v", fullRes)
	}
	var fullRefundCount int64
	requirePG(t, conn.Model(&models.CreditLedger{}).Where("operation_id = ? AND reason = ?", fullOp.ID, "refund").Count(&fullRefundCount).Error)
	if fullRefundCount != 0 {
		t.Fatalf("full delivery created %d refund ledger rows, want 0", fullRefundCount)
	}
}

func TestPostgresT10RepricingLockedOrderCallbackAndCDKPlanOptionsSearch(t *testing.T) {
	now := time.Date(2026, 6, 19, 10, 0, 0, 0, time.UTC)
	f := newPGT10Fixture(t, now)
	rootTok := f.sessionToken(t, f.root)

	buyer := models.User{Email: "pg-reprice-buyer@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
	codesOnly := models.User{
		Email: "pg-codes-only@example.test", PasswordHash: "x", Role: models.UserRoleAdmin,
		AdminPermissions: models.AdminPermissions{models.AdminCodes}, Enabled: true, EmailVerified: true,
	}
	requirePG(t, f.conn.Create(&buyer).Error)
	requirePG(t, f.conn.Create(&codesOnly).Error)
	buyerTok := f.sessionToken(t, buyer)
	codesTok := f.sessionToken(t, codesOnly)

	const epayKey = "pg-epay-live-key"
	if rec := f.do(t, rootTok, http.MethodPatch, "/api/admin/payment-settings", map[string]any{
		"expected_version": 1, "epay_gateway_url": "https://pg-pay.example.test", "epay_pid": "88", "epay_key": epayKey, "epay_channel": models.EpayChannelAlipay,
	}); rec.Code != http.StatusOK {
		t.Fatalf("init epay = %d: %s", rec.Code, rec.Body.String())
	}

	var plus models.Plan
	requirePG(t, f.conn.First(&plus, "code = ?", models.PlanCodePlus).Error)
	v1ID := *plus.CurrentBenefitID

	checkout := f.do(t, buyerTok, http.MethodPost, "/api/billing/checkout", map[string]any{
		"kind": "plan", "plan_id": plus.ID, "duration": models.OrderDurationMonthly, "provider": models.PaymentProviderEpay,
		"expected_cents": 990, "expected_benefit_id": v1ID, "request_id": "pg-lock-order-1",
	})
	if checkout.Code != http.StatusCreated {
		t.Fatalf("checkout = %d: %s", checkout.Code, checkout.Body.String())
	}
	var chkEnv struct {
		Data struct {
			Order struct {
				OrderNo string `json:"order_no"`
			} `json:"order"`
		} `json:"data"`
	}
	requirePG(t, json.Unmarshal(checkout.Body.Bytes(), &chkEnv))

	// 改价 990 -> 1490 + 升权益版本。
	if rec := f.do(t, rootTok, http.MethodPatch, fmt.Sprintf("/api/admin/plans/%d", plus.ID), map[string]any{
		"expected_version": 1, "price_monthly_cents": 1490, "domain_free_monthly": 30,
	}); rec.Code != http.StatusOK {
		t.Fatalf("reprice plan = %d: %s", rec.Code, rec.Body.String())
	}
	// 旧报价被阻断。
	if stale := f.do(t, buyerTok, http.MethodPost, "/api/billing/checkout", map[string]any{
		"kind": "plan", "plan_id": plus.ID, "duration": models.OrderDurationMonthly, "provider": models.PaymentProviderManual,
		"expected_cents": 990, "request_id": "pg-stale-quote-1",
	}); stale.Code != http.StatusConflict {
		t.Fatalf("stale quote = %d, want 409", stale.Code)
	}
	// 已锁订单按原价 9.90 回调履约成功。
	cbParams := map[string]string{
		"pid": "88", "trade_no": "PG-TR-1", "out_trade_no": chkEnv.Data.Order.OrderNo,
		"type": models.EpayChannelAlipay, "name": "Plus", "money": "9.90", "trade_status": "TRADE_SUCCESS",
	}
	cbParams["sign"] = billing.SignParams(cbParams, epayKey)
	cbParams["sign_type"] = "MD5"
	q := url.Values{}
	for k, v := range cbParams {
		q.Set(k, v)
	}
	if cb := f.do(t, "", http.MethodGet, "/api/callbacks/payments/epay?"+q.Encode(), nil); cb.Code != http.StatusOK || cb.Body.String() != "success" {
		t.Fatalf("locked order callback = %d %q", cb.Code, cb.Body.String())
	}

	// 仅 codes 权限通过 plan-options 签发套餐码，检索前缀/批次且不泄露明文或哈希。
	if denied := f.do(t, codesTok, http.MethodGet, "/api/admin/plans", nil); denied.Code != http.StatusNotFound {
		t.Fatalf("codes-only /api/admin/plans = %d, want 404", denied.Code)
	}
	optsRec := f.do(t, codesTok, http.MethodGet, "/api/admin/cdks/plan-options", nil)
	if optsRec.Code != http.StatusOK || strings.Contains(optsRec.Body.String(), "price_monthly_cents") {
		t.Fatalf("codes-only plan-options = %d: %s", optsRec.Code, optsRec.Body.String())
	}
	var optsEnv struct {
		Data struct {
			Plans []struct {
				ID               uint   `json:"id"`
				Code             string `json:"code"`
				CurrentBenefitID uint   `json:"current_benefit_id"`
			} `json:"plans"`
		} `json:"data"`
	}
	requirePG(t, json.Unmarshal(optsRec.Body.Bytes(), &optsEnv))
	var plusOptBenefit uint
	for _, p := range optsEnv.Data.Plans {
		if p.Code == models.PlanCodePlus {
			plusOptBenefit = p.CurrentBenefitID
		}
	}
	if plusOptBenefit == 0 {
		t.Fatal("plus option missing from plan-options")
	}

	issueRec := f.do(t, codesTok, http.MethodPost, "/api/admin/cdks", map[string]any{
		"type": models.CDKTypePlan, "payload": map[string]any{"plan_id": plus.ID, "duration_days": 30},
		"max_uses": 2, "count": 2, "expected_benefit_id": plusOptBenefit, "batch": "PG_BATCH_99%",
	})
	if issueRec.Code != http.StatusCreated {
		t.Fatalf("codes-only issue = %d: %s", issueRec.Code, issueRec.Body.String())
	}
	var issueEnv struct {
		Data struct {
			Items []struct {
				Prefix string `json:"prefix"`
				Code   string `json:"code"`
			} `json:"items"`
		} `json:"data"`
	}
	requirePG(t, json.Unmarshal(issueRec.Body.Bytes(), &issueEnv))
	plain := issueEnv.Data.Items[0].Code
	prefix := issueEnv.Data.Items[0].Prefix

	listRec := f.do(t, codesTok, http.MethodGet, "/api/admin/cdks?q="+url.QueryEscape("PG_BATCH_99%"), nil)
	if listRec.Code != http.StatusOK || strings.Contains(listRec.Body.String(), plain) || strings.Contains(listRec.Body.String(), `"code"`) {
		t.Fatalf("pg cdk list failed or leaked plaintext: %d %s", listRec.Code, listRec.Body.String())
	}
	if !strings.Contains(listRec.Body.String(), prefix) {
		t.Fatalf("pg cdk list missing prefix %q: %s", prefix, listRec.Body.String())
	}
}
