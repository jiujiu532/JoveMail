package db

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"jovemail/internal/config"
	"jovemail/internal/models"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

func openFreshWorkerTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	database, err := Open(config.Config{
		DatabaseDriver: "sqlite",
		DatabaseURL:    filepath.Join(t.TempDir(), "worker_runtime.db"),
	})
	if err != nil {
		t.Fatalf("open sqlite db: %v", err)
	}
	t.Cleanup(func() { closeGormDB(t, database) })
	return database
}

// openWorkerRuntimeTablesDB 仅迁移 T17 的 4 张独立运行表与索引，供纯运行表逻辑单测复用，
// 避免与完整 65 表双次 AutoMigrate 迁移测试重复消耗大量 SQLite -race DDL 耗时。
func openWorkerRuntimeTablesDB(t *testing.T) *gorm.DB {
	t.Helper()
	database := openFreshWorkerTestDB(t)
	if err := migrateWorkerRuntimeTablesOnly(database); err != nil {
		t.Fatalf("migrate worker runtime tables: %v", err)
	}
	return database
}

func migrateWorkerRuntimeTablesOnly(database *gorm.DB) error {
	if err := database.AutoMigrate(
		&models.StorageIdentity{},
		&models.WorkerRoleState{},
		&models.WorkerInstance{},
		&models.RuntimeEvent{},
	); err != nil {
		return err
	}
	return EnsureWorkerRuntimeSchema(database)
}

func TestWorkerRuntimeMigration000035AndDoubleAutoMigrate(t *testing.T) {
	database := openFreshWorkerTestDB(t)

	if err := AutoMigrate(database); err != nil {
		t.Fatalf("first AutoMigrate failed: %v", err)
	}
	if err := AutoMigrate(database); err != nil {
		t.Fatalf("second AutoMigrate failed: %v", err)
	}

	// 核对 T17 4 张运行时表均已就位。
	for _, model := range []any{
		&models.StorageIdentity{},
		&models.WorkerRoleState{},
		&models.WorkerInstance{},
		&models.RuntimeEvent{},
	} {
		if !database.Migrator().HasTable(model) {
			t.Fatalf("expected table for %T to exist after AutoMigrate", model)
		}
	}

	// 核对 000035 迁移已记录到 schema_migrations。
	var count int64
	if err := database.Raw("SELECT COUNT(*) FROM schema_migrations WHERE version = ?", 35).Scan(&count).Error; err != nil {
		t.Fatalf("query schema_migrations version 35: %v", err)
	}
	if count != 1 {
		t.Fatalf("schema_migrations count for version 35 = %d, want 1", count)
	}

	// 核对 4 类职责默认状态行均已幂等初始化。
	states, err := LoadWorkerRoleStates(database)
	if err != nil {
		t.Fatalf("LoadWorkerRoleStates: %v", err)
	}
	for _, role := range models.AllWorkerRoles() {
		st, ok := states[role]
		if !ok {
			t.Fatalf("missing seeded worker_role_state for role %q", role)
		}
		if st.Mode != models.WorkerModeLocal || st.ConfigEpoch != 1 {
			t.Fatalf("role %q seeded state = %+v, want mode=local epoch=1", role, st)
		}
	}
}

