package remotesync

import (
	"context"
	"strconv"
	"testing"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/secret"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func newTombstoneSyncDB(t *testing.T) (*gorm.DB, *secret.Cipher) {
	t.Helper()
	db, err := gorm.Open(sqlite.Open("file:"+t.Name()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(
		&models.RemoteConnection{},
		&models.RemotePool{},
		&models.RemotePoolAssignment{},
		&models.Message{},
		&models.RemoteMessageTombstone{},
	); err != nil {
		t.Fatal(err)
	}
	ciph, err := secret.New("unit-test-secret-key")
	if err != nil {
		t.Fatal(err)
	}
	return db, ciph
}

func TestTombstoneSkipsSelfBoundSync(t *testing.T) {
	db, ciph := newTombstoneSyncDB(t)
	sealed, _ := ciph.Seal("refresh")
	conn := models.RemoteConnection{
		OwnerID: 9, ProviderKind: "microsoft_graph", Address: "tomb@outlook.com",
		SecretCipher: sealed, SecretKind: "oauth_refresh", AccessMode: models.RemoteAccessModeSelfBound,
	}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	providerKey := "graph:" + strconv.FormatUint(uint64(conn.ID), 10) + ":mid-1"
	if err := db.Create(&models.RemoteMessageTombstone{
		RemoteConnectionID: conn.ID, ProviderMessageKey: providerKey,
	}).Error; err != nil {
		t.Fatal(err)
	}
	runner := &Runner{
		DB: db, Secrets: ciph,
		GraphTokenFunc: func(ctx context.Context, clientID, refreshToken, scope string) (TokenRefreshResult, error) {
			return TokenRefreshResult{AccessToken: "access"}, nil
		},
		GraphListFunc: func(ctx context.Context, accessToken string, top int) ([]graphMessage, error) {
			var gm graphMessage
			gm.ID = "mid-1"
			gm.Subject = "tombstoned"
			return []graphMessage{gm}, nil
		},
	}
	res, err := runner.SyncConnection(context.Background(), conn.ID, 9)
	if err != nil {
		t.Fatal(err)
	}
	if res.Imported != 0 || !res.Complete || res.StoppedReason != "" {
		t.Fatalf("expected completed tombstone skip, got %+v", res)
	}
	var msgs int64
	db.Model(&models.Message{}).Where("remote_connection_id = ?", conn.ID).Count(&msgs)
	if msgs != 0 {
		t.Fatalf("messages=%d", msgs)
	}
}

func TestPullAllIgnoresTombstoneAndClearsIt(t *testing.T) {
	db, ciph := newTombstoneSyncDB(t)
	sealed, _ := ciph.Seal("refresh")
	conn := models.RemoteConnection{
		OwnerID: 11, ProviderKind: "microsoft_graph", Address: "pull@outlook.com",
		SecretCipher: sealed, SecretKind: "oauth_refresh", AccessMode: models.RemoteAccessModeSelfBound,
	}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	providerKey := "graph:" + strconv.FormatUint(uint64(conn.ID), 10) + ":mid-1"
	if err := db.Create(&models.RemoteMessageTombstone{
		RemoteConnectionID: conn.ID, ProviderMessageKey: providerKey,
	}).Error; err != nil {
		t.Fatal(err)
	}
	runner := &Runner{
		DB: db, Secrets: ciph,
		GraphTokenFunc: func(ctx context.Context, clientID, refreshToken, scope string) (TokenRefreshResult, error) {
			return TokenRefreshResult{AccessToken: "access"}, nil
		},
		GraphListFunc: func(ctx context.Context, accessToken string, top int) ([]graphMessage, error) {
			var gm graphMessage
			gm.ID = "mid-1"
			gm.Subject = "back"
			return []graphMessage{gm}, nil
		},
	}
	res, err := runner.PullAll(context.Background(), conn.ID, 11)
	if err != nil {
		t.Fatal(err)
	}
	if res.Imported != 1 {
		t.Fatalf("imported=%d", res.Imported)
	}
	var tombs, msgs int64
	db.Model(&models.RemoteMessageTombstone{}).Where("remote_connection_id = ?", conn.ID).Count(&tombs)
	db.Model(&models.Message{}).Where("provider_message_key = ?", providerKey).Count(&msgs)
	if tombs != 0 {
		t.Fatalf("tombstones=%d", tombs)
	}
	if msgs != 1 {
		t.Fatalf("messages=%d", msgs)
	}
}

func TestPullAllStopsOnStorageGateAndKeepsImported(t *testing.T) {
	db, ciph := newTombstoneSyncDB(t)
	sealed, _ := ciph.Seal("refresh")
	conn := models.RemoteConnection{
		OwnerID: 12, ProviderKind: "microsoft_graph", Address: "gate@outlook.com",
		SecretCipher: sealed, SecretKind: "oauth_refresh", AccessMode: models.RemoteAccessModeSelfBound,
	}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	allowed := 1
	runner := &Runner{
		DB: db, Secrets: ciph,
		GraphTokenFunc: func(ctx context.Context, clientID, refreshToken, scope string) (TokenRefreshResult, error) {
			return TokenRefreshResult{AccessToken: "access"}, nil
		},
		GraphListFunc: func(ctx context.Context, accessToken string, top int) ([]graphMessage, error) {
			var first, second graphMessage
			first.ID, first.Subject = "mid-1", "one"
			second.ID, second.Subject = "mid-2", "two"
			return []graphMessage{first, second}, nil
		},
		StorageGate: func(*gorm.DB, uint, int64) error {
			if allowed <= 0 {
				return ErrStorageExhausted
			}
			allowed--
			return nil
		},
	}
	res, err := runner.PullAll(context.Background(), conn.ID, 12)
	if err != nil {
		t.Fatal(err)
	}
	if res.Imported != 1 || res.StoppedReason != pullAllStoppedStorage {
		t.Fatalf("result=%+v", res)
	}
	var msgs int64
	db.Model(&models.Message{}).Where("remote_connection_id = ?", conn.ID).Count(&msgs)
	if msgs != 1 {
		t.Fatalf("kept=%d", msgs)
	}
}

func TestSyncStopsOnQuotaExhaustedWithoutLastError(t *testing.T) {
	db, ciph := newTombstoneSyncDB(t)
	sealed, _ := ciph.Seal("refresh")
	conn := models.RemoteConnection{
		OwnerID: 12, ProviderKind: "microsoft_graph", Address: "quota-sync@outlook.com",
		SecretCipher: sealed, SecretKind: "oauth_refresh", AccessMode: models.RemoteAccessModeSelfBound,
		Status: "healthy",
	}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	runner := &Runner{
		DB: db, Secrets: ciph,
		GraphTokenFunc: func(ctx context.Context, clientID, refreshToken, scope string) (TokenRefreshResult, error) {
			return TokenRefreshResult{AccessToken: "access"}, nil
		},
		GraphListFunc: func(ctx context.Context, accessToken string, top int) ([]graphMessage, error) {
			var gm graphMessage
			gm.ID, gm.Subject = "mid-1", "blocked"
			return []graphMessage{gm}, nil
		},
		StorageGate: func(*gorm.DB, uint, int64) error {
			return &quota.ErrQuotaExhausted{Dimension: quota.DimStorageBytes, Used: 50, Limit: 50}
		},
	}
	res, err := runner.SyncConnection(context.Background(), conn.ID, 12)
	if err != nil {
		t.Fatalf("storage stop must not fail the sync: %v", err)
	}
	if res.Imported != 0 || res.Complete || res.StoppedReason != pullAllStoppedStorage {
		t.Fatalf("expected storage interruption, got %+v", res)
	}
	var reloaded models.RemoteConnection
	if err := db.First(&reloaded, conn.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.LastError != "" {
		t.Fatalf("LastError=%q, want empty (no provider/quota prose)", reloaded.LastError)
	}
	if reloaded.Status != "healthy" {
		t.Fatalf("status=%q, want healthy after storage skip", reloaded.Status)
	}
	var msgs int64
	db.Model(&models.Message{}).Where("remote_connection_id = ?", conn.ID).Count(&msgs)
	if msgs != 0 {
		t.Fatalf("messages=%d, want 0", msgs)
	}
}

func TestTombstoneDoesNotSkipPoolSync(t *testing.T) {
	db, ciph := newTombstoneSyncDB(t)
	sealed, _ := ciph.Seal("refresh")
	pool := models.RemotePool{Family: models.RemoteFamilyOutlook, Name: "p", Enabled: true}
	if err := db.Create(&pool).Error; err != nil {
		t.Fatal(err)
	}
	conn := models.RemoteConnection{
		OwnerID: 1, ProviderKind: "microsoft_graph", Address: "pool@outlook.com",
		SecretCipher: sealed, SecretKind: "oauth_refresh",
		AccessMode: models.RemoteAccessModePool, PoolID: &pool.ID,
		InventoryStatus: models.RemotePoolInventoryAssigned, AccessGeneration: 2,
	}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	end := time.Now().Add(time.Hour)
	assignment := models.RemotePoolAssignment{ExpiresAt: &end,
		PoolID: pool.ID, RemoteConnectionID: conn.ID, UserID: 4,
		Status: models.RemoteAssignmentStatusActive, Generation: 2, AssignedAt: time.Now().Add(-time.Hour),
	}
	if err := db.Create(&assignment).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.RemoteMessageTombstone{
		RemoteConnectionID: conn.ID,
		ProviderMessageKey: "graph:" + strconv.FormatUint(uint64(conn.ID), 10) + ":mid-1",
	}).Error; err != nil {
		t.Fatal(err)
	}
	runner := &Runner{
		StorageGate: func(*gorm.DB, uint, int64) error { t.Fatal("pool charged to user"); return ErrStorageExhausted },
		DB:          db, Secrets: ciph,
		GraphTokenFunc: func(ctx context.Context, clientID, refreshToken, scope string) (TokenRefreshResult, error) {
			return TokenRefreshResult{AccessToken: "access"}, nil
		},
		GraphListFunc: func(ctx context.Context, accessToken string, top int) ([]graphMessage, error) {
			var gm graphMessage
			gm.ID = "mid-1"
			gm.Subject = "pool"
			gm.ReceivedDateTime = time.Now().UTC().Format(time.RFC3339)
			return []graphMessage{gm}, nil
		},
	}
	res, err := runner.SyncConnection(context.Background(), conn.ID, 4)
	if err != nil {
		t.Fatal(err)
	}
	if res.Imported != 1 {
		t.Fatalf("imported=%d, tombstone must not skip pool sync", res.Imported)
	}
}
