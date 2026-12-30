package jobs

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"jovemail/internal/config"
	appdb "jovemail/internal/db"
	"jovemail/internal/exportkit"
	"jovemail/internal/exportstore"
	"jovemail/internal/localday"
	"jovemail/internal/models"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

func openExportWorkerTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "export-worker.db")
	dsn := fmt.Sprintf("file:%s?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)", filepath.ToSlash(dbPath))
	db, err := gorm.Open(sqlite.Open(dsn), &gorm.Config{
		Logger: logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })

	if err := db.AutoMigrate(
		&models.User{},
		&models.BatchTask{},
		&models.Notification{},
		&models.SystemQuotaSettings{},
		&models.UserPermissionRevocation{},
		&models.ExportJob{},
		&models.ExportJobScopeTarget{},
		&models.ExportObject{},
	); err != nil {
		t.Fatal(err)
	}
	return db
}

func newTestExportStore(t *testing.T) *exportstore.Store {
	t.Helper()
	store, err := exportstore.New(filepath.Join(t.TempDir(), "exports"))
	if err != nil {
		t.Fatal(err)
	}
	return store
}

type seedExportJobOpts struct {
	Scope         string
	InitiatorID   uint
	Dataset       string
	RequiredMod   string
	Format        string
	Status        string
	AuthScopeKind string
	ParentType    string
	ParentID      *uint
	RequestID     string
	AcceptedAt    time.Time
	Columns       []exportkit.ColumnDef
	Rows          [][]exportkit.Cell
	ScopeTargets  []uint
	WasRoot       bool
	ModRevGen     int64
	ExpRevGen     int64
	ChunkRows     int
}

func seedExportJobWithSnapshot(
	t *testing.T,
	db *gorm.DB,
	store *exportstore.Store,
	opts seedExportJobOpts,
) (models.ExportJob, models.ExportObject) {
	t.Helper()
	if opts.AcceptedAt.IsZero() {
		opts.AcceptedAt = time.Date(2026, 6, 15, 10, 0, 0, 0, time.UTC)
	}
	if opts.Status == "" {
		opts.Status = models.ExportStatusQueued
	}
	if opts.Format == "" {
		opts.Format = models.ExportFormatCSV
	}
	if opts.Scope == "" {
		opts.Scope = models.ExportScopeAdmin
	}
	if opts.Dataset == "" {
		opts.Dataset = models.ExportResourceAdminOrders
	}
	if opts.RequiredMod == "" && opts.Scope == models.ExportScopeAdmin {
		opts.RequiredMod = models.AdminOrders
	}
	if opts.AuthScopeKind == "" {
		opts.AuthScopeKind = models.ExportAuthScopeModule
	}
	if opts.RequestID == "" {
		opts.RequestID = newWorkerToken("req", 8)
	}
	if len(opts.Columns) == 0 {
		opts.Columns = []exportkit.ColumnDef{
			{Key: "order_no", Header: "订单号"},
			{Key: "amount", Header: "金额"},
			{Key: "note", Header: "备注"},
		}
	}

	tmp, err := store.CreateTemp(exportstore.PurposeSnapshots)
	if err != nil {
		t.Fatal(err)
	}
	sw, err := exportkit.NewChunkedSnapshotWriter(tmp, opts.Dataset, opts.Columns, opts.ChunkRows)
	if err != nil {
		_ = tmp.Abort()
		t.Fatal(err)
	}
	for _, row := range opts.Rows {
		if err := sw.WriteRow(row); err != nil {
			_ = tmp.Abort()
			t.Fatal(err)
		}
	}
	manifest, err := sw.Close()
	if err != nil {
		_ = tmp.Abort()
		t.Fatal(err)
	}
	snapKey, err := store.NewKey(exportstore.PurposeSnapshots, ".snap")
	if err != nil {
		_ = tmp.Abort()
		t.Fatal(err)
	}
	sizeBytes, shaHex, err := store.CommitTemp(tmp, snapKey)
	if err != nil {
		t.Fatal(err)
	}
	manifestBytes, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	colsBytes, err := json.Marshal(opts.Columns)
	if err != nil {
		t.Fatal(err)
	}

	snapObj := models.ExportObject{
		ObjectKey:    snapKey,
		Purpose:      models.ExportObjectPurposeSnapshot,
		WriteGen:     1,
		SizeBytes:    sizeBytes,
		SHA256:       shaHex,
		ChunkCount:   len(manifest.Chunks),
		ManifestJSON: string(manifestBytes),
		State:        models.ExportObjectStateActive,
		CreatedAt:    opts.AcceptedAt,
		UpdatedAt:    opts.AcceptedAt,
	}
	if err := db.Create(&snapObj).Error; err != nil {
		t.Fatal(err)
	}
	snapObjID := snapObj.ID
	job := models.ExportJob{
		Scope:                        opts.Scope,
		InitiatorID:                  opts.InitiatorID,
		Dataset:                      opts.Dataset,
		RequiredModule:               opts.RequiredMod,
		RequestID:                    opts.RequestID,
		RequestFingerprint:           "fp-" + opts.RequestID,
		AcceptedAt:                   opts.AcceptedAt,
		QueuedAt:                     opts.AcceptedAt,
		ScopeMode:                    models.ExportScopeModeMatching,
		Format:                       opts.Format,
		ProjectionVersion:            1,
		ColumnsJSON:                  string(colsBytes),
		RowCount:                     manifest.TotalRows,
		AcceptedModuleRevocationGen:  opts.ModRevGen,
		AcceptedExportsRevocationGen: opts.ExpRevGen,
		InitiatorWasRoot:             opts.WasRoot,
		ParentResourceType:           opts.ParentType,
		ParentResourceID:             opts.ParentID,
		AuthScopeKind:                opts.AuthScopeKind,
		Status:                       opts.Status,
		SnapshotObjectID:             &snapObjID,
		FileStatus:                   models.ExportFileStatusNone,
		Revision:                     1,
		CreatedAt:                    opts.AcceptedAt,
		UpdatedAt:                    opts.AcceptedAt,
	}
	if err := db.Create(&job).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&models.ExportObject{}).Where("id = ?", snapObj.ID).Update("job_id", job.ID).Error; err != nil {
		t.Fatal(err)
	}
	snapObj.JobID = &job.ID
	for _, targetID := range opts.ScopeTargets {
		if err := db.Create(&models.ExportJobScopeTarget{JobID: job.ID, TargetID: targetID}).Error; err != nil {
			t.Fatal(err)
		}
	}
	return job, snapObj
}

func countFilesInDir(t *testing.T, dir string) int {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return 0
		}
		t.Fatal(err)
	}
	count := 0
	for _, e := range entries {
		if !e.IsDir() {
			count++
		}
	}
	return count
}

