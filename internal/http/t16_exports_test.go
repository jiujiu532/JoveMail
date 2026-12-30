package httpapi

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"encoding/xml"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	appdb "jovemail/internal/db"
	"jovemail/internal/events"
	"jovemail/internal/exportstore"
	"jovemail/internal/jobs"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/ratelimit"

	"gorm.io/gorm"
)

type t16AtomicClock struct {
	unixNano atomic.Int64
}

func newT16AtomicClock(start time.Time) *t16AtomicClock {
	c := &t16AtomicClock{}
	c.unixNano.Store(start.UTC().UnixNano())
	return c
}

func (c *t16AtomicClock) Now() time.Time {
	return time.Unix(0, c.unixNano.Load()).UTC()
}

func (c *t16AtomicClock) Set(t time.Time) {
	c.unixNano.Store(t.UTC().UnixNano())
}

func (c *t16AtomicClock) Advance(d time.Duration) {
	c.unixNano.Add(int64(d))
}

type t16Env struct {
	db     *gorm.DB
	store  *exportstore.Store
	clock  *t16AtomicClock
	h      *Handler
	router http.Handler
	root   models.User
}

func newT16Env(t *testing.T, start time.Time) *t16Env {
	t.Helper()
	db := httpTestDB(t)
	if err := db.AutoMigrate(
		&models.UserPermissionRevocation{},
		&models.ExportJob{},
		&models.ExportJobScopeTarget{},
		&models.ExportObject{},
	); err != nil {
		t.Fatalf("migrate t16 tables: %v", err)
	}
	if err := appdb.EnsureExportSchema(db); err != nil {
		t.Fatalf("ensure t16 export schema: %v", err)
	}
	createInstalledAdmin(t, db)
	var root models.User
	if err := db.Where("is_root = ?", true).First(&root).Error; err != nil {
		t.Fatalf("load root: %v", err)
	}
	store, err := exportstore.New(t.TempDir())
	if err != nil {
		t.Fatalf("new export store: %v", err)
	}
	clk := newT16AtomicClock(start)
	var rlStep atomic.Int64
	h := &Handler{
		Config: config.Config{
			DevMode:           false,
			PublicBaseURL:     "https://mail.example.test",
			SessionSecret:     "t16-session-secret",
			FrontendDist:      t.TempDir(),
			ExportStorageRoot: store.Root,
			ExportWorkerMode:  "local",
		},
		DB:          db,
		APIKeys:     auth.APIKeyService{DB: db},
		Sessions:    auth.NewSessionService("t16-session-secret", db),
		Hub:         events.NewHub(),
		ExportStore: store,
		Clock:       clk,
		RateLimiter: ratelimit.NewWithOptions(ratelimit.Options{
			Now: func() time.Time {
				return start.Add(time.Duration(rlStep.Add(1)) * 10 * time.Second)
			},
		}),
	}
	h.SetCalendar(localday.SystemLocal())
	return &t16Env{
		db:     db,
		store:  store,
		clock:  clk,
		h:      h,
		router: NewRouter(h),
		root:   root,
	}
}

func (e *t16Env) sessionHeaders(t *testing.T, user models.User) map[string]string {
	t.Helper()
	tok, err := e.h.Sessions.Create(user.ID, user.Role, time.Hour)
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	return map[string]string{
		"Cookie":              "jovemail_session=" + tok,
		"Sec-Fetch-Site":      "same-origin",
		ConsoleContractHeader: ConsoleContractVersion,
	}
}

func (e *t16Env) newWorker(maxXLSXRows int) *jobs.ExportWorker {
	return jobs.NewExportWorker(jobs.ExportWorkerConfig{
		DB:                  e.db,
		Store:               e.store,
		Clock:               e.clock,
		WorkerID:            "t16-test-worker",
		MaxXLSXRowsPerSheet: maxXLSXRows,
	})
}

func (e *t16Env) createAdminWithPerms(t *testing.T, email string, perms []string) models.User {
	t.Helper()
	u := createShareTestUser(t, e.db, email)
	encoded, err := json.Marshal(perms)
	if err != nil {
		t.Fatal(err)
	}
	if err := e.db.Model(&u).Updates(map[string]any{
		"role":              models.UserRoleAdmin,
		"admin_permissions": string(encoded),
		"email_verified":    true,
		"enabled":           true,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := e.db.First(&u, u.ID).Error; err != nil {
		t.Fatal(err)
	}
	return u
}

func parseExportCSV(t *testing.T, body []byte) [][]string {
	t.Helper()
	if len(body) < 3 || body[0] != 0xEF || body[1] != 0xBB || body[2] != 0xBF {
		t.Fatalf("expected UTF-8 BOM in CSV response, got prefix %x", body[:min(len(body), 8)])
	}
	r := csv.NewReader(bytes.NewReader(body[3:]))
	records, err := r.ReadAll()
	if err != nil {
		t.Fatalf("parse csv: %v\nraw=%s", err, string(body))
	}
	return records
}

type testXLSXWorksheet struct {
	Rows []testXLSXRow `xml:"sheetData>row"`
}

type testXLSXRow struct {
	Num   int            `xml:"r,attr"`
	Cells []testXLSXCell `xml:"c"`
}

type testXLSXCell struct {
	Ref       string `xml:"r,attr"`
	Type      string `xml:"t,attr"`
	Value     string `xml:"v"`
	InlineStr string `xml:"is>t"`
	Formula   string `xml:"f"`
}

func parseExportXLSXSheets(t *testing.T, body []byte) [][][]string {
	t.Helper()
	zr, err := zip.NewReader(bytes.NewReader(body), int64(len(body)))
	if err != nil {
		t.Fatalf("open xlsx zip: %v", err)
	}
	sheetsByIdx := map[int][][]string{}
	maxSheet := 0
	for _, f := range zr.File {
		if !strings.HasPrefix(f.Name, "xl/worksheets/sheet") || !strings.HasSuffix(f.Name, ".xml") {
			continue
		}
		numStr := strings.TrimSuffix(strings.TrimPrefix(f.Name, "xl/worksheets/sheet"), ".xml")
		idx, err := strconv.Atoi(numStr)
		if err != nil || idx <= 0 {
			continue
		}
		if idx > maxSheet {
			maxSheet = idx
		}
		rc, err := f.Open()
		if err != nil {
			t.Fatalf("open %s: %v", f.Name, err)
		}
		raw, err := io.ReadAll(rc)
		_ = rc.Close()
		if err != nil {
			t.Fatalf("read %s: %v", f.Name, err)
		}
		if strings.Contains(string(raw), "<f>") || strings.Contains(string(raw), "<f ") {
			t.Fatalf("xlsx sheet %s must not contain formula tags", f.Name)
		}
		var ws testXLSXWorksheet
		if err := xml.Unmarshal(raw, &ws); err != nil {
			t.Fatalf("unmarshal %s: %v", f.Name, err)
		}
		rows := make([][]string, 0, len(ws.Rows))
		for _, row := range ws.Rows {
			vals := make([]string, 0, len(row.Cells))
			for _, cell := range row.Cells {
				if cell.Formula != "" {
					t.Fatalf("unexpected formula cell %s in %s", cell.Ref, f.Name)
				}
				if cell.Type == "inlineStr" {
					vals = append(vals, cell.InlineStr)
				} else {
					vals = append(vals, cell.Value)
				}
			}
			rows = append(rows, vals)
		}
		sheetsByIdx[idx] = rows
	}
	if maxSheet == 0 {
		t.Fatal("xlsx zip contained no worksheets")
	}
	out := make([][][]string, 0, maxSheet)
	for i := 1; i <= maxSheet; i++ {
		out = append(out, sheetsByIdx[i])
	}
	return out
}

func assertAttachmentSecurityHeaders(t *testing.T, res *httptest.ResponseRecorder, format string) {
	t.Helper()
	wantCT := exportContentTypeXLSX
	if format == models.ExportFormatCSV {
		wantCT = exportContentTypeCSV
	}
	if got := res.Header().Get("Content-Type"); got != wantCT {
		t.Fatalf("Content-Type = %q, want %q", got, wantCT)
	}
	disp := res.Header().Get("Content-Disposition")
	if !strings.HasPrefix(disp, "attachment; filename=\"") || !strings.Contains(disp, "filename*=UTF-8''") {
		t.Fatalf("unexpected Content-Disposition: %q", disp)
	}
	if got := res.Header().Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("Cache-Control = %q, want private, no-store", got)
	}
	if got := res.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("X-Content-Type-Options = %q, want nosniff", got)
	}
}

