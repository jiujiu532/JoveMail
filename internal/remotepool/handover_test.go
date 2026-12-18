package remotepool

import (
	"errors"
	"testing"
	"time"

	"jovemail/internal/models"

	"gorm.io/gorm"
)

func TestLastInventoryConcurrentFixedLease(t *testing.T) {
	db := openPoolServiceTestDB(t)
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	// 匹配生产 SQLite 单连接设置，两个独立请求同时争用最后一只。
	sqlDB.SetMaxOpenConns(1)
	pool := createRemotePool(t, db, models.RemoteFamilyOutlook, "outlook", true)
	conn := createPoolConnection(t, db, 1, pool, "microsoft_graph", "one@example.test", models.RemotePoolInventoryAvailable, 0)
	svc := NewService(db)
	if _, err := svc.AssignMany(2, pool.Family, 1, nil); !errors.Is(err, ErrInvalidAssignment) {
		t.Fatalf("nil expiry err=%v", err)
	}
	if _, err := svc.Assign(pool.ID, conn.ID, 2, 0); !errors.Is(err, ErrInvalidAssignment) {
		t.Fatalf("zero lease err=%v", err)
	}
	start := make(chan struct{})
	results := make(chan error, 2)
	for _, user := range []uint{2, 3} {
		go func() {
			<-start
			_, err := NewService(db).AssignManyFor(user, pool.Family, 1, 3*time.Hour)
			results <- err
		}()
	}
	close(start)
	wins := 0
	for range 2 {
		if err := <-results; err == nil {
			wins++
		} else if !errors.Is(err, ErrInsufficientInventory) {
			t.Fatal(err)
		}
	}
	if wins != 1 || countConnectionAssignments(t, db, conn.ID) != 1 {
		t.Fatalf("won=%d", wins)
	}
	a, err := models.LoadActivePoolAssignment(db, conn.ID)
	if err != nil || a.ExpiresAt == nil || a.ExpiresAt.Sub(a.AssignedAt) != 3*time.Hour {
		t.Fatalf("fixed duration err=%v", err)
	}
	if err := svc.Return(a.ID); err != nil {
		t.Fatal(err)
	}
	rows, err := svc.AssignManyFor(a.UserID, pool.Family, 1, time.Hour)
	if err != nil || len(rows) != 1 || rows[0].Generation != a.Generation+1 || rows[0].ID == a.ID || rows[0].RemoteConnectionID != conn.ID {
		t.Fatalf("rerent: %v", err)
	}
}

func TestReadOutcomeBeforeReturn(t *testing.T) {
	for _, tc := range []struct {
		name     string
		outcomes []bool
		want     string
	}{
		{"failure", []bool{false}, models.RemotePoolInventoryQuarantine},
		{"success", []bool{true}, models.RemotePoolInventoryAvailable},
		{"successful retry", []bool{false, true}, models.RemotePoolInventoryAvailable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := openPoolServiceTestDB(t)
			pool := createRemotePool(t, db, models.RemoteFamilyOutlook, "p", true)
			conn := createPoolConnection(t, db, 1, pool, "microsoft_graph", "one@example.test", models.RemotePoolInventoryAvailable, 0)
			svc := NewService(db)
			a, err := svc.Assign(pool.ID, conn.ID, 2, time.Hour)
			if err != nil {
				t.Fatal(err)
			}
			for _, ok := range tc.outcomes {
				access, err := models.LookupAccessibleRemoteConnection(db, a.UserID, conn.ID, pool.Family)
				if err != nil {
					t.Fatal(err)
				}
				if err := BeginRead(db, access); err != nil {
					t.Fatal(err)
				}
				if err := FinishRead(db, access, ok); err != nil {
					t.Fatal(err)
				}
			}
			access, err := models.LookupAccessibleRemoteConnection(db, a.UserID, conn.ID, pool.Family)
			if err != nil || !access.CanRead() || access.Generation != a.Generation || *access.AssignmentID != a.ID {
				t.Fatalf("current lease lost: %v", err)
			}
			if err := NewService(db).Return(a.ID); err != nil {
				t.Fatal(err)
			}
			row := loadPoolConnection(t, db, conn.ID)
			if row.InventoryStatus != tc.want || row.AccessGeneration != a.Generation || row.Cursor != "" {
				t.Errorf("handover state=%s generation=%d", row.InventoryStatus, row.AccessGeneration)
			}
			if tc.want == models.RemotePoolInventoryQuarantine {
				if _, err := svc.AssignManyFor(3, pool.Family, 1, time.Hour); !errors.Is(err, ErrInsufficientInventory) {
					t.Fatalf("failed read returned to sale: %v", err)
				}
			}
		})
	}
}

