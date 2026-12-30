package db

import (
	"path/filepath"
	"testing"
	"time"

	"jovemail/internal/config"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

var expectedT16SQLiteIndexes = []string{
	"idx_export_jobs_scope_initiator_req",
	"idx_export_jobs_scope_initiator_accepted_id",
	"idx_export_jobs_scope_initiator_module_status",
	"idx_export_jobs_queue",
	"idx_export_jobs_lease",
	"idx_export_jobs_file_expires",
	"idx_export_objects_state_delete_after",
	"idx_export_objects_job_purpose",
}

func assertT16TablesAndIndexesExist(t *testing.T, conn *gorm.DB) {
	t.Helper()

	for _, model := range []any{
		&models.UserPermissionRevocation{},
		&models.ExportJob{},
		&models.ExportJobScopeTarget{},
		&models.ExportObject{},
	} {
		if !conn.Migrator().HasTable(model) {
			t.Fatalf("expected table for %T to exist after AutoMigrate", model)
		}
	}

	for _, idxName := range expectedT16SQLiteIndexes {
		var count int64
		if err := conn.Raw(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?`, idxName).Scan(&count).Error; err != nil {
			t.Fatalf("query sqlite_master for %s: %v", idxName, err)
		}
		if count != 1 {
			t.Fatalf("expected index %s to exist once, got %d", idxName, count)
		}
	}

	// 验证 migration 000034 已记录到 schema_migrations。
	var migCount int64
	if err := conn.Raw(`SELECT COUNT(*) FROM schema_migrations WHERE version = 34`).Scan(&migCount).Error; err != nil {
		t.Fatalf("query schema_migrations version 34: %v", err)
	}
	if migCount != 1 {
		t.Fatalf("expected schema_migrations version 34 recorded once, got %d", migCount)
	}

	// 验证 idx_export_jobs_scope_initiator_req 确为 UNIQUE 索引。
	type sqliteIndexRow struct {
		Name   string `gorm:"column:name"`
		Unique int    `gorm:"column:unique"`
	}
	var idxRows []sqliteIndexRow
	if err := conn.Raw(`PRAGMA index_list('export_jobs')`).Scan(&idxRows).Error; err != nil {
		t.Fatalf("pragma index_list export_jobs: %v", err)
	}
	foundUnique := false
	for _, r := range idxRows {
		if r.Name == "idx_export_jobs_scope_initiator_req" && r.Unique == 1 {
			foundUnique = true
			break
		}
	}
	if !foundUnique {
		t.Fatalf("idx_export_jobs_scope_initiator_req missing or not UNIQUE: %+v", idxRows)
	}
}

func TestExportMigrationFreshAndDoubleAutoMigrateAndConstraints(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "t16-fresh.db")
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

	// 全新空库双次 AutoMigrate 幂等性验证。
	for pass := 1; pass <= 2; pass++ {
		if err := AutoMigrate(conn); err != nil {
			t.Fatalf("pass %d AutoMigrate failed: %v", pass, err)
		}
		assertT16TablesAndIndexesExist(t, conn)
	}

	now := time.Now().UTC()
	newJob := func(scope string, initiatorID uint, reqID string) models.ExportJob {
		return models.ExportJob{
			Scope:              scope,
			InitiatorID:        initiatorID,
			Dataset:            models.ExportResourceAdminOrders,
			RequiredModule:     "orders",
			RequestID:          reqID,
			RequestFingerprint: "fp-" + reqID,
			AcceptedAt:         now,
			QueuedAt:           now,
			ScopeMode:          models.ExportScopeModeMatching,
			Format:             models.ExportFormatXLSX,
			ProjectionVersion:  1,
			ColumnsJSON:        `["order_no","amount_cents"]`,
			Status:             models.ExportStatusQueued,
			FileStatus:         models.ExportFileStatusNone,
		}
	}

	// 验证 export_jobs (scope, initiator_id, request_id) 唯一索引冲突。
	job1 := newJob(models.ExportScopeAdmin, 7, "req-001")
	if err := conn.Create(&job1).Error; err != nil {
		t.Fatalf("create export job 1 failed: %v", err)
	}
	dupJob := newJob(models.ExportScopeAdmin, 7, "req-001")
	if err := conn.Create(&dupJob).Error; err == nil {
		t.Fatal("expected unique index violation on duplicate (scope, initiator_id, request_id), got nil")
	}

	// 任一维度不同均应允许并存。
	for _, variant := range []models.ExportJob{
		newJob(models.ExportScopeApp, 7, "req-001"),
		newJob(models.ExportScopeAdmin, 8, "req-001"),
		newJob(models.ExportScopeAdmin, 7, "req-002"),
	} {
		v := variant
		if err := conn.Create(&v).Error; err != nil {
			t.Fatalf("distinct (scope=%s, initiator=%d, req=%s) should succeed: %v", v.Scope, v.InitiatorID, v.RequestID, err)
		}
	}

	// 验证 user_permission_revocations 复合主键 (user_id, permission)。
	rev1 := models.UserPermissionRevocation{
		UserID:        7,
		Permission:    "orders",
		RevocationGen: 1,
		RevokedAt:     now,
		UpdatedAt:     now,
	}
	if err := conn.Create(&rev1).Error; err != nil {
		t.Fatalf("create revocation 1 failed: %v", err)
	}
	dupRev := models.UserPermissionRevocation{
		UserID:        7,
		Permission:    "orders",
		RevocationGen: 2,
		RevokedAt:     now,
		UpdatedAt:     now,
	}
	if err := conn.Create(&dupRev).Error; err == nil {
		t.Fatal("expected composite primary key violation on duplicate (user_id, permission), got nil")
	}
	// 同用户不同权限、不同用户同权限允许并存。
	for _, rev := range []models.UserPermissionRevocation{
		{UserID: 7, Permission: "exports", RevocationGen: 1, RevokedAt: now, UpdatedAt: now},
		{UserID: 8, Permission: "orders", RevocationGen: 1, RevokedAt: now, UpdatedAt: now},
	} {
		r := rev
		if err := conn.Create(&r).Error; err != nil {
			t.Fatalf("distinct revocation (%d, %s) should succeed: %v", r.UserID, r.Permission, err)
		}
	}

	// 验证 export_job_scope_targets 复合主键 (job_id, target_id)。
	if err := conn.Create(&models.ExportJobScopeTarget{JobID: job1.ID, TargetID: 100}).Error; err != nil {
		t.Fatalf("create scope target failed: %v", err)
	}
	if err := conn.Create(&models.ExportJobScopeTarget{JobID: job1.ID, TargetID: 100}).Error; err == nil {
		t.Fatal("expected composite primary key violation on duplicate (job_id, target_id), got nil")
	}

	// 验证 export_objects.object_key 唯一约束。
	jobID := job1.ID
	obj1 := models.ExportObject{
		ObjectKey: "snapshots/0123456789abcdef0123456789abcdef.snap",
		Purpose:   models.ExportObjectPurposeSnapshot,
		JobID:     &jobID,
		State:     models.ExportObjectStateActive,
	}
	if err := conn.Create(&obj1).Error; err != nil {
		t.Fatalf("create export object 1 failed: %v", err)
	}
	dupObj := models.ExportObject{
		ObjectKey: obj1.ObjectKey,
		Purpose:   models.ExportObjectPurposeSnapshot,
		JobID:     &jobID,
		State:     models.ExportObjectStateActive,
	}
	if err := conn.Create(&dupObj).Error; err == nil {
		t.Fatal("expected unique violation on duplicate export_objects.object_key, got nil")
	}
}

type legacyPreT16SystemQuotaSettings struct {
	ID                   uint `gorm:"primaryKey"`
	StorageWarnPercent   int  `gorm:"not null;default:80"`
	ExportRetentionHours int  `gorm:"not null;default:24"`
	Revision             int64
	CreatedAt            time.Time
	UpdatedAt            time.Time
}

func (legacyPreT16SystemQuotaSettings) TableName() string { return "system_quota_settings" }

func TestExportMigrationLegacyUpgradePreservesDataAndAddsT16Schema(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "t16-legacy.db")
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

	// 模拟已处于 T15（000033）版本的存量库，且尚不存在 000034 的 4 张表。
	if err := ensureSchemaMigrations(conn, "sqlite"); err != nil {
		t.Fatalf("ensure schema_migrations: %v", err)
	}
	for v := 1; v <= 33; v++ {
		if err := conn.Exec(`INSERT INTO schema_migrations (version, name) VALUES (?, ?)`, v, "pre_t16").Error; err != nil {
			t.Fatalf("seed migration %d: %v", v, err)
		}
	}
	if err := conn.AutoMigrate(&legacyPreT16SystemQuotaSettings{}); err != nil {
		t.Fatalf("seed legacy system_quota_settings: %v", err)
	}
	if err := conn.Create(&legacyPreT16SystemQuotaSettings{
		ID:                   1,
		StorageWarnPercent:   85,
		ExportRetentionHours: 48,
		Revision:             3,
	}).Error; err != nil {
		t.Fatalf("insert legacy quota settings: %v", err)
	}

	// 双次 AutoMigrate 升级到 000034 并核对幂等。
	for pass := 1; pass <= 2; pass++ {
		if err := AutoMigrate(conn); err != nil {
			t.Fatalf("legacy upgrade pass %d AutoMigrate failed: %v", pass, err)
		}
	}
	assertT16TablesAndIndexesExist(t, conn)

	// 验证存量配置完整保留，且 4 张新表可正常读写。
	var quota models.SystemQuotaSettings
	if err := conn.First(&quota, 1).Error; err != nil {
		t.Fatalf("load upgraded system_quota_settings: %v", err)
	}
	if quota.StorageWarnPercent != 85 || quota.ExportRetentionHours != 48 || quota.Revision != 3 {
		t.Fatalf("legacy system_quota_settings altered after upgrade: %+v", quota)
	}

	now := time.Now().UTC()
	if err := conn.Create(&models.UserPermissionRevocation{
		UserID:        11,
		Permission:    "users",
		RevocationGen: 1,
		RevokedAt:     now,
		UpdatedAt:     now,
	}).Error; err != nil {
		t.Fatalf("write revocation after upgrade: %v", err)
	}
}
