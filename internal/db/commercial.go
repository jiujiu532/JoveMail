package db

import (
	"fmt"

	"jovemail/internal/models"

	"gorm.io/gorm"
)

// EnsureCommercialQueryIndexes 在 AutoMigrate 之后幂等确保 T10 全站资金流水、CDK 检索与交付结算索引存在。
// 同时覆盖从 SQL 迁移启动的生产库与直接 AutoMigrate 的隔离测试库。
func EnsureCommercialQueryIndexes(database *gorm.DB) error {
	if database == nil {
		return nil
	}
	session := database.Session(&gorm.Session{NewDB: true})

	if session.Migrator().HasTable(&models.WalletDeliverySettlement{}) {
		stmts := []string{
			`CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_delivery_settlements_operation ON wallet_delivery_settlements (operation_id)`,
			`CREATE INDEX IF NOT EXISTS idx_wallet_delivery_settlements_user ON wallet_delivery_settlements (user_id)`,
			`CREATE INDEX IF NOT EXISTS idx_wallet_delivery_settlements_ledger ON wallet_delivery_settlements (original_ledger_id)`,
		}
		for _, stmt := range stmts {
			if err := session.Exec(stmt).Error; err != nil {
				return fmt.Errorf("ensure wallet_delivery_settlements index: %w", err)
			}
		}
	}

	if session.Migrator().HasTable(&models.CreditLedger{}) {
		stmts := []string{
			`CREATE INDEX IF NOT EXISTS idx_credit_ledgers_money_created ON credit_ledgers (created_at DESC, id DESC) WHERE reason <> 'order_paid' AND delta_cents <> 0`,
			`CREATE INDEX IF NOT EXISTS idx_credit_ledgers_money_reason_created ON credit_ledgers (reason, created_at DESC, id DESC) WHERE reason <> 'order_paid' AND delta_cents <> 0`,
		}
		for _, stmt := range stmts {
			if err := session.Exec(stmt).Error; err != nil {
				return fmt.Errorf("ensure credit_ledgers commercial index: %w", err)
			}
		}
	}

	if session.Migrator().HasTable(&models.CDK{}) {
		stmts := []string{
			`CREATE INDEX IF NOT EXISTS idx_cdks_created_id ON cdks (created_at DESC, id DESC)`,
			`CREATE INDEX IF NOT EXISTS idx_cdks_batch ON cdks (batch)`,
		}
		for _, stmt := range stmts {
			if err := session.Exec(stmt).Error; err != nil {
				return fmt.Errorf("ensure cdks commercial index: %w", err)
			}
		}
	}

	return nil
}
