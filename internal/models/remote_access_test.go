package models

import (
	"errors"
	"testing"
	"time"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func openRemoteAccessTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open("file:"+t.Name()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&User{}, &RemoteConnection{}, &RemotePool{}, &RemotePoolAssignment{}, &RemoteAlias{}, &Message{}); err != nil {
		t.Fatal(err)
	}
	return db
}

func TestLookupAccessibleRemoteConnectionFailClosedOnEmptyFamily(t *testing.T) {
	db := openRemoteAccessTestDB(t)
	conn := RemoteConnection{OwnerID: 7, ProviderKind: "gmail_imap", Address: "a@gmail.com", AccessMode: RemoteAccessModeSelfBound}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := LookupAccessibleRemoteConnection(db, 7, conn.ID, ""); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("empty family err=%v", err)
	}
	if _, err := LookupAccessibleRemoteConnection(db, 7, conn.ID, "icloud"); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("wrong family err=%v", err)
	}
	ctx, err := LookupAccessibleRemoteConnection(db, 7, conn.ID, RemoteFamilyGmail)
	if err != nil {
		t.Fatal(err)
	}
	if ctx.Connection == nil || ctx.Connection.ID != conn.ID {
		t.Fatalf("unexpected ctx %#v", ctx)
	}
}

func TestScopeAccessibleRemoteConnectionsExcludesUnassignedPoolAndWrongUser(t *testing.T) {
	db := openRemoteAccessTestDB(t)
	ownerA := uint(11)
	ownerB := uint(12)
	selfA := RemoteConnection{OwnerID: ownerA, ProviderKind: "gmail_imap", Address: "self-a@gmail.com", AccessMode: RemoteAccessModeSelfBound}
	selfB := RemoteConnection{OwnerID: ownerB, ProviderKind: "gmail_imap", Address: "self-b@gmail.com", AccessMode: RemoteAccessModeSelfBound}
	pool := RemotePool{Family: RemoteFamilyGmail, Name: "gmail-pool", Enabled: true}
	if err := db.Create(&pool).Error; err != nil {
		t.Fatal(err)
	}
	poolID := pool.ID
	assigned := RemoteConnection{
		OwnerID: ownerA, ProviderKind: "gmail_imap", Address: "pool-a@gmail.com",
		AccessMode: RemoteAccessModePool, PoolID: &poolID, InventoryStatus: RemotePoolInventoryAssigned, AccessGeneration: 2,
	}
	idle := RemoteConnection{
		OwnerID: ownerA, ProviderKind: "gmail_imap", Address: "idle@gmail.com",
		AccessMode: RemoteAccessModePool, PoolID: &poolID, InventoryStatus: RemotePoolInventoryAvailable,
	}
	if err := db.Create(&selfA).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&selfB).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&assigned).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&idle).Error; err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	expires := now.Add(time.Hour)
	if err := db.Create(&RemotePoolAssignment{
		PoolID: pool.ID, RemoteConnectionID: assigned.ID, UserID: ownerB, Status: RemoteAssignmentStatusActive,
		Generation: 2, AssignedAt: now, ExpiresAt: &expires,
	}).Error; err != nil {
		t.Fatal(err)
	}

	var aIDs []uint
	if err := ScopeAccessibleRemoteConnections(db, ownerA, RemoteFamilyGmail).Pluck("id", &aIDs).Error; err != nil {
		t.Fatal(err)
	}
	if len(aIDs) != 1 || aIDs[0] != selfA.ID {
		t.Fatalf("owner A ids=%v want only self-bound %d", aIDs, selfA.ID)
	}

	var bIDs []uint
	if err := ScopeAccessibleRemoteConnections(db, ownerB, RemoteFamilyGmail).Pluck("id", &bIDs).Error; err != nil {
		t.Fatal(err)
	}
	if len(bIDs) != 2 {
		t.Fatalf("owner B ids=%v", bIDs)
	}
	seen := map[uint]bool{}
	for _, id := range bIDs {
		seen[id] = true
	}
	if !seen[selfB.ID] || !seen[assigned.ID] || seen[idle.ID] || seen[selfA.ID] {
		t.Fatalf("owner B ids=%v", bIDs)
	}

	var empty []uint
	if err := ScopeAccessibleRemoteConnections(db, ownerA, "").Pluck("id", &empty).Error; err != nil {
		t.Fatal(err)
	}
	if len(empty) != 0 {
		t.Fatalf("empty family leaked ids=%v", empty)
	}
}

