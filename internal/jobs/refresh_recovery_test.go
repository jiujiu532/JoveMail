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

	appdb "jovemail/internal/db"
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

func TestT17RefreshWorkerClaimsWaitingWorkerAndRequeuesWithWaitingMode(t *testing.T) {
	db := openRefreshRecoveryTestDB(t, false)
	now := time.Now().UTC()

	conn1 := models.RemoteConnection{
		OwnerID: 50, AccessMode: models.RemoteAccessModeSelfBound,
		ProviderKind: "gmail_imap", Address: "wait1@gmail.com", Status: "healthy",
	}
	conn2 := models.RemoteConnection{
		OwnerID: 50, AccessMode: models.RemoteAccessModeSelfBound,
		ProviderKind: "gmail_imap", Address: "wait2@gmail.com", Status: "healthy",
	}
	if err := db.Create(&conn1).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&conn2).Error; err != nil {
		t.Fatal(err)
	}

	// 1. 直接处于 waiting_worker 状态的持久化刷新作业可被 RefreshWorker 正常领取并执行。
	waitingJob := models.RemoteRefreshJob{
		OwnerID: 50, Family: models.RemoteFamilyGmail, Status: "waiting_worker", Total: 1,
		HasPersistedItems: true, AvailableAt: &now, Revision: 1, Concurrency: 5,
	}
	if err := db.Create(&waitingJob).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.RemoteRefreshJobItem{
		JobID: waitingJob.ID, OwnerID: 50, Family: models.RemoteFamilyGmail,
		ConnectionID: conn1.ID, Address: conn1.Address, Ordinal: 1,
		State: models.RemoteRefreshItemNotStarted,
	}).Error; err != nil {
		t.Fatal(err)
	}

	var synced []uint
	worker := NewRefreshWorker(RefreshWorkerConfig{
		DB:                db,
		InstanceID:        "refresh-ext-1",
		WaitingWorkerMode: true,
		SyncFunc: func(_ context.Context, connID, _ uint) (remotesync.Result, error) {
			synced = append(synced, connID)
			return remotesync.Result{ConnectionID: connID, Status: "healthy", Complete: true}, nil
		},
	})
	worked, err := worker.RunOnce(t.Context())
	if err != nil || !worked {
		t.Fatalf("expected worker to claim waiting_worker job: worked=%v err=%v", worked, err)
	}
	if len(synced) != 1 || synced[0] != conn1.ID {
		t.Fatalf("unexpected synced connections: %v", synced)
	}
	var gotWaiting models.RemoteRefreshJob
	if err := db.First(&gotWaiting, waitingJob.ID).Error; err != nil {
		t.Fatal(err)
	}
	if gotWaiting.Status != "completed" || gotWaiting.Succeeded != 1 {
		t.Fatalf("waiting_worker job not completed: %+v", gotWaiting)
	}

	// 2. WaitingWorkerMode=true 时，失租恢复通过 RecoverExpiredRefreshJobsWithRequeueStatus 回队为 waiting_worker。
	expired := now.Add(-10 * time.Second)
	started := now.Add(-time.Minute)
	expiredJob := models.RemoteRefreshJob{
		OwnerID: 50, Family: models.RemoteFamilyGmail, Status: "running", Total: 1,
		HasPersistedItems: true, LeaseOwner: "dead-ext", LeaseFence: 1, LeaseExpiresAt: &expired,
		Revision: 2, Concurrency: 1, StartedAt: &started,
	}
	if err := db.Create(&expiredJob).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.RemoteRefreshJobItem{
		JobID: expiredJob.ID, OwnerID: 50, Family: models.RemoteFamilyGmail,
		ConnectionID: conn1.ID, Address: conn1.Address, Ordinal: 1,
		State: models.RemoteRefreshItemNotStarted,
	}).Error; err != nil {
		t.Fatal(err)
	}
	recovered, err := worker.RecoverOnce(t.Context())
	if err != nil || recovered != 1 {
		t.Fatalf("RecoverOnce with WaitingWorkerMode: n=%d err=%v", recovered, err)
	}
	var gotRequeued models.RemoteRefreshJob
	if err := db.First(&gotRequeued, expiredJob.ID).Error; err != nil {
		t.Fatal(err)
	}
	if gotRequeued.Status != "waiting_worker" || gotRequeued.LeaseOwner != "" || gotRequeued.LeaseExpiresAt != nil {
		t.Fatalf("expected requeued status=waiting_worker, got %+v", gotRequeued)
	}

	// 3. WaitingWorkerMode=true 时，优雅排空释放剩余未开始项的作业应回队为 waiting_worker。
	// 先把 expiredJob 标 stopped 防止干扰。
	if err := db.Model(&models.RemoteRefreshJob{}).Where("id = ?", expiredJob.ID).Update("status", "stopped").Error; err != nil {
		t.Fatal(err)
	}
	drainJob := models.RemoteRefreshJob{
		OwnerID: 50, Family: models.RemoteFamilyGmail, Status: "waiting_worker", Total: 2,
		HasPersistedItems: true, AvailableAt: &now, Revision: 1, Concurrency: 1,
	}
	if err := db.Create(&drainJob).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&[]models.RemoteRefreshJobItem{
		{JobID: drainJob.ID, OwnerID: 50, Family: models.RemoteFamilyGmail, ConnectionID: conn1.ID, Address: conn1.Address, Ordinal: 1, State: models.RemoteRefreshItemNotStarted},
		{JobID: drainJob.ID, OwnerID: 50, Family: models.RemoteFamilyGmail, ConnectionID: conn2.ID, Address: conn2.Address, Ordinal: 2, State: models.RemoteRefreshItemNotStarted},
	}).Error; err != nil {
		t.Fatal(err)
	}

	var drainWorker *RefreshWorker
	drainWorker = NewRefreshWorker(RefreshWorkerConfig{
		DB:                db,
		InstanceID:        "refresh-drain-ext",
		WaitingWorkerMode: true,
		SyncFunc: func(_ context.Context, connID, _ uint) (remotesync.Result, error) {
			// 第一项执行中触发排空，完成后剩余未开始项应被平稳回队为 waiting_worker。
			drainWorker.draining.Store(true)
			return remotesync.Result{ConnectionID: connID, Status: "healthy", Complete: true}, nil
		},
	})
	worked, err = drainWorker.RunOnce(t.Context())
	if err != nil || !worked {
		t.Fatalf("drainWorker.RunOnce: worked=%v err=%v", worked, err)
	}
	var gotDrained models.RemoteRefreshJob
	if err := db.First(&gotDrained, drainJob.ID).Error; err != nil {
		t.Fatal(err)
	}
	if gotDrained.Status != "waiting_worker" || gotDrained.Succeeded != 1 || gotDrained.LeaseOwner != "" {
		t.Fatalf("expected drained job requeued as waiting_worker with succeeded=1, got %+v", gotDrained)
	}
}

