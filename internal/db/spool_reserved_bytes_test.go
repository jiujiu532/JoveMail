package db

import (
	"jovemail/internal/models"
	"testing"
)

func TestSpoolReservedBytesMigration(t *testing.T) {
	db := openSQLiteTestDB(t)
	for i := 0; i < 2; i++ {
		if err := AutoMigrate(db); err != nil {
			t.Fatal(err)
		}
		if !db.Migrator().HasColumn(&models.InboundSpoolItem{}, "reserved_bytes") {
			t.Fatal("missing spool reservation column")
		}
		var n int64
		if err := db.Table("schema_migrations").Where("version = ?", 21).Count(&n).Error; err != nil || n != 1 {
			t.Fatalf("marker count=%d err=%v", n, err)
		}
	}
}
