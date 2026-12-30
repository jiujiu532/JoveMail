package workerapp

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"jovemail/internal/batchreview"
	"jovemail/internal/config"
	"jovemail/internal/db"
	"jovemail/internal/events"
	"jovemail/internal/exportkit"
	"jovemail/internal/exportstore"
	"jovemail/internal/localday"
	"jovemail/internal/mailstore"
	"jovemail/internal/models"
	"jovemail/internal/remotesync"
	"jovemail/internal/sitecal"
	"jovemail/internal/version"

	"gorm.io/gorm"
)

type workerTestEnv struct {
	db          *gorm.DB
	dbPath      string
	mailRoot    string
	exportRoot  string
	mailStore   *mailstore.Store
	exportStore *exportstore.Store
	now         time.Time
}

var (
	workerTestTemplateOnce  sync.Once
	workerTestTemplateBytes []byte
	workerTestTemplateErr   error
)

// loadMigratedSQLiteTemplate 仅执行一次完整 AutoMigrate 并落盘检查点生成只读模板字节，
// 供各独立子测试复制到各自临时目录，消除 -race 下重复执行十余次全库 65 表 DDL 的高额耗时。
func loadMigratedSQLiteTemplate() ([]byte, error) {
	workerTestTemplateOnce.Do(func() {
		dir, err := os.MkdirTemp("", "jovemail-workerapp-tpl-*")
		if err != nil {
			workerTestTemplateErr = err
			return
		}
		defer func() { _ = os.RemoveAll(dir) }()

		tplPath := filepath.Join(dir, "template.db")
		database, err := db.Open(config.Config{
			DatabaseDriver: "sqlite",
			DatabaseURL:    tplPath,
		})
		if err != nil {
			workerTestTemplateErr = err
			return
		}
		if err := db.AutoMigrate(database); err != nil {
			_ = closeGormDB(database)
			workerTestTemplateErr = err
			return
		}
		if err := database.Exec("PRAGMA wal_checkpoint(TRUNCATE)").Error; err != nil {
			_ = closeGormDB(database)
			workerTestTemplateErr = err
			return
		}
		if err := closeGormDB(database); err != nil {
			workerTestTemplateErr = err
			return
		}
		data, err := os.ReadFile(tplPath) //nolint:gosec // G304: 路径由 os.MkdirTemp 在测试内生成
		if err != nil {
			workerTestTemplateErr = err
			return
		}
		workerTestTemplateBytes = data
	})
	return workerTestTemplateBytes, workerTestTemplateErr
}

func newWorkerTestEnv(t *testing.T, confirmCalendar bool, registerStorage bool) *workerTestEnv {
	t.Helper()
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "worker_test.db")
	mailRoot := filepath.Join(tmp, "mail")
	exportRoot := filepath.Join(tmp, "exports")
	now := time.Now().UTC().Truncate(time.Second)

	tplBytes, err := loadMigratedSQLiteTemplate()
	if err != nil {
		t.Fatalf("loadMigratedSQLiteTemplate: %v", err)
	}
	if err := os.WriteFile(dbPath, tplBytes, 0o600); err != nil {
		t.Fatalf("write cloned sqlite db: %v", err)
	}

	database, err := db.Open(config.Config{
		DatabaseDriver: "sqlite",
		DatabaseURL:    dbPath,
	})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = closeGormDB(database) })

	if confirmCalendar {
		if _, _, err := sitecal.ConfirmSiteCalendar(database, "Asia/Shanghai", nil, models.SiteCalendarSourceInstall, now); err != nil {
			t.Fatalf("ConfirmSiteCalendar: %v", err)
		}
	}

	mStore, err := mailstore.New(mailRoot)
	if err != nil {
		t.Fatalf("mailstore.New: %v", err)
	}
	eStore, err := exportstore.New(exportRoot)
	if err != nil {
		t.Fatalf("exportstore.New: %v", err)
	}

	if registerStorage {
		mailID, err := mStore.EnsureStorageIdentity()
		if err != nil {
			t.Fatalf("mail EnsureStorageIdentity: %v", err)
		}
		if err := db.RegisterStorageIdentityRecord(database, models.StorageKindMail, mailID, now); err != nil {
			t.Fatalf("RegisterStorageIdentityRecord mail: %v", err)
		}
		exportID, err := eStore.EnsureStorageIdentity()
		if err != nil {
			t.Fatalf("export EnsureStorageIdentity: %v", err)
		}
		if err := db.RegisterStorageIdentityRecord(database, models.StorageKindExport, exportID, now); err != nil {
			t.Fatalf("RegisterStorageIdentityRecord export: %v", err)
		}
	}

	return &workerTestEnv{
		db:          database,
		dbPath:      dbPath,
		mailRoot:    mailRoot,
		exportRoot:  exportRoot,
		mailStore:   mStore,
		exportStore: eStore,
		now:         now,
	}
}

func (e *workerTestEnv) setExternalRoles(t *testing.T, roles ...string) {
	t.Helper()
	for _, role := range roles {
		if _, err := db.SyncWorkerRoleMode(e.db, role, models.WorkerModeExternal, e.now); err != nil {
			t.Fatalf("SyncWorkerRoleMode(%s, external): %v", role, err)
		}
	}
}

func (e *workerTestEnv) baseConfig(roles string) config.Config {
	return config.Config{
		DatabaseDriver:            "sqlite",
		DatabaseURL:               e.dbPath,
		DBMaxOpenConns:            4,
		DBMaxIdleConns:            1,
		MaxMessageBytes:           10 * 1024 * 1024,
		MaxAttachmentBytes:        5 * 1024 * 1024,
		MessageRetention:          24 * time.Hour,
		MailStorageRoot:           e.mailRoot,
		ExportStorageRoot:         e.exportRoot,
		BatchReviewGrace:          time.Minute,
		WorkerRoles:               roles,
		AllowSQLiteExternalWorker: true,
	}
}