func TestCheckSchemaReadyStrictValidation(t *testing.T) {
	if _, err := CheckSchemaReady(nil); err == nil {
		t.Fatal("CheckSchemaReady(nil) should fail")
	}

	// 1. 缺 schema_migrations 表时必须 fail-closed。
	emptyDB := openFreshWorkerTestDB(t)
	if _, err := CheckSchemaReady(emptyDB); err == nil || !strings.Contains(err.Error(), "schema_migrations") {
		t.Fatalf("empty DB CheckSchemaReady err = %v, want missing schema_migrations error", err)
	}

	// 2. 完整版本迁移后通过，并返回与 ExpectedSchemaVersion 一致的版本号。
	if err := RunMigrations(emptyDB); err != nil {
		t.Fatalf("RunMigrations: %v", err)
	}
	expectedVer, err := ExpectedSchemaVersion(emptyDB)
	if err != nil {
		t.Fatalf("ExpectedSchemaVersion: %v", err)
	}
	if expectedVer < 35 {
		t.Fatalf("ExpectedSchemaVersion = %d, want >= 35", expectedVer)
	}
	gotVer, err := CheckSchemaReady(emptyDB)
	if err != nil || gotVer != expectedVer {
		t.Fatalf("CheckSchemaReady on migrated DB = (%d, %v), want (%d, nil)", gotVer, err, expectedVer)
	}

	// 3. 缺最新迁移版本时必须 fail-closed。
	if err := emptyDB.Exec("DELETE FROM schema_migrations WHERE version = ?", expectedVer).Error; err != nil {
		t.Fatalf("delete latest migration row: %v", err)
	}
	if _, err := CheckSchemaReady(emptyDB); err == nil || !strings.Contains(err.Error(), "missing migrations") {
		t.Fatalf("CheckSchemaReady with missing latest version err = %v, want missing migrations error", err)
	}

	// 4. 补回最新迁移但含未知高版本时必须 fail-closed。
	if err := emptyDB.Exec("INSERT INTO schema_migrations (version, name) VALUES (?, ?)", expectedVer, "restored_latest").Error; err != nil {
		t.Fatalf("restore latest migration row: %v", err)
	}
	if err := emptyDB.Exec("INSERT INTO schema_migrations (version, name) VALUES (?, ?)", expectedVer+99, "future_unknown").Error; err != nil {
		t.Fatalf("insert unknown future migration row: %v", err)
	}
	if _, err := CheckSchemaReady(emptyDB); err == nil || !strings.Contains(err.Error(), "unknown migrations") {
		t.Fatalf("CheckSchemaReady with unknown higher version err = %v, want unknown migrations error", err)
	}
}

func TestWorkerRuntimeStorageIdentityRecordRoundTrip(t *testing.T) {
	database := openWorkerRuntimeTablesDB(t)

	// 未登记时必须返回 ErrStorageIdentityNotFound。
	if _, err := LoadStorageIdentityRecord(database, models.StorageKindMail); !errors.Is(err, ErrStorageIdentityNotFound) {
		t.Fatalf("LoadStorageIdentityRecord missing err = %v, want ErrStorageIdentityNotFound", err)
	}

	// 非法空参应拒绝。
	if err := RegisterStorageIdentityRecord(database, "", "abc1234567890def", time.Now()); err == nil {
		t.Fatal("RegisterStorageIdentityRecord with empty kind should fail")
	}
	if err := RegisterStorageIdentityRecord(database, models.StorageKindMail, "  ", time.Now()); err == nil {
		t.Fatal("RegisterStorageIdentityRecord with empty id should fail")
	}

	now := time.Date(2026, 12, 30, 8, 0, 0, 0, time.UTC)
	if err := RegisterStorageIdentityRecord(database, " MAIL ", "  mail-id-0123456789abcdef  ", now); err != nil {
		t.Fatalf("RegisterStorageIdentityRecord mail: %v", err)
	}
	if err := RegisterStorageIdentityRecord(database, models.StorageKindExport, "export-id-fedcba9876543210", now); err != nil {
		t.Fatalf("RegisterStorageIdentityRecord export: %v", err)
	}

	gotMail, err := LoadStorageIdentityRecord(database, models.StorageKindMail)
	if err != nil || gotMail != "mail-id-0123456789abcdef" {
		t.Fatalf("LoadStorageIdentityRecord(mail) = (%q, %v)", gotMail, err)
	}
	gotExport, err := LoadStorageIdentityRecord(database, "EXPORT")
	if err != nil || gotExport != "export-id-fedcba9876543210" {
		t.Fatalf("LoadStorageIdentityRecord(export) = (%q, %v)", gotExport, err)
	}

	// 重复登记同 kind 应更新为新值。
	if err := RegisterStorageIdentityRecord(database, models.StorageKindMail, "mail-id-rotated-99998888", now.Add(time.Minute)); err != nil {
		t.Fatalf("RegisterStorageIdentityRecord update: %v", err)
	}
	gotUpdated, err := LoadStorageIdentityRecord(database, models.StorageKindMail)
	if err != nil || gotUpdated != "mail-id-rotated-99998888" {
		t.Fatalf("LoadStorageIdentityRecord(mail updated) = (%q, %v)", gotUpdated, err)
	}
}

