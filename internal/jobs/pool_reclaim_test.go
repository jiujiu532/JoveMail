package jobs

import (
	"testing"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/remotepool"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func openPoolReclaimTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open("file:"+t.Name()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(
		&models.User{},
		&models.RemotePool{},
		&models.RemoteConnection{},
		&models.RemotePoolAssignment{},
		&models.Message{},
	); err != nil {
		t.Fatal(err)
	}
	return db
}

func TestReclaimExpiredPoolLeaseLeavesMessagesAndSkipsNullOrFuture(t *testing.T) {
	db := openPoolReclaimTestDB(t)
	svc := remotepool.NewService(db)
	owner := models.User{Email: "owner@example.test", PasswordHash: "hash", Role: models.UserRoleUser, Enabled: true}
	user := models.User{Email: "tenant@example.test", PasswordHash: "hash", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	pool := models.RemotePool{Family: models.RemoteFamilyOutlook, Name: "outlook-pool", Enabled: true}
	if err := db.Create(&pool).Error; err != nil {
		t.Fatal(err)
	}

	seedConn := func(address string) models.RemoteConnection {
		t.Helper()
		poolID := pool.ID
		conn := models.RemoteConnection{
			OwnerID: owner.ID, ProviderKind: "microsoft_graph", Address: address,
			AccessMode: models.RemoteAccessModePool, PoolID: &poolID,
			InventoryStatus: models.RemotePoolInventoryAvailable, Status: "ready",
		}
		if err := db.Create(&conn).Error; err != nil {
			t.Fatal(err)
		}
		return conn
	}

	expiredConn := seedConn("expired@outlook.com")
	futureConn := seedConn("future@outlook.com")
	openConn := seedConn("open@outlook.com")

	expired, err := svc.Assign(pool.ID, expiredConn.ID, user.ID, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	future, err := svc.Assign(pool.ID, futureConn.ID, user.ID, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	openEnded, err := svc.Assign(pool.ID, openConn.ID, user.ID, time.Hour)
	if err != nil {
		t.Fatal(err)
	}

	if err := db.Model(openEnded).Update("expires_at", nil).Error; err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	past := now.Add(-time.Hour)
	later := now.Add(2 * time.Hour)
	if err := db.Model(expired).Update("expires_at", past).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(future).Update("expires_at", later).Error; err != nil {
		t.Fatal(err)
	}

	ownerID := owner.ID
	assignmentID := expired.ID
	msg := models.Message{
		ID: "expired-lease-msg", Recipient: expiredConn.Address, RecipientLocal: "expired",
		RecipientDomain: "outlook.com", RootDomain: "outlook.com",
		OwnerID: &ownerID, RemoteConnectionID: &expiredConn.ID, RemoteAssignmentID: &assignmentID,
		AccessGeneration: expired.Generation, ProviderMessageKey: "graph:expired:1",
		FromAddress: "s@example.test", Subject: "keep", ExpiresAt: now.Add(24 * time.Hour),
	}
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}

	if err := RunExpiredPoolLeaseReclaim(db, now); err != nil {
		t.Fatal(err)
	}

	var expiredRow models.RemotePoolAssignment
	if err := db.First(&expiredRow, expired.ID).Error; err != nil {
		t.Fatal(err)
	}
	if expiredRow.Status != models.RemoteAssignmentStatusReturned {
		t.Fatalf("expired status = %q, want returned", expiredRow.Status)
	}
	var expiredInventory models.RemoteConnection
	if err := db.First(&expiredInventory, expiredConn.ID).Error; err != nil {
		t.Fatal(err)
	}
	if expiredInventory.InventoryStatus != models.RemotePoolInventoryAvailable {
		t.Fatalf("expired inventory = %q, want available", expiredInventory.InventoryStatus)
	}

	var futureRow, openRow models.RemotePoolAssignment
	if err := db.First(&futureRow, future.ID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(&openRow, openEnded.ID).Error; err != nil {
		t.Fatal(err)
	}
	if futureRow.Status != models.RemoteAssignmentStatusActive {
		t.Fatalf("future status = %q, want active", futureRow.Status)
	}
	if openRow.Status != models.RemoteAssignmentStatusActive {
		t.Fatalf("null expires status = %q, want active", openRow.Status)
	}

	var leftover int64
	if err := db.Model(&models.Message{}).Where("id = ?", "expired-lease-msg").Count(&leftover).Error; err != nil {
		t.Fatal(err)
	}
	if leftover != 1 {
		t.Fatalf("expired lease deleted messages: %d", leftover)
	}
}
