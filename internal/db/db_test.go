package db

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"jovemail/internal/config"
	migrationFiles "jovemail/internal/db/migrations"
	"jovemail/internal/localday"
	"jovemail/internal/models"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

func TestOpenSQLiteConfiguresPragmas(t *testing.T) {
	database, err := Open(config.Config{
		DatabaseDriver: "sqlite",
		DatabaseURL:    filepath.Join(t.TempDir(), "mail.db"),
	})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := database.DB()
	if err != nil {
		t.Fatal(err)
	}
	defer sqlDB.Close()

	var journalMode string
	if err := database.Raw("PRAGMA journal_mode").Scan(&journalMode).Error; err != nil {
		t.Fatal(err)
	}
	if strings.ToLower(journalMode) != "wal" {
		t.Fatalf("journal_mode = %q, want wal", journalMode)
	}

	var busyTimeout int
	if err := database.Raw("PRAGMA busy_timeout").Scan(&busyTimeout).Error; err != nil {
		t.Fatal(err)
	}
	if busyTimeout != 5000 {
		t.Fatalf("busy_timeout = %d, want 5000", busyTimeout)
	}

	var foreignKeys int
	if err := database.Raw("PRAGMA foreign_keys").Scan(&foreignKeys).Error; err != nil {
		t.Fatal(err)
	}
	if foreignKeys != 1 {
		t.Fatalf("foreign_keys = %d, want 1", foreignKeys)
	}

	if maxOpen := sqlDB.Stats().MaxOpenConnections; maxOpen != 1 {
		t.Fatalf("MaxOpenConnections = %d, want 1", maxOpen)
	}
}

