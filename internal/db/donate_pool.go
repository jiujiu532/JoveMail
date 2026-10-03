package db

import (
	"fmt"

	"jovemail/internal/domainpool"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

// EnsureDonatePoolSchema 回填 Domain 池字段、老虎机单例与 active ledger 部分唯一。
func EnsureDonatePoolSchema(db *gorm.DB) error {
	if db == nil {
		return nil
	}
	if !db.Migrator().HasTable(&models.Domain{}) {
		return nil
	}
	if !db.Migrator().HasColumn(&models.Domain{}, "pool_membership") {
		return nil
	}
	if err := db.Exec(`
UPDATE domains
SET pool_membership = CASE
  WHEN pool_membership IS NULL OR pool_membership = '' THEN
    CASE WHEN mode = 'public' THEN 'in' ELSE 'none' END
  ELSE pool_membership
END
`).Error; err != nil {
		return fmt.Errorf("backfill domain pool_membership: %w", err)
	}
	if err := db.Exec(`
UPDATE domains
SET pool_origin = 'site'
WHERE pool_membership = 'in'
  AND (pool_origin IS NULL OR pool_origin = '')
  AND (
    owner_id IS NULL
    OR owner_id IN (SELECT id FROM users WHERE role = 'admin')
  )
`).Error; err != nil {
		return fmt.Errorf("backfill domain pool_origin site: %w", err)
	}
	if err := db.Exec(`
UPDATE domains
SET pool_origin = 'user',
    donated_at = CASE WHEN donated_at IS NULL THEN CURRENT_TIMESTAMP ELSE donated_at END
WHERE pool_membership = 'in'
  AND (pool_origin IS NULL OR pool_origin = '')
`).Error; err != nil {
		return fmt.Errorf("backfill domain pool_origin user: %w", err)
	}
	if err := db.Exec(`
UPDATE domains
SET pool_origin = '',
    donated_at = NULL
WHERE pool_membership = 'none'
`).Error; err != nil {
		return fmt.Errorf("clear domain pool fields for none: %w", err)
	}
	if err := ensureDonateRewardSettings(db); err != nil {
		return err
	}
	return ensureDonateActiveLedgerUnique(db)
}

func ensureDonateRewardSettings(db *gorm.DB) error {
	if !db.Migrator().HasTable(&models.DonateRewardSettings{}) {
		return nil
	}
	if _, err := domainpool.LoadSettings(db); err != nil {
		return fmt.Errorf("ensure donate reward settings: %w", err)
	}
	return nil
}

func ensureDonateActiveLedgerUnique(db *gorm.DB) error {
	if !db.Migrator().HasTable(&models.DonateDomainLedger{}) {
		return nil
	}
	switch migrationDialect(db) {
	case "postgres", "sqlite":
		if err := db.Exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_donate_ledgers_active_user_domain ON donate_domain_ledgers (user_id, domain) WHERE status = 'active'`).Error; err != nil {
			return fmt.Errorf("donate active ledger unique: %w", err)
		}
	default:
		// 方言不支持部分唯一时由 DonateDomain 应用层防双 active。
	}
	return nil
}
