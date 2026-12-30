package serverapp

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/batchreview"
	"jovemail/internal/billing"
	"jovemail/internal/cdk"
	"jovemail/internal/config"
	"jovemail/internal/db"
	"jovemail/internal/domain"
	"jovemail/internal/emaildelivery"
	"jovemail/internal/events"
	"jovemail/internal/exportstore"
	httpapi "jovemail/internal/http"
	"jovemail/internal/jobs"
	"jovemail/internal/localday"
	"jovemail/internal/mailstore"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/ratelimit"
	"jovemail/internal/remotesync"
	"jovemail/internal/secret"
	smtpserver "jovemail/internal/smtp"
	"jovemail/internal/spool"
	"jovemail/internal/webhook"

	"gorm.io/gorm"
)

func RunWithSignals() error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	return Run(ctx)
}

func Run(ctx context.Context) error {
	cfg := config.Load()
	if validationErrs := cfg.Validate(); len(validationErrs) > 0 {
		return fmt.Errorf("invalid configuration: %w", errors.Join(validationErrs...))
	}
	if strings.Contains(cfg.DatabaseURL, "local-dev-only-change-me") {
		slog.Warn("DATABASE_URL contains the compose example password; set POSTGRES_PASSWORD or JOVEMAIL_DATABASE_URL before production use")
	}
	database, err := db.Open(cfg)
	if err != nil {
		return fmt.Errorf("database open failed: %w", err)
	}
	if err := db.AutoMigrate(database); err != nil {
		return fmt.Errorf("database migration failed: %w", err)
	}
	// Q57：禁止自动迁移或静默丢弃旧版会员/订单/CDK 数据；检测到不受支持的旧权益引用时 fail-closed 停止启动。
	if err := db.CheckLegacyEntitlementCompatibility(database); err != nil {
		return fmt.Errorf("legacy entitlement compatibility check failed: %w", err)
	}
	// 单站单 HTTP 进程重启后，旧刷新与导入作业没有可重放的目标清单，保留已有进度并明确结束。
	startupAt := time.Now()
	if err := jobs.CloseInterruptedRefreshes(database, startupAt); err != nil {
		return fmt.Errorf("recover interrupted remote refreshes: %w", err)
	}
	if err := jobs.CloseInterruptedImports(database, startupAt); err != nil {
		return fmt.Errorf("recover interrupted remote imports: %w", err)
	}
	// 导出任务只恢复租约已过期的 claimed/running 记录，绝不在重启时误伤 queued/waiting_worker 排队任务。
	exportRequeueStatus := models.ExportStatusQueued
	if cfg.IsRoleExternal(models.WorkerRoleExport) {
		exportRequeueStatus = models.ExportStatusWaitingWorker
	}
	if _, err := jobs.RecoverExpiredExportJobsWithRequeueStatus(database, startupAt, exportRequeueStatus); err != nil {
		return fmt.Errorf("recover expired export jobs: %w", err)
	}
	quota.SetStorageAddOn(cdk.SumUnexpiredStorageExtra)

	var totalUsers int64
	if err := database.Model(&models.User{}).Count(&totalUsers).Error; err != nil {
		return fmt.Errorf("install status check failed: %w", err)
	}
	var adminCount int64
	if err := database.Model(&models.User{}).Where("role = ? AND enabled = ?", models.UserRoleAdmin, true).Count(&adminCount).Error; err != nil {
		return fmt.Errorf("install status check failed: %w", err)
	}
	if err := cfg.ValidateSessionSecret(adminCount > 0); err != nil {
		return fmt.Errorf("insecure session configuration: %w", err)
	}
	if err := cfg.ValidateSecretEncryptionKey(adminCount > 0); err != nil {
		return fmt.Errorf("insecure credential configuration: %w", err)
	}

	// 启动序：Open DB -> AutoMigrate -> 加载并校验 site_calendar -> 仅在确认后执行日历回填并启动日历依赖作业。
	// 若 site_calendar 记录存在但损坏/不可解析，一律 fail-closed 退出，绝不静默退回 time.Local 或 UTC。
	initialCal, initialCalRow, calErr := db.LoadSiteCalendar(database)
	if calErr != nil && !errors.Is(calErr, db.ErrSiteCalendarNotConfigured) {
		return fmt.Errorf("site business calendar invalid or unreadable: %w", calErr)
	}
	if initialCal == nil {
		if totalUsers > 0 {
			slog.Warn("site business calendar is not configured for existing installation; entering restricted confirmation mode until site owner confirms timezone")
		} else {
			slog.Info("fresh installation detected; calendar-dependent jobs will start after setup confirms business timezone")
		}
	}

	runCtx, stop := context.WithCancel(ctx)
	defer stop()

	hub := events.NewHub()
	resolver := domain.Resolver{DB: database}
	checker := domain.DNSChecker{DB: database, Config: cfg, ProbeRunner: domain.MiekgDNSProbeRunner{}}
	store, storeErr := mailstore.New(cfg.MailStorageRoot)
	if storeErr != nil {
		return fmt.Errorf("mail storage init failed: %w", storeErr)
	}
	exportStore, exportStoreErr := exportstore.New(cfg.ExportStorageRoot)
	if exportStoreErr != nil {
		return fmt.Errorf("export storage init failed: %w", exportStoreErr)
	}
	if err := bootstrapWorkerRuntime(database, cfg, store, exportStore, startupAt); err != nil {
		return err
	}
	healthJob := jobs.NewDomainHealthJobWithStore(database, checker, hub, store)
	healthJob.OnRunProgress = func(run models.DomainCheckRun) {
		if hub == nil || run.ID == 0 {
			return
		}
		rev := run.Revision
		if rev < 1 {
			rev = 1
		}
		hub.PublishTask([]string{"admin:perm:domains", "admin:all"}, events.TaskEvent{
			Side:         "admin",
			RequiredPerm: models.AdminDomains,
			TaskRef:      fmt.Sprintf("admin_domain_check_%d", run.ID),
			Kind:         "domain_check",
			Revision:     rev,
			Status:       mapServerDomainCheckStatus(run),
		})
	}

	var secrets *secret.Cipher
	if strings.TrimSpace(cfg.SecretEncryptionKey) != "" {
		secrets, err = secret.New(cfg.SecretEncryptionKey)
		if err != nil {
			return fmt.Errorf("secret cipher init failed: %w", err)
		}
		secrets.SetRejectLegacyPlaintext(!cfg.DevMode)
	}
	billingOpener := &billing.RuntimeOpener{}
	if secrets != nil {
		billingOpener.Set(secrets)
	}

	var activeCalendar atomic.Pointer[localday.Calendar]
	var calendarServicesMu sync.Mutex
	var calendarServicesStarted bool
	var localSpoolProcessor *spool.Processor
	var localReviewService *batchreview.Service
	startCalendarServices := func(cal *localday.Calendar) error {
		if cal == nil {
			return db.ErrSiteCalendarNotConfigured
		}
		calendarServicesMu.Lock()
		defer calendarServicesMu.Unlock()
		if calendarServicesStarted {
			return nil
		}
		if err := runCtx.Err(); err != nil {
			return err
		}
		if err := db.RunCalendarBackfills(database, cal, time.Now()); err != nil {
			return fmt.Errorf("site calendar backfills failed: %w", err)
		}
		// 所有后台作业与入站处理统一携带已确认站点日历上下文，避免每次事务重复查询 site_calendar。
		calDB := db.WithCalendar(database, cal)
		activeCalendar.Store(cal)
		if !cfg.IsRoleExternal(models.WorkerRoleReview) {
			reviewSvc := batchreview.NewService(batchreview.Service{
				DB:    calDB,
				Grace: cfg.BatchReviewGrace,
				OnTaskUpdated: func(task models.BatchTask) {
					publishLocalBatchReviewTaskEvent(hub, task)
				},
			})
			localReviewService = reviewSvc
			go reviewSvc.Run(runCtx)
		} else {
			slog.Info("local batch review consumer disabled; delegated to external review worker")
		}
		jobs.StartCleanupWithStores(runCtx, calDB, cfg, store, exportStore)
		jobs.StartDomainHealthMonitor(runCtx, healthJob)
		jobs.StartMXAutoRetry(runCtx, checker)
		jobs.StartMXCheckWithCalendar(runCtx, calDB, checker, hub, cal)
		webhook.Start(runCtx, calDB, cfg)
		emaildelivery.Start(runCtx, calDB, nil, httpapi.EmailDeliverySuccessCallback(cfg))
		jobs.StartBillingMaintenance(runCtx, calDB, billingOpener)
		if !cfg.IsRoleExternal(models.WorkerRoleInbound) {
			processor := &spool.Processor{
				DB:                 calDB,
				Store:              store,
				Hub:                hub,
				Calendar:           cal,
				Retention:          cfg.MessageRetention,
				MaxMessageBytes:    cfg.MaxMessageBytes,
				MaxAttachmentBytes: cfg.MaxAttachmentBytes,
				EnqueueWebhook: func(tx *gorm.DB, msg models.Message) error {
					return webhook.EnqueueMessage(db.WithCalendar(tx, cal), cfg, msg)
				},
			}
			localSpoolProcessor = processor
			go processor.Start(runCtx)
		} else {
			slog.Info("local inbound spool consumer disabled; delegated to external inbound worker")
		}
		calendarServicesStarted = true
		slog.Info("site business calendar activated", "business_timezone", cal.Name())
		return nil
	}

	if initialCal != nil {
		if err := startCalendarServices(initialCal); err != nil {
			return err
		}
	}

	var smtpReady atomic.Bool
	smtpServer := smtpserver.Start(runCtx, smtpserver.Service{
		Ready:            &smtpReady,
		Config:           cfg,
		DB:               database,
		Resolver:         resolver,
		Hub:              hub,
		Calendar:         initialCal,
		CalendarProvider: activeCalendar.Load,
		MailStore:        store,
	})
	auditLogger := httpapi.NewAuditLogger(database)
	refreshLocks := remotesync.NewRefreshCoordinator()

	handler := &httpapi.Handler{
		Config:              cfg,
		DB:                  database,
		Resolver:            resolver,
		DNSChecker:          checker,
		APIKeys:             auth.APIKeyService{DB: database, Calendar: initialCal},
		Sessions:            auth.NewSessionService(cfg.SessionSecret, database),
		Hub:                 hub,
		DomainHealth:        healthJob,
		RateLimiter:         ratelimit.New(),
		AuditLogger:         auditLogger,
		MailStore:           store,
		ExportStore:         exportStore,
		BillingOpener:       billingOpener,
		ExportTokens:        auth.NewExportTokenStore(),
		RemoteRefreshLocks:  refreshLocks,
		OnCalendarConfirmed: startCalendarServices,
	}
	if initialCal != nil {
		handler.SetCalendarWithRecord(initialCal, initialCalRow)
	}
	// 未安装时不把带类型的 nil 写进接口；同库安装后由安装流程同时注入两个依赖。
	if secrets != nil {
		handler.Secrets = secrets
	}
	var refreshWorker *jobs.RefreshWorker
	if !cfg.IsRoleExternal(models.WorkerRoleRefresh) {
		refreshWorker = jobs.NewRefreshWorker(jobs.RefreshWorkerConfig{
			DB: database,
			OnProgress: func(job models.RemoteRefreshJob, _ *models.RemoteRefreshLog) {
				if hub == nil || job.OwnerID == 0 {
					return
				}
				rev := job.Revision
				if rev < 1 {
					rev = 1
				}
				hub.PublishTask([]string{fmt.Sprintf("app:user:%d", job.OwnerID)}, events.TaskEvent{
					Side:     "app",
					OwnerID:  job.OwnerID,
					TaskRef:  fmt.Sprintf("app_remote_refresh_%d", job.ID),
					Kind:     "remote_refresh",
					Revision: rev,
					Status:   mapServerRemoteRefreshStatus(job),
				})
			},
			RunnerFactory: func() *remotesync.Runner {
				runner := &remotesync.Runner{
					DB:           database,
					RefreshLocks: refreshLocks,
					StorageGate:  quota.CheckStorageWrite,
				}
				if handler.Secrets != nil {
					if ciph, ok := handler.Secrets.(*secret.Cipher); ok && ciph != nil {
						runner.Secrets = ciph
					}
				}
				if runner.Secrets == nil && secrets != nil {
					runner.Secrets = secrets
				}
				if runner.Secrets == nil && strings.TrimSpace(cfg.SecretEncryptionKey) != "" {
					if ciph, err := secret.New(strings.TrimSpace(cfg.SecretEncryptionKey)); err == nil {
						ciph.SetRejectLegacyPlaintext(!cfg.DevMode)
						runner.Secrets = ciph
					}
				}
				return runner
			},
		})
		handler.RefreshNotify = refreshWorker.Notify
		refreshWorker.Start(runCtx)
	} else {
		slog.Info("local remote refresh consumer disabled; delegated to external refresh worker")
	}

	var exportWorker *jobs.ExportWorker
	if !cfg.IsRoleExternal(models.WorkerRoleExport) {
		exportWorker = jobs.NewExportWorker(jobs.ExportWorkerConfig{
			DB:    database,
			Store: exportStore,
			OnUpdate: func(job models.ExportJob, completionNotif *models.Notification) {
				if hub == nil || job.InitiatorID == 0 {
					return
				}
				rev := job.Revision
				if rev < 1 {
					rev = 1
				}
				taskRef := jobs.FormatExportTaskRef(job.Scope, job.ID)
				status := mapServerExportStatus(job)
				switch job.Scope {
				case models.ExportScopeApp:
					hub.PublishTask([]string{fmt.Sprintf("app:user:%d", job.InitiatorID)}, events.TaskEvent{
						Side:     models.ExportScopeApp,
						OwnerID:  job.InitiatorID,
						TaskRef:  taskRef,
						Kind:     "export",
						Revision: rev,
						Status:   status,
					})
				case models.ExportScopeAdmin:
					// 管理导出仅发起人本人可见：严禁发往 admin:all，避免向其他管理员或 Root 泄露。
					hub.PublishTask([]string{fmt.Sprintf("admin:user:%d", job.InitiatorID)}, events.TaskEvent{
						Side:         models.ExportScopeAdmin,
						OwnerID:      job.InitiatorID,
						RequiredPerm: job.RequiredModule,
						TaskRef:      taskRef,
						Kind:         "export",
						Revision:     rev,
						Status:       status,
					})
				}
				if completionNotif != nil {
					hub.PublishNotification([]string{fmt.Sprintf("user:%d", job.InitiatorID)}, events.NotificationEvent{
						ID:        completionNotif.ID,
						Type:      completionNotif.Type,
						Message:   completionNotif.Message,
						DomainID:  completionNotif.DomainID,
						Read:      completionNotif.Read,
						CreatedAt: completionNotif.CreatedAt.UTC().Format(time.RFC3339),
					})
				}
			},
		})
		handler.ExportNotify = exportWorker.Notify
		exportWorker.Start(runCtx)
	} else {
		slog.Info("local export consumer disabled; delegated to external export worker")
	}

	var eventBridge *events.Bridge
	var externalRecoveryWG sync.WaitGroup
	if cfg.HasAnyExternalWorker() {
		eventBridge = events.NewBridge(database, hub, newServerInstanceID(), time.Second)
		eventBridge.Start(runCtx)

		if cfg.IsRoleExternal(models.WorkerRoleRefresh) || cfg.IsRoleExternal(models.WorkerRoleExport) {
			externalRecoveryWG.Add(1)
			go func() {
				defer externalRecoveryWG.Done()
				runExternalLeaseRecoveryLoop(runCtx, database, cfg, 30*time.Second)
			}()
		}
	}
	server := &http.Server{
		BaseContext: func(net.Listener) context.Context {
			return httpapi.WithSMTPReadiness(context.Background(), smtpReady.Load)
		},
		Addr:              cfg.HTTPAddr,
		Handler:           httpapi.NewRouter(handler),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	listenErr := make(chan error, 1)
	go func() {
		slog.Info("http listening", "addr", cfg.HTTPAddr)
		if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			slog.Error("http server stopped", "error", err)
			listenErr <- err
			stop()
			return
		}
		listenErr <- nil
	}()

	var serveErr error
	listenDone := false
	select {
	case serveErr = <-listenErr:
		listenDone = true
	case <-runCtx.Done():
	}

	// 关停前先取消后台领取上下文，再并行停接 SMTP/HTTP 并排空本地消费者与跨进程事件桥接器。
	stop()

	calendarServicesMu.Lock()
	spoolProc := localSpoolProcessor
	reviewSvc := localReviewService
	calendarServicesMu.Unlock()

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	var shutdowns sync.WaitGroup
	shutdowns.Add(2)
	go func() {
		defer shutdowns.Done()
		if err := smtpServer.Shutdown(shutdownCtx); err != nil {
			slog.Warn("smtp shutdown failed", "error", err)
		}
	}()
	go func() {
		defer shutdowns.Done()
		if err := server.Shutdown(shutdownCtx); err != nil {
			slog.Warn("http shutdown failed", "error", err)
		}
	}()
	if spoolProc != nil {
		shutdowns.Add(1)
		go func() {
			defer shutdowns.Done()
			if err := spoolProc.Drain(shutdownCtx); err != nil {
				slog.Warn("inbound spool processor drain failed", "error", err)
			}
		}()
	}
	if reviewSvc != nil {
		shutdowns.Add(1)
		go func() {
			defer shutdowns.Done()
			if err := reviewSvc.Drain(shutdownCtx); err != nil {
				slog.Warn("batch review service drain failed", "error", err)
			}
		}()
	}
	if refreshWorker != nil {
		shutdowns.Add(1)
		go func() {
			defer shutdowns.Done()
			if err := refreshWorker.Drain(shutdownCtx); err != nil {
				slog.Warn("refresh worker drain failed", "error", err)
			}
		}()
	}
	if exportWorker != nil {
		shutdowns.Add(1)
		go func() {
			defer shutdowns.Done()
			if err := exportWorker.Drain(shutdownCtx); err != nil {
				slog.Warn("export worker drain failed", "error", err)
			}
		}()
	}
	if eventBridge != nil {
		shutdowns.Add(1)
		go func() {
			defer shutdowns.Done()
			if err := eventBridge.Drain(shutdownCtx); err != nil {
				slog.Warn("runtime event bridge drain failed", "error", err)
			}
		}()
	}
	shutdowns.Wait()
	externalRecoveryWG.Wait()

	if !listenDone {
		serveErr = <-listenErr
	}

	auditShutdownCtx, cancelAuditShutdown := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelAuditShutdown()
	if err := auditLogger.Close(auditShutdownCtx); err != nil {
		slog.Warn("audit logger shutdown failed", "error", err)
	}
	return serveErr
}

