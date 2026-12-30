package pgtest

import (
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	"jovemail/internal/db"
	"jovemail/internal/events"
	"jovemail/internal/exportstore"
	httpapi "jovemail/internal/http"
	"jovemail/internal/jobs"
	"jovemail/internal/models"
	"jovemail/internal/ratelimit"

	"gorm.io/gorm"
)

type pgT16Clock struct {
	unixNano atomic.Int64
}

func newPGT16Clock(t time.Time) *pgT16Clock {
	c := &pgT16Clock{}
	c.unixNano.Store(t.UTC().UnixNano())
	return c
}

func (c *pgT16Clock) Now() time.Time {
	return time.Unix(0, c.unixNano.Load()).UTC()
}

func (c *pgT16Clock) Advance(d time.Duration) {
	c.unixNano.Add(int64(d))
}

type pgT16Fixture struct {
	conn   *gorm.DB
	store  *exportstore.Store
	clock  *pgT16Clock
	h      *httpapi.Handler
	router http.Handler
	root   models.User
	now    time.Time
}

func newPGT16Fixture(t *testing.T) *pgT16Fixture {
	t.Helper()
	conn := openPostgres(t)
	now := time.Date(2026, 7, 20, 10, 0, 0, 0, time.UTC)
	root := models.User{
		Email:         "pg-t16-root@example.test",
		PasswordHash:  "x",
		Role:          models.UserRoleAdmin,
		IsRoot:        true,
		Enabled:       true,
		EmailVerified: true,
	}
	requirePG(t, conn.Create(&root).Error)
	cal, calRow, err := db.ConfirmSiteCalendar(conn, "Asia/Shanghai", &root.ID, models.SiteCalendarSourceInstall, now)
	requirePG(t, err)

	store, err := exportstore.New(t.TempDir())
	requirePG(t, err)
	clk := newPGT16Clock(now)

	var rlStep atomic.Int64
	h := &httpapi.Handler{
		Config: config.Config{
			DevMode:           false,
			PublicBaseURL:     "https://mail.example.test",
			SessionSecret:     "pg-t16-session-secret",
			FrontendDist:      t.TempDir(),
			ExportStorageRoot: store.Root,
			ExportWorkerMode:  "local",
		},
		DB:                conn,
		Sessions:          auth.NewSessionService("pg-t16-session-secret", conn),
		APIKeys:           auth.APIKeyService{DB: conn, Calendar: cal},
		Hub:               events.NewHub(),
		ExportStore:       store,
		ExportSyncMaxRows: 1,
		Clock:             clk,
		RateLimiter: ratelimit.NewWithOptions(ratelimit.Options{
			Now: func() time.Time {
				return now.Add(time.Duration(rlStep.Add(1)) * 10 * time.Second)
			},
		}),
	}
	h.SetCalendarWithRecord(cal, calRow)
	return &pgT16Fixture{
		conn:   conn,
		store:  store,
		clock:  clk,
		h:      h,
		router: httpapi.NewRouter(h),
		root:   root,
		now:    now,
	}
}

func (f *pgT16Fixture) headers(t *testing.T, u models.User) map[string]string {
	t.Helper()
	tok, err := f.h.Sessions.Create(u.ID, u.Role, time.Hour)
	requirePG(t, err)
	return map[string]string{
		"Cookie":                      "jovemail_session=" + tok,
		"Sec-Fetch-Site":              "same-origin",
		httpapi.ConsoleContractHeader: httpapi.ConsoleContractVersion,
	}
}

func (f *pgT16Fixture) doJSON(method, path string, body any, headers map[string]string) *httptest.ResponseRecorder {
	var reader *bytes.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		reader = bytes.NewReader(raw)
	} else {
		reader = bytes.NewReader(nil)
	}
	req := httptest.NewRequestWithContext(context.Background(), method, path, reader)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	f.router.ServeHTTP(rec, req)
	return rec
}