func TestT17RefreshWorkerCheckEpochBlocksClaimAndCancelsInFlight(t *testing.T) {
	t.Run("stale_epoch_rejects_claim_and_recovery", func(t *testing.T) {
		db := openRefreshRecoveryTestDB(t, false)
		now := time.Now().UTC()
		conn := models.RemoteConnection{
			OwnerID: 60, AccessMode: models.RemoteAccessModeSelfBound,
			ProviderKind: "gmail_imap", Address: "epoch@gmail.com", Status: "healthy",
		}
		if err := db.Create(&conn).Error; err != nil {
			t.Fatal(err)
		}
		job := models.RemoteRefreshJob{
			OwnerID: 60, Family: models.RemoteFamilyGmail, Status: "waiting_worker", Total: 1,
			HasPersistedItems: true, AvailableAt: &now, Revision: 1, Concurrency: 5,
		}
		if err := db.Create(&job).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&models.RemoteRefreshJobItem{
			JobID: job.ID, OwnerID: 60, Family: models.RemoteFamilyGmail,
			ConnectionID: conn.ID, Address: conn.Address, Ordinal: 1,
			State: models.RemoteRefreshItemNotStarted,
		}).Error; err != nil {
			t.Fatal(err)
		}

		var syncCalled atomic.Bool
		worker := NewRefreshWorker(RefreshWorkerConfig{
			DB:                db,
			InstanceID:        "refresh-stale",
			WaitingWorkerMode: true,
			CheckEpoch:        func() bool { return false },
			SyncFunc: func(context.Context, uint, uint) (remotesync.Result, error) {
				syncCalled.Store(true)
				return remotesync.Result{Complete: true}, nil
			},
		})
		worked, err := worker.RunOnce(t.Context())
		if err != nil || worked {
			t.Fatalf("stale epoch should reject claim: worked=%v err=%v", worked, err)
		}
		if syncCalled.Load() {
			t.Fatal("SyncFunc must not run when CheckEpoch is false")
		}
		var got models.RemoteRefreshJob
		if err := db.First(&got, job.ID).Error; err != nil {
			t.Fatal(err)
		}
		if got.Status != "waiting_worker" || got.LeaseOwner != "" || got.LeaseFence != 0 {
			t.Fatalf("job should remain untouched on stale epoch: %+v", got)
		}
	})

	t.Run("mid_flight_epoch_invalidation_cancels_context_and_stops_dispatch", func(t *testing.T) {
		db := openRefreshRecoveryTestDB(t, false)
		now := time.Now().UTC()
		conn1 := models.RemoteConnection{
			OwnerID: 61, AccessMode: models.RemoteAccessModeSelfBound,
			ProviderKind: "gmail_imap", Address: "mid1@gmail.com", Status: "healthy",
		}
		conn2 := models.RemoteConnection{
			OwnerID: 61, AccessMode: models.RemoteAccessModeSelfBound,
			ProviderKind: "gmail_imap", Address: "mid2@gmail.com", Status: "healthy",
		}
		if err := db.Create(&conn1).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&conn2).Error; err != nil {
			t.Fatal(err)
		}
		job := models.RemoteRefreshJob{
			OwnerID: 61, Family: models.RemoteFamilyGmail, Status: "waiting_worker", Total: 2,
			HasPersistedItems: true, AvailableAt: &now, Revision: 1, Concurrency: 1,
		}
		if err := db.Create(&job).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&[]models.RemoteRefreshJobItem{
			{JobID: job.ID, OwnerID: 61, Family: models.RemoteFamilyGmail, ConnectionID: conn1.ID, Address: conn1.Address, Ordinal: 1, State: models.RemoteRefreshItemNotStarted},
			{JobID: job.ID, OwnerID: 61, Family: models.RemoteFamilyGmail, ConnectionID: conn2.ID, Address: conn2.Address, Ordinal: 2, State: models.RemoteRefreshItemNotStarted},
		}).Error; err != nil {
			t.Fatal(err)
		}

		var epochOK atomic.Bool
		epochOK.Store(true)
		var ctxCanceled atomic.Bool
		var callCount atomic.Int32

		worker := NewRefreshWorker(RefreshWorkerConfig{
			DB:         db,
			InstanceID: "refresh-mid-stale",
			LeaseTTL:   60 * time.Millisecond, // 心跳周期 20ms，快速触发代次失效检测。
			CheckEpoch: func() bool { return epochOK.Load() },
			SyncFunc: func(itemCtx context.Context, connID, _ uint) (remotesync.Result, error) {
				callCount.Add(1)
				// 第一项执行中模拟 Server 回退 local 令旧代次失效。
				epochOK.Store(false)
				select {
				case <-itemCtx.Done():
					ctxCanceled.Store(true)
				case <-time.After(2 * time.Second):
				}
				return remotesync.Result{ConnectionID: connID, Status: "healthy", Complete: true}, nil
			},
		})
		worked, err := worker.RunOnce(t.Context())
		if err != nil || !worked {
			t.Fatalf("RunOnce returned worked=%v err=%v", worked, err)
		}
		if !ctxCanceled.Load() {
			t.Fatal("expected heartbeat to cancel in-flight item context when CheckEpoch turns false")
		}
		if callCount.Load() != 1 {
			t.Fatalf("expected second item not dispatched after epoch invalidation, calls=%d", callCount.Load())
		}
		var items []models.RemoteRefreshJobItem
		if err := db.Where("job_id = ?", job.ID).Order("ordinal asc").Find(&items).Error; err != nil {
			t.Fatal(err)
		}
		if items[0].State != models.RemoteRefreshItemRunning || items[1].State != models.RemoteRefreshItemNotStarted {
			t.Fatalf("stale epoch worker must not commit item1 or dispatch item2: %+v", items)
		}
		var gotJob models.RemoteRefreshJob
		if err := db.First(&gotJob, job.ID).Error; err != nil {
			t.Fatal(err)
		}
		if gotJob.Status != "running" || gotJob.Succeeded != 0 || gotJob.FinishedAt != nil {
			t.Fatalf("stale epoch worker must not finalize job: %+v", gotJob)
		}
	})
}

