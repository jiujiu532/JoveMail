package serverapp

import (
	"path/filepath"
	"testing"
	"time"

	"jovemail/internal/config"
	"jovemail/internal/db"
	"jovemail/internal/events"
	"jovemail/internal/exportstore"
	"jovemail/internal/mailstore"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

func openServerAppTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	database, err := db.Open(config.Config{
		DatabaseDriver: "sqlite",
		DatabaseURL:    filepath.Join(t.TempDir(), "serverapp_t17.db"),
	})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() {
		if sqlDB, err := database.DB(); err == nil {
			_ = sqlDB.Close()
		}
	})
	if err := db.AutoMigrate(database); err != nil {
		t.Fatalf("db.AutoMigrate: %v", err)
	}
	return database
}

func TestBootstrapWorkerRuntimeRegistersStorageIdentitiesAndSyncsRoleModes(t *testing.T) {
	database := openServerAppTestDB(t)
	tmp := t.TempDir()
	mStore, err := mailstore.New(filepath.Join(tmp, "mail"))
	if err != nil {
		t.Fatalf("mailstore.New: %v", err)
	}
	eStore, err := exportstore.New(filepath.Join(tmp, "exports"))
	if err != nil {
		t.Fatalf("exportstore.New: %v", err)
	}

	t0 := time.Date(2026, 12, 30, 8, 0, 0, 0, time.UTC)

	// 1. 默认一体模式首次启动：登记两个存储卷身份，4 职责保持 local / epoch=1。
	localCfg := config.Config{
		InboundWorkerMode: models.WorkerModeLocal,
		RefreshWorkerMode: models.WorkerModeLocal,
		ReviewWorkerMode:  models.WorkerModeLocal,
		ExportWorkerMode:  models.WorkerModeLocal,
	}
	if err := bootstrapWorkerRuntime(database, localCfg, mStore, eStore, t0); err != nil {
		t.Fatalf("bootstrapWorkerRuntime local #1: %v", err)
	}

	mailID, err := db.LoadStorageIdentityRecord(database, models.StorageKindMail)
	if err != nil {
		t.Fatalf("LoadStorageIdentityRecord mail: %v", err)
	}
	if err := mStore.VerifyStorageIdentity(mailID); err != nil {
		t.Fatalf("mailstore VerifyStorageIdentity: %v", err)
	}
	exportID, err := db.LoadStorageIdentityRecord(database, models.StorageKindExport)
	if err != nil {
		t.Fatalf("LoadStorageIdentityRecord export: %v", err)
	}
	if err := eStore.VerifyStorageIdentity(exportID); err != nil {
		t.Fatalf("exportstore VerifyStorageIdentity: %v", err)
	}

	states1, err := db.LoadWorkerRoleStates(database)
	if err != nil {
		t.Fatalf("LoadWorkerRoleStates #1: %v", err)
	}
	for _, role := range models.AllWorkerRoles() {
		st := states1[role]
		if st.Mode != models.WorkerModeLocal || st.ConfigEpoch != 1 {
			t.Fatalf("role %s after local bootstrap #1 = %+v, want local/epoch=1", role, st)
		}
	}

	// 2. 同配置重复重启幂等：存储身份不变、config_epoch 不递增。
	if err := bootstrapWorkerRuntime(database, localCfg, mStore, eStore, t0.Add(time.Minute)); err != nil {
		t.Fatalf("bootstrapWorkerRuntime local #2: %v", err)
	}
	mailID2, err := db.LoadStorageIdentityRecord(database, models.StorageKindMail)
	if err != nil || mailID2 != mailID {
		t.Fatalf("mail storage identity changed across restarts: got %q want %q (err=%v)", mailID2, mailID, err)
	}
	exportID2, err := db.LoadStorageIdentityRecord(database, models.StorageKindExport)
	if err != nil || exportID2 != exportID {
		t.Fatalf("export storage identity changed across restarts: got %q want %q (err=%v)", exportID2, exportID, err)
	}
	states2, err := db.LoadWorkerRoleStates(database)
	if err != nil {
		t.Fatalf("LoadWorkerRoleStates #2: %v", err)
	}
	for _, role := range models.AllWorkerRoles() {
		if states2[role].ConfigEpoch != 1 {
			t.Fatalf("idempotent local bootstrap changed epoch for %s: %d", role, states2[role].ConfigEpoch)
		}
	}

	// 3. 拆出 inbound / review / export 为 external（refresh 保持 local）：仅切换职责递增 config_epoch -> 2。
	splitCfg := config.Config{
		InboundWorkerMode: models.WorkerModeExternal,
		RefreshWorkerMode: models.WorkerModeLocal,
		ReviewWorkerMode:  models.WorkerModeExternal,
		ExportWorkerMode:  models.WorkerModeExternal,
	}
	if err := bootstrapWorkerRuntime(database, splitCfg, mStore, eStore, t0.Add(2*time.Minute)); err != nil {
		t.Fatalf("bootstrapWorkerRuntime split: %v", err)
	}
	states3, err := db.LoadWorkerRoleStates(database)
	if err != nil {
		t.Fatalf("LoadWorkerRoleStates #3: %v", err)
	}
	for _, role := range []string{models.WorkerRoleInbound, models.WorkerRoleReview, models.WorkerRoleExport} {
		st := states3[role]
		if st.Mode != models.WorkerModeExternal || st.ConfigEpoch != 2 {
			t.Fatalf("role %s after split = %+v, want external/epoch=2", role, st)
		}
	}
	if st := states3[models.WorkerRoleRefresh]; st.Mode != models.WorkerModeLocal || st.ConfigEpoch != 1 {
		t.Fatalf("untouched refresh role = %+v, want local/epoch=1", st)
	}

	// 模拟外部 review 节点获取了角色级选主租约。
	extFence, acquired, err := db.TryAcquireWorkerRoleLease(
		database,
		models.WorkerRoleReview,
		"ext-review-worker-1",
		models.WorkerModeExternal,
		2,
		30*time.Second,
		t0.Add(3*time.Minute),
	)
	if err != nil || !acquired {
		t.Fatalf("TryAcquireWorkerRoleLease external review = (%d, %v, %v), want acquired", extFence, acquired, err)
	}

	// 4. 全部职责回退一体（external -> local）：递增 config_epoch -> 3 并清空旧 review 选主租约。
	if err := bootstrapWorkerRuntime(database, localCfg, mStore, eStore, t0.Add(4*time.Minute)); err != nil {
		t.Fatalf("bootstrapWorkerRuntime rollback: %v", err)
	}
	states4, err := db.LoadWorkerRoleStates(database)
	if err != nil {
		t.Fatalf("LoadWorkerRoleStates #4: %v", err)
	}
	for _, role := range []string{models.WorkerRoleInbound, models.WorkerRoleReview, models.WorkerRoleExport} {
		st := states4[role]
		if st.Mode != models.WorkerModeLocal || st.ConfigEpoch != 3 {
			t.Fatalf("role %s after rollback = %+v, want local/epoch=3", role, st)
		}
	}
	reviewAfterRollback := states4[models.WorkerRoleReview]
	if reviewAfterRollback.LeaseHolder != "" || reviewAfterRollback.LeaseExpiresAt != nil || reviewAfterRollback.LeaseFence <= extFence {
		t.Fatalf("expected review lease cleared and fence bumped on rollback, got %+v (prev fence=%d)", reviewAfterRollback, extFence)
	}
	if st := states4[models.WorkerRoleRefresh]; st.Mode != models.WorkerModeLocal || st.ConfigEpoch != 1 {
		t.Fatalf("always-local refresh role after rollback = %+v, want local/epoch=1", st)
	}
}

