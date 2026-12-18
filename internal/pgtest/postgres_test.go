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
		requirePG(t, conn.Raw("SELECT COUNT(DISTINCT version) FROM schema_migrations WHERE version BETWEEN 1 AND 21").Scan(&applied).Error)
		if applied != 21 {
			t.Fatalf("pass %d: applied %d of the first 21 migrations", pass, applied)
		}
		var valid bool
		requirePG(t, conn.Raw(`SELECT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'idx_messages_remote_provider_key'::regclass AND indisunique AND indisvalid AND indpred IS NOT NULL)
			AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='inbound_spool_items' AND column_name='reserved_bytes' AND is_nullable='NO')`).Scan(&valid).Error)
		if !valid {
			t.Fatalf("pass %d: missing partial index or spool reservation column", pass)
		}
		pool, err := conn.DB()
		requirePG(t, err)
		requirePG(t, pool.Close())
	}
}
