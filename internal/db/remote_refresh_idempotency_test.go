package db

import (
	"path/filepath"
	"testing"

	"jovemail/internal/config"
	"jovemail/internal/models"
)

func TestRemoteRefreshIdempotencyDoubleAutoMigratePreservesPartialUniqueIndex(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "refresh-idempotency.db")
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
		var idxCount int64
		if err := conn.Raw(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_remote_refresh_jobs_owner_family_request_id'`).Scan(&idxCount).Error; err != nil {
			t.Fatalf("pass %d query sqlite_master: %v", pass, err)
		}
		if idxCount != 1 {
			t.Fatalf("pass %d expected partial unique index to exist, got %d", pass, idxCount)
		}
	}

	// 空 request_id 允许同 owner+family 多条并存。
	for i := 0; i < 2; i++ {
		row := models.RemoteRefreshJob{OwnerID: 1, Family: models.RemoteFamilyGmail, Status: "running", Total: 1}
		if err := conn.Create(&row).Error; err != nil {
			t.Fatalf("empty request_id row %d failed: %v", i, err)
		}
	}

	// 同一 request_id 在不同 family 下互不冲突。
	gmailRow := models.RemoteRefreshJob{
		OwnerID:            1,
		Family:             models.RemoteFamilyGmail,
		RequestID:          "req-dual-001",
		RequestFingerprint: "fp-gmail",
		Status:             "running",
		Total:              1,
	}
	if err := conn.Create(&gmailRow).Error; err != nil {
		t.Fatalf("gmail request_id create failed: %v", err)
	}
	outlookRow := models.RemoteRefreshJob{
		OwnerID:            1,
		Family:             models.RemoteFamilyOutlook,
		RequestID:          "req-dual-001",
		RequestFingerprint: "fp-outlook",
		Status:             "running",
		Total:              1,
	}
	if err := conn.Create(&outlookRow).Error; err != nil {
		t.Fatalf("outlook same request_id create failed: %v", err)
	}

	// 同 owner+family+request_id 重复插入必须被部分唯一索引拦截。
	dup := models.RemoteRefreshJob{
		OwnerID:            1,
		Family:             models.RemoteFamilyGmail,
		RequestID:          "req-dual-001",
		RequestFingerprint: "fp-gmail-2",
		Status:             "running",
		Total:              1,
	}
	if err := conn.Create(&dup).Error; err == nil {
		t.Fatal("expected unique violation on duplicate (owner_id, family, request_id), got nil")
	}
}
