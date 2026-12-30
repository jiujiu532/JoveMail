package db

import (
	"errors"
	"fmt"
	"io/fs"
	"path"
	"sort"
	"strconv"
	"strings"

	migrationFiles "jovemail/internal/db/migrations"

	"gorm.io/gorm"
)

type migration struct {
	Version uint64
	Name    string
	Path    string
	SQL     string
}

// RunMigrations applies versioned SQL migrations before GORM AutoMigrate fills
// any remaining schema gaps during the transition period.
func RunMigrations(db *gorm.DB) error {
	return runMigrations(db, migrationFiles.FS)
}

// ExpectedSchemaVersion 返回当前二进制内置迁移脚本的最高版本号（只读，不修改数据库）。
func ExpectedSchemaVersion(db *gorm.DB) (uint64, error) {
	if db == nil {
		return 0, errors.New("database is nil")
	}
	dialect := migrationDialect(db)
	migrations, err := readMigrations(migrationFiles.FS, dialect)
	if err != nil {
		return 0, err
	}
	if len(migrations) == 0 {
		return 0, nil
	}
	return migrations[len(migrations)-1].Version, nil
}

// CheckSchemaReady 以严格只读方式核对数据库已应用迁移版本与当前二进制嵌入版本是否完全一致。
// 独立 Worker 启动时必须调用本函数且绝不执行 AutoMigrate；缺版本、超前版本或未初始化一律 fail-closed 报错。
func CheckSchemaReady(db *gorm.DB) (uint64, error) {
	return checkSchemaReady(db, migrationFiles.FS)
}

func checkSchemaReady(db *gorm.DB, migrationFS fs.FS) (uint64, error) {
	if db == nil {
		return 0, errors.New("database is nil")
	}
	session := db.Session(&gorm.Session{NewDB: true})
	dialect := migrationDialect(session)
	migrations, err := readMigrations(migrationFS, dialect)
	if err != nil {
		return 0, err
	}
	if !session.Migrator().HasTable("schema_migrations") {
		return 0, errors.New("schema_migrations table is missing; start server to run migrations first")
	}
	applied, err := appliedMigrationVersions(session)
	if err != nil {
		return 0, fmt.Errorf("read schema_migrations: %w", err)
	}

	expectedSet := make(map[uint64]bool, len(migrations))
	var maxExpected uint64
	var missing []uint64
	for _, m := range migrations {
		expectedSet[m.Version] = true
		if m.Version > maxExpected {
			maxExpected = m.Version
		}
		if !applied[m.Version] {
			missing = append(missing, m.Version)
		}
	}
	if len(missing) > 0 {
		return 0, fmt.Errorf("database schema is behind worker binary (missing migrations: %v); upgrade or start server first", missing)
	}

	var unknown []uint64
	for version := range applied {
		if !expectedSet[version] {
			unknown = append(unknown, version)
		}
	}
	if len(unknown) > 0 {
		sort.Slice(unknown, func(i, j int) bool { return unknown[i] < unknown[j] })
		return 0, fmt.Errorf("database schema is ahead of worker binary (unknown migrations: %v); upgrade worker binary", unknown)
	}
	return maxExpected, nil
}

func runMigrations(db *gorm.DB, migrationFS fs.FS) error {
	dialect := migrationDialect(db)
	migrations, err := readMigrations(migrationFS, dialect)
	if err != nil {
		return err
	}
	return db.Transaction(func(tx *gorm.DB) error {
		if dialect == "postgres" {
			if err := tx.Exec("SELECT pg_advisory_xact_lock(hashtext('jovemail_schema_migrations'))").Error; err != nil {
				return fmt.Errorf("lock schema migrations: %w", err)
			}
		}
		if err := ensureSchemaMigrations(tx, dialect); err != nil {
			return err
		}
		applied, err := appliedMigrationVersions(tx)
		if err != nil {
			return err
		}
		for _, migration := range migrations {
			if applied[migration.Version] {
				continue
			}
			if sql := strings.TrimSpace(migration.SQL); sql != "" {
				if err := tx.Exec(sql).Error; err != nil {
					return fmt.Errorf("apply migration %s: %w", migration.Path, err)
				}
			}
			if err := tx.Exec(
				"INSERT INTO schema_migrations (version, name) VALUES (?, ?)",
				migration.Version,
				migration.Name,
			).Error; err != nil {
				return fmt.Errorf("record migration %s: %w", migration.Path, err)
			}
		}
		return nil
	})
}

func migrationDialect(db *gorm.DB) string {
	name := strings.ToLower(db.Name())
	switch name {
	case "postgres", "postgresql":
		return "postgres"
	case "sqlite", "sqlite3":
		return "sqlite"
	default:
		return name
	}
}

func readMigrations(migrationFS fs.FS, dialect string) ([]migration, error) {
	entries, err := fs.ReadDir(migrationFS, dialect)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, fmt.Errorf("no migrations for database dialect %q", dialect)
	}
	if err != nil {
		return nil, err
	}

	migrations := make([]migration, 0, len(entries))
	versions := map[uint64]string{}
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		fileName := entry.Name()
		if !strings.HasSuffix(fileName, ".up.sql") {
			continue
		}
		versionText, rest, ok := strings.Cut(fileName, "_")
		if !ok {
			return nil, fmt.Errorf("migration %q must be named NNN_name.up.sql", fileName)
		}
		version, err := strconv.ParseUint(versionText, 10, 64)
		if err != nil || version == 0 {
			return nil, fmt.Errorf("migration %q has invalid version %q", fileName, versionText)
		}
		if previous := versions[version]; previous != "" {
			return nil, fmt.Errorf("duplicate migration version %d: %s and %s", version, previous, fileName)
		}
		migrationPath := path.Join(dialect, fileName)
		content, err := fs.ReadFile(migrationFS, migrationPath)
		if err != nil {
			return nil, err
		}
		name := strings.TrimSuffix(rest, ".up.sql")
		versions[version] = fileName
		migrations = append(migrations, migration{
			Version: version,
			Name:    name,
			Path:    migrationPath,
			SQL:     string(content),
		})
	}
	sort.Slice(migrations, func(i, j int) bool {
		return migrations[i].Version < migrations[j].Version
	})
	return migrations, nil
}

func ensureSchemaMigrations(db *gorm.DB, dialect string) error {
	var sql string
	switch dialect {
	case "postgres":
		sql = `
CREATE TABLE IF NOT EXISTS schema_migrations (
	version BIGINT PRIMARY KEY,
	name TEXT NOT NULL,
	applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`
	case "sqlite":
		sql = `
CREATE TABLE IF NOT EXISTS schema_migrations (
	version INTEGER PRIMARY KEY,
	name TEXT NOT NULL,
	applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
)`
	default:
		return fmt.Errorf("unsupported database dialect %q", dialect)
	}
	if err := db.Exec(sql).Error; err != nil {
		return fmt.Errorf("ensure schema_migrations: %w", err)
	}
	return nil
}

func appliedMigrationVersions(db *gorm.DB) (map[uint64]bool, error) {
	rows, err := db.Raw("SELECT version FROM schema_migrations").Rows()
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	applied := map[uint64]bool{}
	for rows.Next() {
		var version uint64
		if err := rows.Scan(&version); err != nil {
			return nil, err
		}
		applied[version] = true
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return applied, nil
}