func TestInterruptedRetryKeepsFailedRead(t *testing.T) {
	for _, retry := range []bool{false, true} {
		name := "return after recovery"
		if retry {
			name = "successful read after recovery"
		}
		t.Run(name, func(t *testing.T) {
			db := openPoolServiceTestDB(t)
			pool := createRemotePool(t, db, models.RemoteFamilyOutlook, "retry", true)
			conn := createPoolConnection(t, db, 1, pool, "microsoft_graph", "retry@example.test", models.RemotePoolInventoryAvailable, 0)
			svc := NewService(db)
			check := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			a, err := svc.Assign(pool.ID, conn.ID, 2, time.Hour)
			check(err)
			begin := func() *models.RemoteAccessContext {
				t.Helper()
				access, err := models.LookupAccessibleRemoteConnection(db, a.UserID, conn.ID, pool.Family)
				check(err)
				check(BeginRead(db, access))
				return access
			}
			check(FinishRead(db, begin(), false))
			interrupted := begin()
			current := loadPoolConnection(t, db, conn.ID)
			revision := ReadRevision(current)
			if revision == "" {
				t.Fatal("missing revision for retry")
			}
			if err := svc.RecoverInterruptedRead(conn.ID, a.Generation, revision); !errors.Is(err, ErrConnectionBusy) {
				t.Fatalf("live retry recovered: %v", err)
			}
			// 原进程已停止，人工恢复只能结束占用，不能确认厂商读取成功。
			localReads.Delete(interrupted.Connection.Cursor)
			check(svc.RecoverInterruptedRead(conn.ID, a.Generation, revision))
			if retry {
				check(FinishRead(db, begin(), true))
			}
			check(svc.Return(a.ID))
			row := loadPoolConnection(t, db, conn.ID)
			want := models.RemotePoolInventoryQuarantine
			if retry {
				want = models.RemotePoolInventoryAvailable
			}
			if row.InventoryStatus != want || row.Cursor != "" {
				t.Fatalf("after interrupted retry got %s, want %s", row.InventoryStatus, want)
			}
			if !retry {
				if _, err := svc.AssignManyFor(3, pool.Family, 1, time.Hour); !errors.Is(err, ErrInsufficientInventory) {
					t.Fatalf("reissued after interrupted retry: %v", err)
				}
			}
		})
	}
}

func TestHandoverRevokeAndUnknownFailureStayUnavailable(t *testing.T) {
	for _, revoke := range []bool{true, false} {
		t.Run(map[bool]string{false: "failed read", true: "revoke"}[revoke], func(t *testing.T) {
			db := openPoolServiceTestDB(t)
			pool := createRemotePool(t, db, models.RemoteFamilyOutlook, "p", true)
			conn := createPoolConnection(t, db, 1, pool, "microsoft_graph", "one@example.test", models.RemotePoolInventoryAvailable, 0)
			svc := NewService(db)
			a, err := svc.Assign(pool.ID, conn.ID, 2, time.Hour)
			if err != nil {
				t.Fatal(err)
			}
			access, err := models.LookupAccessibleRemoteConnection(db, 2, conn.ID, pool.Family)
			if err != nil {
				t.Fatal(err)
			}
			if err := BeginRead(db, access); err != nil {
				t.Fatal(err)
			}
			if err := BeginRead(db, access); !errors.Is(err, ErrConnectionBusy) {
				t.Fatalf("second reader: %v", err)
			}
			if revoke {
				err = svc.Revoke(a.ID, "revoked")
			} else {
				err = svc.Return(a.ID)
			}
			if err != nil {
				t.Fatal(err)
			}
			if err := svc.ReleaseQuarantine(conn.ID, a.Generation); !errors.Is(err, ErrPoolUnavailable) {
				t.Fatalf("released in-flight: %v", err)
			}
			var count int64
			if err := AvailableInventory(db, pool.Family).Count(&count).Error; err != nil || count != 0 {
				t.Fatalf("sold before handover: %d %v", count, err)
			}
			if err := FinishRead(db, access, revoke); !errors.Is(err, gorm.ErrRecordNotFound) {
				t.Fatalf("old access: %v", err)
			}
			if c := loadPoolConnection(t, db, conn.ID); c.InventoryStatus != models.RemotePoolInventoryQuarantine {
				t.Fatalf("state=%s", c.InventoryStatus)
			}
			if err := svc.ReleaseQuarantine(conn.ID, a.Generation); err != nil {
				t.Fatal(err)
			}
			if err := db.Model(&conn).Update("status", "degraded").Error; err != nil {
				t.Fatal(err)
			}
			if _, err := svc.AssignManyFor(2, pool.Family, 1, time.Hour); !errors.Is(err, ErrInsufficientInventory) {
				t.Fatalf("degraded connection sold: %v", err)
			}
		})
	}
}