func TestT16_AllSevenDatasetsSyncAndAsyncEndToEnd(t *testing.T) {
	now := time.Date(2026, 7, 15, 10, 0, 0, 0, time.UTC)
	env := newT16Env(t, now)
	db := env.db

	// 1. 准备 7 类数据集的测试数据。
	userA := createShareTestUser(t, db, "t16-user-a@example.test")
	if err := db.Model(&userA).Update("nickname", "Alice-T16").Error; err != nil {
		t.Fatal(err)
	}
	userB := createShareTestUser(t, db, "t16-user-b@example.test")
	nonRootAdmin := env.createAdminWithPerms(t, "t16-admin@example.test", []string{
		models.AdminUsers, models.AdminOrders, models.AdminTransactions,
		models.AdminDonations, models.AdminInventory, models.AdminAudit, models.AdminExports,
	})

	plan := models.Plan{Code: "pro_t16", Name: "Pro Plan", PriceMonthlyCents: 1999, DurationDays: 30, IsActive: true, QuotaJSON: `{}`}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}

	// (1) admin_orders：含前导零订单号与精确分金额。
	order1 := models.Order{
		OrderNo:     "00012345",
		UserID:      userA.ID,
		PlanID:      plan.ID,
		Kind:        "plan",
		AmountCents: 1999,
		Status:      models.OrderStatusPaid,
		Provider:    models.PaymentProviderEpay,
		CreatedAt:   now.Add(-2 * time.Hour),
	}
	if err := db.Create(&order1).Error; err != nil {
		t.Fatal(err)
	}

	// (2) admin_transactions：1 条有效资金流水 + 2 条应被 adminMoneyLedgerPredicate 排除的记录（order_paid 与零金额）。
	op := models.WalletOperation{UserID: userA.ID, Kind: "delivery", Ref: "op-t16-1", Cents: -250, Status: "settled", CreatedAt: now.Add(-time.Hour)}
	if err := db.Create(&op).Error; err != nil {
		t.Fatal(err)
	}
	txMoney := models.CreditLedger{
		UserID: userA.ID, Reason: "topup", DeltaCents: 5000, DeltaCalls: 0,
		RefID: "0009988", OrderID: order1.ID, OperationID: op.ID, ActorID: env.root.ID, Note: "manual topup",
		CreatedAt: now.Add(-90 * time.Minute),
	}
	txExcludedPaid := models.CreditLedger{
		UserID: userA.ID, Reason: "order_paid", DeltaCents: 1999, RefID: "excl-paid", CreatedAt: now.Add(-80 * time.Minute),
	}
	txExcludedZero := models.CreditLedger{
		UserID: userA.ID, Reason: "api_call", DeltaCents: 0, DeltaCalls: -1, RefID: "excl-zero", CreatedAt: now.Add(-70 * time.Minute),
	}
	for _, l := range []*models.CreditLedger{&txMoney, &txExcludedPaid, &txExcludedZero} {
		if err := db.Create(l).Error; err != nil {
			t.Fatal(err)
		}
	}

	// (3) admin_donate_ledgers：校验 event 列投影（granted）。
	grantedAt := now.Add(-30 * time.Minute)
	ledger := models.DonateDomainLedger{
		UserID: userA.ID, Domain: "donate-t16.example.test", Stage: "granted", FactorBPS: 10000,
		RewardEligible: true, RewardCents: 1250, RewardAPICalls: 300, RewardDraws: 2,
		EligibleFrom: now.Add(-24 * time.Hour), QualifiedAt: &grantedAt, GrantedAt: &grantedAt,
		Status: models.DonateLedgerActive, CreatedAt: now.Add(-48 * time.Hour),
	}
	if err := db.Create(&ledger).Error; err != nil {
		t.Fatal(err)
	}

	// (4) admin_remote_inventory：必须强制脱敏 masked_address，严禁泄露明文邮箱或 SecretCipher。
	pool := models.RemotePool{Name: "Gmail-Pool-T16", Family: models.RemoteFamilyGmail, Enabled: true}
	if err := db.Create(&pool).Error; err != nil {
		t.Fatal(err)
	}
	invSecret := "SUPER-SECRET-REFRESH-TOKEN-DO-NOT-EXPORT"
	invAddr := "secretpooluser@gmail.com"
	inv := models.RemoteConnection{
		OwnerID:          env.root.ID,
		PoolID:           &pool.ID,
		ProviderKind:     "gmail_imap",
		Address:          invAddr,
		SecretKind:       "app_password",
		SecretCipher:     invSecret,
		AccessMode:       models.RemoteAccessModePool,
		InventoryStatus:  models.RemotePoolInventoryAvailable,
		AccessGeneration: 3,
		Status:           "healthy",
		CreatedAt:        now.Add(-time.Hour),
	}
	if err := db.Create(&inv).Error; err != nil {
		t.Fatal(err)
	}

	// (5) admin_audit_logs：含敏感 metadata，导出绝不能出现 metadata 内容。
	auditSecret := "SENSITIVE_AUDIT_METADATA_TOKEN_999"
	auditRow := models.AuditLog{
		Category:   auditCategorySecurity,
		Severity:   auditSeverityWarning,
		Action:     "t16.test_action",
		Actor:      env.root.Email,
		TargetType: "user",
		TargetID:   strconv.FormatUint(uint64(userA.ID), 10),
		Target:     userA.Email,
		Metadata:   auditSecret,
		CreatedAt:  now.Add(-15 * time.Minute),
	}
	if err := db.Create(&auditRow).Error; err != nil {
		t.Fatal(err)
	}

	// (6) app_batch_results：含 expected 敏感值，导出绝不能出现 expected。
	dom := createShareTestDomain(t, db, "t16batch.test", models.DomainModePrivate, &userA.ID)
	box := createShareTestMailbox(t, db, userA, dom, "check1@t16batch.test")
	batchTask := models.BatchTask{OwnerID: userA.ID, Name: "T16-Batch", Mode: "precise", Status: "completed", DurationMinutes: 10}
	if err := db.Create(&batchTask).Error; err != nil {
		t.Fatal(err)
	}
	round := models.BatchRound{TaskID: batchTask.ID, Status: "completed", StartedAt: now.Add(-20 * time.Minute), Deadline: now.Add(-10 * time.Minute), CheckUntil: now.Add(-8 * time.Minute)}
	if err := db.Create(&round).Error; err != nil {
		t.Fatal(err)
	}
	expectedSecret := "TOP-SECRET-EXPECTED-CODE-778899"
	target := models.BatchTarget{
		TaskID: batchTask.ID, Email: box.Email, MailboxID: box.ID, Expected: expectedSecret,
		Status: "confirmed", OriginalStatus: "review", Problem: "", RoundID: &round.ID, Corrected: true, Revision: 2,
	}
	if err := db.Create(&target).Error; err != nil {
		t.Fatal(err)
	}

	adminHdrs := env.sessionHeaders(t, nonRootAdmin)
	userHdrs := env.sessionHeaders(t, userA)

	// 逐一验证全部 7 类数据集的同步 200（CSV 与 XLSX）。
	syncCases := []struct {
		name            string
		path            string
		headers         map[string]string
		resource        string
		filters         map[string]any
		columns         []string
		wantHeaders     []string
		wantFirstRowSub []string
		forbidSubstrs   []string
		wantRowCount    int
	}{
		{
			name:            "admin_orders",
			path:            "/api/admin/exports",
			headers:         adminHdrs,
			resource:        models.ExportResourceAdminOrders,
			columns:         []string{"order_no", "amount_cents", "user_email", "plan_name", "status", "provider", "created_at"},
			wantHeaders:     []string{"Order No", "Amount", "User Email", "Plan Name", "Status", "Provider", "Created At"},
			wantFirstRowSub: []string{"00012345", "19.99", userA.Email, "Pro Plan", "paid", "epay"},
			wantRowCount:    1,
		},
		{
			name:            "admin_transactions",
			path:            "/api/admin/exports",
			headers:         adminHdrs,
			resource:        models.ExportResourceAdminTransactions,
			columns:         []string{"ref_id", "delta_cents", "user_email", "order_no", "operation_status", "actor_email", "note"},
			wantHeaders:     []string{"Reference ID", "Amount Delta", "User Email", "Order No", "Operation Status", "Actor Email", "Note"},
			wantFirstRowSub: []string{"0009988", "50.00", userA.Email, "00012345", "settled", env.root.Email, "manual topup"},
			forbidSubstrs:   []string{"excl-paid", "excl-zero"},
			wantRowCount:    1,
		},
		{
			name:            "admin_donate_ledgers",
			path:            "/api/admin/exports",
			headers:         adminHdrs,
			resource:        models.ExportResourceAdminDonateLedgers,
			columns:         []string{"domain", "user_email", "status", "event", "reward_cents", "reward_api_calls", "reward_draws"},
			wantHeaders:     []string{"Domain", "User Email", "Status", "Event", "Reward Amount", "Reward API Calls", "Reward Draws"},
			wantFirstRowSub: []string{"donate-t16.example.test", userA.Email, "active", "granted", "12.50", "300", "2"},
			wantRowCount:    1,
		},
		{
			name:            "admin_remote_inventory",
			path:            "/api/admin/exports",
			headers:         adminHdrs,
			resource:        models.ExportResourceAdminRemoteInventory,
			columns:         []string{"pool_name", "family", "provider_kind", "masked_address", "inventory_status", "access_generation"},
			wantHeaders:     []string{"Pool Name", "Family", "Provider Kind", "Masked Address", "Inventory Status", "Access Generation"},
			wantFirstRowSub: []string{"Gmail-Pool-T16", "gmail", "gmail_imap", "s***@gmail.com", "available", "3"},
			forbidSubstrs:   []string{invAddr, invSecret},
			wantRowCount:    1,
		},
		{
			name:            "admin_users_non_root_isolated",
			path:            "/api/admin/exports",
			headers:         adminHdrs,
			resource:        models.ExportResourceAdminUsers,
			columns:         []string{"email", "nickname", "role", "enabled", "effective_plan_name"},
			wantHeaders:     []string{"Email", "Nickname", "Role", "Enabled", "Effective Plan"},
			wantFirstRowSub: []string{userB.Email},
			// 非 Root 管理员导出用户时绝不可包含 Root 或其他管理员，且绝不泄露密码哈希。
			forbidSubstrs: []string{env.root.Email, nonRootAdmin.Email, userA.PasswordHash},
			wantRowCount:  2,
		},
		{
			name:            "admin_audit_logs",
			path:            "/api/admin/exports",
			headers:         adminHdrs,
			resource:        models.ExportResourceAdminAuditLogs,
			filters:         map[string]any{"action": "t16.test_action"},
			columns:         []string{"action", "actor", "category", "severity", "target_type", "target"},
			wantHeaders:     []string{"Action", "Actor", "Category", "Severity", "Target Type", "Target"},
			wantFirstRowSub: []string{"t16.test_action", env.root.Email, "security", "warning", "user", userA.Email},
			forbidSubstrs:   []string{auditSecret},
			wantRowCount:    1,
		},
		{
			name:            "app_batch_results",
			path:            "/api/app/exports",
			headers:         userHdrs,
			resource:        models.ExportResourceAppBatchResults,
			filters:         map[string]any{"task_id": batchTask.ID},
			columns:         []string{"email", "status", "original_status", "corrected", "message_available"},
			wantHeaders:     []string{"Email", "Status", "Original Status", "Corrected", "Message Available"},
			wantFirstRowSub: []string{box.Email, "confirmed", "review", "true", "false"},
			forbidSubstrs:   []string{expectedSecret},
			wantRowCount:    1,
		},
	}

	for idx, tc := range syncCases {
		for _, format := range []string{models.ExportFormatCSV, models.ExportFormatXLSX} {
			body := map[string]any{
				"resource":   tc.resource,
				"scope_mode": models.ExportScopeModeMatching,
				"filters":    tc.filters,
				"columns":    tc.columns,
				"format":     format,
				"request_id": "t16-sync-" + strconv.Itoa(idx) + "-" + format,
			}
			res := perform(env.router, http.MethodPost, tc.path, body, tc.headers)
			if res.Code != http.StatusOK {
				t.Fatalf("%s (%s) status = %d, want 200: %s", tc.name, format, res.Code, res.Body.String())
			}
			assertAttachmentSecurityHeaders(t, res, format)

			var rows [][]string
			if format == models.ExportFormatCSV {
				rows = parseExportCSV(t, res.Body.Bytes())
			} else {
				sheets := parseExportXLSXSheets(t, res.Body.Bytes())
				if len(sheets) != 1 {
					t.Fatalf("%s xlsx sheets = %d, want 1", tc.name, len(sheets))
				}
				rows = sheets[0]
			}

			if len(rows) != tc.wantRowCount+1 {
				t.Fatalf("%s (%s) total rows = %d, want %d (header + data): %v", tc.name, format, len(rows), tc.wantRowCount+1, rows)
			}
			if !slices.Equal(rows[0], tc.wantHeaders) {
				t.Fatalf("%s (%s) headers = %v, want %v", tc.name, format, rows[0], tc.wantHeaders)
			}
			joined := strings.Join(rows[1], "|")
			for _, want := range tc.wantFirstRowSub {
				// XLSX 布尔单元格以 "1"/"0" 存储，CSV 以 "true"/"false" 存储。
				if format == models.ExportFormatXLSX && (want == "true" || want == "false") {
					wantBool := "1"
					if want == "false" {
						wantBool = "0"
					}
					if !strings.Contains(joined, wantBool) {
						t.Fatalf("%s (xlsx) first row %v missing bool %q", tc.name, rows[1], wantBool)
					}
					continue
				}
				if !strings.Contains(joined, want) {
					t.Fatalf("%s (%s) first row %v missing expected value %q", tc.name, format, rows[1], want)
				}
			}
			allJoined := ""
			for _, r := range rows {
				allJoined += strings.Join(r, "|") + "\n"
			}
			for _, forbid := range tc.forbidSubstrs {
				if strings.Contains(allJoined, forbid) {
					t.Fatalf("%s (%s) leaked forbidden substring %q in output:\n%s", tc.name, format, forbid, allJoined)
				}
			}
		}
	}

	// 2. 验证异步 202 + ExportWorker.RunOnce 端到端下载（含 external worker 模式 waiting_worker 不强切同步）。
	env.h.ExportSyncMaxRows = 1
	// 为 admin_orders 再补 1 条记录触发超阈值分流（2 > 1）。
	order2 := models.Order{
		OrderNo: "00012346", UserID: userB.ID, PlanID: plan.ID, Kind: "plan",
		AmountCents: 2500, Status: models.OrderStatusPaid, Provider: models.PaymentProviderManual, CreatedAt: now.Add(-time.Hour),
	}
	if err := db.Create(&order2).Error; err != nil {
		t.Fatal(err)
	}
	env.h.Config.ExportWorkerMode = "external"
	asyncRes := perform(env.router, http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":   models.ExportResourceAdminOrders,
		"scope_mode": models.ExportScopeModeMatching,
		"columns":    []string{"order_no", "amount_cents", "status"},
		"format":     models.ExportFormatCSV,
		"request_id": "t16-async-orders-1",
	}, adminHdrs)
	if asyncRes.Code != http.StatusAccepted {
		t.Fatalf("async orders status = %d, want 202: %s", asyncRes.Code, asyncRes.Body.String())
	}
	var accepted testEnvelope[consoleExportAcceptedDTO]
	if err := json.Unmarshal(asyncRes.Body.Bytes(), &accepted); err != nil {
		t.Fatal(err)
	}
	if accepted.Data.Status != models.ExportStatusWaitingWorker || accepted.Data.RowCount != 2 || accepted.Data.ExportID == "" {
		t.Fatalf("unexpected async accepted payload: %+v", accepted.Data)
	}

	// 未完成前下载必须返 409 EXPORT_NOT_READY。
	notReadyRes := perform(env.router, http.MethodGet, "/api/admin/exports/"+accepted.Data.ExportID+"/download", nil, adminHdrs)
	if notReadyRes.Code != http.StatusConflict {
		t.Fatalf("download before completion = %d, want 409: %s", notReadyRes.Code, notReadyRes.Body.String())
	}
	var notReadyEnv envelope
	_ = json.Unmarshal(notReadyRes.Body.Bytes(), &notReadyEnv)
	if notReadyEnv.Code != ErrorCodeExportNotReady {
		t.Fatalf("not ready code = %q, want %q", notReadyEnv.Code, ErrorCodeExportNotReady)
	}

	// 驱动 ExportWorker 完成编码与发布。
	worker := env.newWorker(0)
	processed, err := worker.RunOnce(context.Background())
	if err != nil || !processed {
		t.Fatalf("worker.RunOnce = (%v, %v), want (true, nil)", processed, err)
	}

	// 列表、详情与受控下载验证（严禁出现 object_key 或存储路径）。
	listRes := perform(env.router, http.MethodGet, "/api/admin/exports?resource=admin_orders", nil, adminHdrs)
	if listRes.Code != http.StatusOK {
		t.Fatalf("list admin exports = %d: %s", listRes.Code, listRes.Body.String())
	}
	if strings.Contains(listRes.Body.String(), "artifacts/") || strings.Contains(listRes.Body.String(), "snapshots/") {
		t.Fatalf("list exports leaked internal object key: %s", listRes.Body.String())
	}
	var pageEnv testEnvelope[consoleExportPageDTO]
	if err := json.Unmarshal(listRes.Body.Bytes(), &pageEnv); err != nil {
		t.Fatal(err)
	}
	if pageEnv.Data.Total != 1 || len(pageEnv.Data.Items) != 1 || !pageEnv.Data.Items[0].Downloadable || pageEnv.Data.Items[0].FileStatus != models.ExportFileStatusReady {
		t.Fatalf("unexpected export page: %+v", pageEnv.Data)
	}

	dlRes := perform(env.router, http.MethodGet, "/api/admin/exports/"+accepted.Data.ExportID+"/download", nil, adminHdrs)
	if dlRes.Code != http.StatusOK {
		t.Fatalf("download admin export = %d: %s", dlRes.Code, dlRes.Body.String())
	}
	assertAttachmentSecurityHeaders(t, dlRes, models.ExportFormatCSV)
	dlRows := parseExportCSV(t, dlRes.Body.Bytes())
	if len(dlRows) != 3 || dlRows[1][0] != "00012346" || dlRows[2][0] != "00012345" {
		t.Fatalf("unexpected downloaded CSV rows: %v", dlRows)
	}
}