func TestWorkerRuntimeSyncRoleModeEpochAndLeaseReset(t *testing.T) {
	database := openWorkerRuntimeTablesDB(t)
	now := time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)

	// 不支持的职责必须拒绝。
	if _, err := SyncWorkerRoleMode(database, "scheduler", models.WorkerModeExternal, now); err == nil {
		t.Fatal("SyncWorkerRoleMode with unsupported role should fail")
	}

	// 同模式重复同步应保持 config_epoch 不变。
	st1, err := SyncWorkerRoleMode(database, models.WorkerRoleReview, models.WorkerModeLocal, now)
	if err != nil {
		t.Fatalf("SyncWorkerRoleMode local #1: %v", err)
	}
	if st1.Mode != models.WorkerModeLocal || st1.ConfigEpoch != 1 {
		t.Fatalf("st1 = %+v, want mode=local epoch=1", st1)
	}
	st2, err := SyncWorkerRoleMode(database, models.WorkerRoleReview, models.WorkerModeLocal, now.Add(time.Second))
	if err != nil {
		t.Fatalf("SyncWorkerRoleMode local #2: %v", err)
	}
	if st2.ConfigEpoch != 1 {
		t.Fatalf("same-mode sync changed config_epoch to %d, want 1", st2.ConfigEpoch)
	}

	// 先在 local 模式下获取一个角色租约，验证切到 external 时原子递增 config_epoch、清空租约并递增 lease_fence。
	fenceBefore, ok, err := TryAcquireWorkerRoleLease(database, models.WorkerRoleReview, "local-server", models.WorkerModeLocal, 1, 30*time.Second, now)
	if err != nil || !ok {
		t.Fatalf("TryAcquireWorkerRoleLease before switch = (%d, %v, %v), want acquired", fenceBefore, ok, err)
	}

	extState, err := SyncWorkerRoleMode(database, models.WorkerRoleReview, models.WorkerModeExternal, now.Add(2*time.Second))
	if err != nil {
		t.Fatalf("SyncWorkerRoleMode local->external: %v", err)
	}
	if extState.Mode != models.WorkerModeExternal || extState.ConfigEpoch != 2 {
		t.Fatalf("extState = %+v, want mode=external epoch=2", extState)
	}
	if extState.LeaseHolder != "" || extState.LeaseExpiresAt != nil || extState.LeaseFence != fenceBefore+1 {
		t.Fatalf("expected lease cleared & fence incremented on mode switch: holder=%q expires=%v fence=%d (prev=%d)",
			extState.LeaseHolder, extState.LeaseExpiresAt, extState.LeaseFence, fenceBefore)
	}

	// 外部 Worker 持有租约后，若再次以同模式 external 同步应幂等保留 epoch 和租约；
	// 当切回 local 时必须再次递增 config_epoch 并清租约递增 lease_fence。
	extFence, ok, err := TryAcquireWorkerRoleLease(database, models.WorkerRoleReview, "worker-review-1", models.WorkerModeExternal, 2, 30*time.Second, now.Add(3*time.Second))
	if err != nil || !ok {
		t.Fatalf("TryAcquireWorkerRoleLease external = (%d, %v, %v), want acquired", extFence, ok, err)
	}
	sameExt, err := SyncWorkerRoleMode(database, models.WorkerRoleReview, models.WorkerModeExternal, now.Add(4*time.Second))
	if err != nil {
		t.Fatalf("SyncWorkerRoleMode external idempotent: %v", err)
	}
	if sameExt.ConfigEpoch != 2 || sameExt.LeaseHolder != "worker-review-1" || sameExt.LeaseFence != extFence {
		t.Fatalf("idempotent external sync unexpectedly altered state: %+v", sameExt)
	}

	backLocal, err := SyncWorkerRoleMode(database, models.WorkerRoleReview, models.WorkerModeLocal, now.Add(5*time.Second))
	if err != nil {
		t.Fatalf("SyncWorkerRoleMode external->local: %v", err)
	}
	if backLocal.Mode != models.WorkerModeLocal || backLocal.ConfigEpoch != 3 {
		t.Fatalf("backLocal = %+v, want mode=local epoch=3", backLocal)
	}
	if backLocal.LeaseHolder != "" || backLocal.LeaseExpiresAt != nil || backLocal.LeaseFence != extFence+1 {
		t.Fatalf("expected lease cleared & fence incremented on rollback: holder=%q expires=%v fence=%d (prev=%d)",
			backLocal.LeaseHolder, backLocal.LeaseExpiresAt, backLocal.LeaseFence, extFence)
	}
}