func TestExportWorkerNormalLifecycleCSVAndXLSX(t *testing.T) {
	db := openExportWorkerTestDB(t)
	store := newTestExportStore(t)

	// 站点全局保留期设为 48 小时，验证发布时固化 expires_at = finished_at + 48h。
	if err := db.Create(&models.SystemQuotaSettings{
		ID:                   1,
		StorageWarnPercent:   80,
		ExportRetentionHours: 48,
	}).Error; err != nil {
		t.Fatal(err)
	}

	admin := models.User{
		Email:            "ops@example.test",
		PasswordHash:     "hash",
		Role:             models.UserRoleAdmin,
		Enabled:          true,
		AdminPermissions: models.AdminPermissions{models.AdminOrders, models.AdminExports},
	}
	otherAdmin := models.User{
		Email:            "other@example.test",
		PasswordHash:     "hash",
		Role:             models.UserRoleAdmin,
		Enabled:          true,
		AdminPermissions: models.AdminPermissions{models.AdminOrders, models.AdminExports},
	}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&otherAdmin).Error; err != nil {
		t.Fatal(err)
	}

	secretMarker := "SECRET_ROW_VALUE_DO_NOT_LEAK"
	rows := [][]exportkit.Cell{
		{exportkit.StringCell("000123"), exportkit.MoneyCentsCell(1234), exportkit.StringCell("=CMD|' /C calc'!A0")},
		{exportkit.StringCell("000456"), exportkit.MoneyCentsCell(-50), exportkit.StringCell(secretMarker)},
		{exportkit.StringCell("000789"), exportkit.MoneyCentsCell(0), exportkit.StringCell("normal")},
	}

	t0 := time.Date(2026, 7, 1, 10, 0, 0, 0, time.UTC)
	csvJob, csvSnap := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
		Scope:       models.ExportScopeAdmin,
		InitiatorID: admin.ID,
		Dataset:     models.ExportResourceAdminOrders,
		RequiredMod: models.AdminOrders,
		Format:      models.ExportFormatCSV,
		AcceptedAt:  t0,
		Rows:        rows,
	})
	xlsxJob, xlsxSnap := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
		Scope:       models.ExportScopeAdmin,
		InitiatorID: admin.ID,
		Dataset:     models.ExportResourceAdminOrders,
		RequiredMod: models.AdminOrders,
		Format:      models.ExportFormatXLSX,
		AcceptedAt:  t0,
		Rows:        rows,
	})

	finishTime := t0.Add(5 * time.Minute)
	clock := localday.NewFixedClock(finishTime)

	var callbackMu sync.Mutex
	var completedCallbacks []models.ExportJob
	var notifCallbacks []models.Notification

	worker := NewExportWorker(ExportWorkerConfig{
		DB:                  db,
		Store:               store,
		Clock:               clock,
		MaxXLSXRowsPerSheet: 2, // 3 行应切分为 2 张工作表（2 行 + 1 行）。
		OnUpdate: func(job models.ExportJob, completionNotif *models.Notification) {
			// 在回调中执行只读查询，验证 OnUpdate 不在持锁或事务内调用。
			var check models.ExportJob
			if err := db.First(&check, job.ID).Error; err != nil {
				t.Errorf("OnUpdate db query failed: %v", err)
			}
			callbackMu.Lock()
			defer callbackMu.Unlock()
			if job.Status == models.ExportStatusCompleted {
				completedCallbacks = append(completedCallbacks, job)
			}
			if completionNotif != nil {
				notifCallbacks = append(notifCallbacks, *completionNotif)
			}
		},
	})

	// 依次消费 CSV 与 XLSX 两个任务。
	for i := range 2 {
		worked, err := worker.RunOnce(t.Context())
		if err != nil {
			t.Fatalf("run %d failed: %v", i, err)
		}
		if !worked {
			t.Fatalf("run %d expected worked=true", i)
		}
	}
	worked, err := worker.RunOnce(t.Context())
	if err != nil || worked {
		t.Fatalf("third RunOnce expected (false, nil), got (%v, %v)", worked, err)
	}

	// 验证 CSV 任务与成品完整性。
	var gotCSV models.ExportJob
	if err := db.First(&gotCSV, csvJob.ID).Error; err != nil {
		t.Fatal(err)
	}
	if gotCSV.Status != models.ExportStatusCompleted || gotCSV.FileStatus != models.ExportFileStatusReady {
		t.Fatalf("unexpected csv job state: %+v", gotCSV)
	}
	if gotCSV.WrittenRows != 3 || gotCSV.RetentionHours != 48 {
		t.Fatalf("unexpected csv written_rows/retention: written=%d retention=%d", gotCSV.WrittenRows, gotCSV.RetentionHours)
	}
	if gotCSV.FinishedAt == nil || !gotCSV.FinishedAt.UTC().Equal(finishTime) {
		t.Fatalf("csv finished_at=%v want=%v", gotCSV.FinishedAt, finishTime)
	}
	wantExpires := finishTime.Add(48 * time.Hour)
	if gotCSV.ExpiresAt == nil || !gotCSV.ExpiresAt.UTC().Equal(wantExpires) {
		t.Fatalf("csv expires_at=%v want=%v", gotCSV.ExpiresAt, wantExpires)
	}
	if gotCSV.ArtifactObjectID == nil || *gotCSV.ArtifactObjectID == 0 || gotCSV.CompletionNotifiedAt == nil {
		t.Fatalf("csv artifact or notification timestamp missing: %+v", gotCSV)
	}

	var csvArtObj models.ExportObject
	if err := db.First(&csvArtObj, *gotCSV.ArtifactObjectID).Error; err != nil {
		t.Fatal(err)
	}
	fCSV, sizeCSV, err := store.Open(csvArtObj.ObjectKey)
	if err != nil {
		t.Fatal(err)
	}
	csvBytes, err := io.ReadAll(fCSV)
	_ = fCSV.Close()
	if err != nil {
		t.Fatal(err)
	}
	sumCSV := sha256.Sum256(csvBytes)
	if hex.EncodeToString(sumCSV[:]) != gotCSV.ArtifactSHA256 || sizeCSV != gotCSV.ArtifactSizeBytes {
		t.Fatalf("csv sha256/size mismatch: sha=%s want=%s size=%d want=%d",
			hex.EncodeToString(sumCSV[:]), gotCSV.ArtifactSHA256, sizeCSV, gotCSV.ArtifactSizeBytes)
	}
	// 验证 CSV UTF-8 BOM、公式前缀转义与前导零保留。
	if !bytes.HasPrefix(csvBytes, []byte{0xEF, 0xBB, 0xBF}) {
		t.Fatal("expected UTF-8 BOM in CSV output")
	}
	parsedCSV, err := csv.NewReader(bytes.NewReader(bytes.TrimPrefix(csvBytes, []byte{0xEF, 0xBB, 0xBF}))).ReadAll()
	if err != nil {
		t.Fatal(err)
	}
	if len(parsedCSV) != 4 || parsedCSV[1][0] != "000123" || parsedCSV[1][1] != "12.34" || parsedCSV[1][2] != "'=CMD|' /C calc'!A0" {
		t.Fatalf("unexpected CSV content: %+v", parsedCSV)
	}

	// 验证 XLSX 任务、SHA-256 与 2 张分表。
	var gotXLSX models.ExportJob
	if err := db.First(&gotXLSX, xlsxJob.ID).Error; err != nil {
		t.Fatal(err)
	}
	if gotXLSX.Status != models.ExportStatusCompleted || gotXLSX.FileStatus != models.ExportFileStatusReady || gotXLSX.ArtifactObjectID == nil {
		t.Fatalf("unexpected xlsx job state: %+v", gotXLSX)
	}
	var xlsxArtObj models.ExportObject
	if err := db.First(&xlsxArtObj, *gotXLSX.ArtifactObjectID).Error; err != nil {
		t.Fatal(err)
	}
	fXLSX, sizeXLSX, err := store.Open(xlsxArtObj.ObjectKey)
	if err != nil {
		t.Fatal(err)
	}
	xlsxBytes, err := io.ReadAll(fXLSX)
	_ = fXLSX.Close()
	if err != nil {
		t.Fatal(err)
	}
	sumXLSX := sha256.Sum256(xlsxBytes)
	if hex.EncodeToString(sumXLSX[:]) != gotXLSX.ArtifactSHA256 || sizeXLSX != gotXLSX.ArtifactSizeBytes {
		t.Fatalf("xlsx sha256/size mismatch")
	}
	zr, err := zip.NewReader(bytes.NewReader(xlsxBytes), int64(len(xlsxBytes)))
	if err != nil {
		t.Fatalf("open xlsx zip: %v", err)
	}
	hasSheet1, hasSheet2 := false, false
	for _, entry := range zr.File {
		if entry.Name == "xl/worksheets/sheet1.xml" {
			hasSheet1 = true
		}
		if entry.Name == "xl/worksheets/sheet2.xml" {
			hasSheet2 = true
		}
	}
	if !hasSheet1 || !hasSheet2 {
		t.Fatalf("expected 2 sheets in split xlsx workbook, got sheet1=%v sheet2=%v", hasSheet1, hasSheet2)
	}

	// 验证原快照对象均已标为 pending_delete。
	for _, snapID := range []uint{csvSnap.ID, xlsxSnap.ID} {
		var snap models.ExportObject
		if err := db.First(&snap, snapID).Error; err != nil {
			t.Fatal(err)
		}
		if snap.State != models.ExportObjectStatePendingDelete || snap.DeleteAfter == nil {
			t.Fatalf("snapshot %d should be pending_delete, got state=%s delete_after=%v", snapID, snap.State, snap.DeleteAfter)
		}
	}

	// 验证仅向发起人各写入 1 条安全 EXPORT_COMPLETED 通知，且不含行内容/对象路径/凭据。
	var notifs []models.Notification
	if err := db.Order("id asc").Find(&notifs).Error; err != nil {
		t.Fatal(err)
	}
	if len(notifs) != 2 {
		t.Fatalf("expected 2 completion notifications, got %d", len(notifs))
	}
	wantRefs := []string{
		FormatExportTaskRef(models.ExportScopeAdmin, csvJob.ID),
		FormatExportTaskRef(models.ExportScopeAdmin, xlsxJob.ID),
	}
	for i, n := range notifs {
		if n.UserID == nil || *n.UserID != admin.ID {
			t.Fatalf("notif %d sent to wrong user: %v", i, n.UserID)
		}
		if n.Type != ExportNotificationTypeCompleted || n.Read {
			t.Fatalf("notif %d unexpected type/read: %+v", i, n)
		}
		if !strings.Contains(n.Message, wantRefs[i]) {
			t.Fatalf("notif %d message %q missing task ref %q", i, n.Message, wantRefs[i])
		}
		for _, forbidden := range []string{secretMarker, csvArtObj.ObjectKey, xlsxArtObj.ObjectKey, store.Root, "=CMD"} {
			if strings.Contains(n.Message, forbidden) {
				t.Fatalf("notif %d leaked sensitive token %q in %q", i, forbidden, n.Message)
			}
		}
	}

	// 确认其他管理员没有任何通知。
	var otherNotifCount int64
	if err := db.Model(&models.Notification{}).Where("user_id = ?", otherAdmin.ID).Count(&otherNotifCount).Error; err != nil {
		t.Fatal(err)
	}
	if otherNotifCount != 0 {
		t.Fatalf("expected 0 notifications for other admin, got %d", otherNotifCount)
	}

	callbackMu.Lock()
	defer callbackMu.Unlock()
	if len(completedCallbacks) != 2 || len(notifCallbacks) != 2 {
		t.Fatalf("expected 2 completed callbacks & 2 notif callbacks, got %d / %d", len(completedCallbacks), len(notifCallbacks))
	}
}

func TestExportRecoverExpiredJobsPreservesQueueRequeuesClaimedAndInterruptsRunning(t *testing.T) {
	db := openExportWorkerTestDB(t)
	store := newTestExportStore(t)

	admin := models.User{
		Email:            "recover@example.test",
		PasswordHash:     "hash",
		Role:             models.UserRoleAdmin,
		Enabled:          true,
		AdminPermissions: models.AdminPermissions{models.AdminOrders, models.AdminExports},
	}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}

	t0 := time.Date(2026, 7, 2, 10, 0, 0, 0, time.UTC)
	expiredLease := t0.Add(-5 * time.Minute)
	activeLease := t0.Add(5 * time.Minute)
	sampleRows := [][]exportkit.Cell{{exportkit.StringCell("ORD-1"), exportkit.MoneyCentsCell(100), exportkit.StringCell("ok")}}

	// 1) queued 任务：绝不触碰。
	queuedJob, queuedSnap := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
		InitiatorID: admin.ID, Status: models.ExportStatusQueued, AcceptedAt: t0.Add(-time.Hour), Rows: sampleRows,
	})
	// 2) waiting_worker 任务：绝不触碰。
	waitingJob, waitingSnap := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
		InitiatorID: admin.ID, Status: models.ExportStatusWaitingWorker, AcceptedAt: t0.Add(-time.Hour), Rows: sampleRows,
	})
	// 3) claimed + generation_started=false + 租约过期：应安全回队 queued 且保留原快照。
	claimedJob, claimedSnap := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
		InitiatorID: admin.ID, Status: models.ExportStatusClaimed, AcceptedAt: t0.Add(-time.Hour), Rows: sampleRows,
	})
	if err := db.Model(&models.ExportJob{}).Where("id = ?", claimedJob.ID).Updates(map[string]any{
		"lease_owner":        "dead-worker-1",
		"lease_fence":        2,
		"lease_expires_at":   expiredLease,
		"generation_started": false,
	}).Error; err != nil {
		t.Fatal(err)
	}
	// 4) running + generation_started=true + 租约过期：终态 interrupted，绝不续跑，快照标 pending_delete。
	runningExpiredJob, runningExpiredSnap := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
		InitiatorID: admin.ID, Status: models.ExportStatusRunning, AcceptedAt: t0.Add(-time.Hour), Rows: sampleRows,
	})
	if err := db.Model(&models.ExportJob{}).Where("id = ?", runningExpiredJob.ID).Updates(map[string]any{
		"lease_owner":        "dead-worker-2",
		"lease_fence":        3,
		"lease_expires_at":   expiredLease,
		"generation_started": true,
		"started_at":         t0.Add(-10 * time.Minute),
	}).Error; err != nil {
		t.Fatal(err)
	}
	// 5) running + stop_requested=true + 租约过期：终态 stopped，快照标 pending_delete。
	stoppedExpiredJob, stoppedExpiredSnap := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
		InitiatorID: admin.ID, Status: models.ExportStatusRunning, AcceptedAt: t0.Add(-time.Hour), Rows: sampleRows,
	})
	if err := db.Model(&models.ExportJob{}).Where("id = ?", stoppedExpiredJob.ID).Updates(map[string]any{
		"lease_owner":        "dead-worker-3",
		"lease_fence":        4,
		"lease_expires_at":   expiredLease,
		"generation_started": true,
		"stop_requested":     true,
	}).Error; err != nil {
		t.Fatal(err)
	}
	// 6) running + 租约未过期：绝不触碰。
	runningLiveJob, _ := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
		InitiatorID: admin.ID, Status: models.ExportStatusRunning, AcceptedAt: t0.Add(-time.Hour), Rows: sampleRows,
	})
	if err := db.Model(&models.ExportJob{}).Where("id = ?", runningLiveJob.ID).Updates(map[string]any{
		"lease_owner":        "live-worker",
		"lease_fence":        5,
		"lease_expires_at":   activeLease,
		"generation_started": true,
	}).Error; err != nil {
		t.Fatal(err)
	}

	recovered, err := RecoverExpiredExportJobs(db, t0)
	if err != nil {
		t.Fatal(err)
	}
	if recovered != 3 {
		t.Fatalf("expected 3 recovered jobs (claimed + running_expired + stopped_expired), got %d", recovered)
	}

	// queued 与 waiting_worker 必须原封不动。
	var gotQueued, gotWaiting models.ExportJob
	_ = db.First(&gotQueued, queuedJob.ID)
	_ = db.First(&gotWaiting, waitingJob.ID)
	if gotQueued.Status != models.ExportStatusQueued || gotQueued.Revision != 1 {
		t.Fatalf("queued job was modified: %+v", gotQueued)
	}
	if gotWaiting.Status != models.ExportStatusWaitingWorker || gotWaiting.Revision != 1 {
		t.Fatalf("waiting_worker job was modified: %+v", gotWaiting)
	}
	var gotQueuedSnap, gotWaitingSnap models.ExportObject
	_ = db.First(&gotQueuedSnap, queuedSnap.ID)
	_ = db.First(&gotWaitingSnap, waitingSnap.ID)
	if gotQueuedSnap.State != models.ExportObjectStateActive || gotWaitingSnap.State != models.ExportObjectStateActive {
		t.Fatalf("queued/waiting snapshots should stay active")
	}

	// claimed(generation_started=false) 安全回队 queued，快照仍 active。
	var gotClaimed models.ExportJob
	_ = db.First(&gotClaimed, claimedJob.ID)
	if gotClaimed.Status != models.ExportStatusQueued || gotClaimed.LeaseOwner != "" || gotClaimed.LeaseExpiresAt != nil || gotClaimed.LeaseFence != 3 {
		t.Fatalf("claimed job not requeued properly: %+v", gotClaimed)
	}
	var gotClaimedSnap models.ExportObject
	_ = db.First(&gotClaimedSnap, claimedSnap.ID)
	if gotClaimedSnap.State != models.ExportObjectStateActive {
		t.Fatalf("requeued claimed job snapshot should stay active, got %s", gotClaimedSnap.State)
	}

	// running(generation_started=true) 变为终态 interrupted，快照标 pending_delete。
	var gotInterrupted models.ExportJob
	_ = db.First(&gotInterrupted, runningExpiredJob.ID)
	if gotInterrupted.Status != models.ExportStatusInterrupted ||
		gotInterrupted.ReasonCode != models.ExportReasonGenerationInterrupted ||
		gotInterrupted.FileStatus != models.ExportFileStatusUnavailable ||
		gotInterrupted.FinishedAt == nil ||
		gotInterrupted.LeaseOwner != "" ||
		gotInterrupted.LeaseExpiresAt != nil {
		t.Fatalf("running expired job not marked interrupted properly: %+v", gotInterrupted)
	}
	var gotInterruptedSnap models.ExportObject
	_ = db.First(&gotInterruptedSnap, runningExpiredSnap.ID)
	if gotInterruptedSnap.State != models.ExportObjectStatePendingDelete {
		t.Fatalf("interrupted job snapshot should be pending_delete, got %s", gotInterruptedSnap.State)
	}

	// running + stop_requested 变为 stopped，快照标 pending_delete。
	var gotStopped models.ExportJob
	_ = db.First(&gotStopped, stoppedExpiredJob.ID)
	if gotStopped.Status != models.ExportStatusStopped || gotStopped.FileStatus != models.ExportFileStatusUnavailable || gotStopped.FinishedAt == nil {
		t.Fatalf("stopped expired job unexpected state: %+v", gotStopped)
	}
	var gotStoppedSnap models.ExportObject
	_ = db.First(&gotStoppedSnap, stoppedExpiredSnap.ID)
	if gotStoppedSnap.State != models.ExportObjectStatePendingDelete {
		t.Fatalf("stopped job snapshot should be pending_delete, got %s", gotStoppedSnap.State)
	}

	// 活跃租约任务丝毫未动。
	var gotLive models.ExportJob
	_ = db.First(&gotLive, runningLiveJob.ID)
	if gotLive.Status != models.ExportStatusRunning || gotLive.LeaseOwner != "live-worker" || gotLive.LeaseFence != 5 {
		t.Fatalf("live running job was touched: %+v", gotLive)
	}

	// 随后执行 Worker：queuedJob、waitingJob 与回队的 claimedJob 全部成功完成，而 interrupted 绝不续跑！
	worker := NewExportWorker(ExportWorkerConfig{
		DB:    db,
		Store: store,
		Clock: localday.NewFixedClock(t0.Add(time.Minute)),
	})
	completedCount := 0
	for range 5 {
		worked, runErr := worker.RunOnce(t.Context())
		if runErr != nil {
			t.Fatal(runErr)
		}
		if !worked {
			break
		}
		completedCount++
	}
	if completedCount != 3 {
		t.Fatalf("expected exactly 3 jobs completed (queued + waiting + requeued claimed), got %d", completedCount)
	}
	_ = db.First(&gotClaimed, claimedJob.ID)
	if gotClaimed.Status != models.ExportStatusCompleted || gotClaimed.FileStatus != models.ExportFileStatusReady {
		t.Fatalf("requeued claimed job should complete cleanly, got %+v", gotClaimed)
	}
	_ = db.First(&gotInterrupted, runningExpiredJob.ID)
	if gotInterrupted.Status != models.ExportStatusInterrupted || gotInterrupted.ArtifactObjectID != nil {
		t.Fatalf("interrupted job must never resume: %+v", gotInterrupted)
	}
}

