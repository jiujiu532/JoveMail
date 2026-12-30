package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	appdb "jovemail/internal/db"
	"jovemail/internal/events"
	"jovemail/internal/jobs"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/ratelimit"
	"jovemail/internal/remotesync"

	"gorm.io/gorm"
)

type t17AtomicClock struct {
	unixNano atomic.Int64
}

func newT17AtomicClock(start time.Time) *t17AtomicClock {
	c := &t17AtomicClock{}
	c.unixNano.Store(start.UTC().UnixNano())
	return c
}

func (c *t17AtomicClock) Now() time.Time {
	return time.Unix(0, c.unixNano.Load()).UTC()
}

func (c *t17AtomicClock) Advance(d time.Duration) {
	c.unixNano.Add(int64(d))
}

type t17Env struct {
	db     *gorm.DB
	clock  *t17AtomicClock
	h      *Handler
	router http.Handler
	root   models.User
}

func newT17Env(t *testing.T, start time.Time, configure func(*config.Config)) *t17Env {
	t.Helper()
	db := httpTestDB(t)
	if err := db.AutoMigrate(
		&models.RemoteRefreshJobItem{},
		&models.RemoteConnectionSyncLease{},
		&models.ExportJob{},
		&models.StorageIdentity{},
		&models.WorkerRoleState{},
		&models.WorkerInstance{},
		&models.RuntimeEvent{},
	); err != nil {
		t.Fatalf("migrate t17 tables: %v", err)
	}
	if err := appdb.EnsureWorkerRuntimeSchema(db); err != nil {
		t.Fatalf("ensure worker runtime schema: %v", err)
	}
	createInstalledAdmin(t, db)
	var root models.User
	if err := db.Where("is_root = ?", true).First(&root).Error; err != nil {
		t.Fatalf("load root user: %v", err)
	}

	cfg := config.Config{
		DevMode:       false,
		PublicBaseURL: "https://mail.example.test",
		SessionSecret: "t17-session-secret",
		FrontendDist:  t.TempDir(),
	}
	if configure != nil {
		configure(&cfg)
	}

	clk := newT17AtomicClock(start)
	var rlStep atomic.Int64
	h := &Handler{
		Config:   cfg,
		DB:       db,
		APIKeys:  auth.APIKeyService{DB: db},
		Sessions: auth.NewSessionService("t17-session-secret", db),
		Hub:      events.NewHub(),
		Clock:    clk,
		RateLimiter: ratelimit.NewWithOptions(ratelimit.Options{
			Now: func() time.Time {
				return start.Add(time.Duration(rlStep.Add(1)) * 10 * time.Second)
			},
		}),
	}
	h.SetCalendar(localday.SystemLocal())
	return &t17Env{
		db:     db,
		clock:  clk,
		h:      h,
		router: NewRouter(h),
		root:   root,
	}
}

func (e *t17Env) sessionHeaders(t *testing.T, u models.User) map[string]string {
	t.Helper()
	tok, err := e.h.Sessions.Create(u.ID, u.Role, time.Hour)
	if err != nil {
		t.Fatalf("create session token: %v", err)
	}
	return map[string]string{
		"Cookie":              "jovemail_session=" + tok,
		"Sec-Fetch-Site":      "same-origin",
		ConsoleContractHeader: ConsoleContractVersion,
	}
}

