package jobs

import (
	"testing"
	"time"

	"jovemail/internal/models"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func TestRunExpiredRemoteLiveMailClaimCleanup(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&models.RemoteLiveMailClaim{}); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	rows := []models.RemoteLiveMailClaim{
		{RemoteConnectionID: 1, ProviderMessageID: "live-1", OwnerID: 9, ClaimedAt: now.Add(-2 * time.Hour), ExpiresAt: now.Add(-time.Minute)},
		{RemoteConnectionID: 1, ProviderMessageID: "live-2", OwnerID: 9, ClaimedAt: now, ExpiresAt: now.Add(time.Hour)},
	}
	if err := db.Create(&rows).Error; err != nil {
		t.Fatal(err)
	}
	if err := RunExpiredRemoteLiveMailClaimCleanup(db, now); err != nil {
		t.Fatal(err)
	}
	var left []models.RemoteLiveMailClaim
	if err := db.Find(&left).Error; err != nil {
		t.Fatal(err)
	}
	if len(left) != 1 || left[0].ProviderMessageID != "live-2" {
		t.Fatalf("left=%#v", left)
	}
}