func waitUntil(t *testing.T, timeout time.Duration, desc string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		if cond() {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for: %s", desc)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestPrepareFailClosedGates(t *testing.T) {
	t.Run("missing_migrations_and_no_automigrate", func(t *testing.T) {
		tmp := t.TempDir()
		dbPath := filepath.Join(tmp, "empty.db")
		emptyDB, err := db.Open(config.Config{
			DatabaseDriver: "sqlite",
			DatabaseURL:    dbPath,
		})
		if err != nil {
			t.Fatalf("db.Open: %v", err)
		}
		t.Cleanup(func() { _ = closeGormDB(emptyDB) })

		cfg := config.Config{
			DatabaseDriver:            "sqlite",
			DatabaseURL:               dbPath,
			DBMaxOpenConns:            1,
			DBMaxIdleConns:            1,
			ExportStorageRoot:         filepath.Join(tmp, "exports"),
			WorkerRoles:               models.WorkerRoleExport,
			AllowSQLiteExternalWorker: true,
		}
		if _, err := PrepareWithOptions(t.Context(), cfg, Options{Database: emptyDB}); err == nil || !strings.Contains(err.Error(), "schema_migrations") {
			t.Fatalf("expected missing schema_migrations error, got %v", err)
		}
		// 严格核对独立 Worker 绝不暗中执行 AutoMigrate。
		if emptyDB.Migrator().HasTable(&models.WorkerInstance{}) {
			t.Fatal("worker Prepare must never run AutoMigrate")
		}
	})

	t.Run("schema_version_behind_and_ahead", func(t *testing.T) {
		env := newWorkerTestEnv(t, true, true)
		env.setExternalRoles(t, models.WorkerRoleExport)
		cfg := env.baseConfig(models.WorkerRoleExport)

		expectedVer, err := db.ExpectedSchemaVersion(env.db)
		if err != nil {
			t.Fatalf("ExpectedSchemaVersion: %v", err)
		}

		// 缺最新迁移版本 -> fail-closed。
		if err := env.db.Exec("DELETE FROM schema_migrations WHERE version = ?", expectedVer).Error; err != nil {
			t.Fatalf("delete latest migration: %v", err)
		}
		if _, err := PrepareWithOptions(t.Context(), cfg, Options{Database: env.db}); err == nil || !strings.Contains(err.Error(), "missing migrations") {
			t.Fatalf("expected behind schema error, got %v", err)
		}

		// 恢复最新迁移并插入未知未来版本 -> fail-closed。
		if err := env.db.Exec("INSERT INTO schema_migrations (version, name) VALUES (?, ?)", expectedVer, "restored").Error; err != nil {
			t.Fatalf("restore latest migration: %v", err)
		}
		if err := env.db.Exec("INSERT INTO schema_migrations (version, name) VALUES (?, ?)", expectedVer+88, "future_unknown").Error; err != nil {
			t.Fatalf("insert future migration: %v", err)
		}
		if _, err := PrepareWithOptions(t.Context(), cfg, Options{Database: env.db}); err == nil || !strings.Contains(err.Error(), "unknown migrations") {
			t.Fatalf("expected ahead schema error, got %v", err)
		}
	})

	t.Run("role_still_local_rejected", func(t *testing.T) {
		env := newWorkerTestEnv(t, true, true)
		cfg := env.baseConfig(models.WorkerRoleInbound)
		if _, err := PrepareWithOptions(t.Context(), cfg, Options{Database: env.db}); err == nil || !strings.Contains(err.Error(), "local") {
			t.Fatalf("expected local role rejection, got %v", err)
		}
	})

	t.Run("sqlite_in_production_without_allow_flag_rejected", func(t *testing.T) {
		env := newWorkerTestEnv(t, true, true)
		env.setExternalRoles(t, models.WorkerRoleExport)
		cfg := env.baseConfig(models.WorkerRoleExport)
		cfg.AllowSQLiteExternalWorker = false
		cfg.DevMode = false
		if _, err := PrepareWithOptions(t.Context(), cfg, Options{Database: env.db}); err == nil || !strings.Contains(err.Error(), "PostgreSQL") {
			t.Fatalf("expected production SQLite guard error, got %v", err)
		}
	})

	t.Run("storage_identity_missing_and_mismatched", func(t *testing.T) {
		// 1. 数据库未登记存储身份 -> fail-closed。
		envMissing := newWorkerTestEnv(t, true, false)
		envMissing.setExternalRoles(t, models.WorkerRoleInbound, models.WorkerRoleExport)
		if _, err := PrepareWithOptions(t.Context(), envMissing.baseConfig(models.WorkerRoleInbound), Options{Database: envMissing.db}); err == nil || !strings.Contains(err.Error(), "storage identity") {
			t.Fatalf("expected missing mail storage identity error, got %v", err)
		}
		if _, err := PrepareWithOptions(t.Context(), envMissing.baseConfig(models.WorkerRoleExport), Options{Database: envMissing.db}); err == nil || !strings.Contains(err.Error(), "storage identity") {
			t.Fatalf("expected missing export storage identity error, got %v", err)
		}

		// 2. 本地挂载卷与数据库登记身份错配 -> fail-closed。
		envMismatch := newWorkerTestEnv(t, true, true)
		envMismatch.setExternalRoles(t, models.WorkerRoleInbound, models.WorkerRoleExport)

		wrongMailDir := filepath.Join(t.TempDir(), "wrong-mail")
		wrongMailStore, err := mailstore.New(wrongMailDir)
		if err != nil {
			t.Fatalf("mailstore.New wrong: %v", err)
		}
		if _, err := wrongMailStore.EnsureStorageIdentity(); err != nil {
			t.Fatalf("wrongMailStore.EnsureStorageIdentity: %v", err)
		}
		badInboundCfg := envMismatch.baseConfig(models.WorkerRoleInbound)
		badInboundCfg.MailStorageRoot = wrongMailDir
		if _, err := PrepareWithOptions(t.Context(), badInboundCfg, Options{Database: envMismatch.db}); err == nil || !strings.Contains(err.Error(), "mismatch") {
			t.Fatalf("expected mail storage mismatch error, got %v", err)
		}

		wrongExportDir := filepath.Join(t.TempDir(), "wrong-export")
		wrongExportStore, err := exportstore.New(wrongExportDir)
		if err != nil {
			t.Fatalf("exportstore.New wrong: %v", err)
		}
		if _, err := wrongExportStore.EnsureStorageIdentity(); err != nil {
			t.Fatalf("wrongExportStore.EnsureStorageIdentity: %v", err)
		}
		badExportCfg := envMismatch.baseConfig(models.WorkerRoleExport)
		badExportCfg.ExportStorageRoot = wrongExportDir
		if _, err := PrepareWithOptions(t.Context(), badExportCfg, Options{Database: envMismatch.db}); err == nil || !strings.Contains(err.Error(), "mismatch") {
			t.Fatalf("expected export storage mismatch error, got %v", err)
		}
	})

	t.Run("refresh_production_missing_secret_encryption_key_rejected", func(t *testing.T) {
		env := newWorkerTestEnv(t, true, true)
		env.setExternalRoles(t, models.WorkerRoleRefresh)
		cfg := env.baseConfig(models.WorkerRoleRefresh)
		cfg.DevMode = false
		cfg.SecretEncryptionKey = ""
		if _, err := PrepareWithOptions(t.Context(), cfg, Options{Database: env.db}); err == nil || !strings.Contains(err.Error(), "SECRET_ENCRYPTION_KEY") {
			t.Fatalf("expected missing SECRET_ENCRYPTION_KEY error, got %v", err)
		}
	})

	t.Run("inbound_unconfirmed_site_calendar_rejected", func(t *testing.T) {
		env := newWorkerTestEnv(t, false, true)
		env.setExternalRoles(t, models.WorkerRoleInbound, models.WorkerRoleReview, models.WorkerRoleRefresh)

		if _, err := PrepareWithOptions(t.Context(), env.baseConfig(models.WorkerRoleInbound), Options{Database: env.db}); err == nil || !strings.Contains(err.Error(), "calendar") {
			t.Fatalf("expected unconfirmed calendar error for inbound, got %v", err)
		}
		if _, err := PrepareWithOptions(t.Context(), env.baseConfig(models.WorkerRoleReview), Options{Database: env.db}); err == nil || !strings.Contains(err.Error(), "calendar") {
			t.Fatalf("expected unconfirmed calendar error for review, got %v", err)
		}
		refreshCfg := env.baseConfig(models.WorkerRoleRefresh)
		refreshCfg.SecretEncryptionKey = "0123456789abcdef0123456789abcdef"
		if _, err := PrepareWithOptions(t.Context(), refreshCfg, Options{Database: env.db}); err == nil || !strings.Contains(err.Error(), "calendar") {
			t.Fatalf("expected unconfirmed calendar error for refresh, got %v", err)
		}
	})

	t.Run("export_succeeds_without_secret_key_session_or_mail_root", func(t *testing.T) {
		env := newWorkerTestEnv(t, false, true)
		env.setExternalRoles(t, models.WorkerRoleExport)

		// 最小依赖：无 SECRET_ENCRYPTION_KEY、无 SESSION_SECRET、无 INBOX_TOKEN_SECRET、无 HTTP/SMTP、无 MAIL_STORAGE_ROOT。
		cfg := config.Config{
			DatabaseDriver:            "sqlite",
			DatabaseURL:               env.dbPath,
			DBMaxOpenConns:            4,
			DBMaxIdleConns:            1,
			ExportStorageRoot:         env.exportRoot,
			WorkerRoles:               models.WorkerRoleExport,
			AllowSQLiteExternalWorker: true,
			DevMode:                   false,
		}
		rt, err := PrepareWithOptions(t.Context(), cfg, Options{Database: env.db})
		if err != nil {
			t.Fatalf("export worker Prepare should succeed without secrets: %v", err)
		}
		defer func() { _ = rt.Close() }()

		if rt.WorkerID() == "" {
			t.Fatal("expected generated worker ID")
		}
		if rt.ExpectedEpoch(models.WorkerRoleExport) != 2 {
			t.Fatalf("expected export epoch=2, got %d", rt.ExpectedEpoch(models.WorkerRoleExport))
		}
		if !rt.IsRoleEpochValid(models.WorkerRoleExport) {
			t.Fatal("expected export role epoch valid initially")
		}
	})

	t.Run("prepare_opens_and_closes_own_db_connection", func(t *testing.T) {
		env := newWorkerTestEnv(t, false, true)
		env.setExternalRoles(t, models.WorkerRoleExport)
		// 先关闭测试夹具持有的连接，验证 Prepare(ctx, cfg) 能自主打开并由 Close 释放共享 SQLite。
		if err := closeGormDB(env.db); err != nil {
			t.Fatalf("close fixture db: %v", err)
		}

		cfg := config.Config{
			DatabaseDriver:            "sqlite",
			DatabaseURL:               env.dbPath,
			DBMaxOpenConns:            2,
			DBMaxIdleConns:            1,
			ExportStorageRoot:         env.exportRoot,
			WorkerRoles:               models.WorkerRoleExport,
			AllowSQLiteExternalWorker: true,
		}
		rt, err := Prepare(t.Context(), cfg)
		if err != nil {
			t.Fatalf("Prepare(ctx, cfg) failed: %v", err)
		}
		if err := rt.Close(); err != nil {
			t.Fatalf("Runtime.Close failed: %v", err)
		}
		// 幂等二次 Close 应安全无报错。
		if err := rt.Close(); err != nil {
			t.Fatalf("second Runtime.Close failed: %v", err)
		}
	})
}

func TestWorkerEndToEndInboundExportReviewRefreshBridgeRollbackAndShutdown(t *testing.T) {
	env := newWorkerTestEnv(t, true, true)
	env.setExternalRoles(t,
		models.WorkerRoleInbound,
		models.WorkerRoleExport,
		models.WorkerRoleReview,
		models.WorkerRoleRefresh,
	)

	// 1. 准备测试账号、域名、邮箱及已入队测试任务。
	adminInitiator := models.User{
		Email:            "admin-exp@example.test",
		Role:             models.UserRoleAdmin,
		Enabled:          true,
		AdminPermissions: models.AdminPermissions{models.AdminOrders, models.AdminExports},
	}
	if err := env.db.Create(&adminInitiator).Error; err != nil {
		t.Fatalf("create admin initiator: %v", err)
	}
	otherAdmin := models.User{
		Email:            "other-admin@example.test",
		Role:             models.UserRoleAdmin,
		Enabled:          true,
		AdminPermissions: models.AdminPermissions{models.AdminOrders, models.AdminExports},
	}
	if err := env.db.Create(&otherAdmin).Error; err != nil {
		t.Fatalf("create other admin: %v", err)
	}
	owner := models.User{
		Email:   "owner@example.test",
		Role:    models.UserRoleUser,
		Enabled: true,
	}
	if err := env.db.Create(&owner).Error; err != nil {
		t.Fatalf("create owner: %v", err)
	}
	dom := models.Domain{
		Domain:     "example.test",
		Active:     true,
		Mode:       models.DomainModePublic,
		MXVerified: true,
	}
	if err := env.db.Create(&dom).Error; err != nil {
		t.Fatalf("create domain: %v", err)
	}
	box := models.Mailbox{
		OwnerID:   owner.ID,
		DomainID:  dom.ID,
		Email:     "inbox@example.test",
		LocalPart: "inbox",
		Host:      dom.Domain,
	}
	if err := env.db.Create(&box).Error; err != nil {
		t.Fatalf("create mailbox: %v", err)
	}

	// 1a. 入站原信 + spool 项。
	rawEML := "From: sender@outside.test\r\nTo: inbox@example.test\r\nSubject: Worker Inbound Verification\r\n\r\nYour verification code is CODE-7788.\r\n"
	emlKey, err := env.mailStore.StoreEML("msg-t17-inbound-1", []byte(rawEML))
	if err != nil {
		t.Fatalf("StoreEML: %v", err)
	}
	spoolItem := models.InboundSpoolItem{
		MessageID:     "msg-t17-inbound-1",
		Recipient:     box.Email,
		DomainID:      &dom.ID,
		OwnerID:       &owner.ID,
		MailboxID:     &box.ID,
		RawStorageKey: emlKey,
		Status:        models.SpoolStatusPending,
		Retention:     24 * time.Hour,
		MaxAttempts:   3,
	}
	if err := env.db.Create(&spoolItem).Error; err != nil {
		t.Fatalf("create spool item: %v", err)
	}

	// 1b. 管理员导出任务（waiting_worker）+ 真实私有快照。
	exportJob := seedTestAdminExportJob(t, env.db, env.exportStore, adminInitiator.ID, env.now)

	// 1c. 批量核对任务（已有匹配来信，等待 review Worker 选主收尾）。
	reviewBase := batchreview.Service{DB: env.db, Grace: time.Minute}
	reviewStart := env.now.Add(-5 * time.Second)
	reviewTaskID, err := reviewBase.Create(owner.ID, batchreview.CreateInput{
		Name:            "worker-review-e2e",
		Mode:            "quick",
		DurationMinutes: 5,
		Targets:         []batchreview.TargetInput{{Email: box.Email, Expected: "CODE-7788"}},
	}, reviewStart)
	if err != nil {
		t.Fatalf("batchreview.Create: %v", err)
	}
	if err := reviewBase.Start(owner.ID, reviewTaskID, batchreview.StartInput{}, reviewStart); err != nil {
		t.Fatalf("batchreview.Start: %v", err)
	}

	// 1d. 远端刷新持久化任务（waiting_worker）。
	conn := models.RemoteConnection{
		OwnerID:      owner.ID,
		ProviderKind: "gmail_imap",
		Address:      "remote-user@gmail.com",
		AccessMode:   models.RemoteAccessModeSelfBound,
		Status:       "active",
	}
	if err := env.db.Create(&conn).Error; err != nil {
		t.Fatalf("create remote connection: %v", err)
	}
	refreshJob := models.RemoteRefreshJob{
		OwnerID:           owner.ID,
		Family:            models.RemoteFamilyGmail,
		Status:            "waiting_worker",
		Concurrency:       2,
		Total:             1,
		HasPersistedItems: true,
		Revision:          1,
	}
	if err := env.db.Create(&refreshJob).Error; err != nil {
		t.Fatalf("create remote refresh job: %v", err)
	}
	refreshItem := models.RemoteRefreshJobItem{
		JobID:        refreshJob.ID,
		Ordinal:      1,
		ConnectionID: conn.ID,
		Address:      conn.Address,
		State:        models.RemoteRefreshItemNotStarted,
	}
	if err := env.db.Create(&refreshItem).Error; err != nil {
		t.Fatalf("create remote refresh job item: %v", err)
	}

	// 2. 启动 Server 侧 Hub 与 Bridge，订阅各隔离频道验证跨进程桥接与管理导出不串发。
	serverHub := events.NewHub()
	msgCh, unsubMsg := serverHub.Subscribe(box.Email)
	defer unsubMsg()
	initiatorAdminTaskCh, unsubInitAdmin := serverHub.SubscribeTasks([]string{"admin:user:" + uintStr(adminInitiator.ID)})
	defer unsubInitAdmin()
	otherAdminTaskCh, unsubOtherAdmin := serverHub.SubscribeTasks([]string{"admin:user:" + uintStr(otherAdmin.ID), "admin:all"})
	defer unsubOtherAdmin()
	initiatorNotifCh, unsubInitNotif := serverHub.SubscribeNotifications([]string{"user:" + uintStr(adminInitiator.ID)})
	defer unsubInitNotif()
	appOwnerTaskCh, unsubAppOwner := serverHub.SubscribeTasks([]string{"app:user:" + uintStr(owner.ID)})
	defer unsubAppOwner()

	bridge := events.NewBridge(env.db, serverHub, "server-test-main", 25*time.Millisecond)
	bridgeCtx, cancelBridge := context.WithCancel(t.Context())
	defer cancelBridge()
	bridge.Start(bridgeCtx)
	defer func() { _ = bridge.Drain(context.Background()) }()

	// 3. 准备并启动独立 Worker（覆盖全部 4 职责）。
	cfg := env.baseConfig("inbound,export,review,refresh")
	cfg.WorkerID = "worker-e2e-01"
	cfg.SecretEncryptionKey = "0123456789abcdef0123456789abcdef"

	rt, err := PrepareWithOptions(t.Context(), cfg, Options{
		Database:          env.db,
		Clock:             localday.RealClock{},
		HeartbeatInterval: 30 * time.Millisecond,
		DrainTimeout:      5 * time.Second,
		RefreshPoll:       30 * time.Millisecond,
		RefreshRecover:    200 * time.Millisecond,
		ExportPoll:        30 * time.Millisecond,
		ExportRecover:     200 * time.Millisecond,
		ReviewLeaseTTL:    15 * time.Second,
		RefreshSyncFunc: func(_ context.Context, connID uint, _ uint) (remotesync.Result, error) {
			return remotesync.Result{ConnectionID: connID, Status: "active", Imported: 2, Complete: true}, nil
		},
	})
	if err != nil {
		t.Fatalf("PrepareWithOptions: %v", err)
	}
	defer func() { _ = rt.Close() }()

	runCtx, cancelRun := context.WithCancel(t.Context())
	runDone := make(chan error, 1)
	go func() {
		runDone <- rt.Run(runCtx)
	}()

	// 4. 核对 WorkerInstance 注册为 ready 且心跳更新。
	var firstHB time.Time
	waitUntil(t, 3*time.Second, "worker instance ready", func() bool {
		var inst models.WorkerInstance
		if err := env.db.Where("worker_id = ?", "worker-e2e-01").First(&inst).Error; err != nil {
			return false
		}
		if inst.Status != models.WorkerInstanceStatusReady {
			return false
		}
		if inst.AppVersion != version.Version || inst.SchemaVersion <= 0 {
			return false
		}
		var epochs map[string]int64
		if err := json.Unmarshal([]byte(inst.ConfigEpochJSON), &epochs); err != nil || len(epochs) != 4 {
			return false
		}
		firstHB = inst.LastHeartbeatAt
		return true
	})
	waitUntil(t, 2*time.Second, "worker heartbeat advanced", func() bool {
		var inst models.WorkerInstance
		if err := env.db.Where("worker_id = ?", "worker-e2e-01").First(&inst).Error; err != nil {
			return false
		}
		return inst.LastHeartbeatAt.After(firstHB)
	})

	// 5. 核对 inbound 物化并桥接消息事件至 Server Hub。
	waitUntil(t, 4*time.Second, "inbound message materialized", func() bool {
		var count int64
		_ = env.db.Model(&models.Message{}).Where("id = ?", "msg-t17-inbound-1").Count(&count).Error
		return count == 1
	})
	select {
	case ev := <-msgCh:
		if ev.ID != "msg-t17-inbound-1" || ev.Recipient != box.Email {
			t.Fatalf("unexpected bridged inbound message event: %+v", ev)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for bridged inbound message event")
	}

	// 6. 核对 export 完成、成品落盘、admin:user:<id> 任务事件与 EXPORT_COMPLETED 通知事件送达，且绝不泄露至 admin:all / 其他管理员。
	waitUntil(t, 4*time.Second, "export job completed", func() bool {
		var got models.ExportJob
		if err := env.db.First(&got, exportJob.ID).Error; err != nil {
			return false
		}
		return got.Status == models.ExportStatusCompleted && got.FileStatus == models.ExportFileStatusReady
	})

	gotExportCompletedTask := false
	deadline := time.After(3 * time.Second)
	for !gotExportCompletedTask {
		select {
		case ev := <-initiatorAdminTaskCh:
			if ev.Side == models.ExportScopeAdmin && ev.Kind == "export" && ev.Status == "completed" && ev.OwnerID == adminInitiator.ID {
				gotExportCompletedTask = true
			}
		case <-deadline:
			t.Fatal("timed out waiting for bridged admin export completed task event")
		}
	}
	select {
	case leaked := <-otherAdminTaskCh:
		t.Fatalf("admin export task event leaked to other admin or admin:all: %+v", leaked)
	case <-time.After(150 * time.Millisecond):
	}

	select {
	case notifEv := <-initiatorNotifCh:
		if notifEv.Type != "EXPORT_COMPLETED" {
			t.Fatalf("unexpected bridged notification type: %+v", notifEv)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for bridged EXPORT_COMPLETED notification")
	}

	// 7. 核对 review 选主租约获取并完成批量核对轮次（注意入站物化后消息已存在），且 refresh 任务完成并桥接任务事件。
	waitUntil(t, 5*time.Second, "batch review completed by worker", func() bool {
		var task models.BatchTask
		if err := env.db.First(&task, reviewTaskID).Error; err != nil {
			return false
		}
		return task.Status == "completed"
	})
	var reviewRoleState models.WorkerRoleState
	if err := env.db.Where("role = ?", models.WorkerRoleReview).First(&reviewRoleState).Error; err != nil {
		t.Fatalf("load review role state: %v", err)
	}
	if reviewRoleState.LeaseHolder != "worker-e2e-01" {
		t.Fatalf("expected review role lease holder worker-e2e-01, got %q", reviewRoleState.LeaseHolder)
	}
	waitUntil(t, 4*time.Second, "refresh job completed by worker", func() bool {
		var job models.RemoteRefreshJob
		if err := env.db.First(&job, refreshJob.ID).Error; err != nil {
			return false
		}
		return job.Status == "completed" && job.Succeeded == 1
	})

	// 确认 app:user:<ownerID> 收到 batch_review 与 remote_refresh 任务事件。
	seenKinds := map[string]bool{}
	taskDeadline := time.After(3 * time.Second)
	for !seenKinds["batch_review"] || !seenKinds["remote_refresh"] {
		select {
		case ev := <-appOwnerTaskCh:
			seenKinds[ev.Kind] = true
		case <-taskDeadline:
			t.Fatalf("expected bridged batch_review and remote_refresh task events, seen=%+v", seenKinds)
		}
	}

	// 8. 模拟 Server 回退全部职责到 local（递增 config_epoch），验证旧节点立即失效停领新任务。
	for _, role := range models.AllWorkerRoles() {
		if _, err := db.SyncWorkerRoleMode(env.db, role, models.WorkerModeLocal, time.Now().UTC()); err != nil {
			t.Fatalf("SyncWorkerRoleMode(%s, local): %v", role, err)
		}
	}
	waitUntil(t, 3*time.Second, "all role epochs invalidated after rollback", func() bool {
		for _, role := range models.AllWorkerRoles() {
			if rt.IsRoleEpochValid(role) {
				return false
			}
		}
		return true
	})

	// 插入一条新入站 spool、新等待导出任务与新等待刷新任务，旧节点绝不得再领取。
	postRollbackEMLKey, err := env.mailStore.StoreEML("msg-t17-post-rollback", []byte(rawEML))
	if err != nil {
		t.Fatalf("StoreEML post-rollback: %v", err)
	}
	postRollbackSpool := models.InboundSpoolItem{
		MessageID:     "msg-t17-post-rollback",
		Recipient:     box.Email,
		DomainID:      &dom.ID,
		OwnerID:       &owner.ID,
		MailboxID:     &box.ID,
		RawStorageKey: postRollbackEMLKey,
		Status:        models.SpoolStatusPending,
		Retention:     24 * time.Hour,
		MaxAttempts:   3,
	}
	if err := env.db.Create(&postRollbackSpool).Error; err != nil {
		t.Fatalf("create post-rollback spool item: %v", err)
	}
	postRollbackExport := seedTestAdminExportJob(t, env.db, env.exportStore, adminInitiator.ID, time.Now().UTC())
	postRollbackRefresh := models.RemoteRefreshJob{
		OwnerID:           owner.ID,
		Family:            models.RemoteFamilyGmail,
		Status:            "waiting_worker",
		Concurrency:       1,
		Total:             1,
		HasPersistedItems: true,
		Revision:          1,
	}
	if err := env.db.Create(&postRollbackRefresh).Error; err != nil {
		t.Fatalf("create post-rollback refresh job: %v", err)
	}
	if err := env.db.Create(&models.RemoteRefreshJobItem{
		JobID:        postRollbackRefresh.ID,
		Ordinal:      1,
		ConnectionID: conn.ID,
		Address:      conn.Address,
		State:        models.RemoteRefreshItemNotStarted,
	}).Error; err != nil {
		t.Fatalf("create post-rollback refresh item: %v", err)
	}

	if processed, procErr := rt.inboundProcessor.ProcessOne(t.Context()); procErr != nil || processed {
		t.Fatalf("stale inbound processor should skip claiming after rollback, got processed=%v err=%v", processed, procErr)
	}
	time.Sleep(180 * time.Millisecond)

	var checkSpool models.InboundSpoolItem
	if err := env.db.First(&checkSpool, postRollbackSpool.ID).Error; err != nil {
		t.Fatalf("reload post-rollback spool item: %v", err)
	}
	if checkSpool.Status != models.SpoolStatusPending || checkSpool.LockedBy != "" {
		t.Fatalf("stale epoch worker claimed spool item after rollback: status=%q locked_by=%q", checkSpool.Status, checkSpool.LockedBy)
	}

	var checkExport models.ExportJob
	if err := env.db.First(&checkExport, postRollbackExport.ID).Error; err != nil {
		t.Fatalf("reload post-rollback export job: %v", err)
	}
	if checkExport.Status != models.ExportStatusWaitingWorker || checkExport.LeaseOwner != "" {
		t.Fatalf("stale epoch worker claimed export job after rollback: status=%q lease=%q", checkExport.Status, checkExport.LeaseOwner)
	}
	var checkRefresh models.RemoteRefreshJob
	if err := env.db.First(&checkRefresh, postRollbackRefresh.ID).Error; err != nil {
		t.Fatalf("reload post-rollback refresh job: %v", err)
	}
	if checkRefresh.Status != "waiting_worker" || checkRefresh.LeaseOwner != "" {
		t.Fatalf("stale epoch worker claimed refresh job after rollback: status=%q lease=%q", checkRefresh.Status, checkRefresh.LeaseOwner)
	}

	// 9. 优雅停机：取消 ctx 后 WorkerInstance 必须进入 stopped 且写入 stopped_at。
	cancelRun()
	select {
	case err := <-runDone:
		if err != nil {
			t.Fatalf("Runtime.Run returned error on graceful shutdown: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for Runtime.Run graceful shutdown")
	}

	var stoppedInst models.WorkerInstance
	if err := env.db.Where("worker_id = ?", "worker-e2e-01").First(&stoppedInst).Error; err != nil {
		t.Fatalf("reload stopped worker instance: %v", err)
	}
	if stoppedInst.Status != models.WorkerInstanceStatusStopped || stoppedInst.StoppedAt == nil {
		t.Fatalf("expected worker instance stopped with stopped_at, got status=%q stopped_at=%v", stoppedInst.Status, stoppedInst.StoppedAt)
	}
}

func TestWorkerReviewGracefulShutdownReleasesRoleLease(t *testing.T) {
	env := newWorkerTestEnv(t, true, true)
	env.setExternalRoles(t, models.WorkerRoleReview)

	cfg := env.baseConfig(models.WorkerRoleReview)
	cfg.WorkerID = "worker-review-drain-01"
	rt, err := PrepareWithOptions(t.Context(), cfg, Options{
		Database:          env.db,
		HeartbeatInterval: 50 * time.Millisecond,
		DrainTimeout:      5 * time.Second,
		ReviewLeaseTTL:    30 * time.Second,
	})
	if err != nil {
		t.Fatalf("PrepareWithOptions: %v", err)
	}
	defer func() { _ = rt.Close() }()

	runCtx, cancelRun := context.WithCancel(t.Context())
	runDone := make(chan error, 1)
	go func() {
		runDone <- rt.Run(runCtx)
	}()

	waitUntil(t, 3*time.Second, "review worker acquired lease", func() bool {
		var row models.WorkerRoleState
		if err := env.db.Where("role = ?", models.WorkerRoleReview).First(&row).Error; err != nil {
			return false
		}
		return row.LeaseHolder == "worker-review-drain-01"
	})

	cancelRun()
	select {
	case err := <-runDone:
		if err != nil {
			t.Fatalf("Run returned error: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for review worker shutdown")
	}

	var row models.WorkerRoleState
	if err := env.db.Where("role = ?", models.WorkerRoleReview).First(&row).Error; err != nil {
		t.Fatalf("reload review role state: %v", err)
	}
	if row.LeaseHolder != "" || row.LeaseExpiresAt != nil {
		t.Fatalf("expected review lease released on graceful shutdown, got holder=%q expires=%v", row.LeaseHolder, row.LeaseExpiresAt)
	}

	var inst models.WorkerInstance
	if err := env.db.Where("worker_id = ?", "worker-review-drain-01").First(&inst).Error; err != nil {
		t.Fatalf("reload worker instance: %v", err)
	}
	if inst.Status != models.WorkerInstanceStatusStopped || inst.StoppedAt == nil {
		t.Fatalf("expected stopped worker instance, got status=%q stopped_at=%v", inst.Status, inst.StoppedAt)
	}
}

func TestWorkerRollbackFencesAllRolesWithinHeartbeatWindow(t *testing.T) {
	env := newWorkerTestEnv(t, true, true)
	env.setExternalRoles(t,
		models.WorkerRoleInbound,
		models.WorkerRoleRefresh,
		models.WorkerRoleExport,
	)

	adminInitiator := models.User{
		Email:            "hbwin-admin@example.test",
		Role:             models.UserRoleAdmin,
		Enabled:          true,
		AdminPermissions: models.AdminPermissions{models.AdminOrders, models.AdminExports},
	}
	if err := env.db.Create(&adminInitiator).Error; err != nil {
		t.Fatalf("create admin: %v", err)
	}
	owner := models.User{
		Email:   "hbwin-owner@example.test",
		Role:    models.UserRoleUser,
		Enabled: true,
	}
	if err := env.db.Create(&owner).Error; err != nil {
		t.Fatalf("create owner: %v", err)
	}
	dom := models.Domain{
		Domain:     "hbwin.test",
		Active:     true,
		Mode:       models.DomainModePublic,
		MXVerified: true,
	}
	if err := env.db.Create(&dom).Error; err != nil {
		t.Fatalf("create domain: %v", err)
	}
	box := models.Mailbox{
		OwnerID:   owner.ID,
		DomainID:  dom.ID,
		Email:     "box@hbwin.test",
		LocalPart: "box",
		Host:      dom.Domain,
	}
	if err := env.db.Create(&box).Error; err != nil {
		t.Fatalf("create mailbox: %v", err)
	}
	conn := models.RemoteConnection{
		OwnerID:      owner.ID,
		ProviderKind: "gmail_imap",
		Address:      "hbwin@gmail.com",
		AccessMode:   models.RemoteAccessModeSelfBound,
		Status:       "active",
	}
	if err := env.db.Create(&conn).Error; err != nil {
		t.Fatalf("create conn: %v", err)
	}

	rawEML := "From: s@outside.test\r\nTo: box@hbwin.test\r\nSubject: window-test\r\n\r\nbody\r\n"
	emlKey, err := env.mailStore.StoreEML("msg-hbwin-1", []byte(rawEML))
	if err != nil {
		t.Fatalf("StoreEML: %v", err)
	}
	spoolItem := models.InboundSpoolItem{
		MessageID:     "msg-hbwin-1",
		Recipient:     box.Email,
		DomainID:      &dom.ID,
		OwnerID:       &owner.ID,
		MailboxID:     &box.ID,
		RawStorageKey: emlKey,
		Status:        models.SpoolStatusPending,
		Retention:     24 * time.Hour,
		MaxAttempts:   3,
	}
	if err := env.db.Create(&spoolItem).Error; err != nil {
		t.Fatalf("create spool item: %v", err)
	}
	refreshJob := models.RemoteRefreshJob{
		OwnerID:           owner.ID,
		Family:            models.RemoteFamilyGmail,
		Status:            "waiting_worker",
		Concurrency:       1,
		Total:             1,
		HasPersistedItems: true,
		Revision:          1,
	}
	if err := env.db.Create(&refreshJob).Error; err != nil {
		t.Fatalf("create refresh job: %v", err)
	}
	if err := env.db.Create(&models.RemoteRefreshJobItem{
		JobID:        refreshJob.ID,
		Ordinal:      1,
		ConnectionID: conn.ID,
		Address:      conn.Address,
		State:        models.RemoteRefreshItemNotStarted,
	}).Error; err != nil {
		t.Fatalf("create refresh item: %v", err)
	}
	exportJob := seedTestAdminExportJob(t, env.db, env.exportStore, adminInitiator.ID, env.now)

	// 显式使用 10 秒心跳周期且绝不触发任何心跳，模拟回退发生后的 10 秒空窗。
	cfg := env.baseConfig("inbound,refresh,export")
	cfg.WorkerID = "worker-hbwin-claim"
	cfg.SecretEncryptionKey = "0123456789abcdef0123456789abcdef"

	var refreshSyncCalls atomic.Int32
	rt, err := PrepareWithOptions(t.Context(), cfg, Options{
		Database:          env.db,
		Clock:             localday.RealClock{},
		HeartbeatInterval: 10 * time.Second,
		RefreshSyncFunc: func(_ context.Context, connID, _ uint) (remotesync.Result, error) {
			refreshSyncCalls.Add(1)
			return remotesync.Result{ConnectionID: connID, Status: "active", Complete: true}, nil
		},
	})
	if err != nil {
		t.Fatalf("PrepareWithOptions: %v", err)
	}
	defer func() { _ = rt.Close() }()

	// Server 将三项职责回退为 local（推进 config_epoch），不等待心跳即刻尝试领单。
	for _, role := range []string{models.WorkerRoleInbound, models.WorkerRoleRefresh, models.WorkerRoleExport} {
		if _, err := db.SyncWorkerRoleMode(env.db, role, models.WorkerModeLocal, time.Now().UTC()); err != nil {
			t.Fatalf("SyncWorkerRoleMode(%s, local): %v", role, err)
		}
		if !rt.IsRoleEpochValid(role) {
			t.Fatalf("expected in-memory role %s flag still true before heartbeat", role)
		}
	}

	if processed, procErr := rt.inboundProcessor.ProcessOne(t.Context()); procErr != nil || processed {
		t.Fatalf("inbound ProcessOne must be fenced by CheckEpochTx, got (%v, %v)", processed, procErr)
	}
	if rt.IsRoleEpochValid(models.WorkerRoleInbound) {
		t.Fatal("inbound CheckEpochTx failure should synchronize roleEpochValid to false")
	}

	if worked, runErr := rt.refreshWorker.RunOnce(t.Context()); runErr != nil || worked {
		t.Fatalf("refresh RunOnce must be fenced by CheckEpochTx, got (%v, %v)", worked, runErr)
	}
	if refreshSyncCalls.Load() != 0 {
		t.Fatalf("refresh SyncFunc called %d times after rollback, want 0", refreshSyncCalls.Load())
	}
	if rt.IsRoleEpochValid(models.WorkerRoleRefresh) {
		t.Fatal("refresh CheckEpochTx failure should synchronize roleEpochValid to false")
	}

	if worked, expErr := rt.exportWorker.RunOnce(t.Context()); expErr != nil || worked {
		t.Fatalf("export RunOnce must be fenced by CheckEpochTx, got (%v, %v)", worked, expErr)
	}
	if rt.IsRoleEpochValid(models.WorkerRoleExport) {
		t.Fatal("export CheckEpochTx failure should synchronize roleEpochValid to false")
	}

	// 验证全部待执行任务均未被抢领，0 消息物化、0 刷新日志、0 导出成品。
	var gotSpool models.InboundSpoolItem
	if err := env.db.First(&gotSpool, spoolItem.ID).Error; err != nil {
		t.Fatal(err)
	}
	if gotSpool.Status != models.SpoolStatusPending || gotSpool.AttemptCount != 0 || gotSpool.LockedBy != "" {
		t.Fatalf("spool item claimed during heartbeat window: %+v", gotSpool)
	}
	var gotRefresh models.RemoteRefreshJob
	if err := env.db.First(&gotRefresh, refreshJob.ID).Error; err != nil {
		t.Fatal(err)
	}
	if gotRefresh.Status != "waiting_worker" || gotRefresh.LeaseOwner != "" {
		t.Fatalf("refresh job claimed during heartbeat window: %+v", gotRefresh)
	}
	var gotExport models.ExportJob
	if err := env.db.First(&gotExport, exportJob.ID).Error; err != nil {
		t.Fatal(err)
	}
	if gotExport.Status != models.ExportStatusWaitingWorker || gotExport.LeaseOwner != "" || gotExport.ArtifactObjectID != nil {
		t.Fatalf("export job claimed during heartbeat window: %+v", gotExport)
	}

	// 进一步验证在途刷新同步完成写回前发生回退（仍处于 10 秒心跳空窗内）：
	// CheckEpochTx 在 completeDispatchedItem 与 finalizeJob 写事务内原子拒绝旧写提交。
	env.setExternalRoles(t, models.WorkerRoleRefresh)
	midCfg := env.baseConfig(models.WorkerRoleRefresh)
	midCfg.WorkerID = "worker-hbwin-mid-refresh"
	midCfg.SecretEncryptionKey = "0123456789abcdef0123456789abcdef"

	midRT, err := PrepareWithOptions(t.Context(), midCfg, Options{
		Database:          env.db,
		Clock:             localday.RealClock{},
		HeartbeatInterval: 10 * time.Second,
		RefreshSyncFunc: func(_ context.Context, connID, _ uint) (remotesync.Result, error) {
			if _, syncErr := db.SyncWorkerRoleMode(env.db, models.WorkerRoleRefresh, models.WorkerModeLocal, time.Now().UTC()); syncErr != nil {
				t.Errorf("mid-sync rollback failed: %v", syncErr)
			}
			return remotesync.Result{ConnectionID: connID, Status: "active", Complete: true}, nil
		},
	})
	if err != nil {
		t.Fatalf("PrepareWithOptions mid refresh: %v", err)
	}
	defer func() { _ = midRT.Close() }()

	if worked, runErr := midRT.refreshWorker.RunOnce(t.Context()); runErr != nil || !worked {
		t.Fatalf("mid refresh RunOnce expected (true, nil), got (%v, %v)", worked, runErr)
	}
	if midRT.IsRoleEpochValid(models.WorkerRoleRefresh) {
		t.Fatal("expected mid refresh roleEpochValid flipped to false by CheckEpochTx")
	}
	var gotMidRefresh models.RemoteRefreshJob
	if err := env.db.First(&gotMidRefresh, refreshJob.ID).Error; err != nil {
		t.Fatal(err)
	}
	if gotMidRefresh.Status != "running" || gotMidRefresh.Succeeded != 0 || gotMidRefresh.FinishedAt != nil {
		t.Fatalf("mid-flight stale refresh worker committed completion or finalization: %+v", gotMidRefresh)
	}
	var logCount int64
	if err := env.db.Model(&models.RemoteRefreshLog{}).Where("job_id = ?", refreshJob.ID).Count(&logCount).Error; err != nil {
		t.Fatal(err)
	}
	if logCount != 0 {
		t.Fatalf("expected 0 committed refresh logs after mid-flight rollback, got %d", logCount)
	}
}

func TestWorkerHeartbeatStopsRenewingReadyAndExitsWhenAllRolesInvalidated(t *testing.T) {
	t.Run("direct_heartbeat_marks_draining_without_renewing_ready", func(t *testing.T) {
		env := newWorkerTestEnv(t, true, true)
		env.setExternalRoles(t, models.WorkerRoleExport)

		t0 := env.now
		clock := localday.NewFixedClock(t0)
		cfg := env.baseConfig(models.WorkerRoleExport)
		cfg.WorkerID = "worker-hb-draining"

		rt, err := PrepareWithOptions(t.Context(), cfg, Options{
			Database:          env.db,
			Clock:             clock,
			HeartbeatInterval: 10 * time.Second,
		})
		if err != nil {
			t.Fatalf("PrepareWithOptions: %v", err)
		}
		defer func() { _ = rt.Close() }()

		if err := rt.registerInstance(t.Context()); err != nil {
			t.Fatalf("registerInstance: %v", err)
		}
		var before models.WorkerInstance
		if err := env.db.Where("worker_id = ?", cfg.WorkerID).First(&before).Error; err != nil {
			t.Fatal(err)
		}

		// 回退唯一配置的职责至 local，并推进时钟：RefreshHeartbeatOnce 必须停止续写 ready，直接转 draining。
		if _, err := db.SyncWorkerRoleMode(env.db, models.WorkerRoleExport, models.WorkerModeLocal, t0.Add(time.Second)); err != nil {
			t.Fatal(err)
		}
		clock.Set(t0.Add(5 * time.Second))
		if err := rt.RefreshHeartbeatOnce(t.Context()); err != nil {
			t.Fatalf("RefreshHeartbeatOnce: %v", err)
		}

		var after models.WorkerInstance
		if err := env.db.Where("worker_id = ?", cfg.WorkerID).First(&after).Error; err != nil {
			t.Fatal(err)
		}
		if after.Status != models.WorkerInstanceStatusDraining {
			t.Fatalf("expected status=draining when all roles invalidated, got %q", after.Status)
		}
		if !after.LastHeartbeatAt.UTC().Equal(before.LastHeartbeatAt.UTC()) {
			t.Fatalf("ready heartbeat must not advance after all roles invalidated: before=%v after=%v",
				before.LastHeartbeatAt, after.LastHeartbeatAt)
		}
	})

	t.Run("run_auto_drains_and_exits_when_all_roles_invalidated", func(t *testing.T) {
		env := newWorkerTestEnv(t, true, true)
		env.setExternalRoles(t, models.WorkerRoleExport)

		cfg := env.baseConfig(models.WorkerRoleExport)
		cfg.WorkerID = "worker-hb-auto-exit"

		rt, err := PrepareWithOptions(t.Context(), cfg, Options{
			Database:          env.db,
			HeartbeatInterval: 25 * time.Millisecond,
			DrainTimeout:      5 * time.Second,
			ExportPoll:        25 * time.Millisecond,
			ExportRecover:     100 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("PrepareWithOptions: %v", err)
		}
		defer func() { _ = rt.Close() }()

		// 故意不取消外层 runCtx，验证全职责失效后由心跳触发内部 cancel 优雅退出。
		runCtx, cancelRun := context.WithCancel(t.Context())
		defer cancelRun()
		runDone := make(chan error, 1)
		go func() {
			runDone <- rt.Run(runCtx)
		}()

		waitUntil(t, 2*time.Second, "worker registered ready", func() bool {
			var inst models.WorkerInstance
			return env.db.Where("worker_id = ?", cfg.WorkerID).First(&inst).Error == nil &&
				inst.Status == models.WorkerInstanceStatusReady
		})

		if _, err := db.SyncWorkerRoleMode(env.db, models.WorkerRoleExport, models.WorkerModeLocal, time.Now().UTC()); err != nil {
			t.Fatal(err)
		}

		select {
		case runErr := <-runDone:
			if runErr != nil {
				t.Fatalf("Run returned error on auto-exit: %v", runErr)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for worker Run to auto-exit after all role epochs invalidated")
		}

		var stopped models.WorkerInstance
		if err := env.db.Where("worker_id = ?", cfg.WorkerID).First(&stopped).Error; err != nil {
			t.Fatal(err)
		}
		if stopped.Status != models.WorkerInstanceStatusStopped || stopped.StoppedAt == nil {
			t.Fatalf("expected stopped instance after auto-exit, got status=%q stopped_at=%v", stopped.Status, stopped.StoppedAt)
		}
	})

	t.Run("heartbeat_db_error_returns_error_and_does_not_renew_ready", func(t *testing.T) {
		env := newWorkerTestEnv(t, true, true)
		env.setExternalRoles(t, models.WorkerRoleExport)

		t0 := env.now
		clock := localday.NewFixedClock(t0)
		cfg := env.baseConfig(models.WorkerRoleExport)
		cfg.WorkerID = "worker-hb-dberr"

		rt, err := PrepareWithOptions(t.Context(), cfg, Options{
			Database:          env.db,
			Clock:             clock,
			HeartbeatInterval: 10 * time.Second,
		})
		if err != nil {
			t.Fatalf("PrepareWithOptions: %v", err)
		}
		defer func() { _ = rt.Close() }()

		if err := rt.registerInstance(t.Context()); err != nil {
			t.Fatalf("registerInstance: %v", err)
		}
		var before models.WorkerInstance
		if err := env.db.Where("worker_id = ?", cfg.WorkerID).First(&before).Error; err != nil {
			t.Fatal(err)
		}

		// 模拟 worker_role_states 查库异常（删除表触发 SQL 错）：必须返回错误且绝不静默推进 ready 心跳。
		if err := env.db.Exec("DROP TABLE worker_role_states").Error; err != nil {
			t.Fatal(err)
		}
		clock.Set(t0.Add(5 * time.Second))
		if err := rt.RefreshHeartbeatOnce(t.Context()); err == nil {
			t.Fatal("expected RefreshHeartbeatOnce to return error when epoch DB query fails")
		}

		var after models.WorkerInstance
		if err := env.db.Where("worker_id = ?", cfg.WorkerID).First(&after).Error; err != nil {
			t.Fatal(err)
		}
		if !after.LastHeartbeatAt.UTC().Equal(before.LastHeartbeatAt.UTC()) {
			t.Fatalf("ready heartbeat must not renew on DB verification error: before=%v after=%v",
				before.LastHeartbeatAt, after.LastHeartbeatAt)
		}
	})
}

func seedTestAdminExportJob(t *testing.T, database *gorm.DB, store *exportstore.Store, initiatorID uint, acceptedAt time.Time) models.ExportJob {
	t.Helper()
	cols := []exportkit.ColumnDef{
		{Key: "order_no", Header: "订单号"},
		{Key: "amount", Header: "金额"},
	}
	tmp, err := store.CreateTemp(exportstore.PurposeSnapshots)
	if err != nil {
		t.Fatalf("CreateTemp: %v", err)
	}
	sw, err := exportkit.NewChunkedSnapshotWriter(tmp, models.ExportResourceAdminOrders, cols, 100)
	if err != nil {
		_ = tmp.Abort()
		t.Fatalf("NewChunkedSnapshotWriter: %v", err)
	}
	if err := sw.WriteRow([]exportkit.Cell{
		exportkit.StringCell("ORD-20261230-001"),
		exportkit.StringCell("19.90"),
	}); err != nil {
		_ = tmp.Abort()
		t.Fatalf("WriteRow: %v", err)
	}
	manifest, err := sw.Close()
	if err != nil {
		_ = tmp.Abort()
		t.Fatalf("sw.Close: %v", err)
	}
	snapKey, err := store.NewKey(exportstore.PurposeSnapshots, ".snap")
	if err != nil {
		_ = tmp.Abort()
		t.Fatalf("NewKey: %v", err)
	}
	sizeBytes, shaHex, err := store.CommitTemp(tmp, snapKey)
	if err != nil {
		t.Fatalf("CommitTemp: %v", err)
	}
	manifestBytes, err := json.Marshal(manifest)
	if err != nil {
		t.Fatalf("marshal manifest: %v", err)
	}
	colsBytes, err := json.Marshal(cols)
	if err != nil {
		t.Fatalf("marshal cols: %v", err)
	}

	snapObj := models.ExportObject{
		ObjectKey:    snapKey,
		Purpose:      models.ExportObjectPurposeSnapshot,
		WriteGen:     1,
		SizeBytes:    sizeBytes,
		SHA256:       shaHex,
		ChunkCount:   len(manifest.Chunks),
		ManifestJSON: string(manifestBytes),
		State:        models.ExportObjectStateActive,
		CreatedAt:    acceptedAt,
		UpdatedAt:    acceptedAt,
	}
	if err := database.Create(&snapObj).Error; err != nil {
		t.Fatalf("create snapObj: %v", err)
	}
	snapID := snapObj.ID
	reqID := "req-" + randomHex4() + randomHex4()
	job := models.ExportJob{
		Scope:              models.ExportScopeAdmin,
		InitiatorID:        initiatorID,
		Dataset:            models.ExportResourceAdminOrders,
		RequiredModule:     models.AdminOrders,
		RequestID:          reqID,
		RequestFingerprint: "fp-" + reqID,
		AcceptedAt:         acceptedAt,
		QueuedAt:           acceptedAt,
		ScopeMode:          models.ExportScopeModeMatching,
		Format:             models.ExportFormatCSV,
		ProjectionVersion:  1,
		ColumnsJSON:        string(colsBytes),
		RowCount:           manifest.TotalRows,
		AuthScopeKind:      models.ExportAuthScopeModule,
		Status:             models.ExportStatusWaitingWorker,
		SnapshotObjectID:   &snapID,
		FileStatus:         models.ExportFileStatusNone,
		Revision:           1,
		CreatedAt:          acceptedAt,
		UpdatedAt:          acceptedAt,
	}
	if err := database.Create(&job).Error; err != nil {
		t.Fatalf("create export job: %v", err)
	}
	if err := database.Model(&models.ExportObject{}).Where("id = ?", snapObj.ID).Update("job_id", job.ID).Error; err != nil {
		t.Fatalf("bind snapObj job_id: %v", err)
	}
	return job
}

func uintStr(v uint) string {
	return strconv.FormatUint(uint64(v), 10)
}