func TestPostgresT16Migration000034EmptyAndDoubleAutoMigrate(t *testing.T) {
	name := createTestDatabase(t)
	for pass := 1; pass <= 2; pass++ {
		conn := connectPostgres(t, name)
		requirePG(t, db.AutoMigrate(conn))
		requirePG(t, db.RunMigrations(conn))
		requirePG(t, db.EnsureExportSchema(conn))

		var ok bool
		requirePG(t, conn.Raw(`SELECT
			EXISTS (SELECT 1 FROM schema_migrations WHERE version = 34 AND name = 'exports_and_permission_revocations')
			AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'user_permission_revocations')
			AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'export_jobs')
			AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'export_job_scope_targets')
			AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'export_objects')
			AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'idx_export_jobs_scope_initiator_req'::regclass AND indisunique AND indisvalid)
			AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'idx_export_jobs_scope_initiator_accepted_id'::regclass AND indisvalid)
			AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'idx_export_jobs_queue'::regclass AND indisvalid)
			AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'idx_export_jobs_file_expires'::regclass AND indisvalid)
			AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'idx_export_objects_state_delete_after'::regclass AND indisvalid)`).Scan(&ok).Error)
		if !ok {
			t.Fatalf("pass %d: migration 000034 tables or indexes missing/invalid", pass)
		}
	}
}