func TestOpenSQLiteMigratesPreviousDefaultWhenOnlyOldExists(t *testing.T) {
	withTempWorkdir(t)
	old := openSQLiteMarkerDB(t, config.PreviousDefaultSQLiteDatabaseURL, "previous")
	closeGormDB(t, old)
	if err := os.WriteFile(config.PreviousDefaultSQLiteDatabaseURL+"-wal", []byte("wal"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(config.PreviousDefaultSQLiteDatabaseURL+"-shm", []byte("shm"), 0o600); err != nil {
		t.Fatal(err)
	}

	database, err := Open(config.Config{
		DatabaseDriver: "sqlite",
		DatabaseURL:    config.DefaultSQLiteDatabaseURL,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer closeGormDB(t, database)

	if got := readSQLiteMarker(t, database); got != "previous" {
		t.Fatalf("opened marker = %q, want migrated previous database", got)
	}
	if sqliteFileExists(config.PreviousDefaultSQLiteDatabaseURL) {
		t.Fatalf("previous default database %q should be renamed away", config.PreviousDefaultSQLiteDatabaseURL)
	}
	if !sqliteFileExists(config.DefaultSQLiteDatabaseURL) {
		t.Fatalf("new default database %q should exist after migration", config.DefaultSQLiteDatabaseURL)
	}
	if !sqliteFileExists(config.DefaultSQLiteDatabaseURL+"-wal") || !sqliteFileExists(config.DefaultSQLiteDatabaseURL+"-shm") {
		t.Fatal("companion -wal/-shm files should migrate with the main database")
	}
	if sqliteFileExists(config.PreviousDefaultSQLiteDatabaseURL+"-wal") || sqliteFileExists(config.PreviousDefaultSQLiteDatabaseURL+"-shm") {
		t.Fatal("previous companion files should be renamed away")
	}
}

func TestOpenSQLiteConflictsWhenBothDefaultsExist(t *testing.T) {
	withTempWorkdir(t)
	current := openSQLiteMarkerDB(t, config.DefaultSQLiteDatabaseURL, "current")
	closeGormDB(t, current)
	previous := openSQLiteMarkerDB(t, config.PreviousDefaultSQLiteDatabaseURL, "previous")
	closeGormDB(t, previous)

	_, err := Open(config.Config{
		DatabaseDriver: "sqlite",
		DatabaseURL:    config.DefaultSQLiteDatabaseURL,
	})
	if err == nil {
		t.Fatal("expected conflict error when both default databases exist")
	}
	if !strings.Contains(err.Error(), "conflict") {
		t.Fatalf("error = %v, want conflict", err)
	}
	if !sqliteFileExists(config.DefaultSQLiteDatabaseURL) || !sqliteFileExists(config.PreviousDefaultSQLiteDatabaseURL) {
		t.Fatal("conflict path must not delete or merge either database file")
	}
}

func TestOpenSQLiteSkipsMigrationForExplicitURL(t *testing.T) {
	withTempWorkdir(t)
	previous := openSQLiteMarkerDB(t, config.PreviousDefaultSQLiteDatabaseURL, "previous")
	closeGormDB(t, previous)
	explicit := filepath.Join("storage", "custom.db")
	explicitDB := openSQLiteMarkerDB(t, explicit, "explicit")
	closeGormDB(t, explicitDB)

	database, err := Open(config.Config{
		DatabaseDriver: "sqlite",
		DatabaseURL:    explicit,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer closeGormDB(t, database)

	if got := readSQLiteMarker(t, database); got != "explicit" {
		t.Fatalf("opened marker = %q, want explicit", got)
	}
	if !sqliteFileExists(config.PreviousDefaultSQLiteDatabaseURL) {
		t.Fatal("explicit DATABASE_URL must not migrate previous default database")
	}
	if sqliteFileExists(config.DefaultSQLiteDatabaseURL) {
		t.Fatal("explicit DATABASE_URL must not create or rename onto the new default path")
	}
}

func TestOpenSQLiteCreatesNewDefaultWhenNoDatabaseExists(t *testing.T) {
	withTempWorkdir(t)
	database, err := Open(config.Config{
		DatabaseDriver: "sqlite",
		DatabaseURL:    config.DefaultSQLiteDatabaseURL,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer closeGormDB(t, database)
	if !sqliteFileExists(config.DefaultSQLiteDatabaseURL) {
		t.Fatalf("expected new default database at %q", config.DefaultSQLiteDatabaseURL)
	}
}

func TestSQLiteDSNWithPragmasPreservesExistingQuery(t *testing.T) {
	dsn := sqliteDSNWithPragmas("storage/mail.db?cache=shared")
	if !strings.HasPrefix(dsn, "storage/mail.db?cache=shared&") {
		t.Fatalf("dsn = %q, want existing query preserved", dsn)
	}
	for _, want := range []string{
		"_pragma=journal_mode(WAL)",
		"_pragma=busy_timeout(5000)",
		"_pragma=foreign_keys(ON)",
	} {
		if !strings.Contains(dsn, want) {
			t.Fatalf("dsn = %q, missing %s", dsn, want)
		}
	}
}

func TestConfigurePostgresPoolAppliesConfiguredLimits(t *testing.T) {
	sqliteDB, err := Open(config.Config{
		DatabaseDriver: "sqlite",
		DatabaseURL:    filepath.Join(t.TempDir(), "pool.db"),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer closeGormDB(t, sqliteDB)

	if err := configurePostgresPool(sqliteDB, config.Config{DBMaxOpenConns: 17, DBMaxIdleConns: 3}); err != nil {
		t.Fatal(err)
	}
	sqlDB, err := sqliteDB.DB()
	if err != nil {
		t.Fatal(err)
	}
	if got := sqlDB.Stats().MaxOpenConnections; got != 17 {
		t.Fatalf("MaxOpenConnections = %d, want 17", got)
	}
}

func TestRunMigrationsRecordsEmbeddedBaseline(t *testing.T) {
	database := openSQLiteTestDB(t)

	if err := RunMigrations(database); err != nil {
		t.Fatal(err)
	}
	if err := RunMigrations(database); err != nil {
		t.Fatal(err)
	}

	var row struct {
		Version uint64
		Name    string
		Count   int64
	}
	if err := database.Raw("SELECT version, name, COUNT(*) AS count FROM schema_migrations WHERE version = 1 GROUP BY version, name").Scan(&row).Error; err != nil {
		t.Fatal(err)
	}
	if row.Version != 1 || row.Name != "baseline" || row.Count != 1 {
		t.Fatalf("baseline migration row = %+v, want version=1 name=baseline count=1", row)
	}
}

func TestRunMigrationsAppliesPendingSQLInVersionOrder(t *testing.T) {
	database := openSQLiteTestDB(t)
	migrationFS := fstest.MapFS{
		"sqlite/000002_insert_marker.up.sql": {
			Data: []byte("INSERT INTO migration_marker (value) VALUES ('created-before-automigrate')"),
		},
		"sqlite/000001_create_marker.up.sql": {
			Data: []byte("CREATE TABLE migration_marker (value TEXT NOT NULL)"),
		},
	}

	if err := runMigrations(database, migrationFS); err != nil {
		t.Fatal(err)
	}

	if got := readMigrationMarker(t, database); got != "created-before-automigrate" {
		t.Fatalf("migration marker = %q, want created-before-automigrate", got)
	}
	var versions []uint64
	if err := database.Raw("SELECT version FROM schema_migrations ORDER BY version").Scan(&versions).Error; err != nil {
		t.Fatal(err)
	}
	if len(versions) != 2 || versions[0] != 1 || versions[1] != 2 {
		t.Fatalf("versions = %+v, want [1 2]", versions)
	}
}

func TestEnsureRemoteSafetySchemaDedupesOwnerAddressBeforeUniqueIndex(t *testing.T) {
	// Given: legacy duplicate owner+address rows exist before unique index install.
	database := openSQLiteTestDB(t)
	if err := database.AutoMigrate(&models.User{}, &models.RemoteConnection{}, &models.Message{}); err != nil {
		t.Fatal(err)
	}
	// 强制去掉可能由旧 tag 创建的唯一索引，模拟「仅有重复数据、尚无 UNIQUE」的升级库。
	_ = database.Exec(`DROP INDEX IF EXISTS idx_remote_connection_owner_address`).Error
	owner := models.User{Email: "dup-owner@example.test", PasswordHash: "hash", Role: models.UserRoleUser, Enabled: true}
	if err := database.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	// 直接插重复行（绕过 GORM 模型层约束）。
	if err := database.Exec(
		`INSERT INTO remote_connections (owner_id, provider_kind, address, status, secret_kind, created_at, updated_at)
		 VALUES (?, 'gmail_imap', 'dup@example.test', 'ready', 'app_password', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
		owner.ID,
	).Error; err != nil {
		t.Fatal(err)
	}
	if err := database.Exec(
		`INSERT INTO remote_connections (owner_id, provider_kind, address, status, secret_kind, created_at, updated_at)
		 VALUES (?, 'gmail_imap', 'dup@example.test', 'ready', 'app_password', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
		owner.ID,
	).Error; err != nil {
		t.Fatal(err)
	}
	var before int64
	if err := database.Model(&models.RemoteConnection{}).Where("owner_id = ? AND address = ?", owner.ID, "dup@example.test").Count(&before).Error; err != nil {
		t.Fatal(err)
	}
	if before != 2 {
		t.Fatalf("fixture duplicate count = %d, want 2", before)
	}

	// When: full AutoMigrate + EnsureRemoteSafetySchema path runs.
	if err := AutoMigrate(database); err != nil {
		t.Fatalf("AutoMigrate with duplicate owner+address must succeed after index demotion: %v", err)
	}

	// Then: duplicates collapsed and UNIQUE index present.
	var after int64
	if err := database.Model(&models.RemoteConnection{}).Where("owner_id = ? AND address = ?", owner.ID, "dup@example.test").Count(&after).Error; err != nil {
		t.Fatal(err)
	}
	if after != 1 {
		t.Fatalf("deduped count = %d, want 1", after)
	}
	assertIndex(t, database, "remote_connections", "idx_remote_connection_owner_address")
	// UNIQUE 生效：再插重复应失败。
	if err := database.Exec(
		`INSERT INTO remote_connections (owner_id, provider_kind, address, status, secret_kind, created_at, updated_at)
		 VALUES (?, 'gmail_imap', 'dup@example.test', 'ready', 'app_password', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
		owner.ID,
	).Error; err == nil {
		t.Fatal("expected unique index to reject duplicate owner+address")
	}
}

func TestEnsureRemoteSafetySchemaKeepsDifferentAccessGenerations(t *testing.T) {
	database := openSQLiteTestDB(t)
	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}
	owner := models.User{Email: "gen-owner@example.test", PasswordHash: "hash", Role: models.UserRoleUser, Enabled: true}
	if err := database.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	conn := models.RemoteConnection{
		OwnerID: owner.ID, ProviderKind: "microsoft_graph", Address: "lease@outlook.com",
		Status: "healthy", SecretKind: "oauth_refresh", AccessMode: models.RemoteAccessModePool,
	}
	if err := database.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	gen0 := models.Message{
		ID: "gen-0", Recipient: conn.Address, RecipientLocal: "lease", RecipientDomain: "outlook.com",
		RootDomain: "outlook.com", RemoteConnectionID: &conn.ID, ProviderMessageKey: "graph:same-key",
		AccessGeneration: 0, FromAddress: "s@example.test", Subject: "gen0", ExpiresAt: now.Add(time.Hour),
	}
	gen1 := models.Message{
		ID: "gen-1", Recipient: conn.Address, RecipientLocal: "lease", RecipientDomain: "outlook.com",
		RootDomain: "outlook.com", RemoteConnectionID: &conn.ID, ProviderMessageKey: "graph:same-key",
		AccessGeneration: 1, FromAddress: "s@example.test", Subject: "gen1", ExpiresAt: now.Add(time.Hour),
	}
	if err := database.Create(&[]models.Message{gen0, gen1}).Error; err != nil {
		t.Fatalf("same key different generation must coexist: %v", err)
	}

	dup := models.Message{
		ID: "gen-0-dup", Recipient: conn.Address, RecipientLocal: "lease", RecipientDomain: "outlook.com",
		RootDomain: "outlook.com", RemoteConnectionID: &conn.ID, ProviderMessageKey: "graph:same-key",
		AccessGeneration: 0, FromAddress: "s@example.test", Subject: "dup", ExpiresAt: now.Add(time.Hour),
	}
	if err := database.Create(&dup).Error; err == nil {
		t.Fatal("expected unique index to reject same connection+key+generation")
	}

	_ = database.Exec(`DROP INDEX IF EXISTS idx_messages_remote_provider_key`).Error
	if err := database.Exec(
		`INSERT INTO messages (id, recipient, recipient_local, recipient_domain, root_domain, remote_connection_id, provider_message_key, access_generation, from_address, subject, expires_at, created_at)
		 VALUES ('gen-1-dup', ?, 'lease', 'outlook.com', 'outlook.com', ?, 'graph:same-key', 1, 's@example.test', 'dup-sql', ?, ?)`,
		conn.Address, conn.ID, now.Add(time.Hour), now,
	).Error; err != nil {
		t.Fatal(err)
	}
	var beforeSameGen int64
	if err := database.Model(&models.Message{}).Where("remote_connection_id = ? AND provider_message_key = ? AND access_generation = ?", conn.ID, "graph:same-key", 1).Count(&beforeSameGen).Error; err != nil {
		t.Fatal(err)
	}
	if beforeSameGen != 2 {
		t.Fatalf("fixture same-generation duplicates = %d, want 2", beforeSameGen)
	}
	if err := EnsureRemoteSafetySchema(database); err != nil {
		t.Fatal(err)
	}
	var afterGen0, afterGen1 int64
	if err := database.Model(&models.Message{}).Where("remote_connection_id = ? AND provider_message_key = ? AND access_generation = ?", conn.ID, "graph:same-key", 0).Count(&afterGen0).Error; err != nil {
		t.Fatal(err)
	}
	if err := database.Model(&models.Message{}).Where("remote_connection_id = ? AND provider_message_key = ? AND access_generation = ?", conn.ID, "graph:same-key", 1).Count(&afterGen1).Error; err != nil {
		t.Fatal(err)
	}
	if afterGen0 != 1 {
		t.Fatalf("generation 0 count = %d, want 1", afterGen0)
	}
	if afterGen1 != 1 {
		t.Fatalf("dedupe must not collapse different generations: gen1=%d, want 1", afterGen1)
	}
	assertIndex(t, database, "messages", "idx_messages_remote_provider_key")
}

func TestAutoMigrateMailPlanes(t *testing.T) {
	db, err := Open(config.Config{DatabaseDriver: "sqlite", DatabaseURL: "file::memory:?cache=private"})
	if err != nil {
		t.Fatal(err)
	}
	defer closeGormDB(t, db)
	for pass := 1; pass <= 2; pass++ {
		if err := AutoMigrate(db); err != nil {
			t.Fatal(err)
		}
		for _, table := range []string{"public_mailboxes", "public_source_settings", "public_user_credentials"} {
			if db.Migrator().HasTable(table) {
				t.Errorf("migration %d created %s", pass, table)
			}
		}
		for table, columns := range map[string][]string{
			"messages":                   {"public_mailbox_id"},
			"users":                      {"public_box_today", "public_box_date"},
			"system_mail_plane_settings": {"public_enabled", "public_buy_min", "public_buy_max", "public_ttl_min_hours", "public_ttl_max_hours"},
		} {
			for _, column := range columns {
				if db.Migrator().HasColumn(table, column) {
					t.Errorf("migration %d created %s.%s", pass, table, column)
				}
			}
		}
		settings, err := EnsureSystemMailPlaneSettings(db)
		if err != nil {
			t.Fatal(err)
		}
		if !settings.DomainEnabled || !settings.AdvancedEnabled || !db.Migrator().HasColumn("users", "public_mailbox_today") {
			t.Fatalf("migration %d lost mail settings or public domain counters", pass)
		}
	}
}

func TestAutoMigrateCreatesIntegrityConstraints(t *testing.T) {
	database, err := Open(config.Config{
		DatabaseDriver: "sqlite",
		DatabaseURL:    filepath.Join(t.TempDir(), "mail.db"),
	})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := database.DB()
	if err != nil {
		t.Fatal(err)
	}
	defer sqlDB.Close()

	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}

	assertNotNullColumns(t, database, "users", "email", "password_hash", "nickname", "role")
	assertNotNullColumns(t, database, "pending_registrations", "verification_id", "token_hash", "email", "nickname", "password_hash", "code_hash", "expires_at")
	assertNotNullColumns(t, database, "oauth_identities", "user_id", "provider", "provider_uid")
	assertNotNullColumns(t, database, "oauth_provider_settings", "provider")
	assertNotNullColumns(t, database, "domains", "domain", "mode", "verification_token")
	assertNotNullColumns(t, database, "api_keys", "name", "key_prefix", "key_hash", "key_value")
	assertNotNullColumns(t, database, "messages", "recipient", "recipient_domain", "root_domain", "from_address", "subject", "expires_at")
	assertNotNullColumns(t, database, "message_attachments", "id", "message_id", "sequence", "size_bytes", "sha256")
	assertNotNullColumns(t, database, "message_daily_stats", "day", "message_count")
	assertNotNullColumns(t, database, "share_links", "owner_id", "token_hash", "token_prefix", "resource_type", "access_count")
	assertNotNullColumns(t, database, "share_link_access_logs", "share_link_id", "owner_id", "resource_type", "success", "ip", "user_agent")
	assertNotNullColumns(t, database, "mailboxes", "owner_id", "email", "local_part", "host", "domain_id")
	assertNotNullColumns(t, database, "domain_check_result_records", "run_id", "domain_id", "domain", "status", "mx_records_json", "probes_json")

	assertForeignKey(t, database, "domains", "owner_id", "users")
	assertForeignKey(t, database, "oauth_identities", "user_id", "users")
	assertForeignKey(t, database, "domains", "last_health_run_id", "domain_check_runs")
	assertForeignKey(t, database, "api_keys", "owner_id", "users")
	assertForeignKey(t, database, "session_tokens", "user_id", "users")
	assertForeignKey(t, database, "messages", "domain_id", "domains")
	assertForeignKey(t, database, "messages", "owner_id", "users")
	assertForeignKey(t, database, "messages", "mailbox_id", "mailboxes")
	assertForeignKey(t, database, "message_attachments", "message_id", "messages")
	assertForeignKey(t, database, "share_links", "owner_id", "users")
	assertForeignKey(t, database, "share_links", "message_id", "messages")
	assertForeignKey(t, database, "share_links", "mailbox_id", "mailboxes")
	assertForeignKey(t, database, "share_link_access_logs", "share_link_id", "share_links")
	assertForeignKey(t, database, "share_link_access_logs", "owner_id", "users")
	assertForeignKey(t, database, "mailboxes", "owner_id", "users")
	assertForeignKey(t, database, "mailboxes", "domain_id", "domains")
	assertForeignKey(t, database, "api_usage_logs", "api_key_id", "api_keys")
	assertForeignKey(t, database, "api_usage_logs", "user_id", "users")
	assertForeignKey(t, database, "notifications", "user_id", "users")
	assertForeignKey(t, database, "notifications", "domain_id", "domains")
	assertForeignKey(t, database, "domain_check_result_records", "run_id", "domain_check_runs")
	assertForeignKey(t, database, "domain_check_result_records", "domain_id", "domains")
	if got := columnDefault(t, database, "share_links", "resource_type"); got != models.ShareResourceTypeMailbox {
		t.Fatalf("share_links.resource_type default = %q, want %q", got, models.ShareResourceTypeMailbox)
	}
	assertIndex(t, database, "messages", "idx_messages_root_domain")
	assertIndex(t, database, "messages", "idx_messages_mailbox_created")
	assertNotNullColumns(t, database, "remote_aliases", "remote_connection_id", "owner_id", "normalized_address")
	assertForeignKey(t, database, "messages", "remote_connection_id", "remote_connections")
	assertForeignKey(t, database, "remote_aliases", "remote_connection_id", "remote_connections")
	assertIndex(t, database, "messages", "idx_messages_remote_connection_id")
	assertIndex(t, database, "remote_aliases", "idx_remote_aliases_owner_id")
}

func TestAutoMigrateBackfillsMessageDailyStats(t *testing.T) {
	database := openSQLiteTestDB(t)
	if err := database.AutoMigrate(&models.Message{}); err != nil {
		t.Fatal(err)
	}
	cal := localday.MustParseTimezone("Asia/Shanghai")
	// UTC 16:30 属于北京时间次日 00:30，用于验证仅在加载站点业务日历后按上海日历回填。
	today := time.Date(2026, 6, 8, 16, 30, 0, 0, time.UTC)
	oldDay := time.Date(2026, 6, 6, 12, 0, 0, 0, time.UTC)
	messages := []models.Message{
		legacyMessage("message-daily-1", "a@example.test", "example.test", "example.test"),
		legacyMessage("message-daily-2", "b@example.test", "example.test", "example.test"),
		legacyMessage("message-daily-3", "c@example.test", "example.test", "example.test"),
	}
	messages[0].CreatedAt = oldDay
	messages[1].CreatedAt = oldDay.Add(time.Hour)
	messages[2].CreatedAt = today
	if err := database.Create(&messages).Error; err != nil {
		t.Fatal(err)
	}

	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}
	// 验证 SQLite 000027 经双次 AutoMigrate 不重建表，CHECK 约束与唯一索引完整保留。
	if err := AutoMigrate(database); err != nil {
		t.Fatalf("second AutoMigrate failed: %v", err)
	}
	var tableSQL string
	if err := database.Raw(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'site_calendar'`).Scan(&tableSQL).Error; err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(tableSQL, "CHECK (id = 1)") || !strings.Contains(tableSQL, "upgrade_confirm") {
		t.Fatalf("site_calendar CHECK constraints lost after AutoMigrate: %s", tableSQL)
	}
	// 实测 id=2、空白时区名与非法 source 均被 SQLite CHECK 拒绝。
	if err := database.Exec(`INSERT INTO site_calendar (id, timezone_name, confirmed_at, source, rules_build) VALUES (2, 'UTC', '2026-01-01T00:00:00Z', 'install', '')`).Error; err == nil {
		t.Fatalf("expected CHECK (id = 1) to reject id=2")
	}
	if err := database.Exec(`INSERT INTO site_calendar (id, timezone_name, confirmed_at, source, rules_build) VALUES (1, '   ', '2026-01-01T00:00:00Z', 'install', '')`).Error; err == nil {
		t.Fatalf("expected CHECK (length(trim(timezone_name)) > 0) to reject blank timezone")
	}
	if err := database.Exec(`INSERT INTO site_calendar (id, timezone_name, confirmed_at, source, rules_build) VALUES (1, 'UTC', '2026-01-01T00:00:00Z', 'illegal_source', '')`).Error; err == nil {
		t.Fatalf("expected CHECK (source IN ...) to reject illegal_source")
	}
	// 实测 calendar_job_runs 唯一索引与失败/失联租约原子接管，同时绝不重跑 succeeded 记录。
	t0 := time.Date(2026, 6, 9, 3, 0, 0, 0, time.UTC)
	run1, claimed1, err := ClaimCalendarJobRunWithLease(database, "mx-check-daily", "site", "2026-06-09", t0, time.Hour)
	if err != nil || !claimed1 || run1 == nil {
		t.Fatalf("first claim = (%v, %v, %v), want claimed", run1, claimed1, err)
	}
	// 租约未过期时二次领取返回 false。
	if _, claimedAgain, err := ClaimCalendarJobRunWithLease(database, "mx-check-daily", "site", "2026-06-09", t0.Add(30*time.Minute), time.Hour); err != nil || claimedAgain {
		t.Fatalf("active lease claim = (%v, %v), want false", claimedAgain, err)
	}
	// 超过失联租约阈值（>1h）后原子接管成功。
	run2, claimed2, err := ClaimCalendarJobRunWithLease(database, "mx-check-daily", "site", "2026-06-09", t0.Add(2*time.Hour), time.Hour)
	if err != nil || !claimed2 || run2 == nil || run2.ID != run1.ID {
		t.Fatalf("stale lease takeover = (%v, %v, %v), want takeover on id=%d", run2, claimed2, err, run1.ID)
	}
	// 标记 failed 后立刻允许重领；标记 succeeded 后绝不允许再次领取。
	if err := FinishCalendarJobRun(database, run2.ID, models.CalendarJobStatusFailed, t0.Add(2*time.Hour+time.Minute)); err != nil {
		t.Fatal(err)
	}
	run3, claimed3, err := ClaimCalendarJobRunWithLease(database, "mx-check-daily", "site", "2026-06-09", t0.Add(2*time.Hour+2*time.Minute), time.Hour)
	if err != nil || !claimed3 || run3 == nil {
		t.Fatalf("failed run re-claim = (%v, %v, %v), want claimed", run3, claimed3, err)
	}
	if err := FinishCalendarJobRun(database, run3.ID, models.CalendarJobStatusSucceeded, t0.Add(2*time.Hour+3*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if _, claimedAfterSuccess, err := ClaimCalendarJobRunWithLease(database, "mx-check-daily", "site", "2026-06-09", t0.Add(10*time.Hour), time.Hour); err != nil || claimedAfterSuccess {
		t.Fatalf("succeeded run re-claim = (%v, %v), want false", claimedAfterSuccess, err)
	}

	// AutoMigrate 本身不得在 site_calendar 确认前按宿主 time.Local 提前生成日桶。
	var preCount int64
	if err := database.Model(&models.MessageDailyStat{}).Count(&preCount).Error; err != nil {
		t.Fatal(err)
	}
	if preCount != 0 {
		t.Fatalf("AutoMigrate prematurely backfilled %d daily stats before site_calendar load", preCount)
	}

	if err := RunCalendarBackfills(database, cal, today); err != nil {
		t.Fatal(err)
	}

	var stats []models.MessageDailyStat
	if err := database.Order("day asc").Find(&stats).Error; err != nil {
		t.Fatal(err)
	}
	want := map[string]int64{
		"2026-06-06": 2,
		"2026-06-09": 1, // UTC 2026-06-08 16:30 == 上海 2026-06-09 00:30
	}
	if len(stats) != len(want) {
		t.Fatalf("message daily stats = %+v, want %d days", stats, len(want))
	}
	for _, stat := range stats {
		if stat.MessageCount != want[stat.Day] {
			t.Fatalf("message daily stat %s = %d, want %d", stat.Day, stat.MessageCount, want[stat.Day])
		}
	}
}

// TestLoadSiteCalendarDoesNotPollutePinnedConnection 回归验证：
// 在 db.Connection 提供的 clone=0 固定连接上调用 LoadSiteCalendar / ResolveOrLegacy（site_calendar 尚无记录）
// 不得污染 conn.Error 或 conn.Statement，否则后续 conn.Transaction 会继承 ErrRecordNotFound 并泄漏未回滚事务。
func TestLoadSiteCalendarDoesNotPollutePinnedConnection(t *testing.T) {
	database := openSQLiteTestDB(t)
	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}
	err := database.Connection(func(conn *gorm.DB) error {
		if _, _, loadErr := LoadSiteCalendar(conn); !errors.Is(loadErr, ErrSiteCalendarNotConfigured) {
			return loadErr
		}
		if conn.Error != nil {
			t.Fatalf("LoadSiteCalendar polluted pinned conn.Error = %v", conn.Error)
		}
		txExecuted := false
		if txErr := conn.Transaction(func(tx *gorm.DB) error {
			txExecuted = true
			var count int64
			return tx.Model(&models.User{}).Count(&count).Error
		}); txErr != nil {
			t.Fatalf("conn.Transaction after LoadSiteCalendar failed: %v", txErr)
		}
		if !txExecuted {
			t.Fatal("conn.Transaction callback was never executed")
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestIncrementMessageDailyStatAccumulates(t *testing.T) {
	database := openSQLiteTestDB(t)
	if err := database.AutoMigrate(&models.MessageDailyStat{}); err != nil {
		t.Fatal(err)
	}
	// 固定同日本地时刻，避免 wall-clock 23:xx +1h 跨日导致断言不稳定。
	cal := localday.MustParseTimezone("Asia/Shanghai")
	now := time.Date(2026, 6, 9, 12, 0, 0, 0, cal.Location())
	if err := IncrementMessageDailyStat(database, cal, now, 1); err != nil {
		t.Fatal(err)
	}
	if err := IncrementMessageDailyStat(database, cal, now.Add(time.Hour), 2); err != nil {
		t.Fatal(err)
	}

	var stat models.MessageDailyStat
	if err := database.First(&stat, "day = ?", cal.DayKey(now)).Error; err != nil {
		t.Fatal(err)
	}
	if stat.MessageCount != 3 {
		t.Fatalf("message daily stat = %d, want 3", stat.MessageCount)
	}
}

func TestIncrementMessageDailyStatSplitsAcrossLocalDays(t *testing.T) {
	database := openSQLiteTestDB(t)
	if err := database.AutoMigrate(&models.MessageDailyStat{}); err != nil {
		t.Fatal(err)
	}
	// 站点时区 23:30 → +1h 到次日 00:30，应分入两个日桶。
	cal := localday.MustParseTimezone("Asia/Shanghai")
	day1At := time.Date(2026, 6, 9, 23, 30, 0, 0, cal.Location())
	day2At := day1At.Add(time.Hour)
	if err := IncrementMessageDailyStat(database, cal, day1At, 1); err != nil {
		t.Fatal(err)
	}
	if err := IncrementMessageDailyStat(database, cal, day2At, 2); err != nil {
		t.Fatal(err)
	}

	day1 := cal.DayKey(day1At)
	day2 := cal.DayKey(day2At)
	if day1 == day2 {
		t.Fatalf("fixture did not cross local day: %s", day1)
	}

	var stats []models.MessageDailyStat
	if err := database.Order("day asc").Find(&stats).Error; err != nil {
		t.Fatal(err)
	}
	want := map[string]int64{day1: 1, day2: 2}
	if len(stats) != len(want) {
		t.Fatalf("message daily stats = %+v, want %d days", stats, len(want))
	}
	for _, stat := range stats {
		if stat.MessageCount != want[stat.Day] {
			t.Fatalf("message daily stat %s = %d, want %d", stat.Day, stat.MessageCount, want[stat.Day])
		}
	}
}

func TestStartOfLocalDayUsesLocalMidnightForNonLocalInput(t *testing.T) {
	// 显式固定非本地时区，避免 CI 的 time.Local==UTC 时失去对旧 bug 的判别力。
	source := time.FixedZone("UTC-5", -5*60*60)
	input := time.Date(2026, 7, 21, 20, 0, 0, 0, source)
	local := input.Local()
	y, m, d := local.Date()
	want := time.Date(y, m, d, 0, 0, 0, 0, time.Local)
	// 旧实现会用 t.Location()，得到 source 时区午夜，与本地午夜不相等。
	wrongLegacy := time.Date(y, m, d, 0, 0, 0, 0, source)
	if wrongLegacy.Equal(want) {
		t.Fatalf("fixture must distinguish local midnight from source-zone midnight; local=%v source=%v", want, wrongLegacy)
	}

	got := startOfLocalDay(input)
	if !got.Equal(want) {
		t.Fatalf("startOfLocalDay(%v) = %v, want %v", input, got, want)
	}
	if got.Location() != time.Local {
		t.Fatalf("startOfLocalDay location = %v, want Local", got.Location())
	}
}

func TestBackfillUserPublicMailboxTodayUsesLocalDayKey(t *testing.T) {
	database := openSQLiteTestDB(t)
	if err := database.AutoMigrate(&models.User{}, &models.Domain{}, &models.Mailbox{}); err != nil {
		t.Fatal(err)
	}
	user := models.User{
		Email:        "owner-utc@example.com",
		PasswordHash: "hash",
		Role:         models.UserRoleUser,
		Enabled:      true,
	}
	if err := database.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	publicDomain := models.Domain{
		Domain:            "public-utc.test",
		Mode:              models.DomainModePublic,
		Active:            true,
		MXVerified:        true,
		VerificationToken: "public-utc-token",
	}
	if err := database.Create(&publicDomain).Error; err != nil {
		t.Fatal(err)
	}

	// 固定非站点时区入参；日键与 created_at 窗口均按站点业务日历对齐。
	cal := localday.MustParseTimezone("Asia/Shanghai")
	source := time.FixedZone("UTC-5", -5*60*60)
	nowRemote := time.Date(2026, 7, 21, 20, 0, 0, 0, source)
	siteDayStart, _ := cal.DayBounds(nowRemote)
	siteDayKey := cal.DayKey(nowRemote)
	remoteDayKey := nowRemote.Format("2006-01-02")
	mailbox := models.Mailbox{
		OwnerID:   user.ID,
		Email:     "today-utc@public-utc.test",
		LocalPart: "today-utc",
		Host:      "public-utc.test",
		DomainID:  publicDomain.ID,
		CreatedAt: siteDayStart.Add(2 * time.Hour),
	}
	if err := database.Create(&mailbox).Error; err != nil {
		t.Fatal(err)
	}

	if err := backfillUserPublicMailboxToday(database, cal, nowRemote); err != nil {
		t.Fatal(err)
	}

	var refreshed models.User
	if err := database.First(&refreshed, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if refreshed.PublicMailboxDate != siteDayKey {
		t.Fatalf("public_mailbox_date = %q, want site day %q (source format would be %q)",
			refreshed.PublicMailboxDate, siteDayKey, remoteDayKey)
	}
	if refreshed.PublicMailboxToday != 1 {
		t.Fatalf("public_mailbox_today = %d, want 1", refreshed.PublicMailboxToday)
	}
}

func TestMessageDailyStatUpsertQualifiesCountColumnForPostgres(t *testing.T) {
	database, err := gorm.Open(postgres.New(postgres.Config{
		DSN: "postgres://user:pass@127.0.0.1:5432/jovemail?sslmode=disable",
	}), &gorm.Config{DryRun: true, DisableAutomaticPing: true})
	if err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 6, 9, 12, 0, 0, 0, time.UTC)
	incrementSQL := database.ToSQL(func(tx *gorm.DB) *gorm.DB {
		return tx.Clauses(clause.OnConflict{
			Columns: []clause.Column{{Name: "day"}},
			DoUpdates: clause.Assignments(map[string]interface{}{
				"message_count": messageDailyStatIncrementExpr(2),
				"updated_at":    now,
			}),
		}).Create(&models.MessageDailyStat{
			Day:          "2026-06-09",
			MessageCount: 2,
			CreatedAt:    now,
			UpdatedAt:    now,
		})
	})
	if !strings.Contains(incrementSQL, `"message_count"="message_daily_stats"."message_count" + `) {
		t.Fatalf("increment upsert SQL did not qualify message_count: %s", incrementSQL)
	}

	backfillSQL := database.ToSQL(func(tx *gorm.DB) *gorm.DB {
		return tx.Clauses(clause.OnConflict{
			Columns: []clause.Column{{Name: "day"}},
			DoUpdates: clause.Assignments(map[string]interface{}{
				"message_count": messageDailyStatMaxExpr(69),
				"updated_at":    now,
			}),
		}).Create(&models.MessageDailyStat{
			Day:          "2026-06-09",
			MessageCount: 69,
			CreatedAt:    now,
			UpdatedAt:    now,
		})
	})
	if !strings.Contains(backfillSQL, `CASE WHEN "message_daily_stats"."message_count" < `) ||
		!strings.Contains(backfillSQL, `ELSE "message_daily_stats"."message_count" END`) {
		t.Fatalf("backfill upsert SQL did not qualify message_count: %s", backfillSQL)
	}
}

func TestAutoMigrateUpgradesLegacyShareLinksForMailboxShares(t *testing.T) {
	database, err := Open(config.Config{
		DatabaseDriver: "sqlite",
		DatabaseURL:    filepath.Join(t.TempDir(), "mail.db"),
	})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := database.DB()
	if err != nil {
		t.Fatal(err)
	}
	defer sqlDB.Close()

	if err := database.AutoMigrate(&legacyShareLink{}); err != nil {
		t.Fatal(err)
	}
	if nullable := columnNullable(t, database, "share_links", "message_id"); nullable {
		t.Fatal("legacy message_id should start as NOT NULL")
	}

	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}
	if nullable := columnNullable(t, database, "share_links", "message_id"); !nullable {
		t.Fatal("message_id should be nullable after mailbox share migration")
	}
	if !database.Migrator().HasColumn(&models.ShareLink{}, "MailboxID") {
		t.Fatal("mailbox_id column was not created")
	}
	if !database.Migrator().HasColumn(&models.ShareLink{}, "AccessKeyHash") {
		t.Fatal("access_key_hash column was not created")
	}
	if got := columnDefault(t, database, "share_links", "resource_type"); got != models.ShareResourceTypeMailbox {
		t.Fatalf("resource_type default = %q, want %q", got, models.ShareResourceTypeMailbox)
	}
}

func TestBackfillMailboxCountersUsesExistingMailboxes(t *testing.T) {
	database, err := Open(config.Config{
		DatabaseDriver: "sqlite",
		DatabaseURL:    filepath.Join(t.TempDir(), "mail.db"),
	})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := database.DB()
	if err != nil {
		t.Fatal(err)
	}
	defer sqlDB.Close()

	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}
	user := models.User{
		Email:        "owner@example.com",
		PasswordHash: "hash",
		Role:         models.UserRoleUser,
		Enabled:      true,
	}
	if err := database.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	publicDomain := models.Domain{
		Domain:            "public.test",
		Mode:              models.DomainModePublic,
		Active:            true,
		MXVerified:        true,
		VerificationToken: "public-token",
	}
	privateDomain := models.Domain{
		Domain:            "private.test",
		Mode:              models.DomainModePrivate,
		OwnerID:           &user.ID,
		Active:            true,
		MXVerified:        true,
		VerificationToken: "private-token",
	}
	if err := database.Create(&publicDomain).Error; err != nil {
		t.Fatal(err)
	}
	if err := database.Create(&privateDomain).Error; err != nil {
		t.Fatal(err)
	}
	cal := localday.MustParseTimezone("Asia/Shanghai")
	now := time.Date(2026, 6, 9, 12, 0, 0, 0, cal.Location())
	old := now.AddDate(0, 0, -1)
	mailboxes := []models.Mailbox{
		{OwnerID: user.ID, Email: "today@public.test", LocalPart: "today", Host: "public.test", DomainID: publicDomain.ID, CreatedAt: now},
		{OwnerID: user.ID, Email: "old@public.test", LocalPart: "old", Host: "public.test", DomainID: publicDomain.ID, CreatedAt: old},
		{OwnerID: user.ID, Email: "mine@private.test", LocalPart: "mine", Host: "private.test", DomainID: privateDomain.ID, CreatedAt: now},
	}
	if err := database.Create(&mailboxes).Error; err != nil {
		t.Fatal(err)
	}

	if err := BackfillMailboxCountersAt(database, cal, now); err != nil {
		t.Fatal(err)
	}
	var refreshedUser models.User
	if err := database.First(&refreshedUser, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if refreshedUser.PublicMailboxCreated != 2 || refreshedUser.PrivateMailboxCreated != 1 {
		t.Fatalf("user counters public/private = %d/%d, want 2/1", refreshedUser.PublicMailboxCreated, refreshedUser.PrivateMailboxCreated)
	}
	if refreshedUser.PublicMailboxDate != cal.DayKey(now) || refreshedUser.PublicMailboxToday != 1 {
		t.Fatalf("today counter date/count = %q/%d, want %s/1", refreshedUser.PublicMailboxDate, refreshedUser.PublicMailboxToday, cal.DayKey(now))
	}
	var refreshedPublic models.Domain
	if err := database.First(&refreshedPublic, publicDomain.ID).Error; err != nil {
		t.Fatal(err)
	}
	if refreshedPublic.MailboxCreatedCount != 2 {
		t.Fatalf("public domain mailbox_created_count = %d, want 2", refreshedPublic.MailboxCreatedCount)
	}
}

func TestAutoMigrateBackfillsExistingUsersEmailVerified(t *testing.T) {
	database := openSQLiteTestDB(t)
	if err := database.AutoMigrate(&models.User{}); err != nil {
		t.Fatal(err)
	}
	user := models.User{
		Email:         "legacy-admin@example.test",
		PasswordHash:  "hash",
		EmailVerified: false,
		Role:          models.UserRoleAdmin,
		Enabled:       true,
	}
	if err := database.Create(&user).Error; err != nil {
		t.Fatal(err)
	}

	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}

	var reloaded models.User
	if err := database.First(&reloaded, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if !reloaded.EmailVerified {
		t.Fatal("legacy user email_verified was not backfilled")
	}
}

func TestBackfillUserNicknameDefaults(t *testing.T) {
	database := openSQLiteTestDB(t)
	if err := database.Exec("CREATE TABLE users (id integer primary key, nickname text NULL)").Error; err != nil {
		t.Fatal(err)
	}
	if err := database.Exec("CREATE TABLE pending_registrations (verification_id text primary key, nickname text NULL)").Error; err != nil {
		t.Fatal(err)
	}
	if err := database.Exec("INSERT INTO users (id, nickname) VALUES (1, NULL)").Error; err != nil {
		t.Fatal(err)
	}
	if err := database.Exec("INSERT INTO pending_registrations (verification_id, nickname) VALUES ('pending-1', NULL)").Error; err != nil {
		t.Fatal(err)
	}

	if err := BackfillUserNicknameDefaults(database); err != nil {
		t.Fatal(err)
	}

	var userNickname string
	if err := database.Raw("SELECT nickname FROM users WHERE id = 1").Scan(&userNickname).Error; err != nil {
		t.Fatal(err)
	}
	if userNickname != "" {
		t.Fatalf("users.nickname = %q, want empty string", userNickname)
	}
	var pendingNickname string
	if err := database.Raw("SELECT nickname FROM pending_registrations WHERE verification_id = 'pending-1'").Scan(&pendingNickname).Error; err != nil {
		t.Fatal(err)
	}
	if pendingNickname != "" {
		t.Fatalf("pending_registrations.nickname = %q, want empty string", pendingNickname)
	}
}

func TestAutoMigrateDoesNotBackfillPendingUnverifiedUsersOnRestart(t *testing.T) {
	database := openSQLiteTestDB(t)
	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}
	user := models.User{
		Email:         "pending-user@example.test",
		PasswordHash:  "hash",
		EmailVerified: false,
		Role:          models.UserRoleUser,
		Enabled:       true,
	}
	if err := database.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	pending := models.PendingRegistration{
		VerificationID: "pending-verification-id",
		TokenHash:      "token-hash",
		Email:          user.Email,
		PasswordHash:   "hash",
		CodeHash:       "code-hash",
		ExpiresAt:      time.Now().Add(time.Hour),
		LastSentAt:     time.Now(),
		IP:             "127.0.0.1",
		UserAgent:      "db-test",
	}
	if err := database.Create(&pending).Error; err != nil {
		t.Fatal(err)
	}

	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}

	var reloaded models.User
	if err := database.First(&reloaded, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.EmailVerified {
		t.Fatal("pending unverified user was incorrectly marked verified on restart")
	}
}

func TestAutoMigrateBackfillsLegacyUserWithoutPendingAfterBrokenVersion(t *testing.T) {
	database := openSQLiteTestDB(t)
	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}
	user := models.User{
		Email:         "broken-version-legacy@example.test",
		PasswordHash:  "hash",
		EmailVerified: false,
		Role:          models.UserRoleUser,
		Enabled:       true,
	}
	if err := database.Create(&user).Error; err != nil {
		t.Fatal(err)
	}

	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}

	var reloaded models.User
	if err := database.First(&reloaded, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if !reloaded.EmailVerified {
		t.Fatal("legacy user without pending registration was not recovered after broken migration")
	}
}

func TestAutoMigrateBackfillsMessageOwnershipFromMailbox(t *testing.T) {
	database := openSQLiteTestDB(t)
	if err := database.AutoMigrate(&models.User{}, &models.Domain{}, &models.Mailbox{}, &models.Message{}); err != nil {
		t.Fatal(err)
	}
	owner := models.User{Email: "mailbox-owner@example.test", PasswordHash: "hash", Role: models.UserRoleUser, Enabled: true}
	if err := database.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	domain := models.Domain{
		Domain:            "mailbox.test",
		Mode:              models.DomainModePublic,
		Active:            true,
		MXVerified:        true,
		VerificationToken: "mailbox-token",
	}
	if err := database.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	mailbox := models.Mailbox{
		OwnerID:   owner.ID,
		Email:     "legacy@mailbox.test",
		LocalPart: "legacy",
		Host:      "mailbox.test",
		DomainID:  domain.ID,
	}
	if err := database.Create(&mailbox).Error; err != nil {
		t.Fatal(err)
	}
	message := legacyMessage("mailbox-message", "legacy@mailbox.test", "mailbox.test", "mailbox.test")
	if err := database.Create(&message).Error; err != nil {
		t.Fatal(err)
	}

	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}

	var reloaded models.Message
	if err := database.First(&reloaded, "id = ?", message.ID).Error; err != nil {
		t.Fatal(err)
	}
	assertUintPtr(t, reloaded.OwnerID, owner.ID, "owner_id")
	assertUintPtr(t, reloaded.MailboxID, mailbox.ID, "mailbox_id")
	assertUintPtr(t, reloaded.DomainID, domain.ID, "domain_id")
}

func TestAutoMigrateBackfillsMessageOwnershipFromPrivateDomain(t *testing.T) {
	database := openSQLiteTestDB(t)
	if err := database.AutoMigrate(&models.User{}, &models.Domain{}, &models.Message{}); err != nil {
		t.Fatal(err)
	}
	owner := models.User{Email: "private-owner@example.test", PasswordHash: "hash", Role: models.UserRoleUser, Enabled: true}
	if err := database.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	domain := models.Domain{
		Domain:            "private.test",
		Mode:              models.DomainModePrivate,
		OwnerID:           &owner.ID,
		Active:            true,
		MXVerified:        true,
		VerificationToken: "private-token",
	}
	if err := database.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	message := legacyMessage("private-domain-message", "anything@private.test", "private.test", "private.test")
	if err := database.Create(&message).Error; err != nil {
		t.Fatal(err)
	}

	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}

	var reloaded models.Message
	if err := database.First(&reloaded, "id = ?", message.ID).Error; err != nil {
		t.Fatal(err)
	}
	assertUintPtr(t, reloaded.OwnerID, owner.ID, "owner_id")
	assertUintPtr(t, reloaded.DomainID, domain.ID, "domain_id")
	if reloaded.MailboxID != nil {
		t.Fatalf("mailbox_id = %d, want nil", *reloaded.MailboxID)
	}
}

func TestBackfillMessagePrivateDomainOwnershipRejectsUnexpectedColumn(t *testing.T) {
	database := openSQLiteTestDB(t)
	if err := backfillMessagePrivateDomainOwnership(database, "recipient_domain; DROP TABLE messages"); err == nil {
		t.Fatal("expected unexpected message domain column to be rejected")
	}
}

func TestAutoMigrateKeepsPublicDomainOrphanMessageUnowned(t *testing.T) {
	database := openSQLiteTestDB(t)
	if err := database.AutoMigrate(&models.User{}, &models.Domain{}, &models.Message{}); err != nil {
		t.Fatal(err)
	}
	owner := models.User{Email: "public-owner@example.test", PasswordHash: "hash", Role: models.UserRoleUser, Enabled: true}
	if err := database.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	domain := models.Domain{
		Domain:            "public.test",
		Mode:              models.DomainModePublic,
		OwnerID:           &owner.ID,
		Active:            true,
		MXVerified:        true,
		VerificationToken: "public-token",
	}
	if err := database.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	message := legacyMessage("public-domain-message", "orphan@public.test", "public.test", "public.test")
	if err := database.Create(&message).Error; err != nil {
		t.Fatal(err)
	}

	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}

	var reloaded models.Message
	if err := database.First(&reloaded, "id = ?", message.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.OwnerID != nil || reloaded.MailboxID != nil || reloaded.DomainID != nil {
		t.Fatalf("public orphan got ownership owner=%v mailbox=%v domain=%v", reloaded.OwnerID, reloaded.MailboxID, reloaded.DomainID)
	}
}

type legacyShareLink struct {
	ID           uint   `gorm:"primaryKey"`
	OwnerID      uint   `gorm:"index;not null"`
	TokenHash    string `gorm:"type:text;not null"`
	TokenPrefix  string `gorm:"index;size:32;not null"`
	ResourceType string `gorm:"size:40;index;not null;default:message"`
	MessageID    string `gorm:"size:36;index;not null"`
	AccessCount  int64  `gorm:"not null;default:0"`
}

func (legacyShareLink) TableName() string {
	return "share_links"
}

func openSQLiteTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	database, err := Open(config.Config{
		DatabaseDriver: "sqlite",
		DatabaseURL:    filepath.Join(t.TempDir(), "mail.db"),
	})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := database.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := sqlDB.Close(); err != nil {
			t.Fatal(err)
		}
	})
	return database
}

func legacyMessage(id, recipient, recipientDomain, rootDomain string) models.Message {
	return models.Message{
		ID:              id,
		Recipient:       recipient,
		RecipientLocal:  strings.SplitN(recipient, "@", 2)[0],
		RecipientDomain: recipientDomain,
		RootDomain:      rootDomain,
		FromAddress:     "sender@example.test",
		Subject:         "legacy message",
		ExpiresAt:       time.Now().Add(24 * time.Hour),
	}
}

func assertUintPtr(t *testing.T, got *uint, want uint, name string) {
	t.Helper()
	if got == nil || *got != want {
		t.Fatalf("%s = %v, want %d", name, got, want)
	}
}

func columnNullable(t *testing.T, database *gorm.DB, table, column string) bool {
	t.Helper()
	columns, err := database.Migrator().ColumnTypes(table)
	if err != nil {
		t.Fatal(err)
	}
	for _, candidate := range columns {
		if strings.EqualFold(candidate.Name(), column) {
			nullable, ok := candidate.Nullable()
			if !ok {
				t.Fatalf("nullable metadata unavailable for %s.%s", table, column)
			}
			return nullable
		}
	}
	t.Fatalf("column %s.%s not found", table, column)
	return false
}

func columnDefault(t *testing.T, database *gorm.DB, table, column string) string {
	t.Helper()
	columns, err := database.Migrator().ColumnTypes(table)
	if err != nil {
		t.Fatal(err)
	}
	for _, candidate := range columns {
		if strings.EqualFold(candidate.Name(), column) {
			value, ok := candidate.DefaultValue()
			if !ok {
				return ""
			}
			return strings.Trim(value, "'\"")
		}
	}
	t.Fatalf("column %s.%s not found", table, column)
	return ""
}

func TestBackfillDomainFirstVerifiedAtProtectsOnlyCurrentlyReadyDomains(t *testing.T) {
	database, err := Open(config.Config{
		DatabaseDriver: "sqlite",
		DatabaseURL:    filepath.Join(t.TempDir(), "mail.db"),
	})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := database.DB()
	if err != nil {
		t.Fatal(err)
	}
	defer sqlDB.Close()

	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}
	lastHealthyAt := time.Now().Add(-time.Hour).UTC()
	ready := models.Domain{
		Domain:            "ready-backfill.test",
		Mode:              models.DomainModePrivate,
		Active:            true,
		MXVerified:        true,
		VerificationToken: "ready-token",
		LastHealthyAt:     &lastHealthyAt,
	}
	unhealthy := models.Domain{
		Domain:            "unhealthy-backfill.test",
		Mode:              models.DomainModePrivate,
		Active:            true,
		MXVerified:        false,
		VerificationToken: "unhealthy-token",
		CreatedAt:         time.Now().Add(-30 * 24 * time.Hour),
	}
	if err := database.Create(&[]models.Domain{ready, unhealthy}).Error; err != nil {
		t.Fatal(err)
	}

	if err := BackfillDomainFirstVerifiedAt(database); err != nil {
		t.Fatal(err)
	}

	var reloadedReady models.Domain
	if err := database.First(&reloadedReady, "domain = ?", ready.Domain).Error; err != nil {
		t.Fatal(err)
	}
	if reloadedReady.FirstVerifiedAt == nil || !reloadedReady.FirstVerifiedAt.Equal(lastHealthyAt) {
		t.Fatalf("first_verified_at = %v, want %v", reloadedReady.FirstVerifiedAt, lastHealthyAt)
	}
	if reloadedReady.PendingDeleteAt != nil {
		t.Fatalf("pending_delete_at should remain nil, got %v", reloadedReady.PendingDeleteAt)
	}
	var reloadedUnhealthy models.Domain
	if err := database.First(&reloadedUnhealthy, "domain = ?", unhealthy.Domain).Error; err != nil {
		t.Fatal(err)
	}
	if reloadedUnhealthy.FirstVerifiedAt != nil || reloadedUnhealthy.PendingDeleteAt != nil {
		t.Fatalf("unhealthy legacy domain should stay conservative, first=%v pending=%v", reloadedUnhealthy.FirstVerifiedAt, reloadedUnhealthy.PendingDeleteAt)
	}
}

type tableColumn struct {
	Name    string
	NotNull int `gorm:"column:notnull"`
}

func withTempWorkdir(t *testing.T) {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	if err := os.Chdir(temp); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(wd); err != nil {
			t.Fatalf("restore working directory: %v", err)
		}
	})
}

func openSQLiteMarkerDB(t *testing.T, path, value string) *gorm.DB {
	t.Helper()
	database, err := Open(config.Config{DatabaseDriver: "sqlite", DatabaseURL: path})
	if err != nil {
		t.Fatal(err)
	}
	if err := database.Exec("CREATE TABLE marker (value text NOT NULL)").Error; err != nil {
		closeGormDB(t, database)
		t.Fatal(err)
	}
	if err := database.Exec("INSERT INTO marker (value) VALUES (?)", value).Error; err != nil {
		closeGormDB(t, database)
		t.Fatal(err)
	}
	return database
}

func readSQLiteMarker(t *testing.T, database *gorm.DB) string {
	t.Helper()
	var got string
	if err := database.Raw("SELECT value FROM marker LIMIT 1").Scan(&got).Error; err != nil {
		t.Fatal(err)
	}
	return got
}

func readMigrationMarker(t *testing.T, database *gorm.DB) string {
	t.Helper()
	var got string
	if err := database.Raw("SELECT value FROM migration_marker LIMIT 1").Scan(&got).Error; err != nil {
		t.Fatal(err)
	}
	return got
}

func closeGormDB(t *testing.T, database *gorm.DB) {
	t.Helper()
	sqlDB, err := database.DB()
	if err != nil {
		t.Fatal(err)
	}
	if err := sqlDB.Close(); err != nil {
		t.Fatal(err)
	}
}

func assertNotNullColumns(t *testing.T, database *gorm.DB, table string, names ...string) {
	t.Helper()
	var columns []tableColumn
	if err := database.Raw("PRAGMA table_info(" + table + ")").Scan(&columns).Error; err != nil {
		t.Fatal(err)
	}
	byName := make(map[string]tableColumn, len(columns))
	for _, column := range columns {
		byName[column.Name] = column
	}
	for _, name := range names {
		column, ok := byName[name]
		if !ok {
			t.Fatalf("%s.%s column not found", table, name)
		}
		if column.NotNull != 1 {
			t.Fatalf("%s.%s notnull = %d, want 1", table, name, column.NotNull)
		}
	}
}

type foreignKeyColumn struct {
	Table string `gorm:"column:table"`
	From  string `gorm:"column:from"`
}

func assertForeignKey(t *testing.T, database *gorm.DB, table string, from string, targetTable string) {
	t.Helper()
	var keys []foreignKeyColumn
	if err := database.Raw("PRAGMA foreign_key_list(" + table + ")").Scan(&keys).Error; err != nil {
		t.Fatal(err)
	}
	for _, key := range keys {
		if key.From == from && key.Table == targetTable {
			return
		}
	}
	t.Fatalf("%s.%s foreign key to %s not found: %+v", table, from, targetTable, keys)
}

func assertIndex(t *testing.T, database *gorm.DB, table, index string) {
	t.Helper()
	if !database.Migrator().HasIndex(table, index) {
		t.Fatalf("%s index %s not found", table, index)
	}
}

func TestAutoMigrateRemoteImportJobs(t *testing.T) {
	database := openSQLiteTestDB(t)
	for pass := 1; pass <= 2; pass++ {
		if err := AutoMigrate(database); err != nil {
			t.Fatalf("pass %d AutoMigrate failed: %v", pass, err)
		}
		var count int64
		if err := database.Table("schema_migrations").Where("version = ?", 22).Count(&count).Error; err != nil {
			t.Fatal(err)
		}
		if count != 1 {
			t.Fatalf("pass %d schema_migrations version 22 count = %d, want 1", pass, count)
		}
		assertNotNullColumns(t, database, "remote_import_jobs",
			"owner_id", "family", "status", "verify_live", "total", "processed",
			"created", "skipped", "rejected", "degraded", "failed", "storage_stopped",
			"concurrency", "stop_requested",
		)
		assertNotNullColumns(t, database, "remote_import_logs",
			"job_id", "owner_id", "line", "status", "imported_messages",
		)
		assertIndex(t, database, "remote_import_jobs", "idx_remote_import_jobs_owner_id")
		assertIndex(t, database, "remote_import_jobs", "idx_remote_import_jobs_family")
		assertIndex(t, database, "remote_import_jobs", "idx_remote_import_jobs_status")
		assertIndex(t, database, "remote_import_logs", "idx_remote_import_logs_job_id")
		assertIndex(t, database, "remote_import_logs", "idx_remote_import_logs_owner_id")
		assertIndex(t, database, "remote_import_logs", "idx_remote_import_logs_status")
		assertIndex(t, database, "remote_import_logs", "idx_remote_import_logs_connection_id")
	}
}

func TestAutoMigrateCreditLedgerTimelineIndexes(t *testing.T) {
	database := openSQLiteTestDB(t)
	for pass := 1; pass <= 2; pass++ {
		if err := AutoMigrate(database); err != nil {
			t.Fatalf("pass %d AutoMigrate failed: %v", pass, err)
		}
		var row struct {
			Version uint64
			Name    string
			Count   int64
		}
		if err := database.Raw(
			"SELECT version, name, COUNT(*) AS count FROM schema_migrations WHERE version = 24 GROUP BY version, name",
		).Scan(&row).Error; err != nil {
			t.Fatal(err)
		}
		if row.Version != 24 || row.Name != "credit_ledger_timeline_indexes" || row.Count != 1 {
			t.Fatalf("pass %d schema_migrations 24 = %+v, want version=24 name=credit_ledger_timeline_indexes count=1", pass, row)
		}
		assertIndex(t, database, "credit_ledgers", "idx_credit_user_reason_id")
		assertIndex(t, database, "credit_ledgers", "idx_credit_user_reason_created_id")
		assertSQLiteIndexColumns(t, database, "idx_credit_user_reason_id", []string{"user_id", "reason", "id"})
		assertSQLiteIndexColumns(t, database, "idx_credit_user_reason_created_id", []string{"user_id", "reason", "created_at", "id"})
	}

	pgSQLBytes, err := fs.ReadFile(migrationFiles.FS, "postgres/000024_credit_ledger_timeline_indexes.up.sql")
	if err != nil {
		t.Fatalf("missing postgres migration 24: %v", err)
	}
	pgSQL := string(pgSQLBytes)
	for _, want := range []string{
		"CREATE INDEX IF NOT EXISTS idx_credit_user_reason_id",
		"ON credit_ledgers (user_id, reason, id)",
		"CREATE INDEX IF NOT EXISTS idx_credit_user_reason_created_id",
		"ON credit_ledgers (user_id, reason, created_at, id)",
	} {
		if !strings.Contains(pgSQL, want) {
			t.Fatalf("postgres migration 24 missing %q: %s", want, pgSQL)
		}
	}
}

func assertSQLiteIndexColumns(t *testing.T, database *gorm.DB, indexName string, want []string) {
	t.Helper()
	var rows []struct {
		Seqno int    `gorm:"column:seqno"`
		Name  string `gorm:"column:name"`
	}
	if err := database.Raw("PRAGMA index_info(" + indexName + ")").Scan(&rows).Error; err != nil {
		t.Fatal(err)
	}
	got := make([]string, len(rows))
	for i, r := range rows {
		got[i] = r.Name
	}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("index %s columns = %v, want %v", indexName, got, want)
	}
}

func TestAutoMigrateUserAuthzRevision(t *testing.T) {
	// 1. 全新空库幂等迁移两次。
	database := openSQLiteTestDB(t)
	for pass := 1; pass <= 2; pass++ {
		if err := AutoMigrate(database); err != nil {
			t.Fatalf("pass %d AutoMigrate failed: %v", pass, err)
		}
		var row struct {
			Version uint64
			Name    string
			Count   int64
		}
		if err := database.Raw(
			"SELECT version, name, COUNT(*) AS count FROM schema_migrations WHERE version = 25 GROUP BY version, name",
		).Scan(&row).Error; err != nil {
			t.Fatal(err)
		}
		if row.Version != 25 || row.Name != "user_authz_revision" || row.Count != 1 {
			t.Fatalf("pass %d schema_migrations 25 = %+v, want version=25 name=user_authz_revision count=1", pass, row)
		}
		assertNotNullColumns(t, database, "users", "authz_revision")
	}

	// 2. 模拟老库升级：先在真实表结构中插入老用户并移除 authz_revision 列与 25 号迁移记录，再重跑 AutoMigrate。
	legacy := openSQLiteTestDB(t)
	if err := AutoMigrate(legacy); err != nil {
		t.Fatalf("seed legacy schema failed: %v", err)
	}
	if err := legacy.Create(&models.User{
		Email: "legacy@example.test", PasswordHash: "hash", Role: models.UserRoleUser, Enabled: true,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := legacy.Exec("ALTER TABLE users DROP COLUMN authz_revision").Error; err != nil {
		t.Fatalf("drop authz_revision for upgrade simulation failed: %v", err)
	}
	if err := legacy.Exec("DELETE FROM schema_migrations WHERE version = 25").Error; err != nil {
		t.Fatal(err)
	}
	if err := AutoMigrate(legacy); err != nil {
		t.Fatalf("legacy AutoMigrate failed: %v", err)
	}
	var rev int64
	if err := legacy.Raw("SELECT authz_revision FROM users WHERE email = 'legacy@example.test'").Scan(&rev).Error; err != nil {
		t.Fatal(err)
	}
	if rev != 1 {
		t.Fatalf("legacy user authz_revision = %d, want 1", rev)
	}
	// 验证异常 0 值行在 BackfillUserAuthzRevision 后恢复为 1。
	if err := legacy.Exec("UPDATE users SET authz_revision = 0 WHERE email = 'legacy@example.test'").Error; err != nil {
		t.Fatal(err)
	}
	if err := BackfillUserAuthzRevision(legacy); err != nil {
		t.Fatalf("BackfillUserAuthzRevision failed: %v", err)
	}
	if err := legacy.Raw("SELECT authz_revision FROM users WHERE email = 'legacy@example.test'").Scan(&rev).Error; err != nil {
		t.Fatal(err)
	}
	if rev != 1 {
		t.Fatalf("backfilled user authz_revision = %d, want 1", rev)
	}

	// 3. 校验 PostgreSQL 双轨迁移 000025 SQL 幂等与空库保护语句（遵循当前 search_path）。
	pgSQLBytes, err := fs.ReadFile(migrationFiles.FS, "postgres/000025_user_authz_revision.up.sql")
	if err != nil {
		t.Fatalf("missing postgres migration 25: %v", err)
	}
	pgSQL := string(pgSQLBytes)
	for _, want := range []string{
		"to_regclass('users')",
		"ALTER TABLE users ADD COLUMN IF NOT EXISTS authz_revision BIGINT NOT NULL DEFAULT 1",
		"UPDATE users SET authz_revision = 1 WHERE authz_revision IS NULL OR authz_revision < 1",
	} {
		if !strings.Contains(pgSQL, want) {
			t.Fatalf("postgres migration 25 missing %q: %s", want, pgSQL)
		}
	}
}
