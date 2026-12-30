package httpapi

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	"jovemail/internal/events"
	"jovemail/internal/jobs"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/ratelimit"
	"jovemail/internal/remotesync"
)

func t15SessionHeaders(t *testing.T, h *Handler, user models.User) map[string]string {
	t.Helper()
	tok, err := h.Sessions.Create(user.ID, user.Role, time.Hour)
	if err != nil {
		t.Fatalf("create session token: %v", err)
	}
	return map[string]string{
		"Cookie":              "jovemail_session=" + tok,
		"Sec-Fetch-Site":      "same-origin",
		ConsoleContractHeader: ConsoleContractVersion,
	}
}

func newT15Handler(t *testing.T, now time.Time) (*Handler, http.Handler) {
	t.Helper()
	db := httpTestDB(t)
	if err := db.AutoMigrate(
		&models.RemoteRefreshJobItem{},
		&models.RemoteConnectionSyncLease{},
		&models.DomainCheckResultRecord{},
	); err != nil {
		t.Fatalf("migrate t15 tables: %v", err)
	}
	createInstalledAdmin(t, db)
	hub := events.NewHub()
	var step atomic.Int64
	h := &Handler{
		Config: config.Config{
			DevMode:       false,
			PublicBaseURL: "https://mail.example.test",
			SessionSecret: "t15-session-secret",
			FrontendDist:  t.TempDir(),
		},
		DB:       db,
		APIKeys:  auth.APIKeyService{DB: db},
		Sessions: auth.NewSessionService("t15-session-secret", db),
		Hub:      hub,
		Clock:    localday.NewFixedClock(now),
		RateLimiter: ratelimit.NewWithOptions(ratelimit.Options{
			Now: func() time.Time {
				return now.Add(time.Duration(step.Add(1)) * 10 * time.Second)
			},
		}),
	}
	h.SetCalendar(localday.SystemLocal())
	return h, NewRouter(h)
}

func TestT15AdminTasksSharedInspectionsAuthzAndZeroPersonalLeak(t *testing.T) {
	now := time.Date(2026, 7, 1, 10, 0, 0, 0, time.UTC)
	h, router := newT15Handler(t, now)
	db := h.DB

	var root models.User
	if err := db.Where("is_root = ?", true).First(&root).Error; err != nil {
		t.Fatal(err)
	}
	adminDomainsA := createShareTestUser(t, db, "t15-admin-dom-a@example.test")
	adminDomainsB := createShareTestUser(t, db, "t15-admin-dom-b@example.test")
	adminOrders := createShareTestUser(t, db, "t15-admin-orders@example.test")
	adminExportsOnly := createShareTestUser(t, db, "t15-admin-exports@example.test")
	disabledAdmin := createShareTestUser(t, db, "t15-admin-disabled@example.test")
	ordinary := createShareTestUser(t, db, "t15-user@example.test")

	for _, up := range []struct {
		id      uint
		updates map[string]any
	}{
		{adminDomainsA.ID, map[string]any{"role": models.UserRoleAdmin, "admin_permissions": `["domains"]`}},
		{adminDomainsB.ID, map[string]any{"role": models.UserRoleAdmin, "admin_permissions": `["domains","overview"]`}},
		{adminOrders.ID, map[string]any{"role": models.UserRoleAdmin, "admin_permissions": `["orders"]`}},
		{adminExportsOnly.ID, map[string]any{"role": models.UserRoleAdmin, "admin_permissions": `["exports"]`}},
		{disabledAdmin.ID, map[string]any{"role": models.UserRoleAdmin, "admin_permissions": `["domains"]`, "enabled": false}},
	} {
		if err := db.Model(&models.User{}).Where("id = ?", up.id).Updates(up.updates).Error; err != nil {
			t.Fatal(err)
		}
	}
	// 重新读取最新角色字段以便签发会话。
	for _, u := range []*models.User{&adminDomainsA, &adminDomainsB, &adminOrders, &adminExportsOnly, &disabledAdmin} {
		if err := db.First(u, u.ID).Error; err != nil {
			t.Fatal(err)
		}
	}

	// Root 本人创建个人刷新、个人导入与批量核对任务：管理端 A02 即便是 Root 也必须零个人任务！
	rootRefresh := models.RemoteRefreshJob{
		OwnerID: root.ID, Family: models.RemoteFamilyOutlook, Status: "running",
		Total: 10, Succeeded: 3, Revision: 2, CreatedAt: now.Add(-10 * time.Minute), UpdatedAt: now,
	}
	rootImport := models.RemoteImportJob{
		OwnerID: root.ID, Family: models.RemoteFamilyGmail, Status: "running",
		Total: 5, Processed: 2, Created: 2, Revision: 1, CreatedAt: now.Add(-8 * time.Minute), UpdatedAt: now,
	}
	rootBatch := models.BatchTask{
		OwnerID: root.ID, Name: "root-private-batch", Mode: "quick", Status: "running",
		Revision: 3, CreatedAt: now.Add(-6 * time.Minute), UpdatedAt: now,
	}
	for _, m := range []any{&rootRefresh, &rootImport, &rootBatch} {
		if err := db.Create(m).Error; err != nil {
			t.Fatal(err)
		}
	}

	// 管理员 A 发起一次手动巡检 + 系统定时巡检各一条 + 一条逐域检查记录。
	finishedManual := now.Add(-20 * time.Minute)
	manualRun := models.DomainCheckRun{
		Trigger:         jobs.DomainCheckTriggerManual,
		Status:          jobs.DomainCheckStatusSuccess,
		Total:           4,
		Checked:         4,
		Passed:          3,
		Failed:          1,
		StartedAt:       now.Add(-25 * time.Minute),
		FinishedAt:      &finishedManual,
		Revision:        4,
		InitiatorUserID: &adminDomainsA.ID,
	}
	scheduleRun := models.DomainCheckRun{
		Trigger:         jobs.DomainCheckTriggerSchedule,
		Status:          jobs.DomainCheckStatusRunning,
		Total:           10,
		Checked:         5,
		Passed:          5,
		Failed:          0,
		StartedAt:       now.Add(-5 * time.Minute),
		Revision:        2,
		InitiatorUserID: nil,
	}
	if err := db.Create(&manualRun).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&scheduleRun).Error; err != nil {
		t.Fatal(err)
	}
	dom := createShareTestDomain(t, db, "t15-inspect.example.test", models.DomainModePublic, nil)
	recRow := models.DomainCheckResultRecord{
		RunID:         manualRun.ID,
		DomainID:      dom.ID,
		Domain:        dom.Domain,
		ExpectedMX:    "mx.example.test",
		MXVerified:    true,
		WildcardOK:    true,
		Status:        jobs.DomainHealthStatusHealthy,
		MXRecordsJSON: `["mx.example.test"]`,
		ProbesJSON:    `[]`,
		DurationMS:    42,
		CreatedAt:     finishedManual,
	}
	if err := db.Create(&recRow).Error; err != nil {
		t.Fatal(err)
	}

	rootHdrs := t15SessionHeaders(t, h, root)
	domBHdrs := t15SessionHeaders(t, h, adminDomainsB)
	ordersHdrs := t15SessionHeaders(t, h, adminOrders)
	exportsHdrs := t15SessionHeaders(t, h, adminExportsOnly)
	disabledHdrs := t15SessionHeaders(t, h, disabledAdmin)
	ordinaryHdrs := t15SessionHeaders(t, h, ordinary)

	manualRef := formatTaskRef(taskSideAdmin, taskKindDomainCheck, manualRun.ID)
	scheduleRef := formatTaskRef(taskSideAdmin, taskKindDomainCheck, scheduleRun.ID)
	rootPersonalRef := formatTaskRef(taskSideApp, taskKindRemoteRefresh, rootRefresh.ID)

	// 1. 匿名、普通用户、停用管理员、仅 exports 管理员一律 404 隐匿。
	for name, hdrs := range map[string]map[string]string{
		"anonymous":     nil,
		"ordinary":      ordinaryHdrs,
		"exports_only":  exportsHdrs,
		"disabledAdmin": disabledHdrs,
	} {
		for _, p := range []string{"/api/admin/tasks", "/api/admin/tasks/" + manualRef, "/api/admin/tasks/stream"} {
			res := perform(router, http.MethodGet, p, nil, hdrs)
			if res.Code != http.StatusNotFound {
				t.Fatalf("principal=%s GET %s = %d, want 404: %s", name, p, res.Code, res.Body.String())
			}
		}
	}

	// 2. 管理员 B（domains）和 Root 均可跨发起人看到手动 + 定时巡检，且管理端零个人任务、仅 view_detail 动作。
	for label, hdrs := range map[string]map[string]string{"root": rootHdrs, "admin_domains_b": domBHdrs} {
		res := perform(router, http.MethodGet, "/api/admin/tasks?per_page=50", nil, hdrs)
		if res.Code != http.StatusOK {
			t.Fatalf("%s GET /api/admin/tasks = %d: %s", label, res.Code, res.Body.String())
		}
		var env testEnvelope[ConsoleTaskPage]
		if err := json.Unmarshal(res.Body.Bytes(), &env); err != nil {
			t.Fatal(err)
		}
		if env.Data.Total != 2 || len(env.Data.Items) != 2 {
			t.Fatalf("%s admin tasks total=%d len=%d, want 2 (must exclude Root personal tasks): %+v", label, env.Data.Total, len(env.Data.Items), env.Data)
		}
		if env.Data.Summary.Total != 2 || env.Data.Summary.Active != 1 || env.Data.Summary.Attention != 1 || env.Data.Summary.Completed != 0 {
			t.Fatalf("%s unexpected summary: %+v", label, env.Data.Summary)
		}
		for _, item := range env.Data.Items {
			if item.Side != taskSideAdmin || item.Kind != taskKindDomainCheck {
				t.Fatalf("%s leaked non-admin task: %+v", label, item)
			}
			if !slices.Equal(item.AvailableActions, []string{taskActionViewDetail}) {
				t.Fatalf("%s shared domain check must be read-only view_detail, got %v", label, item.AvailableActions)
			}
			if item.Revision < 1 {
				t.Fatalf("%s revision must be positive, got %d", label, item.Revision)
			}
		}
		// 管理员 B 也可查看管理员 A 发起的手动巡检详情，含逐域记录与只读动作。
		detailRes := perform(router, http.MethodGet, "/api/admin/tasks/"+manualRef, nil, hdrs)
		if detailRes.Code != http.StatusOK {
			t.Fatalf("%s GET %s = %d: %s", label, manualRef, detailRes.Code, detailRes.Body.String())
		}
		var detailEnv testEnvelope[struct {
			ConsoleTaskSummary
			Detail taskDomainCheckDetail `json:"detail"`
		}]
		if err := json.Unmarshal(detailRes.Body.Bytes(), &detailEnv); err != nil {
			t.Fatal(err)
		}
		if detailEnv.Data.TaskRef != manualRef || detailEnv.Data.Origin != taskOriginManual || detailEnv.Data.Status != taskStatusPartial ||
			len(detailEnv.Data.Detail.RecentRecords) != 1 || detailEnv.Data.Detail.RecentRecords[0].Domain != dom.Domain {
			t.Fatalf("%s unexpected manual check detail: %+v", label, detailEnv.Data)
		}
		// 管理端查个人 task_ref 返回 404；传个人 kind 返回 400。
		if cross := perform(router, http.MethodGet, "/api/admin/tasks/"+rootPersonalRef, nil, hdrs); cross.Code != http.StatusNotFound {
			t.Fatalf("%s cross-side ref = %d, want 404", label, cross.Code)
		}
		if badKind := perform(router, http.MethodGet, "/api/admin/tasks?kind=remote_refresh", nil, hdrs); badKind.Code != http.StatusBadRequest {
			t.Fatalf("%s personal kind on admin = %d, want 400", label, badKind.Code)
		}
	}

	// 3. origin 过滤（manual / system）准确区分手动与定时巡检。
	sysRes := perform(router, http.MethodGet, "/api/admin/tasks?origin=system", nil, domBHdrs)
	if sysRes.Code != http.StatusOK {
		t.Fatalf("origin=system = %d: %s", sysRes.Code, sysRes.Body.String())
	}
	var sysEnv testEnvelope[ConsoleTaskPage]
	if err := json.Unmarshal(sysRes.Body.Bytes(), &sysEnv); err != nil {
		t.Fatal(err)
	}
	if sysEnv.Data.Total != 1 || sysEnv.Data.Items[0].TaskRef != scheduleRef || sysEnv.Data.Items[0].Origin != taskOriginSystem {
		t.Fatalf("origin=system unexpected: %+v", sysEnv.Data)
	}

	// 4. 无 domains 权限的业务管理员（仅 orders）：列表 200 空集 + 全零 summary，详情 404。
	ordList := perform(router, http.MethodGet, "/api/admin/tasks", nil, ordersHdrs)
	if ordList.Code != http.StatusOK {
		t.Fatalf("orders admin GET /api/admin/tasks = %d, want 200: %s", ordList.Code, ordList.Body.String())
	}
	var ordEnv testEnvelope[ConsoleTaskPage]
	if err := json.Unmarshal(ordList.Body.Bytes(), &ordEnv); err != nil {
		t.Fatal(err)
	}
	if ordEnv.Data.Total != 0 || len(ordEnv.Data.Items) != 0 || ordEnv.Data.TotalPages != 1 || ordEnv.Data.Summary != (ConsoleTaskStatsSummary{}) {
		t.Fatalf("orders admin expected empty zero summary, got %+v", ordEnv.Data)
	}
	if ordDetail := perform(router, http.MethodGet, "/api/admin/tasks/"+manualRef, nil, ordersHdrs); ordDetail.Code != http.StatusNotFound {
		t.Fatalf("orders admin GET detail = %d, want 404", ordDetail.Code)
	}
}