func TestPostgresT16RepeatableReadSnapshotRevokeNoResurrectionEscalationAndExpiry410(t *testing.T) {
	f := newPGT16Fixture(t)
	conn := f.conn

	// 1. 准备角色与订单数据。
	adminA := models.User{
		Email: "pg-t16-admin-a@example.test", PasswordHash: "x", Role: models.UserRoleAdmin,
		AdminPermissions: models.AdminPermissions{models.AdminOrders, models.AdminUsers, models.AdminExports},
		Enabled:          true, EmailVerified: true,
	}
	user1 := models.User{
		Email: "pg-t16-u1@example.test", PasswordHash: "x", Role: models.UserRoleUser,
		Enabled: true, EmailVerified: true,
	}
	user2 := models.User{
		Email: "pg-t16-u2@example.test", PasswordHash: "x", Role: models.UserRoleUser,
		Enabled: true, EmailVerified: true,
	}
	for _, u := range []*models.User{&adminA, &user1, &user2} {
		requirePG(t, conn.Create(u).Error)
	}

	plan := models.Plan{Code: "pg_t16_pro", Name: "PG Pro", PriceMonthlyCents: 2999, DurationDays: 30, IsActive: true, QuotaJSON: `{}`}
	requirePG(t, conn.Create(&plan).Error)

	o1 := models.Order{OrderNo: "0008001", UserID: user1.ID, PlanID: plan.ID, Kind: "plan", AmountCents: 1500, Status: models.OrderStatusPaid, Provider: models.PaymentProviderManual, CreatedAt: f.now.Add(-2 * time.Hour)}
	o2 := models.Order{OrderNo: "0008002", UserID: user2.ID, PlanID: plan.ID, Kind: "plan", AmountCents: 2500, Status: models.OrderStatusPaid, Provider: models.PaymentProviderManual, CreatedAt: f.now.Add(-time.Hour)}
	requirePG(t, conn.Create(&o1).Error)
	requirePG(t, conn.Create(&o2).Error)

	rootHdrs := f.headers(t, f.root)
	adminAHdrs := f.headers(t, adminA)
	worker := jobs.NewExportWorker(jobs.ExportWorkerConfig{
		DB:       conn,
		Store:    f.store,
		Clock:    f.clock,
		WorkerID: "pg-t16-worker",
	})

	// 2. REPEATABLE READ T0 快照一致性：受理后改值删行，下载仍得 T0 快照。
	recOrders := f.doJSON(http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":   models.ExportResourceAdminOrders,
		"scope_mode": models.ExportScopeModeMatching,
		"columns":    []string{"order_no", "amount_cents", "status"},
		"format":     models.ExportFormatCSV,
		"sort":       "order_no",
		"direction":  "asc",
		"request_id": "pg-t16-orders-t0",
	}, adminAHdrs)
	if recOrders.Code != http.StatusAccepted {
		t.Fatalf("PG orders async = %d: %s", recOrders.Code, recOrders.Body.String())
	}
	var ordersAcc struct {
		Data struct {
			ExportID string `json:"export_id"`
			TaskRef  string `json:"task_ref"`
		} `json:"data"`
	}
	requirePG(t, json.Unmarshal(recOrders.Body.Bytes(), &ordersAcc))

	// 受理后改值与删行。
	requirePG(t, conn.Model(&o1).Updates(map[string]any{"amount_cents": 99999, "status": models.OrderStatusCancelled}).Error)
	requirePG(t, conn.Delete(&o2).Error)

	processed, err := worker.RunOnce(context.Background())
	requirePG(t, err)
	if !processed {
		t.Fatal("expected worker to process orders export")
	}

	dlOrders := f.doJSON(http.MethodGet, "/api/admin/exports/"+ordersAcc.Data.ExportID+"/download", nil, adminAHdrs)
	if dlOrders.Code != http.StatusOK {
		t.Fatalf("PG download orders = %d: %s", dlOrders.Code, dlOrders.Body.String())
	}
	body := dlOrders.Body.Bytes()
	if len(body) < 3 || body[0] != 0xEF || body[1] != 0xBB || body[2] != 0xBF {
		t.Fatal("PG CSV missing UTF-8 BOM")
	}
	rows, err := csv.NewReader(bytes.NewReader(body[3:])).ReadAll()
	requirePG(t, err)
	if len(rows) != 3 || rows[1][0] != "0008001" || rows[1][1] != "15.00" || rows[1][2] != "paid" || rows[2][0] != "0008002" {
		t.Fatalf("PG REPEATABLE READ T0 snapshot mismatch: %v", rows)
	}

	// Root 不可查看或下载 AdminA 的导出。
	if rootDL := f.doJSON(http.MethodGet, "/api/admin/exports/"+ordersAcc.Data.ExportID+"/download", nil, rootHdrs); rootDL.Code != http.StatusNotFound {
		t.Fatalf("PG Root download adminA export = %d, want 404", rootDL.Code)
	}

	// 3. 撤权再授不复活：先补一条订单确保触发异步排队，撤 orders 再立刻重授，验证旧排队停止且已发成品下载返 403。
	o3 := models.Order{OrderNo: "0008003", UserID: user1.ID, PlanID: plan.ID, Kind: "plan", AmountCents: 3500, Status: models.OrderStatusPaid, Provider: models.PaymentProviderManual, CreatedAt: f.now}
	requirePG(t, conn.Create(&o3).Error)
	recOrdersQ := f.doJSON(http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":   models.ExportResourceAdminOrders,
		"scope_mode": models.ExportScopeModeMatching,
		"columns":    []string{"order_no"},
		"format":     models.ExportFormatCSV,
		"request_id": "pg-t16-orders-queued",
	}, adminAHdrs)
	if recOrdersQ.Code != http.StatusAccepted {
		t.Fatalf("PG orders queued = %d: %s", recOrdersQ.Code, recOrdersQ.Body.String())
	}
	var ordersQAcc struct {
		Data struct {
			ExportID string `json:"export_id"`
		} `json:"data"`
	}
	requirePG(t, json.Unmarshal(recOrdersQ.Body.Bytes(), &ordersQAcc))

	revokeRec := f.doJSON(http.MethodPut, "/api/admin/users/"+strconv.FormatUint(uint64(adminA.ID), 10)+"/authorization", map[string]any{
		"role":                    models.UserRoleAdmin,
		"admin_permissions":       []string{models.AdminUsers, models.AdminExports},
		"expected_authz_revision": 1,
	}, rootHdrs)
	if revokeRec.Code != http.StatusOK {
		t.Fatalf("PG revoke orders = %d: %s", revokeRec.Code, revokeRec.Body.String())
	}
	regrantRec := f.doJSON(http.MethodPut, "/api/admin/users/"+strconv.FormatUint(uint64(adminA.ID), 10)+"/authorization", map[string]any{
		"role":                    models.UserRoleAdmin,
		"admin_permissions":       []string{models.AdminOrders, models.AdminUsers, models.AdminExports},
		"expected_authz_revision": 2,
	}, rootHdrs)
	if regrantRec.Code != http.StatusOK {
		t.Fatalf("PG regrant orders = %d: %s", regrantRec.Code, regrantRec.Body.String())
	}

	processed, err = worker.RunOnce(context.Background())
	requirePG(t, err)
	if processed {
		t.Fatal("PG worker resurrected revoked orders export after regrant")
	}
	if dlAfterRegrant := f.doJSON(http.MethodGet, "/api/admin/exports/"+ordersAcc.Data.ExportID+"/download", nil, adminAHdrs); dlAfterRegrant.Code != http.StatusForbidden {
		t.Fatalf("PG download old export after revoke+regrant = %d, want 403: %s", dlAfterRegrant.Code, dlAfterRegrant.Body.String())
	}

	// 4. 非 Root 导出 admin_users 后目标升为管理员 -> 整份拒绝 403 EXPORT_SCOPE_REVOKED。
	recUsers := f.doJSON(http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":   models.ExportResourceAdminUsers,
		"scope_mode": models.ExportScopeModeMatching,
		"columns":    []string{"id", "email"},
		"format":     models.ExportFormatCSV,
		"request_id": "pg-t16-users-esc",
	}, adminAHdrs)
	if recUsers.Code != http.StatusAccepted {
		t.Fatalf("PG users export = %d: %s", recUsers.Code, recUsers.Body.String())
	}
	var usersAcc struct {
		Data struct {
			ExportID string `json:"export_id"`
		} `json:"data"`
	}
	requirePG(t, json.Unmarshal(recUsers.Body.Bytes(), &usersAcc))
	processed, err = worker.RunOnce(context.Background())
	requirePG(t, err)
	if !processed {
		t.Fatal("expected worker to process users export")
	}

	promoteRec := f.doJSON(http.MethodPut, "/api/admin/users/"+strconv.FormatUint(uint64(user2.ID), 10)+"/authorization", map[string]any{
		"role":                    models.UserRoleAdmin,
		"admin_permissions":       []string{models.AdminOverview},
		"expected_authz_revision": 1,
	}, rootHdrs)
	if promoteRec.Code != http.StatusOK {
		t.Fatalf("PG promote user2 = %d: %s", promoteRec.Code, promoteRec.Body.String())
	}
	if dlEsc := f.doJSON(http.MethodGet, "/api/admin/exports/"+usersAcc.Data.ExportID+"/download", nil, adminAHdrs); dlEsc.Code != http.StatusForbidden {
		t.Fatalf("PG download escalated users export = %d, want 403: %s", dlEsc.Code, dlEsc.Body.String())
	}

	// 5. 过期未清理仍立即返回 410 Gone (EXPORT_FILE_EXPIRED)。
	recFresh := f.doJSON(http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":   models.ExportResourceAdminOrders,
		"scope_mode": models.ExportScopeModeMatching,
		"columns":    []string{"order_no"},
		"format":     models.ExportFormatCSV,
		"request_id": "pg-t16-expiry-410",
	}, adminAHdrs)
	if recFresh.Code != http.StatusAccepted {
		t.Fatalf("PG fresh orders export = %d: %s", recFresh.Code, recFresh.Body.String())
	}
	var freshAcc struct {
		Data struct {
			ExportID string `json:"export_id"`
		} `json:"data"`
	}
	requirePG(t, json.Unmarshal(recFresh.Body.Bytes(), &freshAcc))
	processed, err = worker.RunOnce(context.Background())
	requirePG(t, err)
	if !processed {
		t.Fatal("expected worker to process fresh export")
	}
	if dlValid := f.doJSON(http.MethodGet, "/api/admin/exports/"+freshAcc.Data.ExportID+"/download", nil, adminAHdrs); dlValid.Code != http.StatusOK {
		t.Fatalf("PG download before expiry = %d, want 200", dlValid.Code)
	}
	f.clock.Advance(25 * time.Hour)
	dlExpired := f.doJSON(http.MethodGet, "/api/admin/exports/"+freshAcc.Data.ExportID+"/download", nil, adminAHdrs)
	if dlExpired.Code != http.StatusGone {
		t.Fatalf("PG download after expiry = %d, want 410: %s", dlExpired.Code, dlExpired.Body.String())
	}
	var expEnv struct {
		Code string `json:"code"`
	}
	requirePG(t, json.Unmarshal(dlExpired.Body.Bytes(), &expEnv))
	if expEnv.Code != httpapi.ErrorCodeExportFileExpired {
		t.Fatalf("PG expired code = %q, want %q", expEnv.Code, httpapi.ErrorCodeExportFileExpired)
	}
}