func TestExportWorkerSnapshotCorruptedAndMissingFailClosed(t *testing.T) {
	db := openExportWorkerTestDB(t)
	store := newTestExportStore(t)

	admin := models.User{
		Email:            "corrupt@example.test",
		PasswordHash:     "hash",
		Role:             models.UserRoleAdmin,
		Enabled:          true,
		AdminPermissions: models.AdminPermissions{models.AdminOrders, models.AdminExports},
	}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}

	t0 := time.Date(2026, 7, 3, 10, 0, 0, 0, time.UTC)
	rows := [][]exportkit.Cell{
		{exportkit.StringCell("ORD-1"), exportkit.MoneyCentsCell(100), exportkit.StringCell("alpha")},
		{exportkit.StringCell("ORD-2"), exportkit.MoneyCentsCell(200), exportkit.StringCell("beta")},
	}

	// 场景 A：篡改快照 1 字节。
	tamperedJob, tamperedSnap := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
		InitiatorID: admin.ID,
		Format:      models.ExportFormatCSV,
		AcceptedAt:  t0,
		Rows:        rows,
	})
	snapDiskPath := filepath.Join(store.Root, filepath.FromSlash(tamperedSnap.ObjectKey))
	rawSnap, err := os.ReadFile(snapDiskPath)
	if err != nil {
		t.Fatal(err)
	}
	rawSnap[len(rawSnap)-1] ^= 0xFF
	if err := os.WriteFile(snapDiskPath, rawSnap, 0o600); err != nil {
		t.Fatal(err)
	}

	// 场景 B：物理快照文件缺失。
	missingJob, missingSnap := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
		InitiatorID: admin.ID,
		Format:      models.ExportFormatXLSX,
		AcceptedAt:  t0,
		Rows:        rows,
	})
	if err := store.Delete(missingSnap.ObjectKey); err != nil {
		t.Fatal(err)
	}

	worker := NewExportWorker(ExportWorkerConfig{
		DB:    db,
		Store: store,
		Clock: localday.NewFixedClock(t0.Add(time.Minute)),
	})

	for i := range 2 {
		worked, runErr := worker.RunOnce(t.Context())
		if runErr != nil || !worked {
			t.Fatalf("run %d expected (true, nil), got (%v, %v)", i, worked, runErr)
		}
	}

	for _, tc := range []struct {
		name   string
		jobID  uint
		snapID uint
	}{
		{"tampered", tamperedJob.ID, tamperedSnap.ID},
		{"missing", missingJob.ID, missingSnap.ID},
	} {
		var gotJob models.ExportJob
		if err := db.First(&gotJob, tc.jobID).Error; err != nil {
			t.Fatal(err)
		}
		if gotJob.Status != models.ExportStatusFailed ||
			gotJob.ReasonCode != models.ExportReasonSnapshotCorrupted ||
			gotJob.FileStatus != models.ExportFileStatusUnavailable ||
			gotJob.FinishedAt == nil ||
			gotJob.ArtifactObjectID != nil {
			t.Fatalf("%s: unexpected job state: %+v", tc.name, gotJob)
		}
		var gotSnap models.ExportObject
		if err := db.First(&gotSnap, tc.snapID).Error; err != nil {
			t.Fatal(err)
		}
		if gotSnap.State != models.ExportObjectStatePendingDelete {
			t.Fatalf("%s: expected snapshot pending_delete, got %s", tc.name, gotSnap.State)
		}
	}

	// 确认未遗留任何成品或临时文件。
	if n := countFilesInDir(t, filepath.Join(store.Root, exportstore.PurposeArtifacts)); n != 0 {
		t.Fatalf("expected 0 files in artifacts dir after snapshot failure, got %d", n)
	}
}

