package db

import (
	"fmt"

	"jovemail/internal/models"

	"gorm.io/gorm"
)

const (
	remotePoolActiveAssignmentIndex = "idx_remote_pool_assignment_active_connection"
	remoteLiveClaimLegacyUnique     = "idx_remote_live_claim_conn_pid"
	remoteLiveClaimGenerationUnique = "idx_remote_live_claim_conn_pid_gen"
)

// EnsureRemotePoolSchema backfills self-bound access mode, dedupes active
// assignments, then installs partial unique + live-claim generation unique
// after AutoMigrate has created the new columns.
func EnsureRemotePoolSchema(db *gorm.DB) error {
	if db == nil {
		return nil
	}
	if err := BackfillRemoteAccessMode(db); err != nil {
		return err
	}
	if !db.Migrator().HasTable(&models.RemotePoolAssignment{}) {
		return ensureRemoteLiveClaimGenerationUnique(db, migrationDialect(db))
	}
	dialect := migrationDialect(db)
	switch dialect {
	case "sqlite":
		if err := db.Exec(`
DELETE FROM remote_pool_assignments
WHERE status = 'active'
  AND id IN (
    SELECT extra.id
    FROM remote_pool_assignments extra
    INNER JOIN remote_pool_assignments keeper
      ON keeper.remote_connection_id = extra.remote_connection_id
     AND keeper.status = 'active'
     AND extra.status = 'active'
     AND keeper.id < extra.id
)`).Error; err != nil {
			return fmt.Errorf("dedupe active pool assignments: %w", err)
		}
		_ = db.Exec(`DROP INDEX IF EXISTS ` + remotePoolActiveAssignmentIndex).Error
		if err := db.Exec(`
CREATE UNIQUE INDEX IF NOT EXISTS ` + remotePoolActiveAssignmentIndex + `
  ON remote_pool_assignments(remote_connection_id)
  WHERE status = 'active'`).Error; err != nil {
			return fmt.Errorf("create active pool assignment unique index: %w", err)
		}
	case "postgres":
		if err := db.Exec(`
DELETE FROM remote_pool_assignments extra
USING remote_pool_assignments keeper
WHERE extra.status = 'active'
  AND keeper.status = 'active'
  AND keeper.remote_connection_id = extra.remote_connection_id
  AND keeper.id < extra.id`).Error; err != nil {
			return fmt.Errorf("dedupe active pool assignments: %w", err)
		}
		_ = db.Exec(`DROP INDEX IF EXISTS ` + remotePoolActiveAssignmentIndex).Error
		if err := db.Exec(`
CREATE UNIQUE INDEX IF NOT EXISTS ` + remotePoolActiveAssignmentIndex + `
  ON remote_pool_assignments(remote_connection_id)
  WHERE status = 'active'`).Error; err != nil {
			return fmt.Errorf("create active pool assignment unique index: %w", err)
		}
	}
	return ensureRemoteLiveClaimGenerationUnique(db, dialect)
}

func BackfillRemoteAccessMode(db *gorm.DB) error {
	ok, err := hasTableColumns(db, "remote_connections", "access_mode")
	if err != nil || !ok {
		return err
	}
	return db.Model(&models.RemoteConnection{}).
		Where("access_mode IS NULL OR access_mode = ?", "").
		Update("access_mode", models.RemoteAccessModeSelfBound).Error
}

func ensureRemoteLiveClaimGenerationUnique(db *gorm.DB, dialect string) error {
	if !db.Migrator().HasTable(&models.RemoteLiveMailClaim{}) {
		return nil
	}
	if !db.Migrator().HasColumn(&models.RemoteLiveMailClaim{}, "access_generation") {
		return nil
	}
	if err := db.Model(&models.RemoteLiveMailClaim{}).
		Where("access_generation IS NULL").
		Update("access_generation", 0).Error; err != nil {
		return fmt.Errorf("backfill live claim access_generation: %w", err)
	}
	switch dialect {
	case "sqlite", "postgres":
		_ = db.Exec(`DROP INDEX IF EXISTS ` + remoteLiveClaimLegacyUnique).Error
		_ = db.Exec(`DROP INDEX IF EXISTS ` + remoteLiveClaimGenerationUnique).Error
		if err := db.Exec(`
CREATE UNIQUE INDEX IF NOT EXISTS ` + remoteLiveClaimGenerationUnique + `
  ON remote_live_mail_claims(remote_connection_id, provider_message_id, access_generation)`).Error; err != nil {
			return fmt.Errorf("create live claim generation unique index: %w", err)
		}
		return nil
	default:
		return nil
	}
}