func TestRecoverInterruptedReadChecksIdentityAndPreservesLease(t *testing.T) {
	for _, kind := range []string{"reading", "returned", "revoked", "expired"} {
		t.Run(kind, func(t *testing.T) {
			db := openPoolServiceTestDB(t)
			pool := createRemotePool(t, db, models.RemoteFamilyOutlook, "recovery", true)
			c := createPoolConnection(t, db, 1, pool, "microsoft_graph", "restore@example.test", models.RemotePoolInventoryAvailable, 0)
			svc := NewService(db)
			a, err := svc.Assign(pool.ID, c.ID, 2, time.Hour)
			if err != nil {
				t.Fatal(err)
			}
			access, err := models.LookupAccessibleRemoteConnection(db, a.UserID, c.ID, pool.Family)
			if err != nil {
				t.Fatal(err)
			}
			if err := BeginRead(db, access); err != nil {
				t.Fatal(err)
			}
			switch kind {
			case "returned":
				err = svc.Return(a.ID)
			case "revoked":
				err = svc.Revoke(a.ID, "closed")
			case "expired":
				err = db.Model(a).Updates(map[string]any{"assigned_at": time.Now().Add(-time.Hour), "expires_at": time.Now().Add(-time.Minute)}).Error
			}
			if err != nil {
				t.Fatal(err)
			}
			stored := loadPoolConnection(t, db, c.ID)
			revision := ReadRevision(stored)
			if revision == "" {
				t.Fatal("missing read revision")
			}
			if err := svc.RecoverInterruptedRead(c.ID, a.Generation, revision); !errors.Is(err, ErrConnectionBusy) {
				t.Fatalf("live read recovered: %v", err)
			}
			// 模拟原进程已终止，数据库保留原始占用记录。
			localReads.Delete(stored.Cursor)
			if err := svc.RecoverInterruptedRead(c.ID, a.Generation, revision+"x"); !errors.Is(err, ErrPoolUnavailable) {
				t.Fatalf("stale read err=%v", err)
			}
			if err := svc.RecoverInterruptedRead(c.ID, a.Generation+1, revision); err == nil {
				t.Fatal("wrong generation recovered")
			}
			if err := svc.RecoverInterruptedRead(c.ID, a.Generation, revision); err != nil {
				t.Fatal(err)
			}
			if err := svc.RecoverInterruptedRead(c.ID, a.Generation, revision); err == nil {
				t.Fatal("replayed recovery")
			}
			row := loadPoolConnection(t, db, c.ID)
			if row.Cursor != "" || row.AccessGeneration != a.Generation {
				t.Fatal("invalid state after recovery")
			}
			if kind == "reading" {
				if row.InventoryStatus != models.RemotePoolInventoryAssigned {
					t.Fatalf("lost lease: %s", row.InventoryStatus)
				}
				fresh, err := models.LookupAccessibleRemoteConnection(db, a.UserID, c.ID, pool.Family)
				if err != nil || *fresh.AssignmentID != a.ID || !fresh.Assignment.ExpiresAt.Equal(*a.ExpiresAt) {
					t.Fatalf("lease changed: %v", err)
				}
				if err := BeginRead(db, fresh); err != nil {
					t.Fatal(err)
				}
				if err := FinishRead(db, access, true); !errors.Is(err, gorm.ErrRecordNotFound) {
					t.Fatalf("late completion: %v", err)
				}
				if err := FinishRead(db, fresh, true); err != nil {
					t.Fatal(err)
				}
				return
			}
			if row.InventoryStatus != models.RemotePoolInventoryQuarantine {
				t.Fatalf("state=%s", row.InventoryStatus)
			}
			if _, err := svc.AssignManyFor(a.UserID, pool.Family, 1, time.Hour); !errors.Is(err, ErrInsufficientInventory) {
				t.Fatalf("sold during recovery: %v", err)
			}
			if err := svc.ReleaseQuarantine(c.ID, a.Generation); err != nil {
				t.Fatal(err)
			}
			if _, err := svc.AssignManyFor(a.UserID, pool.Family, 1, time.Hour); err != nil {
				t.Fatal(err)
			}
		})
	}
}