// mapServerRemoteRefreshStatus 与任务中心投影 mapRemoteRefreshStatus 保持一致，避免终态推送漏报 partial。
func mapServerRemoteRefreshStatus(job models.RemoteRefreshJob) string {
	switch strings.ToLower(strings.TrimSpace(job.Status)) {
	case "pending", "queued":
		return "queued"
	case "waiting_worker":
		return "waiting_worker"
	case "running":
		return "running"
	case "stopped":
		return "stopped"
	case "failed":
		return "failed"
	case "completed":
		if job.Failed > 0 || job.Unknown > 0 {
			return "partial"
		}
		return "completed"
	default:
		return "failed"
	}
}

// mapServerDomainCheckStatus 与任务中心投影 mapDomainCheckStatus 保持一致，用于管理任务流事件状态。
func mapServerDomainCheckStatus(run models.DomainCheckRun) string {
	switch strings.ToLower(strings.TrimSpace(run.Status)) {
	case "pending", "queued":
		return "queued"
	case jobs.DomainCheckStatusRunning:
		return "running"
	case jobs.DomainCheckStatusSuccess, "completed":
		if run.Failed > 0 {
			return "partial"
		}
		return "completed"
	case jobs.DomainCheckStatusCanceled, "stopped":
		return "stopped"
	case jobs.DomainCheckStatusFailed:
		return "failed"
	default:
		return "failed"
	}
}

