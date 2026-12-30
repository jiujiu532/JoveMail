package pgtest

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	"jovemail/internal/db"
	"jovemail/internal/events"
	httpapi "jovemail/internal/http"
	"jovemail/internal/jobs"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/ratelimit"
	"jovemail/internal/remotesync"

	"gorm.io/gorm"
)

type pgT15Fixture struct {
	conn   *gorm.DB
	h      *httpapi.Handler
	router http.Handler
	root   models.User
	now    time.Time
}

func newPGT15Fixture(t *testing.T) *pgT15Fixture {
	t.Helper()
	conn := openPostgres(t)
	now := time.Date(2026, 7, 10, 10, 0, 0, 0, time.UTC)
	root := models.User{
		Email:         "pg-t15-root@example.test",
		PasswordHash:  "x",
		Role:          models.UserRoleAdmin,
		IsRoot:        true,
		Enabled:       true,
		EmailVerified: true,
	}
	requirePG(t, conn.Create(&root).Error)
	cal, calRow, err := db.ConfirmSiteCalendar(conn, "Asia/Shanghai", &root.ID, models.SiteCalendarSourceInstall, now)
	requirePG(t, err)

	var rlStep atomic.Int64
	h := &httpapi.Handler{
		Config: config.Config{
			DevMode:       false,
			PublicBaseURL: "https://mail.example.test",
			SessionSecret: "pg-t15-session-secret",
			FrontendDist:  t.TempDir(),
		},
		DB:       conn,
		Sessions: auth.NewSessionService("pg-t15-session-secret", conn),
		APIKeys:  auth.APIKeyService{DB: conn, Calendar: cal},
		Hub:      events.NewHub(),
		Clock:    localday.NewFixedClock(now),
		RateLimiter: ratelimit.NewWithOptions(ratelimit.Options{
			Now: func() time.Time {
				return now.Add(time.Duration(rlStep.Add(1)) * 10 * time.Second)
			},
		}),
	}
	h.SetCalendarWithRecord(cal, calRow)
	return &pgT15Fixture{
		conn:   conn,
		h:      h,
		router: httpapi.NewRouter(h),
		root:   root,
		now:    now,
	}
}

func (f *pgT15Fixture) headers(t *testing.T, u models.User) map[string]string {
	t.Helper()
	tok, err := f.h.Sessions.Create(u.ID, u.Role, time.Hour)
	requirePG(t, err)
	return map[string]string{
		"Cookie":                      "jovemail_session=" + tok,
		"Sec-Fetch-Site":              "same-origin",
		httpapi.ConsoleContractHeader: httpapi.ConsoleContractVersion,
	}
}