func TestT17AdminWorkerStatusAuthMatrixAndZeroLeak(t *testing.T) {
	now := time.Date(2026, 12, 30, 10, 0, 0, 0, time.UTC)
	env := newT17Env(t, now, func(cfg *config.Config) {
		cfg.RefreshWorkerMode = models.WorkerModeExternal
	})

	expectedSchemaRaw, err := appdb.ExpectedSchemaVersion(env.db)
	if err != nil {
		t.Fatalf("expected schema version: %v", err)
	}
	expectedSchema := appdb.SafeUint64ToInt64(expectedSchemaRaw)

	// 写入包含主机名与实例 ID 的真实节点行，验证即便对 Root 响应也绝不泄露拓扑/主机名。
	inst := models.WorkerInstance{
		WorkerID:        "sensitive-worker-id-01",
		Roles:           models.WorkerRoleRefresh,
		Hostname:        "prod-worker-internal-01.lan",
		AppVersion:      "1.2.3",
		SchemaVersion:   expectedSchema,
		ConfigEpochJSON: `{"refresh":1}`,
		Status:          models.WorkerInstanceStatusReady,
		StartedAt:       now.Add(-time.Hour),
		LastHeartbeatAt: now.Add(-5 * time.Second),
		UpdatedAt:       now.Add(-5 * time.Second),
	}
	if err := env.db.Create(&inst).Error; err != nil {
		t.Fatalf("seed worker instance: %v", err)
	}

	ordinary := createShareTestUser(t, env.db, "t17-ordinary@example.test")
	nonRootAdmin := createShareTestUser(t, env.db, "t17-nonroot-admin@example.test")
	if err := env.db.Model(&nonRootAdmin).Updates(map[string]any{
		"role":              models.UserRoleAdmin,
		"admin_permissions": `["overview","domains","exports"]`,
	}).Error; err != nil {
		t.Fatalf("promote non-root admin: %v", err)
	}
	if err := env.db.First(&nonRootAdmin, nonRootAdmin.ID).Error; err != nil {
		t.Fatalf("reload non-root admin: %v", err)
	}

	apiKeySvc := auth.APIKeyService{DB: env.db}
	_, userAPIKey, err := apiKeySvc.CreateFor(&ordinary.ID, "t17-user-key", 100, 0, nil)
	if err != nil {
		t.Fatalf("create user api key: %v", err)
	}
	_, rootAPIKey, err := apiKeySvc.CreateFor(&env.root.ID, "t17-root-key", 100, 0, nil)
	if err != nil {
		t.Fatalf("create root api key: %v", err)
	}

	deniedCases := []struct {
		name    string
		headers map[string]string
	}{
		{name: "anonymous", headers: nil},
		{name: "ordinary_user", headers: env.sessionHeaders(t, ordinary)},
		{name: "non_root_admin_overview_domains_exports", headers: env.sessionHeaders(t, nonRootAdmin)},
		{name: "ordinary_api_key", headers: map[string]string{"X-API-Key": userAPIKey}},
		{name: "root_api_key", headers: map[string]string{"X-API-Key": rootAPIKey}},
	}
	for _, tc := range deniedCases {
		res := perform(env.router, http.MethodGet, "/api/admin/workers/status", nil, tc.headers)
		if res.Code != http.StatusNotFound {
			t.Fatalf("%s GET /api/admin/workers/status = %d, want 404: %s", tc.name, res.Code, res.Body.String())
		}
		body := res.Body.String()
		for _, forbidden := range []string{
			"sensitive-worker-id-01",
			"prod-worker-internal-01.lan",
			"healthy_instances",
			"offline_roles",
			"config_epoch",
		} {
			if strings.Contains(body, forbidden) {
				t.Fatalf("%s denied response leaked %q: %s", tc.name, forbidden, body)
			}
		}
	}

	// Root 会话正常返回 200，且响应零主机名/实例 ID 拓扑泄漏。
	rootRes := perform(env.router, http.MethodGet, "/api/admin/workers/status", nil, env.sessionHeaders(t, env.root))
	if rootRes.Code != http.StatusOK {
		t.Fatalf("root GET /api/admin/workers/status = %d, want 200: %s", rootRes.Code, rootRes.Body.String())
	}
	rawBody := rootRes.Body.String()
	for _, forbidden := range []string{
		"sensitive-worker-id-01",
		"prod-worker-internal-01.lan",
		"hostname",
		"worker_id",
		"app_version",
	} {
		if strings.Contains(rawBody, forbidden) {
			t.Fatalf("root worker status leaked internal instance field %q: %s", forbidden, rawBody)
		}
	}
}