// mapServerExportStatus 将导出任务内部状态映射为任务中心流事件状态。
func mapServerExportStatus(job models.ExportJob) string {
	switch strings.ToLower(strings.TrimSpace(job.Status)) {
	case models.ExportStatusQueued:
		return "queued"
	case models.ExportStatusWaitingWorker:
		return "waiting_worker"
	case models.ExportStatusClaimed, models.ExportStatusRunning:
		return "running"
	case models.ExportStatusCompleted:
		return "completed"
	case models.ExportStatusStopped:
		return "stopped"
	case models.ExportStatusFailed, models.ExportStatusInterrupted:
		return "failed"
	default:
		return "failed"
	}
}

// bootstrapWorkerRuntime 在唯一 Server 启动期登记私有存储卷身份，
// 并同步 4 类可拆执行职责的模式与配置代次（切换模式时自动递增 config_epoch 并清空旧租约）。
func bootstrapWorkerRuntime(
	database *gorm.DB,
	cfg config.Config,
	store *mailstore.Store,
	exportStore *exportstore.Store,
	now time.Time,
) error {
	if store != nil {
		mailID, err := store.EnsureStorageIdentity()
		if err != nil {
			return fmt.Errorf("ensure mail storage identity failed: %w", err)
		}
		if err := db.RegisterStorageIdentityRecord(database, models.StorageKindMail, mailID, now); err != nil {
			return fmt.Errorf("register mail storage identity failed: %w", err)
		}
	}
	if exportStore != nil {
		exportID, err := exportStore.EnsureStorageIdentity()
		if err != nil {
			return fmt.Errorf("ensure export storage identity failed: %w", err)
		}
		if err := db.RegisterStorageIdentityRecord(database, models.StorageKindExport, exportID, now); err != nil {
			return fmt.Errorf("register export storage identity failed: %w", err)
		}
	}
	for _, role := range models.AllWorkerRoles() {
		if _, err := db.SyncWorkerRoleMode(database, role, cfg.RoleMode(role), now); err != nil {
			return fmt.Errorf("sync worker role %s mode failed: %w", role, err)
		}
	}
	return nil
}

