package db

import (
	"path/filepath"
	"testing"
	"time"

	"jovemail/internal/config"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

var expectedT15SQLiteIndexes = []string{
	"idx_remote_refresh_job_items_job_conn",
	"idx_remote_refresh_job_items_job_state_ordinal",
	"idx_remote_refresh_job_items_conn_state",
	"idx_remote_refresh_jobs_owner_created_id",
	"idx_remote_refresh_jobs_claim",
	"idx_remote_refresh_jobs_lease",
	"idx_remote_import_jobs_owner_created_id",
	"idx_batch_tasks_owner_created_id",
}

func assertT15IndexesExist(t *testing.T, conn *gorm.DB) {
	t.Helper()
	for _, idxName := range expectedT15SQLiteIndexes {
		var count int64
		if err := conn.Raw(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?`, idxName).Scan(&count).Error; err != nil {
			t.Fatalf("query sqlite_master for %s: %v", idxName, err)
		}
		if count != 1 {
			t.Fatalf("expected index %s to exist once, got %d", idxName, count)
		}
	}
}

func TestTaskCenterMigrationFreshAndDoubleAutoMigrateAndUniqueness(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "t15-fresh.db")
	conn, err := Open(config.Config{
		DatabaseDriver: "sqlite",
		DatabaseURL:    dbPath,
	})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := conn.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })

	for pass := 1; pass <= 2; pass++ {
		if err := AutoMigrate(conn); err != nil {
			t.Fatalf("pass %d AutoMigrate failed: %v", pass, err)
		}
		assertT15IndexesExist(t, conn)
	}

	if !conn.Migrator().HasTable(&models.RemoteRefreshJobItem{}) {
		t.Fatal("remote_refresh_job_items table missing after AutoMigrate")
	}
	if !conn.Migrator().HasTable(&models.RemoteConnectionSyncLease{}) {
		t.Fatal("remote_connection_sync_leases table missing after AutoMigrate")
	}

	// 验证 remote_refresh_job_items (job_id, connection_id) 唯一约束。
	item1 := models.RemoteRefreshJobItem{
		JobID:        101,
		OwnerID:      7,
		Family:       models.RemoteFamilyGmail,
		ConnectionID: 55,
		Address:      "u55@gmail.com",
		Ordinal:      1,
		State:        models.RemoteRefreshItemNotStarted,
	}
	if err := conn.Create(&item1).Error; err != nil {
		t.Fatalf("create first refresh item failed: %v", err)
	}
	dupItem := models.RemoteRefreshJobItem{
		JobID:        101,
		OwnerID:      7,
		Family:       models.RemoteFamilyGmail,
		ConnectionID: 55,
		Address:      "u55@gmail.com",
		Ordinal:      2,
		State:        models.RemoteRefreshItemNotStarted,
	}
	if err := conn.Create(&dupItem).Error; err == nil {
		t.Fatal("expected unique violation on duplicate (job_id, connection_id), got nil")
	}
	// 不同 job_id 指向同一 connection_id 允许并存。
	otherJobItem := models.RemoteRefreshJobItem{
		JobID:        102,
		OwnerID:      7,
		Family:       models.RemoteFamilyGmail,
		ConnectionID: 55,
		Address:      "u55@gmail.com",
		Ordinal:      1,
		State:        models.RemoteRefreshItemNotStarted,
	}
	if err := conn.Create(&otherJobItem).Error; err != nil {
		t.Fatalf("same connection in different job should succeed: %v", err)
	}

	// 验证 remote_connection_sync_leases 主键 connection_id 唯一约束。
	now := time.Now().UTC()
	lease1 := models.RemoteConnectionSyncLease{
		ConnectionID:   55,
		Holder:         "worker-a",
		AttemptToken:   "att-1",
		Fence:          1,
		State:          models.RemoteSyncLeaseActive,
		LeaseExpiresAt: now.Add(time.Minute),
		UpdatedAt:      now,
	}
	if err := conn.Create(&lease1).Error; err != nil {
		t.Fatalf("create sync lease failed: %v", err)
	}
	leaseDup := models.RemoteConnectionSyncLease{
		ConnectionID:   55,
		Holder:         "worker-b",
		AttemptToken:   "att-2",
		Fence:          1,
		State:          models.RemoteSyncLeaseActive,
		LeaseExpiresAt: now.Add(time.Minute),
		UpdatedAt:      now,
	}
	if err := conn.Create(&leaseDup).Error; err == nil {
		t.Fatal("expected primary key violation on duplicate connection_id lease, got nil")
	}
}

type legacyRemoteRefreshJob struct {
	ID                 uint   `gorm:"primaryKey"`
	OwnerID            uint   `gorm:"index;not null"`
	Family             string `gorm:"size:20;index"`
	RequestID          string `gorm:"size:128;not null;default:''"`
	RequestFingerprint string `gorm:"size:64;not null;default:''"`
	Status             string `gorm:"size:40;index;not null;default:pending"`
	Total              int    `gorm:"not null;default:0"`
	Succeeded          int    `gorm:"not null;default:0"`
	Failed             int    `gorm:"not null;default:0"`
	Concurrency        int    `gorm:"not null;default:20"`
	StopRequested      bool   `gorm:"not null;default:false"`
	StartedAt          *time.Time
	FinishedAt         *time.Time
	CreatedAt          time.Time
	UpdatedAt          time.Time
}

func (legacyRemoteRefreshJob) TableName() string { return "remote_refresh_jobs" }

type legacyRemoteImportJob struct {
	ID             uint   `gorm:"primaryKey"`
	OwnerID        uint   `gorm:"index;not null"`
	Family         string `gorm:"size:20;index;not null"`
	Status         string `gorm:"size:40;index;not null;default:running"`
	VerifyLive     bool   `gorm:"not null;default:false"`
	Total          int    `gorm:"not null;default:0"`
	Processed      int    `gorm:"not null;default:0"`
	Created        int    `gorm:"not null;default:0"`
	Skipped        int    `gorm:"not null;default:0"`
	Rejected       int    `gorm:"not null;default:0"`
	Degraded       int    `gorm:"not null;default:0"`
	Failed         int    `gorm:"not null;default:0"`
	StorageStopped int    `gorm:"not null;default:0"`
	Concurrency    int    `gorm:"not null;default:10"`
	StopRequested  bool   `gorm:"not null;default:false"`
	StartedAt      *time.Time
	FinishedAt     *time.Time
	CreatedAt      time.Time
	UpdatedAt      time.Time
}

func (legacyRemoteImportJob) TableName() string { return "remote_import_jobs" }

type legacyDomainCheckRun struct {
	ID           uint      `gorm:"primaryKey"`
	Trigger      string    `gorm:"size:40;index;not null"`
	Status       string    `gorm:"size:40;index;not null"`
	Total        int       `gorm:"not null"`
	Checked      int       `gorm:"not null"`
	Passed       int       `gorm:"not null"`
	Failed       int       `gorm:"not null"`
	StartedAt    time.Time `gorm:"not null"`
	FinishedAt   *time.Time
	ErrorMessage string `gorm:"type:text"`
}

func (legacyDomainCheckRun) TableName() string { return "domain_check_runs" }

func TestTaskCenterMigrationLegacyUpgradePreservesDataAndAddsColumns(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "t15-legacy.db")
	conn, err := Open(config.Config{
		DatabaseDriver: "sqlite",
		DatabaseURL:    dbPath,
	})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := conn.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })

	// 使用升级前旧版 GORM 模型建表并写入历史数据，真实模拟存量库升级到 T15。
	if err := conn.AutoMigrate(&legacyRemoteRefreshJob{}, &legacyRemoteImportJob{}, &legacyDomainCheckRun{}); err != nil {
		t.Fatalf("seed legacy tables failed: %v", err)
	}
	now := time.Now().UTC()
	if err := conn.Create(&legacyRemoteRefreshJob{
		OwnerID: 1, Family: "gmail", Status: "completed", Total: 5, Succeeded: 4, Failed: 1, Concurrency: 20,
	}).Error; err != nil {
		t.Fatalf("seed legacy refresh job: %v", err)
	}
	if err := conn.Create(&legacyRemoteImportJob{
		OwnerID: 1, Family: "outlook", Status: "completed", Total: 10, Processed: 10, Created: 10,
	}).Error; err != nil {
		t.Fatalf("seed legacy import job: %v", err)
	}
	if err := conn.Create(&legacyDomainCheckRun{
		Trigger: "manual", Status: "success", Total: 3, Checked: 3, Passed: 3, Failed: 0, StartedAt: now,
	}).Error; err != nil {
		t.Fatalf("seed legacy domain check run: %v", err)
	}

	// 双次 AutoMigrate 升级并验证幂等性。
	for pass := 1; pass <= 2; pass++ {
		if err := AutoMigrate(conn); err != nil {
			t.Fatalf("legacy upgrade pass %d AutoMigrate failed: %v", pass, err)
		}
	}
	assertT15IndexesExist(t, conn)

	// 验证存量数据完整保留且 T15 新列均已就位并具备合理默认值。
	var refreshJob models.RemoteRefreshJob
	if err := conn.First(&refreshJob).Error; err != nil {
		t.Fatalf("load upgraded refresh job: %v", err)
	}
	if refreshJob.Total != 5 || refreshJob.Succeeded != 4 || refreshJob.HasPersistedItems || refreshJob.Revision < 1 {
		t.Fatalf("unexpected upgraded refresh job: %+v", refreshJob)
	}

	var importJob models.RemoteImportJob
	if err := conn.First(&importJob).Error; err != nil {
		t.Fatalf("load upgraded import job: %v", err)
	}
	if importJob.Total != 10 || importJob.Created != 10 || importJob.Revision < 1 {
		t.Fatalf("unexpected upgraded import job: %+v", importJob)
	}

	var checkRun models.DomainCheckRun
	if err := conn.First(&checkRun).Error; err != nil {
		t.Fatalf("load upgraded domain check run: %v", err)
	}
	if checkRun.Total != 3 || checkRun.Passed != 3 || checkRun.Revision < 1 || checkRun.InitiatorUserID != nil {
		t.Fatalf("unexpected upgraded domain check run: %+v", checkRun)
	}
}
