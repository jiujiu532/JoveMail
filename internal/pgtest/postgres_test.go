// PostgreSQL 实库回归仅适用于本机一次性测试实例，不读取站点的 DATABASE_URL。
package pgtest

import (
	"crypto/rand"
	"fmt"
	"os"
	"strconv"
	"testing"

	"jovemail/internal/config"
	"jovemail/internal/db"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

func requirePG(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// 显式指定测试端口，固定回环地址、测试角色和维护库。密码由 PGPASSFILE 提供。
func connectPostgres(t *testing.T, name string) *gorm.DB {
	t.Helper()
	raw := os.Getenv("JOVEMAIL_TEST_PG_PORT")
	if raw == "" {
		t.Skip("set JOVEMAIL_TEST_PG_PORT for a disposable local PostgreSQL instance")
	}
	port, err := strconv.ParseUint(raw, 10, 16)
	if err != nil || port < 1024 {
		t.Fatal("invalid test port")
	}
	if os.Getenv("PGPASSFILE") == "" {
		t.Fatal("set PGPASSFILE for the disposable PostgreSQL instance")
	}
	for _, key := range []string{"PGHOSTADDR", "PGSERVICE", "PGSERVICEFILE", "PGPASSWORD"} {
		if os.Getenv(key) != "" {
			t.Fatalf("unset %s before running PostgreSQL tests", key)
		}
	}
	dsn := fmt.Sprintf("postgres://jm_test@127.0.0.1:%d/%s?sslmode=disable&connect_timeout=5", port, name)
	conn, err := db.Open(config.Config{DatabaseDriver: "postgres", DatabaseURL: dsn, DBMaxIdleConns: 4})
	requirePG(t, err)
	pool, err := conn.DB()
	requirePG(t, err)
	t.Cleanup(func() { requirePG(t, pool.Close()) })
	return conn
}

func createTestDatabase(t *testing.T) string {
	t.Helper()
	admin := connectPostgres(t, "jm_test")
	var isolated bool
	requirePG(t, admin.Raw(`SELECT current_database()='jm_test' AND current_user='jm_test' AND inet_server_addr()='127.0.0.1'::inet`).Scan(&isolated).Error)
	if !isolated {
		t.Fatal("unexpected test database")
	}
	// 名称只由本次生成，创建失败时不注册清理，避免误删同名库。
	var suffix [10]byte
	_, err := rand.Read(suffix[:])
	requirePG(t, err)
	name := fmt.Sprintf("jm_case_%x", suffix)
	requirePG(t, admin.Exec("CREATE DATABASE "+name+" TEMPLATE template0").Error)
	t.Cleanup(func() { requirePG(t, admin.Exec("DROP DATABASE "+name).Error) })
	return name
}

func openPostgres(t *testing.T) *gorm.DB {
	t.Helper()
	conn := connectPostgres(t, createTestDatabase(t))
	requirePG(t, db.AutoMigrate(conn))
	return conn
}

func TestPostgresInstallAndReopen(t *testing.T) {
	name := createTestDatabase(t)
	for pass := 1; pass <= 2; pass++ {
		conn := connectPostgres(t, name)
		requirePG(t, db.AutoMigrate(conn))
		var applied int
		requirePG(t, conn.Raw("SELECT COUNT(DISTINCT version) FROM schema_migrations WHERE version BETWEEN 1 AND 30").Scan(&applied).Error)
		if applied != 30 {
			t.Fatalf("pass %d: applied %d of the first 30 migrations", pass, applied)
		}
		var valid bool
		requirePG(t, conn.Raw(`SELECT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'idx_messages_remote_provider_key'::regclass AND indisunique AND indisvalid AND indpred IS NOT NULL)
			AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'idx_donate_draws_user_req'::regclass AND indisunique AND indisvalid AND indpred IS NOT NULL)
			AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'idx_remote_refresh_jobs_owner_family_request_id'::regclass AND indisunique AND indisvalid AND indpred IS NOT NULL)
			AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'idx_wallet_delivery_settlements_operation'::regclass AND indisunique AND indisvalid)
			AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'idx_credit_ledgers_money_created'::regclass AND indisvalid AND indpred IS NOT NULL)
			AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'idx_credit_ledgers_money_reason_created'::regclass AND indisvalid AND indpred IS NOT NULL)
			AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'idx_cdks_created_id'::regclass AND indisvalid)
			AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'idx_cdks_batch'::regclass AND indisvalid)
			AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name='inbound_spool_items' AND column_name='reserved_bytes' AND is_nullable='NO')
			AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name='users' AND column_name='authz_revision' AND is_nullable='NO' AND data_type='bigint' AND column_default IS NOT NULL)
			AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name='users' AND column_name='entitlement_rev' AND is_nullable='NO' AND data_type='bigint' AND column_default IS NOT NULL)
			AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name='remote_refresh_jobs' AND column_name='request_id' AND is_nullable='NO')
			AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name='remote_refresh_jobs' AND column_name='request_fingerprint' AND is_nullable='NO')
			AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name='dns_change_sets' AND column_name='zone_id' AND is_nullable='NO')
			AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name='dns_change_sets' AND column_name='confirm_token_hash' AND is_nullable='NO')
			AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name='system_quota_settings' AND column_name='export_retention_hours' AND is_nullable='NO' AND data_type='bigint')
			AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name='plans' AND column_name='current_benefit_id')
			AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name='orders' AND column_name='benefit_id')
			AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name='cdks' AND column_name='issue_spec_id')
			AND EXISTS (SELECT 1 FROM schema_migrations WHERE version = 25 AND name = 'user_authz_revision')
			AND EXISTS (SELECT 1 FROM schema_migrations WHERE version = 26 AND name = 'settings_versions_and_history')
			AND EXISTS (SELECT 1 FROM schema_migrations WHERE version = 27 AND name = 'site_calendar')
			AND EXISTS (SELECT 1 FROM schema_migrations WHERE version = 28 AND name = 'membership_entitlements')
			AND EXISTS (SELECT 1 FROM schema_migrations WHERE version = 29 AND name = 'commercial_transactions_and_settlements')
			AND EXISTS (SELECT 1 FROM schema_migrations WHERE version = 30 AND name = 'remote_refresh_idempotency')
			AND EXISTS (SELECT 1 FROM schema_migrations WHERE version = 31 AND name = 'dns_change_set_context')
			AND EXISTS (SELECT 1 FROM schema_migrations WHERE version = 32 AND name = 'export_retention_hours')
			AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name='plan_config_history')
			AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name='settings_config_histories')
			AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name='site_calendar')
			AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name='calendar_job_runs')
			AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name='plan_benefit_versions')
			AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name='cdk_issue_specs')
			AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name='root_assignments')
			AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name='membership_grants')
			AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name='membership_schedule')
			AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name='membership_revocations')
			AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name='wallet_delivery_settlements')`).Scan(&valid).Error)
		if !valid {
			t.Fatalf("pass %d: missing partial index, spool reservation column, user authz/entitlement columns, or 000026/000027/000028/000029/000030 tables", pass)
		}
		pool, err := conn.DB()
		requirePG(t, err)
		requirePG(t, pool.Close())
	}
}

func TestPostgresUserAuthzRevisionUpgradeMigration(t *testing.T) {
	conn := openPostgres(t)
	legacyUser := models.User{
		Email:        "pg-legacy-authz@example.test",
		PasswordHash: "hash",
		Role:         models.UserRoleUser,
		Enabled:      true,
	}
	requirePG(t, conn.Create(&legacyUser).Error)

	// 模拟存量老库升级：删除 authz_revision 列与 25 号迁移记录，再重跑完整 AutoMigrate。
	requirePG(t, conn.Exec("ALTER TABLE users DROP COLUMN authz_revision").Error)
	requirePG(t, conn.Exec("DELETE FROM schema_migrations WHERE version = 25").Error)
	requirePG(t, db.AutoMigrate(conn))

	var rev int64
	requirePG(t, conn.Raw("SELECT authz_revision FROM users WHERE id = ?", legacyUser.ID).Scan(&rev).Error)
	if rev != 1 {
		t.Fatalf("upgraded legacy user authz_revision = %d, want 1", rev)
	}
	var count int64
	requirePG(t, conn.Table("schema_migrations").Where("version = ? AND name = ?", 25, "user_authz_revision").Count(&count).Error)
	if count != 1 {
		t.Fatalf("schema_migrations version 25 count = %d, want 1", count)
	}

	// 验证非法 0 值行经 BackfillUserAuthzRevision 可恢复为 1。
	requirePG(t, conn.Exec("UPDATE users SET authz_revision = 0 WHERE id = ?", legacyUser.ID).Error)
	requirePG(t, db.BackfillUserAuthzRevision(conn))
	requirePG(t, conn.Raw("SELECT authz_revision FROM users WHERE id = ?", legacyUser.ID).Scan(&rev).Error)
	if rev != 1 {
		t.Fatalf("backfilled user authz_revision = %d, want 1", rev)
	}
}