func TestT17RecoverExpiredRefreshJobsNeverTouchesExportJobs(t *testing.T) {
	db := openRefreshRecoveryTestDB(t, false)
	if err := db.AutoMigrate(&models.ExportJob{}); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	expired := now.Add(-10 * time.Minute)
	started := now.Add(-15 * time.Minute)

	conn := models.RemoteConnection{
		OwnerID: 70, AccessMode: models.RemoteAccessModeSelfBound,
		ProviderKind: "microsoft_graph", Address: "iso@outlook.com", Status: "healthy",
	}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}

	// 1. 失租的刷新任务（应被刷新恢复路径回队）。
	refreshJob := models.RemoteRefreshJob{
		OwnerID: 70, Family: models.RemoteFamilyOutlook, Status: "running", Total: 1,
		HasPersistedItems: true, LeaseOwner: "dead-refresh", LeaseFence: 1, LeaseExpiresAt: &expired,
		Revision: 2, Concurrency: 5, StartedAt: &started,
	}
	if err := db.Create(&refreshJob).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.RemoteRefreshJobItem{
		JobID: refreshJob.ID, OwnerID: 70, Family: models.RemoteFamilyOutlook,
		ConnectionID: conn.ID, Address: conn.Address, Ordinal: 1,
		State: models.RemoteRefreshItemNotStarted,
	}).Error; err != nil {
		t.Fatal(err)
	}

	// 2. 失租且 generation_started=true 的 running 导出任务，以及 claimed/waiting_worker 导出任务。
	exportRunning := models.ExportJob{
		Scope: models.ExportScopeAdmin, InitiatorID: 70, Dataset: models.ExportResourceAdminOrders,
		RequiredModule: models.AdminOrders, RequestID: "exp-run-1", RequestFingerprint: "fp-1",
		AcceptedAt: started, QueuedAt: started, ScopeMode: models.ExportScopeModeMatching,
		Format: models.ExportFormatCSV, ColumnsJSON: `[]`, RowCount: 100,
		Status: models.ExportStatusRunning, GenerationStarted: true,
		LeaseOwner: "dead-export-1", LeaseFence: 3, LeaseExpiresAt: &expired,
		StartedAt: &started, FileStatus: models.ExportFileStatusNone, Revision: 4,
	}
	exportClaimed := models.ExportJob{
		Scope: models.ExportScopeAdmin, InitiatorID: 70, Dataset: models.ExportResourceAdminOrders,
		RequiredModule: models.AdminOrders, RequestID: "exp-claim-1", RequestFingerprint: "fp-2",
		AcceptedAt: started, QueuedAt: started, ScopeMode: models.ExportScopeModeMatching,
		Format: models.ExportFormatCSV, ColumnsJSON: `[]`, RowCount: 50,
		Status: models.ExportStatusClaimed, GenerationStarted: false,
		LeaseOwner: "dead-export-2", LeaseFence: 2, LeaseExpiresAt: &expired,
		FileStatus: models.ExportFileStatusNone, Revision: 2,
	}
	if err := db.Create(&exportRunning).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&exportClaimed).Error; err != nil {
		t.Fatal(err)
	}

	// 执行刷新恢复（默认 queued 与显式 waiting_worker 均验证）。
	recovered, err := RecoverExpiredRefreshJobsWithRequeueStatus(t.Context(), db, now, 5*time.Minute, "waiting_worker")
	if err != nil || recovered != 1 {
		t.Fatalf("RecoverExpiredRefreshJobsWithRequeueStatus: n=%d err=%v", recovered, err)
	}
	// 再次执行默认 RecoverExpiredRefreshJobs 也不应影响任何导出任务。
	if n, err := RecoverExpiredRefreshJobs(t.Context(), db, now, 5*time.Minute); err != nil || n != 0 {
		t.Fatalf("second RecoverExpiredRefreshJobs: n=%d err=%v", n, err)
	}

	var gotRefresh models.RemoteRefreshJob
	if err := db.First(&gotRefresh, refreshJob.ID).Error; err != nil {
		t.Fatal(err)
	}
	if gotRefresh.Status != "waiting_worker" {
		t.Fatalf("expected refresh job requeued to waiting_worker, got %+v", gotRefresh)
	}

	// 硬要求验证：刷新恢复路径绝不触碰 export_jobs 中任何 running(generation_started=true) 或 claimed 任务！
	var gotExpRun, gotExpClaim models.ExportJob
	if err := db.First(&gotExpRun, exportRunning.ID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(&gotExpClaim, exportClaimed.ID).Error; err != nil {
		t.Fatal(err)
	}
	if gotExpRun.Status != models.ExportStatusRunning || !gotExpRun.GenerationStarted ||
		gotExpRun.LeaseOwner != "dead-export-1" || gotExpRun.LeaseFence != 3 || gotExpRun.Revision != 4 {
		t.Fatalf("RecoverExpiredRefreshJobs illegally mutated running export job: %+v", gotExpRun)
	}
	if gotExpClaim.Status != models.ExportStatusClaimed || gotExpClaim.GenerationStarted ||
		gotExpClaim.LeaseOwner != "dead-export-2" || gotExpClaim.LeaseFence != 2 || gotExpClaim.Revision != 2 {
		t.Fatalf("RecoverExpiredRefreshJobs illegally mutated claimed export job: %+v", gotExpClaim)
	}
}