func TestT16_1_SnapshotImmutabilityEscalationParentDeleteFormattingAndScopeGuards(t *testing.T) {
	now := time.Date(2026, 7, 16, 10, 0, 0, 0, time.UTC)
	env := newT16Env(t, now)
	db := env.db

	u1 := createShareTestUser(t, db, "t16-1-u1@example.test")
	u2 := createShareTestUser(t, db, "t16-1-u2@example.test")
	u3 := createShareTestUser(t, db, "t16-1-u3@example.test")
	if err := db.Model(&u1).Updates(map[string]any{"nickname": "=cmd|' /C calc'!A0", "email_verified": true}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&u2).Updates(map[string]any{"nickname": "+1+1", "email_verified": true}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&u3).Updates(map[string]any{"nickname": "  @SUM(A1:A2)", "email_verified": true}).Error; err != nil {
		t.Fatal(err)
	}
	nonRootAdmin := env.createAdminWithPerms(t, "t16-1-admin@example.test", []string{
		models.AdminOrders, models.AdminUsers, models.AdminAudit, models.AdminInventory, models.AdminExports,
	})
	rootHdrs := env.sessionHeaders(t, env.root)
	adminHdrs := env.sessionHeaders(t, nonRootAdmin)
	u1Hdrs := env.sessionHeaders(t, u1)

	plan := models.Plan{Code: "t16_p1", Name: "Plan One", PriceMonthlyCents: 1000, DurationDays: 30, IsActive: true, QuotaJSON: `{}`}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	o1 := models.Order{OrderNo: "0001001", UserID: u1.ID, PlanID: plan.ID, Kind: "plan", AmountCents: 1000, Status: models.OrderStatusPaid, Provider: models.PaymentProviderManual, CreatedAt: now.Add(-3 * time.Hour)}
	o2 := models.Order{OrderNo: "0001002", UserID: u2.ID, PlanID: plan.ID, Kind: "plan", AmountCents: 2000, Status: models.OrderStatusPaid, Provider: models.PaymentProviderManual, CreatedAt: now.Add(-2 * time.Hour)}
	o3 := models.Order{OrderNo: "0001003", UserID: u3.ID, PlanID: plan.ID, Kind: "plan", AmountCents: 3000, Status: models.OrderStatusPaid, Provider: models.PaymentProviderManual, CreatedAt: now.Add(-1 * time.Hour)}
	for _, o := range []*models.Order{&o1, &o2, &o3} {
		if err := db.Create(o).Error; err != nil {
			t.Fatal(err)
		}
	}

	// 1. T0 快照不可变性：受理后修改字段值、删除普通行并新增新行，下载仍得 T0 快照。
	env.h.ExportSyncMaxRows = 2
	snapRes := perform(env.router, http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":   models.ExportResourceAdminOrders,
		"scope_mode": models.ExportScopeModeMatching,
		"columns":    []string{"order_no", "amount_cents", "status"},
		"format":     models.ExportFormatCSV,
		"sort":       "order_no",
		"direction":  "asc",
		"request_id": "t16-1-t0-snap",
	}, adminHdrs)
	if snapRes.Code != http.StatusAccepted {
		t.Fatalf("t0 snap accept = %d: %s", snapRes.Code, snapRes.Body.String())
	}
	var snapAcc testEnvelope[consoleExportAcceptedDTO]
	_ = json.Unmarshal(snapRes.Body.Bytes(), &snapAcc)

	// 受理后改值、删行、插行！
	if err := db.Model(&o1).Updates(map[string]any{"amount_cents": 99999, "status": models.OrderStatusCancelled}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Delete(&o2).Error; err != nil {
		t.Fatal(err)
	}
	o4 := models.Order{OrderNo: "0001004", UserID: u1.ID, PlanID: plan.ID, Kind: "plan", AmountCents: 4000, Status: models.OrderStatusPaid, Provider: models.PaymentProviderManual, CreatedAt: now.Add(time.Minute)}
	if err := db.Create(&o4).Error; err != nil {
		t.Fatal(err)
	}

	worker := env.newWorker(0)
	if okRun, err := worker.RunOnce(context.Background()); err != nil || !okRun {
		t.Fatalf("worker RunOnce = (%v, %v)", okRun, err)
	}
	dlSnap := perform(env.router, http.MethodGet, "/api/admin/exports/"+snapAcc.Data.ExportID+"/download", nil, adminHdrs)
	if dlSnap.Code != http.StatusOK {
		t.Fatalf("download t0 snap = %d: %s", dlSnap.Code, dlSnap.Body.String())
	}
	snapRows := parseExportCSV(t, dlSnap.Body.Bytes())
	if len(snapRows) != 4 ||
		snapRows[1][0] != "0001001" || snapRows[1][1] != "10.00" || snapRows[1][2] != "paid" ||
		snapRows[2][0] != "0001002" || snapRows[2][1] != "20.00" ||
		snapRows[3][0] != "0001003" || snapRows[3][1] != "30.00" {
		t.Fatalf("T0 snapshot violated after post-accept mutations: %v", snapRows)
	}

	// 2. 幂等重放（同参返原 202，异参返 409 IDEMPOTENCY_CONFLICT）。
	replayOK := perform(env.router, http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":   models.ExportResourceAdminOrders,
		"scope_mode": models.ExportScopeModeMatching,
		"columns":    []string{"order_no", "amount_cents", "status"},
		"format":     models.ExportFormatCSV,
		"sort":       "order_no",
		"direction":  "asc",
		"request_id": "t16-1-t0-snap",
	}, adminHdrs)
	if replayOK.Code != http.StatusAccepted {
		t.Fatalf("idempotent replay = %d, want 202: %s", replayOK.Code, replayOK.Body.String())
	}
	var replayAcc testEnvelope[consoleExportAcceptedDTO]
	_ = json.Unmarshal(replayOK.Body.Bytes(), &replayAcc)
	if replayAcc.Data.ExportID != snapAcc.Data.ExportID {
		t.Fatalf("idempotent replay created duplicate export: got %s want %s", replayAcc.Data.ExportID, snapAcc.Data.ExportID)
	}
	replayConflict := perform(env.router, http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":   models.ExportResourceAdminOrders,
		"scope_mode": models.ExportScopeModeMatching,
		"columns":    []string{"order_no", "status"},
		"format":     models.ExportFormatXLSX,
		"request_id": "t16-1-t0-snap",
	}, adminHdrs)
	if replayConflict.Code != http.StatusConflict {
		t.Fatalf("idempotent conflict = %d, want 409: %s", replayConflict.Code, replayConflict.Body.String())
	}
	var conflictEnv envelope
	_ = json.Unmarshal(replayConflict.Body.Bytes(), &conflictEnv)
	if conflictEnv.Code != ErrorCodeIdempotencyConflict {
		t.Fatalf("idempotent conflict code = %q, want %q", conflictEnv.Code, ErrorCodeIdempotencyConflict)
	}

	// 3. CSV 公式前缀防护（=、+、-、@ 及前导空白公式前缀）。
	env.h.ExportSyncMaxRows = 500
	formulaRes := perform(env.router, http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":   models.ExportResourceAdminUsers,
		"scope_mode": models.ExportScopeModeMatching,
		"columns":    []string{"email", "nickname"},
		"format":     models.ExportFormatCSV,
		"sort":       "id",
		"direction":  "asc",
		"request_id": "t16-1-formula-csv",
	}, adminHdrs)
	if formulaRes.Code != http.StatusOK {
		t.Fatalf("formula csv = %d: %s", formulaRes.Code, formulaRes.Body.String())
	}
	formulaRows := parseExportCSV(t, formulaRes.Body.Bytes())
	if len(formulaRows) != 4 ||
		formulaRows[1][1] != "'=cmd|' /C calc'!A0" ||
		formulaRows[2][1] != "'+1+1" ||
		formulaRows[3][1] != "'  @SUM(A1:A2)" {
		t.Fatalf("CSV formula sanitization failed: %v", formulaRows)
	}

	// 4. 非 Root 管理员导出 admin_users 后，目标普通用户被提升为管理员 -> 发布和下载均整份拒绝（绝不缩行）。
	env.h.ExportSyncMaxRows = 2
	// 任务 A：发布前目标 u2 升权 -> Worker 发布拒绝。
	escBeforePubRes := perform(env.router, http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":   models.ExportResourceAdminUsers,
		"scope_mode": models.ExportScopeModeMatching,
		"columns":    []string{"id", "email"},
		"format":     models.ExportFormatCSV,
		"request_id": "t16-1-esc-before-pub",
	}, adminHdrs)
	if escBeforePubRes.Code != http.StatusAccepted {
		t.Fatalf("esc before pub = %d: %s", escBeforePubRes.Code, escBeforePubRes.Body.String())
	}
	var escBeforeAcc testEnvelope[consoleExportAcceptedDTO]
	_ = json.Unmarshal(escBeforePubRes.Body.Bytes(), &escBeforeAcc)

	// 任务 B：先发布成功可下载，再将目标 u3 升权 -> 下载返 403 EXPORT_SCOPE_REVOKED。
	escAfterPubRes := perform(env.router, http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":   models.ExportResourceAdminUsers,
		"scope_mode": models.ExportScopeModeMatching,
		"columns":    []string{"id", "email"},
		"format":     models.ExportFormatCSV,
		"request_id": "t16-1-esc-after-pub",
	}, adminHdrs)
	if escAfterPubRes.Code != http.StatusAccepted {
		t.Fatalf("esc after pub = %d: %s", escAfterPubRes.Code, escAfterPubRes.Body.String())
	}
	var escAfterAcc testEnvelope[consoleExportAcceptedDTO]
	_ = json.Unmarshal(escAfterPubRes.Body.Bytes(), &escAfterAcc)

	// 先让任务 B 跑完发布（将任务 A 暂时推后或先让两个都处于 queued：按 id 顺序先只让任务 A 暂停测试？
	// 更直接：先升权 u2 让任务 A 被拒，随后再建新任务 B 含 u1/u3 发布成功后再升权 u3！）
	promoteU2 := perform(env.router, http.MethodPut, "/api/admin/users/"+uintPath(u2.ID)+"/authorization", map[string]any{
		"role":                    models.UserRoleAdmin,
		"admin_permissions":       []string{models.AdminOverview},
		"expected_authz_revision": 1,
	}, rootHdrs)
	if promoteU2.Code != http.StatusOK {
		t.Fatalf("promote u2 = %d: %s", promoteU2.Code, promoteU2.Body.String())
	}
	// 运行 Worker 处理任务 A（与之前的任务 B 都含 u2，均应被拒发布）。
	for i := 0; i < 2; i++ {
		if _, err := worker.RunOnce(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	var jobA models.ExportJob
	if err := db.First(&jobA, escBeforeAcc.Data.ExportID).Error; err != nil {
		t.Fatal(err)
	}
	if jobA.Status != models.ExportStatusStopped || jobA.FileStatus != models.ExportFileStatusRevoked || jobA.ReasonCode != models.ExportReasonScopeRevoked {
		t.Fatalf("escalated target job before publish = %+v, want stopped/revoked/EXPORT_SCOPE_REVOKED", jobA)
	}
	dlJobA := perform(env.router, http.MethodGet, "/api/admin/exports/"+escBeforeAcc.Data.ExportID+"/download", nil, adminHdrs)
	if dlJobA.Code != http.StatusForbidden {
		t.Fatalf("download escalated job A = %d, want 403: %s", dlJobA.Code, dlJobA.Body.String())
	}

	// 现在再新建只包含当前普通用户（u1, u3）的导出 C（SyncMaxRows=1 触发异步），先发布并验证可下载，再升权 u3 验下载整份拒绝 403！
	env.h.ExportSyncMaxRows = 1
	escPostPubRes := perform(env.router, http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":   models.ExportResourceAdminUsers,
		"scope_mode": models.ExportScopeModeMatching,
		"columns":    []string{"id", "email"},
		"format":     models.ExportFormatCSV,
		"request_id": "t16-1-esc-post-pub",
	}, adminHdrs)
	if escPostPubRes.Code != http.StatusAccepted {
		t.Fatalf("esc post pub = %d: %s", escPostPubRes.Code, escPostPubRes.Body.String())
	}
	var escPostAcc testEnvelope[consoleExportAcceptedDTO]
	_ = json.Unmarshal(escPostPubRes.Body.Bytes(), &escPostAcc)
	if okRun, err := worker.RunOnce(context.Background()); err != nil || !okRun {
		t.Fatalf("worker RunOnce post pub = (%v, %v)", okRun, err)
	}
	dlBeforeEsc := perform(env.router, http.MethodGet, "/api/admin/exports/"+escPostAcc.Data.ExportID+"/download", nil, adminHdrs)
	if dlBeforeEsc.Code != http.StatusOK {
		t.Fatalf("download before escalation = %d, want 200", dlBeforeEsc.Code)
	}
	promoteU3 := perform(env.router, http.MethodPut, "/api/admin/users/"+uintPath(u3.ID)+"/authorization", map[string]any{
		"role":                    models.UserRoleAdmin,
		"admin_permissions":       []string{models.AdminOverview},
		"expected_authz_revision": 1,
	}, rootHdrs)
	if promoteU3.Code != http.StatusOK {
		t.Fatalf("promote u3 = %d: %s", promoteU3.Code, promoteU3.Body.String())
	}
	dlAfterEsc := perform(env.router, http.MethodGet, "/api/admin/exports/"+escPostAcc.Data.ExportID+"/download", nil, adminHdrs)
	if dlAfterEsc.Code != http.StatusForbidden {
		t.Fatalf("download after target escalation = %d, want 403: %s", dlAfterEsc.Code, dlAfterEsc.Body.String())
	}
	var escErrEnv envelope
	_ = json.Unmarshal(dlAfterEsc.Body.Bytes(), &escErrEnv)
	if escErrEnv.Code != ErrorCodeExportScopeRevoked {
		t.Fatalf("escalation error code = %q, want %q", escErrEnv.Code, ErrorCodeExportScopeRevoked)
	}

	// 5. 个人 app_batch_results 导出后删除父 BatchTask -> 发布和下载均整份拒绝。
	dom := createShareTestDomain(t, db, "t16-1-batch.test", models.DomainModePrivate, &u1.ID)
	b1 := createShareTestMailbox(t, db, u1, dom, "a1@t16-1-batch.test")
	b2 := createShareTestMailbox(t, db, u1, dom, "a2@t16-1-batch.test")
	bt := models.BatchTask{OwnerID: u1.ID, Name: "ParentDelTest", Mode: "quick", Status: "completed", DurationMinutes: 5}
	if err := db.Create(&bt).Error; err != nil {
		t.Fatal(err)
	}
	for _, bx := range []models.Mailbox{b1, b2} {
		if err := db.Create(&models.BatchTarget{TaskID: bt.ID, Email: bx.Email, MailboxID: bx.ID, Status: "confirmed", Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
	}
	env.h.ExportSyncMaxRows = 1
	btExp1Res := perform(env.router, http.MethodPost, "/api/app/exports", map[string]any{
		"resource":   models.ExportResourceAppBatchResults,
		"scope_mode": models.ExportScopeModeMatching,
		"filters":    map[string]any{"task_id": bt.ID},
		"columns":    []string{"id", "email", "status"},
		"format":     models.ExportFormatCSV,
		"request_id": "t16-1-batch-pub",
	}, u1Hdrs)
	if btExp1Res.Code != http.StatusAccepted {
		t.Fatalf("batch export 1 = %d: %s", btExp1Res.Code, btExp1Res.Body.String())
	}
	var btExp1 testEnvelope[consoleExportAcceptedDTO]
	_ = json.Unmarshal(btExp1Res.Body.Bytes(), &btExp1)
	if okRun, err := worker.RunOnce(context.Background()); err != nil || !okRun {
		t.Fatalf("worker RunOnce batch 1 = (%v, %v)", okRun, err)
	}
	if dlOK := perform(env.router, http.MethodGet, "/api/app/exports/"+btExp1.Data.ExportID+"/download", nil, u1Hdrs); dlOK.Code != http.StatusOK {
		t.Fatalf("batch export 1 download before parent delete = %d", dlOK.Code)
	}

	// 再建任务 2（尚未发布）然后删除父 BatchTask -> 任务 2 拒绝发布，任务 1 拒绝下载！
	btExp2Res := perform(env.router, http.MethodPost, "/api/app/exports", map[string]any{
		"resource":   models.ExportResourceAppBatchResults,
		"scope_mode": models.ExportScopeModeMatching,
		"filters":    map[string]any{"task_id": bt.ID},
		"columns":    []string{"id", "email", "status"},
		"format":     models.ExportFormatCSV,
		"request_id": "t16-1-batch-unpub",
	}, u1Hdrs)
	if btExp2Res.Code != http.StatusAccepted {
		t.Fatalf("batch export 2 = %d: %s", btExp2Res.Code, btExp2Res.Body.String())
	}
	var btExp2 testEnvelope[consoleExportAcceptedDTO]
	_ = json.Unmarshal(btExp2Res.Body.Bytes(), &btExp2)

	delBatchRes := perform(env.router, http.MethodDelete, "/api/batch-tasks/"+uintPath(bt.ID), nil, u1Hdrs)
	if delBatchRes.Code != http.StatusOK {
		t.Fatalf("delete batch task = %d: %s", delBatchRes.Code, delBatchRes.Body.String())
	}
	if _, err := worker.RunOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	var btJob2 models.ExportJob
	if err := db.First(&btJob2, btExp2.Data.ExportID).Error; err != nil {
		t.Fatal(err)
	}
	if btJob2.Status != models.ExportStatusStopped || btJob2.ReasonCode != models.ExportReasonParentDeleted {
		t.Fatalf("batch job 2 after parent delete = %+v, want stopped/EXPORT_PARENT_DELETED", btJob2)
	}
	dlAfterParentDel := perform(env.router, http.MethodGet, "/api/app/exports/"+btExp1.Data.ExportID+"/download", nil, u1Hdrs)
	if dlAfterParentDel.Code != http.StatusForbidden {
		t.Fatalf("download batch export 1 after parent delete = %d, want 403: %s", dlAfterParentDel.Code, dlAfterParentDel.Body.String())
	}
	var parentDelEnv envelope
	_ = json.Unmarshal(dlAfterParentDel.Body.Bytes(), &parentDelEnv)
	if parentDelEnv.Code != models.ExportReasonParentDeleted {
		t.Fatalf("parent deleted code = %q, want %q", parentDelEnv.Code, models.ExportReasonParentDeleted)
	}

	// 6. Excel 超单表行数自动分表且每表重复表头（覆盖 ExportXLSXMaxRowsPerSheet=5，导出 12 行 -> 5+5+2 三张表）。
	env.h.ExportSyncMaxRows = 500
	env.h.ExportXLSXMaxRowsPerSheet = 5
	for i := 0; i < 12; i++ {
		if err := db.Create(&models.AuditLog{
			Category: auditCategoryActivity, Severity: auditSeverityInfo, Action: "t16.sheet_split",
			Actor: "actor@example.test", TargetType: "item", Target: "row-" + strconv.Itoa(i), CreatedAt: now.Add(time.Duration(i) * time.Second),
		}).Error; err != nil {
			t.Fatal(err)
		}
	}
	sheetRes := perform(env.router, http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":   models.ExportResourceAdminAuditLogs,
		"scope_mode": models.ExportScopeModeMatching,
		"filters":    map[string]any{"action": "t16.sheet_split"},
		"columns":    []string{"action", "target"},
		"format":     models.ExportFormatXLSX,
		"request_id": "t16-1-xlsx-split",
	}, adminHdrs)
	if sheetRes.Code != http.StatusOK {
		t.Fatalf("xlsx split = %d: %s", sheetRes.Code, sheetRes.Body.String())
	}
	sheets := parseExportXLSXSheets(t, sheetRes.Body.Bytes())
	if len(sheets) != 3 {
		t.Fatalf("xlsx sheet count = %d, want 3", len(sheets))
	}
	wantSheetDataRows := []int{5, 5, 2}
	for i, wantData := range wantSheetDataRows {
		if len(sheets[i]) != wantData+1 {
			t.Fatalf("sheet %d rows = %d, want %d (header + %d data)", i+1, len(sheets[i]), wantData+1, wantData)
		}
		if !slices.Equal(sheets[i][0], []string{"Action", "Target"}) {
			t.Fatalf("sheet %d header = %v, want [Action Target]", i+1, sheets[i][0])
		}
	}

	// 7. 隐藏列/未知列/重复列/禁用列（metadata/password_hash/expected/select/actions）一律 400。
	badColCases := []struct {
		path     string
		headers  map[string]string
		resource string
		filters  map[string]any
		columns  []string
	}{
		{"/api/admin/exports", adminHdrs, models.ExportResourceAdminAuditLogs, nil, []string{"id", "metadata"}},
		{"/api/admin/exports", adminHdrs, models.ExportResourceAdminUsers, nil, []string{"id", "password_hash"}},
		{"/api/admin/exports", adminHdrs, models.ExportResourceAdminOrders, nil, []string{"order_no", "order_no"}},
		{"/api/admin/exports", adminHdrs, models.ExportResourceAdminOrders, nil, []string{"select", "actions"}},
		{"/api/admin/exports", adminHdrs, models.ExportResourceAdminRemoteInventory, nil, []string{"address"}},
		{"/api/admin/exports", adminHdrs, models.ExportResourceAdminOrders, nil, []string{}},
		{"/api/app/exports", u1Hdrs, models.ExportResourceAppBatchResults, map[string]any{"task_id": 1}, []string{"email", "expected"}},
	}
	for i, bc := range badColCases {
		res := perform(env.router, http.MethodPost, bc.path, map[string]any{
			"resource":   bc.resource,
			"scope_mode": models.ExportScopeModeMatching,
			"filters":    bc.filters,
			"columns":    bc.columns,
			"format":     models.ExportFormatCSV,
			"request_id": "t16-1-bad-col-" + strconv.Itoa(i),
		}, bc.headers)
		if res.Code != http.StatusBadRequest {
			t.Fatalf("bad columns case %d (%v) = %d, want 400: %s", i, bc.columns, res.Code, res.Body.String())
		}
	}

	// 8. 零行匹配返 400 EXPORT_EMPTY_RESULT（不建任务、不扩大范围）。
	var jobsBefore int64
	db.Model(&models.ExportJob{}).Count(&jobsBefore)
	emptyRes := perform(env.router, http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":   models.ExportResourceAdminAuditLogs,
		"scope_mode": models.ExportScopeModeMatching,
		"filters":    map[string]any{"action": "nonexistent.action.xyz"},
		"columns":    []string{"id", "action"},
		"format":     models.ExportFormatCSV,
		"request_id": "t16-1-empty",
	}, adminHdrs)
	if emptyRes.Code != http.StatusBadRequest {
		t.Fatalf("empty result = %d, want 400: %s", emptyRes.Code, emptyRes.Body.String())
	}
	var emptyEnv envelope
	_ = json.Unmarshal(emptyRes.Body.Bytes(), &emptyEnv)
	if emptyEnv.Code != ErrorCodeExportEmptyResult {
		t.Fatalf("empty result code = %q, want %q", emptyEnv.Code, ErrorCodeExportEmptyResult)
	}
	var jobsAfter int64
	db.Model(&models.ExportJob{}).Count(&jobsAfter)
	if jobsAfter != jobsBefore {
		t.Fatalf("empty result created job: %d -> %d", jobsBefore, jobsAfter)
	}

	// 9. selected 范围防线：matching 带 selected_ids -> 400；重复/非法 ID -> 400；跨页/越权/不存在 ID -> 409 EXPORT_SCOPE_CHANGED。
	if res := perform(env.router, http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":     models.ExportResourceAdminOrders,
		"scope_mode":   models.ExportScopeModeMatching,
		"selected_ids": []string{strconv.FormatUint(uint64(o1.ID), 10)},
		"columns":      []string{"order_no"},
		"format":       models.ExportFormatCSV,
		"request_id":   "t16-1-match-with-sel",
	}, adminHdrs); res.Code != http.StatusBadRequest {
		t.Fatalf("matching with selected_ids = %d, want 400", res.Code)
	}
	for idx, badIDs := range [][]string{{}, {"abc"}, {"001"}, {strconv.FormatUint(uint64(o1.ID), 10), strconv.FormatUint(uint64(o1.ID), 10)}} {
		if res := perform(env.router, http.MethodPost, "/api/admin/exports", map[string]any{
			"resource":     models.ExportResourceAdminOrders,
			"scope_mode":   models.ExportScopeModeSelected,
			"selected_ids": badIDs,
			"columns":      []string{"order_no"},
			"format":       models.ExportFormatCSV,
			"request_id":   "t16-1-bad-sel-" + strconv.Itoa(idx),
		}, adminHdrs); res.Code != http.StatusBadRequest {
			t.Fatalf("bad selected_ids %v = %d, want 400: %s", badIDs, res.Code, res.Body.String())
		}
	}

	// 跨页 ID：当前剩余订单按 order_no ASC 为 [o1(0001001), o3(0001003), o4(0001004)]；page=1, per_page=2 仅含 o1, o3，选 o4 必须返 409 EXPORT_SCOPE_CHANGED！
	crossPageRes := perform(env.router, http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":     models.ExportResourceAdminOrders,
		"scope_mode":   models.ExportScopeModeSelected,
		"selected_ids": []string{strconv.FormatUint(uint64(o1.ID), 10), strconv.FormatUint(uint64(o4.ID), 10)},
		"page":         1,
		"per_page":     2,
		"sort":         "order_no",
		"direction":    "asc",
		"columns":      []string{"order_no"},
		"format":       models.ExportFormatCSV,
		"request_id":   "t16-1-cross-page",
	}, adminHdrs)
	if crossPageRes.Code != http.StatusConflict {
		t.Fatalf("cross page selected = %d, want 409: %s", crossPageRes.Code, crossPageRes.Body.String())
	}
	var scopeEnv envelope
	_ = json.Unmarshal(crossPageRes.Body.Bytes(), &scopeEnv)
	if scopeEnv.Code != ErrorCodeExportScopeChanged {
		t.Fatalf("cross page code = %q, want %q", scopeEnv.Code, ErrorCodeExportScopeChanged)
	}

	// 单边传 page 或 per_page 禁止静默跳过当页校验，必须返回 400 Bad Request。
	for _, tc := range []struct {
		name string
		body map[string]any
	}{
		{
			name: "only page without per_page",
			body: map[string]any{
				"resource":     models.ExportResourceAdminOrders,
				"scope_mode":   models.ExportScopeModeSelected,
				"selected_ids": []string{strconv.FormatUint(uint64(o1.ID), 10)},
				"page":         1,
				"columns":      []string{"order_no"},
				"format":       models.ExportFormatCSV,
				"request_id":   "t16-1-only-page",
			},
		},
		{
			name: "only per_page without page",
			body: map[string]any{
				"resource":     models.ExportResourceAdminOrders,
				"scope_mode":   models.ExportScopeModeSelected,
				"selected_ids": []string{strconv.FormatUint(uint64(o1.ID), 10)},
				"per_page":     50,
				"columns":      []string{"order_no"},
				"format":       models.ExportFormatCSV,
				"request_id":   "t16-1-only-per-page",
			},
		},
	} {
		res := perform(env.router, http.MethodPost, "/api/admin/exports", tc.body, adminHdrs)
		if res.Code != http.StatusBadRequest {
			t.Fatalf("%s = %d, want 400: %s", tc.name, res.Code, res.Body.String())
		}
		if !strings.Contains(res.Body.String(), "page and per_page must be provided together") {
			t.Fatalf("%s unexpected error body: %s", tc.name, res.Body.String())
		}
	}

	// 非 Root 管理员在 selected 中显式选入管理员账号 ID -> 409 EXPORT_SCOPE_CHANGED（绝不越权导出或缩行）。
	unauthSelRes := perform(env.router, http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":     models.ExportResourceAdminUsers,
		"scope_mode":   models.ExportScopeModeSelected,
		"selected_ids": []string{strconv.FormatUint(uint64(u1.ID), 10), strconv.FormatUint(uint64(env.root.ID), 10)},
		"columns":      []string{"id", "email"},
		"format":       models.ExportFormatCSV,
		"request_id":   "t16-1-unauth-sel",
	}, adminHdrs)
	if unauthSelRes.Code != http.StatusConflict {
		t.Fatalf("unauthorized selected user = %d, want 409: %s", unauthSelRes.Code, unauthSelRes.Body.String())
	}
}