func TestT17AdminWorkerStatusBusinessSemanticsAndFreshness(t *testing.T) {
	now := time.Date(2026, 12, 30, 11, 0, 0, 0, time.UTC)

	t.Run("default_all_local", func(t *testing.T) {
		env := newT17Env(t, now, nil)
		res := perform(env.router, http.MethodGet, "/api/admin/workers/status", nil, env.sessionHeaders(t, env.root))
		if res.Code != http.StatusOK {
			t.Fatalf("all-local status = %d: %s", res.Code, res.Body.String())
		}
		if !strings.Contains(res.Body.String(), `"offline_roles":[]`) {
			t.Fatalf("offline_roles must serialize as empty array [], got: %s", res.Body.String())
		}
		var body testEnvelope[AdminWorkerStatusResponse]
		if err := json.Unmarshal(res.Body.Bytes(), &body); err != nil {
			t.Fatalf("decode response: %v", err)
		}
		if !body.Success {
			t.Fatalf("expected success=true, got %+v", body)
		}
		data := body.Data
		if data.HasExternalRoles || data.HasOfflineExternalRoles || len(data.OfflineRoles) != 0 {
			t.Fatalf("unexpected all-local flags: %+v", data)
		}
		if !data.CheckedAt.Equal(now) {
			t.Fatalf("checked_at = %v, want %v", data.CheckedAt, now)
		}
		wantOrder := models.AllWorkerRoles()
		if len(data.Roles) != len(wantOrder) {
			t.Fatalf("roles len = %d, want %d", len(data.Roles), len(wantOrder))
		}
		for i, wantRole := range wantOrder {
			got := data.Roles[i]
			if got.Role != wantRole || got.Mode != models.WorkerModeLocal || got.ConfigEpoch != 1 ||
				!got.Online || got.HealthyInstances != 0 || got.DrainingInstances != 0 || got.WaitingJobs != 0 {
				t.Fatalf("role[%d] = %+v, want local online epoch=1", i, got)
			}
		}
	})

	t.Run("external_offline_waiting_jobs_and_instance_filtering", func(t *testing.T) {
		env := newT17Env(t, now, func(cfg *config.Config) {
			cfg.RefreshWorkerMode = models.WorkerModeExternal
			cfg.ExportWorkerMode = models.WorkerModeExternal
		})

		refreshState, err := appdb.SyncWorkerRoleMode(env.db, models.WorkerRoleRefresh, models.WorkerModeExternal, now)
		if err != nil {
			t.Fatalf("sync refresh role mode: %v", err)
		}
		exportState, err := appdb.SyncWorkerRoleMode(env.db, models.WorkerRoleExport, models.WorkerModeExternal, now)
		if err != nil {
			t.Fatalf("sync export role mode: %v", err)
		}
		if refreshState.ConfigEpoch != 2 || exportState.ConfigEpoch != 2 {
			t.Fatalf("expected config_epoch=2 after local->external switch, got refresh=%d export=%d",
				refreshState.ConfigEpoch, exportState.ConfigEpoch)
		}

		// 预置 4 类待处理作业及不应计入的干扰项。
		for _, item := range []models.InboundSpoolItem{
			{MessageID: "sp-1", Recipient: "a@example.test", RawStorageKey: "k1", Status: models.SpoolStatusPending},
			{MessageID: "sp-2", Recipient: "b@example.test", RawStorageKey: "k2", Status: models.SpoolStatusPending},
			{MessageID: "sp-3", Recipient: "c@example.test", RawStorageKey: "k3", Status: models.SpoolStatusProcessing},
			{MessageID: "sp-4", Recipient: "d@example.test", RawStorageKey: "k4", Status: models.SpoolStatusCompleted},
			{MessageID: "sp-5", Recipient: "e@example.test", RawStorageKey: "k5", Status: models.SpoolStatusFailed},
		} {
			if err := env.db.Create(&item).Error; err != nil {
				t.Fatalf("seed spool item: %v", err)
			}
		}
		for _, job := range []models.RemoteRefreshJob{
			{OwnerID: env.root.ID, Family: models.RemoteFamilyOutlook, Status: "waiting_worker", StopRequested: false, Total: 1},
			{OwnerID: env.root.ID, Family: models.RemoteFamilyOutlook, Status: "queued", StopRequested: false, Total: 1},
			{OwnerID: env.root.ID, Family: models.RemoteFamilyGmail, Status: "pending", StopRequested: false, Total: 1},
			{OwnerID: env.root.ID, Family: models.RemoteFamilyGmail, Status: "waiting_worker", StopRequested: true, Total: 1},
			{OwnerID: env.root.ID, Family: models.RemoteFamilyGmail, Status: "running", StopRequested: false, Total: 1},
			{OwnerID: env.root.ID, Family: models.RemoteFamilyGmail, Status: "completed", StopRequested: false, Total: 1},
		} {
			if err := env.db.Create(&job).Error; err != nil {
				t.Fatalf("seed refresh job: %v", err)
			}
		}
		for _, task := range []models.BatchTask{
			{OwnerID: env.root.ID, Name: "t-run", Mode: "quick", DurationMinutes: 5, Status: "running"},
			{OwnerID: env.root.ID, Name: "t-chk", Mode: "quick", DurationMinutes: 5, Status: "checking"},
			{OwnerID: env.root.ID, Name: "t-draft", Mode: "quick", DurationMinutes: 5, Status: "draft"},
			{OwnerID: env.root.ID, Name: "t-done", Mode: "quick", DurationMinutes: 5, Status: "completed"},
			{OwnerID: env.root.ID, Name: "t-stop", Mode: "quick", DurationMinutes: 5, Status: "stopped"},
		} {
			if err := env.db.Create(&task).Error; err != nil {
				t.Fatalf("seed batch task: %v", err)
			}
		}
		for idx, exp := range []models.ExportJob{
			{Scope: models.ExportScopeAdmin, InitiatorID: env.root.ID, Dataset: models.ExportResourceAdminOrders, RequestID: "e1", RequestFingerprint: "fp1", AcceptedAt: now, QueuedAt: now, ScopeMode: models.ExportScopeModeMatching, Format: models.ExportFormatCSV, ColumnsJSON: `["order_no"]`, Status: models.ExportStatusWaitingWorker, StopRequested: false},
			{Scope: models.ExportScopeAdmin, InitiatorID: env.root.ID, Dataset: models.ExportResourceAdminOrders, RequestID: "e2", RequestFingerprint: "fp2", AcceptedAt: now, QueuedAt: now, ScopeMode: models.ExportScopeModeMatching, Format: models.ExportFormatCSV, ColumnsJSON: `["order_no"]`, Status: models.ExportStatusQueued, StopRequested: false},
			{Scope: models.ExportScopeAdmin, InitiatorID: env.root.ID, Dataset: models.ExportResourceAdminOrders, RequestID: "e3", RequestFingerprint: "fp3", AcceptedAt: now, QueuedAt: now, ScopeMode: models.ExportScopeModeMatching, Format: models.ExportFormatCSV, ColumnsJSON: `["order_no"]`, Status: models.ExportStatusWaitingWorker, StopRequested: true},
			{Scope: models.ExportScopeAdmin, InitiatorID: env.root.ID, Dataset: models.ExportResourceAdminOrders, RequestID: "e4", RequestFingerprint: "fp4", AcceptedAt: now, QueuedAt: now, ScopeMode: models.ExportScopeModeMatching, Format: models.ExportFormatCSV, ColumnsJSON: `["order_no"]`, Status: models.ExportStatusRunning, StopRequested: false},
			{Scope: models.ExportScopeAdmin, InitiatorID: env.root.ID, Dataset: models.ExportResourceAdminOrders, RequestID: "e5", RequestFingerprint: "fp5", AcceptedAt: now, QueuedAt: now, ScopeMode: models.ExportScopeModeMatching, Format: models.ExportFormatCSV, ColumnsJSON: `["order_no"]`, Status: models.ExportStatusCompleted, StopRequested: false},
		} {
			if err := env.db.Create(&exp).Error; err != nil {
				t.Fatalf("seed export job %d: %v", idx, err)
			}
		}

		rootHdrs := env.sessionHeaders(t, env.root)
		fetchStatus := func() (AdminWorkerStatusResponse, string) {
			t.Helper()
			res := perform(env.router, http.MethodGet, "/api/admin/workers/status", nil, rootHdrs)
			if res.Code != http.StatusOK {
				t.Fatalf("GET /api/admin/workers/status = %d: %s", res.Code, res.Body.String())
			}
			var body testEnvelope[AdminWorkerStatusResponse]
			if err := json.Unmarshal(res.Body.Bytes(), &body); err != nil {
				t.Fatalf("decode worker status: %v", err)
			}
			return body.Data, res.Body.String()
		}
		roleMap := func(r AdminWorkerStatusResponse) map[string]AdminWorkerRoleStatus {
			out := make(map[string]AdminWorkerRoleStatus, len(r.Roles))
			for _, item := range r.Roles {
				out[item.Role] = item
			}
			return out
		}

		// 1. 无节点时：refresh 与 export 均离线，4 类待处理作业计数精确。
		s0, _ := fetchStatus()
		if !s0.HasExternalRoles || !s0.HasOfflineExternalRoles || !slices.Equal(s0.OfflineRoles, []string{models.WorkerRoleRefresh, models.WorkerRoleExport}) {
			t.Fatalf("initial offline status unexpected: %+v", s0)
		}
		rm0 := roleMap(s0)
		if rm0[models.WorkerRoleInbound].WaitingJobs != 2 || !rm0[models.WorkerRoleInbound].Online ||
			rm0[models.WorkerRoleRefresh].WaitingJobs != 3 || rm0[models.WorkerRoleRefresh].Online || rm0[models.WorkerRoleRefresh].ConfigEpoch != 2 ||
			rm0[models.WorkerRoleReview].WaitingJobs != 2 || !rm0[models.WorkerRoleReview].Online ||
			rm0[models.WorkerRoleExport].WaitingJobs != 2 || rm0[models.WorkerRoleExport].Online || rm0[models.WorkerRoleExport].ConfigEpoch != 2 {
			t.Fatalf("unexpected initial per-role statuses: %+v", rm0)
		}

		expectedSchemaRaw, err := appdb.ExpectedSchemaVersion(env.db)
		if err != nil {
			t.Fatalf("expected schema version: %v", err)
		}
		expectedSchema := appdb.SafeUint64ToInt64(expectedSchemaRaw)

		// 2. 写入过期心跳、边界过期、错 schema 版本、错 config_epoch、draining 与 stopped 实例：均不计入 healthy_instances。
		invalidOrDraining := []models.WorkerInstance{
			{
				WorkerID: "w-stale-hb", Roles: "refresh,export", Hostname: "h-stale",
				SchemaVersion: expectedSchema, ConfigEpochJSON: `{"refresh":2,"export":2}`,
				Status: models.WorkerInstanceStatusReady, StartedAt: now.Add(-time.Hour), LastHeartbeatAt: now.Add(-46 * time.Second), UpdatedAt: now,
			},
			{
				WorkerID: "w-exact-cutoff", Roles: "refresh,export", Hostname: "h-cutoff",
				SchemaVersion: expectedSchema, ConfigEpochJSON: `{"refresh":2,"export":2}`,
				Status: models.WorkerInstanceStatusReady, StartedAt: now.Add(-time.Hour), LastHeartbeatAt: now.Add(-45 * time.Second), UpdatedAt: now,
			},
			{
				WorkerID: "w-wrong-schema", Roles: "refresh,export", Hostname: "h-schema",
				SchemaVersion: expectedSchema - 1, ConfigEpochJSON: `{"refresh":2,"export":2}`,
				Status: models.WorkerInstanceStatusReady, StartedAt: now.Add(-time.Hour), LastHeartbeatAt: now.Add(-5 * time.Second), UpdatedAt: now,
			},
			{
				WorkerID: "w-wrong-epoch", Roles: "refresh,export", Hostname: "h-epoch",
				SchemaVersion: expectedSchema, ConfigEpochJSON: `{"refresh":1,"export":1}`,
				Status: models.WorkerInstanceStatusReady, StartedAt: now.Add(-time.Hour), LastHeartbeatAt: now.Add(-5 * time.Second), UpdatedAt: now,
			},
			{
				WorkerID: "w-draining-refresh", Roles: "refresh", Hostname: "h-drain",
				SchemaVersion: expectedSchema, ConfigEpochJSON: `{"refresh":2}`,
				Status: models.WorkerInstanceStatusDraining, StartedAt: now.Add(-time.Hour), LastHeartbeatAt: now.Add(-5 * time.Second), UpdatedAt: now,
			},
			{
				WorkerID: "w-stopped-export", Roles: "export", Hostname: "h-stop",
				SchemaVersion: expectedSchema, ConfigEpochJSON: `{"export":2}`,
				Status: models.WorkerInstanceStatusStopped, StartedAt: now.Add(-time.Hour), LastHeartbeatAt: now.Add(-5 * time.Second), UpdatedAt: now,
			},
		}
		for _, inst := range invalidOrDraining {
			if err := env.db.Create(&inst).Error; err != nil {
				t.Fatalf("seed instance %s: %v", inst.WorkerID, err)
			}
		}

		s1, _ := fetchStatus()
		if !s1.HasOfflineExternalRoles || !slices.Equal(s1.OfflineRoles, []string{models.WorkerRoleRefresh, models.WorkerRoleExport}) {
			t.Fatalf("expected refresh & export still offline with invalid/draining instances, got %+v", s1)
		}
		rm1 := roleMap(s1)
		if rm1[models.WorkerRoleRefresh].HealthyInstances != 0 || rm1[models.WorkerRoleRefresh].DrainingInstances != 1 || rm1[models.WorkerRoleRefresh].Online {
			t.Fatalf("refresh role status unexpected with draining instance: %+v", rm1[models.WorkerRoleRefresh])
		}
		if rm1[models.WorkerRoleExport].HealthyInstances != 0 || rm1[models.WorkerRoleExport].DrainingInstances != 0 || rm1[models.WorkerRoleExport].Online {
			t.Fatalf("export role status unexpected: %+v", rm1[models.WorkerRoleExport])
		}

		// 3. 写入匹配 schema 版本 + config_epoch + 新鲜心跳的 ready 实例后，两个外置职责均转为 online=true。
		healthyInst := models.WorkerInstance{
			WorkerID: "w-healthy-both", Roles: "refresh, export", Hostname: "h-healthy-secret",
			SchemaVersion: expectedSchema, ConfigEpochJSON: `{"refresh":2,"export":2}`,
			Status: models.WorkerInstanceStatusReady, StartedAt: now.Add(-time.Minute), LastHeartbeatAt: now.Add(-5 * time.Second), UpdatedAt: now,
		}
		if err := env.db.Create(&healthyInst).Error; err != nil {
			t.Fatalf("seed healthy instance: %v", err)
		}

		s2, rawS2 := fetchStatus()
		if !s2.HasExternalRoles || s2.HasOfflineExternalRoles || len(s2.OfflineRoles) != 0 {
			t.Fatalf("expected all external roles online, got %+v", s2)
		}
		if !strings.Contains(rawS2, `"offline_roles":[]`) {
			t.Fatalf("expected empty array offline_roles:[], got %s", rawS2)
		}
		if strings.Contains(rawS2, "h-healthy-secret") || strings.Contains(rawS2, "w-healthy-both") {
			t.Fatalf("worker status leaked instance identity/hostname: %s", rawS2)
		}
		rm2 := roleMap(s2)
		if !rm2[models.WorkerRoleRefresh].Online || rm2[models.WorkerRoleRefresh].HealthyInstances != 1 || rm2[models.WorkerRoleRefresh].DrainingInstances != 1 {
			t.Fatalf("refresh role after healthy instance unexpected: %+v", rm2[models.WorkerRoleRefresh])
		}
		if !rm2[models.WorkerRoleExport].Online || rm2[models.WorkerRoleExport].HealthyInstances != 1 || rm2[models.WorkerRoleExport].DrainingInstances != 0 {
			t.Fatalf("export role after healthy instance unexpected: %+v", rm2[models.WorkerRoleExport])
		}

		// 4. 推进时钟越过 45s 心跳新鲜窗口：节点自动失活并回到 offline_roles。
		env.clock.Advance(45 * time.Second)
		s3, _ := fetchStatus()
		if !s3.HasOfflineExternalRoles || !slices.Equal(s3.OfflineRoles, []string{models.WorkerRoleRefresh, models.WorkerRoleExport}) {
			t.Fatalf("expected external roles offline after heartbeat expiry, got %+v", s3)
		}
	})
}