func TestPoolMessageVisibleUsesAssignmentGeneration(t *testing.T) {
	connID := uint(9)
	assignmentID := uint(21)
	poolID := uint(1)
	start := time.Now().Add(-time.Minute)
	end := start.Add(time.Hour)
	ctx := RemoteAccessContext{
		ActorID:      4,
		Connection:   &RemoteConnection{ID: connID, AccessMode: RemoteAccessModePool, AccessGeneration: 3, PoolID: &poolID, InventoryStatus: RemotePoolInventoryAssigned},
		Assignment:   &RemotePoolAssignment{ID: assignmentID, Generation: 3, UserID: 4, PoolID: poolID, RemoteConnectionID: connID, Status: RemoteAssignmentStatusActive, AssignedAt: start, ExpiresAt: &end},
		AccessMode:   RemoteAccessModePool,
		AssignmentID: &assignmentID,
		Generation:   3,
	}
	visibleID := assignmentID
	okMsg := Message{RemoteConnectionID: &connID, RemoteAssignmentID: &visibleID, AccessGeneration: 3, HeadersJSON: `{"x-jovemail-received-at":["` + start.UTC().Format(RemoteReceiptFormat) + `"]}`}
	if !ctx.MessageVisible(okMsg) {
		t.Fatal("current assignment message should be visible")
	}
	missing := okMsg
	missing.HeadersJSON = ""
	if ctx.MessageVisible(missing) {
		t.Fatal("missing receipt must be hidden")
	}
	oldGen := okMsg
	oldGen.AccessGeneration = 2
	if ctx.MessageVisible(oldGen) {
		t.Fatal("old generation must be hidden")
	}
	otherAssign := uint(99)
	otherMsg := okMsg
	otherMsg.RemoteAssignmentID = &otherAssign
	if ctx.MessageVisible(otherMsg) {
		t.Fatal("other assignment must be hidden")
	}
	if ctx.CanManage() {
		t.Fatal("pool assignee must not manage inventory")
	}
	self := RemoteAccessContext{
		ActorID:    4,
		Connection: &RemoteConnection{ID: 8, OwnerID: 4, AccessMode: RemoteAccessModeSelfBound},
		AccessMode: RemoteAccessModeSelfBound,
	}
	if !self.CanManage() {
		t.Fatal("self-bound owner should manage")
	}
	if other := (RemoteAccessContext{
		ActorID:    9,
		Connection: &RemoteConnection{ID: 8, OwnerID: 4, AccessMode: RemoteAccessModeSelfBound},
		AccessMode: RemoteAccessModeSelfBound,
	}); other.CanManage() {
		t.Fatal("other user must not manage self-bound connection")
	}
}

func TestResolveAccessibleRemoteConnectionDetailedUsesFullProviderRegistry(t *testing.T) {
	db := openRemoteAccessTestDB(t)
	conn := RemoteConnection{OwnerID: 5, ProviderKind: "gmail_imap", Address: "user@gmail.com", AccessMode: RemoteAccessModeSelfBound}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	result, ctx, err := ResolveAccessibleRemoteConnectionDetailed(db, 5, "user+shop@gmail.com")
	if err != nil {
		t.Fatal(err)
	}
	if result == nil || result.Connection == nil || result.Connection.ID != conn.ID {
		t.Fatalf("resolve result=%#v", result)
	}
	if ctx == nil || ctx.ActorID != 5 {
		t.Fatalf("ctx=%#v", ctx)
	}
	if _, _, err := ResolveAccessibleRemoteConnectionDetailed(db, 6, "user@gmail.com"); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("other user err=%v", err)
	}
}
