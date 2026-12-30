package db

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"jovemail/internal/config"
	"jovemail/internal/localday"
	"jovemail/internal/models"

	"github.com/glebarez/sqlite"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

func Open(cfg config.Config) (*gorm.DB, error) {
	driver := strings.ToLower(cfg.DatabaseDriver)
	if strings.HasPrefix(cfg.DatabaseURL, "postgres://") || strings.HasPrefix(cfg.DatabaseURL, "postgresql://") {
		driver = "postgres"
	}

	gormConfig := &gorm.Config{Logger: newGormLogger()}
	switch driver {
	case "postgres", "postgresql":
		db, err := gorm.Open(postgres.Open(cfg.DatabaseURL), gormConfig)
		if err != nil {
			return nil, err
		}
		if err := configurePostgresPool(db, cfg); err != nil {
			return nil, err
		}
		return db, nil
	case "sqlite", "sqlite3", "":
		return openSQLite(cfg.DatabaseURL, gormConfig)
	default:
		return nil, fmt.Errorf("unsupported database driver %q", cfg.DatabaseDriver)
	}
}

func openSQLite(dsn string, gormConfig *gorm.Config) (*gorm.DB, error) {
	dsn, err := prepareDefaultSQLiteDSN(dsn)
	if err != nil {
		return nil, err
	}
	dir := filepath.Dir(dsn)
	if err := os.MkdirAll(dir, 0o750); err != nil && dir != "." {
		return nil, err
	}

	db, err := gorm.Open(sqlite.Open(sqliteDSNWithPragmas(dsn)), gormConfig)
	if err != nil {
		return nil, err
	}
	if err := configureSQLitePool(db); err != nil {
		return nil, err
	}
	if err := configureSQLite(db); err != nil {
		return nil, err
	}
	return db, nil
}

// prepareDefaultSQLiteDSN renames the previous product default SQLite database
// (and existing -wal/-shm companions) onto the current default path when the
// configured DSN is exactly one of the built-in defaults. Explicit DATABASE_URL
// values never migrate. Concurrent old+new main files fail closed.
func prepareDefaultSQLiteDSN(dsn string) (string, error) {
	dsn = strings.TrimSpace(dsn)
	pairs := []struct {
		current  string
		previous string
	}{
		{current: config.DefaultSQLiteDatabaseURL, previous: config.PreviousDefaultSQLiteDatabaseURL},
		{current: config.DefaultDockerSQLiteDatabaseURL, previous: config.PreviousDefaultDockerSQLiteDatabaseURL},
	}
	for _, pair := range pairs {
		if !sameSQLitePath(dsn, pair.current) {
			continue
		}
		if err := maybeMigrateDefaultSQLite(pair.previous, pair.current); err != nil {
			return "", err
		}
		return pair.current, nil
	}
	return dsn, nil
}

func maybeMigrateDefaultSQLite(previousMain, currentMain string) error {
	previousExists := sqliteFileExists(previousMain)
	currentExists := sqliteFileExists(currentMain)
	switch {
	case previousExists && currentExists:
		return fmt.Errorf(
			"sqlite default database conflict: both %q and %q exist; back up both files, keep exactly one main database (plus its -wal/-shm companions if any), then restart; automatic merge/overwrite is refused",
			previousMain,
			currentMain,
		)
	case !previousExists:
		return nil
	}

	// Rename previous main + existing companions only when the current side has
	// no main/companion files yet (fail closed on partial target presence).
	companions := []string{"", "-wal", "-shm"}
	for _, suffix := range companions {
		if suffix == "" {
			continue
		}
		if sqliteFileExists(currentMain + suffix) {
			return fmt.Errorf(
				"sqlite default database migration refused: target companion %q already exists while migrating from %q; resolve manually",
				currentMain+suffix,
				previousMain,
			)
		}
	}

	for _, suffix := range companions {
		src := previousMain + suffix
		dst := currentMain + suffix
		if suffix != "" && !sqliteFileExists(src) {
			continue
		}
		if err := os.Rename(src, dst); err != nil {
			return fmt.Errorf("sqlite default database migration rename %q -> %q failed: %w; restore from backup and retry", src, dst, err)
		}
	}
	return nil
}

func sameSQLitePath(a, b string) bool {
	return filepath.Clean(strings.TrimSpace(a)) == filepath.Clean(strings.TrimSpace(b))
}

func sqliteFileExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

func sqliteDSNWithPragmas(dsn string) string {
	const pragmas = "_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=foreign_keys(ON)"

	base, fragment, hasFragment := strings.Cut(dsn, "#")
	separator := "?"
	if strings.Contains(base, "?") {
		separator = "&"
	}
	if strings.HasSuffix(base, "?") || strings.HasSuffix(base, "&") {
		separator = ""
	}

	configured := base + separator + pragmas
	if hasFragment {
		configured += "#" + fragment
	}
	return configured
}

func configureSQLitePool(db *gorm.DB) error {
	sqlDB, err := db.DB()
	if err != nil {
		return err
	}
	sqlDB.SetMaxOpenConns(1)
	sqlDB.SetMaxIdleConns(1)
	return nil
}

func configurePostgresPool(db *gorm.DB, cfg config.Config) error {
	sqlDB, err := db.DB()
	if err != nil {
		return err
	}
	maxOpen := cfg.DBMaxOpenConns
	if maxOpen <= 0 {
		maxOpen = 25
	}
	maxIdle := cfg.DBMaxIdleConns
	if maxIdle < 0 {
		maxIdle = 0
	}
	if maxIdle > maxOpen {
		maxIdle = maxOpen
	}
	sqlDB.SetMaxOpenConns(maxOpen)
	sqlDB.SetMaxIdleConns(maxIdle)
	sqlDB.SetConnMaxLifetime(time.Hour)
	sqlDB.SetConnMaxIdleTime(10 * time.Minute)
	return nil
}

func configureSQLite(db *gorm.DB) error {
	pragmas := []string{
		"PRAGMA journal_mode=WAL",
		"PRAGMA busy_timeout=5000",
		"PRAGMA foreign_keys=ON",
	}
	for _, pragma := range pragmas {
		if err := db.Exec(pragma).Error; err != nil {
			return fmt.Errorf("%s: %w", pragma, err)
		}
	}
	return nil
}