func TestT17RefreshWorkerCheckEpochTxBlocksClaimCompleteFinalizeAndRecover(t *testing.T) {
	t.Run("stale_tx_epoch_blocks_claim_and_recover_while_memory_flag_true", func(t *testing.T) {
		db := openRefreshRecoveryTestDB(t, false)
		if err := db.AutoMigrate(&models.WorkerRoleState{}); err != nil {
			t.Fatal(err)
		}
		if err := appdb.EnsureWorkerRuntimeSchema(db); err != nil {
			t.Fatal(err)
		}
		now := time.Now().UTC()
		extState, err := appdb.SyncWorkerRoleMode(db, models.WorkerRoleRefresh, models.WorkerModeExternal, now)
		if err != nil {
			t.Fatal(err)
		}
		// 立即切回 local，模拟 10 秒心跳尚未触发、内存 CheckEpoch 仍为 true。
		if _, err := appdb.SyncWorkerRoleMode(db, models.WorkerRoleRefresh, models.WorkerModeLocal, now.Add(time.Second)); err != nil {
			t.Fatal(err)
		}

		conn := models.RemoteConnection{
			OwnerID: 81, AccessMode: models.RemoteAccessModeSelfBound,
			ProviderKind: "gmail_imap", Address: "tx-claim@gmail.com", Status: "healthy",
		}
		if err := db.Create(&conn).Error; err != nil {
			t.Fatal(err)
		}
		waitingJob := models.RemoteRefreshJob{
			OwnerID: 81, Family: models.RemoteFamilyGmail, Status: "waiting_worker", Total: 1,
			HasPersistedItems: true, AvailableAt: &now, Revision: 1, Concurrency: 2,
		}
		if err := db.Create(&waitingJob).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&models.RemoteRefreshJobItem{
			JobID: waitingJob.ID, OwnerID: 81, Family: models.RemoteFamilyGmail,
			ConnectionID: conn.ID, Address: conn.Address, Ordinal: 1,
			State: models.RemoteRefreshItemNotStarted,
		}).Error; err != nil {
			t.Fatal(err)
		}

		expired := now.Add(-10 * time.Second)
		started := now.Add(-time.Minute)
		expiredJob := models.RemoteRefreshJob{
			OwnerID: 81, Family: models.RemoteFamilyGmail, Status: "running", Total: 1,
			HasPersistedItems: true, LeaseOwner: "dead", LeaseFence: 1, LeaseExpiresAt: &expired,
			Revision: 1, Concurrency: 1, StartedAt: &started,
		}
		if err := db.Create(&expiredJob).Error; err != nil {
			t.Fatal(err)
		}

		var syncCalled atomic.Bool
		worker := NewRefreshWorker(RefreshWorkerConfig{
			DB:                db,
			InstanceID:        "refresh-tx-stale",
			WaitingWorkerMode: true,
			CheckEpoch:        func() bool { return true },
			CheckEpochTx: func(tx *gorm.DB) (bool, error) {
				return appdb.VerifyWorkerRoleEpochTx(tx, models.WorkerRoleRefresh, models.WorkerModeExternal, extState.ConfigEpoch)
			},
			SyncFunc: func(context.Context, uint, uint) (remotesync.Result, error) {
				syncCalled.Store(true)
				return remotesync.Result{Complete: true}, nil
			},
		})

		if worked, runErr := worker.RunOnce(t.Context()); runErr != nil || worked {
			t.Fatalf("stale CheckEpochTx RunOnce expected (false, nil), got (%v, %v)", worked, runErr)
		}
		if n, recErr := worker.RecoverOnce(t.Context()); recErr != nil || n != 0 {
			t.Fatalf("stale CheckEpochTx RecoverOnce expected (0, nil), got (%d, %v)", n, recErr)
		}
		if syncCalled.Load() {
			t.Fatal("SyncFunc must not run when CheckEpochTx rejects claim")
		}
		var gotWaiting models.RemoteRefreshJob
		if err := db.First(&gotWaiting, waitingJob.ID).Error; err != nil {
			t.Fatal(err)
		}
		if gotWaiting.Status != "waiting_worker" || gotWaiting.LeaseOwner != "" {
			t.Fatalf("waiting job mutated despite CheckEpochTx rejection: %+v", gotWaiting)
		}
	})

	t.Run("mid_sync_epoch_rollback_blocks_complete_and_finalize_in_tx", func(t *testing.T) {
		db := openRefreshRecoveryTestDB(t, false)
		if err := db.AutoMigrate(&models.WorkerRoleState{}); err != nil {
			t.Fatal(err)
		}
		if err := appdb.EnsureWorkerRuntimeSchema(db); err != nil {
			t.Fatal(err)
		}
		now := time.Now().UTC()
		extState, err := appdb.SyncWorkerRoleMode(db, models.WorkerRoleRefresh, models.WorkerModeExternal, now)
		if err != nil {
			t.Fatal(err)
		}

		conn := models.RemoteConnection{
			OwnerID: 82, AccessMode: models.RemoteAccessModeSelfBound,
			ProviderKind: "gmail_imap", Address: "tx-complete@gmail.com", Status: "healthy",
		}
		if err := db.Create(&conn).Error; err != nil {
			t.Fatal(err)
		}
		job := models.RemoteRefreshJob{
			OwnerID: 82, Family: models.RemoteFamilyGmail, Status: "waiting_worker", Total: 1,
			HasPersistedItems: true, AvailableAt: &now, Revision: 1, Concurrency: 1,
		}
		if err := db.Create(&job).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&models.RemoteRefreshJobItem{
			JobID: job.ID, OwnerID: 82, Family: models.RemoteFamilyGmail,
			ConnectionID: conn.ID, Address: conn.Address, Ordinal: 1,
			State: models.RemoteRefreshItemNotStarted,
		}).Error; err != nil {
			t.Fatal(err)
		}

		worker := NewRefreshWorker(RefreshWorkerConfig{
			DB:                db,
			InstanceID:        "refresh-tx-mid",
			WaitingWorkerMode: true,
			LeaseTTL:          30 * time.Second,
			CheckEpoch:        func() bool { return true }, // 内存标志在心跳空窗期内仍为 true
			CheckEpochTx: func(tx *gorm.DB) (bool, error) {
				return appdb.VerifyWorkerRoleEpochTx(tx, models.WorkerRoleRefresh, models.WorkerModeExternal, extState.ConfigEpoch)
			},
			SyncFunc: func(_ context.Context, connID, _ uint) (remotesync.Result, error) {
				// 同步即将写回完成前，Server 原子切回 local 并推进 config_epoch。
				if _, syncErr := appdb.SyncWorkerRoleMode(db, models.WorkerRoleRefresh, models.WorkerModeLocal, now.Add(time.Second)); syncErr != nil {
					t.Errorf("SyncWorkerRoleMode rollback failed: %v", syncErr)
				}
				return remotesync.Result{ConnectionID: connID, Status: "healthy", Complete: true}, nil
			},
		})

		worked, runErr := worker.RunOnce(t.Context())
		if runErr != nil || !worked {
			t.Fatalf("RunOnce expected (true, nil), got (%v, %v)", worked, runErr)
		}

		var gotJob models.RemoteRefreshJob
		if err := db.First(&gotJob, job.ID).Error; err != nil {
			t.Fatal(err)
		}
		if gotJob.Status != "running" || gotJob.Succeeded != 0 || gotJob.FinishedAt != nil {
			t.Fatalf("stale CheckEpochTx must prevent item completion and job finalization: %+v", gotJob)
		}
		var logCount int64
		if err := db.Model(&models.RemoteRefreshLog{}).Where("job_id = ?", job.ID).Count(&logCount).Error; err != nil {
			t.Fatal(err)
		}
		if logCount != 0 {
			t.Fatalf("expected 0 refresh logs committed after CheckEpochTx rollback, got %d", logCount)
		}
	})

	t.Run("loop_ctx_cancel_stops_dispatch_immediately_and_requeues_remaining", func(t *testing.T) {
		db := openRefreshRecoveryTestDB(t, false)
		now := time.Now().UTC()
		conn1 := models.RemoteConnection{
			OwnerID: 83, AccessMode: models.RemoteAccessModeSelfBound,
			ProviderKind: "gmail_imap", Address: "loop1@gmail.com", Status: "healthy",
		}
		conn2 := models.RemoteConnection{
			OwnerID: 83, AccessMode: models.RemoteAccessModeSelfBound,
			ProviderKind: "gmail_imap", Address: "loop2@gmail.com", Status: "healthy",
		}
		if err := db.Create(&conn1).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&conn2).Error; err != nil {
			t.Fatal(err)
		}
		job := models.RemoteRefreshJob{
			OwnerID: 83, Family: models.RemoteFamilyGmail, Status: "waiting_worker", Total: 2,
			HasPersistedItems: true, AvailableAt: &now, Revision: 1, Concurrency: 1,
		}
		if err := db.Create(&job).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&[]models.RemoteRefreshJobItem{
			{JobID: job.ID, OwnerID: 83, Family: models.RemoteFamilyGmail, ConnectionID: conn1.ID, Address: conn1.Address, Ordinal: 1, State: models.RemoteRefreshItemNotStarted},
			{JobID: job.ID, OwnerID: 83, Family: models.RemoteFamilyGmail, ConnectionID: conn2.ID, Address: conn2.Address, Ordinal: 2, State: models.RemoteRefreshItemNotStarted},
		}).Error; err != nil {
			t.Fatal(err)
		}

		firstStarted := make(chan struct{})
		releaseFirst := make(chan struct{})
		var calls atomic.Int32
		worker := NewRefreshWorker(RefreshWorkerConfig{
			DB:                db,
			InstanceID:        "refresh-loop-stop",
			WaitingWorkerMode: true,
			PollInterval:      10 * time.Millisecond,
			RecoverInterval:   time.Hour,
			SyncFunc: func(_ context.Context, connID, _ uint) (remotesync.Result, error) {
				if calls.Add(1) == 1 {
					close(firstStarted)
					<-releaseFirst
				}
				return remotesync.Result{ConnectionID: connID, Status: "healthy", Complete: true}, nil
			},
		})

		loopCtx, cancelLoop := context.WithCancel(t.Context())
		worker.Start(loopCtx)

		select {
		case <-firstStarted:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for first refresh item to start")
		}

		// 仅取消外层 loopCtx（尚未调用 Drain），放行第一项后应立即停止派发第二项并回队为 waiting_worker。
		cancelLoop()
		close(releaseFirst)

		drainCtx, cancelDrain := context.WithTimeout(t.Context(), 2*time.Second)
		defer cancelDrain()
		if err := worker.Drain(drainCtx); err != nil {
			t.Fatalf("Drain failed: %v", err)
		}
		if calls.Load() != 1 {
			t.Fatalf("expected second item not dispatched after loopCtx cancel, calls=%d", calls.Load())
		}
		var gotJob models.RemoteRefreshJob
		if err := db.First(&gotJob, job.ID).Error; err != nil {
			t.Fatal(err)
		}
		if gotJob.Status != "waiting_worker" || gotJob.Succeeded != 1 {
			t.Fatalf("expected job requeued as waiting_worker with succeeded=1, got %+v", gotJob)
		}
	})
}