func TestT15AppTasksProjectionIsolationFiltersPaginationAndKeyGuard(t *testing.T) {
	now := time.Date(2026, 7, 2, 12, 0, 0, 0, time.UTC)
	h, router := newT15Handler(t, now)
	db := h.DB

	alice := createShareTestUser(t, db, "t15-app-alice@example.test")
	bob := createShareTestUser(t, db, "t15-app-bob@example.test")
	aliceHdrs := t15SessionHeaders(t, h, alice)
	bobHdrs := t15SessionHeaders(t, h, bob)

	// 预置 Alice 三类任务 + 关联日志/明细/轮次，以及 Bob 一条任务。
	refStarted := now.Add(-3 * time.Hour)
	aliceRefresh := models.RemoteRefreshJob{
		OwnerID: alice.ID, Family: models.RemoteFamilyOutlook, Status: "running",
		Total: 10, Succeeded: 4, Failed: 1, Skipped: 1, Unknown: 1,
		HasPersistedItems: true, Revision: 5, ReasonCode: "WORKER_PAUSED", Concurrency: 20,
		StartedAt: &refStarted, CreatedAt: now.Add(-3 * time.Hour), UpdatedAt: now.Add(-10 * time.Minute),
	}
	if err := db.Create(&aliceRefresh).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.RemoteRefreshJobItem{
		JobID: aliceRefresh.ID, OwnerID: alice.ID, Family: models.RemoteFamilyOutlook,
		ConnectionID: 101, Address: "a1@outlook.com", Ordinal: 1, State: models.RemoteRefreshItemNotStarted,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.RemoteRefreshLog{
		JobID: aliceRefresh.ID, OwnerID: alice.ID, ConnectionID: 101, Address: "a1@outlook.com",
		Status: "error", Error: "Bearer super-secret-token leaked", CreatedAt: now.Add(-15 * time.Minute),
	}).Error; err != nil {
		t.Fatal(err)
	}

	impFinished := now.Add(-90 * time.Minute)
	aliceImport := models.RemoteImportJob{
		OwnerID: alice.ID, Family: models.RemoteFamilyGmail, Status: "completed",
		VerifyLive: true, Total: 10, Processed: 10, Created: 6, Degraded: 2, Skipped: 2, Rejected: 1, Failed: 1,
		Revision:   0, // 验证 0 也会投影为单调正整数 >= 1
		FinishedAt: &impFinished, CreatedAt: now.Add(-2 * time.Hour), UpdatedAt: impFinished,
	}
	if err := db.Create(&aliceImport).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.RemoteImportLog{
		JobID: aliceImport.ID, OwnerID: alice.ID, Line: 1, Address: "g1@gmail.com",
		Status: "degraded", Error: "temporary provider throttle", CreatedAt: impFinished,
	}).Error; err != nil {
		t.Fatal(err)
	}

	dom := createShareTestDomain(t, db, "t15-batch.example.test", models.DomainModePrivate, &alice.ID)
	box := createShareTestMailbox(t, db, alice, dom, "u@t15-batch.example.test")
	batchStart := now.Add(-40 * time.Minute)
	aliceBatch := models.BatchTask{
		OwnerID: alice.ID, Name: "VIP Verify Batch", Mode: "precise", DurationMinutes: 60,
		FirstStartedAt: &batchStart, Status: "running", Revision: 3,
		CreatedAt: now.Add(-45 * time.Minute), UpdatedAt: now.Add(-5 * time.Minute),
	}
	if err := db.Create(&aliceBatch).Error; err != nil {
		t.Fatal(err)
	}
	round := models.BatchRound{
		TaskID: aliceBatch.ID, StartedAt: batchStart,
		Deadline: batchStart.Add(60 * time.Minute), CheckUntil: batchStart.Add(62 * time.Minute),
		Status: "running",
	}
	if err := db.Create(&round).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.BatchTarget{
		TaskID: aliceBatch.ID, Email: box.Email, Expected: "TopSecretCode999",
		MailboxID: box.ID, RoundID: &round.ID, Status: "confirmed", OriginalStatus: "confirmed", Revision: 2,
	}).Error; err != nil {
		t.Fatal(err)
	}

	bobRefresh := models.RemoteRefreshJob{
		OwnerID: bob.ID, Family: models.RemoteFamilyGmail, Status: "completed",
		Total: 2, Succeeded: 2, Revision: 1, CreatedAt: now.Add(-1 * time.Hour), UpdatedAt: now.Add(-30 * time.Minute),
	}
	if err := db.Create(&bobRefresh).Error; err != nil {
		t.Fatal(err)
	}

	// 1. 个人列表聚合、汇总、单调 revision 与跨用户隔离。
	res := perform(router, http.MethodGet, "/api/app/tasks?per_page=50", nil, aliceHdrs)
	if res.Code != http.StatusOK {
		t.Fatalf("GET /api/app/tasks = %d: %s", res.Code, res.Body.String())
	}
	var pageEnv testEnvelope[ConsoleTaskPage]
	if err := json.Unmarshal(res.Body.Bytes(), &pageEnv); err != nil {
		t.Fatal(err)
	}
	if pageEnv.Data.Total != 3 || pageEnv.Data.Summary.Total != 3 || pageEnv.Data.Summary.Active != 2 || pageEnv.Data.Summary.Attention != 1 {
		t.Fatalf("unexpected app task page/summary: %+v", pageEnv.Data)
	}
	byKind := map[string]ConsoleTaskSummary{}
	for _, item := range pageEnv.Data.Items {
		byKind[item.Kind] = item
		if item.Revision < 1 {
			t.Fatalf("task %s revision=%d, want >= 1", item.TaskRef, item.Revision)
		}
	}
	if byKind[taskKindRemoteImport].Succeeded != 6 || byKind[taskKindRemoteImport].Status != taskStatusPartial {
		t.Fatalf("import degraded must not double-count succeeded: %+v", byKind[taskKindRemoteImport])
	}
	if byKind[taskKindBatchReview].RoundID == nil || *byKind[taskKindBatchReview].RoundID != round.ID || byKind[taskKindBatchReview].CheckUntil == nil {
		t.Fatalf("batch_review missing round_id/check_until: %+v", byKind[taskKindBatchReview])
	}
	if byKind[taskKindBatchReview].DetailPath != "/app/batch-review/"+strconv.FormatUint(uint64(aliceBatch.ID), 10) {
		t.Fatalf("unexpected batch detail_path: %s", byKind[taskKindBatchReview].DetailPath)
	}

	// 2. 详情校验：刷新脱敏日志 + 导入不可续跑提示码 + 核对轮次统计。
	refRef := formatTaskRef(taskSideApp, taskKindRemoteRefresh, aliceRefresh.ID)
	refDetailRes := perform(router, http.MethodGet, "/api/app/tasks/"+refRef, nil, aliceHdrs)
	if refDetailRes.Code != http.StatusOK {
		t.Fatalf("GET %s = %d: %s", refRef, refDetailRes.Code, refDetailRes.Body.String())
	}
	if strings.Contains(refDetailRes.Body.String(), "super-secret-token") {
		t.Fatalf("refresh detail leaked secret token in log error: %s", refDetailRes.Body.String())
	}
	var refDetailEnv testEnvelope[struct {
		ConsoleTaskSummary
		Detail taskRemoteRefreshDetail `json:"detail"`
	}]
	if err := json.Unmarshal(refDetailRes.Body.Bytes(), &refDetailEnv); err != nil {
		t.Fatal(err)
	}
	if refDetailEnv.Data.Detail.ItemCounts[models.RemoteRefreshItemNotStarted] != 1 {
		t.Fatalf("unexpected refresh item_counts: %+v", refDetailEnv.Data.Detail.ItemCounts)
	}

	impRef := formatTaskRef(taskSideApp, taskKindRemoteImport, aliceImport.ID)
	impDetailRes := perform(router, http.MethodGet, "/api/app/tasks/"+impRef, nil, aliceHdrs)
	if impDetailRes.Code != http.StatusOK {
		t.Fatalf("GET %s = %d: %s", impRef, impDetailRes.Code, impDetailRes.Body.String())
	}
	var impDetailEnv testEnvelope[struct {
		ConsoleTaskSummary
		Detail taskRemoteImportDetail `json:"detail"`
	}]
	if err := json.Unmarshal(impDetailRes.Body.Bytes(), &impDetailEnv); err != nil {
		t.Fatal(err)
	}
	if impDetailEnv.Data.Detail.Resumable || impDetailEnv.Data.Detail.ResubmitHintCode != taskImportNotResumableCode || impDetailEnv.Data.Detail.Degraded != 2 {
		t.Fatalf("unexpected import detail: %+v", impDetailEnv.Data.Detail)
	}

	// 3. 跨用户、跨视角与非法 ref 一律 404。
	for _, badPath := range []string{
		"/api/app/tasks/" + refRef, // Bob 查 Alice 任务
	} {
		if r := perform(router, http.MethodGet, badPath, nil, bobHdrs); r.Code != http.StatusNotFound {
			t.Fatalf("bob GET %s = %d, want 404", badPath, r.Code)
		}
	}
	for _, badRef := range []string{"admin_domain_check_1", "app_remote_refresh_01", "app_unknown_1", "invalid"} {
		if r := perform(router, http.MethodGet, "/api/app/tasks/"+badRef, nil, aliceHdrs); r.Code != http.StatusNotFound {
			t.Fatalf("alice GET /api/app/tasks/%s = %d, want 404", badRef, r.Code)
		}
	}

	// 4. 任务专用 Key 与普通 API Key 访问 /api/app/tasks* 均返回 401 且不计次。
	svc := auth.APIKeyService{DB: db}
	taskKey, taskKeyPlain, err := svc.CreateBatchReader(alice.ID, aliceBatch.ID, "t15-batch-key", 10)
	if err != nil {
		t.Fatal(err)
	}
	_, normalKeyPlain, err := svc.CreateFor(&alice.ID, "t15-normal-key", 10, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{taskKeyPlain, normalKeyPlain} {
		for _, p := range []string{"/api/app/tasks", "/api/app/tasks/" + refRef, "/api/app/tasks/stream"} {
			r := perform(router, http.MethodGet, p, nil, map[string]string{"X-API-Key": k})
			if r.Code != http.StatusUnauthorized {
				t.Fatalf("API key GET %s = %d, want 401: %s", p, r.Code, r.Body.String())
			}
		}
	}
	var refreshedKey models.APIKey
	if err := db.First(&refreshedKey, taskKey.ID).Error; err != nil || refreshedKey.TotalUsed != 0 {
		t.Fatalf("task key must not meter on /api/app/tasks: used=%d err=%v", refreshedKey.TotalUsed, err)
	}

	// 5. 分页档位 50/200/500、越界 400、倒挂与等值时间 400、超末页钳位、半开时间区间与敏感词不命中。
	for _, validPerPage := range []string{"50", "200", "500"} {
		if r := perform(router, http.MethodGet, "/api/app/tasks?per_page="+validPerPage, nil, aliceHdrs); r.Code != http.StatusOK {
			t.Fatalf("per_page=%s = %d, want 200", validPerPage, r.Code)
		}
	}
	for _, badQuery := range []string{
		"per_page=0",
		"per_page=501",
		"page=0",
		"kind=domain_check",
		"status=unknown_state",
		"family=yahoo",
		"sort=secret",
		"direction=sideways",
		"created_from=2026-07-02T11:00:00Z&created_before=2026-07-02T10:00:00Z",
		"created_from=2026-07-02T11:00:00Z&created_before=2026-07-02T11:00:00Z",
	} {
		if r := perform(router, http.MethodGet, "/api/app/tasks?"+badQuery, nil, aliceHdrs); r.Code != http.StatusBadRequest {
			t.Fatalf("invalid query %q = %d, want 400: %s", badQuery, r.Code, r.Body.String())
		}
	}
	clamped := perform(router, http.MethodGet, "/api/app/tasks?page=99&per_page=2", nil, aliceHdrs)
	if clamped.Code != http.StatusOK {
		t.Fatalf("clamped page = %d", clamped.Code)
	}
	var clampedEnv testEnvelope[ConsoleTaskPage]
	if err := json.Unmarshal(clamped.Body.Bytes(), &clampedEnv); err != nil {
		t.Fatal(err)
	}
	if clampedEnv.Data.Page != 2 || clampedEnv.Data.TotalPages != 2 || len(clampedEnv.Data.Items) != 1 || clampedEnv.Data.Summary.Total != 3 {
		t.Fatalf("unexpected clamped page: %+v", clampedEnv.Data)
	}
	// 半开区间精确命中 aliceImport（created_at = now-2h）而不含 aliceRefresh（now-3h）与 aliceBatch（now-45m）。
	fromStr := url.QueryEscape(now.Add(-2 * time.Hour).Format(time.RFC3339))
	beforeStr := url.QueryEscape(now.Add(-1 * time.Hour).Format(time.RFC3339))
	winRes := perform(router, http.MethodGet, "/api/app/tasks?created_from="+fromStr+"&created_before="+beforeStr, nil, aliceHdrs)
	if winRes.Code != http.StatusOK {
		t.Fatalf("time window = %d: %s", winRes.Code, winRes.Body.String())
	}
	var winEnv testEnvelope[ConsoleTaskPage]
	if err := json.Unmarshal(winRes.Body.Bytes(), &winEnv); err != nil {
		t.Fatal(err)
	}
	if winEnv.Data.Total != 1 || winEnv.Data.Items[0].TaskRef != impRef {
		t.Fatalf("time window expected only import job, got %+v", winEnv.Data)
	}
	// 搜索 q 不匹配敏感 expected 值。
	secretProbe := perform(router, http.MethodGet, "/api/app/tasks?q=TopSecretCode999", nil, aliceHdrs)
	var secretEnv testEnvelope[ConsoleTaskPage]
	if err := json.Unmarshal(secretProbe.Body.Bytes(), &secretEnv); err != nil {
		t.Fatal(err)
	}
	if secretEnv.Data.Total != 0 {
		t.Fatalf("q leaked sensitive batch expected value: %+v", secretEnv.Data)
	}
}

