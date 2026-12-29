package db

import (
	"path/filepath"
	"strings"
	"testing"
	"time"

	"jovemail/internal/config"
	"jovemail/internal/models"
)

func TestCommercialMigration000029ConstraintsAndDoubleAutoMigrate(t *testing.T) {
	cfg := config.Config{
		DatabaseDriver: "sqlite",
		DatabaseURL:    filepath.Join(t.TempDir(), "t10-000029.db"),
	}
	database, err := Open(cfg)
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	sqlDB, err := database.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })

	// 连续两次完整 AutoMigrate，验证幂等且 SQLite 不因 AlterColumn 重建表丢失 CHECK 与唯一/部分索引。
	for pass := 1; pass <= 2; pass++ {
		if err := AutoMigrate(database); err != nil {
			t.Fatalf("AutoMigrate pass %d: %v", pass, err)
		}
	}

	var createSQL string
	if err := database.Raw(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'wallet_delivery_settlements'`).Scan(&createSQL).Error; err != nil {
		t.Fatalf("inspect wallet_delivery_settlements: %v", err)
	}
	if !strings.Contains(createSQL, "chk_wallet_delivery_settlements_amounts") || !strings.Contains(createSQL, "CHECK") {
		t.Fatalf("wallet_delivery_settlements lost CHECK constraints after double AutoMigrate: %s", createSQL)
	}

	for _, indexName := range []string{
		"idx_wallet_delivery_settlements_operation",
		"idx_wallet_delivery_settlements_user",
		"idx_wallet_delivery_settlements_ledger",
		"idx_credit_ledgers_money_created",
		"idx_credit_ledgers_money_reason_created",
		"idx_cdks_created_id",
		"idx_cdks_batch",
	} {
		var count int64
		if err := database.Raw(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?`, indexName).Scan(&count).Error; err != nil {
			t.Fatalf("inspect index %s: %v", indexName, err)
		}
		if count != 1 {
			t.Fatalf("expected index %s to exist after double AutoMigrate, got count=%d", indexName, count)
		}
	}

	// 验证表级 CHECK 与 operation_id 唯一约束真实生效。
	now := time.Now().UTC()
	actorID := uint(1)
	valid := models.WalletDeliverySettlement{
		OperationID:      101,
		UserID:           10,
		OriginalLedgerID: 201,
		DueCents:         300,
		RefundCents:      200,
		ActorID:          &actorID,
		ActorKind:        "root",
		Reason:           "verified partial delivery",
		SettledAt:        now,
	}
	if err := database.Create(&valid).Error; err != nil {
		t.Fatalf("create valid settlement: %v", err)
	}

	dup := valid
	dup.ID = 0
	if err := database.Create(&dup).Error; err == nil {
		t.Fatal("expected unique violation for duplicate operation_id")
	}

	negDue := valid
	negDue.ID = 0
	negDue.OperationID = 102
	negDue.DueCents = -1
	if err := database.Create(&negDue).Error; err == nil {
		t.Fatal("expected CHECK violation for negative due_cents")
	}

	negRefund := valid
	negRefund.ID = 0
	negRefund.OperationID = 103
	negRefund.RefundCents = -1
	if err := database.Create(&negRefund).Error; err == nil {
		t.Fatal("expected CHECK violation for negative refund_cents")
	}

	badActorKind := valid
	badActorKind.ID = 0
	badActorKind.OperationID = 104
	badActorKind.ActorKind = "admin"
	if err := database.Create(&badActorKind).Error; err == nil {
		t.Fatal("expected CHECK violation for invalid actor_kind")
	}

	blankReason := valid
	blankReason.ID = 0
	blankReason.OperationID = 105
	blankReason.Reason = "   "
	if err := database.Create(&blankReason).Error; err == nil {
		t.Fatal("expected CHECK violation for blank reason")
	}
}