func AutoMigrate(db *gorm.DB) error {
	if err := RunMigrations(db); err != nil {
		return err
	}
	hadPendingRegistrationTable := db.Migrator().HasTable(&models.PendingRegistration{})
	if err := db.AutoMigrate(
		&models.User{},
		&models.PendingRegistration{},
		&models.RegistrationCaptcha{},
		&models.OAuthIdentity{},
		&models.PasskeyCredential{},
		&models.WebAuthnSession{},
		&models.OAuthProviderSetting{},
		&models.DomainCheckSettings{},
		&models.DomainCheckRun{},
		&models.Domain{},
		&models.APIKey{},
		&models.SessionToken{},
		&models.RemoteConnectionGroup{},
		&models.RemoteConnectionTag{},
		&models.RemotePool{},
		&models.RemoteConnection{},
		&models.RemotePoolAssignment{},
		&models.RemoteConnectionTagJoin{},
		&models.RemoteAlias{},
		&models.Mailbox{},
		&models.Message{},
		&models.MessageAttachment{},
		&models.InboundSpoolItem{},
		&models.DeliveryEvidence{},
		&models.BatchTask{},
		&models.BatchRound{},
		&models.BatchTarget{},
		&models.BatchCorrection{},
		&models.PurchaseConsent{},
		&models.WalletOperation{},
		&models.WalletDeliverySettlement{},
		&models.APICallHold{},
		&models.DonateAccount{},
		&models.DonateViolation{},
		&models.ExtractorRule{},
		&models.ExtractionResult{},
		&models.RemoteRefreshJob{},
		&models.RemoteRefreshJobItem{},
		&models.RemoteConnectionSyncLease{},
		&models.RemoteRefreshLog{},
		&models.RemoteImportJob{},
		&models.RemoteImportLog{},
		&models.RemoteLiveMailClaim{},
		&models.RemoteMessageTombstone{},
		&models.DNSProviderAccount{},
		&models.DNSChangeSet{},
		&models.DNSChangeOperation{},
		&models.MessageDailyStat{},
		&models.ShareLink{},
		&models.ShareLinkAccessLog{},
		&models.WebhookEndpoint{},
		&models.WebhookDelivery{},
		&models.EmailDelivery{},
		&models.APIUsageLog{},
		&models.Notification{},
		&models.Announcement{},
		&models.AnnouncementRead{},
		&models.DomainCheckResultRecord{},
		&models.AuditLog{},
		&models.SystemQuotaSettings{},
		&models.SystemMailPlaneSettings{},
		&models.LoginSettings{},
		&models.Plan{},
		&models.PlanBenefitVersion{},
		&models.UserQuotaOverride{},
		&models.Order{},
		&models.CreditLedger{},
		&models.SystemBillingSettings{},
		&models.CDKIssueSpec{},
		&models.CDK{},
		&models.CDKRedemption{},
		&models.UserPlanGrant{},
		&models.UserAddonGrant{},
		&models.RootAssignment{},
		&models.MembershipGrant{},
		&models.MembershipSchedule{},
		&models.MembershipRevocation{},
		&models.DonateDomainLedger{},
		&models.DonateDomainDraw{},
		&models.DonateRewardGrant{},
		&models.DonateRewardSettings{},
		&models.PlanConfigHistory{},
		&models.SettingsConfigHistory{},
		&models.FeedbackTicket{},
		&models.FeedbackMessage{},
		&models.SiteCalendar{},
		&models.CalendarJobRun{},
		&models.UserPermissionRevocation{},
		&models.ExportJob{},
		&models.ExportJobScopeTarget{},
		&models.ExportObject{},
		&models.StorageIdentity{},
		&models.WorkerRoleState{},
		&models.WorkerInstance{},
		&models.RuntimeEvent{},
	); err != nil {
		return err
	}
	if err := ensureBatchIndexes(db); err != nil {
		return err
	}
	if err := EnsureShareLinkMailboxShareSchema(db); err != nil {
		return err
	}
	if err := EnsureRemoteSafetySchema(db); err != nil {
		return err
	}
	if err := EnsureRemotePoolSchema(db); err != nil {
		return err
	}
	if err := EnsureRemoteRefreshIdempotencySchema(db); err != nil {
		return err
	}
	if err := EnsureTaskCenterAndRefreshRecoverySchema(db); err != nil {
		return err
	}
	if err := EnsureExportSchema(db); err != nil {
		return err
	}
	if err := EnsureWorkerRuntimeSchema(db); err != nil {
		return err
	}
	if err := EnsureDNSChangeSetContextSchema(db); err != nil {
		return err
	}
	if err := EnsureEntitlementSchema(db); err != nil {
		return err
	}
	if err := EnsureBillingSchema(db); err != nil {
		return err
	}
	if err := EnsureCommercialQueryIndexes(db); err != nil {
		return err
	}
	if err := BackfillExistingUsersEmailVerified(db, hadPendingRegistrationTable); err != nil {
		return err
	}
	if err := BackfillUserNicknameDefaults(db); err != nil {
		return err
	}
	if err := BackfillUserAuthzRevision(db); err != nil {
		return err
	}
	if err := BackfillSettingsVersions(db); err != nil {
		return err
	}
	if err := BackfillDomainBoolDefaults(db); err != nil {
		return err
	}
	if err := BackfillMessageOwnership(db); err != nil {
		return err
	}
	// 依赖站点业务日历的回填（BackfillMessageDailyStats / BackfillMailboxCounters）已拆出 AutoMigrate，
	// 由启动流在确认并加载 site_calendar 后调用 RunCalendarBackfills 执行，避免异机迁机重启按新宿主 time.Local 写错桶。
	if err := BackfillDomainFirstVerifiedAt(db); err != nil {
		return err
	}
	return EnsureDonatePoolSchema(db)
}