func TestExportWorkerPublishAuthzRacesDeleteUnreferencedArtifact(t *testing.T) {
	t0 := time.Date(2026, 7, 4, 10, 0, 0, 0, time.UTC)
	sampleRows := [][]exportkit.Cell{
		{exportkit.StringCell("ROW-1"), exportkit.MoneyCentsCell(500), exportkit.StringCell("val")},
	}

	t.Run("concurrent_revoke_before_publish", func(t *testing.T) {
		db := openExportWorkerTestDB(t)
		store := newTestExportStore(t)
		admin := models.User{
			Email:            "rev1@example.test",
			PasswordHash:     "hash",
			Role:             models.UserRoleAdmin,
			Enabled:          true,
			AdminPermissions: models.AdminPermissions{models.AdminOrders, models.AdminExports},
		}
		if err := db.Create(&admin).Error; err != nil {
			t.Fatal(err)
		}
		job, snap := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
			InitiatorID: admin.ID, Dataset: models.ExportResourceAdminOrders, RequiredMod: models.AdminOrders, AcceptedAt: t0, Rows: sampleRows,
		})

		worker := NewExportWorker(ExportWorkerConfig{DB: db, Store: store, Clock: localday.NewFixedClock(t0.Add(time.Minute))})
		worker.beforePublishHook = func(j models.ExportJob) {
			// 在成品落盘后、发布事务前并发撤销 orders 权限。
			if err := db.Transaction(func(tx *gorm.DB) error {
				if err := tx.Model(&models.User{}).Where("id = ?", admin.ID).
					Select("admin_permissions").
					Updates(&models.User{AdminPermissions: models.AdminPermissions{models.AdminUsers, models.AdminExports}}).Error; err != nil {
					return err
				}
				_, err := RevokeAdminExportsForRemovedPermsTx(tx, admin.ID, []string{models.AdminOrders}, t0.Add(30*time.Second))
				return err
			}); err != nil {
				t.Errorf("concurrent revoke failed: %v", err)
			}
		}

		worked, err := worker.RunOnce(t.Context())
		if err != nil || !worked {
			t.Fatalf("RunOnce got (%v, %v)", worked, err)
		}

		var got models.ExportJob
		_ = db.First(&got, job.ID)
		if got.Status != models.ExportStatusStopped || got.FileStatus != models.ExportFileStatusRevoked || got.ReasonCode != models.ExportReasonPermissionRevoked || got.ArtifactObjectID != nil {
			t.Fatalf("expected stopped+revoked without artifact, got %+v", got)
		}
		var gotSnap models.ExportObject
		_ = db.First(&gotSnap, snap.ID)
		if gotSnap.State != models.ExportObjectStatePendingDelete {
			t.Fatalf("expected snapshot pending_delete, got %s", gotSnap.State)
		}
		assertNoArtifactLeakOrNotif(t, db, store)
	})

	t.Run("revoke_and_regrant_gen_increment_does_not_revive_old_job", func(t *testing.T) {
		db := openExportWorkerTestDB(t)
		store := newTestExportStore(t)
		admin := models.User{
			Email:            "regrant@example.test",
			PasswordHash:     "hash",
			Role:             models.UserRoleAdmin,
			Enabled:          true,
			AdminPermissions: models.AdminPermissions{models.AdminOrders, models.AdminExports},
		}
		if err := db.Create(&admin).Error; err != nil {
			t.Fatal(err)
		}
		job, snap := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
			InitiatorID: admin.ID, Dataset: models.ExportResourceAdminOrders, RequiredMod: models.AdminOrders, AcceptedAt: t0, Rows: sampleRows, ModRevGen: 0, ExpRevGen: 0,
		})

		worker := NewExportWorker(ExportWorkerConfig{DB: db, Store: store, Clock: localday.NewFixedClock(t0.Add(time.Minute))})
		worker.beforePublishHook = func(j models.ExportJob) {
			// 模拟快速撤销再重新授予同一权限（当前权限仍持有，但 revocation_gen 已递增为 1）。
			if err := db.Create(&models.UserPermissionRevocation{
				UserID:        admin.ID,
				Permission:    models.AdminOrders,
				RevocationGen: 1,
				RevokedAt:     t0.Add(20 * time.Second),
				UpdatedAt:     t0.Add(20 * time.Second),
			}).Error; err != nil {
				t.Errorf("insert revocation gen failed: %v", err)
			}
		}

		worked, err := worker.RunOnce(t.Context())
		if err != nil || !worked {
			t.Fatalf("RunOnce got (%v, %v)", worked, err)
		}

		var got models.ExportJob
		_ = db.First(&got, job.ID)
		if got.Status != models.ExportStatusStopped || got.FileStatus != models.ExportFileStatusRevoked || got.ReasonCode != models.ExportReasonPermissionRevoked || got.ArtifactObjectID != nil {
			t.Fatalf("revoked+regranted job must be rejected, got %+v", got)
		}
		var gotSnap models.ExportObject
		_ = db.First(&gotSnap, snap.ID)
		if gotSnap.State != models.ExportObjectStatePendingDelete {
			t.Fatalf("expected snapshot pending_delete, got %s", gotSnap.State)
		}
		assertNoArtifactLeakOrNotif(t, db, store)
	})

	t.Run("non_root_admin_users_target_escalated_rejects_whole_file", func(t *testing.T) {
		db := openExportWorkerTestDB(t)
		store := newTestExportStore(t)
		admin := models.User{
			Email:            "useradmin@example.test",
			PasswordHash:     "hash",
			Role:             models.UserRoleAdmin,
			Enabled:          true,
			AdminPermissions: models.AdminPermissions{models.AdminUsers, models.AdminExports},
		}
		target1 := models.User{Email: "u1@example.test", PasswordHash: "hash", Role: models.UserRoleUser, Enabled: true}
		target2 := models.User{Email: "u2@example.test", PasswordHash: "hash", Role: models.UserRoleUser, Enabled: true}
		if err := db.Create(&admin).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&target1).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&target2).Error; err != nil {
			t.Fatal(err)
		}

		job, snap := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
			Scope:         models.ExportScopeAdmin,
			InitiatorID:   admin.ID,
			Dataset:       models.ExportResourceAdminUsers,
			RequiredMod:   models.AdminUsers,
			AuthScopeKind: models.ExportAuthScopeNonRootUsers,
			ScopeTargets:  []uint{target1.ID, target2.ID},
			AcceptedAt:    t0,
			Rows:          sampleRows,
		})

		worker := NewExportWorker(ExportWorkerConfig{DB: db, Store: store, Clock: localday.NewFixedClock(t0.Add(time.Minute))})
		worker.beforePublishHook = func(j models.ExportJob) {
			// 目标用户 target2 在发布前升为管理员，导致非 Root 管理员无法再证明全部行列授权。
			if err := db.Model(&models.User{}).Where("id = ?", target2.ID).Update("role", models.UserRoleAdmin).Error; err != nil {
				t.Errorf("escalate target failed: %v", err)
			}
		}

		worked, err := worker.RunOnce(t.Context())
		if err != nil || !worked {
			t.Fatalf("RunOnce got (%v, %v)", worked, err)
		}

		var got models.ExportJob
		_ = db.First(&got, job.ID)
		if got.Status != models.ExportStatusStopped || got.FileStatus != models.ExportFileStatusRevoked || got.ReasonCode != models.ExportReasonScopeRevoked || got.ArtifactObjectID != nil {
			t.Fatalf("escalated target must reject whole file with EXPORT_SCOPE_REVOKED, got %+v", got)
		}
		var gotSnap models.ExportObject
		_ = db.First(&gotSnap, snap.ID)
		if gotSnap.State != models.ExportObjectStatePendingDelete {
			t.Fatalf("expected snapshot pending_delete, got %s", gotSnap.State)
		}
		var targetCount int64
		_ = db.Model(&models.ExportJobScopeTarget{}).Where("job_id = ?", job.ID).Count(&targetCount)
		if targetCount != 0 {
			t.Fatalf("expected scope targets cleaned up after rejection, got %d", targetCount)
		}
		assertNoArtifactLeakOrNotif(t, db, store)
	})

	t.Run("app_batch_results_parent_deleted_rejects_whole_file", func(t *testing.T) {
		db := openExportWorkerTestDB(t)
		store := newTestExportStore(t)
		owner := models.User{Email: "member@example.test", PasswordHash: "hash", Role: models.UserRoleUser, Enabled: true}
		if err := db.Create(&owner).Error; err != nil {
			t.Fatal(err)
		}
		batchTask := models.BatchTask{OwnerID: owner.ID, Name: "batch-1", Mode: "code", Status: "completed"}
		if err := db.Create(&batchTask).Error; err != nil {
			t.Fatal(err)
		}
		parentID := batchTask.ID
		job, snap := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
			Scope:         models.ExportScopeApp,
			InitiatorID:   owner.ID,
			Dataset:       models.ExportResourceAppBatchResults,
			AuthScopeKind: models.ExportAuthScopeBatchTask,
			ParentType:    models.ExportParentBatchTask,
			ParentID:      &parentID,
			AcceptedAt:    t0,
			Rows:          sampleRows,
		})

		worker := NewExportWorker(ExportWorkerConfig{DB: db, Store: store, Clock: localday.NewFixedClock(t0.Add(time.Minute))})
		worker.beforePublishHook = func(j models.ExportJob) {
			if err := db.Delete(&models.BatchTask{}, batchTask.ID).Error; err != nil {
				t.Errorf("delete parent batch task failed: %v", err)
			}
		}

		worked, err := worker.RunOnce(t.Context())
		if err != nil || !worked {
			t.Fatalf("RunOnce got (%v, %v)", worked, err)
		}

		var got models.ExportJob
		_ = db.First(&got, job.ID)
		if got.Status != models.ExportStatusStopped || got.FileStatus != models.ExportFileStatusRevoked || got.ReasonCode != models.ExportReasonParentDeleted || got.ArtifactObjectID != nil {
			t.Fatalf("deleted parent batch task must reject with EXPORT_PARENT_DELETED, got %+v", got)
		}
		var gotSnap models.ExportObject
		_ = db.First(&gotSnap, snap.ID)
		if gotSnap.State != models.ExportObjectStatePendingDelete {
			t.Fatalf("expected snapshot pending_delete, got %s", gotSnap.State)
		}
		assertNoArtifactLeakOrNotif(t, db, store)
	})
}

func assertNoArtifactLeakOrNotif(t *testing.T, db *gorm.DB, store *exportstore.Store) {
	t.Helper()
	var artifactRows int64
	if err := db.Model(&models.ExportObject{}).Where("purpose = ?", models.ExportObjectPurposeArtifact).Count(&artifactRows).Error; err != nil {
		t.Fatal(err)
	}
	if artifactRows != 0 {
		t.Fatalf("expected 0 artifact ExportObject rows, got %d", artifactRows)
	}
	if n := countFilesInDir(t, filepath.Join(store.Root, exportstore.PurposeArtifacts)); n != 0 {
		t.Fatalf("expected 0 physical files in artifacts dir, got %d", n)
	}
	var notifCount int64
	if err := db.Model(&models.Notification{}).Count(&notifCount).Error; err != nil {
		t.Fatal(err)
	}
	if notifCount != 0 {
		t.Fatalf("expected 0 completion notifications for rejected export, got %d", notifCount)
	}
}

