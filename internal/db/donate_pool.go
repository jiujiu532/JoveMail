package db

import (
	"fmt"

	"jovemail/internal/domainpool"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

// EnsureDonatePoolSchema 确保域名供给信息、站点捐赠设置和同域唯一索引。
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
		for _, ddl := range []string{
			`CREATE UNIQUE INDEX IF NOT EXISTS idx_donate_active_name ON donate_domain_ledgers (domain) WHERE status = 'active'`,
			`CREATE UNIQUE INDEX IF NOT EXISTS idx_donate_qualified_name ON donate_domain_ledgers (domain) WHERE reward_eligible AND qualified_at IS NOT NULL`,
			`CREATE INDEX IF NOT EXISTS idx_donate_supply ON donate_domain_ledgers (user_id, eligible_from) WHERE status = 'active' AND paused_at IS NULL`,
			`CREATE INDEX IF NOT EXISTS idx_donate_pending ON donate_domain_ledgers (eligible_from) WHERE status = 'active' AND paused_at IS NULL AND qualified_at IS NULL`,
			`CREATE INDEX IF NOT EXISTS idx_donate_unpaid ON donate_domain_ledgers (id) WHERE qualified_at IS NOT NULL AND reward_eligible AND granted_at IS NULL`,
		} {
			if err := db.Exec(ddl).Error; err != nil {
				return fmt.Errorf("donate ledger indexes: %w", err)
			}
		}
	default:
		// 方言不支持部分唯一时由 DonateDomain 应用层防双 active。
	}
	return nil
}