func TestWorkerRuntimeVerifyEpochAndLeaseContention(t *testing.T) {
	database := openWorkerRuntimeTablesDB(t)
	now := time.Date(2026, 12, 30, 10, 0, 0, 0, time.UTC)

	state, err := SyncWorkerRoleMode(database, models.WorkerRoleReview, models.WorkerModeExternal, now)
	if err != nil {
		t.Fatalf("SyncWorkerRoleMode: %v", err)
	}
	if state.ConfigEpoch != 2 {
		t.Fatalf("epoch = %d, want 2", state.ConfigEpoch)
	}

	// VerifyWorkerRoleEpoch 校验。
	if ok, err := VerifyWorkerRoleEpoch(database, models.WorkerRoleReview, models.WorkerModeExternal, 2); err != nil || !ok {
		t.Fatalf("VerifyWorkerRoleEpoch matching = (%v, %v), want (true, nil)", ok, err)
	}
	if ok, err := VerifyWorkerRoleEpoch(database, models.WorkerRoleReview, models.WorkerModeLocal, 2); err != nil || ok {
		t.Fatalf("VerifyWorkerRoleEpoch wrong mode = (%v, %v), want (false, nil)", ok, err)
	}
	if ok, err := VerifyWorkerRoleEpoch(database, models.WorkerRoleReview, models.WorkerModeExternal, 1); err != nil || ok {
		t.Fatalf("VerifyWorkerRoleEpoch stale epoch = (%v, %v), want (false, nil)", ok, err)
	}
	if ok, err := VerifyWorkerRoleEpoch(database, "nonexistent", models.WorkerModeExternal, 1); err != nil || ok {
		t.Fatalf("VerifyWorkerRoleEpoch missing role = (%v, %v), want (false, nil)", ok, err)
	}

	// 旧 config_epoch 即使在无租约时也彻底拒领。
	if _, ok, err := TryAcquireWorkerRoleLease(database, models.WorkerRoleReview, "stale-worker", models.WorkerModeExternal, 1, 15*time.Second, now); err != nil || ok {
		t.Fatalf("stale epoch should be rejected, got ok=%v err=%v", ok, err)
	}

	// 节点 A 首次抢租成功。
	fenceA, ok, err := TryAcquireWorkerRoleLease(database, models.WorkerRoleReview, "worker-a", models.WorkerModeExternal, 2, 15*time.Second, now)
	if err != nil || !ok {
		t.Fatalf("worker-a acquire = (%d, %v, %v), want acquired", fenceA, ok, err)
	}

	// 节点 A 续租保持原 fence。
	renewFence, ok, err := TryAcquireWorkerRoleLease(database, models.WorkerRoleReview, "worker-a", models.WorkerModeExternal, 2, 15*time.Second, now.Add(5*time.Second))
	if err != nil || !ok || renewFence != fenceA {
		t.Fatalf("worker-a renew = (%d, %v, %v), want fence=%d acquired=true", renewFence, ok, err, fenceA)
	}

	// 活租约期内，竞争者节点 B 被挡住。
	if _, ok, err := TryAcquireWorkerRoleLease(database, models.WorkerRoleReview, "worker-b", models.WorkerModeExternal, 2, 15*time.Second, now.Add(10*time.Second)); err != nil || ok {
		t.Fatalf("worker-b should be blocked by live lease, got ok=%v err=%v", ok, err)
	}

	// 租约过期后（续租到 now+20s，在 now+21s 过期），竞争者节点 B 成功抢占并递增 fence。
	fenceB, ok, err := TryAcquireWorkerRoleLease(database, models.WorkerRoleReview, "worker-b", models.WorkerModeExternal, 2, 15*time.Second, now.Add(21*time.Second))
	if err != nil || !ok {
		t.Fatalf("worker-b expired takeover = (%d, %v, %v), want acquired", fenceB, ok, err)
	}
	if fenceB != fenceA+1 {
		t.Fatalf("worker-b fence = %d, want %d", fenceB, fenceA+1)
	}

	// 错误 fence 释放不得影响当前持有者 worker-b。
	if err := ReleaseWorkerRoleLease(database, models.WorkerRoleReview, "worker-b", fenceA, now.Add(22*time.Second)); err != nil {
		t.Fatalf("ReleaseWorkerRoleLease wrong fence: %v", err)
	}
	if _, ok, err := TryAcquireWorkerRoleLease(database, models.WorkerRoleReview, "worker-c", models.WorkerModeExternal, 2, 15*time.Second, now.Add(23*time.Second)); err != nil || ok {
		t.Fatalf("wrong-fence release must not unlock worker-b, got ok=%v err=%v", ok, err)
	}

	// 正确 holder+fence 释放后，节点 C 可立即在原 TTL 内抢占并再次递增 fence。
	if err := ReleaseWorkerRoleLease(database, models.WorkerRoleReview, "worker-b", fenceB, now.Add(24*time.Second)); err != nil {
		t.Fatalf("ReleaseWorkerRoleLease valid: %v", err)
	}
	fenceC, ok, err := TryAcquireWorkerRoleLease(database, models.WorkerRoleReview, "worker-c", models.WorkerModeExternal, 2, 15*time.Second, now.Add(25*time.Second))
	if err != nil || !ok || fenceC != fenceB+1 {
		t.Fatalf("worker-c acquire after release = (%d, %v, %v), want fence=%d acquired=true", fenceC, ok, err, fenceB+1)
	}
}