func TestRunExternalLeaseRecoveryOnceRequeuesExpiredOnlyForExternalRoles(t *testing.T) {
	database := openServerAppTestDB(t)
	now := time.Date(2026, 12, 30, 10, 0, 0, 0, time.UTC)
	expiredAt := now.Add(-time.Minute)

	owner := models.User{Email: "u@example.test", Role: models.UserRoleUser, Enabled: true}
	if err := database.Create(&owner).Error; err != nil {
		t.Fatalf("create owner: %v", err)
	}
	conn := models.RemoteConnection{
		OwnerID:      owner.ID,
		ProviderKind: "gmail_imap",
		Address:      "u@gmail.com",
		AccessMode:   models.RemoteAccessModeSelfBound,
		Status:       "active",
	}
	if err := database.Create(&conn).Error; err != nil {
		t.Fatalf("create remote conn: %v", err)
	}

	// 1. 构造一条租约已过期的持久化刷新作业（含合格 not_started 项）。
	refreshJob := models.RemoteRefreshJob{
		OwnerID:           owner.ID,
		Family:            models.RemoteFamilyGmail,
		Status:            "running",
		Concurrency:       2,
		Total:             1,
		HasPersistedItems: true,
		LeaseOwner:        "dead-refresh-worker",
		LeaseFence:        1,
		LeaseExpiresAt:    &expiredAt,
		Revision:          1,
	}
	if err := database.Create(&refreshJob).Error; err != nil {
		t.Fatalf("create refresh job: %v", err)
	}
	if err := database.Create(&models.RemoteRefreshJobItem{
		JobID:        refreshJob.ID,
		Ordinal:      1,
		ConnectionID: conn.ID,
		Address:      conn.Address,
		State:        models.RemoteRefreshItemNotStarted,
	}).Error; err != nil {
		t.Fatalf("create refresh item: %v", err)
	}

	// 2. 构造一条租约已过期但尚未进入生成的 claimed 导出任务。
	exportJob := models.ExportJob{
		Scope:              models.ExportScopeApp,
		InitiatorID:        owner.ID,
		Dataset:            models.ExportResourceAppBatchResults,
		RequestID:          "req-t17-recovery-1",
		RequestFingerprint: "fp-t17-recovery-1",
		AcceptedAt:         now.Add(-2 * time.Minute),
		QueuedAt:           now.Add(-2 * time.Minute),
		ScopeMode:          models.ExportScopeModeMatching,
		Format:             models.ExportFormatCSV,
		ProjectionVersion:  1,
		ColumnsJSON:        "[]",
		RowCount:           5,
		AuthScopeKind:      models.ExportAuthScopeBatchTask,
		Status:             models.ExportStatusClaimed,
		GenerationStarted:  false,
		LeaseOwner:         "dead-export-worker",
		LeaseFence:         1,
		LeaseExpiresAt:     &expiredAt,
		FileStatus:         models.ExportFileStatusNone,
		Revision:           1,
	}
	if err := database.Create(&exportJob).Error; err != nil {
		t.Fatalf("create export job: %v", err)
	}

	// 当两项职责均为 local 时，外部只恢复函数不得介入。
	runExternalLeaseRecoveryOnce(t.Context(), database, config.Config{
		RefreshWorkerMode: models.WorkerModeLocal,
		ExportWorkerMode:  models.WorkerModeLocal,
	}, now)
	var rCheck models.RemoteRefreshJob
	if err := database.First(&rCheck, refreshJob.ID).Error; err != nil {
		t.Fatalf("reload refresh job: %v", err)
	}
	if rCheck.Status != "running" {
		t.Fatalf("local refresh job should not be modified by external recovery, got %q", rCheck.Status)
	}
	var eCheck models.ExportJob
	if err := database.First(&eCheck, exportJob.ID).Error; err != nil {
		t.Fatalf("reload export job: %v", err)
	}
	if eCheck.Status != models.ExportStatusClaimed {
		t.Fatalf("local export job should not be modified by external recovery, got %q", eCheck.Status)
	}

	// 当两项职责均为 external 时，应将其只恢复回 waiting_worker，绝不领单执行。
	runExternalLeaseRecoveryOnce(t.Context(), database, config.Config{
		RefreshWorkerMode: models.WorkerModeExternal,
		ExportWorkerMode:  models.WorkerModeExternal,
	}, now)
	var rAfter models.RemoteRefreshJob
	if err := database.First(&rAfter, refreshJob.ID).Error; err != nil {
		t.Fatalf("reload refresh job after external recovery: %v", err)
	}
	if rAfter.Status != "waiting_worker" || rAfter.LeaseOwner != "" || rAfter.LeaseExpiresAt != nil {
		t.Fatalf("expected refresh job requeued to waiting_worker, got status=%q owner=%q expires=%v",
			rAfter.Status, rAfter.LeaseOwner, rAfter.LeaseExpiresAt)
	}
	var eAfter models.ExportJob
	if err := database.First(&eAfter, exportJob.ID).Error; err != nil {
		t.Fatalf("reload export job after external recovery: %v", err)
	}
	if eAfter.Status != models.ExportStatusWaitingWorker || eAfter.LeaseOwner != "" || eAfter.LeaseExpiresAt != nil {
		t.Fatalf("expected export job requeued to waiting_worker, got status=%q owner=%q expires=%v",
			eAfter.Status, eAfter.LeaseOwner, eAfter.LeaseExpiresAt)
	}
}

func TestPublishLocalBatchReviewTaskEventTargetsOwnerOnly(t *testing.T) {
	hub := events.NewHub()
	ownerCh, unsubOwner := hub.SubscribeTasks([]string{"app:user:11"})
	defer unsubOwner()
	otherCh, unsubOther := hub.SubscribeTasks([]string{"app:user:12"})
	defer unsubOther()

	publishLocalBatchReviewTaskEvent(hub, models.BatchTask{
		ID:       99,
		OwnerID:  11,
		Status:   "completed",
		Revision: 4,
	})

	select {
	case ev := <-ownerCh:
		if ev.Side != "app" || ev.Kind != "batch_review" || ev.TaskRef != "app_batch_review_99" || ev.Revision != 4 || ev.Status != "completed" {
			t.Fatalf("unexpected task event: %+v", ev)
		}
	default:
		t.Fatal("expected batch_review task event for owner 11")
	}

	select {
	case leaked := <-otherCh:
		t.Fatalf("batch_review task event leaked to user 12: %+v", leaked)
	default:
	}
}
