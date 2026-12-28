package jobs

import (
	"testing"
	"time"

	"jovemail/internal/models"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func TestRefreshStartupClosesOnlyInterruptedJobs(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { sqlDB.Close() })
	if err = db.AutoMigrate(&models.RemoteRefreshJob{}, &models.RemoteRefreshLog{}); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	before := now.Add(-time.Hour)
	rows := []models.RemoteRefreshJob{
		{OwnerID: 1, Family: "gmail", Status: "running", Total: 6, Succeeded: 2, Failed: 1, CreatedAt: before},
		{OwnerID: 2, Family: "outlook", Status: "running", StopRequested: true, CreatedAt: before},
		{OwnerID: 2, Family: "outlook", Status: "pending", CreatedAt: before},
		{OwnerID: 1, Family: "gmail", Status: "completed", CreatedAt: before, FinishedAt: &before},
		{OwnerID: 2, Family: "outlook", Status: "running", CreatedAt: now},
	}
	if err = db.Create(&rows).Error; err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err = CloseInterruptedRefreshes(db, now); err != nil {
			t.Fatal(err)
		}
	}
	var got []models.RemoteRefreshJob
	if err = db.Order("id").Find(&got).Error; err != nil {
		t.Fatal(err)
	}
	for i, want := range []string{"failed", "stopped", "failed", "completed", "running"} {
		if got[i].Status != want || (i < 3 && (got[i].FinishedAt == nil || !got[i].FinishedAt.Equal(now))) {
			t.Fatalf("job %d: %+v", i, got[i])
		}
	}
	if got[0].Succeeded != 2 || got[0].Failed != 1 || got[4].FinishedAt != nil || !got[3].FinishedAt.Equal(before) {
		t.Fatal("recovery overwrote durable results")
	}
}

func TestImportStartupClosesOnlyInterruptedJobs(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { sqlDB.Close() })
	if err = db.AutoMigrate(&models.RemoteImportJob{}, &models.RemoteImportLog{}); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	before := now.Add(-time.Hour)
	rows := []models.RemoteImportJob{
		{OwnerID: 1, Family: "outlook", Status: "running", Total: 10, Processed: 3, Created: 2, Rejected: 1, CreatedAt: before},
		{OwnerID: 2, Family: "gmail", Status: "running", StopRequested: true, CreatedAt: before},
		{OwnerID: 2, Family: "gmail", Status: "pending", CreatedAt: before},
		{OwnerID: 1, Family: "outlook", Status: "completed", CreatedAt: before, FinishedAt: &before},
		{OwnerID: 2, Family: "outlook", Status: "running", CreatedAt: now},
	}
	if err = db.Create(&rows).Error; err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err = CloseInterruptedImports(db, now); err != nil {
			t.Fatal(err)
		}
	}
	var got []models.RemoteImportJob
	if err = db.Order("id").Find(&got).Error; err != nil {
		t.Fatal(err)
	}
	for i, want := range []string{"failed", "stopped", "failed", "completed", "running"} {
		if got[i].Status != want || (i < 3 && (got[i].FinishedAt == nil || !got[i].FinishedAt.Equal(now))) {
			t.Fatalf("import job %d: %+v", i, got[i])
		}
	}
	if got[0].Processed != 3 || got[0].Created != 2 || got[0].Rejected != 1 || got[4].FinishedAt != nil || !got[3].FinishedAt.Equal(before) {
		t.Fatal("import recovery overwrote durable results")
	}
}