// EnsureRemoteRefreshIdempotencySchema 在 AutoMigrate 之后幂等确保 remote_refresh_jobs
// 按 (owner_id, family, request_id) 的非空部分唯一索引存在，覆盖全新空库、存量升级库与双次 AutoMigrate。
func EnsureRemoteRefreshIdempotencySchema(db *gorm.DB) error {
	if db == nil {
		return nil
	}
	session := db.Session(&gorm.Session{NewDB: true})
	if !session.Migrator().HasTable(&models.RemoteRefreshJob{}) {
		return nil
	}
	if err := session.Exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_remote_refresh_jobs_owner_family_request_id ON remote_refresh_jobs (owner_id, family, request_id) WHERE request_id <> ''`).Error; err != nil {
		return fmt.Errorf("ensure remote_refresh_jobs idempotency index: %w", err)
	}
	return nil
}

// EnsureTaskCenterAndRefreshRecoverySchema 在 AutoMigrate 之后幂等确保 T15 任务中心与持久刷新恢复索引存在，
// 兼容 SQLite 与 PostgreSQL 双库、全新空库、存量升级库与双次 AutoMigrate。
func EnsureTaskCenterAndRefreshRecoverySchema(db *gorm.DB) error {
	if db == nil {
		return nil
	}
	session := db.Session(&gorm.Session{NewDB: true})
	if session.Migrator().HasTable(&models.RemoteRefreshJobItem{}) {
		for _, stmt := range []string{
			`CREATE UNIQUE INDEX IF NOT EXISTS idx_remote_refresh_job_items_job_conn ON remote_refresh_job_items (job_id, connection_id)`,
			`CREATE INDEX IF NOT EXISTS idx_remote_refresh_job_items_job_state_ordinal ON remote_refresh_job_items (job_id, state, ordinal)`,
			`CREATE INDEX IF NOT EXISTS idx_remote_refresh_job_items_conn_state ON remote_refresh_job_items (connection_id, state)`,
		} {
			if err := session.Exec(stmt).Error; err != nil {
				return fmt.Errorf("ensure remote_refresh_job_items index: %w", err)
			}
		}
	}
	if session.Migrator().HasTable(&models.RemoteRefreshJob{}) {
		for _, stmt := range []string{
			`CREATE INDEX IF NOT EXISTS idx_remote_refresh_jobs_owner_created_id ON remote_refresh_jobs (owner_id, created_at DESC, id DESC)`,
			`CREATE INDEX IF NOT EXISTS idx_remote_refresh_jobs_claim ON remote_refresh_jobs (status, stop_requested, available_at, id)`,
			`CREATE INDEX IF NOT EXISTS idx_remote_refresh_jobs_lease ON remote_refresh_jobs (status, lease_expires_at)`,
		} {
			if err := session.Exec(stmt).Error; err != nil {
				return fmt.Errorf("ensure remote_refresh_jobs task index: %w", err)
			}
		}
	}
	if session.Migrator().HasTable(&models.RemoteImportJob{}) {
		if err := session.Exec(`CREATE INDEX IF NOT EXISTS idx_remote_import_jobs_owner_created_id ON remote_import_jobs (owner_id, created_at DESC, id DESC)`).Error; err != nil {
			return fmt.Errorf("ensure remote_import_jobs task index: %w", err)
		}
	}
	if session.Migrator().HasTable(&models.BatchTask{}) {
		if err := session.Exec(`CREATE INDEX IF NOT EXISTS idx_batch_tasks_owner_created_id ON batch_tasks (owner_id, created_at DESC, id DESC)`).Error; err != nil {
			return fmt.Errorf("ensure batch_tasks task index: %w", err)
		}
	}
	return nil
}

// EnsureExportSchema 在 AutoMigrate 之后幂等确保 T16 快照导出与分模块撤权代次相关索引存在，
// 兼容 SQLite 与 PostgreSQL 16 双库、全新空库、存量升级库与双次 AutoMigrate。
func EnsureExportSchema(db *gorm.DB) error {
	if db == nil {
		return nil
	}
	session := db.Session(&gorm.Session{NewDB: true})
	if session.Migrator().HasTable(&models.ExportJob{}) {
		for _, stmt := range []string{
			`CREATE UNIQUE INDEX IF NOT EXISTS idx_export_jobs_scope_initiator_req ON export_jobs (scope, initiator_id, request_id)`,
			`CREATE INDEX IF NOT EXISTS idx_export_jobs_scope_initiator_accepted_id ON export_jobs (scope, initiator_id, accepted_at DESC, id DESC)`,
			`CREATE INDEX IF NOT EXISTS idx_export_jobs_scope_initiator_module_status ON export_jobs (scope, initiator_id, required_module, status)`,
			`CREATE INDEX IF NOT EXISTS idx_export_jobs_queue ON export_jobs (status, stop_requested, available_at, id)`,
			`CREATE INDEX IF NOT EXISTS idx_export_jobs_lease ON export_jobs (status, lease_expires_at)`,
			`CREATE INDEX IF NOT EXISTS idx_export_jobs_file_expires ON export_jobs (file_status, expires_at)`,
		} {
			if err := session.Exec(stmt).Error; err != nil {
				return fmt.Errorf("ensure export_jobs index: %w", err)
			}
		}
	}
	if session.Migrator().HasTable(&models.ExportObject{}) {
		for _, stmt := range []string{
			`CREATE INDEX IF NOT EXISTS idx_export_objects_state_delete_after ON export_objects (state, delete_after)`,
			`CREATE INDEX IF NOT EXISTS idx_export_objects_job_purpose ON export_objects (job_id, purpose)`,
		} {
			if err := session.Exec(stmt).Error; err != nil {
				return fmt.Errorf("ensure export_objects index: %w", err)
			}
		}
	}
	return nil
}

// EnsureDNSChangeSetContextSchema 在 AutoMigrate 之后幂等确保 T12 所需的 DNS 变更集、
// 捐域奖励账本及域名巡检任务查询索引存在，兼容 SQLite 与 PostgreSQL 双库。
func EnsureDNSChangeSetContextSchema(db *gorm.DB) error {
	if db == nil {
		return nil
	}
	session := db.Session(&gorm.Session{NewDB: true})
	if session.Migrator().HasTable(&models.DNSChangeSet{}) {
		for _, stmt := range []string{
			`CREATE INDEX IF NOT EXISTS idx_dns_change_sets_zone_id ON dns_change_sets (zone_id)`,
			`CREATE INDEX IF NOT EXISTS idx_dns_change_sets_user_created_id ON dns_change_sets (requested_by_user_id, created_at DESC, id DESC)`,
			`CREATE INDEX IF NOT EXISTS idx_dns_change_sets_user_provider_zone_status ON dns_change_sets (requested_by_user_id, provider_account_id, zone_id, status)`,
		} {
			if err := session.Exec(stmt).Error; err != nil {
				return fmt.Errorf("ensure dns_change_sets query index: %w", err)
			}
		}
	}
	if session.Migrator().HasTable(&models.DonateDomainLedger{}) {
		for _, stmt := range []string{
			`CREATE INDEX IF NOT EXISTS idx_donate_domain_ledgers_created_id ON donate_domain_ledgers (created_at DESC, id DESC)`,
			`CREATE INDEX IF NOT EXISTS idx_donate_domain_ledgers_status_created_id ON donate_domain_ledgers (status, created_at DESC, id DESC)`,
		} {
			if err := session.Exec(stmt).Error; err != nil {
				return fmt.Errorf("ensure donate_domain_ledgers query index: %w", err)
			}
		}
	}
	if session.Migrator().HasTable(&models.DomainCheckRun{}) {
		for _, stmt := range []string{
			`CREATE INDEX IF NOT EXISTS idx_domain_check_runs_started_id ON domain_check_runs (started_at DESC, id DESC)`,
			`CREATE INDEX IF NOT EXISTS idx_domain_check_runs_status_started_id ON domain_check_runs (status, started_at DESC, id DESC)`,
		} {
			if err := session.Exec(stmt).Error; err != nil {
				return fmt.Errorf("ensure domain_check_runs query index: %w", err)
			}
		}
	}
	return nil
}

// EnsureRemoteSafetySchema dedupes remote connections/messages and creates
// owner+address + partial provider-key uniqueness after AutoMigrate has columns.
func EnsureRemoteSafetySchema(db *gorm.DB) error {
	if db == nil {
		return nil
	}
	if !db.Migrator().HasTable(&models.RemoteConnection{}) || !db.Migrator().HasTable(&models.Message{}) {
		return nil
	}
	dialect := migrationDialect(db)
	switch dialect {
	case "sqlite":
		if err := db.Exec(`UPDATE remote_connections SET address = lower(trim(address)) WHERE address <> lower(trim(address))`).Error; err != nil {
			return fmt.Errorf("normalize remote addresses: %w", err)
		}
		if err := db.Exec(`
DELETE FROM remote_connections
WHERE id IN (
  SELECT rc.id
  FROM remote_connections rc
  INNER JOIN remote_connections keeper
    ON keeper.owner_id = rc.owner_id
   AND lower(keeper.address) = lower(rc.address)
   AND keeper.id < rc.id
)`).Error; err != nil {
			return fmt.Errorf("dedupe remote connections: %w", err)
		}
		if db.Migrator().HasColumn(&models.Message{}, "provider_message_key") {
			if err := db.Exec(`
UPDATE messages
SET provider_message_key = json_extract(headers_json, '$.x-jovemail-provider-id[0]')
WHERE remote_connection_id IS NOT NULL
  AND (provider_message_key IS NULL OR provider_message_key = '')
  AND headers_json LIKE '%x-jovemail-provider-id%'`).Error; err != nil {
				return fmt.Errorf("backfill provider_message_key: %w", err)
			}
			if err := dedupeRemoteMessagesSQLite(db); err != nil {
				return err
			}
		}
		// AutoMigrate 可能先建同名非唯一索引；去重后必须 DROP 再装 UNIQUE。
		_ = db.Exec(`DROP INDEX IF EXISTS idx_remote_connection_owner_address`).Error
		if err := db.Exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_remote_connection_owner_address ON remote_connections(owner_id, address)`).Error; err != nil {
			return fmt.Errorf("create remote connection unique index: %w", err)
		}
		if err := ensureRemoteProviderKeyUniqueIndex(db); err != nil {
			return err
		}
		return nil
	case "postgres":
		if err := db.Exec(`UPDATE remote_connections SET address = lower(btrim(address)) WHERE address <> lower(btrim(address))`).Error; err != nil {
			return fmt.Errorf("normalize remote addresses: %w", err)
		}
		if err := db.Exec(`
DELETE FROM remote_connections rc
USING remote_connections keeper
WHERE keeper.owner_id = rc.owner_id
  AND lower(keeper.address) = lower(rc.address)
  AND keeper.id < rc.id`).Error; err != nil {
			return fmt.Errorf("dedupe remote connections: %w", err)
		}
		if db.Migrator().HasColumn(&models.Message{}, "provider_message_key") {
			if err := db.Exec(`
UPDATE messages
SET provider_message_key = headers_json::json->'x-jovemail-provider-id'->>0
WHERE remote_connection_id IS NOT NULL
  AND (provider_message_key IS NULL OR provider_message_key = '')
  AND headers_json LIKE '%x-jovemail-provider-id%'`).Error; err != nil {
				return fmt.Errorf("backfill provider_message_key: %w", err)
			}
			if err := dedupeRemoteMessagesPostgres(db); err != nil {
				return err
			}
		}
		// AutoMigrate 可能先建同名非唯一索引；去重后必须 DROP 再装 UNIQUE。
		_ = db.Exec(`DROP INDEX IF EXISTS idx_remote_connection_owner_address`).Error
		if err := db.Exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_remote_connection_owner_address ON remote_connections(owner_id, address)`).Error; err != nil {
			return fmt.Errorf("create remote connection unique index: %w", err)
		}
		if err := ensureRemoteProviderKeyUniqueIndex(db); err != nil {
			return err
		}
		return nil
	default:
		return nil
	}
}

func dedupeRemoteMessagesSQLite(db *gorm.DB) error {
	hasGeneration := db.Migrator().HasColumn(&models.Message{}, "access_generation")
	sql := `