func TestT15TaskStreamsSnapshotLiveEventClientDisconnectAndAdminRevocation(t *testing.T) {
	origCheck := taskStreamAuthCheckInterval
	origHB := taskStreamHeartbeatInterval
	taskStreamAuthCheckInterval = 25 * time.Millisecond
	taskStreamHeartbeatInterval = 5 * time.Second
	t.Cleanup(func() {
		taskStreamAuthCheckInterval = origCheck
		taskStreamHeartbeatInterval = origHB
	})

	now := time.Date(2026, 7, 3, 9, 0, 0, 0, time.UTC)
	h, router := newT15Handler(t, now)
	db := h.DB

	alice := createShareTestUser(t, db, "t15-stream-alice@example.test")
	adminDom := createShareTestUser(t, db, "t15-stream-admin@example.test")
	if err := db.Model(&adminDom).Updates(map[string]any{
		"role":              models.UserRoleAdmin,
		"admin_permissions": `["domains"]`,
		"authz_revision":    2,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(&adminDom, adminDom.ID).Error; err != nil {
		t.Fatal(err)
	}

	activeRefresh := models.RemoteRefreshJob{
		OwnerID: alice.ID, Family: models.RemoteFamilyOutlook, Status: "running",
		Total: 10, Succeeded: 2, Revision: 3, CreatedAt: now.Add(-5 * time.Minute), UpdatedAt: now,
	}
	if err := db.Create(&activeRefresh).Error; err != nil {
		t.Fatal(err)
	}
	activeRun := models.DomainCheckRun{
		Trigger: jobs.DomainCheckTriggerManual, Status: jobs.DomainCheckStatusRunning,
		Total: 4, Checked: 1, Passed: 1, StartedAt: now.Add(-2 * time.Minute), Revision: 2,
	}
	if err := db.Create(&activeRun).Error; err != nil {
		t.Fatal(err)
	}

	// 同源读校验：缺失 Origin/Referer/Sec-Fetch-Site 拒绝 403。
	aliceTok, err := h.Sessions.Create(alice.ID, alice.Role, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	noOriginRes := perform(router, http.MethodGet, "/api/app/tasks/stream", nil, map[string]string{"Cookie": "jovemail_session=" + aliceTok})
	if noOriginRes.Code != http.StatusForbidden {
		t.Fatalf("app stream without same-origin = %d, want 403", noOriginRes.Code)
	}

	srv := httptest.NewServer(router)
	defer srv.Close()

	// 1. 个人流：首帧 snapshot + 实时 task 增量推送 + 客户端断开不停止后台任务。
	appCtx, appCancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer appCancel()
	appReq, err := http.NewRequestWithContext(appCtx, http.MethodGet, srv.URL+"/api/app/tasks/stream", nil)
	if err != nil {
		t.Fatal(err)
	}
	appReq.Header.Set("Cookie", "jovemail_session="+aliceTok)
	appReq.Header.Set("Sec-Fetch-Site", "same-origin")
	appResp, err := http.DefaultClient.Do(appReq)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = appResp.Body.Close() }()
	if appResp.StatusCode != http.StatusOK || !strings.HasPrefix(appResp.Header.Get("Content-Type"), "text/event-stream") {
		t.Fatalf("app stream status=%d ct=%q", appResp.StatusCode, appResp.Header.Get("Content-Type"))
	}

	reader := bufio.NewReader(appResp.Body)
	readEvent := func(r *bufio.Reader) (string, string) {
		t.Helper()
		var evName, data string
		for {
			line, readErr := r.ReadString('\n')
			if readErr != nil {
				if readErr == io.EOF && evName != "" {
					return evName, data
				}
				t.Fatalf("read stream line failed: %v", readErr)
			}
			line = strings.TrimRight(line, "\r\n")
			if line == "" {
				if evName != "" || data != "" {
					return evName, data
				}
				continue
			}
			if strings.HasPrefix(line, "event:") {
				evName = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
			} else if strings.HasPrefix(line, "data:") {
				data = strings.TrimSpace(strings.TrimPrefix(line, "data:"))
			}
		}
	}

	ev1, data1 := readEvent(reader)
	if ev1 != "snapshot" {
		t.Fatalf("first app stream event = %q, want snapshot (data=%s)", ev1, data1)
	}
	var snap taskStreamSnapshot
	if err := json.Unmarshal([]byte(data1), &snap); err != nil {
		t.Fatal(err)
	}
	if snap.Side != taskSideApp || len(snap.Items) != 1 || snap.Items[0].TaskRef != formatTaskRef(taskSideApp, taskKindRemoteRefresh, activeRefresh.ID) {
		t.Fatalf("unexpected app snapshot: %+v", snap)
	}

	// 发布一条单调递增 revision=4 的个人任务事件。
	h.publishAppTaskEvent(alice.ID, ConsoleTaskSummary{
		TaskRef:  formatTaskRef(taskSideApp, taskKindRemoteRefresh, activeRefresh.ID),
		Kind:     taskKindRemoteRefresh,
		Revision: 4,
		Status:   taskStatusCompleted,
	})
	ev2, data2 := readEvent(reader)
	if ev2 != "task" {
		t.Fatalf("second app stream event = %q, want task", ev2)
	}
	var pushed events.TaskEvent
	if err := json.Unmarshal([]byte(data2), &pushed); err != nil {
		t.Fatal(err)
	}
	if pushed.Revision != 4 || pushed.Status != taskStatusCompleted {
		t.Fatalf("unexpected pushed task event: %+v", pushed)
	}
	// 客户端断开，确认后台刷新任务保持 running 且未被置 stop_requested。
	appCancel()
	var afterDisconnect models.RemoteRefreshJob
	if err := db.First(&afterDisconnect, activeRefresh.ID).Error; err != nil || afterDisconnect.Status != "running" || afterDisconnect.StopRequested {
		t.Fatalf("disconnecting stream must not stop background job: %+v err=%v", afterDisconnect, err)
	}

	// 2. 管理流：首帧 snapshot，随后撤销该管理员 domains 权限并推进 authz_revision -> 主动推送 authz_changed 并立即断流！
	adminTok, err := h.Sessions.Create(adminDom.ID, adminDom.Role, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	adminCtx, adminCancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer adminCancel()
	adminReq, err := http.NewRequestWithContext(adminCtx, http.MethodGet, srv.URL+"/api/admin/tasks/stream", nil)
	if err != nil {
		t.Fatal(err)
	}
	adminReq.Header.Set("Cookie", "jovemail_session="+adminTok)
	adminReq.Header.Set("Sec-Fetch-Site", "same-origin")
	adminResp, err := http.DefaultClient.Do(adminReq)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = adminResp.Body.Close() }()
	if adminResp.StatusCode != http.StatusOK {
		t.Fatalf("admin stream status = %d", adminResp.StatusCode)
	}
	adminReader := bufio.NewReader(adminResp.Body)
	aev1, adata1 := readEvent(adminReader)
	if aev1 != "snapshot" || !strings.Contains(adata1, formatTaskRef(taskSideAdmin, taskKindDomainCheck, activeRun.ID)) {
		t.Fatalf("unexpected admin snapshot: ev=%q data=%s", aev1, adata1)
	}

	// 发布一条管理端巡检实时事件，确认具备 domains 权限的管理流可收到 task 增量事件。
	h.publishAdminTaskEvent(models.AdminDomains, ConsoleTaskSummary{
		TaskRef:  formatTaskRef(taskSideAdmin, taskKindDomainCheck, activeRun.ID),
		Kind:     taskKindDomainCheck,
		Revision: 3,
		Status:   taskStatusRunning,
	})
	aevLive, adataLive := readEvent(adminReader)
	if aevLive != "task" {
		t.Fatalf("expected admin live task event, got ev=%q data=%s", aevLive, adataLive)
	}
	var pushedAdmin events.TaskEvent
	if err := json.Unmarshal([]byte(adataLive), &pushedAdmin); err != nil {
		t.Fatal(err)
	}
	if pushedAdmin.Side != taskSideAdmin || pushedAdmin.RequiredPerm != models.AdminDomains || pushedAdmin.Revision != 3 || pushedAdmin.Status != taskStatusRunning {
		t.Fatalf("unexpected pushed admin task event: %+v", pushedAdmin)
	}

	// 撤销管理员权限（降级普通用户并推进 authz_revision 2 -> 3）。
	if err := db.Model(&models.User{}).Where("id = ?", adminDom.ID).Updates(map[string]any{
		"role":              models.UserRoleUser,
		"admin_permissions": `[]`,
		"authz_revision":    3,
	}).Error; err != nil {
		t.Fatal(err)
	}

	aev2, adata2 := readEvent(adminReader)
	if aev2 != "authz_changed" || !strings.Contains(adata2, `"authz_revision":3`) {
		t.Fatalf("expected authz_changed close signal after revocation, got ev=%q data=%s", aev2, adata2)
	}
	// 确认流已经由服务端关闭（读取到 EOF）。
	rest, err := io.ReadAll(adminReader)
	if err != nil {
		t.Fatalf("expected clean EOF after authz_changed, got err=%v", err)
	}
	if strings.TrimSpace(string(rest)) != "" {
		t.Fatalf("expected no trailing events after authz_changed, got %q", string(rest))
	}
}

func TestT15_2_CrossPageRefreshPreviewTokenScopeGuardAndQueuedStop(t *testing.T) {
	now := time.Now().UTC()
	h, router := newT15Handler(t, now)
	db := h.DB

	alice := createShareTestUser(t, db, "t15-2-alice@example.test")
	bob := createShareTestUser(t, db, "t15-2-bob@example.test")
	aliceHdrs := t15SessionHeaders(t, h, alice)
	bobHdrs := t15SessionHeaders(t, h, bob)

	// 1. 准备本人 100 Outlook + 50 Gmail 自绑连接（共 150）+ 1 号池连接 + 1 他人连接。
	outlookConns := make([]models.RemoteConnection, 100)
	for i := range outlookConns {
		outlookConns[i] = models.RemoteConnection{
			OwnerID:      alice.ID,
			AccessMode:   models.RemoteAccessModeSelfBound,
			ProviderKind: "microsoft_graph",
			Address:      fmt.Sprintf("t15-o-%03d@outlook.com", i),
			DisplayName:  fmt.Sprintf("Outlook-%03d", i),
			Status:       "healthy",
		}
	}
	if err := db.CreateInBatches(&outlookConns, 100).Error; err != nil {
		t.Fatalf("seed outlook connections: %v", err)
	}

	gmailConns := make([]models.RemoteConnection, 50)
	for i := range gmailConns {
		gmailConns[i] = models.RemoteConnection{
			OwnerID:      alice.ID,
			AccessMode:   models.RemoteAccessModeSelfBound,
			ProviderKind: "gmail_imap",
			Address:      fmt.Sprintf("t15-g-%03d@gmail.com", i),
			DisplayName:  fmt.Sprintf("Gmail-%03d", i),
			Status:       "healthy",
		}
	}
	if err := db.CreateInBatches(&gmailConns, 100).Error; err != nil {
		t.Fatalf("seed gmail connections: %v", err)
	}

	poolConn := models.RemoteConnection{
		OwnerID:      alice.ID,
		AccessMode:   models.RemoteAccessModePool,
		ProviderKind: "microsoft_graph",
		Address:      "t15-pool-001@outlook.com",
		DisplayName:  "Pool-001",
		Status:       "healthy",
	}
	bobConn := models.RemoteConnection{
		OwnerID:      bob.ID,
		AccessMode:   models.RemoteAccessModeSelfBound,
		ProviderKind: "microsoft_graph",
		Address:      "t15-bob-001@outlook.com",
		DisplayName:  "Bob-001",
		Status:       "healthy",
	}
	if err := db.Create(&poolConn).Error; err != nil {
		t.Fatalf("seed pool connection: %v", err)
	}
	if err := db.Create(&bobConn).Error; err != nil {
		t.Fatalf("seed other user connection: %v", err)
	}

	type errorEnvelope struct {
		Success bool   `json:"success"`
		Error   string `json:"error"`
		Code    string `json:"code"`
	}
	type idempotentRefreshResp struct {
		Job        models.RemoteRefreshJob `json:"job"`
		Idempotent bool                    `json:"idempotent"`
	}

	assertZeroJobs := func(stage string) {
		t.Helper()
		var jobCount, itemCount int64
		if err := db.Model(&models.RemoteRefreshJob{}).Count(&jobCount).Error; err != nil {
			t.Fatalf("%s count jobs: %v", stage, err)
		}
		if err := db.Model(&models.RemoteRefreshJobItem{}).Count(&itemCount).Error; err != nil {
			t.Fatalf("%s count items: %v", stage, err)
		}
		if jobCount != 0 || itemCount != 0 {
			t.Fatalf("%s expected 0 jobs and 0 items, got jobs=%d items=%d", stage, jobCount, itemCount)
		}
	}

	groupByFamily := func(groups []externalAccountsRefreshPreviewGroup) map[string]externalAccountsRefreshPreviewGroup {
		out := make(map[string]externalAccountsRefreshPreviewGroup, len(groups))
		for _, g := range groups {
			out[g.Family] = g
		}
		return out
	}

	// 2. 150 匹配预览：断言跨页可执行、eligible=150、preview_token 非空、分厂商 100/50 且带 target_hash。
	prevRes := perform(router, http.MethodPost, "/api/app/external-accounts/refresh-preview", map[string]any{
		"scope_mode": ConsoleScopeModeMatching,
	}, aliceHdrs)
	if prevRes.Code != http.StatusOK {
		t.Fatalf("150 preview = %d, want 200: %s", prevRes.Code, prevRes.Body.String())
	}
	var prev150Env testEnvelope[externalAccountsRefreshPreviewResponse]
	if err := json.Unmarshal(prevRes.Body.Bytes(), &prev150Env); err != nil {
		t.Fatal(err)
	}
	prev150 := prev150Env.Data
	if !prev150.CrossPageExecutionSupported || prev150.EligibleCount != 150 || prev150.TotalMatched != 150 || prev150.RejectedCount != 0 || prev150.PreviewToken == "" {
		t.Fatalf("unexpected 150 preview summary: %+v", prev150)
	}
	prev150Groups := groupByFamily(prev150.Groups)
	if prev150Groups[models.RemoteFamilyOutlook].EligibleCount != 100 || prev150Groups[models.RemoteFamilyOutlook].TargetHash == "" || !prev150Groups[models.RemoteFamilyOutlook].ExceedsSingleBatch {
		t.Fatalf("unexpected outlook group in 150 preview: %+v", prev150Groups[models.RemoteFamilyOutlook])
	}
	if prev150Groups[models.RemoteFamilyGmail].EligibleCount != 50 || prev150Groups[models.RemoteFamilyGmail].TargetHash == "" || prev150Groups[models.RemoteFamilyGmail].ExceedsSingleBatch {
		t.Fatalf("unexpected gmail group in 150 preview: %+v", prev150Groups[models.RemoteFamilyGmail])
	}

	// 3. 同数换人拦截（409 TARGET_SCOPE_CHANGED）：删 1 条本人 Outlook 并新建 1 条本人 Outlook（总数仍精确为 100）。
	if err := db.Delete(&outlookConns[0]).Error; err != nil {
		t.Fatalf("delete outlook conn for swap: %v", err)
	}
	swappedOutlook := models.RemoteConnection{
		OwnerID:      alice.ID,
		AccessMode:   models.RemoteAccessModeSelfBound,
		ProviderKind: "microsoft_graph",
		Address:      "t15-o-swapped@outlook.com",
		DisplayName:  "Outlook-Swapped",
		Status:       "healthy",
	}
	if err := db.Create(&swappedOutlook).Error; err != nil {
		t.Fatalf("create replacement outlook conn: %v", err)
	}

	swapRes := perform(router, http.MethodPost, "/api/remote-connections/refresh-jobs?family=outlook", map[string]any{
		"family":        models.RemoteFamilyOutlook,
		"preview_token": prev150.PreviewToken,
		"concurrency":   20,
	}, aliceHdrs)
	if swapRes.Code != http.StatusConflict {
		t.Fatalf("same-count swap submit = %d, want 409: %s", swapRes.Code, swapRes.Body.String())
	}
	var swapErr errorEnvelope
	if err := json.Unmarshal(swapRes.Body.Bytes(), &swapErr); err != nil {
		t.Fatal(err)
	}
	if swapErr.Code != ErrorCodeTargetScopeChanged {
		t.Fatalf("same-count swap error code = %q, want %q: %s", swapErr.Code, ErrorCodeTargetScopeChanged, swapRes.Body.String())
	}
	assertZeroJobs("after same-count swap")

	// 4. 过期令牌拦截（409 PREVIEW_EXPIRED）与跨用户令牌拦截（400）。
	crossUserRes := perform(router, http.MethodPost, "/api/remote-connections/refresh-jobs?family=outlook", map[string]any{
		"family":        models.RemoteFamilyOutlook,
		"preview_token": prev150.PreviewToken,
	}, bobHdrs)
	if crossUserRes.Code != http.StatusBadRequest {
		t.Fatalf("other user using alice preview_token = %d, want 400: %s", crossUserRes.Code, crossUserRes.Body.String())
	}

	expiredTok, err := h.signRefreshPreviewToken(refreshPreviewTokenPayload{
		Version:   remoteRefreshPreviewTokenVersion,
		OwnerID:   alice.ID,
		ScopeMode: ConsoleScopeModeMatching,
		Families: map[string]refreshPreviewFamilySnapshot{
			models.RemoteFamilyOutlook: {Count: 100, TargetHash: prev150Groups[models.RemoteFamilyOutlook].TargetHash},
		},
		Exp: time.Now().UTC().Add(-2 * time.Minute).Unix(),
	})
	if err != nil {
		t.Fatalf("sign expired preview_token: %v", err)
	}
	expRes := perform(router, http.MethodPost, "/api/remote-connections/refresh-jobs?family=outlook", map[string]any{
		"family":        models.RemoteFamilyOutlook,
		"preview_token": expiredTok,
	}, aliceHdrs)
	if expRes.Code != http.StatusConflict {
		t.Fatalf("expired preview_token = %d, want 409: %s", expRes.Code, expRes.Body.String())
	}
	var expErr errorEnvelope
	if err := json.Unmarshal(expRes.Body.Bytes(), &expErr); err != nil {
		t.Fatal(err)
	}
	if expErr.Code != ErrorCodePreviewExpired {
		t.Fatalf("expired preview_token code = %q, want %q: %s", expErr.Code, ErrorCodePreviewExpired, expRes.Body.String())
	}
	assertZeroJobs("after expired token")

	// 5. 混传 preview_token + connection_ids 拒收（400）。
	mixRes := perform(router, http.MethodPost, "/api/remote-connections/refresh-jobs?family=outlook", map[string]any{
		"family":         models.RemoteFamilyOutlook,
		"preview_token":  prev150.PreviewToken,
		"connection_ids": []uint{outlookConns[1].ID},
	}, aliceHdrs)
	if mixRes.Code != http.StatusBadRequest {
		t.Fatalf("combined preview_token + connection_ids = %d, want 400: %s", mixRes.Code, mixRes.Body.String())
	}
	assertZeroJobs("after mixed preview_token and connection_ids")

	// 6. 拦截自动后台启动以观测确定性排队态，重新预览 150 匹配并提交 Outlook 100 + Gmail 50。
	h.RefreshNotify = func() {}

	freshPrevRes := perform(router, http.MethodPost, "/api/app/external-accounts/refresh-preview", map[string]any{
		"scope_mode": ConsoleScopeModeMatching,
	}, aliceHdrs)
	if freshPrevRes.Code != http.StatusOK {
		t.Fatalf("fresh 150 preview = %d, want 200: %s", freshPrevRes.Code, freshPrevRes.Body.String())
	}
	var freshPrevEnv testEnvelope[externalAccountsRefreshPreviewResponse]
	if err := json.Unmarshal(freshPrevRes.Body.Bytes(), &freshPrevEnv); err != nil {
		t.Fatal(err)
	}
	freshPrev := freshPrevEnv.Data
	freshGroups := groupByFamily(freshPrev.Groups)
	if freshPrev.EligibleCount != 150 || freshPrev.PreviewToken == "" ||
		freshGroups[models.RemoteFamilyOutlook].EligibleCount != 100 ||
		freshGroups[models.RemoteFamilyGmail].EligibleCount != 50 ||
		freshGroups[models.RemoteFamilyOutlook].TargetHash == prev150Groups[models.RemoteFamilyOutlook].TargetHash {
		t.Fatalf("unexpected refreshed 150 preview after swap: %+v", freshPrev)
	}

	outlookSubmit := perform(router, http.MethodPost, "/api/remote-connections/refresh-jobs?family=outlook", map[string]any{
		"family":        models.RemoteFamilyOutlook,
		"preview_token": freshPrev.PreviewToken,
		"concurrency":   20,
		"request_id":    "t15-req-outlook-100",
	}, aliceHdrs)
	if outlookSubmit.Code != http.StatusCreated {
		t.Fatalf("submit outlook 100 = %d, want 201: %s", outlookSubmit.Code, outlookSubmit.Body.String())
	}
	var outlookJobEnv testEnvelope[models.RemoteRefreshJob]
	if err := json.Unmarshal(outlookSubmit.Body.Bytes(), &outlookJobEnv); err != nil {
		t.Fatal(err)
	}
	var dbOutlookJob models.RemoteRefreshJob
	if err := db.First(&dbOutlookJob, outlookJobEnv.Data.ID).Error; err != nil {
		t.Fatal(err)
	}
	if dbOutlookJob.Status != "queued" || !dbOutlookJob.HasPersistedItems || dbOutlookJob.Total != 100 || dbOutlookJob.Revision != 1 {
		t.Fatalf("unexpected queued outlook 100 job: %+v", dbOutlookJob)
	}
	var outlookItems []models.RemoteRefreshJobItem
	if err := db.Where("job_id = ?", dbOutlookJob.ID).Order("ordinal asc").Find(&outlookItems).Error; err != nil {
		t.Fatal(err)
	}
	if len(outlookItems) != 100 {
		t.Fatalf("outlook persisted items = %d, want 100", len(outlookItems))
	}
	for _, item := range outlookItems {
		if item.State != models.RemoteRefreshItemNotStarted {
			t.Fatalf("outlook item %d state=%q, want not_started", item.ID, item.State)
		}
	}

	gmailSubmit := perform(router, http.MethodPost, "/api/remote-connections/refresh-jobs?family=gmail", map[string]any{
		"family":        models.RemoteFamilyGmail,
		"preview_token": freshPrev.PreviewToken,
		"concurrency":   15,
		"request_id":    "t15-req-gmail-50",
	}, aliceHdrs)
	if gmailSubmit.Code != http.StatusCreated {
		t.Fatalf("submit gmail 50 = %d, want 201: %s", gmailSubmit.Code, gmailSubmit.Body.String())
	}
	var gmailJobEnv testEnvelope[models.RemoteRefreshJob]
	if err := json.Unmarshal(gmailSubmit.Body.Bytes(), &gmailJobEnv); err != nil {
		t.Fatal(err)
	}
	var dbGmailJob models.RemoteRefreshJob
	if err := db.First(&dbGmailJob, gmailJobEnv.Data.ID).Error; err != nil {
		t.Fatal(err)
	}
	if dbGmailJob.Status != "queued" || !dbGmailJob.HasPersistedItems || dbGmailJob.Total != 50 {
		t.Fatalf("unexpected queued gmail 50 job: %+v", dbGmailJob)
	}
	var gmailNotStarted int64
	if err := db.Model(&models.RemoteRefreshJobItem{}).
		Where("job_id = ? AND state = ?", dbGmailJob.ID, models.RemoteRefreshItemNotStarted).
		Count(&gmailNotStarted).Error; err != nil || gmailNotStarted != 50 {
		t.Fatalf("gmail not_started items=%d err=%v, want 50", gmailNotStarted, err)
	}

	// 同 request_id + 同指纹重放返回 202 { idempotent: true }。
	replayRes := perform(router, http.MethodPost, "/api/remote-connections/refresh-jobs?family=outlook", map[string]any{
		"family":        models.RemoteFamilyOutlook,
		"preview_token": freshPrev.PreviewToken,
		"concurrency":   20,
		"request_id":    "t15-req-outlook-100",
	}, aliceHdrs)
	if replayRes.Code != http.StatusAccepted {
		t.Fatalf("idempotent replay = %d, want 202: %s", replayRes.Code, replayRes.Body.String())
	}
	var replayEnv testEnvelope[idempotentRefreshResp]
	if err := json.Unmarshal(replayRes.Body.Bytes(), &replayEnv); err != nil {
		t.Fatal(err)
	}
	if !replayEnv.Data.Idempotent || replayEnv.Data.Job.ID != dbOutlookJob.ID {
		t.Fatalf("unexpected idempotent replay payload: %+v", replayEnv.Data)
	}

	// 同 request_id + 异指纹返回 409 IDEMPOTENCY_CONFLICT。
	conflictRes := perform(router, http.MethodPost, "/api/remote-connections/refresh-jobs?family=outlook", map[string]any{
		"family":        models.RemoteFamilyOutlook,
		"preview_token": freshPrev.PreviewToken,
		"concurrency":   10,
		"request_id":    "t15-req-outlook-100",
	}, aliceHdrs)
	if conflictRes.Code != http.StatusConflict {
		t.Fatalf("idempotency conflict = %d, want 409: %s", conflictRes.Code, conflictRes.Body.String())
	}
	var conflictErr errorEnvelope
	if err := json.Unmarshal(conflictRes.Body.Bytes(), &conflictErr); err != nil {
		t.Fatal(err)
	}
	if conflictErr.Code != ErrorCodeIdempotencyConflict {
		t.Fatalf("idempotency conflict code = %q, want %q: %s", conflictErr.Code, ErrorCodeIdempotencyConflict, conflictRes.Body.String())
	}

	// 7. 排队态停止：对刚入队的 Outlook 100 任务停止，立即转 stopped + 100 条 item 转 canceled，且 Worker 绝不再领取。
	stopPath := fmt.Sprintf("/api/remote-connections/refresh-jobs/%d/stop?family=outlook", dbOutlookJob.ID)
	stopRes := perform(router, http.MethodPost, stopPath, map[string]any{}, aliceHdrs)
	if stopRes.Code != http.StatusOK {
		t.Fatalf("stop queued outlook 100 = %d, want 200: %s", stopRes.Code, stopRes.Body.String())
	}
	var stoppedOutlook models.RemoteRefreshJob
	if err := db.First(&stoppedOutlook, dbOutlookJob.ID).Error; err != nil {
		t.Fatal(err)
	}
	if stoppedOutlook.Status != "stopped" || !stoppedOutlook.StopRequested ||
		stoppedOutlook.ReasonCode != jobs.ReasonCodeStoppedByUser || stoppedOutlook.Revision < 2 ||
		stoppedOutlook.FinishedAt == nil || stoppedOutlook.AvailableAt != nil {
		t.Fatalf("unexpected stopped queued job: %+v", stoppedOutlook)
	}
	var canceledCount int64
	if err := db.Model(&models.RemoteRefreshJobItem{}).
		Where("job_id = ? AND state = ?", dbOutlookJob.ID, models.RemoteRefreshItemCanceled).
		Count(&canceledCount).Error; err != nil || canceledCount != 100 {
		t.Fatalf("stopped outlook canceled items=%d err=%v, want 100", canceledCount, err)
	}

	// 调用 RefreshWorker.RunOnce：仅可领取未停止的 Gmail 50，绝不领取已停止的 Outlook 100；第二次 RunOnce 无任务可领。
	gmailIDSet := make(map[uint]bool, len(gmailConns))
	for _, c := range gmailConns {
		gmailIDSet[c.ID] = true
	}
	var syncMu sync.Mutex
	executedConnIDs := make(map[uint]int, 50)
	worker := jobs.NewRefreshWorker(jobs.RefreshWorkerConfig{
		DB:         db,
		InstanceID: "t15-http-test-worker",
		SyncFunc: func(_ context.Context, connID, _ uint) (remotesync.Result, error) {
			syncMu.Lock()
			executedConnIDs[connID]++
			syncMu.Unlock()
			return remotesync.Result{ConnectionID: connID, Status: "healthy", Complete: true}, nil
		},
	})
	worked1, err := worker.RunOnce(context.Background())
	if err != nil || !worked1 {
		t.Fatalf("worker.RunOnce #1 (gmail 50) worked=%v err=%v", worked1, err)
	}
	if len(executedConnIDs) != 50 {
		t.Fatalf("worker executed %d unique connections, want 50 (gmail only)", len(executedConnIDs))
	}
	for connID, cnt := range executedConnIDs {
		if !gmailIDSet[connID] || cnt != 1 {
			t.Fatalf("unexpected executed connection id=%d count=%d (must be gmail only, once)", connID, cnt)
		}
	}
	worked2, err := worker.RunOnce(context.Background())
	if err != nil || worked2 {
		t.Fatalf("worker.RunOnce #2 must not claim stopped outlook job: worked=%v err=%v", worked2, err)
	}
	var outlookAfterWorker models.RemoteRefreshJob
	if err := db.First(&outlookAfterWorker, dbOutlookJob.ID).Error; err != nil {
		t.Fatal(err)
	}
	if outlookAfterWorker.Status != "stopped" || outlookAfterWorker.Succeeded != 0 || outlookAfterWorker.LeaseFence != 0 || outlookAfterWorker.LeaseOwner != "" {
		t.Fatalf("stopped outlook job was mutated by worker: %+v", outlookAfterWorker)
	}

	// 8. 零匹配拒收：不存在关键字 q=never-matched-xyz -> eligible_count=0, preview_token=""。
	zeroRes := perform(router, http.MethodPost, "/api/app/external-accounts/refresh-preview", map[string]any{
		"scope_mode": ConsoleScopeModeMatching,
		"q":          "never-matched-xyz",
	}, aliceHdrs)
	if zeroRes.Code != http.StatusOK {
		t.Fatalf("zero-match preview = %d, want 200: %s", zeroRes.Code, zeroRes.Body.String())
	}
	var zeroEnv testEnvelope[externalAccountsRefreshPreviewResponse]
	if err := json.Unmarshal(zeroRes.Body.Bytes(), &zeroEnv); err != nil {
		t.Fatal(err)
	}
	if zeroEnv.Data.EligibleCount != 0 || zeroEnv.Data.TotalMatched != 0 || zeroEnv.Data.PreviewToken != "" || len(zeroEnv.Data.Groups) != 0 {
		t.Fatalf("zero-match preview expected empty token/groups, got %+v", zeroEnv.Data)
	}

	// 9. 所选 5 条预览与提交：3 Outlook + 2 Gmail + 1 号池 + 1 他人 -> eligible=5, rejected=2；提交 Outlook 仅落库 3 条。
	wantSelectedOutlookIDs := []uint{outlookConns[1].ID, outlookConns[2].ID, outlookConns[3].ID}
	selectedIDs := []uint{
		outlookConns[1].ID, outlookConns[2].ID, outlookConns[3].ID,
		gmailConns[0].ID, gmailConns[1].ID,
		poolConn.ID,
		bobConn.ID,
	}
	selPrevRes := perform(router, http.MethodPost, "/api/app/external-accounts/refresh-preview", map[string]any{
		"scope_mode":     ConsoleScopeModeSelected,
		"connection_ids": selectedIDs,
	}, aliceHdrs)
	if selPrevRes.Code != http.StatusOK {
		t.Fatalf("selected 5 preview = %d, want 200: %s", selPrevRes.Code, selPrevRes.Body.String())
	}
	var selPrevEnv testEnvelope[externalAccountsRefreshPreviewResponse]
	if err := json.Unmarshal(selPrevRes.Body.Bytes(), &selPrevEnv); err != nil {
		t.Fatal(err)
	}
	selPrev := selPrevEnv.Data
	selGroups := groupByFamily(selPrev.Groups)
	if selPrev.EligibleCount != 5 || selPrev.RejectedCount != 2 || selPrev.PreviewToken == "" ||
		selGroups[models.RemoteFamilyOutlook].EligibleCount != 3 ||
		selGroups[models.RemoteFamilyGmail].EligibleCount != 2 {
		t.Fatalf("unexpected selected 5 preview: %+v", selPrev)
	}

	selSubmitRes := perform(router, http.MethodPost, "/api/remote-connections/refresh-jobs?family=outlook", map[string]any{
		"family":        models.RemoteFamilyOutlook,
		"preview_token": selPrev.PreviewToken,
		"request_id":    "t15-req-selected-outlook-3",
	}, aliceHdrs)
	if selSubmitRes.Code != http.StatusCreated {
		t.Fatalf("submit selected outlook 3 = %d, want 201: %s", selSubmitRes.Code, selSubmitRes.Body.String())
	}
	var selJobEnv testEnvelope[models.RemoteRefreshJob]
	if err := json.Unmarshal(selSubmitRes.Body.Bytes(), &selJobEnv); err != nil {
		t.Fatal(err)
	}
	var dbSelJob models.RemoteRefreshJob
	if err := db.First(&dbSelJob, selJobEnv.Data.ID).Error; err != nil {
		t.Fatal(err)
	}
	if dbSelJob.Status != "queued" || !dbSelJob.HasPersistedItems || dbSelJob.Total != 3 {
		t.Fatalf("unexpected selected outlook 3 job: %+v", dbSelJob)
	}
	var selItems []models.RemoteRefreshJobItem
	if err := db.Where("job_id = ?", dbSelJob.ID).Order("connection_id asc").Find(&selItems).Error; err != nil {
		t.Fatal(err)
	}
	if len(selItems) != 3 {
		t.Fatalf("selected outlook items = %d, want 3", len(selItems))
	}
	gotSelIDs := []uint{selItems[0].ConnectionID, selItems[1].ConnectionID, selItems[2].ConnectionID}
	slices.Sort(wantSelectedOutlookIDs)
	if !slices.Equal(gotSelIDs, wantSelectedOutlookIDs) {
		t.Fatalf("selected outlook item connection_ids = %v, want %v", gotSelIDs, wantSelectedOutlookIDs)
	}
}

func TestT15ReviewFixesClassifyErrorsWorkerActiveProgressAndDomainCheckCallback(t *testing.T) {
	// 1. R1-M2: ClassifyRemoteError 显式映射租约互斥与未知隔离哨兵错，不退回笼统失败文案。
	for _, tc := range []struct {
		name string
		err  error
		want string
	}{
		{
			name: "unknown_isolated",
			err:  remotesync.ErrConnectionUnknownIsolated,
			want: remotesync.ErrConnectionUnknownIsolated.Error(),
		},
		{
			name: "unknown_isolated_wrapped",
			err:  fmt.Errorf("lease check failed: %w", remotesync.ErrConnectionUnknownIsolated),
			want: remotesync.ErrConnectionUnknownIsolated.Error(),
		},
		{
			name: "sync_busy",
			err:  remotesync.ErrConnectionSyncBusy,
			want: remotesync.ErrConnectionSyncBusy.Error(),
		},
		{
			name: "sync_busy_wrapped",
			err:  fmt.Errorf("acquire lease: %w", remotesync.ErrConnectionSyncBusy),
			want: remotesync.ErrConnectionSyncBusy.Error(),
		},
	} {
		pub, status := remotesync.ClassifyRemoteError(tc.err)
		if pub != tc.want || status != "degraded" {
			t.Fatalf("ClassifyRemoteError(%s) = (%q, %q), want (%q, %q)", tc.name, pub, status, tc.want, "degraded")
		}
	}

	// 2. R1-M1: RefreshWorker 在 claimNextJob 与 completeDispatchedItem 阶段主动触发 OnProgress，终态带失败时映射 partial。
	now := time.Now().UTC()
	h, _ := newT15Handler(t, now)
	db := h.DB
	alice := createShareTestUser(t, db, "t15-progress-alice@example.test")

	conns := []models.RemoteConnection{
		{OwnerID: alice.ID, AccessMode: models.RemoteAccessModeSelfBound, ProviderKind: "microsoft_graph", Address: "p1@outlook.com", Status: "healthy"},
		{OwnerID: alice.ID, AccessMode: models.RemoteAccessModeSelfBound, ProviderKind: "microsoft_graph", Address: "p2@outlook.com", Status: "healthy"},
	}
	if err := db.Create(&conns).Error; err != nil {
		t.Fatal(err)
	}
	job := models.RemoteRefreshJob{
		OwnerID:           alice.ID,
		Family:            models.RemoteFamilyOutlook,
		Status:            "queued",
		Total:             2,
		Concurrency:       1,
		HasPersistedItems: true,
		Revision:          1,
		CreatedAt:         now,
		UpdatedAt:         now,
	}
	if err := db.Create(&job).Error; err != nil {
		t.Fatal(err)
	}
	items := []models.RemoteRefreshJobItem{
		{JobID: job.ID, OwnerID: alice.ID, Family: models.RemoteFamilyOutlook, ConnectionID: conns[0].ID, Address: conns[0].Address, Ordinal: 1, State: models.RemoteRefreshItemNotStarted},
		{JobID: job.ID, OwnerID: alice.ID, Family: models.RemoteFamilyOutlook, ConnectionID: conns[1].ID, Address: conns[1].Address, Ordinal: 2, State: models.RemoteRefreshItemNotStarted},
	}
	if err := db.Create(&items).Error; err != nil {
		t.Fatal(err)
	}

	var progMu sync.Mutex
	var progressSnapshots []models.RemoteRefreshJob
	worker := jobs.NewRefreshWorker(jobs.RefreshWorkerConfig{
		DB:         db,
		InstanceID: "t15-progress-worker",
		OnProgress: func(snapshot models.RemoteRefreshJob, _ *models.RemoteRefreshLog) {
			progMu.Lock()
			progressSnapshots = append(progressSnapshots, snapshot)
			progMu.Unlock()
		},
		SyncFunc: func(_ context.Context, connID, _ uint) (remotesync.Result, error) {
			if connID == conns[1].ID {
				return remotesync.Result{ConnectionID: connID}, remotesync.ErrConnectionUnknownIsolated
			}
			return remotesync.Result{ConnectionID: connID, Status: "healthy", Complete: true}, nil
		},
	})
	worked, err := worker.RunOnce(context.Background())
	if err != nil || !worked {
		t.Fatalf("worker.RunOnce worked=%v err=%v", worked, err)
	}

	progMu.Lock()
	snaps := slices.Clone(progressSnapshots)
	progMu.Unlock()
	// 至少 4 次回调：claim(running, processed=0) + item1(running, succeeded=1) + item2(running, failed=1) + finalize(completed/partial)。
	if len(snaps) < 4 {
		t.Fatalf("expected >= 4 progress emissions (claim + 2 items + finalize), got %d: %+v", len(snaps), snaps)
	}
	if snaps[0].Status != "running" || snaps[0].Succeeded != 0 || snaps[0].Failed != 0 {
		t.Fatalf("first progress snapshot after claim unexpected: %+v", snaps[0])
	}
	lastSnap := snaps[len(snaps)-1]
	if mapRemoteRefreshStatus(lastSnap) != taskStatusPartial || lastSnap.Succeeded != 1 || lastSnap.Failed != 1 {
		t.Fatalf("final progress snapshot expected partial (1 ok, 1 failed), got status=%s snap=%+v", mapRemoteRefreshStatus(lastSnap), lastSnap)
	}

	// 3. R1-M1: DomainHealthJob.OnRunProgress 在建单/进度更新/终态均回调且 revision 递增。
	if err := db.AutoMigrate(&models.DomainCheckSettings{}); err != nil {
		t.Fatalf("migrate domain_check_settings: %v", err)
	}
	var runMu sync.Mutex
	var runEvents []models.DomainCheckRun
	runDone := make(chan struct{})
	var closeOnce sync.Once
	healthJob := jobs.NewDomainHealthJob(db, h.DNSChecker, h.Hub)
	healthJob.OnRunProgress = func(run models.DomainCheckRun) {
		runMu.Lock()
		runEvents = append(runEvents, run)
		runMu.Unlock()
		if run.Status != jobs.DomainCheckStatusRunning {
			closeOnce.Do(func() { close(runDone) })
		}
	}
	startedRun, err := healthJob.StartRun(context.Background(), jobs.DomainCheckTriggerManual)
	if err != nil {
		t.Fatalf("healthJob.StartRun: %v", err)
	}
	select {
	case <-runDone:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for DomainHealthJob terminal OnRunProgress callback")
	}
	runMu.Lock()
	gotRunEvents := slices.Clone(runEvents)
	runMu.Unlock()
	if len(gotRunEvents) < 3 {
		t.Fatalf("expected >= 3 DomainHealthJob OnRunProgress callbacks (create + total + finish), got %d: %+v", len(gotRunEvents), gotRunEvents)
	}
	if gotRunEvents[0].ID != startedRun.ID || gotRunEvents[0].Status != jobs.DomainCheckStatusRunning || gotRunEvents[0].Revision != 1 {
		t.Fatalf("first DomainHealthJob callback unexpected: %+v", gotRunEvents[0])
	}
	lastRun := gotRunEvents[len(gotRunEvents)-1]
	if lastRun.Status != jobs.DomainCheckStatusSuccess || lastRun.Revision <= gotRunEvents[0].Revision {
		t.Fatalf("terminal DomainHealthJob callback unexpected: %+v", lastRun)
	}
}