func TestT16_2_RevocationNoResurrectionExpiry410OwnerIsolationAndTaskCenterStreams(t *testing.T) {
	now := time.Date(2026, 7, 17, 10, 0, 0, 0, time.UTC)
	env := newT16Env(t, now)
	db := env.db

	u1 := createShareTestUser(t, db, "t16-2-u1@example.test")
	u2 := createShareTestUser(t, db, "t16-2-u2@example.test")
	adminA := env.createAdminWithPerms(t, "t16-2-admin-a@example.test", []string{
		models.AdminOrders, models.AdminUsers, models.AdminExports,
	})
	rootHdrs := env.sessionHeaders(t, env.root)
	adminAHdrs := env.sessionHeaders(t, adminA)

	plan := models.Plan{Code: "t16_2_p", Name: "P2", PriceMonthlyCents: 1000, DurationDays: 30, IsActive: true, QuotaJSON: `{}`}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 3; i++ {
		if err := db.Create(&models.Order{
			OrderNo: "000200" + strconv.Itoa(i), UserID: u1.ID, PlanID: plan.ID, Kind: "plan",
			AmountCents: 1000, Status: models.OrderStatusPaid, Provider: models.PaymentProviderManual, CreatedAt: now.Add(-time.Duration(i+1) * time.Minute),
		}).Error; err != nil {
			t.Fatal(err)
		}
	}

	env.h.ExportSyncMaxRows = 1
	worker := env.newWorker(0)

	// 订阅 Root 与 AdminA 的管理任务流通道，验证 admin:user:<id> 严格隔离不串台！
	rootSubCh, cancelRootSub := env.h.Hub.SubscribeTasks(adminTaskStreamSubscribeKeys(&env.root))
	defer cancelRootSub()
	adminASubCh, cancelAdminASub := env.h.Hub.SubscribeTasks(adminTaskStreamSubscribeKeys(&adminA))
	defer cancelAdminASub()

	// 1. AdminA 创建 3 个异步导出：
	//    expOrdersDone（已发布完成）、expOrdersQueued（排队中）、expUsersUnrelated（无关模块 users，排队中）。
	submitAdmin := func(resource, reqID string) consoleExportAcceptedDTO {
		t.Helper()
		cols := []string{"order_no", "status"}
		if resource == models.ExportResourceAdminUsers {
			cols = []string{"id", "email"}
		}
		res := perform(env.router, http.MethodPost, "/api/admin/exports", map[string]any{
			"resource":   resource,
			"scope_mode": models.ExportScopeModeMatching,
			"columns":    cols,
			"format":     models.ExportFormatCSV,
			"request_id": reqID,
		}, adminAHdrs)
		if res.Code != http.StatusAccepted {
			t.Fatalf("submit %s/%s = %d: %s", resource, reqID, res.Code, res.Body.String())
		}
		var envAcc testEnvelope[consoleExportAcceptedDTO]
		if err := json.Unmarshal(res.Body.Bytes(), &envAcc); err != nil {
			t.Fatal(err)
		}
		return envAcc.Data
	}

	expOrdersDone := submitAdmin(models.ExportResourceAdminOrders, "t16-2-orders-done")
	// 验证仅 AdminA 收到任务事件，Root 绝不收到 AdminA 的管理导出事件！
	select {
	case ev := <-adminASubCh:
		if ev.TaskRef != expOrdersDone.TaskRef || ev.OwnerID != adminA.ID {
			t.Fatalf("unexpected adminA task event: %+v", ev)
		}
	case <-time.After(time.Second):
		t.Fatal("expected adminA to receive own export task event")
	}
	select {
	case leaked := <-rootSubCh:
		t.Fatalf("Root received leaked adminA export task event: %+v", leaked)
	case <-time.After(50 * time.Millisecond):
	}

	// 运行 Worker 发布 expOrdersDone。
	if okRun, err := worker.RunOnce(context.Background()); err != nil || !okRun {
		t.Fatalf("worker publish expOrdersDone = (%v, %v)", okRun, err)
	}
	// 发布后可重复下载且不延长 expires_at。
	var beforeDL models.ExportJob
	if err := db.First(&beforeDL, expOrdersDone.ExportID).Error; err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if dl := perform(env.router, http.MethodGet, "/api/admin/exports/"+expOrdersDone.ExportID+"/download", nil, adminAHdrs); dl.Code != http.StatusOK {
			t.Fatalf("download #%d = %d, want 200", i+1, dl.Code)
		}
	}
	var afterDL models.ExportJob
	if err := db.First(&afterDL, expOrdersDone.ExportID).Error; err != nil {
		t.Fatal(err)
	}
	if beforeDL.ExpiresAt == nil || afterDL.ExpiresAt == nil || !beforeDL.ExpiresAt.Equal(*afterDL.ExpiresAt) {
		t.Fatalf("repeat download mutated expires_at: %v -> %v", beforeDL.ExpiresAt, afterDL.ExpiresAt)
	}

	// 2. Root 严禁查看或下载 AdminA 的导出（列表、详情、下载、A02 任务中心全部隔离）。
	rootList := perform(env.router, http.MethodGet, "/api/admin/exports", nil, rootHdrs)
	if rootList.Code != http.StatusOK {
		t.Fatalf("root list exports = %d: %s", rootList.Code, rootList.Body.String())
	}
	var rootPage testEnvelope[consoleExportPageDTO]
	_ = json.Unmarshal(rootList.Body.Bytes(), &rootPage)
	if rootPage.Data.Total != 0 {
		t.Fatalf("Root saw other admin exports: %+v", rootPage.Data)
	}
	if res := perform(env.router, http.MethodGet, "/api/admin/exports/"+expOrdersDone.ExportID, nil, rootHdrs); res.Code != http.StatusNotFound {
		t.Fatalf("Root get adminA export = %d, want 404", res.Code)
	}
	if res := perform(env.router, http.MethodGet, "/api/admin/exports/"+expOrdersDone.ExportID+"/download", nil, rootHdrs); res.Code != http.StatusNotFound {
		t.Fatalf("Root download adminA export = %d, want 404", res.Code)
	}
	if res := perform(env.router, http.MethodGet, "/api/admin/tasks/"+expOrdersDone.TaskRef, nil, rootHdrs); res.Code != http.StatusNotFound {
		t.Fatalf("Root get adminA task detail = %d, want 404", res.Code)
	}

	// 3. 再排队 expOrdersQueued 与无关模块 expUsersUnrelated，然后撤销 AdminA 的 orders 权限！
	expOrdersQueued := submitAdmin(models.ExportResourceAdminOrders, "t16-2-orders-queued")
	expUsersUnrelated := submitAdmin(models.ExportResourceAdminUsers, "t16-2-users-unrelated")

	revokeRes := perform(env.router, http.MethodPut, "/api/admin/users/"+uintPath(adminA.ID)+"/authorization", map[string]any{
		"role":                    models.UserRoleAdmin,
		"admin_permissions":       []string{models.AdminUsers, models.AdminExports},
		"expected_authz_revision": 1,
	}, rootHdrs)
	if revokeRes.Code != http.StatusOK {
		t.Fatalf("revoke orders perm = %d: %s", revokeRes.Code, revokeRes.Body.String())
	}

	// 确认 expOrdersQueued 立即停止、expOrdersDone 文件标为 revoked，而无关模块 expUsersUnrelated 仍 queued。
	var qJob, dJob, uJob models.ExportJob
	_ = db.First(&qJob, expOrdersQueued.ExportID)
	_ = db.First(&dJob, expOrdersDone.ExportID)
	_ = db.First(&uJob, expUsersUnrelated.ExportID)
	if qJob.Status != models.ExportStatusStopped || qJob.FileStatus != models.ExportFileStatusRevoked {
		t.Fatalf("queued orders export not stopped on revoke: %+v", qJob)
	}
	if dJob.Status != models.ExportStatusCompleted || dJob.FileStatus != models.ExportFileStatusRevoked {
		t.Fatalf("completed orders export file not revoked: %+v", dJob)
	}
	if uJob.Status != models.ExportStatusQueued {
		t.Fatalf("unrelated users export should remain queued, got %+v", uJob)
	}

	// 4. 立刻重新授予 AdminA 的 orders 权限：旧任务绝不复活、旧文件绝不恢复下载！
	regrantRes := perform(env.router, http.MethodPut, "/api/admin/users/"+uintPath(adminA.ID)+"/authorization", map[string]any{
		"role":                    models.UserRoleAdmin,
		"admin_permissions":       []string{models.AdminOrders, models.AdminUsers, models.AdminExports},
		"expected_authz_revision": 2,
	}, rootHdrs)
	if regrantRes.Code != http.StatusOK {
		t.Fatalf("regrant orders perm = %d: %s", regrantRes.Code, regrantRes.Body.String())
	}

	// Worker 运行一次仅处理仍有效的无关模块 expUsersUnrelated，绝不复活 expOrdersQueued！
	if okRun, err := worker.RunOnce(context.Background()); err != nil || !okRun {
		t.Fatalf("worker RunOnce unrelated users = (%v, %v)", okRun, err)
	}
	if okRun, err := worker.RunOnce(context.Background()); err != nil || okRun {
		t.Fatalf("worker should have no more queued jobs (must not resurrect stopped job), got (%v, %v)", okRun, err)
	}

	// 重授后下载旧的 expOrdersDone 仍必须返回 403 EXPORT_PERMISSION_REVOKED！
	dlRevoked := perform(env.router, http.MethodGet, "/api/admin/exports/"+expOrdersDone.ExportID+"/download", nil, adminAHdrs)
	if dlRevoked.Code != http.StatusForbidden {
		t.Fatalf("download revoked export after regrant = %d, want 403: %s", dlRevoked.Code, dlRevoked.Body.String())
	}
	// 重授后重放旧 request_id 同样返回 403，不复活旧任务！
	replayRevoked := perform(env.router, http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":   models.ExportResourceAdminOrders,
		"scope_mode": models.ExportScopeModeMatching,
		"columns":    []string{"order_no", "status"},
		"format":     models.ExportFormatCSV,
		"request_id": "t16-2-orders-done",
	}, adminAHdrs)
	if replayRevoked.Code != http.StatusForbidden {
		t.Fatalf("idempotent replay of revoked export after regrant = %d, want 403: %s", replayRevoked.Code, replayRevoked.Body.String())
	}
	// 但无关模块 expUsersUnrelated 正常完成并可下载，且在 A02 任务中心可见 download 动作！
	if dlUnrelated := perform(env.router, http.MethodGet, "/api/admin/exports/"+expUsersUnrelated.ExportID+"/download", nil, adminAHdrs); dlUnrelated.Code != http.StatusOK {
		t.Fatalf("download unrelated users export = %d, want 200: %s", dlUnrelated.Code, dlUnrelated.Body.String())
	}
	adminTasksRes := perform(env.router, http.MethodGet, "/api/admin/tasks?kind=export", nil, adminAHdrs)
	if adminTasksRes.Code != http.StatusOK {
		t.Fatalf("list admin export tasks = %d: %s", adminTasksRes.Code, adminTasksRes.Body.String())
	}
	var adminTasksEnv testEnvelope[ConsoleTaskPage]
	_ = json.Unmarshal(adminTasksRes.Body.Bytes(), &adminTasksEnv)
	// A02 过滤掉撤权代次已变化的旧 orders 导出，仅展示仍有效的 expUsersUnrelated。
	if adminTasksEnv.Data.Total != 1 || adminTasksEnv.Data.Items[0].TaskRef != expUsersUnrelated.TaskRef ||
		!slices.Contains(adminTasksEnv.Data.Items[0].AvailableActions, taskActionDownload) ||
		adminTasksEnv.Data.Items[0].DownloadPath != "/api/admin/exports/"+expUsersUnrelated.ExportID+"/download" {
		t.Fatalf("unexpected A02 export tasks: %+v", adminTasksEnv.Data)
	}

	// 5. 过期时间到达但尚未跑物理清理 -> 下载即刻返回 410 Gone (EXPORT_FILE_EXPIRED)，列表与任务中心保留 status=completed, file_status=expired！
	env.clock.Advance(25 * time.Hour)
	expiredDL := perform(env.router, http.MethodGet, "/api/admin/exports/"+expUsersUnrelated.ExportID+"/download", nil, adminAHdrs)
	if expiredDL.Code != http.StatusGone {
		t.Fatalf("download after expiry (before cleanup) = %d, want 410: %s", expiredDL.Code, expiredDL.Body.String())
	}
	var expiredEnv envelope
	_ = json.Unmarshal(expiredDL.Body.Bytes(), &expiredEnv)
	if expiredEnv.Code != ErrorCodeExportFileExpired {
		t.Fatalf("expired code = %q, want %q", expiredEnv.Code, ErrorCodeExportFileExpired)
	}

	expiredDetail := perform(env.router, http.MethodGet, "/api/admin/exports/"+expUsersUnrelated.ExportID, nil, adminAHdrs)
	if expiredDetail.Code != http.StatusOK {
		t.Fatalf("get expired export detail = %d: %s", expiredDetail.Code, expiredDetail.Body.String())
	}
	var expRecEnv testEnvelope[consoleExportRecordDTO]
	_ = json.Unmarshal(expiredDetail.Body.Bytes(), &expRecEnv)
	if expRecEnv.Data.Status != models.ExportStatusCompleted || expRecEnv.Data.FileStatus != models.ExportFileStatusExpired || expRecEnv.Data.Downloadable {
		t.Fatalf("expired export record projection wrong: %+v", expRecEnv.Data)
	}

	expiredTaskDetail := perform(env.router, http.MethodGet, "/api/admin/tasks/"+expUsersUnrelated.TaskRef, nil, adminAHdrs)
	if expiredTaskDetail.Code != http.StatusOK {
		t.Fatalf("get expired task detail = %d: %s", expiredTaskDetail.Code, expiredTaskDetail.Body.String())
	}
	if strings.Contains(expiredTaskDetail.Body.String(), "artifacts/") {
		t.Fatalf("task detail leaked object_key: %s", expiredTaskDetail.Body.String())
	}
	var taskDetailEnv testEnvelope[ConsoleTaskDetail]
	_ = json.Unmarshal(expiredTaskDetail.Body.Bytes(), &taskDetailEnv)
	if taskDetailEnv.Data.Status != taskStatusCompleted || taskDetailEnv.Data.FileStatus != models.ExportFileStatusExpired ||
		slices.Contains(taskDetailEnv.Data.AvailableActions, taskActionDownload) {
		t.Fatalf("expired A02 task detail projection wrong: %+v", taskDetailEnv.Data)
	}

	// 6. W02 个人任务中心包含本人 app_export_<id>，绝不混入管理导出，且不接受他人的引用。
	dom := createShareTestDomain(t, db, "t16-2-w02.test", models.DomainModePrivate, &u1.ID)
	mb1 := createShareTestMailbox(t, db, u1, dom, "m1@t16-2-w02.test")
	mb2 := createShareTestMailbox(t, db, u1, dom, "m2@t16-2-w02.test")
	bt := models.BatchTask{OwnerID: u1.ID, Name: "W02Batch", Mode: "quick", Status: "completed", DurationMinutes: 5}
	_ = db.Create(&bt)
	_ = db.Create(&models.BatchTarget{TaskID: bt.ID, Email: mb1.Email, MailboxID: mb1.ID, Status: "confirmed", Revision: 1})
	_ = db.Create(&models.BatchTarget{TaskID: bt.ID, Email: mb2.Email, MailboxID: mb2.ID, Status: "confirmed", Revision: 1})

	u1Hdrs := env.sessionHeaders(t, u1)
	u2Hdrs := env.sessionHeaders(t, u2)
	appExpRes := perform(env.router, http.MethodPost, "/api/app/exports", map[string]any{
		"resource":   models.ExportResourceAppBatchResults,
		"scope_mode": models.ExportScopeModeMatching,
		"filters":    map[string]any{"task_id": bt.ID},
		"columns":    []string{"id", "email", "status"},
		"format":     models.ExportFormatCSV,
		"request_id": "t16-2-app-w02",
	}, u1Hdrs)
	if appExpRes.Code != http.StatusAccepted {
		t.Fatalf("app export = %d: %s", appExpRes.Code, appExpRes.Body.String())
	}
	var appAcc testEnvelope[consoleExportAcceptedDTO]
	_ = json.Unmarshal(appExpRes.Body.Bytes(), &appAcc)
	if okRun, err := worker.RunOnce(context.Background()); err != nil || !okRun {
		t.Fatalf("worker RunOnce app export = (%v, %v)", okRun, err)
	}

	w02Res := perform(env.router, http.MethodGet, "/api/app/tasks?kind=export", nil, u1Hdrs)
	if w02Res.Code != http.StatusOK {
		t.Fatalf("W02 list export tasks = %d: %s", w02Res.Code, w02Res.Body.String())
	}
	var w02Env testEnvelope[ConsoleTaskPage]
	_ = json.Unmarshal(w02Res.Body.Bytes(), &w02Env)
	if w02Env.Data.Total != 1 || w02Env.Data.Items[0].TaskRef != appAcc.Data.TaskRef ||
		!slices.Contains(w02Env.Data.Items[0].AvailableActions, taskActionDownload) {
		t.Fatalf("unexpected W02 export tasks: %+v", w02Env.Data)
	}
	// 其他用户 u2 不可读取或下载 u1 的个人导出，也不能借 W02 查看。
	if res := perform(env.router, http.MethodGet, "/api/app/exports/"+appAcc.Data.ExportID+"/download", nil, u2Hdrs); res.Code != http.StatusNotFound {
		t.Fatalf("u2 download u1 app export = %d, want 404", res.Code)
	}
	if res := perform(env.router, http.MethodGet, "/api/app/tasks/"+appAcc.Data.TaskRef, nil, u2Hdrs); res.Code != http.StatusNotFound {
		t.Fatalf("u2 get u1 W02 task = %d, want 404", res.Code)
	}
	// 跨视角引用一律 404。
	if res := perform(env.router, http.MethodGet, "/api/admin/tasks/"+appAcc.Data.TaskRef, nil, rootHdrs); res.Code != http.StatusNotFound {
		t.Fatalf("cross-side app ref on admin tasks = %d, want 404", res.Code)
	}
	if res := perform(env.router, http.MethodGet, "/api/app/tasks/"+expUsersUnrelated.TaskRef, nil, adminAHdrs); res.Code != http.StatusNotFound {
		t.Fatalf("cross-side admin ref on app tasks = %d, want 404", res.Code)
	}
}

