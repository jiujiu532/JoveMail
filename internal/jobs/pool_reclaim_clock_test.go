package jobs

import (
	"testing"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/remotepool"
)

func TestReclaimPoolDifferentOffsetAtExactBoundary(t *testing.T) {
	db := openPoolReclaimTestDB(t)
	pool := models.RemotePool{Family: models.RemoteFamilyOutlook, Name: "clock", Enabled: true}
	if err := db.Create(&pool).Error; err != nil {
		t.Fatal(err)
	}
	conn := models.RemoteConnection{OwnerID: 1, ProviderKind: "microsoft_graph", Address: "clock@example.test", AccessMode: models.RemoteAccessModePool, PoolID: &pool.ID, InventoryStatus: models.RemotePoolInventoryAvailable, Status: "ready"}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	a, err := remotepool.NewService(db).Assign(pool.ID, conn.ID, 2, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	end := a.ExpiresAt.UTC()
	if err := db.Model(a).Update("expires_at", end).Error; err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		now    time.Time
		status string
	}{
		{end.Add(-time.Nanosecond).In(time.FixedZone("east", 8*3600)), models.RemoteAssignmentStatusActive},
		{end.In(time.FixedZone("west", -5*3600)), models.RemoteAssignmentStatusReturned},
	} {
		if err := RunExpiredPoolLeaseReclaim(db, tc.now); err != nil {
			t.Fatal(err)
		}
		var got models.RemotePoolAssignment
		if err := db.First(&got, a.ID).Error; err != nil {
			t.Fatal(err)
		}
		if got.Status != tc.status {
			t.Fatalf("at %v status=%s want=%s", tc.now, got.Status, tc.status)
		}
	}
}
