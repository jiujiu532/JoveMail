package remotepool

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"jovemail/internal/models"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	gormlogger "gorm.io/gorm/logger"
)

func openPoolServiceTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open("file:"+t.Name()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&models.User{}, &models.RemotePool{}, &models.RemoteConnection{}, &models.RemotePoolAssignment{}, &models.Message{}, &models.MessageAttachment{}, &models.RemoteLiveMailClaim{}); err != nil {
		t.Fatal(err)
	}
	return db
}

func createPoolUser(t *testing.T, db *gorm.DB, email string) models.User {
	t.Helper()
	user := models.User{Email: email, PasswordHash: "hash", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	return user
}

func createRemotePool(t *testing.T, db *gorm.DB, family, name string, enabled bool) models.RemotePool {
	t.Helper()
	pool := models.RemotePool{Family: family, Name: name, Enabled: enabled}
	if err := db.Create(&pool).Error; err != nil {
		t.Fatal(err)
	}
	return pool
}

func createPoolConnection(t *testing.T, db *gorm.DB, ownerID uint, pool models.RemotePool, kind, address, inventory string, generation uint) models.RemoteConnection {
	t.Helper()
	poolID := pool.ID
	conn := models.RemoteConnection{
		OwnerID:          ownerID,
		ProviderKind:     kind,
		Address:          address,
		AccessMode:       models.RemoteAccessModePool,
		PoolID:           &poolID,
		InventoryStatus:  inventory,
		AccessGeneration: generation,
		Status:           "ready",
	}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	return conn
}

func loadPoolConnection(t *testing.T, db *gorm.DB, id uint) models.RemoteConnection {
	t.Helper()
	var conn models.RemoteConnection
	if err := db.First(&conn, id).Error; err != nil {
		t.Fatal(err)
	}
	return conn
}

func loadAssignment(t *testing.T, db *gorm.DB, id uint) models.RemotePoolAssignment {
	t.Helper()
	var assignment models.RemotePoolAssignment
	if err := db.First(&assignment, id).Error; err != nil {
		t.Fatal(err)
	}
	return assignment
}

func countConnectionAssignments(t *testing.T, db *gorm.DB, connectionID uint) int64 {
	t.Helper()
	var n int64
	if err := db.Model(&models.RemotePoolAssignment{}).Where("remote_connection_id = ?", connectionID).Count(&n).Error; err != nil {
		t.Fatal(err)
	}
	return n
}

func TestAssignAllocatesGenerationAndClaimsAvailableConnection(t *testing.T) {
	db := openPoolServiceTestDB(t)
	svc := NewService(db)
	owner := createPoolUser(t, db, "pool-owner@example.test")
	user := createPoolUser(t, db, "assignee@example.test")
	pool := createRemotePool(t, db, models.RemoteFamilyGmail, "gmail-pool", true)
	conn := createPoolConnection(t, db, owner.ID, pool, "gmail_imap", "idle@gmail.com", models.RemotePoolInventoryAvailable, 0)

	assignment, err := svc.Assign(pool.ID, conn.ID, user.ID, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if assignment == nil || assignment.ID == 0 {
		t.Fatal("expected persisted assignment")
	}
	if assignment.PoolID != pool.ID || assignment.RemoteConnectionID != conn.ID || assignment.UserID != user.ID {
		t.Fatalf("assignment refs = %+v", assignment)
	}
	if assignment.Status != models.RemoteAssignmentStatusActive {
		t.Fatalf("status = %q, want active", assignment.Status)
	}
	if assignment.Generation != 1 {
		t.Fatalf("generation = %d, want 1", assignment.Generation)
	}
	if assignment.AssignedAt.IsZero() || assignment.ReturnedAt != nil {
		t.Fatalf("timestamps = assigned_at=%v returned_at=%v", assignment.AssignedAt, assignment.ReturnedAt)
	}

	reloaded := loadPoolConnection(t, db, conn.ID)
	if reloaded.InventoryStatus != models.RemotePoolInventoryAssigned {
		t.Fatalf("inventory = %q, want assigned", reloaded.InventoryStatus)
	}
	if reloaded.AccessGeneration != 1 {
		t.Fatalf("access_generation = %d, want 1", reloaded.AccessGeneration)
	}
}

func TestAssignRejectsDisabledFamilyMismatchAndBusy(t *testing.T) {
	db := openPoolServiceTestDB(t)
	svc := NewService(db)
	owner := createPoolUser(t, db, "pool-owner@example.test")
	user := createPoolUser(t, db, "assignee@example.test")

	disabled := createRemotePool(t, db, models.RemoteFamilyGmail, "disabled-pool", true)
	if err := db.Model(&disabled).Update("enabled", false).Error; err != nil {
		t.Fatal(err)
	}
	disabledConn := createPoolConnection(t, db, owner.ID, disabled, "gmail_imap", "disabled@gmail.com", models.RemotePoolInventoryAvailable, 0)
	if _, err := svc.Assign(disabled.ID, disabledConn.ID, user.ID, time.Hour); !errors.Is(err, ErrPoolUnavailable) {
		t.Fatalf("disabled pool err=%v, want ErrPoolUnavailable", err)
	}

	gmailPool := createRemotePool(t, db, models.RemoteFamilyGmail, "gmail-pool", true)
	outlookConn := createPoolConnection(t, db, owner.ID, gmailPool, "microsoft_graph", "mismatch@outlook.com", models.RemotePoolInventoryAvailable, 0)
	if _, err := svc.Assign(gmailPool.ID, outlookConn.ID, user.ID, time.Hour); !errors.Is(err, ErrInvalidAssignment) {
		t.Fatalf("family mismatch err=%v, want ErrInvalidAssignment", err)
	}

	busyPool := createRemotePool(t, db, models.RemoteFamilyGmail, "busy-pool", true)
	busyConn := createPoolConnection(t, db, owner.ID, busyPool, "gmail_imap", "busy@gmail.com", models.RemotePoolInventoryAvailable, 1)
	now := time.Now()
	if err := db.Create(&models.RemotePoolAssignment{
		PoolID: busyPool.ID, RemoteConnectionID: busyConn.ID, UserID: user.ID,
		Status: models.RemoteAssignmentStatusActive, Generation: 1, AssignedAt: now,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Assign(busyPool.ID, busyConn.ID, user.ID, time.Hour); !errors.Is(err, ErrConnectionBusy) {
		t.Fatalf("busy connection err=%v, want ErrConnectionBusy", err)
	}

	claimed := createPoolConnection(t, db, owner.ID, gmailPool, "gmail_imap", "claimed@gmail.com", models.RemotePoolInventoryAvailable, 0)
	if _, err := svc.Assign(gmailPool.ID, claimed.ID, user.ID, time.Hour); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Assign(gmailPool.ID, claimed.ID, user.ID, time.Hour); !errors.Is(err, ErrPoolUnavailable) {
		t.Fatalf("second assign err=%v, want ErrPoolUnavailable", err)
	}
}

func TestAssignRejectsSelfBoundWrongPoolAndInvalidArgs(t *testing.T) {
	db := openPoolServiceTestDB(t)
	svc := NewService(db)
	owner := createPoolUser(t, db, "pool-owner@example.test")
	user := createPoolUser(t, db, "assignee@example.test")
	pool := createRemotePool(t, db, models.RemoteFamilyGmail, "gmail-pool", true)
	other := createRemotePool(t, db, models.RemoteFamilyGmail, "other-pool", true)

	self := models.RemoteConnection{
		OwnerID: owner.ID, ProviderKind: "gmail_imap", Address: "self@gmail.com",
		AccessMode: models.RemoteAccessModeSelfBound, InventoryStatus: models.RemotePoolInventoryAvailable,
	}
	if err := db.Create(&self).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Assign(pool.ID, self.ID, user.ID, time.Hour); !errors.Is(err, ErrInvalidAssignment) {
		t.Fatalf("self-bound err=%v, want ErrInvalidAssignment", err)
	}

	conn := createPoolConnection(t, db, owner.ID, pool, "gmail_imap", "wrong-pool@gmail.com", models.RemotePoolInventoryAvailable, 0)
	if _, err := svc.Assign(other.ID, conn.ID, user.ID, time.Hour); !errors.Is(err, ErrInvalidAssignment) {
		t.Fatalf("wrong pool err=%v, want ErrInvalidAssignment", err)
	}

	if _, err := svc.Assign(0, conn.ID, user.ID, time.Hour); !errors.Is(err, ErrInvalidAssignment) {
		t.Fatalf("zero pool id err=%v", err)
	}
	if _, err := (*Service)(nil).Assign(pool.ID, conn.ID, user.ID, time.Hour); !errors.Is(err, ErrInvalidAssignment) {
		t.Fatalf("nil service err=%v", err)
	}
}

func TestReturnAndRevokeQuarantineKeepHistory(t *testing.T) {
	db := openPoolServiceTestDB(t)
	svc := NewService(db)
	owner := createPoolUser(t, db, "pool-owner@example.test")
	user := createPoolUser(t, db, "assignee@example.test")
	pool := createRemotePool(t, db, models.RemoteFamilyGmail, "gmail-pool", true)
	returnedConn := createPoolConnection(t, db, owner.ID, pool, "gmail_imap", "return@gmail.com", models.RemotePoolInventoryAvailable, 0)
	revokedConn := createPoolConnection(t, db, owner.ID, pool, "gmail_imap", "revoke@gmail.com", models.RemotePoolInventoryAvailable, 2)

	returned, err := svc.Assign(pool.ID, returnedConn.ID, user.ID, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.Return(returned.ID); err != nil {
		t.Fatal(err)
	}
	gotReturn := loadAssignment(t, db, returned.ID)
	if gotReturn.Status != models.RemoteAssignmentStatusReturned {
		t.Fatalf("return status = %q", gotReturn.Status)
	}
	if gotReturn.ReturnedAt == nil || gotReturn.RevokeReason != "" {
		t.Fatalf("return fields = returned_at=%v revoke_reason=%q", gotReturn.ReturnedAt, gotReturn.RevokeReason)
	}
	if loadPoolConnection(t, db, returnedConn.ID).InventoryStatus != models.RemotePoolInventoryAvailable {
		t.Fatalf("returned inventory = %q, want available", loadPoolConnection(t, db, returnedConn.ID).InventoryStatus)
	}
	if err := svc.Return(returned.ID); !errors.Is(err, ErrAssignmentNotFound) {
		t.Fatalf("second return err=%v, want ErrAssignmentNotFound", err)
	}

	revoked, err := svc.Assign(pool.ID, revokedConn.ID, user.ID, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if revoked.Generation != 3 {
		t.Fatalf("revoke-path generation = %d, want 3", revoked.Generation)
	}
	if err := svc.Revoke(revoked.ID, "  "); err != nil {
		t.Fatal(err)
	}
	gotRevoke := loadAssignment(t, db, revoked.ID)
	if gotRevoke.Status != models.RemoteAssignmentStatusRevoked {
		t.Fatalf("revoke status = %q", gotRevoke.Status)
	}
	if gotRevoke.RevokeReason != "revoked" || gotRevoke.ReturnedAt == nil {
		t.Fatalf("revoke fields = reason=%q returned_at=%v", gotRevoke.RevokeReason, gotRevoke.ReturnedAt)
	}
	if loadPoolConnection(t, db, revokedConn.ID).InventoryStatus != models.RemotePoolInventoryQuarantine {
		t.Fatalf("revoked inventory = %q, want quarantine", loadPoolConnection(t, db, revokedConn.ID).InventoryStatus)
	}

	if countConnectionAssignments(t, db, returnedConn.ID) != 1 {
		t.Fatalf("returned history rows = %d, want 1", countConnectionAssignments(t, db, returnedConn.ID))
	}
	if countConnectionAssignments(t, db, revokedConn.ID) != 1 {
		t.Fatalf("revoked history rows = %d, want 1", countConnectionAssignments(t, db, revokedConn.ID))
	}
}

func TestEndLeaseRollsBackWhenInventoryUpdateLosesRace(t *testing.T) {
	db := openPoolServiceTestDB(t)
	owner := createPoolUser(t, db, "owner@example.test")
	renter := createPoolUser(t, db, "renter@example.test")
	pool := createRemotePool(t, db, models.RemoteFamilyOutlook, "ops", true)
	conn := createPoolConnection(t, db, owner.ID, pool, "microsoft_graph", "lease@example.test", models.RemotePoolInventoryAvailable, 3)
	svc := NewService(db)
	lease, err := svc.Assign(pool.ID, conn.ID, renter.ID, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	// 模拟租约已更新、但库存条件更新未命中的情况，必须整笔回滚。
	if err := db.Exec(`CREATE TRIGGER skip_inventory_change BEFORE UPDATE OF inventory_status ON remote_connections
		BEGIN SELECT RAISE(IGNORE); END`).Error; err != nil {
		t.Fatal(err)
	}
	for _, status := range []string{models.RemoteAssignmentStatusReturned, models.RemoteAssignmentStatusRevoked} {
		id, err := svc.EndLease(conn.ID, lease.Generation, status, "test")
		if !errors.Is(err, ErrConnectionBusy) || id != 0 {
			t.Fatalf("%s: id=%d err=%v", status, id, err)
		}
		got := loadAssignment(t, db, lease.ID)
		if !got.IsActive() || got.RevokeReason != "" || !got.Matches(loadPoolConnection(t, db, conn.ID)) {
			t.Fatalf("%s left partial lease changes: %+v", status, got)
		}
	}
}

func TestRevokeForUserRevokesActiveAssignmentsAndKeepsHistory(t *testing.T) {
	db := openPoolServiceTestDB(t)
	svc := NewService(db)
	owner := createPoolUser(t, db, "pool-owner@example.test")
	userA := createPoolUser(t, db, "user-a@example.test")
	userB := createPoolUser(t, db, "user-b@example.test")
	pool := createRemotePool(t, db, models.RemoteFamilyGmail, "gmail-pool", true)
	connA1 := createPoolConnection(t, db, owner.ID, pool, "gmail_imap", "a1@gmail.com", models.RemotePoolInventoryAvailable, 0)
	connA2 := createPoolConnection(t, db, owner.ID, pool, "gmail_imap", "a2@gmail.com", models.RemotePoolInventoryAvailable, 4)
	connB := createPoolConnection(t, db, owner.ID, pool, "gmail_imap", "b@gmail.com", models.RemotePoolInventoryAvailable, 0)

	first, err := svc.Assign(pool.ID, connA1.ID, userA.ID, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	second, err := svc.Assign(pool.ID, connA2.ID, userA.ID, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	other, err := svc.Assign(pool.ID, connB.ID, userB.ID, time.Hour)
	if err != nil {
		t.Fatal(err)
	}

	count, err := svc.RevokeForUser(userA.ID, "user_disabled")
	if err != nil {
		t.Fatal(err)
	}
	if count != 2 {
		t.Fatalf("revoked count = %d, want 2", count)
	}

	gotFirst := loadAssignment(t, db, first.ID)
	gotSecond := loadAssignment(t, db, second.ID)
	gotOther := loadAssignment(t, db, other.ID)
	if gotFirst.Status != models.RemoteAssignmentStatusRevoked || gotFirst.RevokeReason != "user_disabled" || gotFirst.ReturnedAt == nil {
		t.Fatalf("first after revoke-for-user = %+v", gotFirst)
	}
	if gotSecond.Status != models.RemoteAssignmentStatusRevoked || gotSecond.RevokeReason != "user_disabled" {
		t.Fatalf("second after revoke-for-user = %+v", gotSecond)
	}
	if gotOther.Status != models.RemoteAssignmentStatusActive || gotOther.ReturnedAt != nil {
		t.Fatalf("other user assignment mutated: %+v", gotOther)
	}
	if loadPoolConnection(t, db, connA1.ID).InventoryStatus != models.RemotePoolInventoryQuarantine {
		t.Fatalf("connA1 inventory = %q", loadPoolConnection(t, db, connA1.ID).InventoryStatus)
	}
	if loadPoolConnection(t, db, connA2.ID).InventoryStatus != models.RemotePoolInventoryQuarantine {
		t.Fatalf("connA2 inventory = %q", loadPoolConnection(t, db, connA2.ID).InventoryStatus)
	}
	if loadPoolConnection(t, db, connB.ID).InventoryStatus != models.RemotePoolInventoryAssigned {
		t.Fatalf("connB inventory = %q, want assigned", loadPoolConnection(t, db, connB.ID).InventoryStatus)
	}
	if countConnectionAssignments(t, db, connA1.ID) != 1 || countConnectionAssignments(t, db, connA2.ID) != 1 {
		t.Fatal("RevokeForUser must keep assignment history rows")
	}

	again, err := svc.RevokeForUser(userA.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	if again != 0 {
		t.Fatalf("second revoke-for-user count = %d, want 0", again)
	}
	if _, err := svc.RevokeForUser(0, "x"); !errors.Is(err, ErrInvalidAssignment) {
		t.Fatalf("zero user err=%v", err)
	}
}

func TestRevokeForUserJoinsCallerTransaction(t *testing.T) {
	db := openPoolServiceTestDB(t)
	owner := createPoolUser(t, db, "pool-owner@example.test")
	user := createPoolUser(t, db, "assignee@example.test")
	pool := createRemotePool(t, db, models.RemoteFamilyGmail, "gmail-pool", true)
	conn := createPoolConnection(t, db, owner.ID, pool, "gmail_imap", "nested@gmail.com", models.RemotePoolInventoryAvailable, 0)
	assignment, err := NewService(db).Assign(pool.ID, conn.ID, user.ID, time.Hour)
	if err != nil {
		t.Fatal(err)
	}

	probe := &sqlProbeLogger{}
	forced := errors.New("forced-outer-rollback")
	err = db.Session(&gorm.Session{Logger: probe, NewDB: true}).Transaction(func(tx *gorm.DB) error {
		probe.reset()
		count, err := NewService(tx).RevokeForUser(user.ID, "user_disabled")
		if err != nil {
			return err
		}
		if count != 1 {
			t.Fatalf("revoked count = %d, want 1", count)
		}
		if nested := probe.nestedTxnSQL(); nested != "" {
			t.Fatalf("RevokeForUser opened a nested transaction: %s", nested)
		}
		return forced
	})
	if !errors.Is(err, forced) {
		t.Fatalf("outer tx err=%v, want forced rollback", err)
	}

	got := loadAssignment(t, db, assignment.ID)
	if got.Status != models.RemoteAssignmentStatusActive || got.ReturnedAt != nil || got.RevokeReason != "" {
		t.Fatalf("outer rollback did not restore assignment: %+v", got)
	}
	if loadPoolConnection(t, db, conn.ID).InventoryStatus != models.RemotePoolInventoryAssigned {
		t.Fatalf("outer rollback did not restore inventory: %q", loadPoolConnection(t, db, conn.ID).InventoryStatus)
	}
}

type sqlProbeLogger struct {
	mu   sync.Mutex
	sqls []string
}

func (l *sqlProbeLogger) LogMode(gormlogger.LogLevel) gormlogger.Interface { return l }
func (l *sqlProbeLogger) Info(context.Context, string, ...any)             {}
func (l *sqlProbeLogger) Warn(context.Context, string, ...any)             {}
func (l *sqlProbeLogger) Error(context.Context, string, ...any)            {}
func (l *sqlProbeLogger) Trace(_ context.Context, _ time.Time, fc func() (sql string, rowsAffected int64), _ error) {
	sql, _ := fc()
	l.mu.Lock()
	l.sqls = append(l.sqls, sql)
	l.mu.Unlock()
}

func (l *sqlProbeLogger) reset() {
	l.mu.Lock()
	l.sqls = nil
	l.mu.Unlock()
}

func (l *sqlProbeLogger) nestedTxnSQL() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, sql := range l.sqls {
		upper := strings.ToUpper(sql)
		if strings.Contains(upper, "BEGIN") || strings.Contains(upper, "SAVEPOINT") ||
			strings.Contains(upper, "COMMIT") || strings.Contains(upper, "ROLLBACK") {
			return sql
		}
	}
	return ""
}

func TestReleaseQuarantineThenReassignIncrementsGenerationAndKeepsHistory(t *testing.T) {
	db := openPoolServiceTestDB(t)
	svc := NewService(db)
	owner := createPoolUser(t, db, "pool-owner@example.test")
	userA := createPoolUser(t, db, "user-a@example.test")
	userB := createPoolUser(t, db, "user-b@example.test")
	pool := createRemotePool(t, db, models.RemoteFamilyGmail, "gmail-pool", true)
	conn := createPoolConnection(t, db, owner.ID, pool, "gmail_imap", "cycle@gmail.com", models.RemotePoolInventoryAvailable, 0)

	first, err := svc.Assign(pool.ID, conn.ID, userA.ID, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.Revoke(first.ID, "ops_revoke"); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Assign(pool.ID, conn.ID, userB.ID, time.Hour); !errors.Is(err, ErrPoolUnavailable) {
		t.Fatalf("assign while quarantined err=%v, want ErrPoolUnavailable", err)
	}

	if err := svc.ReleaseQuarantine(conn.ID, first.Generation); err != nil {
		t.Fatal(err)
	}
	released := loadPoolConnection(t, db, conn.ID)
	if released.InventoryStatus != models.RemotePoolInventoryAvailable {
		t.Fatalf("released inventory = %q", released.InventoryStatus)
	}
	if released.AccessGeneration != first.Generation {
		t.Fatalf("generation must stay %d until next assign, got %d", first.Generation, released.AccessGeneration)
	}

	second, err := svc.Assign(pool.ID, conn.ID, userB.ID, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if second.Generation != first.Generation+1 {
		t.Fatalf("reassign generation = %d, want %d", second.Generation, first.Generation+1)
	}
	if second.UserID != userB.ID || second.Status != models.RemoteAssignmentStatusActive {
		t.Fatalf("second assignment = %+v", second)
	}

	history := loadAssignment(t, db, first.ID)
	if history.Status != models.RemoteAssignmentStatusRevoked || history.UserID != userA.ID || history.Generation != first.Generation {
		t.Fatalf("old assignment mutated: %+v", history)
	}
	if countConnectionAssignments(t, db, conn.ID) != 2 {
		t.Fatalf("history rows = %d, want 2", countConnectionAssignments(t, db, conn.ID))
	}
	if loadPoolConnection(t, db, conn.ID).AccessGeneration != second.Generation {
		t.Fatalf("connection generation = %d, want %d", loadPoolConnection(t, db, conn.ID).AccessGeneration, second.Generation)
	}
	if err := svc.Revoke(second.ID, "second"); err != nil {
		t.Fatal(err)
	}
	if err := svc.ReleaseQuarantine(conn.ID, first.Generation); !errors.Is(err, ErrGenerationChanged) {
		t.Fatalf("old release: %v", err)
	}
	if _, err := svc.AssignManyFor(userA.ID, pool.Family, 1, time.Hour); !errors.Is(err, ErrInsufficientInventory) {
		t.Fatalf("new generation sold after old release: %v", err)
	}
}

func TestReleaseQuarantineRejectsNonQuarantineAndActiveAssignment(t *testing.T) {
	db := openPoolServiceTestDB(t)
	svc := NewService(db)
	owner := createPoolUser(t, db, "pool-owner@example.test")
	user := createPoolUser(t, db, "assignee@example.test")
	pool := createRemotePool(t, db, models.RemoteFamilyGmail, "gmail-pool", true)
	available := createPoolConnection(t, db, owner.ID, pool, "gmail_imap", "available@gmail.com", models.RemotePoolInventoryAvailable, 0)
	if err := svc.ReleaseQuarantine(available.ID, available.AccessGeneration); !errors.Is(err, ErrPoolUnavailable) {
		t.Fatalf("available release err=%v, want ErrPoolUnavailable", err)
	}

	assigned := createPoolConnection(t, db, owner.ID, pool, "gmail_imap", "assigned@gmail.com", models.RemotePoolInventoryAvailable, 0)
	if _, err := svc.Assign(pool.ID, assigned.ID, user.ID, time.Hour); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&models.RemoteConnection{}).Where("id = ?", assigned.ID).
		Update("inventory_status", models.RemotePoolInventoryQuarantine).Error; err != nil {
		t.Fatal(err)
	}
	if err := svc.ReleaseQuarantine(assigned.ID, 1); !errors.Is(err, ErrConnectionBusy) {
		t.Fatalf("active assignment release err=%v, want ErrConnectionBusy", err)
	}

	if err := svc.ReleaseQuarantine(0, 0); !errors.Is(err, ErrInvalidAssignment) {
		t.Fatalf("zero connection err=%v", err)
	}
	if err := svc.Return(0); !errors.Is(err, ErrInvalidAssignment) {
		t.Fatalf("zero return err=%v", err)
	}
	if err := svc.Revoke(0, "x"); !errors.Is(err, ErrInvalidAssignment) {
		t.Fatalf("zero revoke err=%v", err)
	}
}

func seedPoolImportedMessage(t *testing.T, db *gorm.DB, conn models.RemoteConnection, assignmentID uint, generation uint, messageID, providerKey, rawKey string) {
	t.Helper()
	ownerID := conn.OwnerID
	assignment := assignmentID
	msg := models.Message{
		ID:                 messageID,
		Recipient:          conn.Address,
		RecipientLocal:     "cycle",
		RecipientDomain:    "gmail.com",
		RootDomain:         "gmail.com",
		OwnerID:            &ownerID,
		RemoteConnectionID: &conn.ID,
		RemoteAssignmentID: &assignment,
		AccessGeneration:   generation,
		ProviderMessageKey: providerKey,
		FromAddress:        "sender@example.test",
		Subject:            "old pool mail",
		RawStorageKey:      rawKey,
		ExpiresAt:          time.Now().Add(72 * time.Hour),
	}
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
}

func TestReleaseQuarantineAllowsLeftoverMessages(t *testing.T) {
	db := openPoolServiceTestDB(t)
	svc := NewService(db)
	owner := createPoolUser(t, db, "pool-owner@example.test")
	userA := createPoolUser(t, db, "user-a@example.test")
	userB := createPoolUser(t, db, "user-b@example.test")
	pool := createRemotePool(t, db, models.RemoteFamilyGmail, "gmail-pool", true)
	conn := createPoolConnection(t, db, owner.ID, pool, "gmail_imap", "dirty@gmail.com", models.RemotePoolInventoryAvailable, 0)

	first, err := svc.Assign(pool.ID, conn.ID, userA.ID, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	seedPoolImportedMessage(t, db, conn, first.ID, first.Generation, "old-pool-msg", "imap:dirty:1", "eml/old-pool-msg.eml")
	if err := db.Create(&models.MessageAttachment{
		ID: "old-pool-att", MessageID: "old-pool-msg", Sequence: 1, Filename: "a.bin", SizeBytes: 4, StorageKey: "att/old-pool-att.bin",
	}).Error; err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	if err := db.Create(&models.RemoteLiveMailClaim{
		RemoteConnectionID: conn.ID, ProviderMessageID: "imap-uid-1", OwnerID: userA.ID,
		AccessGeneration: first.Generation, ClaimedAt: now, ExpiresAt: now.Add(time.Hour),
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := svc.Revoke(first.ID, "ops_revoke"); err != nil {
		t.Fatal(err)
	}

	if err := svc.ReleaseQuarantine(conn.ID, first.Generation); err != nil {
		t.Fatalf("leftover message release err=%v", err)
	}
	if loadPoolConnection(t, db, conn.ID).InventoryStatus != models.RemotePoolInventoryAvailable {
		t.Fatalf("inventory = %q, want available with leftover messages", loadPoolConnection(t, db, conn.ID).InventoryStatus)
	}
	var leftover int64
	if err := db.Unscoped().Model(&models.Message{}).Where("id = ?", "old-pool-msg").Count(&leftover).Error; err != nil {
		t.Fatal(err)
	}
	if leftover != 1 {
		t.Fatalf("leftover message deleted: %d", leftover)
	}

	second, err := svc.Assign(pool.ID, conn.ID, userB.ID, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if second.Generation != first.Generation+1 {
		t.Fatalf("reassign generation = %d, want %d", second.Generation, first.Generation+1)
	}
}

func TestReleaseQuarantineAllowsCleanConnection(t *testing.T) {
	db := openPoolServiceTestDB(t)
	svc := NewService(db)
	owner := createPoolUser(t, db, "pool-owner@example.test")
	user := createPoolUser(t, db, "assignee@example.test")
	pool := createRemotePool(t, db, models.RemoteFamilyGmail, "gmail-pool", true)
	other := createPoolConnection(t, db, owner.ID, pool, "gmail_imap", "other@gmail.com", models.RemotePoolInventoryAssigned, 1)
	ownerID := owner.ID
	otherAssignment := uint(99)
	if err := db.Create(&models.Message{
		ID: "other-msg", Recipient: other.Address, RecipientLocal: "other", RecipientDomain: "gmail.com", RootDomain: "gmail.com",
		OwnerID: &ownerID, RemoteConnectionID: &other.ID, RemoteAssignmentID: &otherAssignment, AccessGeneration: 1,
		ProviderMessageKey: "imap:other:1", FromAddress: "s@example.test", Subject: "keep", ExpiresAt: time.Now().Add(time.Hour),
	}).Error; err != nil {
		t.Fatal(err)
	}

	conn := createPoolConnection(t, db, owner.ID, pool, "gmail_imap", "clean@gmail.com", models.RemotePoolInventoryAvailable, 0)
	first, err := svc.Assign(pool.ID, conn.ID, user.ID, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.Revoke(first.ID, "ops_revoke"); err != nil {
		t.Fatal(err)
	}
	if err := svc.ReleaseQuarantine(conn.ID, first.Generation); err != nil {
		t.Fatalf("clean release err=%v", err)
	}
	var leftover int64
	if err := db.Model(&models.Message{}).Where("id = ?", "other-msg").Count(&leftover).Error; err != nil {
		t.Fatal(err)
	}
	if leftover != 1 {
		t.Fatalf("other connection message deleted: %d", leftover)
	}
}

func countAvailableInventory(t *testing.T, db *gorm.DB, kinds []string) int64 {
	t.Helper()
	var n int64
	q := db.Model(&models.RemoteConnection{}).
		Joins("JOIN remote_pools ON remote_pools.id = remote_connections.pool_id").
		Where("remote_connections.access_mode = ?", models.RemoteAccessModePool).
		Where("remote_connections.inventory_status = ?", models.RemotePoolInventoryAvailable).
		Where("remote_pools.enabled = ?", true)
	if len(kinds) > 0 {
		q = q.Where("remote_connections.provider_kind IN ?", kinds)
	}
	if err := q.Count(&n).Error; err != nil {
		t.Fatal(err)
	}
	return n
}

func TestAssignManyAllOrNothingInsufficientInventory(t *testing.T) {
	db := openPoolServiceTestDB(t)
	svc := NewService(db)
	owner := createPoolUser(t, db, "pool-owner@example.test")
	user := createPoolUser(t, db, "buyer@example.test")
	pool := createRemotePool(t, db, models.RemoteFamilyOutlook, "outlook-pool", true)
	createPoolConnection(t, db, owner.ID, pool, "microsoft_graph", "n1@outlook.com", models.RemotePoolInventoryAvailable, 0)
	createPoolConnection(t, db, owner.ID, pool, "microsoft_imap", "n2@outlook.com", models.RemotePoolInventoryAvailable, 0)
	createPoolConnection(t, db, owner.ID, pool, "microsoft_graph", "n3@outlook.com", models.RemotePoolInventoryAvailable, 0)
	kinds := models.ProviderKindsForFamily(models.RemoteFamilyOutlook)
	before := countAvailableInventory(t, db, kinds)
	if before != 3 {
		t.Fatalf("available before = %d, want 3", before)
	}

	got, err := svc.AssignMany(user.ID, models.RemoteFamilyOutlook, 4, nil)
	if !errors.Is(err, ErrInsufficientInventory) {
		t.Fatalf("AssignMany err=%v, want ErrInsufficientInventory", err)
	}
	if len(got) != 0 {
		t.Fatalf("assignments = %d, want 0", len(got))
	}
	var rows int64
	if err := db.Model(&models.RemotePoolAssignment{}).Count(&rows).Error; err != nil {
		t.Fatal(err)
	}
	if rows != 0 {
		t.Fatalf("assignment rows = %d, want 0", rows)
	}
	if countAvailableInventory(t, db, kinds) != 3 {
		t.Fatalf("available after failed purchase = %d, want 3", countAvailableInventory(t, db, kinds))
	}
}

func TestAssignManyLocksRandomNOutlookKinds(t *testing.T) {
	db := openPoolServiceTestDB(t)
	svc := NewService(db)
	owner := createPoolUser(t, db, "pool-owner@example.test")
	user := createPoolUser(t, db, "buyer@example.test")
	pool := createRemotePool(t, db, models.RemoteFamilyOutlook, "outlook-pool", true)
	createPoolConnection(t, db, owner.ID, pool, "microsoft_graph", "graph-a@outlook.com", models.RemotePoolInventoryAvailable, 0)
	createPoolConnection(t, db, owner.ID, pool, "microsoft_imap", "imap-a@outlook.com", models.RemotePoolInventoryAvailable, 0)
	createPoolConnection(t, db, owner.ID, pool, "microsoft_graph", "graph-b@outlook.com", models.RemotePoolInventoryAvailable, 0)
	disabled := createRemotePool(t, db, models.RemoteFamilyOutlook, "outlook-off", true)
	if err := db.Model(&disabled).Update("enabled", false).Error; err != nil {
		t.Fatal(err)
	}
	createPoolConnection(t, db, owner.ID, disabled, "microsoft_graph", "off@outlook.com", models.RemotePoolInventoryAvailable, 0)
	gmailPool := createRemotePool(t, db, models.RemoteFamilyGmail, "gmail-pool", true)
	createPoolConnection(t, db, owner.ID, gmailPool, "gmail_imap", "skip@gmail.com", models.RemotePoolInventoryAvailable, 0)

	expires := time.Now().Add(24 * time.Hour)
	got, err := svc.AssignMany(user.ID, models.RemoteFamilyOutlook, 2, &expires)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 {
		t.Fatalf("assigned = %d, want 2", len(got))
	}
	for _, row := range got {
		if row.Status != models.RemoteAssignmentStatusActive || row.UserID != user.ID {
			t.Fatalf("assignment = %+v", row)
		}
		if row.ExpiresAt == nil {
			t.Fatal("expected expires_at")
		}
		conn := loadPoolConnection(t, db, row.RemoteConnectionID)
		if conn.InventoryStatus != models.RemotePoolInventoryAssigned {
			t.Fatalf("inventory = %q", conn.InventoryStatus)
		}
		if conn.ProviderKind != "microsoft_graph" && conn.ProviderKind != "microsoft_imap" {
			t.Fatalf("unexpected kind %q", conn.ProviderKind)
		}
	}
	if countAvailableInventory(t, db, models.ProviderKindsForFamily(models.RemoteFamilyOutlook)) != 1 {
		t.Fatalf("remaining outlook available = %d, want 1", countAvailableInventory(t, db, models.ProviderKindsForFamily(models.RemoteFamilyOutlook)))
	}
}

func TestReclaimReturnsAvailableLeavesMessages(t *testing.T) {
	db := openPoolServiceTestDB(t)
	svc := NewService(db)
	owner := createPoolUser(t, db, "pool-owner@example.test")
	user := createPoolUser(t, db, "tenant@example.test")
	pool := createRemotePool(t, db, models.RemoteFamilyOutlook, "outlook-pool", true)
	conn := createPoolConnection(t, db, owner.ID, pool, "microsoft_graph", "lease@outlook.com", models.RemotePoolInventoryAvailable, 0)
	assignment, err := svc.Assign(pool.ID, conn.ID, user.ID, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	seedPoolImportedMessage(t, db, conn, assignment.ID, assignment.Generation, "lease-msg", "graph:lease:1", "eml/lease-msg.eml")

	if err := svc.Reclaim(assignment.ID); !errors.Is(err, ErrInvalidAssignment) {
		t.Fatalf("early reclaim: %v", err)
	}
	if err := svc.ReclaimAt(assignment.ID, *assignment.ExpiresAt); err != nil {
		t.Fatal(err)
	}
	got := loadAssignment(t, db, assignment.ID)
	if got.Status != models.RemoteAssignmentStatusReturned {
		t.Fatalf("status = %q, want returned", got.Status)
	}
	if loadPoolConnection(t, db, conn.ID).InventoryStatus != models.RemotePoolInventoryAvailable {
		t.Fatalf("inventory = %q, want available", loadPoolConnection(t, db, conn.ID).InventoryStatus)
	}
	var leftover int64
	if err := db.Unscoped().Model(&models.Message{}).Where("id = ?", "lease-msg").Count(&leftover).Error; err != nil {
		t.Fatal(err)
	}
	if leftover != 1 {
		t.Fatalf("message deleted on reclaim: %d", leftover)
	}
	if err := svc.Reclaim(assignment.ID); !errors.Is(err, ErrAssignmentNotFound) {
		t.Fatalf("second reclaim err=%v, want ErrAssignmentNotFound", err)
	}
}