DELETE FROM messages
WHERE id IN (
  SELECT m.id
  FROM messages m
  INNER JOIN messages keeper
    ON keeper.remote_connection_id = m.remote_connection_id
   AND keeper.provider_message_key = m.provider_message_key
   AND keeper.provider_message_key <> ''
   AND keeper.id > m.id
  WHERE m.remote_connection_id IS NOT NULL
    AND m.provider_message_key IS NOT NULL
    AND m.provider_message_key <> ''
)`
	if hasGeneration {
		sql = `
DELETE FROM messages
WHERE id IN (
  SELECT m.id
  FROM messages m
  INNER JOIN messages keeper
    ON keeper.remote_connection_id = m.remote_connection_id
   AND keeper.provider_message_key = m.provider_message_key
   AND keeper.access_generation = m.access_generation
   AND keeper.provider_message_key <> ''
   AND keeper.id > m.id
  WHERE m.remote_connection_id IS NOT NULL
    AND m.provider_message_key IS NOT NULL
    AND m.provider_message_key <> ''
)`
	}
	if err := db.Exec(sql).Error; err != nil {
		return fmt.Errorf("dedupe remote messages: %w", err)
	}
	return nil
}

func dedupeRemoteMessagesPostgres(db *gorm.DB) error {
	hasGeneration := db.Migrator().HasColumn(&models.Message{}, "access_generation")
	sql := `
DELETE FROM messages m
USING messages keeper
WHERE m.remote_connection_id IS NOT NULL
  AND m.provider_message_key IS NOT NULL
  AND m.provider_message_key <> ''
  AND keeper.remote_connection_id = m.remote_connection_id
  AND keeper.provider_message_key = m.provider_message_key
  AND keeper.id > m.id`
	if hasGeneration {
		sql = `
