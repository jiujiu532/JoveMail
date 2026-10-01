package quota

import (
	"testing"
	"time"

	"jovemail/internal/models"

	"gorm.io/gorm"
)

func storageMessage(id string, ownerID uint, occupied int64, ready bool) models.Message {
	return models.Message{
		ID:                 id,
		Recipient:          id + "@example.test",
		RecipientLocal:     id,
		RecipientDomain:    "example.test",
		RootDomain:         "example.test",
		OwnerID:            &ownerID,
		FromAddress:        "from@example.test",
		Subject:            id,
		OccupiedBytes:      occupied,
		OccupiedBytesReady: ready,
		ExpiresAt:          time.Now().Add(time.Hour),
	}
}

func TestOccupiedOfDoesNotDoubleCountEMLAttachments(t *testing.T) {
	got := OccupiedOf("eml/a.eml", 100, "text", "<html>", 40)
	if got != 100 {
		t.Fatalf("occupied = %d, want 100 (EML only)", got)
	}
	got = OccupiedOf("", 0, "ab", "cd", 10)
	if got != 14 {
		t.Fatalf("occupied = %d, want 14 (text+html+atts)", got)
	}
}

func TestAllowWriteSkipsGateWhileAccountingPending(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"storage_bytes":50}`)
	user := quotaUser(t, db, nil)
	msg := storageMessage("pending-bytes", user.ID, 0, false)
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	if err := AllowWrite(db, user.ID, 100); err != nil {
		t.Fatalf("pending accounting should allow write, got %v", err)
	}
}

func TestAllowWriteRejectsWhenReadyAndFull(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"storage_bytes":50}`)
	user := quotaUser(t, db, nil)
	msg := storageMessage("ready-bytes", user.ID, 50, true)
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	requireExhausted(t, AllowWrite(db, user.ID, 1), DimStorageBytes)
}

func TestCountedStorageExcludesPoolMessages(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"storage_bytes":10}`)
	user := quotaUser(t, db, nil)
	pool := models.RemoteConnection{
		OwnerID:      user.ID,
		AccessMode:   models.RemoteAccessModePool,
		ProviderKind: "microsoft_graph",
		Address:      "pool@example.test",
		Status:       "active",
	}
	if err := db.Create(&pool).Error; err != nil {
		t.Fatal(err)
	}
	self := models.RemoteConnection{
		OwnerID:      user.ID,
		AccessMode:   models.RemoteAccessModeSelfBound,
		ProviderKind: "microsoft_graph",
		Address:      "self@example.test",
		Status:       "active",
	}
	if err := db.Create(&self).Error; err != nil {
		t.Fatal(err)
	}
	first := storageMessage("first-party", user.ID, 4, true)
	selfMsg := storageMessage("self-bound", user.ID, 3, true)
	selfMsg.RemoteConnectionID = &self.ID
	poolMsg := storageMessage("pool-lease", user.ID, 100, true)
	poolMsg.RemoteConnectionID = &pool.ID
	for _, row := range []models.Message{first, selfMsg, poolMsg} {
		if err := db.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
	}
	used, err := countedUsedBytes(db, user.ID)
	if err != nil {
		t.Fatal(err)
	}
	if used != 7 {
		t.Fatalf("used = %d, want 7 (pool excluded)", used)
	}
	if err := AllowWrite(db, user.ID, 3); err != nil {
		t.Fatalf("3 more bytes should fit under 10, got %v", err)
	}
	requireExhausted(t, AllowWrite(db, user.ID, 4), DimStorageBytes)
	if err := GateForConnection(db, pool.ID); err != nil {
		t.Fatalf("pool gate should allow, got %v", err)
	}
}

func TestCountedStorageIncludesEmptyAccessModeAsSelfBound(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"storage_bytes":10}`)
	user := quotaUser(t, db, nil)
	legacy := models.RemoteConnection{
		OwnerID:      user.ID,
		AccessMode:   "",
		ProviderKind: "microsoft_graph",
		Address:      "legacy@example.test",
		Status:       "active",
	}
	if err := db.Create(&legacy).Error; err != nil {
		t.Fatal(err)
	}
	msg := storageMessage("legacy-self", user.ID, 6, true)
	msg.RemoteConnectionID = &legacy.ID
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	used, err := countedUsedBytes(db, user.ID)
	if err != nil {
		t.Fatal(err)
	}
	if used != 6 {
		t.Fatalf("used = %d, want 6 (empty access_mode is self-bound)", used)
	}
}

func TestAllowWriteStopsImmediatelyWhenAddOnDrops(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"storage_bytes":50}`)
	user := quotaUser(t, db, nil)
	msg := storageMessage("addon-used", user.ID, 120, true)
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	SetStorageAddOn(func(_ *gorm.DB, _ uint) int64 { return 100 })
	t.Cleanup(func() { SetStorageAddOn(nil) })
	if err := AllowWrite(db, user.ID, 1); err != nil {
		t.Fatalf("with 100 extra bytes limit=150, 120 used should allow, got %v", err)
	}
	SetStorageAddOn(nil)
	requireExhausted(t, AllowWrite(db, user.ID, 1), DimStorageBytes)
}