func TestExportExpiryAndObjectGCCleanup(t *testing.T) {
	db := openExportWorkerTestDB(t)
	store := newTestExportStore(t)

	admin := models.User{
		Email:            "gc@example.test",
		PasswordHash:     "hash",
		Role:             models.UserRoleAdmin,
		Enabled:          true,
		AdminPermissions: models.AdminPermissions{models.AdminUsers, models.AdminExports},
	}
	target := models.User{Email: "normal@example.test", PasswordHash: "hash", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&target).Error; err != nil {
		t.Fatal(err)
	}

	t0 := time.Date(2026, 7, 5, 10, 0, 0, 0, time.UTC)
	sampleRows := [][]exportkit.Cell{
		{exportkit.StringCell("U-1"), exportkit.MoneyCentsCell(0), exportkit.StringCell("ok")},
	}

	// 1) 创建并完成两个任务：一个即将过期，一个尚未过期。
	expJob, expSnap := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
		Scope:         models.ExportScopeAdmin,
		InitiatorID:   admin.ID,
		Dataset:       models.ExportResourceAdminUsers,
		RequiredMod:   models.AdminUsers,
		AuthScopeKind: models.ExportAuthScopeNonRootUsers,
		ScopeTargets:  []uint{target.ID},
		AcceptedAt:    t0,
		Rows:          sampleRows,
	})
	freshJob, _ := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
		Scope:         models.ExportScopeAdmin,
		InitiatorID:   admin.ID,
		Dataset:       models.ExportResourceAdminUsers,
		RequiredMod:   models.AdminUsers,
		AuthScopeKind: models.ExportAuthScopeNonRootUsers,
		ScopeTargets:  []uint{target.ID},
		AcceptedAt:    t0,
		Rows:          sampleRows,
	})
	// 2) 仍在排队中的任务：其快照即使误标 pending_delete 也必须在 GC 中受到保护。
	queuedJob, queuedSnap := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
		Scope:       models.ExportScopeAdmin,
		InitiatorID: admin.ID,
		Dataset:     models.ExportResourceAdminOrders,
		RequiredMod: models.AdminOrders,
		Status:      models.ExportStatusQueued,
		AcceptedAt:  t0,
		Rows:        sampleRows,
	})

	worker := NewExportWorker(ExportWorkerConfig{DB: db, Store: store, Clock: localday.NewFixedClock(t0.Add(time.Minute))})
	// 仅执行前 2 个任务，留 queuedJob 保持 queued。
	for range 2 {
		worked, err := worker.RunOnce(t.Context())
		if err != nil || !worked {
			t.Fatalf("worker RunOnce failed: worked=%v err=%v", worked, err)
		}
	}

	// 将 freshJob 的到期时间延后到 +48h，确保 t0+25h 时只有 expJob 过期。
	if err := db.Model(&models.ExportJob{}).Where("id = ?", freshJob.ID).
		Update("expires_at", t0.Add(48*time.Hour)).Error; err != nil {
		t.Fatal(err)
	}
	// 故意将仍在排队的 queuedSnap 标为 pending_delete，验证 GC 引用保护不会删除它。
	if err := db.Model(&models.ExportObject{}).Where("id = ?", queuedSnap.ID).
		Updates(map[string]any{"state": models.ExportObjectStatePendingDelete, "delete_after": t0}).Error; err != nil {
		t.Fatal(err)
	}

	// 在磁盘放入两个孤儿文件：一个超宽限期（应删），一个刚创建未满宽限期（应保留）。
	gcNow := t0.Add(25 * time.Hour)
	oldOrphanPath := filepath.Join(store.Root, exportstore.PurposeArtifacts, ".tmp-old-orphan")
	freshOrphanPath := filepath.Join(store.Root, exportstore.PurposeSnapshots, ".tmp-fresh-orphan")
	if err := os.WriteFile(oldOrphanPath, []byte("old-orphan"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(freshOrphanPath, []byte("fresh-orphan"), 0o600); err != nil {
		t.Fatal(err)
	}
	oldMod := gcNow.Add(-2 * time.Hour)
	freshMod := gcNow.Add(-10 * time.Minute)
	if err := os.Chtimes(oldOrphanPath, oldMod, oldMod); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(freshOrphanPath, freshMod, freshMod); err != nil {
		t.Fatal(err)
	}

	// 1) 运行过期清理：expJob 转 file_status=expired 但 status 保持 completed。
	expiredCount, err := RunExpiredExportCleanup(db, gcNow)
	if err != nil {
		t.Fatal(err)
	}
	if expiredCount != 1 {
		t.Fatalf("expected 1 expired export job, got %d", expiredCount)
	}

	var gotExp, gotFresh models.ExportJob
	_ = db.First(&gotExp, expJob.ID)
	_ = db.First(&gotFresh, freshJob.ID)
	if gotExp.Status != models.ExportStatusCompleted || gotExp.FileStatus != models.ExportFileStatusExpired || gotExp.ReasonCode != models.ExportReasonFileExpired {
		t.Fatalf("expired job must keep status=completed and file_status=expired, got %+v", gotExp)
	}
	if gotFresh.Status != models.ExportStatusCompleted || gotFresh.FileStatus != models.ExportFileStatusReady {
		t.Fatalf("fresh job must remain ready, got %+v", gotFresh)
	}
	// expJob 的 scope targets 已清理，freshJob 的 scope targets 仍保留。
	var expTargets, freshTargets int64
	_ = db.Model(&models.ExportJobScopeTarget{}).Where("job_id = ?", expJob.ID).Count(&expTargets)
	_ = db.Model(&models.ExportJobScopeTarget{}).Where("job_id = ?", freshJob.ID).Count(&freshTargets)
	if expTargets != 0 || freshTargets != 1 {
		t.Fatalf("unexpected scope targets after expiry: exp=%d fresh=%d", expTargets, freshTargets)
	}

	// 2) 运行两阶段对象 GC。
	deleted, err := RunExportObjectGCCleanup(db, store, gcNow, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	// 应删除：expJob 的快照、freshJob 的快照、expJob 的过期成品、oldOrphanPath 共 4 个物理对象。
	if deleted != 4 {
		t.Fatalf("expected 4 deleted objects (2 snapshots + 1 expired artifact + 1 old orphan), got %d", deleted)
	}

	// expJob 成品对象与快照对象在 DB 均已转为 deleted，物理文件消失。
	var expArtObj, expSnapObj models.ExportObject
	_ = db.First(&expArtObj, *gotExp.ArtifactObjectID)
	_ = db.First(&expSnapObj, expSnap.ID)
	if expArtObj.State != models.ExportObjectStateDeleted || expSnapObj.State != models.ExportObjectStateDeleted {
		t.Fatalf("expected deleted state, got art=%s snap=%s", expArtObj.State, expSnapObj.State)
	}
	if _, err := store.Stat(expArtObj.ObjectKey); !os.IsNotExist(err) {
		t.Fatalf("expected expired artifact file removed, stat err=%v", err)
	}

	// freshJob 的可下载成品与排队中 queuedJob 的快照必须完好保留。
	var freshArtObj, queuedSnapObj models.ExportObject
	_ = db.First(&freshArtObj, *gotFresh.ArtifactObjectID)
	_ = db.First(&queuedSnapObj, queuedSnap.ID)
	if _, err := store.Stat(freshArtObj.ObjectKey); err != nil {
		t.Fatalf("fresh ready artifact must be preserved: %v", err)
	}
	if _, err := store.Stat(queuedSnapObj.ObjectKey); err != nil {
		t.Fatalf("queued job snapshot must be preserved by GC: %v", err)
	}
	if queuedSnapObj.State != models.ExportObjectStatePendingDelete {
		t.Fatalf("protected queued snapshot should not flip to deleted, got %s", queuedSnapObj.State)
	}
	var gotQueuedJob models.ExportJob
	_ = db.First(&gotQueuedJob, queuedJob.ID)
	if gotQueuedJob.Status != models.ExportStatusQueued {
		t.Fatalf("queued job should remain queued, got %s", gotQueuedJob.Status)
	}

	// 超宽限期孤儿已删，新孤儿保留。
	if _, err := os.Stat(oldOrphanPath); !os.IsNotExist(err) {
		t.Fatalf("expected old orphan deleted, err=%v", err)
	}
	if _, err := os.Stat(freshOrphanPath); err != nil {
		t.Fatalf("expected fresh orphan within minAge preserved, err=%v", err)
	}

	// 3) 验证物理删除失败时保持 pending_delete 并写安全截断 last_error（用非空目录占位触发 os.Remove 失败）。
	failKey := "artifacts/nonempty-dir-block"
	failDirPath := filepath.Join(store.Root, filepath.FromSlash(failKey))
	if err := os.MkdirAll(failDirPath, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(failDirPath, "blocker"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	failObj := models.ExportObject{
		ObjectKey:   failKey,
		Purpose:     models.ExportObjectPurposeArtifact,
		State:       models.ExportObjectStatePendingDelete,
		DeleteAfter: &t0,
		CreatedAt:   t0,
		UpdatedAt:   t0,
	}
	if err := db.Create(&failObj).Error; err != nil {
		t.Fatal(err)
	}

	_, gcErr := RunExportObjectGCCleanup(db, store, gcNow, time.Hour)
	if gcErr == nil {
		t.Fatal("expected physical delete error for non-empty directory placeholder")
	}
	var gotFailObj models.ExportObject
	_ = db.First(&gotFailObj, failObj.ID)
	if gotFailObj.State != models.ExportObjectStatePendingDelete {
		t.Fatalf("failed delete must remain pending_delete for retry, got %s", gotFailObj.State)
	}
	if gotFailObj.LastError == "" || len(gotFailObj.LastError) > exportObjectLastErrorMaxLen {
		t.Fatalf("unexpected last_error: %q", gotFailObj.LastError)
	}
	if strings.Contains(gotFailObj.LastError, store.Root) {
		t.Fatalf("last_error must not leak store root path: %q", gotFailObj.LastError)
	}
	// 清理占位目录后重试 GC 应成功转为 deleted。
	_ = os.Remove(filepath.Join(failDirPath, "blocker"))
	if _, err := RunExportObjectGCCleanup(db, store, gcNow, time.Hour); err != nil {
		t.Fatalf("retry GC after unblocking should succeed: %v", err)
	}
	_ = db.First(&gotFailObj, failObj.ID)
	if gotFailObj.State != models.ExportObjectStateDeleted || gotFailObj.LastError != "" {
		t.Fatalf("expected deleted with cleared last_error after retry, got %+v", gotFailObj)
	}

	// 4) 验证 RunCleanupWithConfigAndStores 在维护周期内顺序执行 export_expiry 与 export_objects。
	// 将 freshJob 设为已过期，通过 RunCleanupWithConfigAndStores 一次性完成逻辑过期与物理清理。
	if err := db.Model(&models.ExportJob{}).Where("id = ?", freshJob.ID).
		Update("expires_at", gcNow.Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	_ = RunCleanupWithConfigAndStores(db, gcNow, config.Config{}, nil, store)
	_ = db.First(&gotFresh, freshJob.ID)
	if gotFresh.Status != models.ExportStatusCompleted || gotFresh.FileStatus != models.ExportFileStatusExpired {
		t.Fatalf("expected RunCleanupWithConfigAndStores to expire freshJob, got status=%s file_status=%s", gotFresh.Status, gotFresh.FileStatus)
	}
	_ = db.First(&freshArtObj, *gotFresh.ArtifactObjectID)
	if freshArtObj.State != models.ExportObjectStateDeleted {
		t.Fatalf("expected RunCleanupWithConfigAndStores to GC expired artifact, got state=%s", freshArtObj.State)
	}
	if _, err := store.Stat(freshArtObj.ObjectKey); !os.IsNotExist(err) {
		t.Fatalf("expected freshJob artifact file deleted by cleanup, stat err=%v", err)
	}
}

func TestExportBackfillMissingNotificationsIdempotentWithoutReencode(t *testing.T) {
	db := openExportWorkerTestDB(t)
	store := newTestExportStore(t)

	admin := models.User{
		Email:            "bf@example.test",
		PasswordHash:     "hash",
		Role:             models.UserRoleAdmin,
		Enabled:          true,
		AdminPermissions: models.AdminPermissions{models.AdminOrders, models.AdminExports},
	}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}

	t0 := time.Date(2026, 7, 6, 10, 0, 0, 0, time.UTC)
	finishedAt := t0.Add(2 * time.Minute)
	expiresAt := finishedAt.Add(24 * time.Hour)
	origSHA := strings.Repeat("a", 64)

	job := models.ExportJob{
		Scope:              models.ExportScopeAdmin,
		InitiatorID:        admin.ID,
		Dataset:            models.ExportResourceAdminOrders,
		RequiredModule:     models.AdminOrders,
		RequestID:          "req-backfill-1",
		RequestFingerprint: "fp-bf-1",
		AcceptedAt:         t0,
		QueuedAt:           t0,
		ScopeMode:          models.ExportScopeModeMatching,
		Format:             models.ExportFormatXLSX,
		ColumnsJSON:        `[]`,
		RowCount:           10,
		WrittenRows:        10,
		Status:             models.ExportStatusCompleted,
		FileStatus:         models.ExportFileStatusReady,
		ArtifactFilename:   "admin_orders-20260706-100200.xlsx",
		ArtifactSizeBytes:  1024,
		ArtifactSHA256:     origSHA,
		RetentionHours:     24,
		FinishedAt:         &finishedAt,
		ExpiresAt:          &expiresAt,
		// 模拟发布已提交但通知尚未补齐的崩溃恢复场景。
		CompletionNotifiedAt: nil,
		Revision:             3,
		CreatedAt:            t0,
		UpdatedAt:            finishedAt,
	}
	if err := db.Create(&job).Error; err != nil {
		t.Fatal(err)
	}

	backfillAt := finishedAt.Add(30 * time.Second)
	n1, err := BackfillMissingExportNotifications(db, backfillAt)
	if err != nil {
		t.Fatal(err)
	}
	if n1 != 1 {
		t.Fatalf("expected 1 backfilled notification, got %d", n1)
	}

	// 二次执行完全幂等，返回 0 且不产生重复通知。
	n2, err := BackfillMissingExportNotifications(db, backfillAt.Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	if n2 != 0 {
		t.Fatalf("expected 0 on second backfill call, got %d", n2)
	}

	var gotJob models.ExportJob
	_ = db.First(&gotJob, job.ID)
	if gotJob.CompletionNotifiedAt == nil || !gotJob.CompletionNotifiedAt.UTC().Equal(backfillAt) {
		t.Fatalf("expected completion_notified_at=%v, got %v", backfillAt, gotJob.CompletionNotifiedAt)
	}
	// 确认未重新编码、未改动 finished_at / expires_at / artifact_sha256。
	if gotJob.ArtifactSHA256 != origSHA || !gotJob.FinishedAt.UTC().Equal(finishedAt) || !gotJob.ExpiresAt.UTC().Equal(expiresAt) {
		t.Fatalf("backfill must not alter artifact metadata or timestamps: %+v", gotJob)
	}
	if n := countFilesInDir(t, filepath.Join(store.Root, exportstore.PurposeArtifacts)); n != 0 {
		t.Fatalf("backfill must not write any files, got %d", n)
	}

	var notifs []models.Notification
	if err := db.Where("user_id = ? AND type = ?", admin.ID, ExportNotificationTypeCompleted).Find(&notifs).Error; err != nil {
		t.Fatal(err)
	}
	if len(notifs) != 1 || !strings.Contains(notifs[0].Message, FormatExportTaskRef(models.ExportScopeAdmin, job.ID)) {
		t.Fatalf("expected single safe completion notification, got %+v", notifs)
	}
}

func TestExportWorkerBackfillSkipsRevokedAndExpiredJobs(t *testing.T) {
	db := openExportWorkerTestDB(t)

	validAdmin := models.User{
		Email:            "backfill-valid@example.test",
		PasswordHash:     "hash",
		Role:             models.UserRoleAdmin,
		Enabled:          true,
		AdminPermissions: models.AdminPermissions{models.AdminOrders, models.AdminExports},
	}
	if err := db.Create(&validAdmin).Error; err != nil {
		t.Fatal(err)
	}
	revokedAdmin := models.User{
		Email:            "backfill-revoked@example.test",
		PasswordHash:     "hash",
		Role:             models.UserRoleAdmin,
		Enabled:          true,
		AdminPermissions: models.AdminPermissions{models.AdminExports}, // 缺少 AdminOrders 权限
	}
	if err := db.Create(&revokedAdmin).Error; err != nil {
		t.Fatal(err)
	}

	t0 := time.Date(2026, 7, 6, 10, 0, 0, 0, time.UTC)
	finishedAt := t0.Add(2 * time.Minute)
	now := finishedAt.Add(2 * time.Hour)
	futureExpiry := now.Add(10 * time.Hour)
	pastExpiry := now.Add(-time.Minute)
	origSHA := strings.Repeat("b", 64)

	makeCompletedJob := func(initiatorID uint, reqID, fileStatus string, expiresAt time.Time) models.ExportJob {
		exp := expiresAt
		fin := finishedAt
		job := models.ExportJob{
			Scope:                models.ExportScopeAdmin,
			InitiatorID:          initiatorID,
			Dataset:              models.ExportResourceAdminOrders,
			RequiredModule:       models.AdminOrders,
			RequestID:            reqID,
			RequestFingerprint:   "fp-" + reqID,
			AcceptedAt:           t0,
			QueuedAt:             t0,
			ScopeMode:            models.ExportScopeModeMatching,
			Format:               models.ExportFormatXLSX,
			ColumnsJSON:          `[]`,
			RowCount:             5,
			WrittenRows:          5,
			Status:               models.ExportStatusCompleted,
			FileStatus:           fileStatus,
			ArtifactFilename:     reqID + ".xlsx",
			ArtifactSizeBytes:    512,
			ArtifactSHA256:       origSHA,
			RetentionHours:       24,
			FinishedAt:           &fin,
			ExpiresAt:            &exp,
			CompletionNotifiedAt: nil,
			Revision:             2,
			CreatedAt:            t0,
			UpdatedAt:            fin,
		}
		if err := db.Create(&job).Error; err != nil {
			t.Fatal(err)
		}
		return job
	}

	// 1. file_status=revoked 且 completion_notified_at IS NULL：不生成通知。
	revokedStatusJob := makeCompletedJob(validAdmin.ID, "req-bf-revoked-status", models.ExportFileStatusRevoked, futureExpiry)
	// 2. file_status=expired 且 completion_notified_at IS NULL：不生成通知。
	expiredStatusJob := makeCompletedJob(validAdmin.ID, "req-bf-expired-status", models.ExportFileStatusExpired, pastExpiry)
	// 3. file_status=ready 但已过 expires_at 且 completion_notified_at IS NULL：不生成通知，并标记 completion_notified_at 避免反复扫描。
	expiredReadyJob := makeCompletedJob(validAdmin.ID, "req-bf-expired-ready", models.ExportFileStatusReady, pastExpiry)
	// 4. file_status=ready 且未过期，但发起人已失权且 completion_notified_at IS NULL：不生成通知，并标记 completion_notified_at。
	authzRevokedReadyJob := makeCompletedJob(revokedAdmin.ID, "req-bf-authz-revoked", models.ExportFileStatusReady, futureExpiry)
	// 5. 对照组：有效且未过期的 ready 任务仍应正常补发 1 条通知。
	validReadyJob := makeCompletedJob(validAdmin.ID, "req-bf-valid-ready", models.ExportFileStatusReady, futureExpiry)

	created, err := BackfillMissingExportNotifications(db, now)
	if err != nil {
		t.Fatalf("BackfillMissingExportNotifications failed: %v", err)
	}
	if created != 1 {
		t.Fatalf("expected exactly 1 notification (for valid job only), got %d", created)
	}

	var allNotifs []models.Notification
	if err := db.Where("type = ?", ExportNotificationTypeCompleted).Find(&allNotifs).Error; err != nil {
		t.Fatal(err)
	}
	if len(allNotifs) != 1 {
		t.Fatalf("expected 1 total completion notification, got %d: %+v", len(allNotifs), allNotifs)
	}
	validRef := FormatExportTaskRef(models.ExportScopeAdmin, validReadyJob.ID)
	if !strings.Contains(allNotifs[0].Message, validRef) {
		t.Fatalf("expected notification only for %s, got %q", validRef, allNotifs[0].Message)
	}
	for _, forbiddenJob := range []models.ExportJob{revokedStatusJob, expiredStatusJob, expiredReadyJob, authzRevokedReadyJob} {
		forbiddenRef := FormatExportTaskRef(models.ExportScopeAdmin, forbiddenJob.ID)
		if strings.Contains(allNotifs[0].Message, forbiddenRef) {
			t.Fatalf("unexpected notification created for revoked/expired job %s", forbiddenRef)
		}
	}

	// 已过期或已失权的 ready 任务应已被标定 completion_notified_at，二次扫描返回 0。
	for _, skippedID := range []uint{expiredReadyJob.ID, authzRevokedReadyJob.ID} {
		var got models.ExportJob
		if err := db.First(&got, skippedID).Error; err != nil {
			t.Fatal(err)
		}
		if got.CompletionNotifiedAt == nil || !got.CompletionNotifiedAt.UTC().Equal(now) {
			t.Fatalf("expected skipped job %d completion_notified_at=%v, got %v", skippedID, now, got.CompletionNotifiedAt)
		}
	}

	created2, err := BackfillMissingExportNotifications(db, now.Add(time.Minute))
	if err != nil {
		t.Fatalf("second backfill failed: %v", err)
	}
	if created2 != 0 {
		t.Fatalf("expected 0 on second backfill, got %d", created2)
	}
}

func TestExportWorkerMidEncodeStopAndWaitingWorkerRelease(t *testing.T) {
	db := openExportWorkerTestDB(t)
	store := newTestExportStore(t)

	admin := models.User{
		Email:            "stop@example.test",
		PasswordHash:     "hash",
		Role:             models.UserRoleAdmin,
		Enabled:          true,
		AdminPermissions: models.AdminPermissions{models.AdminOrders, models.AdminExports},
	}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}

	t0 := time.Date(2026, 7, 7, 10, 0, 0, 0, time.UTC)

	// 场景 1：claimed 未开始生成前收到排空，WaitingWorkerMode=true 时应回退为 waiting_worker。
	wJob, _ := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
		InitiatorID: admin.ID,
		Format:      models.ExportFormatCSV,
		AcceptedAt:  t0,
		Rows:        [][]exportkit.Cell{{exportkit.StringCell("1"), exportkit.MoneyCentsCell(10), exportkit.StringCell("a")}},
	})
	drainWorker := NewExportWorker(ExportWorkerConfig{
		DB:                db,
		Store:             store,
		Clock:             localday.NewFixedClock(t0.Add(time.Minute)),
		WaitingWorkerMode: true,
	})
	drainWorker.beforeStartHook = func(j models.ExportJob) {
		drainWorker.draining.Store(true)
	}
	if worked, err := drainWorker.RunOnce(t.Context()); err != nil || !worked {
		t.Fatalf("drain release run got (%v, %v)", worked, err)
	}
	var gotWJob models.ExportJob
	_ = db.First(&gotWJob, wJob.ID)
	if gotWJob.Status != models.ExportStatusWaitingWorker || gotWJob.GenerationStarted || gotWJob.LeaseOwner != "" {
		t.Fatalf("expected claimed job released to waiting_worker with generation_started=false, got %+v", gotWJob)
	}

	// 场景 2：2500 行快照在编码超过 2000 行检查点时检测到 stop_requested，及时中止并清理临时文件。
	manyRows := make([][]exportkit.Cell, 2500)
	for i := range manyRows {
		manyRows[i] = []exportkit.Cell{
			exportkit.StringCell(fmt.Sprintf("ORD-%05d", i)),
			exportkit.MoneyCentsCell(int64(i * 10)),
			exportkit.StringCell("payload"),
		}
	}
	// 先把 wJob 标 stopped 防止被抢领。
	_ = db.Model(&models.ExportJob{}).Where("id = ?", wJob.ID).Update("status", models.ExportStatusStopped)

	bigJob, bigSnap := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
		InitiatorID: admin.ID,
		Format:      models.ExportFormatCSV,
		AcceptedAt:  t0,
		Rows:        manyRows,
		ChunkRows:   500,
	})

	stopWorker := NewExportWorker(ExportWorkerConfig{
		DB:    db,
		Store: store,
		Clock: localday.NewFixedClock(t0.Add(2 * time.Minute)),
		OnUpdate: func(job models.ExportJob, _ *models.Notification) {
			// 一旦进入 running，立刻置 stop_requested = true，触发 2000 行进度检查点中止编码。
			if job.ID == bigJob.ID && job.Status == models.ExportStatusRunning && job.WrittenRows == 0 {
				_ = db.Model(&models.ExportJob{}).Where("id = ?", bigJob.ID).Update("stop_requested", true).Error
			}
		},
	})
	if worked, err := stopWorker.RunOnce(context.Background()); err != nil || !worked {
		t.Fatalf("stop run got (%v, %v)", worked, err)
	}
	var gotBig models.ExportJob
	_ = db.First(&gotBig, bigJob.ID)
	if gotBig.Status != models.ExportStatusStopped || gotBig.FileStatus != models.ExportFileStatusUnavailable || gotBig.ArtifactObjectID != nil {
		t.Fatalf("expected stopped job without artifact, got %+v", gotBig)
	}
	var gotBigSnap models.ExportObject
	_ = db.First(&gotBigSnap, bigSnap.ID)
	if gotBigSnap.State != models.ExportObjectStatePendingDelete {
		t.Fatalf("expected stopped big job snapshot pending_delete, got %s", gotBigSnap.State)
	}
	if n := countFilesInDir(t, filepath.Join(store.Root, exportstore.PurposeArtifacts)); n != 0 {
		t.Fatalf("expected 0 temp/artifact files after mid-encode stop, got %d", n)
	}
}

