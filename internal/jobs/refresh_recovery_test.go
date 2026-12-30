package jobs

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/remotesync"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func openRefreshRecoveryTestDB(t *testing.T, multiConn bool) *gorm.DB {
	t.Helper()
	var dsn string
	if multiConn {
		dbPath := filepath.Join(t.TempDir(), "refresh-recovery.db")
		dsn = fmt.Sprintf("file:%s?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)", filepath.ToSlash(dbPath))
	} else {
		dsn = ":memory:"
	}
	db, err := gorm.Open(sqlite.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	if multiConn {
		sqlDB.SetMaxOpenConns(4)
	} else {
		sqlDB.SetMaxOpenConns(1)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(
		&models.RemoteConnection{},
		&models.RemoteRefreshJob{},
		&models.RemoteRefreshJobItem{},
		&models.RemoteRefreshLog{},
		&models.RemoteConnectionSyncLease{},
	); err != nil {
		t.Fatal(err)
	}
	// 与 EnsureTaskCenterAndRefreshRecoverySchema 保持一致，补齐关键索引加速 3,980 项查询。
	for _, stmt := range []string{
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_remote_refresh_job_items_job_conn ON remote_refresh_job_items (job_id, connection_id)`,
		`CREATE INDEX IF NOT EXISTS idx_remote_refresh_job_items_job_state_ordinal ON remote_refresh_job_items (job_id, state, ordinal)`,
		`CREATE INDEX IF NOT EXISTS idx_remote_refresh_job_items_conn_state ON remote_refresh_job_items (connection_id, state)`,
	} {
		if err := db.Exec(stmt).Error; err != nil {
			t.Fatal(err)
		}
	}
	return db
}

func TestRefreshStartupClosesOnlyInterruptedJobs(t *testing.T) {
	db := openRefreshRecoveryTestDB(t, false)
	now := time.Now().UTC()
	before := now.Add(-time.Hour)
	futureLease := now.Add(time.Minute)
	rows := []models.RemoteRefreshJob{
		// 遗留无持久清单任务：应被 CloseInterruptedRefreshes 收尾并写 legacy_missing_target_list、revision++。
		{OwnerID: 1, Family: "gmail", Status: "running", Total: 6, Succeeded: 2, Failed: 1, HasPersistedItems: false, Revision: 1, CreatedAt: before},
		{OwnerID: 2, Family: "outlook", Status: "running", StopRequested: true, HasPersistedItems: false, Revision: 1, CreatedAt: before},
		{OwnerID: 2, Family: "outlook", Status: "pending", HasPersistedItems: false, Revision: 1, CreatedAt: before},
		{OwnerID: 1, Family: "gmail", Status: "completed", HasPersistedItems: false, Revision: 2, CreatedAt: before, FinishedAt: &before},
		{OwnerID: 2, Family: "outlook", Status: "running", HasPersistedItems: false, Revision: 1, CreatedAt: now},
		// 持久化活任务（has_persisted_items=true，即使 created_at < startedAt）：严禁误杀！
		{OwnerID: 3, Family: "outlook", Status: "running", HasPersistedItems: true, LeaseOwner: "worker-live", LeaseFence: 1, LeaseExpiresAt: &futureLease, Revision: 3, CreatedAt: before},
		{OwnerID: 3, Family: "gmail", Status: "queued", HasPersistedItems: true, AvailableAt: &before, Revision: 1, CreatedAt: before},
	}
	if err := db.Create(&rows).Error; err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := CloseInterruptedRefreshes(db, now); err != nil {
			t.Fatal(err)
		}
	}
	var got []models.RemoteRefreshJob
	if err := db.Order("id").Find(&got).Error; err != nil {
		t.Fatal(err)
	}
	wantStatuses := []string{"failed", "stopped", "failed", "completed", "running", "running", "queued"}
	for i, want := range wantStatuses {
		if got[i].Status != want {
			t.Fatalf("job %d: status=%q want=%q (%+v)", i, got[i].Status, want, got[i])
		}
		if i < 3 {
			if got[i].FinishedAt == nil || !got[i].FinishedAt.Equal(now) {
				t.Fatalf("job %d: finished_at=%v want=%v", i, got[i].FinishedAt, now)
			}
			if got[i].ReasonCode != ReasonCodeLegacyMissingTargetList {
				t.Fatalf("job %d: reason_code=%q want=%q", i, got[i].ReasonCode, ReasonCodeLegacyMissingTargetList)
			}
			if got[i].Revision != 2 {
				t.Fatalf("job %d: revision=%d want=2", i, got[i].Revision)
			}
		}
	}
	if got[0].Succeeded != 2 || got[0].Failed != 1 || got[4].FinishedAt != nil || !got[3].FinishedAt.Equal(before) {
		t.Fatal("recovery overwrote durable results")
	}
	// 确认 has_persisted_items=true 的活任务丝毫未动。
	if got[5].FinishedAt != nil || got[5].Revision != 3 || got[5].ReasonCode != "" {
		t.Fatalf("CloseInterruptedRefreshes touched persisted running job: %+v", got[5])
	}
	if got[6].FinishedAt != nil || got[6].Revision != 1 || got[6].ReasonCode != "" {
		t.Fatalf("CloseInterruptedRefreshes touched persisted queued job: %+v", got[6])
	}
}

func TestImportStartupClosesOnlyInterruptedJobs(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err = db.AutoMigrate(&models.RemoteImportJob{}, &models.RemoteImportLog{}); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	before := now.Add(-time.Hour)
	rows := []models.RemoteImportJob{
		{OwnerID: 1, Family: "outlook", Status: "running", Total: 10, Processed: 3, Created: 2, Rejected: 1, Revision: 4, CreatedAt: before},
		{OwnerID: 2, Family: "gmail", Status: "running", StopRequested: true, Revision: 2, CreatedAt: before},
		{OwnerID: 2, Family: "gmail", Status: "pending", Revision: 1, CreatedAt: before},
		{OwnerID: 1, Family: "outlook", Status: "completed", Revision: 5, CreatedAt: before, FinishedAt: &before},
		{OwnerID: 2, Family: "outlook", Status: "running", Revision: 1, CreatedAt: now},
	}
	if err = db.Create(&rows).Error; err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err = CloseInterruptedImports(db, now); err != nil {
			t.Fatal(err)
		}
	}
	var got []models.RemoteImportJob
	if err = db.Order("id").Find(&got).Error; err != nil {
		t.Fatal(err)
	}
	for i, want := range []string{"failed", "stopped", "failed", "completed", "running"} {
		if got[i].Status != want || (i < 3 && (got[i].FinishedAt == nil || !got[i].FinishedAt.Equal(now))) {
			t.Fatalf("import job %d: %+v", i, got[i])
		}
		if i < 3 {
			if got[i].ReasonCode != ReasonCodeInterruptedByRestart {
				t.Fatalf("import job %d: reason_code=%q want=%q", i, got[i].ReasonCode, ReasonCodeInterruptedByRestart)
			}
			if got[i].Revision != rows[i].Revision+1 {
				t.Fatalf("import job %d: revision=%d want=%d", i, got[i].Revision, rows[i].Revision+1)
			}
		}
	}
	if got[0].Processed != 3 || got[0].Created != 2 || got[0].Rejected != 1 || got[4].FinishedAt != nil || !got[3].FinishedAt.Equal(before) {
		t.Fatal("import recovery overwrote durable results")
	}
}

func TestRecoverExpiredRefreshJobsDualCompetitorOnlyOneWins(t *testing.T) {
	db := openRefreshRecoveryTestDB(t, true)
	now := time.Now().UTC()
	expired := now.Add(-10 * time.Second)
	started := now.Add(-2 * time.Minute)

	connRunning := models.RemoteConnection{
		OwnerID: 10, AccessMode: models.RemoteAccessModeSelfBound,
		ProviderKind: "microsoft_graph", Address: "inflight@outlook.com", Status: "healthy",
	}
	connPending := models.RemoteConnection{
		OwnerID: 10, AccessMode: models.RemoteAccessModeSelfBound,
		ProviderKind: "microsoft_graph", Address: "pending@outlook.com", Status: "healthy",
	}
	if err := db.Create(&connRunning).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&connPending).Error; err != nil {
		t.Fatal(err)
	}

	job := models.RemoteRefreshJob{
		OwnerID:           10,
		Family:            models.RemoteFamilyOutlook,
		Status:            "running",
		Total:             2,
		HasPersistedItems: true,
		LeaseOwner:        "dead-worker",
		LeaseFence:        5,
		LeaseExpiresAt:    &expired,
		Revision:          7,
		Concurrency:       10,
		StartedAt:         &started,
	}
	if err := db.Create(&job).Error; err != nil {
		t.Fatal(err)
	}
	items := []models.RemoteRefreshJobItem{
		{
			JobID: job.ID, OwnerID: 10, Family: models.RemoteFamilyOutlook,
			ConnectionID: connRunning.ID, Address: connRunning.Address, Ordinal: 1,
			State: models.RemoteRefreshItemRunning, AttemptToken: "att-dead-1", AttemptFence: 5,
		},
		{
			JobID: job.ID, OwnerID: 10, Family: models.RemoteFamilyOutlook,
			ConnectionID: connPending.ID, Address: connPending.Address, Ordinal: 2,
			State: models.RemoteRefreshItemNotStarted,
		},
	}
	if err := db.Create(&items).Error; err != nil {
		t.Fatal(err)
	}

	startBarrier := make(chan struct{})
	var wg sync.WaitGroup
	wins := make([]int, 2)
	errs := make([]error, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-startBarrier
			wins[idx], errs[idx] = RecoverExpiredRefreshJobs(context.Background(), db, now, 5*time.Minute)
		}(i)
	}
	close(startBarrier)
	wg.Wait()

	for i, err := range errs {
		if err != nil {
			t.Fatalf("recoverer %d failed: %v", i, err)
		}
	}
	if wins[0]+wins[1] != 1 {
		t.Fatalf("expected exactly 1 winning recoverer, got wins=%v", wins)
	}

	var updated models.RemoteRefreshJob
	if err := db.First(&updated, job.ID).Error; err != nil {
		t.Fatal(err)
	}
	if updated.Status != "queued" || updated.LeaseFence != 6 || updated.LeaseOwner != "" || updated.LeaseExpiresAt != nil {
		t.Fatalf("unexpected recovered job: %+v", updated)
	}
	if updated.Revision != 8 || updated.Unknown != 1 || updated.Failed != 0 || updated.AvailableAt == nil {
		t.Fatalf("unexpected recovered job counters: %+v", updated)
	}
	if updated.StartedAt == nil || !updated.StartedAt.Equal(started) {
		t.Fatalf("started_at was altered: got %v want %v", updated.StartedAt, started)
	}
}

func TestRecoverExpiredRefreshJobs3980NotStartedExecutedExactlyOnce(t *testing.T) {
	db := openRefreshRecoveryTestDB(t, false)
	now := time.Now().UTC()
	expired := now.Add(-15 * time.Second)
	started := now.Add(-5 * time.Minute)

	const (
		ownerID       uint = 21
		doneCount          = 15
		inFlightCount      = 3
		ineligibleCnt      = 2
		eligibleCount      = 3980
		totalItems         = doneCount + inFlightCount + ineligibleCnt + eligibleCount
	)

	// 批量建连接：15 已完成 + 3 在途 + 1 切号池失格 + 3980 合格（另 1 个失格项指向已删除连接 ID）。
	conns := make([]models.RemoteConnection, 0, doneCount+inFlightCount+1+eligibleCount)
	for i := 0; i < doneCount; i++ {
		conns = append(conns, models.RemoteConnection{
			OwnerID: ownerID, AccessMode: models.RemoteAccessModeSelfBound,
			ProviderKind: "microsoft_graph", Address: fmt.Sprintf("done-%04d@outlook.com", i), Status: "healthy",
		})
	}
	for i := 0; i < inFlightCount; i++ {
		conns = append(conns, models.RemoteConnection{
			OwnerID: ownerID, AccessMode: models.RemoteAccessModeSelfBound,
			ProviderKind: "microsoft_graph", Address: fmt.Sprintf("inflight-%04d@outlook.com", i), Status: "healthy",
		})
	}
	// 失格连接：已转为号池模式（非 self_bound）。
	conns = append(conns, models.RemoteConnection{
		OwnerID: ownerID, AccessMode: models.RemoteAccessModePool,
		ProviderKind: "microsoft_graph", Address: "pool-ineligible@outlook.com", Status: "healthy",
	})
	for i := 0; i < eligibleCount; i++ {
		conns = append(conns, models.RemoteConnection{
			OwnerID: ownerID, AccessMode: models.RemoteAccessModeSelfBound,
			ProviderKind: "microsoft_graph", Address: fmt.Sprintf("elig-%04d@outlook.com", i), Status: "healthy",
		})
	}
	if err := db.CreateInBatches(&conns, 500).Error; err != nil {
		t.Fatal(err)
	}

	job := models.RemoteRefreshJob{
		OwnerID:           ownerID,
		Family:            models.RemoteFamilyOutlook,
		Status:            "running",
		Total:             totalItems,
		Succeeded:         doneCount,
		HasPersistedItems: true,
		LeaseOwner:        "crashed-worker",
		LeaseFence:        2,
		LeaseExpiresAt:    &expired,
		Revision:          20,
		Concurrency:       20,
		StartedAt:         &started,
	}
	if err := db.Create(&job).Error; err != nil {
		t.Fatal(err)
	}

	items := make([]models.RemoteRefreshJobItem, 0, totalItems)
	ordinal := 1
	for i := 0; i < doneCount; i++ {
		c := conns[i]
		items = append(items, models.RemoteRefreshJobItem{
			JobID: job.ID, OwnerID: ownerID, Family: models.RemoteFamilyOutlook,
			ConnectionID: c.ID, Address: c.Address, Ordinal: ordinal,
			State: models.RemoteRefreshItemSucceeded, StartedAt: &started, FinishedAt: &expired,
		})
		ordinal++
	}
	inFlightIDs := make(map[uint]bool, inFlightCount)
	for i := 0; i < inFlightCount; i++ {
		c := conns[doneCount+i]
		inFlightIDs[c.ID] = true
		items = append(items, models.RemoteRefreshJobItem{
			JobID: job.ID, OwnerID: ownerID, Family: models.RemoteFamilyOutlook,
			ConnectionID: c.ID, Address: c.Address, Ordinal: ordinal,
			State: models.RemoteRefreshItemRunning, AttemptToken: fmt.Sprintf("dead-att-%d", i), AttemptFence: 2, StartedAt: &started,
		})
		ordinal++
	}
	// 2 个失格项：1 个号池连接 + 1 个不存在的已删连接 ID 999999。
	poolConn := conns[doneCount+inFlightCount]
	items = append(items,
		models.RemoteRefreshJobItem{
			JobID: job.ID, OwnerID: ownerID, Family: models.RemoteFamilyOutlook,
			ConnectionID: poolConn.ID, Address: poolConn.Address, Ordinal: ordinal,
			State: models.RemoteRefreshItemNotStarted,
		},
		models.RemoteRefreshJobItem{
			JobID: job.ID, OwnerID: ownerID, Family: models.RemoteFamilyOutlook,
			ConnectionID: 999999, Address: "deleted@outlook.com", Ordinal: ordinal + 1,
			State: models.RemoteRefreshItemNotStarted,
		},
	)
	ordinal += 2

	eligibleIDs := make(map[uint]bool, eligibleCount)
	eligibleOffset := doneCount + inFlightCount + 1
	for i := 0; i < eligibleCount; i++ {
		c := conns[eligibleOffset+i]
		eligibleIDs[c.ID] = true
		items = append(items, models.RemoteRefreshJobItem{
			JobID: job.ID, OwnerID: ownerID, Family: models.RemoteFamilyOutlook,
			ConnectionID: c.ID, Address: c.Address, Ordinal: ordinal,
			State: models.RemoteRefreshItemNotStarted,
		})
		ordinal++
	}
	if err := db.CreateInBatches(&items, 500).Error; err != nil {
		t.Fatal(err)
	}

	// Step 1: 分类恢复失租作业。
	recovered, err := RecoverExpiredRefreshJobs(context.Background(), db, now, 10*time.Minute)
	if err != nil {
		t.Fatalf("RecoverExpiredRefreshJobs failed: %v", err)
	}
	if recovered != 1 {
		t.Fatalf("recovered=%d, want 1", recovered)
	}

	var afterRecover models.RemoteRefreshJob
	if err := db.First(&afterRecover, job.ID).Error; err != nil {
		t.Fatal(err)
	}
	if afterRecover.Status != "queued" || afterRecover.Unknown != inFlightCount || afterRecover.Skipped != ineligibleCnt || afterRecover.Failed != 0 {
		t.Fatalf("unexpected job state after recover: %+v", afterRecover)
	}
	// 验证 3 个在途连接均已进入 unknown_isolated 隔离态。
	for connID := range inFlightIDs {
		var lease models.RemoteConnectionSyncLease
		if err := db.Where("connection_id = ?", connID).First(&lease).Error; err != nil {
			t.Fatalf("missing unknown isolation lease for conn %d: %v", connID, err)
		}
		if lease.State != models.RemoteSyncLeaseUnknownIsolated || !lease.LeaseExpiresAt.After(now) {
			t.Fatalf("unexpected isolation lease for conn %d: %+v", connID, lease)
		}
	}

	// Step 2: 续跑作业，统计每个连接精确被调用的次数。
	var mu sync.Mutex
	execCounts := make(map[uint]int, eligibleCount)
	var totalCalls atomic.Int64
	worker := NewRefreshWorker(RefreshWorkerConfig{
		DB:         db,
		InstanceID: "worker-resume",
		LeaseTTL:   30 * time.Second,
		SyncFunc: func(_ context.Context, connectionID, _ uint) (remotesync.Result, error) {
			totalCalls.Add(1)
			mu.Lock()
			execCounts[connectionID]++
			mu.Unlock()
			return remotesync.Result{ConnectionID: connectionID, Status: "healthy", Complete: true}, nil
		},
	})
	worked, err := worker.RunOnce(context.Background())
	if err != nil {
		t.Fatalf("worker.RunOnce failed: %v", err)
	}
	if !worked {
		t.Fatal("expected worker.RunOnce to claim and execute recovered job")
	}

	if totalCalls.Load() != eligibleCount {
		t.Fatalf("total sync calls=%d, want exactly %d", totalCalls.Load(), eligibleCount)
	}
	if len(execCounts) != eligibleCount {
		t.Fatalf("unique executed connections=%d, want %d", len(execCounts), eligibleCount)
	}
	for connID := range eligibleIDs {
		if execCounts[connID] != 1 {
			t.Fatalf("eligible conn %d executed %d times, want exactly 1", connID, execCounts[connID])
		}
	}
	for connID := range inFlightIDs {
		if execCounts[connID] != 0 {
			t.Fatalf("unknown conn %d was unexpectedly re-executed %d times", connID, execCounts[connID])
		}
	}

	var finalJob models.RemoteRefreshJob
	if err := db.First(&finalJob, job.ID).Error; err != nil {
		t.Fatal(err)
	}
	if finalJob.Status != "completed" || finalJob.ReasonCode != ReasonCodeCompletedWithUnknown {
		t.Fatalf("final job status/reason unexpected: %+v", finalJob)
	}
	if finalJob.Succeeded != doneCount+eligibleCount || finalJob.Failed != 0 || finalJob.Skipped != ineligibleCnt || finalJob.Unknown != inFlightCount {
		t.Fatalf("final job counters unexpected: %+v", finalJob)
	}
	if finalJob.FinishedAt == nil || finalJob.StartedAt == nil || !finalJob.StartedAt.Equal(started) {
		t.Fatalf("final job timestamps unexpected: started=%v finished=%v", finalJob.StartedAt, finalJob.FinishedAt)
	}
}

func TestRecoverExpiredRefreshJobsUnknownIsolatedBlocksReentry(t *testing.T) {
	db := openRefreshRecoveryTestDB(t, false)
	now := time.Now().UTC()
	expired := now.Add(-5 * time.Second)
	started := now.Add(-time.Minute)

	conn := models.RemoteConnection{
		OwnerID: 30, AccessMode: models.RemoteAccessModeSelfBound,
		ProviderKind: "gmail_imap", Address: "isolated@gmail.com",
		SecretKind: "app_password", SecretCipher: "plain", Status: "healthy",
	}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}

	job := models.RemoteRefreshJob{
		OwnerID: 30, Family: models.RemoteFamilyGmail, Status: "running", Total: 1,
		HasPersistedItems: true, LeaseOwner: "dead", LeaseFence: 1, LeaseExpiresAt: &expired,
		Revision: 1, Concurrency: 5, StartedAt: &started,
	}
	if err := db.Create(&job).Error; err != nil {
		t.Fatal(err)
	}
	item := models.RemoteRefreshJobItem{
		JobID: job.ID, OwnerID: 30, Family: models.RemoteFamilyGmail,
		ConnectionID: conn.ID, Address: conn.Address, Ordinal: 1,
		State: models.RemoteRefreshItemRunning, AttemptToken: "att-iso-1", AttemptFence: 1,
	}
	if err := db.Create(&item).Error; err != nil {
		t.Fatal(err)
	}

	recovered, err := RecoverExpiredRefreshJobs(context.Background(), db, now, 5*time.Minute)
	if err != nil || recovered != 1 {
		t.Fatalf("recover failed: n=%d err=%v", recovered, err)
	}

	// 1. 作业无其他未开始项，直接收尾为 completed + completed_with_unknown，绝不计入 failed。
	var finishedJob models.RemoteRefreshJob
	if err := db.First(&finishedJob, job.ID).Error; err != nil {
		t.Fatal(err)
	}
	if finishedJob.Status != "completed" || finishedJob.ReasonCode != ReasonCodeCompletedWithUnknown || finishedJob.Unknown != 1 || finishedJob.Failed != 0 {
		t.Fatalf("unexpected finished job: %+v", finishedJob)
	}

	// 2. 隔离期内：直接抢占租约被拒。
	_, leaseErr := remotesync.AcquireConnectionSyncLease(context.Background(), db, conn.ID, "other-worker", nil, "att-2", time.Minute, now.Add(time.Minute))
	if !errors.Is(leaseErr, remotesync.ErrConnectionUnknownIsolated) {
		t.Fatalf("expected ErrConnectionUnknownIsolated, got %v", leaseErr)
	}

	// 3. 隔离期内：单次 Runner.SyncConnection 返回公开安全提示且不污染连接状态。
	var providerCalled atomic.Bool
	runner := &remotesync.Runner{
		DB: db,
		IMAPFetchFunc: func(_, _, _ string, _ int) ([]remotesync.IMAPMessage, error) {
			providerCalled.Store(true)
			return nil, nil
		},
	}
	res, syncErr := runner.SyncConnection(context.Background(), conn.ID, conn.OwnerID)
	if !errors.Is(syncErr, remotesync.ErrConnectionUnknownIsolated) {
		t.Fatalf("SyncConnection err=%v, want ErrConnectionUnknownIsolated", syncErr)
	}
	if providerCalled.Load() {
		t.Fatal("provider was called despite unknown_isolated lease")
	}
	if res.Message != remotesync.ErrConnectionUnknownIsolated.Error() {
		t.Fatalf("unexpected public message: %q", res.Message)
	}
	var reloadedConn models.RemoteConnection
	if err := db.First(&reloadedConn, conn.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloadedConn.Status != "healthy" || reloadedConn.LastError != "" {
		t.Fatalf("unknown isolation polluted connection status: %+v", reloadedConn)
	}

	// 4. 隔离期内：另一条刷新作业包含该连接时，跳过而不自动重跑。
	job2 := models.RemoteRefreshJob{
		OwnerID: 30, Family: models.RemoteFamilyGmail, Status: "queued", Total: 1,
		HasPersistedItems: true, AvailableAt: &now, Revision: 1, Concurrency: 5,
	}
	if err := db.Create(&job2).Error; err != nil {
		t.Fatal(err)
	}
	item2 := models.RemoteRefreshJobItem{
		JobID: job2.ID, OwnerID: 30, Family: models.RemoteFamilyGmail,
		ConnectionID: conn.ID, Address: conn.Address, Ordinal: 1,
		State: models.RemoteRefreshItemNotStarted,
	}
	if err := db.Create(&item2).Error; err != nil {
		t.Fatal(err)
	}
	var job2Called atomic.Bool
	worker := NewRefreshWorker(RefreshWorkerConfig{
		DB: db,
		SyncFunc: func(context.Context, uint, uint) (remotesync.Result, error) {
			job2Called.Store(true)
			return remotesync.Result{Complete: true}, nil
		},
	})
	worked, err := worker.RunOnce(context.Background())
	if err != nil || !worked {
		t.Fatalf("worker.RunOnce job2: worked=%v err=%v", worked, err)
	}
	if job2Called.Load() {
		t.Fatal("job2 re-executed an unknown_isolated connection")
	}
	var job2After models.RemoteRefreshJob
	if err := db.First(&job2After, job2.ID).Error; err != nil {
		t.Fatal(err)
	}
	if job2After.Status != "completed" || job2After.Skipped != 1 || job2After.Succeeded != 0 {
		t.Fatalf("expected job2 to skip isolated conn, got %+v", job2After)
	}

	// 5. 隔离期过期后，允许重新获取租约。
	lease, err := remotesync.AcquireConnectionSyncLease(context.Background(), db, conn.ID, "new-worker", nil, "att-after", time.Minute, now.Add(6*time.Minute))
	if err != nil {
		t.Fatalf("expected lease acquire to succeed after isolation expiry, got %v", err)
	}
	if lease.Fence <= 1 {
		t.Fatalf("expected fence increment after taking over expired isolation, got %d", lease.Fence)
	}
}

func TestRecoverExpiredRefreshJobsStopSubmittedBeforeLeaseLossNeverRequeues(t *testing.T) {
	db := openRefreshRecoveryTestDB(t, false)
	now := time.Now().UTC()
	expired := now.Add(-10 * time.Second)
	started := now.Add(-2 * time.Minute)

	conn1 := models.RemoteConnection{
		OwnerID: 40, AccessMode: models.RemoteAccessModeSelfBound,
		ProviderKind: "gmail_imap", Address: "stop1@gmail.com", Status: "healthy",
	}
	conn2 := models.RemoteConnection{
		OwnerID: 40, AccessMode: models.RemoteAccessModeSelfBound,
		ProviderKind: "gmail_imap", Address: "stop2@gmail.com", Status: "healthy",
	}
	if err := db.Create(&conn1).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&conn2).Error; err != nil {
		t.Fatal(err)
	}

	// 用户先提交了 stop_requested=true，随后 worker 失租崩溃。
	job := models.RemoteRefreshJob{
		OwnerID: 40, Family: models.RemoteFamilyGmail, Status: "running", Total: 2,
		StopRequested: true, HasPersistedItems: true,
		LeaseOwner: "dead-worker", LeaseFence: 3, LeaseExpiresAt: &expired,
		Revision: 5, Concurrency: 10, StartedAt: &started,
	}
	if err := db.Create(&job).Error; err != nil {
		t.Fatal(err)
	}
	items := []models.RemoteRefreshJobItem{
		{
			JobID: job.ID, OwnerID: 40, Family: models.RemoteFamilyGmail,
			ConnectionID: conn1.ID, Address: conn1.Address, Ordinal: 1,
			State: models.RemoteRefreshItemRunning, AttemptToken: "att-stop-1", AttemptFence: 3,
		},
		{
			JobID: job.ID, OwnerID: 40, Family: models.RemoteFamilyGmail,
			ConnectionID: conn2.ID, Address: conn2.Address, Ordinal: 2,
			State: models.RemoteRefreshItemNotStarted,
		},
	}
	if err := db.Create(&items).Error; err != nil {
		t.Fatal(err)
	}

	recovered, err := RecoverExpiredRefreshJobs(context.Background(), db, now, 5*time.Minute)
	if err != nil || recovered != 1 {
		t.Fatalf("recover failed: n=%d err=%v", recovered, err)
	}

	var gotJob models.RemoteRefreshJob
	if err := db.First(&gotJob, job.ID).Error; err != nil {
		t.Fatal(err)
	}
	if gotJob.Status != "stopped" || gotJob.ReasonCode != ReasonCodeStoppedByUser || gotJob.FinishedAt == nil || gotJob.Unknown != 1 {
		t.Fatalf("expected stopped job with stopped_by_user, got %+v", gotJob)
	}

	var gotItems []models.RemoteRefreshJobItem
	if err := db.Where("job_id = ?", job.ID).Order("ordinal asc").Find(&gotItems).Error; err != nil {
		t.Fatal(err)
	}
	if gotItems[0].State != models.RemoteRefreshItemUnknown || gotItems[1].State != models.RemoteRefreshItemCanceled {
		t.Fatalf("unexpected item states: %+v", gotItems)
	}

	// 验证后续 worker 绝不再领取该作业。
	var called atomic.Bool
	worker := NewRefreshWorker(RefreshWorkerConfig{
		DB: db,
		SyncFunc: func(context.Context, uint, uint) (remotesync.Result, error) {
			called.Store(true)
			return remotesync.Result{Complete: true}, nil
		},
	})
	worked, err := worker.RunOnce(context.Background())
	if err != nil {
		t.Fatalf("worker.RunOnce: %v", err)
	}
	if worked || called.Load() {
		t.Fatal("stopped job was unexpectedly claimed or executed after recovery")
	}
}