func TestWorkerRuntimeVerifyEpochTxInsideSingleConnSQLiteTransaction(t *testing.T) {
	database := openWorkerRuntimeTablesDB(t)
	now := time.Date(2026, 12, 30, 10, 30, 0, 0, time.UTC)
	extState, err := SyncWorkerRoleMode(database, models.WorkerRoleInbound, models.WorkerModeExternal, now)
	if err != nil {
		t.Fatalf("SyncWorkerRoleMode: %v", err)
	}

	// 单连接 SQLite 事务内直接复核 VerifyWorkerRoleEpochTx 必须无死锁且准确反映同事务视角。
	if err := database.Transaction(func(tx *gorm.DB) error {
		ok, err := VerifyWorkerRoleEpochTx(tx, models.WorkerRoleInbound, models.WorkerModeExternal, extState.ConfigEpoch)
		if err != nil || !ok {
			t.Fatalf("VerifyWorkerRoleEpochTx matching in tx = (%v, %v), want (true, nil)", ok, err)
		}
		ok, err = VerifyWorkerRoleEpochTx(tx, models.WorkerRoleInbound, models.WorkerModeExternal, extState.ConfigEpoch-1)
		if err != nil || ok {
			t.Fatalf("VerifyWorkerRoleEpochTx stale epoch in tx = (%v, %v), want (false, nil)", ok, err)
		}
		ok, err = VerifyWorkerRoleEpochTx(tx, models.WorkerRoleInbound, models.WorkerModeLocal, extState.ConfigEpoch)
		if err != nil || ok {
			t.Fatalf("VerifyWorkerRoleEpochTx wrong mode in tx = (%v, %v), want (false, nil)", ok, err)
		}
		return nil
	}); err != nil {
		t.Fatalf("transaction failed: %v", err)
	}
}