func (f *pgT15Fixture) doJSON(method, path string, body any, headers map[string]string) *httptest.ResponseRecorder {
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

func TestPostgresT15MigrationIdempotencyAndTaskCenterReadView(t *testing.T) {
	f := newPGT15Fixture(t)

	// 1. 000033 迁移与后置结构校验重复执行必须幂等。
	requirePG(t, db.RunMigrations(f.conn))
	requirePG(t, db.EnsureTaskCenterAndRefreshRecoverySchema(f.conn))
	requirePG(t, db.EnsureTaskCenterAndRefreshRecoverySchema(f.conn))

	// 2. 准备角色：管理员 A/B（domains）、仅 orders 管理员、仅 exports 管理员。
	adminA := models.User{
		Email: "pg-t15-admin-a@example.test", PasswordHash: "x", Role: models.UserRoleAdmin,
		AdminPermissions: models.AdminPermissions{models.AdminDomains}, Enabled: true, EmailVerified: true,
	}
	adminB := models.User{
		Email: "pg-t15-admin-b@example.test", PasswordHash: "x", Role: models.UserRoleAdmin,
		AdminPermissions: models.AdminPermissions{models.AdminDomains}, Enabled: true, EmailVerified: true,
	}
	adminOrders := models.User{
		Email: "pg-t15-admin-orders@example.test", PasswordHash: "x", Role: models.UserRoleAdmin,
		AdminPermissions: models.AdminPermissions{models.AdminOrders}, Enabled: true, EmailVerified: true,
	}
	adminExportsOnly := models.User{
		Email: "pg-t15-admin-exports@example.test", PasswordHash: "x", Role: models.UserRoleAdmin,
		AdminPermissions: models.AdminPermissions{models.AdminExports}, Enabled: true, EmailVerified: true,
	}
	for _, u := range []*models.User{&adminA, &adminB, &adminOrders, &adminExportsOnly} {
		requirePG(t, f.conn.Create(u).Error)
	}

	// Root 个人任务（验证管理端零个人任务 + 个人端三类同快照聚合）。
	rootRefresh := models.RemoteRefreshJob{
		OwnerID: f.root.ID, Family: models.RemoteFamilyOutlook, Status: "running",
		Total: 20, Succeeded: 5, Skipped: 1, Unknown: 1, HasPersistedItems: true, Revision: 3,
		CreatedAt: f.now.Add(-3 * time.Hour), UpdatedAt: f.now.Add(-10 * time.Minute),
	}
	rootImport := models.RemoteImportJob{
		OwnerID: f.root.ID, Family: models.RemoteFamilyGmail, Status: "completed",
		Total: 8, Processed: 8, Created: 6, Degraded: 1, Skipped: 1, Failed: 1, Revision: 2,
		CreatedAt: f.now.Add(-2 * time.Hour), UpdatedAt: f.now.Add(-1 * time.Hour),
	}
	rootBatch := models.BatchTask{
		OwnerID: f.root.ID, Name: "PG Batch Review", Mode: "quick", DurationMinutes: 30,
		Status: "completed", Revision: 4, CreatedAt: f.now.Add(-30 * time.Minute), UpdatedAt: f.now.Add(-5 * time.Minute),
	}
	requirePG(t, f.conn.Create(&rootRefresh).Error)
	requirePG(t, f.conn.Create(&rootImport).Error)
	requirePG(t, f.conn.Create(&rootBatch).Error)

	// 管理员 A 手动巡检 + 系统定时巡检。
	fin := f.now.Add(-15 * time.Minute)
	manualRun := models.DomainCheckRun{
		Trigger: jobs.DomainCheckTriggerManual, Status: jobs.DomainCheckStatusSuccess,
		Total: 3, Checked: 3, Passed: 3, Failed: 0,
		StartedAt: f.now.Add(-20 * time.Minute), FinishedAt: &fin, Revision: 2,
		InitiatorUserID: &adminA.ID,
	}
	schedRun := models.DomainCheckRun{
		Trigger: jobs.DomainCheckTriggerSchedule, Status: jobs.DomainCheckStatusRunning,
		Total: 6, Checked: 2, Passed: 2, Failed: 0,
		StartedAt: f.now.Add(-5 * time.Minute), Revision: 1,
	}
	requirePG(t, f.conn.Create(&manualRun).Error)
	requirePG(t, f.conn.Create(&schedRun).Error)

	rootHdrs := f.headers(t, f.root)
	adminBHdrs := f.headers(t, adminB)
	ordersHdrs := f.headers(t, adminOrders)
	exportsHdrs := f.headers(t, adminExportsOnly)

	// 3. 仅 exports 管理员访问管理任务中心返回 404。
	if rec := f.doJSON(http.MethodGet, "/api/admin/tasks", nil, exportsHdrs); rec.Code != http.StatusNotFound {
		t.Fatalf("PG exports-only GET /api/admin/tasks = %d, want 404", rec.Code)
	}

	// 4. 跨管理员 B 与 Root 均可看到管理员 A 的手动巡检与定时巡检，且 Root 个人任务零泄漏、只读 view_detail。
	for label, hdrs := range map[string]map[string]string{"root": rootHdrs, "adminB": adminBHdrs} {
		rec := f.doJSON(http.MethodGet, "/api/admin/tasks?per_page=500", nil, hdrs)
		if rec.Code != http.StatusOK {
			t.Fatalf("PG %s GET /api/admin/tasks = %d: %s", label, rec.Code, rec.Body.String())
		}
		var env struct {
			Data httpapi.ConsoleTaskPage `json:"data"`
		}
		requirePG(t, json.Unmarshal(rec.Body.Bytes(), &env))
		if env.Data.Total != 2 || env.Data.Summary.Total != 2 || env.Data.Summary.Active != 1 || env.Data.Summary.Completed != 1 {
			t.Fatalf("PG %s admin tasks unexpected: %+v", label, env.Data)
		}
		for _, item := range env.Data.Items {
			if item.Side != "admin" || item.Kind != "domain_check" || !slices.Equal(item.AvailableActions, []string{"view_detail"}) {
				t.Fatalf("PG %s unexpected admin task item: %+v", label, item)
			}
		}
	}

	// 无 domains 权限业务管理员返回 200 空列表 + 全零汇总，详情 404。
	ordRec := f.doJSON(http.MethodGet, "/api/admin/tasks", nil, ordersHdrs)
	if ordRec.Code != http.StatusOK {
		t.Fatalf("PG orders admin GET /api/admin/tasks = %d", ordRec.Code)
	}
	var ordEnv struct {
		Data httpapi.ConsoleTaskPage `json:"data"`
	}
	requirePG(t, json.Unmarshal(ordRec.Body.Bytes(), &ordEnv))
	if ordEnv.Data.Total != 0 || ordEnv.Data.Summary.Total != 0 {
		t.Fatalf("PG orders admin expected empty, got %+v", ordEnv.Data)
	}
	manualRef := "admin_domain_check_" + strconv.FormatUint(uint64(manualRun.ID), 10)
	if detRec := f.doJSON(http.MethodGet, "/api/admin/tasks/"+manualRef, nil, ordersHdrs); detRec.Code != http.StatusNotFound {
		t.Fatalf("PG orders admin GET detail = %d, want 404", detRec.Code)
	}

	// 5. 个人端 withReadView 单快照聚合 + 50/200/500 + 时间半开区间 + 倒挂时间 400。
	for _, pp := range []string{"50", "200", "500"} {
		rec := f.doJSON(http.MethodGet, "/api/app/tasks?per_page="+pp, nil, rootHdrs)
		if rec.Code != http.StatusOK {
			t.Fatalf("PG GET /api/app/tasks?per_page=%s = %d: %s", pp, rec.Code, rec.Body.String())
		}
		var env struct {
			Data httpapi.ConsoleTaskPage `json:"data"`
		}
		requirePG(t, json.Unmarshal(rec.Body.Bytes(), &env))
		if env.Data.Total != 3 || env.Data.Summary.Total != 3 {
			t.Fatalf("PG /api/app/tasks per_page=%s unexpected total=%d", pp, env.Data.Total)
		}
	}
	if rec := f.doJSON(http.MethodGet, "/api/app/tasks?per_page=501", nil, rootHdrs); rec.Code != http.StatusBadRequest {
		t.Fatalf("PG per_page=501 = %d, want 400", rec.Code)
	}

	fromQ := url.QueryEscape(f.now.Add(-2 * time.Hour).Format(time.RFC3339))
	beforeQ := url.QueryEscape(f.now.Add(-1 * time.Hour).Format(time.RFC3339))
	winRec := f.doJSON(http.MethodGet, "/api/app/tasks?created_from="+fromQ+"&created_before="+beforeQ, nil, rootHdrs)
	if winRec.Code != http.StatusOK {
		t.Fatalf("PG time window = %d: %s", winRec.Code, winRec.Body.String())
	}
	var winEnv struct {
		Data httpapi.ConsoleTaskPage `json:"data"`
	}
	requirePG(t, json.Unmarshal(winRec.Body.Bytes(), &winEnv))
	if winEnv.Data.Total != 1 || winEnv.Data.Items[0].Kind != "remote_import" {
		t.Fatalf("PG time window unexpected: %+v", winEnv.Data)
	}
	if inv := f.doJSON(http.MethodGet, "/api/app/tasks?created_from="+beforeQ+"&created_before="+fromQ, nil, rootHdrs); inv.Code != http.StatusBadRequest {
		t.Fatalf("PG inverted time range = %d, want 400", inv.Code)
	}
	if eq := f.doJSON(http.MethodGet, "/api/app/tasks?created_from="+fromQ+"&created_before="+fromQ, nil, rootHdrs); eq.Code != http.StatusBadRequest {
		t.Fatalf("PG equal time range = %d, want 400", eq.Code)
	}
}

func TestPGT15DualRecovererContentionAndStopBeforeClaim(t *testing.T) {
	f := newPGT15Fixture(t)
	now := time.Now().UTC()
	expired := now.Add(-30 * time.Second)
	started := now.Add(-5 * time.Minute)

	// 1. 准备 12 条本人 Outlook 自绑连接（2 条在途 running + 10 条未开始 not_started）。
	conns := make([]models.RemoteConnection, 12)
	for i := range conns {
		conns[i] = models.RemoteConnection{
			OwnerID:      f.root.ID,
			AccessMode:   models.RemoteAccessModeSelfBound,
			ProviderKind: "microsoft_graph",
			Address:      fmt.Sprintf("pg-t15-rec-%02d@outlook.com", i),
			DisplayName:  fmt.Sprintf("PG-Rec-%02d", i),
			Status:       "healthy",
		}
	}
	requirePG(t, f.conn.CreateInBatches(&conns, 50).Error)

	runningJob := models.RemoteRefreshJob{
		OwnerID:           f.root.ID,
		Family:            models.RemoteFamilyOutlook,
		Status:            "running",
		Total:             12,
		HasPersistedItems: true,
		LeaseOwner:        "pg-dead-worker-1",
		LeaseFence:        3,
		LeaseExpiresAt:    &expired,
		Revision:          5,
		Concurrency:       10,
		StartedAt:         &started,
	}
	requirePG(t, f.conn.Create(&runningJob).Error)

	items := make([]models.RemoteRefreshJobItem, 0, 12)
	inFlightConnIDs := make(map[uint]bool, 2)
	pendingConnIDs := make(map[uint]bool, 10)
	for i := 0; i < 2; i++ {
		inFlightConnIDs[conns[i].ID] = true
		items = append(items, models.RemoteRefreshJobItem{
			JobID:        runningJob.ID,
			OwnerID:      f.root.ID,
			Family:       models.RemoteFamilyOutlook,
			ConnectionID: conns[i].ID,
			Address:      conns[i].Address,
			Ordinal:      i + 1,
			State:        models.RemoteRefreshItemRunning,
			AttemptToken: fmt.Sprintf("pg-dead-att-%d", i),
			AttemptFence: 3,
			StartedAt:    &started,
		})
	}
	for i := 2; i < 12; i++ {
		pendingConnIDs[conns[i].ID] = true
		items = append(items, models.RemoteRefreshJobItem{
			JobID:        runningJob.ID,
			OwnerID:      f.root.ID,
			Family:       models.RemoteFamilyOutlook,
			ConnectionID: conns[i].ID,
			Address:      conns[i].Address,
			Ordinal:      i + 1,
			State:        models.RemoteRefreshItemNotStarted,
		})
	}
	requirePG(t, f.conn.CreateInBatches(&items, 50).Error)

	// 2. 双恢复者并发竞争：两路同时调用 RecoverExpiredRefreshJobs，断言唯一胜出且零错误。
	startBarrier := make(chan struct{})
	var wg sync.WaitGroup
	wins := make([]int, 2)
	errs := make([]error, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-startBarrier
			wins[idx], errs[idx] = jobs.RecoverExpiredRefreshJobs(context.Background(), f.conn, now, 5*time.Minute)
		}(i)
	}
	close(startBarrier)
	wg.Wait()

	for i, err := range errs {
		if err != nil {
			t.Fatalf("PG recoverer %d failed: %v", i, err)
		}
	}
	if wins[0]+wins[1] != 1 {
		t.Fatalf("PG dual recoverer expected total recovered=1, got wins=%v", wins)
	}

	var afterRecover models.RemoteRefreshJob
	requirePG(t, f.conn.First(&afterRecover, runningJob.ID).Error)
	if afterRecover.Status != "queued" || afterRecover.LeaseFence != 4 || afterRecover.LeaseOwner != "" ||
		afterRecover.LeaseExpiresAt != nil || afterRecover.Revision != 6 ||
		afterRecover.Unknown != 2 || afterRecover.Failed != 0 || afterRecover.AvailableAt == nil {
		t.Fatalf("PG recovered job unexpected: %+v", afterRecover)
	}

	// 验证 2 条 running 转为 unknown 且写入 remote_connection_sync_leases(state='unknown_isolated')，10 条 not_started 保持不变。
	var unknownItems []models.RemoteRefreshJobItem
	requirePG(t, f.conn.Where("job_id = ? AND state = ?", runningJob.ID, models.RemoteRefreshItemUnknown).Find(&unknownItems).Error)
	if len(unknownItems) != 2 {
		t.Fatalf("PG unknown items = %d, want 2", len(unknownItems))
	}
	for _, it := range unknownItems {
		if !inFlightConnIDs[it.ConnectionID] {
			t.Fatalf("PG unexpected unknown item connection_id=%d", it.ConnectionID)
		}
		var lease models.RemoteConnectionSyncLease
		requirePG(t, f.conn.Where("connection_id = ?", it.ConnectionID).First(&lease).Error)
		if lease.State != models.RemoteSyncLeaseUnknownIsolated || !lease.LeaseExpiresAt.After(now) {
			t.Fatalf("PG expected unknown_isolated lease for conn %d, got %+v", it.ConnectionID, lease)
		}
	}
	var stillNotStarted int64
	requirePG(t, f.conn.Model(&models.RemoteRefreshJobItem{}).
		Where("job_id = ? AND state = ?", runningJob.ID, models.RemoteRefreshItemNotStarted).
		Count(&stillNotStarted).Error)
	if stillNotStarted != 10 {
		t.Fatalf("PG not_started items after recover = %d, want 10", stillNotStarted)
	}

	// 续跑回队作业：验证 PG FOR UPDATE SKIP LOCKED 仅续跑 10 条 not_started 且绝不重跑 2 条 unknown。
	var execMu sync.Mutex
	executed := make(map[uint]int, 10)
	worker := jobs.NewRefreshWorker(jobs.RefreshWorkerConfig{
		DB:         f.conn,
		InstanceID: "pg-t15-worker",
		SyncFunc: func(_ context.Context, connID, _ uint) (remotesync.Result, error) {
			execMu.Lock()
			executed[connID]++
			execMu.Unlock()
			return remotesync.Result{ConnectionID: connID, Status: "healthy", Complete: true}, nil
		},
	})
	worked, err := worker.RunOnce(context.Background())
	requirePG(t, err)
	if !worked {
		t.Fatal("PG expected worker.RunOnce to resume requeued job")
	}
	if len(executed) != 10 {
		t.Fatalf("PG resumed executed=%d, want 10", len(executed))
	}
	for connID := range pendingConnIDs {
		if executed[connID] != 1 {
			t.Fatalf("PG pending conn %d executed %d times, want 1", connID, executed[connID])
		}
	}
	for connID := range inFlightConnIDs {
		if executed[connID] != 0 {
			t.Fatalf("PG unknown conn %d was re-executed %d times", connID, executed[connID])
		}
	}

	// 3. 停止先提交 + 租约过期：RecoverExpiredRefreshJobs 直接收尾 stopped、剩余 not_started 全置 canceled 且不再领取。
	stopConns := make([]models.RemoteConnection, 4)
	for i := range stopConns {
		stopConns[i] = models.RemoteConnection{
			OwnerID:      f.root.ID,
			AccessMode:   models.RemoteAccessModeSelfBound,
			ProviderKind: "microsoft_graph",
			Address:      fmt.Sprintf("pg-t15-stop-%02d@outlook.com", i),
			DisplayName:  fmt.Sprintf("PG-Stop-%02d", i),
			Status:       "healthy",
		}
	}
	requirePG(t, f.conn.CreateInBatches(&stopConns, 50).Error)

	stoppingJob := models.RemoteRefreshJob{
		OwnerID:           f.root.ID,
		Family:            models.RemoteFamilyOutlook,
		Status:            "running",
		StopRequested:     true,
		Total:             4,
		HasPersistedItems: true,
		LeaseOwner:        "pg-dead-worker-2",
		LeaseFence:        2,
		LeaseExpiresAt:    &expired,
		Revision:          4,
		Concurrency:       5,
		StartedAt:         &started,
	}
	requirePG(t, f.conn.Create(&stoppingJob).Error)

	stopItems := []models.RemoteRefreshJobItem{
		{
			JobID: stoppingJob.ID, OwnerID: f.root.ID, Family: models.RemoteFamilyOutlook,
			ConnectionID: stopConns[0].ID, Address: stopConns[0].Address, Ordinal: 1,
			State: models.RemoteRefreshItemRunning, AttemptToken: "pg-stop-att-0", AttemptFence: 2, StartedAt: &started,
		},
		{
			JobID: stoppingJob.ID, OwnerID: f.root.ID, Family: models.RemoteFamilyOutlook,
			ConnectionID: stopConns[1].ID, Address: stopConns[1].Address, Ordinal: 2,
			State: models.RemoteRefreshItemNotStarted,
		},
		{
			JobID: stoppingJob.ID, OwnerID: f.root.ID, Family: models.RemoteFamilyOutlook,
			ConnectionID: stopConns[2].ID, Address: stopConns[2].Address, Ordinal: 3,
			State: models.RemoteRefreshItemNotStarted,
		},
		{
			JobID: stoppingJob.ID, OwnerID: f.root.ID, Family: models.RemoteFamilyOutlook,
			ConnectionID: stopConns[3].ID, Address: stopConns[3].Address, Ordinal: 4,
			State: models.RemoteRefreshItemNotStarted,
		},
	}
	requirePG(t, f.conn.CreateInBatches(&stopItems, 50).Error)

	recStopped, err := jobs.RecoverExpiredRefreshJobs(context.Background(), f.conn, now, 5*time.Minute)
	requirePG(t, err)
	if recStopped != 1 {
		t.Fatalf("PG stop_requested recovery count=%d, want 1", recStopped)
	}

	var finalizedStop models.RemoteRefreshJob
	requirePG(t, f.conn.First(&finalizedStop, stoppingJob.ID).Error)
	if finalizedStop.Status != "stopped" || finalizedStop.ReasonCode != jobs.ReasonCodeStoppedByUser ||
		finalizedStop.FinishedAt == nil || finalizedStop.AvailableAt != nil || finalizedStop.Unknown != 1 {
		t.Fatalf("PG stop_requested job not finalized as stopped: %+v", finalizedStop)
	}
	var canceledAfterStop, unknownAfterStop int64
	requirePG(t, f.conn.Model(&models.RemoteRefreshJobItem{}).
		Where("job_id = ? AND state = ?", stoppingJob.ID, models.RemoteRefreshItemCanceled).
		Count(&canceledAfterStop).Error)
	requirePG(t, f.conn.Model(&models.RemoteRefreshJobItem{}).
		Where("job_id = ? AND state = ?", stoppingJob.ID, models.RemoteRefreshItemUnknown).
		Count(&unknownAfterStop).Error)
	if canceledAfterStop != 3 || unknownAfterStop != 1 {
		t.Fatalf("PG stop_requested items canceled=%d unknown=%d, want 3 and 1", canceledAfterStop, unknownAfterStop)
	}

	var stopLease models.RemoteConnectionSyncLease
	requirePG(t, f.conn.Where("connection_id = ?", stopConns[0].ID).First(&stopLease).Error)
	if stopLease.State != models.RemoteSyncLeaseUnknownIsolated {
		t.Fatalf("PG stop_requested in-flight conn lease state=%q, want unknown_isolated", stopLease.State)
	}

	// Worker 再次 RunOnce 必须无任务可领。
	workedAfterStop, err := worker.RunOnce(context.Background())
	requirePG(t, err)
	if workedAfterStop {
		t.Fatal("PG worker unexpectedly claimed a stopped refresh job")
	}
}