func TestExportWorkerStartNotifyDrainAndZeroRow(t *testing.T) {
	db := openExportWorkerTestDB(t)
	store := newTestExportStore(t)

	admin := models.User{
		Email:            "zero@example.test",
		PasswordHash:     "hash",
		Role:             models.UserRoleAdmin,
		Enabled:          true,
		AdminPermissions: models.AdminPermissions{models.AdminOrders, models.AdminExports},
	}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}

	t0 := time.Date(2026, 7, 8, 10, 0, 0, 0, time.UTC)
	csvJob, _ := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
		InitiatorID: admin.ID,
		Format:      models.ExportFormatCSV,
		AcceptedAt:  t0,
		Rows:        nil,
	})
	xlsxJob, _ := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
		InitiatorID: admin.ID,
		Format:      models.ExportFormatXLSX,
		AcceptedAt:  t0,
		Rows:        nil,
	})

	doneCh := make(chan uint, 4)
	worker := NewExportWorker(ExportWorkerConfig{
		DB:              db,
		Store:           store,
		Clock:           localday.NewFixedClock(t0.Add(time.Minute)),
		PollInterval:    50 * time.Millisecond,
		RecoverInterval: 50 * time.Millisecond,
		OnUpdate: func(job models.ExportJob, completionNotif *models.Notification) {
			if job.Status == models.ExportStatusCompleted && completionNotif != nil {
				doneCh <- job.ID
			}
		},
	})

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	worker.Start(ctx)
	worker.Notify()

	seen := map[uint]bool{}
	deadline := time.After(5 * time.Second)
	for len(seen) < 2 {
		select {
		case id := <-doneCh:
			seen[id] = true
		case <-deadline:
			t.Fatalf("timed out waiting for Start/Notify worker to complete 0-row jobs, seen=%v", seen)
		}
	}

	drainCtx, drainCancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer drainCancel()
	if err := worker.Drain(drainCtx); err != nil {
		t.Fatalf("Drain failed: %v", err)
	}

	for _, id := range []uint{csvJob.ID, xlsxJob.ID} {
		var got models.ExportJob
		if err := db.First(&got, id).Error; err != nil {
			t.Fatal(err)
		}
		if got.Status != models.ExportStatusCompleted || got.FileStatus != models.ExportFileStatusReady || got.WrittenRows != 0 || got.ArtifactSizeBytes <= 0 {
			t.Fatalf("0-row job %d unexpected state: %+v", id, got)
		}
	}
}