func TestT17ExternalRefreshWaitingWorkerNoInlineFallbackAndStop(t *testing.T) {
	now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)

	t.Run("external_mode_waiting_worker_no_inline_and_stop", func(t *testing.T) {
		env := newT17Env(t, now, func(cfg *config.Config) {
			cfg.RefreshWorkerMode = models.WorkerModeExternal
		})
		// 显式置空 RefreshNotify，验证外置刷新模式下绝不启动进程内回退 goroutine。
		env.h.RefreshNotify = nil

		var inlineRunnerInvoked atomic.Int32
		env.h.remoteSyncRunnerHook = func(*remotesync.Runner) {
			inlineRunnerInvoked.Add(1)
		}

		owner := createShareTestUser(t, env.db, "t17-refresh-user@example.test")
		hdrs := env.sessionHeaders(t, owner)

		outlook1 := models.RemoteConnection{
			OwnerID: owner.ID, AccessMode: models.RemoteAccessModeSelfBound,
			ProviderKind: "microsoft_graph", Address: "t17-o1@outlook.com", Status: "healthy",
		}
		outlook2 := models.RemoteConnection{
			OwnerID: owner.ID, AccessMode: models.RemoteAccessModeSelfBound,
			ProviderKind: "microsoft_graph", Address: "t17-o2@outlook.com", Status: "healthy",
		}
		gmail1 := models.RemoteConnection{
			OwnerID: owner.ID, AccessMode: models.RemoteAccessModeSelfBound,
			ProviderKind: "gmail_imap", Address: "t17-g1@gmail.com", Status: "healthy",
		}
		for _, conn := range []*models.RemoteConnection{&outlook1, &outlook2, &gmail1} {
			if err := env.db.Create(conn).Error; err != nil {
				t.Fatalf("seed remote connection %s: %v", conn.Address, err)
			}
		}

		// 1. 传统 connection_ids 提交：必须落库 waiting_worker 且 Server 绝不内联执行。
		createRes := perform(env.router, http.MethodPost, "/api/remote-connections/refresh-jobs?family=outlook", map[string]any{
			"family":         models.RemoteFamilyOutlook,
			"connection_ids": []uint{outlook1.ID, outlook2.ID},
			"concurrency":    10,
		}, hdrs)
		if createRes.Code != http.StatusCreated {
			t.Fatalf("create external outlook refresh = %d, want 201: %s", createRes.Code, createRes.Body.String())
		}
		var outJobEnv testEnvelope[models.RemoteRefreshJob]
		if err := json.Unmarshal(createRes.Body.Bytes(), &outJobEnv); err != nil {
			t.Fatalf("decode created outlook job: %v", err)
		}
		if outJobEnv.Data.Status != "waiting_worker" || !outJobEnv.Data.HasPersistedItems || outJobEnv.Data.Total != 2 {
			t.Fatalf("created outlook job = %+v, want status=waiting_worker has_persisted_items=true total=2", outJobEnv.Data)
		}

		// 2. 跨页 preview_token 提交：同样必须落库 waiting_worker 且绝不内联执行。
		prevRes := perform(env.router, http.MethodPost, "/api/app/external-accounts/refresh-preview", map[string]any{
			"scope_mode": "matching",
			"family":     models.RemoteFamilyGmail,
		}, hdrs)
		if prevRes.Code != http.StatusOK {
			t.Fatalf("preview gmail refresh = %d: %s", prevRes.Code, prevRes.Body.String())
		}
		var prevEnv testEnvelope[externalAccountsRefreshPreviewResponse]
		if err := json.Unmarshal(prevRes.Body.Bytes(), &prevEnv); err != nil || prevEnv.Data.PreviewToken == "" {
			t.Fatalf("decode preview token: err=%v body=%s", err, prevRes.Body.String())
		}
		gmailRes := perform(env.router, http.MethodPost, "/api/remote-connections/refresh-jobs?family=gmail", map[string]any{
			"family":        models.RemoteFamilyGmail,
			"preview_token": prevEnv.Data.PreviewToken,
			"concurrency":   5,
		}, hdrs)
		if gmailRes.Code != http.StatusCreated {
			t.Fatalf("create external gmail refresh via preview_token = %d, want 201: %s", gmailRes.Code, gmailRes.Body.String())
		}
		var gmJobEnv testEnvelope[models.RemoteRefreshJob]
		if err := json.Unmarshal(gmailRes.Body.Bytes(), &gmJobEnv); err != nil {
			t.Fatalf("decode created gmail job: %v", err)
		}
		if gmJobEnv.Data.Status != "waiting_worker" || gmJobEnv.Data.Total != 1 {
			t.Fatalf("created gmail job = %+v, want status=waiting_worker total=1", gmJobEnv.Data)
		}

		// 等待一段时间复核：Server 绝对未启动任何内联执行器，两任务均保持 waiting_worker。
		time.Sleep(120 * time.Millisecond)
		if got := inlineRunnerInvoked.Load(); got != 0 {
			t.Fatalf("Server inline refresh runner was invoked %d times in external mode", got)
		}
		var reloadedOut, reloadedGm models.RemoteRefreshJob
		if err := env.db.First(&reloadedOut, outJobEnv.Data.ID).Error; err != nil {
			t.Fatalf("reload outlook job: %v", err)
		}
		if err := env.db.First(&reloadedGm, gmJobEnv.Data.ID).Error; err != nil {
			t.Fatalf("reload gmail job: %v", err)
		}
		if reloadedOut.Status != "waiting_worker" || reloadedOut.Revision != 1 || reloadedGm.Status != "waiting_worker" || reloadedGm.Revision != 1 {
			t.Fatalf("external refresh jobs should stay waiting_worker rev=1, got outlook=%+v gmail=%+v", reloadedOut, reloadedGm)
		}

		// 3. 个人任务中心 /api/app/tasks 准确展示 status=waiting_worker，支持 stop，且零节点拓扑字段。
		tasksRes := perform(env.router, http.MethodGet, "/api/app/tasks", nil, hdrs)
		if tasksRes.Code != http.StatusOK {
			t.Fatalf("GET /api/app/tasks = %d: %s", tasksRes.Code, tasksRes.Body.String())
		}
		rawTasksBody := tasksRes.Body.String()
		for _, forbidden := range []string{
			"worker_id",
			"hostname",
			"healthy_instances",
			"draining_instances",
			"offline_roles",
			"config_epoch",
			"has_offline_external_roles",
		} {
			if strings.Contains(rawTasksBody, forbidden) {
				t.Fatalf("/api/app/tasks leaked worker topology field %q: %s", forbidden, rawTasksBody)
			}
		}
		var tasksEnv testEnvelope[ConsoleTaskPage]
		if err := json.Unmarshal(tasksRes.Body.Bytes(), &tasksEnv); err != nil {
			t.Fatalf("decode /api/app/tasks: %v", err)
		}
		if tasksEnv.Data.Total != 2 || len(tasksEnv.Data.Items) != 2 {
			t.Fatalf("expected 2 waiting_worker tasks in /api/app/tasks, got %+v", tasksEnv.Data)
		}
		for _, item := range tasksEnv.Data.Items {
			if item.Status != taskStatusWaitingWorker || item.SourceStatus != "waiting_worker" || !slices.Contains(item.AvailableActions, taskActionStop) {
				t.Fatalf("unexpected task item in /api/app/tasks: %+v", item)
			}
		}

		// 4. 停止 waiting_worker 状态的 Outlook 任务：立即返回 200，项全部标 canceled 且阻断后续领单。
		stopPath := fmt.Sprintf("/api/remote-connections/refresh-jobs/%d/stop?family=outlook", outJobEnv.Data.ID)
		stopRes := perform(env.router, http.MethodPost, stopPath, map[string]any{}, hdrs)
		if stopRes.Code != http.StatusOK {
			t.Fatalf("stop waiting_worker refresh job = %d, want 200: %s", stopRes.Code, stopRes.Body.String())
		}
		var stoppedOut models.RemoteRefreshJob
		if err := env.db.First(&stoppedOut, outJobEnv.Data.ID).Error; err != nil {
			t.Fatalf("reload stopped outlook job: %v", err)
		}
		if stoppedOut.Status != "stopped" || !stoppedOut.StopRequested || stoppedOut.ReasonCode != jobs.ReasonCodeStoppedByUser ||
			stoppedOut.FinishedAt == nil || stoppedOut.AvailableAt != nil {
			t.Fatalf("stopped waiting_worker job state unexpected: %+v", stoppedOut)
		}
		var canceledItems int64
		if err := env.db.Model(&models.RemoteRefreshJobItem{}).
			Where("job_id = ? AND state = ?", outJobEnv.Data.ID, models.RemoteRefreshItemCanceled).
			Count(&canceledItems).Error; err != nil {
			t.Fatalf("count canceled items: %v", err)
		}
		if canceledItems != 2 {
			t.Fatalf("canceled items = %d, want 2", canceledItems)
		}

		// 5. 模拟外部 RefreshWorker 上线领单：仅领取未停止的 Gmail 任务，绝不领取已停止的 Outlook 任务。
		var syncedConnIDs []uint
		extWorker := jobs.NewRefreshWorker(jobs.RefreshWorkerConfig{
			DB:                env.db,
			InstanceID:        "t17-ext-refresh-worker",
			WaitingWorkerMode: true,
			SyncFunc: func(_ context.Context, connID, _ uint) (remotesync.Result, error) {
				syncedConnIDs = append(syncedConnIDs, connID)
				return remotesync.Result{ConnectionID: connID, Status: "healthy", Complete: true}, nil
			},
		})
		worked1, err := extWorker.RunOnce(t.Context())
		if err != nil || !worked1 {
			t.Fatalf("external worker first RunOnce = (%v, %v), want (true, nil)", worked1, err)
		}
		worked2, err := extWorker.RunOnce(t.Context())
		if err != nil || worked2 {
			t.Fatalf("external worker second RunOnce = (%v, %v), want (false, nil)", worked2, err)
		}
		if !slices.Equal(syncedConnIDs, []uint{gmail1.ID}) {
			t.Fatalf("external worker synced %v, want only unstopped gmail [%d]", syncedConnIDs, gmail1.ID)
		}
	})

	t.Run("local_mode_keeps_queued_status", func(t *testing.T) {
		env := newT17Env(t, now, nil)
		var notified atomic.Int32
		env.h.RefreshNotify = func() {
			notified.Add(1)
		}
		owner := createShareTestUser(t, env.db, "t17-local-refresh@example.test")
		hdrs := env.sessionHeaders(t, owner)
		conn := models.RemoteConnection{
			OwnerID: owner.ID, AccessMode: models.RemoteAccessModeSelfBound,
			ProviderKind: "gmail_imap", Address: "t17-local-g@gmail.com", Status: "healthy",
		}
		if err := env.db.Create(&conn).Error; err != nil {
			t.Fatalf("seed local conn: %v", err)
		}
		res := perform(env.router, http.MethodPost, "/api/remote-connections/refresh-jobs?family=gmail", map[string]any{
			"family":         models.RemoteFamilyGmail,
			"connection_ids": []uint{conn.ID},
		}, hdrs)
		if res.Code != http.StatusCreated {
			t.Fatalf("local refresh create = %d: %s", res.Code, res.Body.String())
		}
		var jobEnv testEnvelope[models.RemoteRefreshJob]
		if err := json.Unmarshal(res.Body.Bytes(), &jobEnv); err != nil {
			t.Fatalf("decode local job: %v", err)
		}
		if jobEnv.Data.Status != "queued" {
			t.Fatalf("local refresh status = %q, want queued", jobEnv.Data.Status)
		}
		if notified.Load() != 1 {
			t.Fatalf("local RefreshNotify count = %d, want 1", notified.Load())
		}
	})
}
