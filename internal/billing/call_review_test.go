package billing

import (
	"errors"
	"testing"
	"time"

	"jovemail/internal/models"

	"gorm.io/gorm"
)

func TestReviewInterruptedCallRequiresVerifiedResultAndRoot(t *testing.T) {
	db, u := walletDB(t)
	if err := db.AutoMigrate(&models.AuditLog{}); err != nil {
		t.Fatal(err)
	}
	root := models.User{Role: models.UserRoleAdmin, Enabled: true, IsRoot: true, Email: "reviewer@example.test"}
	key := models.APIKey{OwnerID: &u.ID, Enabled: true}
	for _, row := range []any{&root, &key} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	seedBalance(t, db, u.ID, 100, 0)
	cutoff := time.Now().Add(-time.Minute)
	for _, id := range []string{"charged", "released", "active"} {
		at := cutoff.Add(-time.Minute)
		if id == "active" {
			at = cutoff
		}
		hold := models.APICallHold{ID: id, UserID: u.ID, APIKeyID: key.ID, Source: sourceAuto, Cents: 30, Calls: 5, CreatedAt: at}
		if err := db.Create(&hold).Error; err != nil {
			t.Fatal(err)
		}
	}
	accepted, rejected := true, false
	review := func(id string, actor uint, verified *bool) error {
		return ReviewInterruptedCall(db, u.ID, actor, id, cutoff, verified, "audit-17")
	}
	if err := review("charged", root.ID, nil); !errors.Is(err, ErrUnconfirmed) {
		t.Fatal(err)
	}
	if err := review("active", root.ID, &rejected); !errors.Is(err, ErrCallPending) {
		t.Fatal(err)
	}
	if err := review("charged", u.ID, &accepted); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatal(err)
	}
	if b, spendable, err := WalletBalances(db, u.ID); err != nil || b.Cents != 100 || spendable.Cents != 10 {
		t.Fatalf("before review: %+v %+v %v", b, spendable, err)
	}
	for range 2 {
		if err := review("charged", root.ID, &accepted); err != nil {
			t.Fatal(err)
		}
		if err := review("released", root.ID, &rejected); err != nil {
			t.Fatal(err)
		}
	}
	if err := review("released", root.ID, &accepted); !errors.Is(err, ErrReplayConflict) {
		t.Fatal(err)
	}
	if b, spendable, err := WalletBalances(db, u.ID); err != nil || b.Cents != 70 || spendable.Cents != 40 || b.Calls != 4 {
		t.Fatalf("after review: %+v %+v %v", b, spendable, err)
	}
	var n int64
	if err := db.Model(&models.AuditLog{}).Where("target_type = ? AND metadata = ?", "api_call_hold", "audit-17").Count(&n).Error; err != nil || n != 2 {
		t.Fatalf("audit rows=%d err=%v", n, err)
	}
	if err := db.First(&key, key.ID).Error; err != nil || key.TotalUsed != 1 {
		t.Fatalf("key total=%d err=%v", key.TotalUsed, err)
	}
}