func TestPGT15CrossPageRefreshScopeGuard(t *testing.T) {
	f := newPGT15Fixture(t)
	// 注入无操作唤醒以观测确定性排队落库态。
	f.h.RefreshNotify = func() {}

	otherUser := models.User{
		Email:         "pg-t15-other@example.test",
		PasswordHash:  "x",
		Role:          models.UserRoleUser,
		Enabled:       true,
		EmailVerified: true,
	}
	requirePG(t, f.conn.Create(&otherUser).Error)
	rootHdrs := f.headers(t, f.root)

	// 1. 准备本人 100 Outlook + 50 Gmail 自绑连接 + 1 号池连接 + 1 他人连接。
	outlookConns := make([]models.RemoteConnection, 100)
	for i := range outlookConns {
		outlookConns[i] = models.RemoteConnection{
			OwnerID:      f.root.ID,
			AccessMode:   models.RemoteAccessModeSelfBound,
			ProviderKind: "microsoft_graph",
			Address:      fmt.Sprintf("pg-cp-o-%03d@outlook.com", i),
			DisplayName:  fmt.Sprintf("PG-Outlook-%03d", i),
			Status:       "healthy",
		}
	}
	requirePG(t, f.conn.CreateInBatches(&outlookConns, 100).Error)

	gmailConns := make([]models.RemoteConnection, 50)
	for i := range gmailConns {
		gmailConns[i] = models.RemoteConnection{
			OwnerID:      f.root.ID,
			AccessMode:   models.RemoteAccessModeSelfBound,
			ProviderKind: "gmail_imap",
			Address:      fmt.Sprintf("pg-cp-g-%03d@gmail.com", i),
			DisplayName:  fmt.Sprintf("PG-Gmail-%03d", i),
			Status:       "healthy",
		}
	}
	requirePG(t, f.conn.CreateInBatches(&gmailConns, 100).Error)

	poolConn := models.RemoteConnection{
		OwnerID:      f.root.ID,
		AccessMode:   models.RemoteAccessModePool,
		ProviderKind: "microsoft_graph",
		Address:      "pg-cp-pool@outlook.com",
		DisplayName:  "PG-Pool",
		Status:       "healthy",
	}
	otherConn := models.RemoteConnection{
		OwnerID:      otherUser.ID,
		AccessMode:   models.RemoteAccessModeSelfBound,
		ProviderKind: "microsoft_graph",
		Address:      "pg-cp-other@outlook.com",
		DisplayName:  "PG-Other",
		Status:       "healthy",
	}
	requirePG(t, f.conn.Create(&poolConn).Error)
	requirePG(t, f.conn.Create(&otherConn).Error)

	type previewGroup struct {
		Family             string `json:"family"`
		EligibleCount      int    `json:"eligible_count"`
		ConnectionIDs      []uint `json:"connection_ids"`
		ExceedsSingleBatch bool   `json:"exceeds_single_batch"`
		TargetHash         string `json:"target_hash"`
	}
	type previewResp struct {
		ScopeMode                   string         `json:"scope_mode"`
		TotalMatched                int            `json:"total_matched"`
		EligibleCount               int            `json:"eligible_count"`
		RejectedCount               int            `json:"rejected_count"`
		CrossPageExecutionSupported bool           `json:"cross_page_execution_supported"`
		PreviewToken                string         `json:"preview_token"`
		Groups                      []previewGroup `json:"groups"`
	}
	type previewEnvelope struct {
		Data previewResp `json:"data"`
	}
	type errEnvelope struct {
		Success bool   `json:"success"`
		Error   string `json:"error"`
		Code    string `json:"code"`
	}
	type jobEnvelope struct {
		Data models.RemoteRefreshJob `json:"data"`
	}
	type idempotentEnvelope struct {
		Data struct {
			Job        models.RemoteRefreshJob `json:"job"`
			Idempotent bool                    `json:"idempotent"`
		} `json:"data"`
	}

	groupMap := func(groups []previewGroup) map[string]previewGroup {
		out := make(map[string]previewGroup, len(groups))
		for _, g := range groups {
			out[g.Family] = g
		}
		return out
	}

	// 2. 150 匹配预览。
	rec := f.doJSON(http.MethodPost, "/api/app/external-accounts/refresh-preview", map[string]any{
		"scope_mode": "matching",
	}, rootHdrs)
	if rec.Code != http.StatusOK {
		t.Fatalf("PG 150 preview = %d, want 200: %s", rec.Code, rec.Body.String())
	}
	var prev150 previewEnvelope
	requirePG(t, json.Unmarshal(rec.Body.Bytes(), &prev150))
	g150 := groupMap(prev150.Data.Groups)
	if !prev150.Data.CrossPageExecutionSupported || prev150.Data.EligibleCount != 150 || prev150.Data.PreviewToken == "" ||
		g150[models.RemoteFamilyOutlook].EligibleCount != 100 || g150[models.RemoteFamilyOutlook].TargetHash == "" ||
		g150[models.RemoteFamilyGmail].EligibleCount != 50 || g150[models.RemoteFamilyGmail].TargetHash == "" {
		t.Fatalf("PG unexpected 150 preview: %+v", prev150.Data)
	}

	// 3. 同数换人拦截（409 TARGET_SCOPE_CHANGED）：删 1 条 Outlook 并新建 1 条 Outlook。
	requirePG(t, f.conn.Delete(&outlookConns[0]).Error)
	replacement := models.RemoteConnection{
		OwnerID:      f.root.ID,
		AccessMode:   models.RemoteAccessModeSelfBound,
		ProviderKind: "microsoft_graph",
		Address:      "pg-cp-o-swapped@outlook.com",
		DisplayName:  "PG-Outlook-Swapped",
		Status:       "healthy",
	}
	requirePG(t, f.conn.Create(&replacement).Error)

	swapRec := f.doJSON(http.MethodPost, "/api/remote-connections/refresh-jobs?family=outlook", map[string]any{
		"family":        models.RemoteFamilyOutlook,
		"preview_token": prev150.Data.PreviewToken,
		"concurrency":   20,
	}, rootHdrs)
	if swapRec.Code != http.StatusConflict {
		t.Fatalf("PG same-count swap = %d, want 409: %s", swapRec.Code, swapRec.Body.String())
	}
	var swapErr errEnvelope
	requirePG(t, json.Unmarshal(swapRec.Body.Bytes(), &swapErr))
	if swapErr.Code != httpapi.ErrorCodeTargetScopeChanged {
		t.Fatalf("PG same-count swap code = %q, want %q", swapErr.Code, httpapi.ErrorCodeTargetScopeChanged)
	}
	var zeroJobs int64
	requirePG(t, f.conn.Model(&models.RemoteRefreshJob{}).Count(&zeroJobs).Error)
	if zeroJobs != 0 {
		t.Fatalf("PG expected 0 jobs after same-count swap, got %d", zeroJobs)
	}

	// 混传 preview_token + connection_ids 返回 400。
	mixRec := f.doJSON(http.MethodPost, "/api/remote-connections/refresh-jobs?family=outlook", map[string]any{
		"family":         models.RemoteFamilyOutlook,
		"preview_token":  prev150.Data.PreviewToken,
		"connection_ids": []uint{outlookConns[1].ID},
	}, rootHdrs)
	if mixRec.Code != http.StatusBadRequest {
		t.Fatalf("PG mixed preview_token + connection_ids = %d, want 400: %s", mixRec.Code, mixRec.Body.String())
	}

	// 4. 重新预览 150 匹配并提交 Outlook 100 + Gmail 50（排队落库 + 幂等 202 + 异指纹 409）。
	freshRec := f.doJSON(http.MethodPost, "/api/app/external-accounts/refresh-preview", map[string]any{
		"scope_mode": "matching",
	}, rootHdrs)
	if freshRec.Code != http.StatusOK {
		t.Fatalf("PG fresh 150 preview = %d: %s", freshRec.Code, freshRec.Body.String())
	}
	var freshPrev previewEnvelope
	requirePG(t, json.Unmarshal(freshRec.Body.Bytes(), &freshPrev))

	outRec := f.doJSON(http.MethodPost, "/api/remote-connections/refresh-jobs?family=outlook", map[string]any{
		"family":        models.RemoteFamilyOutlook,
		"preview_token": freshPrev.Data.PreviewToken,
		"concurrency":   20,
		"request_id":    "pg-t15-req-outlook-100",
	}, rootHdrs)
	if outRec.Code != http.StatusCreated {
		t.Fatalf("PG submit outlook 100 = %d, want 201: %s", outRec.Code, outRec.Body.String())
	}
	var outJobEnv jobEnvelope
	requirePG(t, json.Unmarshal(outRec.Body.Bytes(), &outJobEnv))
	var dbOutJob models.RemoteRefreshJob
	requirePG(t, f.conn.First(&dbOutJob, outJobEnv.Data.ID).Error)
	if dbOutJob.Status != "queued" || !dbOutJob.HasPersistedItems || dbOutJob.Total != 100 {
		t.Fatalf("PG queued outlook 100 job unexpected: %+v", dbOutJob)
	}
	var outItemsCount int64
	requirePG(t, f.conn.Model(&models.RemoteRefreshJobItem{}).
		Where("job_id = ? AND state = ?", dbOutJob.ID, models.RemoteRefreshItemNotStarted).
		Count(&outItemsCount).Error)
	if outItemsCount != 100 {
		t.Fatalf("PG outlook 100 not_started items = %d, want 100", outItemsCount)
	}

	gmRec := f.doJSON(http.MethodPost, "/api/remote-connections/refresh-jobs?family=gmail", map[string]any{
		"family":        models.RemoteFamilyGmail,
		"preview_token": freshPrev.Data.PreviewToken,
		"concurrency":   15,
		"request_id":    "pg-t15-req-gmail-50",
	}, rootHdrs)
	if gmRec.Code != http.StatusCreated {
		t.Fatalf("PG submit gmail 50 = %d, want 201: %s", gmRec.Code, gmRec.Body.String())
	}
	var gmJobEnv jobEnvelope
	requirePG(t, json.Unmarshal(gmRec.Body.Bytes(), &gmJobEnv))
	var gmItemsCount int64
	requirePG(t, f.conn.Model(&models.RemoteRefreshJobItem{}).
		Where("job_id = ? AND state = ?", gmJobEnv.Data.ID, models.RemoteRefreshItemNotStarted).
		Count(&gmItemsCount).Error)
	if gmItemsCount != 50 {
		t.Fatalf("PG gmail 50 not_started items = %d, want 50", gmItemsCount)
	}

	// 同 request_id 幂等重放 202 + 异指纹冲突 409。
	replayRec := f.doJSON(http.MethodPost, "/api/remote-connections/refresh-jobs?family=outlook", map[string]any{
		"family":        models.RemoteFamilyOutlook,
		"preview_token": freshPrev.Data.PreviewToken,
		"concurrency":   20,
		"request_id":    "pg-t15-req-outlook-100",
	}, rootHdrs)
	if replayRec.Code != http.StatusAccepted {
		t.Fatalf("PG idempotent replay = %d, want 202: %s", replayRec.Code, replayRec.Body.String())
	}
	var replayEnv idempotentEnvelope
	requirePG(t, json.Unmarshal(replayRec.Body.Bytes(), &replayEnv))
	if !replayEnv.Data.Idempotent || replayEnv.Data.Job.ID != dbOutJob.ID {
		t.Fatalf("PG unexpected idempotent replay: %+v", replayEnv.Data)
	}

	conflictRec := f.doJSON(http.MethodPost, "/api/remote-connections/refresh-jobs?family=outlook", map[string]any{
		"family":        models.RemoteFamilyOutlook,
		"preview_token": freshPrev.Data.PreviewToken,
		"concurrency":   10,
		"request_id":    "pg-t15-req-outlook-100",
	}, rootHdrs)
	if conflictRec.Code != http.StatusConflict {
		t.Fatalf("PG idempotency conflict = %d, want 409: %s", conflictRec.Code, conflictRec.Body.String())
	}
	var conflictErr errEnvelope
	requirePG(t, json.Unmarshal(conflictRec.Body.Bytes(), &conflictErr))
	if conflictErr.Code != httpapi.ErrorCodeIdempotencyConflict {
		t.Fatalf("PG idempotency conflict code = %q, want %q", conflictErr.Code, httpapi.ErrorCodeIdempotencyConflict)
	}

	// 5. 排队态停止 Outlook 100 -> 200, status=stopped, 100 条 item 全部 canceled。
	stopRec := f.doJSON(http.MethodPost, fmt.Sprintf("/api/remote-connections/refresh-jobs/%d/stop?family=outlook", dbOutJob.ID), map[string]any{}, rootHdrs)
	if stopRec.Code != http.StatusOK {
		t.Fatalf("PG stop queued outlook 100 = %d, want 200: %s", stopRec.Code, stopRec.Body.String())
	}
	var stoppedJob models.RemoteRefreshJob
	requirePG(t, f.conn.First(&stoppedJob, dbOutJob.ID).Error)
	if stoppedJob.Status != "stopped" || !stoppedJob.StopRequested || stoppedJob.ReasonCode != jobs.ReasonCodeStoppedByUser || stoppedJob.Revision < 2 {
		t.Fatalf("PG stopped queued job unexpected: %+v", stoppedJob)
	}
	var canceledItems int64
	requirePG(t, f.conn.Model(&models.RemoteRefreshJobItem{}).
		Where("job_id = ? AND state = ?", dbOutJob.ID, models.RemoteRefreshItemCanceled).
		Count(&canceledItems).Error)
	if canceledItems != 100 {
		t.Fatalf("PG stopped queued canceled items = %d, want 100", canceledItems)
	}

	// 6. 零匹配预览与所选 5 条预览提交（3 Outlook + 2 Gmail + 1 号池 + 1 他人）。
	zeroRec := f.doJSON(http.MethodPost, "/api/app/external-accounts/refresh-preview", map[string]any{
		"scope_mode": "matching",
		"q":          "never-matched-xyz",
	}, rootHdrs)
	if zeroRec.Code != http.StatusOK {
		t.Fatalf("PG zero-match preview = %d: %s", zeroRec.Code, zeroRec.Body.String())
	}
	var zeroPrev previewEnvelope
	requirePG(t, json.Unmarshal(zeroRec.Body.Bytes(), &zeroPrev))
	if zeroPrev.Data.EligibleCount != 0 || zeroPrev.Data.PreviewToken != "" {
		t.Fatalf("PG zero-match preview unexpected: %+v", zeroPrev.Data)
	}

	selRec := f.doJSON(http.MethodPost, "/api/app/external-accounts/refresh-preview", map[string]any{
		"scope_mode": "selected",
		"connection_ids": []uint{
			outlookConns[1].ID, outlookConns[2].ID, outlookConns[3].ID,
			gmailConns[0].ID, gmailConns[1].ID,
			poolConn.ID,
			otherConn.ID,
		},
	}, rootHdrs)
	if selRec.Code != http.StatusOK {
		t.Fatalf("PG selected 5 preview = %d: %s", selRec.Code, selRec.Body.String())
	}
	var selPrev previewEnvelope
	requirePG(t, json.Unmarshal(selRec.Body.Bytes(), &selPrev))
	if selPrev.Data.EligibleCount != 5 || selPrev.Data.RejectedCount != 2 || selPrev.Data.PreviewToken == "" {
		t.Fatalf("PG selected 5 preview unexpected: %+v", selPrev.Data)
	}

	selOutRec := f.doJSON(http.MethodPost, "/api/remote-connections/refresh-jobs?family=outlook", map[string]any{
		"family":        models.RemoteFamilyOutlook,
		"preview_token": selPrev.Data.PreviewToken,
		"request_id":    "pg-t15-req-selected-3",
	}, rootHdrs)
	if selOutRec.Code != http.StatusCreated {
		t.Fatalf("PG selected outlook 3 submit = %d, want 201: %s", selOutRec.Code, selOutRec.Body.String())
	}
	var selOutJob jobEnvelope
	requirePG(t, json.Unmarshal(selOutRec.Body.Bytes(), &selOutJob))
	var selItemsCount int64
	requirePG(t, f.conn.Model(&models.RemoteRefreshJobItem{}).
		Where("job_id = ? AND state = ?", selOutJob.Data.ID, models.RemoteRefreshItemNotStarted).
		Count(&selItemsCount).Error)
	if selOutJob.Data.Total != 3 || selItemsCount != 3 {
		t.Fatalf("PG selected outlook 3 items=%d total=%d, want 3", selItemsCount, selOutJob.Data.Total)
	}
}