func TestT16_PermissionMatrixAndRemoteSelfBoundExportIsolation(t *testing.T) {
	now := time.Date(2026, 7, 18, 10, 0, 0, 0, time.UTC)
	env := newT16Env(t, now)
	db := env.db

	owner := createShareTestUser(t, db, "t16-perm-owner@example.test")
	adminExportsWithoutOrders := env.createAdminWithPerms(t, "t16-perm-no-orders@example.test", []string{models.AdminOverview, models.AdminExports})
	adminOrdersWithoutExports := env.createAdminWithPerms(t, "t16-perm-no-exports@example.test", []string{models.AdminOrders})
	adminExportsOnly := env.createAdminWithPerms(t, "t16-perm-only-exports@example.test", []string{models.AdminExports})

	// 准备批量核对任务与 API Key / 任务 Key。
	dom := createShareTestDomain(t, db, "t16-perm.test", models.DomainModePrivate, &owner.ID)
	box := createShareTestMailbox(t, db, owner, dom, "k1@t16-perm.test")
	bt := models.BatchTask{OwnerID: owner.ID, Name: "PermBatch", Mode: "quick", Status: "completed", DurationMinutes: 5}
	_ = db.Create(&bt)
	_ = db.Create(&models.BatchTarget{TaskID: bt.ID, Email: box.Email, MailboxID: box.ID, Status: "confirmed", Revision: 1})

	_, personalKey, err := env.h.APIKeys.CreateFor(&owner.ID, "t16-personal-key", 100, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	_, taskKey, err := env.h.APIKeys.CreateBatchReader(owner.ID, bt.ID, "t16-task-key", 100)
	if err != nil {
		t.Fatal(err)
	}

	// 1. 持有 exports + overview 但无 orders 源权限 -> 403。
	noSrcRes := perform(env.router, http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":   models.ExportResourceAdminOrders,
		"scope_mode": models.ExportScopeModeMatching,
		"columns":    []string{"order_no"},
		"format":     models.ExportFormatCSV,
		"request_id": "t16-perm-1",
	}, env.sessionHeaders(t, adminExportsWithoutOrders))
	if noSrcRes.Code != http.StatusForbidden {
		t.Fatalf("admin without source module perm = %d, want 403: %s", noSrcRes.Code, noSrcRes.Body.String())
	}

	// 2. 持有 orders 源权限但无 exports -> 路由层隐匿 404（绝不放行）。
	noExportsRes := perform(env.router, http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":   models.ExportResourceAdminOrders,
		"scope_mode": models.ExportScopeModeMatching,
		"columns":    []string{"order_no"},
		"format":     models.ExportFormatCSV,
		"request_id": "t16-perm-2",
	}, env.sessionHeaders(t, adminOrdersWithoutExports))
	if noExportsRes.Code != http.StatusNotFound {
		t.Fatalf("admin without exports perm = %d, want 404: %s", noExportsRes.Code, noExportsRes.Body.String())
	}

	// 3. 仅有 exports 无业务权限 -> 路由层隐匿 404。
	exportsOnlyRes := perform(env.router, http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":   models.ExportResourceAdminOrders,
		"scope_mode": models.ExportScopeModeMatching,
		"columns":    []string{"order_no"},
		"format":     models.ExportFormatCSV,
		"request_id": "t16-perm-3",
	}, env.sessionHeaders(t, adminExportsOnly))
	if exportsOnlyRes.Code != http.StatusNotFound {
		t.Fatalf("exports-only admin = %d, want 404: %s", exportsOnlyRes.Code, exportsOnlyRes.Body.String())
	}

	// 4. 个人 API Key 与批量核对任务 Key 均不可调用 /api/app/exports*（仅会话可用）。
	for label, key := range map[string]string{"personal_key": personalKey, "task_key": taskKey} {
		hdrs := map[string]string{"X-API-Key": key}
		if res := perform(env.router, http.MethodPost, "/api/app/exports", map[string]any{
			"resource":   models.ExportResourceAppBatchResults,
			"scope_mode": models.ExportScopeModeMatching,
			"filters":    map[string]any{"task_id": bt.ID},
			"columns":    []string{"id", "email"},
			"format":     models.ExportFormatCSV,
			"request_id": "t16-key-" + label,
		}, hdrs); res.Code != http.StatusUnauthorized && res.Code != http.StatusForbidden {
			t.Fatalf("%s POST /api/app/exports = %d, want 401/403", label, res.Code)
		}
		if res := perform(env.router, http.MethodGet, "/api/app/exports", nil, hdrs); res.Code != http.StatusUnauthorized && res.Code != http.StatusForbidden {
			t.Fatalf("%s GET /api/app/exports = %d, want 401/403", label, res.Code)
		}
	}

	// 5. 跨视角资源提交一律 400。
	ownerHdrs := env.sessionHeaders(t, owner)
	if res := perform(env.router, http.MethodPost, "/api/app/exports", map[string]any{
		"resource":   models.ExportResourceAdminOrders,
		"scope_mode": models.ExportScopeModeMatching,
		"columns":    []string{"order_no"},
		"format":     models.ExportFormatCSV,
		"request_id": "t16-cross-1",
	}, ownerHdrs); res.Code != http.StatusBadRequest {
		t.Fatalf("app route with admin resource = %d, want 400", res.Code)
	}
	if res := perform(env.router, http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":   models.ExportResourceAppBatchResults,
		"scope_mode": models.ExportScopeModeMatching,
		"filters":    map[string]any{"task_id": bt.ID},
		"columns":    []string{"id"},
		"format":     models.ExportFormatCSV,
		"request_id": "t16-cross-2",
	}, env.sessionHeaders(t, env.root)); res.Code != http.StatusBadRequest {
		t.Fatalf("admin route with app resource = %d, want 400", res.Code)
	}

	// 6. 自绑外部账号凭据导出完全独立不受统一导出影响，且绝不作为统一导出数据集开放。
	if res := perform(env.router, http.MethodPost, "/api/app/exports", map[string]any{
		"resource":   "remote_connections",
		"scope_mode": models.ExportScopeModeMatching,
		"columns":    []string{"address"},
		"format":     models.ExportFormatCSV,
		"request_id": "t16-forbid-remote",
	}, ownerHdrs); res.Code != http.StatusBadRequest {
		t.Fatalf("remote_connections on unified export = %d, want 400", res.Code)
	}
	selfConn := models.RemoteConnection{
		OwnerID: owner.ID, ProviderKind: "gmail_imap", Address: "independent-self@gmail.com",
		SecretKind: "app_password", SecretCipher: "app-pass-123", AccessMode: models.RemoteAccessModeSelfBound, Status: "healthy",
	}
	if err := db.Create(&selfConn).Error; err != nil {
		t.Fatal(err)
	}
	verifyRes := perform(env.router, http.MethodPost, "/api/remote-connections/export/verify", map[string]any{
		"login_password": "password123",
	}, ownerHdrs)
	if verifyRes.Code != http.StatusOK {
		t.Fatalf("remote export verify = %d: %s", verifyRes.Code, verifyRes.Body.String())
	}
	var verifyEnv testEnvelope[struct {
		VerifyToken string `json:"verify_token"`
	}]
	_ = json.Unmarshal(verifyRes.Body.Bytes(), &verifyEnv)
	exportSelfRes := perform(env.router, http.MethodPost, "/api/remote-connections/export-selected?family=gmail", map[string]any{
		"ids":          []uint{selfConn.ID},
		"verify_token": verifyEnv.Data.VerifyToken,
	}, ownerHdrs)
	if exportSelfRes.Code != http.StatusOK || !strings.Contains(exportSelfRes.Body.String(), "independent-self@gmail.com") {
		t.Fatalf("independent remote export failed: %d %s", exportSelfRes.Code, exportSelfRes.Body.String())
	}
}