// runExternalLeaseRecoveryLoop 仅对已拆出给独立 Worker 的职责执行周期性失租只恢复（绝不领单执行）。
func runExternalLeaseRecoveryLoop(ctx context.Context, database *gorm.DB, cfg config.Config, interval time.Duration) {
	if interval <= 0 {
		interval = 30 * time.Second
	}
	if ctx.Err() == nil {
		runExternalLeaseRecoveryOnce(ctx, database, cfg, time.Now().UTC())
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			runExternalLeaseRecoveryOnce(ctx, database, cfg, time.Now().UTC())
		}
	}
}

func runExternalLeaseRecoveryOnce(ctx context.Context, database *gorm.DB, cfg config.Config, now time.Time) {
	if database == nil {
		return
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}
	if cfg.IsRoleExternal(models.WorkerRoleRefresh) {
		if _, err := jobs.RecoverExpiredRefreshJobsWithRequeueStatus(ctx, database, now, 0, "waiting_worker"); err != nil && !errors.Is(err, context.Canceled) {
			slog.Warn("external refresh lease recovery failed", "error", err)
		}
	}
	if cfg.IsRoleExternal(models.WorkerRoleExport) {
		if _, err := jobs.RecoverExpiredExportJobsWithRequeueStatus(database, now, models.ExportStatusWaitingWorker); err != nil && !errors.Is(err, context.Canceled) {
			slog.Warn("external export lease recovery failed", "error", err)
		}
	}
}