DELETE FROM messages m
USING messages keeper
WHERE m.remote_connection_id IS NOT NULL
  AND m.provider_message_key IS NOT NULL
  AND m.provider_message_key <> ''
  AND keeper.remote_connection_id = m.remote_connection_id
  AND keeper.provider_message_key = m.provider_message_key
  AND keeper.access_generation = m.access_generation
  AND keeper.id > m.id`
	}
	if err := db.Exec(sql).Error; err != nil {
		return fmt.Errorf("dedupe remote messages: %w", err)
	}
	return nil
}

func ensureRemoteProviderKeyUniqueIndex(db *gorm.DB) error {
	if !db.Migrator().HasColumn(&models.Message{}, "access_generation") {
		return nil
	}
	// Drop non-partial unique index GORM may have created, then install partial form.
	_ = db.Exec(`DROP INDEX IF EXISTS idx_messages_remote_provider_key`).Error
	if err := db.Exec(`
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_remote_provider_key
  ON messages(remote_connection_id, provider_message_key, access_generation)
  WHERE remote_connection_id IS NOT NULL
    AND provider_message_key IS NOT NULL
    AND provider_message_key <> ''`).Error; err != nil {
		return fmt.Errorf("create remote provider key unique index: %w", err)
	}
	return nil
}

func EnsureShareLinkMailboxShareSchema(db *gorm.DB) error {
	if !db.Migrator().HasTable(&models.ShareLink{}) {
		return nil
	}
	columns, err := db.Migrator().ColumnTypes(&models.ShareLink{})
	if err != nil {
		return err
	}
	for _, column := range columns {
		if strings.EqualFold(column.Name(), "message_id") {
			if nullable, ok := column.Nullable(); ok && nullable {
				continue
			}
			if err := db.Migrator().AlterColumn(&models.ShareLink{}, "MessageID"); err != nil {
				return err
			}
			continue
		}
		if strings.EqualFold(column.Name(), "resource_type") {
			defaultValue, _ := column.DefaultValue()
			defaultValue = strings.Trim(defaultValue, "'\"")
			if strings.EqualFold(defaultValue, models.ShareResourceTypeMailbox) {
				continue
			}
			if err := db.Migrator().AlterColumn(&models.ShareLink{}, "ResourceType"); err != nil {
				return err
			}
		}
	}
	return nil
}

func BackfillDomainBoolDefaults(db *gorm.DB) error {
	defaults := map[string]bool{
		"active":             false,
		"mx_verified":        false,
		"wildcard_requested": false,
		"wildcard_enabled":   false,
	}
	for column, value := range defaults {
		if err := db.Model(&models.Domain{}).Where(column+" IS NULL").Update(column, value).Error; err != nil {
			return err
		}
	}
	return nil
}

func BackfillUserNicknameDefaults(db *gorm.DB) error {
	for _, table := range []string{"users", "pending_registrations"} {
		ok, err := hasTableColumns(db, table, "nickname")
		if err != nil || !ok {
			return err
		}
		if err := db.Table(table).Where("nickname IS NULL").Update("nickname", "").Error; err != nil {
			return err
		}
	}
	return nil
}

// BackfillUserAuthzRevision 确保历史用户在新增 authz_revision 列后均持有不小于 1 的合法修订号。
func BackfillUserAuthzRevision(db *gorm.DB) error {
	ok, err := hasTableColumns(db, "users", "authz_revision")
	if err != nil || !ok {
		return err
	}
	return db.Table("users").Where("authz_revision IS NULL OR authz_revision < 1").Update("authz_revision", 1).Error
}

func BackfillExistingUsersEmailVerified(db *gorm.DB, hadPendingRegistrationTable bool) error {
	ok, err := hasTableColumns(db, "users", "email_verified")
	if err != nil || !ok {
		return err
	}
	query := db.Model(&models.User{}).Where("email_verified IS NULL OR email_verified = ?", false)
	if !hadPendingRegistrationTable {
		return query.Update("email_verified", true).Error
	}
	ok, err = hasTableColumns(db, "users", "email")
	if err != nil || !ok {
		return err
	}
	ok, err = hasTableColumns(db, "pending_registrations", "email")
	if err != nil || !ok {
		return nil
	}
	return query.
		Where("NOT EXISTS (SELECT 1 FROM pending_registrations WHERE pending_registrations.email = users.email)").
		Update("email_verified", true).Error
}

func BackfillMessageOwnership(db *gorm.DB) error {
	ok, err := hasTableColumns(db, "messages", "recipient", "recipient_domain", "root_domain", "owner_id", "mailbox_id", "domain_id")
	if err != nil || !ok {
		return err
	}
	return db.Transaction(func(tx *gorm.DB) error {
		ok, err := hasTableColumns(tx, "mailboxes", "id", "email", "owner_id", "domain_id")
		if err != nil {
			return err
		}
		if ok {
			if err := backfillMessageMailboxOwnership(tx); err != nil {
				return err
			}
		}

		ok, err = hasTableColumns(tx, "domains", "id", "domain", "mode", "owner_id")
		if err != nil {
			return err
		}
		if !ok {
			return nil
		}
		if err := backfillMessagePrivateDomainOwnership(tx, "root_domain"); err != nil {
			return err
		}
		return backfillMessagePrivateDomainOwnership(tx, "recipient_domain")
	})
}

func backfillMessageMailboxOwnership(db *gorm.DB) error {
	mailboxMatch := "mailboxes.email = messages.recipient"
	return db.Unscoped().Model(&models.Message{}).
		Where("owner_id IS NULL").
		Where("EXISTS (SELECT 1 FROM mailboxes WHERE " + mailboxMatch + ")").
		Updates(map[string]interface{}{
			"owner_id":   gorm.Expr("(SELECT mailboxes.owner_id FROM mailboxes WHERE " + mailboxMatch + " LIMIT 1)"),
			"mailbox_id": gorm.Expr("(SELECT mailboxes.id FROM mailboxes WHERE " + mailboxMatch + " LIMIT 1)"),
			"domain_id":  gorm.Expr("(SELECT mailboxes.domain_id FROM mailboxes WHERE " + mailboxMatch + " LIMIT 1)"),
		}).Error
}

func backfillMessagePrivateDomainOwnership(db *gorm.DB, messageDomainColumn string) error {
	switch messageDomainColumn {
	case "root_domain", "recipient_domain":
	default:
		return fmt.Errorf("unsupported message domain column %q", messageDomainColumn)
	}
	domainMatch := "domains.domain = messages." + messageDomainColumn
	privateDomainMatch := domainMatch + " AND domains.mode = ? AND domains.owner_id IS NOT NULL"
	return db.Unscoped().Model(&models.Message{}).
		Where("owner_id IS NULL").
		Where("EXISTS (SELECT 1 FROM domains WHERE "+privateDomainMatch+")", models.DomainModePrivate).
		Updates(map[string]interface{}{
			"owner_id":  gorm.Expr("(SELECT domains.owner_id FROM domains WHERE "+privateDomainMatch+" LIMIT 1)", models.DomainModePrivate),
			"domain_id": gorm.Expr("(SELECT domains.id FROM domains WHERE "+privateDomainMatch+" LIMIT 1)", models.DomainModePrivate),
		}).Error
}

func hasTableColumns(db *gorm.DB, table string, columns ...string) (bool, error) {
	if !db.Migrator().HasTable(table) {
		return false, nil
	}
	columnTypes, err := db.Migrator().ColumnTypes(table)
	if err != nil {
		return false, err
	}
	available := make(map[string]struct{}, len(columnTypes))
	for _, column := range columnTypes {
		available[strings.ToLower(column.Name())] = struct{}{}
	}
	for _, column := range columns {
		if _, ok := available[strings.ToLower(column)]; !ok {
			return false, nil
		}
	}
	return true, nil
}

func BackfillDomainFirstVerifiedAt(db *gorm.DB) error {
	return db.Model(&models.Domain{}).
		Where("active = ? AND (mx_verified = ? OR COALESCE(wildcard_enabled, ?) = ?) AND first_verified_at IS NULL",
			true,
			true,
			false,
			true,
		).
		Update("first_verified_at", gorm.Expr("COALESCE(last_healthy_at, updated_at, created_at)")).Error
}

func BackfillMailboxCounters(db *gorm.DB, cal *localday.Calendar) error {
	return BackfillMailboxCountersAt(db, cal, time.Now())
}

// BackfillMailboxCountersAt 按给定站点业务日历与时点回填域/用户邮箱计数及今日公共邮箱桶。
func BackfillMailboxCountersAt(db *gorm.DB, cal *localday.Calendar, now time.Time) error {
	if cal == nil {
		return ErrSiteCalendarNotConfigured
	}
	if now.IsZero() {
		now = time.Now()
	}
	return db.Transaction(func(tx *gorm.DB) error {
		if err := backfillDomainMailboxCounters(tx); err != nil {
			return err
		}
		if err := backfillUserMailboxCounters(tx); err != nil {
			return err
		}
		return backfillUserPublicMailboxToday(tx, cal, now)
	})
}

type mailboxCountRow struct {
	ID    uint
	Count int64
}

func backfillDomainMailboxCounters(db *gorm.DB) error {
	var rows []mailboxCountRow
	if err := db.Table("mailboxes").
		Select("domain_id AS id, COUNT(*) AS count").
		Group("domain_id").
		Scan(&rows).Error; err != nil {
		return err
	}
	for _, row := range rows {
		if row.ID == 0 {
			continue
		}
		if err := db.Model(&models.Domain{}).
			Where("id = ? AND mailbox_created_count < ?", row.ID, row.Count).
			Update("mailbox_created_count", row.Count).Error; err != nil {
			return err
		}
	}
	return nil
}

func backfillUserMailboxCounters(db *gorm.DB) error {
	for _, mode := range []struct {
		domainMode string
		column     string
	}{
		{domainMode: models.DomainModePublic, column: "public_mailbox_created"},
		{domainMode: models.DomainModePrivate, column: "private_mailbox_created"},
	} {
		var rows []mailboxCountRow
		if err := db.Table("mailboxes").
			Select("mailboxes.owner_id AS id, COUNT(*) AS count").
			Joins("JOIN domains ON domains.id = mailboxes.domain_id").
			Where("domains.mode = ?", mode.domainMode).
			Group("mailboxes.owner_id").
			Scan(&rows).Error; err != nil {
			return err
		}
		for _, row := range rows {
			if row.ID == 0 {
				continue
			}
			if err := db.Model(&models.User{}).
				Where("id = ? AND "+mode.column+" < ?", row.ID, row.Count).
				Update(mode.column, row.Count).Error; err != nil {
				return err
			}
		}
	}
	return nil
}

func backfillUserPublicMailboxToday(db *gorm.DB, cal *localday.Calendar, now time.Time) error {
	if cal == nil {
		return ErrSiteCalendarNotConfigured
	}
	today := cal.DayKey(now)
	start, _ := cal.DayBounds(now)
	cond, arg := TimestampAtOrAfterExpr(db, "mailboxes.created_at", start)
	var rows []mailboxCountRow
	if err := db.Table("mailboxes").
		Select("mailboxes.owner_id AS id, COUNT(*) AS count").
		Joins("JOIN domains ON domains.id = mailboxes.domain_id").
		Where("domains.mode = ? AND "+cond, models.DomainModePublic, arg).
		Group("mailboxes.owner_id").
		Scan(&rows).Error; err != nil {
		return err
	}
	for _, row := range rows {
		if row.ID == 0 {
			continue
		}
		if err := db.Model(&models.User{}).
			Where("id = ? AND (public_mailbox_date <> ? OR public_mailbox_today < ?)", row.ID, today, row.Count).
			Updates(map[string]interface{}{
				"public_mailbox_date":  today,
				"public_mailbox_today": row.Count,
			}).Error; err != nil {
			return err
		}
	}
	return nil
}

func startOfLocalDay(t time.Time) time.Time {
	return localday.StartOf(t)
}

func IncrementMessageDailyStat(tx *gorm.DB, cal *localday.Calendar, at time.Time, amount int64) error {
	if amount <= 0 {
		return nil
	}
	if cal == nil {
		return ErrSiteCalendarNotConfigured
	}
	now := time.Now().UTC()
	return tx.Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "day"}},
		DoUpdates: clause.Assignments(map[string]interface{}{
			"message_count": messageDailyStatIncrementExpr(amount),
			"updated_at":    now,
		}),
	}).Create(&models.MessageDailyStat{
		Day:          cal.DayKey(at),
		MessageCount: amount,
		CreatedAt:    now,
		UpdatedAt:    now,
	}).Error
}

func BackfillMessageDailyStats(db *gorm.DB, cal *localday.Calendar) error {
	if cal == nil {
		return ErrSiteCalendarNotConfigured
	}
	ok, err := hasTableColumns(db, "messages", "created_at")
	if err != nil || !ok {
		return err
	}
	if !db.Migrator().HasTable(&models.MessageDailyStat{}) {
		return nil
	}
	// 已有日统计则跳过全表扫；空库/被清后仍会扫一次，运行时增量由 IncrementMessageDailyStat 维持。
	var existing int64
	if err := db.Model(&models.MessageDailyStat{}).Limit(1).Count(&existing).Error; err != nil {
		return err
	}
	if existing > 0 {
		return nil
	}
	// 仅统计第一方域名邮件，排除远程导入邮件。
	query := db.Unscoped().Model(&models.Message{}).Select("created_at")
	if hasRemote, err := hasTableColumns(db, "messages", "remote_connection_id"); err != nil {
		return err
	} else if hasRemote {
		query = query.Where("remote_connection_id IS NULL")
	}
	rows, err := query.Rows()
	if err != nil {
		return err
	}
	defer func() { _ = rows.Close() }()

	counts := map[string]int64{}
	for rows.Next() {
		var createdAt time.Time
		if err := rows.Scan(&createdAt); err != nil {
			return err
		}
		if createdAt.IsZero() {
			continue
		}
		counts[cal.DayKey(createdAt)]++
	}
	if err := rows.Err(); err != nil {
		return err
	}

	now := time.Now().UTC()
	for day, count := range counts {
		if err := db.Clauses(clause.OnConflict{
			Columns: []clause.Column{{Name: "day"}},
			DoUpdates: clause.Assignments(map[string]interface{}{
				"message_count": messageDailyStatMaxExpr(count),
				"updated_at":    now,
			}),
		}).Create(&models.MessageDailyStat{
			Day:          day,
			MessageCount: count,
			CreatedAt:    now,
			UpdatedAt:    now,
		}).Error; err != nil {
			return err
		}
	}
	return nil
}

func messageDailyStatCountColumn() clause.Column {
	return clause.Column{Table: clause.CurrentTable, Name: "message_count"}
}

func messageDailyStatIncrementExpr(amount int64) clause.Expr {
	return gorm.Expr("? + ?", messageDailyStatCountColumn(), amount)
}

func messageDailyStatMaxExpr(count int64) clause.Expr {
	column := messageDailyStatCountColumn()
	return gorm.Expr("CASE WHEN ? < ? THEN ? ELSE ? END", column, count, count, column)
}

func EnsureLoginSettings(db *gorm.DB) (*models.LoginSettings, error) {
	var settings models.LoginSettings
	err := db.First(&settings).Error
	if err == nil {
		return normalizeLoginSettings(db, &settings)
	}
	if err != gorm.ErrRecordNotFound {
		return nil, err
	}
	settings = models.LoginSettings{
		ID:                    1,
		EmailVerificationMode: models.EmailVerificationModeInternal,
		InternalSenderPrefix:  "no-reply",
		SMTPSecurity:          models.SMTPSecuritySTARTTLS,
		RegistrationRev:       1,
		SecurityRev:           1,
	}
	if err := db.Create(&settings).Error; err != nil {
		if err2 := db.First(&settings).Error; err2 != nil {
			return nil, err
		}
		return normalizeLoginSettings(db, &settings)
	}
	return normalizeLoginSettings(db, &settings)
}

func normalizeLoginSettings(db *gorm.DB, settings *models.LoginSettings) (*models.LoginSettings, error) {
	// 逐列按条件 WHERE 补齐缺失默认值与非法版本号，避免并发滞后读静默覆写有效配置或回拨版本。
	if strings.TrimSpace(settings.EmailVerificationMode) == "" {
		settings.EmailVerificationMode = models.EmailVerificationModeInternal
		if err := db.Model(&models.LoginSettings{}).
			Where("id = ? AND (email_verification_mode IS NULL OR TRIM(email_verification_mode) = '')", settings.ID).
			Update("email_verification_mode", settings.EmailVerificationMode).Error; err != nil {
			return nil, err
		}
	}
	if strings.TrimSpace(settings.InternalSenderPrefix) == "" {
		settings.InternalSenderPrefix = "no-reply"
		if err := db.Model(&models.LoginSettings{}).
			Where("id = ? AND (internal_sender_prefix IS NULL OR TRIM(internal_sender_prefix) = '')", settings.ID).
			Update("internal_sender_prefix", settings.InternalSenderPrefix).Error; err != nil {
			return nil, err
		}
	}
	if strings.TrimSpace(settings.SMTPSecurity) == "" {
		settings.SMTPSecurity = models.SMTPSecuritySTARTTLS
		if err := db.Model(&models.LoginSettings{}).
			Where("id = ? AND (smtp_security IS NULL OR TRIM(smtp_security) = '')", settings.ID).
			Update("smtp_security", settings.SMTPSecurity).Error; err != nil {
			return nil, err
		}
	}
	if settings.RegistrationRev < 1 {
		settings.RegistrationRev = 1
		if err := db.Model(&models.LoginSettings{}).
			Where("id = ? AND (registration_rev IS NULL OR registration_rev < 1)", settings.ID).
			Update("registration_rev", int64(1)).Error; err != nil {
			return nil, err
		}
	}
	if settings.SecurityRev < 1 {
		settings.SecurityRev = 1
		if err := db.Model(&models.LoginSettings{}).
			Where("id = ? AND (security_rev IS NULL OR security_rev < 1)", settings.ID).
			Update("security_rev", int64(1)).Error; err != nil {
			return nil, err
		}
	}
	return settings, nil
}

func EnsureSystemQuotaSettings(db *gorm.DB) (*models.SystemQuotaSettings, error) {
	var settings models.SystemQuotaSettings
	err := db.First(&settings).Error
	if err == nil {
		return normalizeSystemQuotaSettings(db, &settings)
	}
	if err != gorm.ErrRecordNotFound {
		return nil, err
	}
	settings = models.SystemQuotaSettings{
		ID:                   1,
		StorageWarnPercent:   80,
		ExportRetentionHours: 24,
		Revision:             1,
	}
	if err := db.Create(&settings).Error; err != nil {
		// race: another request may have created it
		if err2 := db.First(&settings).Error; err2 != nil {
			return nil, err
		}
		return normalizeSystemQuotaSettings(db, &settings)
	}
	return normalizeSystemQuotaSettings(db, &settings)
}

// normalizeSystemQuotaSettings 归正并发版本号与后台导出成品保留小时数（有效范围 1..168，默认 24）。
func normalizeSystemQuotaSettings(db *gorm.DB, settings *models.SystemQuotaSettings) (*models.SystemQuotaSettings, error) {
	if settings.Revision < 1 {
		settings.Revision = 1
	}
	if settings.ExportRetentionHours < 1 || settings.ExportRetentionHours > 168 {
		settings.ExportRetentionHours = 24
		if err := db.Model(&models.SystemQuotaSettings{}).
			Where("id = ? AND (export_retention_hours IS NULL OR export_retention_hours < 1 OR export_retention_hours > 168)", settings.ID).
			Update("export_retention_hours", 24).Error; err != nil {
			return nil, err
		}
	}
	return settings, nil
}

func EnsureSystemMailPlaneSettings(db *gorm.DB) (*models.SystemMailPlaneSettings, error) {
	var settings models.SystemMailPlaneSettings
	err := db.First(&settings).Error
	if err == nil {
		return normalizeMailPlaneSettings(db, &settings)
	}
	if err != gorm.ErrRecordNotFound {
		return nil, err
	}
	// 首次创建前即写入规范化默认 FamilySettingsJSON，消除冷启动时的额外 UPDATE。
	defaultFamiliesJSON, err := EncodeMailPlaneFamilySettings(nil)
	if err != nil {
		return nil, err
	}
	settings = models.SystemMailPlaneSettings{
		ID:                 1,
		DomainEnabled:      true,
		AdvancedEnabled:    true,
		FamilySettingsJSON: defaultFamiliesJSON,
		AdvancedBuyMin:     1,
		AdvancedBuyMax:     20,
		DomainBuyMin:       1,
		DomainBuyMax:       20,
		DomainTTLMinHours:  0,
		DomainTTLMaxHours:  72,
		Revision:           1,
	}
	if err := db.Create(&settings).Error; err != nil {
		if err2 := db.First(&settings).Error; err2 != nil {
			return nil, err
		}
		return normalizeMailPlaneSettings(db, &settings)
	}
	return normalizeMailPlaneSettings(db, &settings)
}

func normalizeMailPlaneSettings(db *gorm.DB, settings *models.SystemMailPlaneSettings) (*models.SystemMailPlaneSettings, error) {
	families, err := DecodeMailPlaneFamilySettings(settings.FamilySettingsJSON)
	if err != nil {
		return nil, err
	}
	encoded, err := EncodeMailPlaneFamilySettings(families)
	if err != nil {
		return nil, err
	}
	// 按列带条件 WHERE 更新，避免并发滞后读覆盖其他事务刚刚写入的有效配置或版本号。
	if encoded != settings.FamilySettingsJSON {
		rawBefore := settings.FamilySettingsJSON
		settings.FamilySettingsJSON = encoded
		q := db.Model(&models.SystemMailPlaneSettings{})
		if rawBefore == "" {
			q = q.Where("id = ? AND (family_settings_json IS NULL OR family_settings_json = '')", settings.ID)
		} else {
			q = q.Where("id = ? AND family_settings_json = ?", settings.ID, rawBefore)
		}
		if err := q.Update("family_settings_json", encoded).Error; err != nil {
			return nil, err
		}
	}

	buyMin := settings.AdvancedBuyMin
	buyMax := settings.AdvancedBuyMax
	if buyMin < 1 {
		buyMin = 1
	}
	if buyMax < buyMin {
		buyMax = 20
	}
	if buyMax < buyMin {
		buyMax = buyMin
	}
	if buyMin != settings.AdvancedBuyMin || buyMax != settings.AdvancedBuyMax {
		settings.AdvancedBuyMin = buyMin
		settings.AdvancedBuyMax = buyMax
		if err := db.Model(&models.SystemMailPlaneSettings{}).
			Where("id = ? AND (advanced_buy_min < 1 OR advanced_buy_max < advanced_buy_min)", settings.ID).
			Updates(map[string]any{
				"advanced_buy_min": buyMin,
				"advanced_buy_max": buyMax,
			}).Error; err != nil {
			return nil, err
		}
	}

	domainBuyMin := settings.DomainBuyMin
	domainBuyMax := settings.DomainBuyMax
	if domainBuyMin < 1 {
		domainBuyMin = 1
	}
	if domainBuyMax < domainBuyMin {
		domainBuyMax = 20
	}
	if domainBuyMax < domainBuyMin {
		domainBuyMax = domainBuyMin
	}
	if domainBuyMin != settings.DomainBuyMin || domainBuyMax != settings.DomainBuyMax {
		settings.DomainBuyMin = domainBuyMin
		settings.DomainBuyMax = domainBuyMax
		if err := db.Model(&models.SystemMailPlaneSettings{}).
			Where("id = ? AND (domain_buy_min < 1 OR domain_buy_max < domain_buy_min)", settings.ID).
			Updates(map[string]any{
				"domain_buy_min": domainBuyMin,
				"domain_buy_max": domainBuyMax,
			}).Error; err != nil {
			return nil, err
		}
	}

	domainTTLMin := settings.DomainTTLMinHours
	domainTTLMax := settings.DomainTTLMaxHours
	if domainTTLMin < 0 {
		domainTTLMin = 0
	}
	if domainTTLMax < domainTTLMin {
		domainTTLMax = 72
	}
	if domainTTLMax < domainTTLMin {
		domainTTLMax = domainTTLMin
	}
	if domainTTLMin != settings.DomainTTLMinHours || domainTTLMax != settings.DomainTTLMaxHours {
		settings.DomainTTLMinHours = domainTTLMin
		settings.DomainTTLMaxHours = domainTTLMax
		if err := db.Model(&models.SystemMailPlaneSettings{}).
			Where("id = ? AND (domain_ttl_min_hours < 0 OR domain_ttl_max_hours < domain_ttl_min_hours)", settings.ID).
			Updates(map[string]any{
				"domain_ttl_min_hours": domainTTLMin,
				"domain_ttl_max_hours": domainTTLMax,
			}).Error; err != nil {
			return nil, err
		}
	}

	if settings.Revision < 1 {
		settings.Revision = 1
		if err := db.Model(&models.SystemMailPlaneSettings{}).
			Where("id = ? AND (revision IS NULL OR revision < 1)", settings.ID).
			Update("revision", int64(1)).Error; err != nil {
			return nil, err
		}
	}
	return settings, nil
}

func boolPtr(v bool) *bool {
	return &v
}

func normalizedFamilyBindEnabled(family string, raw *bool) *bool {
	if !models.IsManagedRemoteFamily(family) {
		return boolPtr(false)
	}
	if raw == nil {
		return boolPtr(true)
	}
	return boolPtr(*raw)
}

func DecodeMailPlaneFamilySettings(raw string) ([]models.MailPlaneFamilySetting, error) {
	raw = strings.TrimSpace(raw)
	var stored []models.MailPlaneFamilySetting
	if raw != "" {
		if err := json.Unmarshal([]byte(raw), &stored); err != nil {
			return nil, err
		}
	}
	byFamily := make(map[string]models.MailPlaneFamilySetting, len(stored))
	for _, row := range stored {
		family := strings.TrimSpace(row.Family)
		if !models.IsRemoteFamily(family) {
			continue
		}
		if row.ReclaimHours < 0 {
			row.ReclaimHours = 0
		}
		row.Family = family
		row.BindEnabled = normalizedFamilyBindEnabled(family, row.BindEnabled)
		byFamily[family] = row
	}
	out := make([]models.MailPlaneFamilySetting, 0, len(models.AllRemoteFamilies()))
	for _, family := range models.AllRemoteFamilies() {
		if row, ok := byFamily[family]; ok {
			out = append(out, row)
			continue
		}
		out = append(out, models.MailPlaneFamilySetting{
			Family:      family,
			BindEnabled: normalizedFamilyBindEnabled(family, nil),
		})
	}
	return out, nil
}

func EncodeMailPlaneFamilySettings(rows []models.MailPlaneFamilySetting) (string, error) {
	normalized, err := DecodeMailPlaneFamilySettings("")
	if err != nil {
		return "", err
	}
	byFamily := make(map[string]models.MailPlaneFamilySetting, len(rows))
	for _, row := range rows {
		family := strings.TrimSpace(row.Family)
		if !models.IsRemoteFamily(family) {
			continue
		}
		if row.ReclaimHours < 0 {
			row.ReclaimHours = 0
		}
		row.Family = family
		row.BindEnabled = normalizedFamilyBindEnabled(family, row.BindEnabled)
		byFamily[family] = row
	}
	for i, row := range normalized {
		if next, ok := byFamily[row.Family]; ok {
			normalized[i] = next
		}
	}
	payload, err := json.Marshal(normalized)
	if err != nil {
		return "", err
	}
	return string(payload), nil
}

func MailPlaneFamilySellEnabled(rows []models.MailPlaneFamilySetting, family string) bool {
	for _, row := range rows {
		if row.Family == family {
			return row.SellEnabled
		}
	}
	return false
}

// MailPlaneFamilyBindEnabled 返回某外部邮箱平台是否允许用户自绑/导入。
func MailPlaneFamilyBindEnabled(rows []models.MailPlaneFamilySetting, family string) bool {
	if !models.IsManagedRemoteFamily(family) {
		return false
	}
	for _, row := range rows {
		if row.Family == family {
			if row.BindEnabled == nil {
				return true
			}
			return *row.BindEnabled
		}
	}
	return true
}

// EnsureBillingSettings 照 EnsureLoginSettings 模式维护计费通道单例配置。
func EnsureBillingSettings(db *gorm.DB) (*models.SystemBillingSettings, error) {
	var settings models.SystemBillingSettings
	err := db.First(&settings).Error
	if err == nil {
		return normalizeBillingSettings(db, &settings)
	}
	if err != gorm.ErrRecordNotFound {
		return nil, err
	}
	settings = models.SystemBillingSettings{
		ID:          1,
		EpayChannel: models.EpayChannelAlipay,
		PricingRev:  1,
		PaymentRev:  1,
	}
	if err := db.Create(&settings).Error; err != nil {
		// race: another request may have created it
		if err2 := db.First(&settings).Error; err2 != nil {
			return nil, err
		}
		return normalizeBillingSettings(db, &settings)
	}
	return normalizeBillingSettings(db, &settings)
}

func normalizeBillingSettings(db *gorm.DB, settings *models.SystemBillingSettings) (*models.SystemBillingSettings, error) {
	// 逐列条件回填，防止并发滞后读覆写独立分组或回拨 pricing_rev / payment_rev。
	if strings.TrimSpace(settings.EpayChannel) == "" {
		settings.EpayChannel = models.EpayChannelAlipay
		if err := db.Model(&models.SystemBillingSettings{}).
			Where("id = ? AND (epay_channel IS NULL OR TRIM(epay_channel) = '')", settings.ID).
			Update("epay_channel", settings.EpayChannel).Error; err != nil {
			return nil, err
		}
	}
	if settings.PricingRev < 1 {
		settings.PricingRev = 1
		if err := db.Model(&models.SystemBillingSettings{}).
			Where("id = ? AND (pricing_rev IS NULL OR pricing_rev < 1)", settings.ID).
			Update("pricing_rev", int64(1)).Error; err != nil {
			return nil, err
		}
	}
	if settings.PaymentRev < 1 {
		settings.PaymentRev = 1
		if err := db.Model(&models.SystemBillingSettings{}).
			Where("id = ? AND (payment_rev IS NULL OR payment_rev < 1)", settings.ID).
			Update("payment_rev", int64(1)).Error; err != nil {
			return nil, err
		}
	}
	return settings, nil
}

// EnsureBillingSchema 幂等补齐缺失套餐行（free/plus/pro/max）。
// 已有 code 永不 UPDATE，避免覆盖管理员改过的价格或配额。
// QuotaJSON 十三维取值见 design.md §9（0 = 无限）；storage_bytes 缺键/0 = 无限。
func EnsureBillingSchema(db *gorm.DB) error {
	if db == nil {
		return nil
	}
	if !db.Migrator().HasTable(&models.Plan{}) {
		return nil
	}
	for _, plan := range defaultBillingPlans() {
		if err := ensurePlan(db, plan); err != nil {
			return err
		}
	}
	return nil
}

func ensurePlan(db *gorm.DB, plan models.Plan) error {
	return seedPlanWithInitialBenefit(db, plan)
}

func defaultBillingPlans() []models.Plan {
	return []models.Plan{
		{
			Code:                models.PlanCodeFree,
			Name:                "Free",
			Tagline:             "轻量体验，够用即走",
			SortOrder:           0,
			IsActive:            true,
			Listed:              true,
			PriceMonthlyCents:   0,
			PriceQuarterlyCents: 0,
			PriceYearlyCents:    0,
			QuotaJSON:           FreePlanQuotaJSON,
			DurationDays:        0,
		},
		{
			Code:                models.PlanCodePlus,
			Name:                "Plus",
			Tagline:             "更多邮箱与更长保留",
			SortOrder:           10,
			IsActive:            true,
			Listed:              true,
			PriceMonthlyCents:   990,
			PriceQuarterlyCents: 0,
			PriceYearlyCents:    0,
			QuotaJSON:           PlusPlanQuotaJSON,
			DurationDays:        0,
		},
		{
			Code:                models.PlanCodePro,
			Name:                "Pro",
			Tagline:             "自定义域名 + API 自动化",
			SortOrder:           20,
			IsActive:            true,
			Featured:            true,
			Listed:              true,
			PriceMonthlyCents:   2990,
			PriceQuarterlyCents: 0,
			PriceYearlyCents:    0,
			QuotaJSON:           ProPlanQuotaJSON,
			DurationDays:        0,
		},
		{
			Code:                models.PlanCodeMax,
			Name:                "Max",
			Tagline:             "高并发大容量，重度自动化",
			SortOrder:           30,
			IsActive:            true,
			Listed:              true,
			PriceMonthlyCents:   9990,
			PriceQuarterlyCents: 0,
			PriceYearlyCents:    0,
			QuotaJSON:           MaxPlanQuotaJSON,
			DurationDays:        0,
		},
	}
}

const FreePlanQuotaJSON = `{"mailboxes_total":10,"domain_mailbox_daily":15,"domains":1,"api_keys":2,"api_call_daily":200,"api_call_monthly":3000,"webhooks":1,"share_links":3,"remote_connections":1,"mailbox_retention_days":7,"message_size_mb":5,"webhook_deliveries_daily":100,"storage_bytes":0,"domain_mailbox_batch":0,"domain_rps":0,"advanced_lease_total":0,"advanced_lease_daily":0,"advanced_lease_batch":0,"advanced_rps":0}`

const PlusPlanQuotaJSON = `{"mailboxes_total":100,"domain_mailbox_daily":100,"domains":3,"api_keys":10,"api_call_daily":5000,"api_call_monthly":100000,"webhooks":5,"share_links":20,"remote_connections":5,"mailbox_retention_days":30,"message_size_mb":10,"webhook_deliveries_daily":2000,"storage_bytes":0,"domain_mailbox_batch":0,"domain_rps":0,"advanced_lease_total":0,"advanced_lease_daily":0,"advanced_lease_batch":0,"advanced_rps":0}`

const ProPlanQuotaJSON = `{"mailboxes_total":500,"domain_mailbox_daily":500,"domains":10,"api_keys":30,"api_call_daily":30000,"api_call_monthly":800000,"webhooks":20,"share_links":100,"remote_connections":30,"mailbox_retention_days":90,"message_size_mb":25,"webhook_deliveries_daily":10000,"storage_bytes":0,"domain_mailbox_batch":0,"domain_rps":0,"advanced_lease_total":0,"advanced_lease_daily":0,"advanced_lease_batch":0,"advanced_rps":0}`

const MaxPlanQuotaJSON = `{"mailboxes_total":0,"domain_mailbox_daily":0,"domains":50,"api_keys":0,"api_call_daily":0,"api_call_monthly":0,"webhooks":0,"share_links":0,"remote_connections":200,"mailbox_retention_days":365,"message_size_mb":50,"webhook_deliveries_daily":0,"storage_bytes":0,"domain_mailbox_batch":0,"domain_rps":0,"advanced_lease_total":0,"advanced_lease_daily":0,"advanced_lease_batch":0,"advanced_rps":0}`