func TestT17ExportWorkerCheckEpochBlocksClaimEncodeAndPublish(t *testing.T) {
	t0 := time.Date(2026, 7, 9, 10, 0, 0, 0, time.UTC)
	sampleRows := [][]exportkit.Cell{
		{exportkit.StringCell("ORD-E1"), exportkit.MoneyCentsCell(1200), exportkit.StringCell("ok")},
	}

	t.Run("stale_epoch_blocks_claim_and_recovery", func(t *testing.T) {
		db := openExportWorkerTestDB(t)
		store := newTestExportStore(t)
		admin := models.User{
			Email:            "epoch-claim@example.test",
			PasswordHash:     "hash",
			Role:             models.UserRoleAdmin,
			Enabled:          true,
			AdminPermissions: models.AdminPermissions{models.AdminOrders, models.AdminExports},
		}
		if err := db.Create(&admin).Error; err != nil {
			t.Fatal(err)
		}
		job, _ := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
			InitiatorID: admin.ID,
			Status:      models.ExportStatusWaitingWorker,
			Format:      models.ExportFormatCSV,
			AcceptedAt:  t0,
			Rows:        sampleRows,
		})

		worker := NewExportWorker(ExportWorkerConfig{
			DB:                db,
			Store:             store,
			Clock:             localday.NewFixedClock(t0.Add(time.Minute)),
			WaitingWorkerMode: true,
			CheckEpoch:        func() bool { return false },
		})

		worked, err := worker.RunOnce(t.Context())
		if err != nil || worked {
			t.Fatalf("stale epoch RunOnce expected (false, nil), got (%v, %v)", worked, err)
		}
		recovered, err := worker.RecoverOnce(t.Context())
		if err != nil || recovered != 0 {
			t.Fatalf("stale epoch RecoverOnce expected (0, nil), got (%d, %v)", recovered, err)
		}
		var got models.ExportJob
		if err := db.First(&got, job.ID).Error; err != nil {
			t.Fatal(err)
		}
		if got.Status != models.ExportStatusWaitingWorker || got.LeaseOwner != "" || got.GenerationStarted {
			t.Fatalf("job must stay untouched on stale epoch: %+v", got)
		}
		assertNoArtifactLeakOrNotif(t, db, store)
	})

	t.Run("epoch_invalidated_before_publish_aborts_and_deletes_artifact", func(t *testing.T) {
		db := openExportWorkerTestDB(t)
		store := newTestExportStore(t)
		admin := models.User{
			Email:            "epoch-pub@example.test",
			PasswordHash:     "hash",
			Role:             models.UserRoleAdmin,
			Enabled:          true,
			AdminPermissions: models.AdminPermissions{models.AdminOrders, models.AdminExports},
		}
		if err := db.Create(&admin).Error; err != nil {
			t.Fatal(err)
		}
		job, snap := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
			InitiatorID: admin.ID,
			Status:      models.ExportStatusWaitingWorker,
			Format:      models.ExportFormatCSV,
			AcceptedAt:  t0,
			Rows:        sampleRows,
		})

		var epochOK atomic.Bool
		epochOK.Store(true)
		worker := NewExportWorker(ExportWorkerConfig{
			DB:                db,
			Store:             store,
			Clock:             localday.NewFixedClock(t0.Add(time.Minute)),
			WaitingWorkerMode: true,
			CheckEpoch:        func() bool { return epochOK.Load() },
		})
		worker.beforePublishHook = func(models.ExportJob) {
			// 成品刚落盘、即将提交发布事务前，Server 回退 local 导致旧外部节点配置代次失效。
			epochOK.Store(false)
		}

		worked, err := worker.RunOnce(t.Context())
		if err != nil || !worked {
			t.Fatalf("RunOnce expected (true, nil), got (%v, %v)", worked, err)
		}

		var got models.ExportJob
		if err := db.First(&got, job.ID).Error; err != nil {
			t.Fatal(err)
		}
		if got.Status == models.ExportStatusCompleted || got.FileStatus == models.ExportFileStatusReady || got.ArtifactObjectID != nil {
			t.Fatalf("stale epoch node must never publish artifact: %+v", got)
		}
		var gotSnap models.ExportObject
		if err := db.First(&gotSnap, snap.ID).Error; err != nil {
			t.Fatal(err)
		}
		if gotSnap.State != models.ExportObjectStateActive {
			t.Fatalf("aborted stale publish must not mutate snapshot state, got %s", gotSnap.State)
		}
		assertNoArtifactLeakOrNotif(t, db, store)
	})

	t.Run("epoch_invalidated_mid_encode_cancels_without_publishing", func(t *testing.T) {
		db := openExportWorkerTestDB(t)
		store := newTestExportStore(t)
		admin := models.User{
			Email:            "epoch-enc@example.test",
			PasswordHash:     "hash",
			Role:             models.UserRoleAdmin,
			Enabled:          true,
			AdminPermissions: models.AdminPermissions{models.AdminOrders, models.AdminExports},
		}
		if err := db.Create(&admin).Error; err != nil {
			t.Fatal(err)
		}
		manyRows := make([][]exportkit.Cell, 600)
		for i := range manyRows {
			manyRows[i] = []exportkit.Cell{
				exportkit.StringCell(fmt.Sprintf("ORD-%04d", i)),
				exportkit.MoneyCentsCell(int64(i)),
				exportkit.StringCell("data"),
			}
		}
		job, _ := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
			InitiatorID: admin.ID,
			Status:      models.ExportStatusWaitingWorker,
			Format:      models.ExportFormatCSV,
			AcceptedAt:  t0,
			Rows:        manyRows,
			ChunkRows:   200,
		})

		var epochOK atomic.Bool
		epochOK.Store(true)
		worker := NewExportWorker(ExportWorkerConfig{
			DB:         db,
			Store:      store,
			Clock:      localday.NewFixedClock(t0.Add(time.Minute)),
			CheckEpoch: func() bool { return epochOK.Load() },
			OnUpdate: func(j models.ExportJob, _ *models.Notification) {
				if j.ID == job.ID && j.Status == models.ExportStatusRunning {
					epochOK.Store(false)
				}
			},
		})
		worked, err := worker.RunOnce(t.Context())
		if err != nil || !worked {
			t.Fatalf("RunOnce expected (true, nil), got (%v, %v)", worked, err)
		}
		var got models.ExportJob
		if err := db.First(&got, job.ID).Error; err != nil {
			t.Fatal(err)
		}
		if got.Status != models.ExportStatusRunning || got.ArtifactObjectID != nil {
			t.Fatalf("mid-encode epoch loss must cancel encoding without completing or overwriting: %+v", got)
		}
		assertNoArtifactLeakOrNotif(t, db, store)
	})
}

func TestT17RecoverExpiredExportJobsWithWaitingWorkerStatus(t *testing.T) {
	db := openExportWorkerTestDB(t)
	store := newTestExportStore(t)
	admin := models.User{
		Email:            "wait-recover@example.test",
		PasswordHash:     "hash",
		Role:             models.UserRoleAdmin,
		Enabled:          true,
		AdminPermissions: models.AdminPermissions{models.AdminOrders, models.AdminExports},
	}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}

	t0 := time.Date(2026, 7, 10, 10, 0, 0, 0, time.UTC)
	expiredLease := t0.Add(-5 * time.Minute)
	sampleRows := [][]exportkit.Cell{{exportkit.StringCell("ORD-W1"), exportkit.MoneyCentsCell(100), exportkit.StringCell("ok")}}

	// 1. queued 与 waiting_worker 任务绝不被误标中断。
	queuedJob, _ := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
		InitiatorID: admin.ID, Status: models.ExportStatusQueued, AcceptedAt: t0.Add(-time.Hour), Rows: sampleRows,
	})
	waitingJob, _ := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
		InitiatorID: admin.ID, Status: models.ExportStatusWaitingWorker, AcceptedAt: t0.Add(-time.Hour), Rows: sampleRows,
	})

	// 2. 未开始（generation_started=false）的失租 claimed 任务回队到 waiting_worker，保留原快照。
	claimedJob, claimedSnap := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
		InitiatorID: admin.ID, Status: models.ExportStatusClaimed, AcceptedAt: t0.Add(-time.Hour), Rows: sampleRows,
	})
	if err := db.Model(&models.ExportJob{}).Where("id = ?", claimedJob.ID).Updates(map[string]any{
		"lease_owner":        "dead-export-ext-1",
		"lease_fence":        2,
		"lease_expires_at":   expiredLease,
		"generation_started": false,
	}).Error; err != nil {
		t.Fatal(err)
	}

	// 3. 已开始（generation_started=true）的失租 running 任务永远标终态 interrupted 绝不回队！
	runningJob, runningSnap := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
		InitiatorID: admin.ID, Status: models.ExportStatusRunning, AcceptedAt: t0.Add(-time.Hour), Rows: sampleRows,
	})
	if err := db.Model(&models.ExportJob{}).Where("id = ?", runningJob.ID).Updates(map[string]any{
		"lease_owner":        "dead-export-ext-2",
		"lease_fence":        3,
		"lease_expires_at":   expiredLease,
		"generation_started": true,
		"started_at":         t0.Add(-10 * time.Minute),
	}).Error; err != nil {
		t.Fatal(err)
	}

	// 通过 WaitingWorkerMode=true 的 ExportWorker.RecoverOnce 间接验证 RecoverExpiredExportJobsWithRequeueStatus(..., "waiting_worker")。
	worker := NewExportWorker(ExportWorkerConfig{
		DB:                db,
		Store:             store,
		Clock:             localday.NewFixedClock(t0),
		WaitingWorkerMode: true,
	})
	recovered, err := worker.RecoverOnce(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if recovered != 2 {
		t.Fatalf("expected 2 recovered export jobs (claimed + running), got %d", recovered)
	}

	var gotQueued, gotWaiting, gotClaimed, gotRunning models.ExportJob
	_ = db.First(&gotQueued, queuedJob.ID)
	_ = db.First(&gotWaiting, waitingJob.ID)
	_ = db.First(&gotClaimed, claimedJob.ID)
	_ = db.First(&gotRunning, runningJob.ID)

	if gotQueued.Status != models.ExportStatusQueued || gotQueued.Revision != 1 {
		t.Fatalf("queued job was touched: %+v", gotQueued)
	}
	if gotWaiting.Status != models.ExportStatusWaitingWorker || gotWaiting.Revision != 1 {
		t.Fatalf("waiting_worker job was touched: %+v", gotWaiting)
	}
	if gotClaimed.Status != models.ExportStatusWaitingWorker || gotClaimed.GenerationStarted ||
		gotClaimed.LeaseOwner != "" || gotClaimed.LeaseExpiresAt != nil || gotClaimed.LeaseFence != 3 {
		t.Fatalf("expected unclaimed-generation export job requeued to waiting_worker, got %+v", gotClaimed)
	}
	var gotClaimedSnap models.ExportObject
	_ = db.First(&gotClaimedSnap, claimedSnap.ID)
	if gotClaimedSnap.State != models.ExportObjectStateActive {
		t.Fatalf("requeued export snapshot should stay active, got %s", gotClaimedSnap.State)
	}

	if gotRunning.Status != models.ExportStatusInterrupted ||
		gotRunning.ReasonCode != models.ExportReasonGenerationInterrupted ||
		gotRunning.FileStatus != models.ExportFileStatusUnavailable ||
		gotRunning.FinishedAt == nil {
		t.Fatalf("started export job must be terminal interrupted (never requeued), got %+v", gotRunning)
	}
	var gotRunningSnap models.ExportObject
	_ = db.First(&gotRunningSnap, runningSnap.ID)
	if gotRunningSnap.State != models.ExportObjectStatePendingDelete {
		t.Fatalf("interrupted export snapshot must be pending_delete, got %s", gotRunningSnap.State)
	}
}

