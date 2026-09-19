package db

import (
	"testing"
	"time"

	"jovemail/internal/models"
)

func TestEnsureRemotePoolSchemaBackfillsSelfBoundAndActiveAssignmentUnique(t *testing.T) {
	database := openSQLiteTestDB(t)
	if err := database.AutoMigrate(
		&models.User{},
		&models.RemotePool{},
		&models.RemoteConnection{},
		&models.RemotePoolAssignment{},
	); err != nil {
		t.Fatal(err)
	}
	_ = database.Exec(`DROP INDEX IF EXISTS ` + remotePoolActiveAssignmentIndex).Error

	owner := models.User{Email: "pool-owner@example.test", PasswordHash: "hash", Role: models.UserRoleUser, Enabled: true}
	userB := models.User{Email: "pool-user@example.test", PasswordHash: "hash", Role: models.UserRoleUser, Enabled: true}
	if err := database.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	if err := database.Create(&userB).Error; err != nil {
		t.Fatal(err)
	}
	if err := database.Exec(
		`INSERT INTO remote_connections (owner_id, provider_kind, address, status, secret_kind, access_mode, created_at, updated_at)
		 VALUES (?, 'gmail_imap', 'legacy@gmail.com', 'ready', 'app_password', '', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
		owner.ID,
	).Error; err != nil {
		t.Fatal(err)
	}
	pool := models.RemotePool{Family: models.RemoteFamilyGmail, Name: "gmail-pool", Enabled: true}
	if err := database.Create(&pool).Error; err != nil {
		t.Fatal(err)
	}
	conn := models.RemoteConnection{
		OwnerID: owner.ID, ProviderKind: "gmail_imap", Address: "pool@gmail.com",
		AccessMode: models.RemoteAccessModePool, PoolID: &pool.ID, InventoryStatus: models.RemotePoolInventoryAssigned,
	}
	if err := database.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	if err := database.Exec(
		`INSERT INTO remote_pool_assignments (pool_id, remote_connection_id, user_id, status, generation, assigned_at, created_at, updated_at)
		 VALUES (?, ?, ?, 'active', 1, ?, ?, ?)`,
		pool.ID, conn.ID, owner.ID, now, now, now,
	).Error; err != nil {
		t.Fatal(err)
	}
	if err := database.Exec(
		`INSERT INTO remote_pool_assignments (pool_id, remote_connection_id, user_id, status, generation, assigned_at, created_at, updated_at)
		 VALUES (?, ?, ?, 'active', 2, ?, ?, ?)`,
		pool.ID, conn.ID, userB.ID, now, now, now,
	).Error; err != nil {
		t.Fatal(err)
	}
	var before int64
	if err := database.Model(&models.RemotePoolAssignment{}).Where("remote_connection_id = ? AND status = ?", conn.ID, models.RemoteAssignmentStatusActive).Count(&before).Error; err != nil {
		t.Fatal(err)
	}
	if before != 2 {
		t.Fatalf("fixture active assignments = %d, want 2", before)
	}

	if err := EnsureRemotePoolSchema(database); err != nil {
		t.Fatal(err)
	}

	var legacy models.RemoteConnection
	if err := database.Where("address = ?", "legacy@gmail.com").First(&legacy).Error; err != nil {
		t.Fatal(err)
	}
	if legacy.AccessMode != models.RemoteAccessModeSelfBound {
		t.Fatalf("legacy access_mode = %q, want self_bound", legacy.AccessMode)
	}
	var after int64
	if err := database.Model(&models.RemotePoolAssignment{}).Where("remote_connection_id = ? AND status = ?", conn.ID, models.RemoteAssignmentStatusActive).Count(&after).Error; err != nil {
		t.Fatal(err)
	}
	if after != 1 {
		t.Fatalf("deduped active assignments = %d, want 1", after)
	}
	assertIndex(t, database, "remote_pool_assignments", remotePoolActiveAssignmentIndex)
	if err := database.Create(&models.RemotePoolAssignment{
		PoolID: pool.ID, RemoteConnectionID: conn.ID, UserID: userB.ID,
		Status: models.RemoteAssignmentStatusActive, Generation: 3, AssignedAt: now,
	}).Error; err == nil {
		t.Fatal("expected partial unique to reject a second active assignment")
	}
	if err := database.Create(&models.RemotePoolAssignment{
		PoolID: pool.ID, RemoteConnectionID: conn.ID, UserID: userB.ID,
		Status: models.RemoteAssignmentStatusReturned, Generation: 1, AssignedAt: now, ReturnedAt: &now,
	}).Error; err != nil {
		t.Fatalf("returned history should coexist: %v", err)
	}
}

func TestEnsureRemotePoolSchemaLiveClaimGenerationUnique(t *testing.T) {
	database := openSQLiteTestDB(t)
	if err := database.AutoMigrate(&models.RemoteLiveMailClaim{}); err != nil {
		t.Fatal(err)
	}
	_ = database.Exec(`DROP INDEX IF EXISTS ` + remoteLiveClaimGenerationUnique).Error
	if err := database.Exec(`CREATE UNIQUE INDEX IF NOT EXISTS ` + remoteLiveClaimLegacyUnique + `
		ON remote_live_mail_claims(remote_connection_id, provider_message_id)`).Error; err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	if err := database.Create(&models.RemoteLiveMailClaim{
		RemoteConnectionID: 9, ProviderMessageID: "imap-uid-1", OwnerID: 4,
		AccessGeneration: 0, ClaimedAt: now, ExpiresAt: now.Add(time.Hour),
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := database.Create(&models.RemoteLiveMailClaim{
		RemoteConnectionID: 9, ProviderMessageID: "imap-uid-1", OwnerID: 5,
		AccessGeneration: 2, ClaimedAt: now, ExpiresAt: now.Add(time.Hour),
	}).Error; err == nil {
		t.Fatal("legacy unique should reject same connection+pid across generations")
	}

	if err := EnsureRemotePoolSchema(database); err != nil {
		t.Fatal(err)
	}
	if database.Migrator().HasIndex(&models.RemoteLiveMailClaim{}, remoteLiveClaimLegacyUnique) {
		var indexNames []string
		if err := database.Raw("SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name").Scan(&indexNames).Error; err != nil {
			t.Fatal(err)
		}
		t.Fatalf("legacy live claim unique index should be dropped; indexes=%v", indexNames)
	}
	assertIndex(t, database, "remote_live_mail_claims", remoteLiveClaimGenerationUnique)

	if err := database.Create(&models.RemoteLiveMailClaim{
		RemoteConnectionID: 9, ProviderMessageID: "imap-uid-1", OwnerID: 5,
		AccessGeneration: 2, ClaimedAt: now, ExpiresAt: now.Add(time.Hour),
	}).Error; err != nil {
		t.Fatalf("new generation claim should be allowed: %v", err)
	}
	if err := database.Create(&models.RemoteLiveMailClaim{
		RemoteConnectionID: 9, ProviderMessageID: "imap-uid-1", OwnerID: 6,
		AccessGeneration: 2, ClaimedAt: now, ExpiresAt: now.Add(time.Hour),
	}).Error; err == nil {
		t.Fatal("same generation must stay unique")
	}
}
