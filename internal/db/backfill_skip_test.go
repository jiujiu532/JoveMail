package db

import (
	"path/filepath"
	"testing"
	"time"

	"jovemail/internal/config"
	"jovemail/internal/models"
)

func TestBackfillMessageDailyStatsSkipsWhenNonEmpty(t *testing.T) {
	database, err := Open(config.Config{
		DatabaseDriver: "sqlite",
		DatabaseURL:    filepath.Join(t.TempDir(), "backfill-skip.db"),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer closeGormDB(t, database)
	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}

	// 先写入一条 stats，再插入不会被 backfill 扫到的 messages 时间戳。
	now := time.Now()
	if err := database.Create(&models.MessageDailyStat{
		Day:          "2000-01-01",
		MessageCount: 1,
		CreatedAt:    now,
		UpdatedAt:    now,
	}).Error; err != nil {
		t.Fatal(err)
	}
	// 插入 message：若错误地全表扫，会写入当天 day 的统计。
	msgDay := now.Local().Format("2006-01-02")
	if err := database.Create(&models.Message{
		ID: "skip-backfill-1", Recipient: "a@b.c", RecipientDomain: "b.c", RootDomain: "b.c",
		FromAddress: "x@y.z", Subject: "s", ExpiresAt: now.Add(time.Hour), CreatedAt: now,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := BackfillMessageDailyStats(database); err != nil {
		t.Fatal(err)
	}
	var count int64
	if err := database.Model(&models.MessageDailyStat{}).Where("day = ?", msgDay).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("expected backfill skip when stats non-empty, but found day=%s rows=%d", msgDay, count)
	}
	var sentinel models.MessageDailyStat
	if err := database.First(&sentinel, "day = ?", "2000-01-01").Error; err != nil {
		t.Fatal(err)
	}
	if sentinel.MessageCount != 1 {
		t.Fatalf("sentinel mutated: %#v", sentinel)
	}
}

func TestBackfillMessageDailyStatsRunsWhenEmpty(t *testing.T) {
	database, err := Open(config.Config{
		DatabaseDriver: "sqlite",
		DatabaseURL:    filepath.Join(t.TempDir(), "backfill-empty.db"),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer closeGormDB(t, database)
	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}
	// 清掉 AutoMigrate 可能产生的 stats（当前应为空）
	if err := database.Where("1 = 1").Delete(&models.MessageDailyStat{}).Error; err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	day := now.Local().Format("2006-01-02")
	if err := database.Create(&models.Message{
		ID: "backfill-empty-1", Recipient: "a@b.c", RecipientDomain: "b.c", RootDomain: "b.c",
		FromAddress: "x@y.z", Subject: "s", ExpiresAt: now.Add(time.Hour), CreatedAt: now,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := BackfillMessageDailyStats(database); err != nil {
		t.Fatal(err)
	}
	var row models.MessageDailyStat
	if err := database.First(&row, "day = ?", day).Error; err != nil {
		t.Fatalf("expected backfill to create day=%s: %v", day, err)
	}
	if row.MessageCount < 1 {
		t.Fatalf("message_count=%d", row.MessageCount)
	}
}

func TestBackfillMessageDailyStatsExcludesRemoteAndPublicMessages(t *testing.T) {
	database, err := Open(config.Config{
		DatabaseDriver: "sqlite",
		DatabaseURL:    filepath.Join(t.TempDir(), "backfill-isolation.db"),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer closeGormDB(t, database)
	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}
	if err := database.Where("1 = 1").Delete(&models.MessageDailyStat{}).Error; err != nil {
		t.Fatal(err)
	}

	now := time.Now()
	day := now.Local().Format("2006-01-02")
	owner := models.User{
		Email:         "backfill-owner@example.test",
		PasswordHash:  "hash",
		EmailVerified: true,
		Role:          models.UserRoleUser,
		Enabled:       true,
	}
	if err := database.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	remoteConn := models.RemoteConnection{
		OwnerID:      owner.ID,
		ProviderKind: "microsoft_graph",
		Address:      "r@outlook.com",
		Status:       "ready",
	}
	if err := database.Create(&remoteConn).Error; err != nil {
		t.Fatal(err)
	}
	publicBox := models.PublicMailbox{
		OwnerID:          owner.ID,
		SourceID:         "mailtm",
		Address:          "p@public.test",
		CredentialOrigin: "none",
	}
	if err := database.Create(&publicBox).Error; err != nil {
		t.Fatal(err)
	}
	rows := []models.Message{
		{
			ID: "firstparty-only-1", Recipient: "a@domain.test", RecipientDomain: "domain.test", RootDomain: "domain.test",
			FromAddress: "x@y.z", Subject: "first-party", ExpiresAt: now.Add(time.Hour), CreatedAt: now,
		},
		{
			ID: "remote-msg-1", Recipient: "r@outlook.com", RecipientDomain: "outlook.com", RootDomain: "outlook.com",
			FromAddress: "x@y.z", Subject: "remote", RemoteConnectionID: &remoteConn.ID,
			ExpiresAt: now.Add(time.Hour), CreatedAt: now,
		},
		{
			ID: "public-msg-1", Recipient: "p@public.test", RecipientDomain: "public.test", RootDomain: "public.test",
			FromAddress: "x@y.z", Subject: "public", PublicMailboxID: &publicBox.ID,
			ExpiresAt: now.Add(time.Hour), CreatedAt: now,
		},
	}
	for i := range rows {
		if err := database.Create(&rows[i]).Error; err != nil {
			t.Fatal(err)
		}
	}

	if err := BackfillMessageDailyStats(database); err != nil {
		t.Fatal(err)
	}
	var stat models.MessageDailyStat
	if err := database.First(&stat, "day = ?", day).Error; err != nil {
		t.Fatalf("expected backfill stat for day=%s: %v", day, err)
	}
	if stat.MessageCount != 1 {
		t.Fatalf("message_count = %d, want 1 (only first-party messages)", stat.MessageCount)
	}
}