func TestT17CleanupWorkerRuntimePrunesEventsAndZombies(t *testing.T) {
	db := openExportWorkerTestDB(t)
	if err := db.AutoMigrate(&models.RuntimeEvent{}, &models.WorkerInstance{}); err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 7, 11, 12, 0, 0, 0, time.UTC)
	oldEvt := models.RuntimeEvent{
		SourceInstanceID: "w-1", Topic: models.RuntimeEventTopicMessage,
		ChannelKeys: `["u@example.test"]`, PayloadJSON: `{}`, CreatedAt: now.Add(-65 * time.Minute),
	}
	freshEvt := models.RuntimeEvent{
		SourceInstanceID: "w-1", Topic: models.RuntimeEventTopicTask,
		ChannelKeys: `["app:user:1"]`, PayloadJSON: `{}`, CreatedAt: now.Add(-15 * time.Minute),
	}
	if err := db.Create(&oldEvt).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&freshEvt).Error; err != nil {
		t.Fatal(err)
	}

	stoppedRecentAt := now.Add(-2 * 24 * time.Hour)
	stoppedOldAt := now.Add(-8 * 24 * time.Hour)
	instances := []models.WorkerInstance{
		{
			WorkerID: "w-live", Roles: "inbound", Status: models.WorkerInstanceStatusReady,
			StartedAt: now.Add(-time.Hour), LastHeartbeatAt: now.Add(-time.Minute), UpdatedAt: now.Add(-time.Minute),
		},
		{
			WorkerID: "w-zombie-ready", Roles: "refresh", Status: models.WorkerInstanceStatusReady,
			StartedAt: now.Add(-time.Hour), LastHeartbeatAt: now.Add(-6 * time.Minute), UpdatedAt: now.Add(-6 * time.Minute),
		},
		{
			WorkerID: "w-zombie-draining", Roles: "export", Status: models.WorkerInstanceStatusDraining,
			StartedAt: now.Add(-time.Hour), LastHeartbeatAt: now.Add(-10 * time.Minute), UpdatedAt: now.Add(-10 * time.Minute),
		},
		{
			WorkerID: "w-stopped-recent", Roles: "review", Status: models.WorkerInstanceStatusStopped,
			StartedAt: stoppedRecentAt.Add(-time.Hour), LastHeartbeatAt: stoppedRecentAt, StoppedAt: &stoppedRecentAt, UpdatedAt: stoppedRecentAt,
		},
		{
			WorkerID: "w-stopped-ancient", Roles: "inbound", Status: models.WorkerInstanceStatusStopped,
			StartedAt: stoppedOldAt.Add(-time.Hour), LastHeartbeatAt: stoppedOldAt, StoppedAt: &stoppedOldAt, UpdatedAt: stoppedOldAt,
		},
	}
	if err := db.Create(&instances).Error; err != nil {
		t.Fatal(err)
	}
	// GORM Create 可能重写 UpdatedAt，显式回写历史时间确保精确验证 7 天清理边界。
	if err := db.Model(&models.WorkerInstance{}).Where("worker_id = ?", "w-stopped-recent").UpdateColumn("updated_at", stoppedRecentAt).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&models.WorkerInstance{}).Where("worker_id = ?", "w-stopped-ancient").UpdateColumn("updated_at", stoppedOldAt).Error; err != nil {
		t.Fatal(err)
	}

	if err := RunWorkerRuntimeCleanup(db, now); err != nil {
		t.Fatalf("RunWorkerRuntimeCleanup failed: %v", err)
	}

	// 验证超过 1h 的 RuntimeEvent 已删除，1h 内保留。
	var eventsLeft []models.RuntimeEvent
	if err := db.Order("id asc").Find(&eventsLeft).Error; err != nil {
		t.Fatal(err)
	}
	if len(eventsLeft) != 1 || eventsLeft[0].ID != freshEvt.ID {
		t.Fatalf("unexpected runtime events after cleanup: %+v", eventsLeft)
	}

	// 验证活跃实例保留，僵尸实例转 stopped 且写 stopped_at，7 天内已停保留，超 7 天已停删除。
	var live, sRecent models.WorkerInstance
	if err := db.First(&live, "worker_id = ?", "w-live").Error; err != nil {
		t.Fatal(err)
	}
	if live.Status != models.WorkerInstanceStatusReady || live.StoppedAt != nil {
		t.Fatalf("live worker modified: %+v", live)
	}
	for _, id := range []string{"w-zombie-ready", "w-zombie-draining"} {
		var z models.WorkerInstance
		if err := db.First(&z, "worker_id = ?", id).Error; err != nil {
			t.Fatalf("zombie %s missing: %v", id, err)
		}
		if z.Status != models.WorkerInstanceStatusStopped || z.StoppedAt == nil || !z.StoppedAt.UTC().Equal(now) {
			t.Fatalf("zombie %s not marked stopped properly: %+v", id, z)
		}
	}

	if err := db.First(&sRecent, "worker_id = ?", "w-stopped-recent").Error; err != nil {
		t.Fatalf("recent stopped instance should be kept: %v", err)
	}
	var ancientCount int64
	if err := db.Model(&models.WorkerInstance{}).Where("worker_id = ?", "w-stopped-ancient").Count(&ancientCount).Error; err != nil {
		t.Fatal(err)
	}
	if ancientCount != 0 {
		t.Fatalf("expected ancient stopped instance deleted, count=%d", ancientCount)
	}
}

func TestT17ExportWorkerCheckEpochTxBlocksAllWritesAndDeletesAbortedArtifact(t *testing.T) {
	t0 := time.Date(2026, 7, 12, 10, 0, 0, 0, time.UTC)
	sampleRows := [][]exportkit.Cell{
		{exportkit.StringCell("ORD-TX-1"), exportkit.MoneyCentsCell(2500), exportkit.StringCell("ok")},
	}

	t.Run("stale_tx_epoch_blocks_claim_recover_and_backfill_while_memory_flag_true", func(t *testing.T) {
		db := openExportWorkerTestDB(t)
		store := newTestExportStore(t)
		if err := db.AutoMigrate(&models.WorkerRoleState{}); err != nil {
			t.Fatal(err)
		}
		if err := appdb.EnsureWorkerRuntimeSchema(db); err != nil {
			t.Fatal(err)
		}
		extState, err := appdb.SyncWorkerRoleMode(db, models.WorkerRoleExport, models.WorkerModeExternal, t0)
		if err != nil {
			t.Fatal(err)
		}
		// 立即回退 local（模拟 10 秒心跳空窗内内存标志仍为 true）。
		if _, err := appdb.SyncWorkerRoleMode(db, models.WorkerRoleExport, models.WorkerModeLocal, t0.Add(time.Second)); err != nil {
			t.Fatal(err)
		}

		admin := models.User{
			Email:            "tx-exp-admin@example.test",
			PasswordHash:     "hash",
			Role:             models.UserRoleAdmin,
			Enabled:          true,
			AdminPermissions: models.AdminPermissions{models.AdminOrders, models.AdminExports},
		}
		if err := db.Create(&admin).Error; err != nil {
			t.Fatal(err)
		}
		job, _ := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
			InitiatorID: admin.ID,
			Status:      models.ExportStatusWaitingWorker,
			Format:      models.ExportFormatCSV,
			AcceptedAt:  t0,
			Rows:        sampleRows,
		})

		// 另插入一条已完成待补通知任务，验证 backfillNotifications 也会被 CheckEpochTx 阻断。
		fin := t0.Add(time.Minute)
		exp := fin.Add(24 * time.Hour)
		backfillJob := models.ExportJob{
			Scope:              models.ExportScopeAdmin,
			InitiatorID:        admin.ID,
			Dataset:            models.ExportResourceAdminOrders,
			RequiredModule:     models.AdminOrders,
			RequestID:          "req-tx-bf-1",
			RequestFingerprint: "fp-tx-bf-1",
			AcceptedAt:         t0,
			QueuedAt:           t0,
			ScopeMode:          models.ExportScopeModeMatching,
			Format:             models.ExportFormatCSV,
			ColumnsJSON:        `[]`,
			RowCount:           1,
			WrittenRows:        1,
			Status:             models.ExportStatusCompleted,
			FileStatus:         models.ExportFileStatusReady,
			FinishedAt:         &fin,
			ExpiresAt:          &exp,
			Revision:           2,
		}
		if err := db.Create(&backfillJob).Error; err != nil {
			t.Fatal(err)
		}

		worker := NewExportWorker(ExportWorkerConfig{
			DB:                db,
			Store:             store,
			Clock:             localday.NewFixedClock(t0.Add(2 * time.Minute)),
			WaitingWorkerMode: true,
			CheckEpoch:        func() bool { return true },
			CheckEpochTx: func(tx *gorm.DB) (bool, error) {
				return appdb.VerifyWorkerRoleEpochTx(tx, models.WorkerRoleExport, models.WorkerModeExternal, extState.ConfigEpoch)
			},
		})

		if worked, runErr := worker.RunOnce(t.Context()); runErr != nil || worked {
			t.Fatalf("stale CheckEpochTx RunOnce expected (false, nil), got (%v, %v)", worked, runErr)
		}
		if recovered, recErr := worker.RecoverOnce(t.Context()); recErr != nil || recovered != 0 {
			t.Fatalf("stale CheckEpochTx RecoverOnce expected (0, nil), got (%d, %v)", recovered, recErr)
		}
		worker.backfillNotifications()

		var gotJob models.ExportJob
		if err := db.First(&gotJob, job.ID).Error; err != nil {
			t.Fatal(err)
		}
		if gotJob.Status != models.ExportStatusWaitingWorker || gotJob.LeaseOwner != "" || gotJob.GenerationStarted {
			t.Fatalf("waiting export job mutated despite CheckEpochTx rejection: %+v", gotJob)
		}
		assertNoArtifactLeakOrNotif(t, db, store)
	})

	t.Run("mid_publish_tx_epoch_rollback_aborts_and_physically_deletes_artifact", func(t *testing.T) {
		db := openExportWorkerTestDB(t)
		store := newTestExportStore(t)
		if err := db.AutoMigrate(&models.WorkerRoleState{}); err != nil {
			t.Fatal(err)
		}
		if err := appdb.EnsureWorkerRuntimeSchema(db); err != nil {
			t.Fatal(err)
		}
		extState, err := appdb.SyncWorkerRoleMode(db, models.WorkerRoleExport, models.WorkerModeExternal, t0)
		if err != nil {
			t.Fatal(err)
		}

		admin := models.User{
			Email:            "tx-exp-pub@example.test",
			PasswordHash:     "hash",
			Role:             models.UserRoleAdmin,
			Enabled:          true,
			AdminPermissions: models.AdminPermissions{models.AdminOrders, models.AdminExports},
		}
		if err := db.Create(&admin).Error; err != nil {
			t.Fatal(err)
		}
		job, snap := seedExportJobWithSnapshot(t, db, store, seedExportJobOpts{
			InitiatorID: admin.ID,
			Status:      models.ExportStatusWaitingWorker,
			Format:      models.ExportFormatCSV,
			AcceptedAt:  t0,
			Rows:        sampleRows,
		})

		worker := NewExportWorker(ExportWorkerConfig{
			DB:                db,
			Store:             store,
			Clock:             localday.NewFixedClock(t0.Add(time.Minute)),
			WaitingWorkerMode: true,
			CheckEpoch:        func() bool { return true }, // 模拟心跳空窗期内存标志未更新
			CheckEpochTx: func(tx *gorm.DB) (bool, error) {
				return appdb.VerifyWorkerRoleEpochTx(tx, models.WorkerRoleExport, models.WorkerModeExternal, extState.ConfigEpoch)
			},
		})
		worker.beforePublishHook = func(models.ExportJob) {
			// 成品落盘后、发布事务前，Server 回退 export 至 local 并递增 config_epoch。
			if _, syncErr := appdb.SyncWorkerRoleMode(db, models.WorkerRoleExport, models.WorkerModeLocal, t0.Add(2*time.Minute)); syncErr != nil {
				t.Errorf("SyncWorkerRoleMode rollback failed: %v", syncErr)
			}
		}

		worked, runErr := worker.RunOnce(t.Context())
		if runErr != nil || !worked {
			t.Fatalf("RunOnce expected (true, nil), got (%v, %v)", worked, runErr)
		}

		var got models.ExportJob
		if err := db.First(&got, job.ID).Error; err != nil {
			t.Fatal(err)
		}
		if got.Status == models.ExportStatusCompleted || got.FileStatus == models.ExportFileStatusReady || got.ArtifactObjectID != nil {
			t.Fatalf("stale CheckEpochTx must never publish export artifact: %+v", got)
		}
		var gotSnap models.ExportObject
		if err := db.First(&gotSnap, snap.ID).Error; err != nil {
			t.Fatal(err)
		}
		if gotSnap.State != models.ExportObjectStateActive {
			t.Fatalf("aborted stale publish must not mutate snapshot state, got %s", gotSnap.State)
		}
		assertNoArtifactLeakOrNotif(t, db, store)
	})
}