func TestTryAcquireWorkerRoleLeaseRetriesSQLiteBusy(t *testing.T) {
	for _, msg := range []string{"database is locked", "SQLITE_BUSY: locked", "database table is locked"} {
		if !isRetryableSQLiteBusyErr(errors.New(msg)) {
			t.Fatalf("expected %q to be retryable sqlite busy error", msg)
		}
	}
	if isRetryableSQLiteBusyErr(errors.New("constraint failed")) {
		t.Fatal("non-busy error should not be retryable")
	}

	dbPath := filepath.Join(t.TempDir(), "lease_busy.db")
	// 连接 1：将 busy_timeout 设为 1ms，使其在持锁期间立刻触发 SQLITE_BUSY 从而走 Go 层重试逻辑。
	dsn1 := "file:" + filepath.ToSlash(dbPath) + "?_pragma=journal_mode(WAL)&_pragma=busy_timeout(1)"
	db1, err := gorm.Open(sqlite.Open(dsn1), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatalf("open db1: %v", err)
	}
	t.Cleanup(func() { closeGormDB(t, db1) })
	if err := migrateWorkerRuntimeTablesOnly(db1); err != nil {
		t.Fatalf("migrateWorkerRuntimeTablesOnly: %v", err)
	}

	now := time.Date(2026, 12, 30, 11, 0, 0, 0, time.UTC)
	extState, err := SyncWorkerRoleMode(db1, models.WorkerRoleReview, models.WorkerModeExternal, now)
	if err != nil {
		t.Fatalf("SyncWorkerRoleMode: %v", err)
	}

	// 连接 2：开启独立 SQLite 连接并持写锁约 40ms，触发连接 1 的 SQLite 忙锁重试并在锁释放后成功抢租。
	dsn2 := "file:" + filepath.ToSlash(dbPath) + "?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)"
	db2, err := gorm.Open(sqlite.Open(dsn2), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatalf("open db2: %v", err)
	}
	t.Cleanup(func() { closeGormDB(t, db2) })

	sqlDB2, err := db2.DB()
	if err != nil {
		t.Fatalf("unwrap db2: %v", err)
	}
	conn2, err := sqlDB2.Conn(context.Background())
	if err != nil {
		t.Fatalf("db2.Conn: %v", err)
	}
	defer func() { _ = conn2.Close() }()

	if _, err := conn2.ExecContext(context.Background(), "BEGIN IMMEDIATE"); err != nil {
		t.Fatalf("BEGIN IMMEDIATE: %v", err)
	}
	if _, err := conn2.ExecContext(context.Background(), "UPDATE worker_role_states SET updated_at = updated_at WHERE role = 'inbound'"); err != nil {
		t.Fatalf("hold write lock: %v", err)
	}

	releaseDone := make(chan error, 1)
	go func() {
		time.Sleep(40 * time.Millisecond)
		_, commitErr := conn2.ExecContext(context.Background(), "COMMIT")
		releaseDone <- commitErr
	}()

	fence, acquired, err := TryAcquireWorkerRoleLease(db1, models.WorkerRoleReview, "worker-busy-retry", models.WorkerModeExternal, extState.ConfigEpoch, 15*time.Second, now)
	if commitErr := <-releaseDone; commitErr != nil {
		t.Fatalf("commit lock holder: %v", commitErr)
	}
	if err != nil || !acquired || fence <= extState.LeaseFence {
		t.Fatalf("TryAcquireWorkerRoleLease after transient SQLITE_BUSY = (%d, %v, %v), want acquired with fence > %d",
			fence, acquired, err, extState.LeaseFence)
	}
}