func publishLocalBatchReviewTaskEvent(hub *events.Hub, task models.BatchTask) {
	if hub == nil || task.OwnerID == 0 || task.ID == 0 {
		return
	}
	var rev int64 = 1
	if r := uint64(task.Revision); r > 0 && r <= math.MaxInt64 {
		rev = int64(r)
	}
	hub.PublishTask([]string{fmt.Sprintf("app:user:%d", task.OwnerID)}, events.TaskEvent{
		Side:     "app",
		OwnerID:  task.OwnerID,
		TaskRef:  fmt.Sprintf("app_batch_review_%d", task.ID),
		Kind:     "batch_review",
		Revision: rev,
		Status:   mapServerBatchReviewStatus(task.Status),
	})
}

func mapServerBatchReviewStatus(rawStatus string) string {
	switch strings.ToLower(strings.TrimSpace(rawStatus)) {
	case "draft":
		return "queued"
	case "running", "checking":
		return "running"
	case "partial":
		return "partial"
	case "stopped":
		return "stopped"
	case "completed":
		return "completed"
	default:
		return "running"
	}
}

func newServerInstanceID() string {
	var raw [4]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return fmt.Sprintf("server-%08x", time.Now().UTC().UnixNano()&0xffffffff)
	}
	return "server-" + hex.EncodeToString(raw[:])
}
