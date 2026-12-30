// Package workerapp 实现 T17 可选独立 Worker 进程运行时：
// 严格 fail-closed 核验迁移版本、Q57 旧权益兼容、职责外部模式与代次、站点业务日历、
// 存储卷身份及写权限，不执行 AutoMigrate 或单站启动收尾，仅按配置职责消费任务并通过共享表桥接事件。
package workerapp

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"os"
	"os/signal"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"jovemail/internal/batchreview"
	"jovemail/internal/cdk"
	"jovemail/internal/config"
	"jovemail/internal/db"
	"jovemail/internal/events"
	"jovemail/internal/exportstore"
	"jovemail/internal/jobs"
	"jovemail/internal/localday"
	"jovemail/internal/mailstore"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/remotesync"
	"jovemail/internal/secret"
	"jovemail/internal/sitecal"
	"jovemail/internal/spool"
	"jovemail/internal/version"
	"jovemail/internal/webhook"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	defaultHeartbeatInterval = 10 * time.Second
	defaultDrainTimeout      = 15 * time.Second
	instanceStatusTimeout    = 5 * time.Second
)

// Options 提供可选依赖注入，便于单测注入数据库连接、可控时钟与短周期轮询参数。
type Options struct {
	Database          *gorm.DB
	Clock             localday.Clock
	HeartbeatInterval time.Duration
	DrainTimeout      time.Duration
	RefreshSyncFunc   jobs.RefreshSyncFunc
	RefreshPoll       time.Duration
	RefreshRecover    time.Duration
	ExportPoll        time.Duration
	ExportRecover     time.Duration
	ReviewLeaseTTL    time.Duration
}

// Runtime 封装已完成 fail-closed 就绪校验的独立 Worker 运行时。
type Runtime struct {
	db                *gorm.DB
	ownsDB            bool
	clock             localday.Clock
	heartbeatInterval time.Duration
	drainTimeout      time.Duration

	workerID        string
	hostname        string
	appVersion      string
	schemaVersion   int64
	roles           []string
	expectedEpochs  map[string]int64
	configEpochJSON string
	roleEpochValid  map[string]*atomic.Bool

	calendar         *localday.Calendar
	inboundProcessor *spool.Processor
	refreshWorker    *jobs.RefreshWorker
	reviewService    *batchreview.Service
	exportWorker     *jobs.ExportWorker

	started   atomic.Bool
	runMu     sync.Mutex
	runCancel context.CancelFunc
	closeOnce sync.Once
}

// RunWithSignals 读取环境配置并监听 SIGINT/SIGTERM 运行独立 Worker。
func RunWithSignals() error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	return Run(ctx, config.Load())
}

// Run 执行独立 Worker 的就绪检查、启动运行与优雅停机闭环。
func Run(ctx context.Context, cfg config.Config) error {
	rt, err := Prepare(ctx, cfg)
	if err != nil {
		return err
	}
	defer func() {
		if closeErr := rt.Close(); closeErr != nil {
			slog.Warn("worker runtime close failed", "worker_id", rt.workerID, "error", closeErr)
		}
	}()
	return rt.Run(ctx)
}

// Prepare 按严格 fail-closed 顺序核验配置、数据库版本、职责模式/代次与最小外部依赖，构建可运行的 Worker 运行时。
func Prepare(ctx context.Context, cfg config.Config) (*Runtime, error) {
	return PrepareWithOptions(ctx, cfg, Options{})
}

// PrepareWithOptions 与 Prepare 等价，并支持通过 Options 注入测试用数据库、时钟与周期参数。
func PrepareWithOptions(ctx context.Context, cfg config.Config, opts Options) (*Runtime, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	// 1. 独立 Worker 最小依赖配置校验（绝不要求 HTTP_ADDR/SMTP_ADDR/SESSION_SECRET/INBOX_TOKEN_SECRET）。
	if validationErrs := cfg.ValidateWorker(); len(validationErrs) > 0 {
		return nil, fmt.Errorf("invalid worker configuration: %w", errors.Join(validationErrs...))
	}
	roles, err := cfg.ParseWorkerRoles()
	if err != nil {
		return nil, fmt.Errorf("parse WORKER_ROLES failed: %w", err)
	}
	roleSet := make(map[string]bool, len(roles))
	for _, role := range roles {
		roleSet[role] = true
	}

	// 2. 打开共享数据库（独立 Worker 绝不执行 AutoMigrate 或单站启动收尾）。
	database := opts.Database
	ownsDB := false
	if database == nil {
		database, err = db.Open(cfg)
		if err != nil {
			return nil, fmt.Errorf("database open failed: %w", err)
		}
		ownsDB = true
	}
	cleanupOnErr := func() {
		if ownsDB {
			_ = closeGormDB(database)
		}
	}

	// 3. 严格只读核对数据库迁移版本与当前二进制一致（缺迁移或库版本超前均 fail-closed）。
	schemaVer, err := db.CheckSchemaReady(database)
	if err != nil {
		cleanupOnErr()
		return nil, fmt.Errorf("database schema readiness check failed: %w", err)
	}

	// 4. Q57 旧权益兼容性 fail-closed 门禁。
	if err := db.CheckLegacyEntitlementCompatibility(database); err != nil {
		cleanupOnErr()
		return nil, fmt.Errorf("legacy entitlement compatibility check failed: %w", err)
	}

	// 5. 逐一核验所配置的职责在库中均已切为 external，并记录预期 config_epoch。
	roleStates, err := db.LoadWorkerRoleStates(database)
	if err != nil {
		cleanupOnErr()
		return nil, fmt.Errorf("load worker role states failed: %w", err)
	}
	expectedEpochs := make(map[string]int64, len(roles))
	roleEpochValid := make(map[string]*atomic.Bool, len(roles))
	for _, role := range roles {
		state, ok := roleStates[role]
		if !ok {
			cleanupOnErr()
			return nil, fmt.Errorf("worker role %q state missing in database: %w", role, db.ErrWorkerRoleStateNotFound)
		}
		if state.Mode != models.WorkerModeExternal {
			cleanupOnErr()
			return nil, fmt.Errorf("worker role %q mode is %q in database; must be %q before starting standalone worker", role, state.Mode, models.WorkerModeExternal)
		}
		if state.ConfigEpoch <= 0 {
			cleanupOnErr()
			return nil, fmt.Errorf("worker role %q has invalid config_epoch %d", role, state.ConfigEpoch)
		}
		expectedEpochs[role] = state.ConfigEpoch
		valid := &atomic.Bool{}
		valid.Store(true)
		roleEpochValid[role] = valid
	}

	// 6. 按职责执行最小外部依赖 fail-closed 检查。
	var cal *localday.Calendar
	if roleSet[models.WorkerRoleInbound] || roleSet[models.WorkerRoleRefresh] || roleSet[models.WorkerRoleReview] {
		cal, _, err = sitecal.LoadSiteCalendar(database)
		if err != nil {
			cleanupOnErr()
			if errors.Is(err, sitecal.ErrNotConfigured) {
				return nil, fmt.Errorf("site business calendar is not configured; confirm site timezone before starting worker: %w", err)
			}
			return nil, fmt.Errorf("site business calendar is invalid or unreadable: %w", err)
		}
	}

	var mailStore *mailstore.Store
	if roleSet[models.WorkerRoleInbound] {
		mailStore, err = mailstore.New(cfg.MailStorageRoot)
		if err != nil {
			cleanupOnErr()
			return nil, fmt.Errorf("mail storage init failed: %w", err)
		}
		expectedMailID, idErr := db.LoadStorageIdentityRecord(database, models.StorageKindMail)
		if idErr != nil {
			cleanupOnErr()
			return nil, fmt.Errorf("load mail storage identity failed: %w", idErr)
		}
		if err := mailStore.VerifyStorageIdentity(expectedMailID); err != nil {
			cleanupOnErr()
			return nil, fmt.Errorf("mail storage identity verification failed: %w", err)
		}
		if err := mailStore.ProbeWritable(); err != nil {
			cleanupOnErr()
			return nil, fmt.Errorf("mail storage write probe failed: %w", err)
		}
	}

	var secrets *secret.Cipher
	if roleSet[models.WorkerRoleRefresh] {
		secretKey := strings.TrimSpace(cfg.SecretEncryptionKey)
		if secretKey == "" && !cfg.DevMode {
			cleanupOnErr()
			return nil, errors.New("SECRET_ENCRYPTION_KEY is required for refresh worker in production")
		}
		if secretKey != "" {
			secrets, err = secret.New(secretKey)
			if err != nil {
				cleanupOnErr()
				return nil, fmt.Errorf("secret cipher init failed: %w", err)
			}
			secrets.SetRejectLegacyPlaintext(!cfg.DevMode)
		}
		// 刷新同步落库涉及存储额度复核，必须挂载用户 CDK 未到期存储加油包统计。
		quota.SetStorageAddOn(cdk.SumUnexpiredStorageExtra)
	}

	var exportStore *exportstore.Store
	if roleSet[models.WorkerRoleExport] {
		exportStore, err = exportstore.New(cfg.ExportStorageRoot)
		if err != nil {
			cleanupOnErr()
			return nil, fmt.Errorf("export storage init failed: %w", err)
		}
		expectedExportID, idErr := db.LoadStorageIdentityRecord(database, models.StorageKindExport)
		if idErr != nil {
			cleanupOnErr()
			return nil, fmt.Errorf("load export storage identity failed: %w", idErr)
		}
		if err := exportStore.VerifyStorageIdentity(expectedExportID); err != nil {
			cleanupOnErr()
			return nil, fmt.Errorf("export storage identity verification failed: %w", err)
		}
		if err := exportStore.ProbeWritable(); err != nil {
			cleanupOnErr()
			return nil, fmt.Errorf("export storage write probe failed: %w", err)
		}
	}

	// 7. 组装节点身份元数据与各职责执行器。
	hostname, _ := os.Hostname()
	hostname = strings.TrimSpace(hostname)
	if hostname == "" {
		hostname = "worker"
	}
	if len(hostname) > 255 {
		hostname = hostname[:255]
	}

	workerID := strings.TrimSpace(cfg.WorkerID)
	if workerID == "" {
		workerID = hostname + "-" + randomHex4()
	}
	if len(workerID) > 128 {
		workerID = workerID[:128]
	}

	epochJSONBytes, err := json.Marshal(expectedEpochs)
	if err != nil {
		cleanupOnErr()
		return nil, fmt.Errorf("marshal worker config epochs failed: %w", err)
	}

	clock := opts.Clock
	if clock == nil {
		clock = localday.RealClock{}
	}
	heartbeatInterval := opts.HeartbeatInterval
	if heartbeatInterval <= 0 {
		heartbeatInterval = defaultHeartbeatInterval
	}
	drainTimeout := opts.DrainTimeout
	if drainTimeout <= 0 {
		drainTimeout = defaultDrainTimeout
	}

	rt := &Runtime{
		db:                database,
		ownsDB:            ownsDB,
		clock:             clock,
		heartbeatInterval: heartbeatInterval,
		drainTimeout:      drainTimeout,
		workerID:          workerID,
		hostname:          hostname,
		appVersion:        version.Version,
		schemaVersion:     db.SafeUint64ToInt64(schemaVer),
		roles:             slices.Clone(roles),
		expectedEpochs:    expectedEpochs,
		configEpochJSON:   string(epochJSONBytes),
		roleEpochValid:    roleEpochValid,
		calendar:          cal,
	}

	calDB := database
	if cal != nil {
		calDB = db.WithCalendar(database, cal)
	}

	if roleSet[models.WorkerRoleInbound] {
		rt.inboundProcessor = &spool.Processor{
			DB:                 calDB,
			Store:              mailStore,
			Hub:                nil,
			Calendar:           cal,
			Retention:          cfg.MessageRetention,
			MaxMessageBytes:    cfg.MaxMessageBytes,
			MaxAttachmentBytes: cfg.MaxAttachmentBytes,
			WorkerID:           workerID,
			CheckEpoch:         rt.epochChecker(models.WorkerRoleInbound),
			CheckEpochTx:       rt.epochCheckerTx(models.WorkerRoleInbound),
			EnqueueWebhook: func(tx *gorm.DB, msg models.Message) error {
				return webhook.EnqueueMessage(db.WithCalendar(tx, cal), cfg, msg)
			},
			OnMessage: func(recipient string, ev events.MessageEvent) {
				if pubErr := events.PublishExternalMessage(database, workerID, recipient, ev); pubErr != nil {
					slog.Warn("publish external inbound message event failed", "worker_id", workerID, "error", pubErr)
				}
			},
		}
	}

	if roleSet[models.WorkerRoleRefresh] {
		refreshLocks := remotesync.NewRefreshCoordinator()
		rt.refreshWorker = jobs.NewRefreshWorker(jobs.RefreshWorkerConfig{
			DB:                calDB,
			InstanceID:        workerID,
			PollInterval:      opts.RefreshPoll,
			RecoverInterval:   opts.RefreshRecover,
			WaitingWorkerMode: true,
			CheckEpoch:        rt.epochChecker(models.WorkerRoleRefresh),
			CheckEpochTx:      rt.epochCheckerTx(models.WorkerRoleRefresh),
			SyncFunc:          opts.RefreshSyncFunc,
			RunnerFactory: func() *remotesync.Runner {
				return &remotesync.Runner{
					DB:           calDB,
					Secrets:      secrets,
					RefreshLocks: refreshLocks,
					StorageGate:  quota.CheckStorageWrite,
				}
			},
			OnProgress: func(job models.RemoteRefreshJob, _ *models.RemoteRefreshLog) {
				if job.OwnerID == 0 || job.ID == 0 {
					return
				}
				rev := job.Revision
				if rev < 1 {
					rev = 1
				}
				if pubErr := events.PublishExternalTask(database, workerID, []string{fmt.Sprintf("app:user:%d", job.OwnerID)}, events.TaskEvent{
					Side:     "app",
					OwnerID:  job.OwnerID,
					TaskRef:  fmt.Sprintf("app_remote_refresh_%d", job.ID),
					Kind:     "remote_refresh",
					Revision: rev,
					Status:   mapWorkerRemoteRefreshStatus(job),
				}); pubErr != nil {
					slog.Warn("publish external refresh task event failed", "worker_id", workerID, "job_id", job.ID, "error", pubErr)
				}
			},
		})
	}

	if roleSet[models.WorkerRoleReview] {
		rt.reviewService = batchreview.NewService(batchreview.Service{
			DB:           calDB,
			Grace:        cfg.BatchReviewGrace,
			InstanceID:   workerID,
			RoleMode:     models.WorkerModeExternal,
			RoleEpoch:    expectedEpochs[models.WorkerRoleReview],
			UseRoleLease: true,
			LeaseTTL:     opts.ReviewLeaseTTL,
			OnTaskUpdated: func(task models.BatchTask) {
				if task.OwnerID == 0 || task.ID == 0 {
					return
				}
				var rev int64 = 1
				if r := uint64(task.Revision); r > 0 && r <= math.MaxInt64 {
					rev = int64(r)
				}
				if pubErr := events.PublishExternalTask(database, workerID, []string{fmt.Sprintf("app:user:%d", task.OwnerID)}, events.TaskEvent{
					Side:     "app",
					OwnerID:  task.OwnerID,
					TaskRef:  fmt.Sprintf("app_batch_review_%d", task.ID),
					Kind:     "batch_review",
					Revision: rev,
					Status:   mapWorkerBatchReviewStatus(task.Status),
				}); pubErr != nil {
					slog.Warn("publish external batch review task event failed", "worker_id", workerID, "task_id", task.ID, "error", pubErr)
				}
			},
		})
	}

	if roleSet[models.WorkerRoleExport] {
		rt.exportWorker = jobs.NewExportWorker(jobs.ExportWorkerConfig{
			DB:                database,
			Store:             exportStore,
			Clock:             clock,
			WorkerID:          workerID,
			PollInterval:      opts.ExportPoll,
			RecoverInterval:   opts.ExportRecover,
			WaitingWorkerMode: true,
			CheckEpoch:        rt.epochChecker(models.WorkerRoleExport),
			CheckEpochTx:      rt.epochCheckerTx(models.WorkerRoleExport),
			OnUpdate: func(job models.ExportJob, completionNotif *models.Notification) {
				if job.InitiatorID == 0 || job.ID == 0 {
					return
				}
				rev := job.Revision
				if rev < 1 {
					rev = 1
				}
				taskRef := jobs.FormatExportTaskRef(job.Scope, job.ID)
				status := mapWorkerExportStatus(job)
				switch job.Scope {
				case models.ExportScopeApp:
					if pubErr := events.PublishExternalTask(database, workerID, []string{fmt.Sprintf("app:user:%d", job.InitiatorID)}, events.TaskEvent{
						Side:     models.ExportScopeApp,
						OwnerID:  job.InitiatorID,
						TaskRef:  taskRef,
						Kind:     "export",
						Revision: rev,
						Status:   status,
					}); pubErr != nil {
						slog.Warn("publish external app export task event failed", "worker_id", workerID, "job_id", job.ID, "error", pubErr)
					}
				case models.ExportScopeAdmin:
					// 管理导出仅发起人本人可见：严禁发往 admin:all，避免向其他管理员或 Root 泄露。
					if pubErr := events.PublishExternalTask(database, workerID, []string{fmt.Sprintf("admin:user:%d", job.InitiatorID)}, events.TaskEvent{
						Side:         models.ExportScopeAdmin,
						OwnerID:      job.InitiatorID,
						RequiredPerm: job.RequiredModule,
						TaskRef:      taskRef,
						Kind:         "export",
						Revision:     rev,
						Status:       status,
					}); pubErr != nil {
						slog.Warn("publish external admin export task event failed", "worker_id", workerID, "job_id", job.ID, "error", pubErr)
					}
				}
				if completionNotif != nil {
					if pubErr := events.PublishExternalNotification(database, workerID, []string{fmt.Sprintf("user:%d", job.InitiatorID)}, events.NotificationEvent{
						ID:        completionNotif.ID,
						Type:      completionNotif.Type,
						Message:   completionNotif.Message,
						DomainID:  completionNotif.DomainID,
						Read:      completionNotif.Read,
						CreatedAt: completionNotif.CreatedAt.UTC().Format(time.RFC3339),
					}); pubErr != nil {
						slog.Warn("publish external export notification event failed", "worker_id", workerID, "job_id", job.ID, "error", pubErr)
					}
				}
			},
		})
	}

	return rt, nil
}

// WorkerID 返回当前独立 Worker 实例的唯一标识。
func (r *Runtime) WorkerID() string {
	if r == nil {
		return ""
	}
	return r.workerID
}

// Roles 返回当前独立 Worker 已启用的职责列表副本。
func (r *Runtime) Roles() []string {
	if r == nil {
		return nil
	}
	return slices.Clone(r.roles)
}

// ExpectedEpoch 返回某职责启动时记录的配置代次。
func (r *Runtime) ExpectedEpoch(role string) int64 {
	if r == nil {
		return 0
	}
	return r.expectedEpochs[strings.ToLower(strings.TrimSpace(role))]
}

// IsRoleEpochValid 返回某职责的配置代次原子有效标志。
func (r *Runtime) IsRoleEpochValid(role string) bool {
	if r == nil {
		return false
	}
	flag := r.roleEpochValid[strings.ToLower(strings.TrimSpace(role))]
	return flag != nil && flag.Load()
}

func (r *Runtime) epochChecker(role string) func() bool {
	flag := r.roleEpochValid[role]
	return func() bool {
		return flag != nil && flag.Load()
	}
}

func (r *Runtime) epochCheckerTx(role string) func(tx *gorm.DB) (bool, error) {
	flag := r.roleEpochValid[role]
	expectedEpoch := r.expectedEpochs[role]
	return func(tx *gorm.DB) (bool, error) {
		if flag == nil || !flag.Load() {
			return false, nil
		}
		ok, err := db.VerifyWorkerRoleEpochTx(tx, role, models.WorkerModeExternal, expectedEpoch)
		if err != nil {
			return false, err
		}
		if !ok {
			if flag.Swap(false) {
				slog.Warn("worker role mode or config_epoch changed inside transaction; stopping role claims and writes",
					"worker_id", r.workerID,
					"role", role,
					"expected_epoch", expectedEpoch,
				)
			}
			return false, nil
		}
		return true, nil
	}
}

func (r *Runtime) hasAnyValidRoleEpoch() bool {
	if r == nil || len(r.roles) == 0 {
		return false
	}
	for _, role := range r.roles {
		if flag := r.roleEpochValid[role]; flag != nil && flag.Load() {
			return true
		}
	}
	return false
}

func (r *Runtime) triggerShutdown() {
	if r == nil {
		return
	}
	r.runMu.Lock()
	cancel := r.runCancel
	r.runMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (r *Runtime) nowUTC() time.Time {
	if r == nil || r.clock == nil {
		return time.Now().UTC()
	}
	return r.clock.Now().UTC()
}

// RefreshHeartbeatOnce 刷新本实例心跳时间戳并逐职责核对模式与配置代次；
// 一旦监测到某职责已切回 local 或 config_epoch 变更，立即置其原子标志为 false 阻断领单与提交；
// 若核对查库报错则不再静默续写 ready；当全部已配置职责均已失效时将实例置为 draining 并触发优雅退出。
func (r *Runtime) RefreshHeartbeatOnce(ctx context.Context) error {
	if r == nil || r.db == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	var checkErrs []error
	for _, role := range r.roles {
		expectedEpoch := r.expectedEpochs[role]
		ok, err := db.VerifyWorkerRoleEpoch(r.db.WithContext(ctx), role, models.WorkerModeExternal, expectedEpoch)
		if err != nil {
			slog.Warn("verify worker role epoch failed", "worker_id", r.workerID, "role", role, "error", err)
			checkErrs = append(checkErrs, fmt.Errorf("verify role %s epoch: %w", role, err))
			continue
		}
		if !ok {
			if flag := r.roleEpochValid[role]; flag != nil && flag.Swap(false) {
				slog.Warn("worker role mode or config_epoch changed; stopping new claims for role",
					"worker_id", r.workerID,
					"role", role,
					"expected_epoch", expectedEpoch,
				)
			}
		}
	}
	if !r.hasAnyValidRoleEpoch() {
		slog.Warn("all configured worker role epochs invalidated; stopping ready heartbeat and draining worker",
			"worker_id", r.workerID,
			"roles", strings.Join(r.roles, ","),
		)
		r.markInstanceDrainingWithContext(ctx)
		r.triggerShutdown()
		return nil
	}
	if len(checkErrs) > 0 {
		return errors.Join(checkErrs...)
	}
	now := r.nowUTC()
	return r.db.WithContext(ctx).Session(&gorm.Session{NewDB: true}).
		Model(&models.WorkerInstance{}).
		Where("worker_id = ? AND status = ?", r.workerID, models.WorkerInstanceStatusReady).
		Updates(map[string]any{
			"last_heartbeat_at": now,
			"updated_at":        now,
		}).Error
}

// Run 注册 WorkerInstance 为 ready，启动已配置的职责执行器与心跳代次监控；
// 收到 ctx.Done() 或全职责代次失效触发的内部取消后，立即停心跳并并行执行置 draining 与全部执行器 Drain，
// 全部 Drain 结束后再置 stopped 并写 stopped_at。
func (r *Runtime) Run(ctx context.Context) error {
	if r == nil {
		return errors.New("worker runtime is nil")
	}
	if !r.started.CompareAndSwap(false, true) {
		return errors.New("worker runtime already started")
	}
	if ctx == nil {
		ctx = context.Background()
	}

	if err := r.registerInstance(ctx); err != nil {
		return fmt.Errorf("register worker instance failed: %w", err)
	}

	runCtx, cancelRun := context.WithCancel(ctx)
	defer cancelRun()
	r.runMu.Lock()
	r.runCancel = cancelRun
	r.runMu.Unlock()
	defer func() {
		r.runMu.Lock()
		r.runCancel = nil
		r.runMu.Unlock()
	}()

	execBase := runCtx
	if r.calendar != nil {
		execBase = localday.ContextWithCalendar(execBase, r.calendar)
	}
	execCtx, cancelExec := context.WithCancel(execBase)
	defer cancelExec()

	hbCtx, cancelHB := context.WithCancel(context.Background())
	defer cancelHB()
	hbDone := make(chan struct{})
	go func() {
		defer close(hbDone)
		ticker := time.NewTicker(r.heartbeatInterval)
		defer ticker.Stop()
		for {
			select {
			case <-hbCtx.Done():
				return
			case <-ticker.C:
				if err := r.RefreshHeartbeatOnce(hbCtx); err != nil && !errors.Is(err, context.Canceled) {
					slog.Warn("worker heartbeat refresh failed", "worker_id", r.workerID, "error", err)
				}
			}
		}
	}()

	var loopWG sync.WaitGroup
	if r.inboundProcessor != nil {
		loopWG.Add(1)
		go func() {
			defer loopWG.Done()
			r.inboundProcessor.Start(execCtx)
		}()
	}
	if r.refreshWorker != nil {
		r.refreshWorker.Start(execCtx)
	}
	if r.reviewService != nil {
		loopWG.Add(1)
		go func() {
			defer loopWG.Done()
			r.reviewService.Run(execCtx)
		}()
	}
	if r.exportWorker != nil {
		r.exportWorker.Start(execCtx)
	}

	slog.Info("standalone worker running",
		"worker_id", r.workerID,
		"roles", strings.Join(r.roles, ","),
		"schema_version", r.schemaVersion,
	)

	<-runCtx.Done()

	// 立即停止心跳与外层执行循环，并并行执行 markInstanceDraining 与全部执行器 Drain，
	// 避免数据库状态写入阻塞最长 5 秒才触发 RefreshWorker/ExportWorker 等执行器排空。
	cancelHB()
	cancelExec()

	drainCtx, cancelDrain := context.WithTimeout(context.Background(), r.drainTimeout)
	defer cancelDrain()

	var drainMu sync.Mutex
	var drainErrs []error
	recordDrainErr := func(role string, err error) {
		if err == nil {
			return
		}
		slog.Warn("worker role drain failed", "worker_id", r.workerID, "role", role, "error", err)
		drainMu.Lock()
		drainErrs = append(drainErrs, fmt.Errorf("drain %s: %w", role, err))
		drainMu.Unlock()
	}

	var drainWG sync.WaitGroup
	drainWG.Add(1)
	go func() {
		defer drainWG.Done()
		<-hbDone
		r.markInstanceDraining()
	}()
	if r.inboundProcessor != nil {
		drainWG.Add(1)
		go func() {
			defer drainWG.Done()
			recordDrainErr(models.WorkerRoleInbound, r.inboundProcessor.Drain(drainCtx))
		}()
	}
	if r.refreshWorker != nil {
		drainWG.Add(1)
		go func() {
			defer drainWG.Done()
			recordDrainErr(models.WorkerRoleRefresh, r.refreshWorker.Drain(drainCtx))
		}()
	}
	if r.reviewService != nil {
		drainWG.Add(1)
		go func() {
			defer drainWG.Done()
			recordDrainErr(models.WorkerRoleReview, r.reviewService.Drain(drainCtx))
		}()
	}
	if r.exportWorker != nil {
		drainWG.Add(1)
		go func() {
			defer drainWG.Done()
			recordDrainErr(models.WorkerRoleExport, r.exportWorker.Drain(drainCtx))
		}()
	}
	drainWG.Wait()

	loopsDone := make(chan struct{})
	go func() {
		defer close(loopsDone)
		loopWG.Wait()
	}()
	select {
	case <-loopsDone:
	case <-drainCtx.Done():
	}

	r.markInstanceStopped()
	slog.Info("standalone worker stopped", "worker_id", r.workerID, "roles", strings.Join(r.roles, ","))
	return errors.Join(drainErrs...)
}

// Close 幂等关闭运行时自建的数据库连接（外部注入连接由调用方负责生命周期）。
func (r *Runtime) Close() error {
	if r == nil {
		return nil
	}
	var closeErr error
	r.closeOnce.Do(func() {
		if r.ownsDB && r.db != nil {
			closeErr = closeGormDB(r.db)
		}
	})
	return closeErr
}

func (r *Runtime) registerInstance(ctx context.Context) error {
	now := r.nowUTC()
	row := models.WorkerInstance{
		WorkerID:        r.workerID,
		Roles:           strings.Join(r.roles, ","),
		Hostname:        r.hostname,
		AppVersion:      r.appVersion,
		SchemaVersion:   r.schemaVersion,
		ConfigEpochJSON: r.configEpochJSON,
		Status:          models.WorkerInstanceStatusReady,
		StartedAt:       now,
		LastHeartbeatAt: now,
		StoppedAt:       nil,
		UpdatedAt:       now,
	}
	return r.db.WithContext(ctx).Session(&gorm.Session{NewDB: true}).
		Clauses(clause.OnConflict{
			Columns: []clause.Column{{Name: "worker_id"}},
			DoUpdates: clause.Assignments(map[string]any{
				"roles":             row.Roles,
				"hostname":          row.Hostname,
				"app_version":       row.AppVersion,
				"schema_version":    row.SchemaVersion,
				"config_epoch_json": row.ConfigEpochJSON,
				"status":            models.WorkerInstanceStatusReady,
				"started_at":        now,
				"last_heartbeat_at": now,
				"stopped_at":        nil,
				"updated_at":        now,
			}),
		}).
		Create(&row).Error
}

func (r *Runtime) markInstanceDraining() {
	r.markInstanceDrainingWithContext(context.Background())
}

func (r *Runtime) markInstanceDrainingWithContext(parent context.Context) {
	if parent == nil {
		parent = context.Background()
	}
	writeCtx, cancel := context.WithTimeout(parent, instanceStatusTimeout)
	defer cancel()
	now := r.nowUTC()
	if err := r.db.WithContext(writeCtx).Session(&gorm.Session{NewDB: true}).
		Model(&models.WorkerInstance{}).
		Where("worker_id = ? AND status = ?", r.workerID, models.WorkerInstanceStatusReady).
		Updates(map[string]any{
			"status":     models.WorkerInstanceStatusDraining,
			"updated_at": now,
		}).Error; err != nil {
		slog.Warn("mark worker instance draining failed", "worker_id", r.workerID, "error", err)
	}
}

func (r *Runtime) markInstanceStopped() {
	writeCtx, cancel := context.WithTimeout(context.Background(), instanceStatusTimeout)
	defer cancel()
	now := r.nowUTC()
	if err := r.db.WithContext(writeCtx).Session(&gorm.Session{NewDB: true}).
		Model(&models.WorkerInstance{}).
		Where("worker_id = ?", r.workerID).
		Updates(map[string]any{
			"status":     models.WorkerInstanceStatusStopped,
			"stopped_at": now,
			"updated_at": now,
		}).Error; err != nil {
		slog.Warn("mark worker instance stopped failed", "worker_id", r.workerID, "error", err)
	}
}

func closeGormDB(database *gorm.DB) error {
	if database == nil {
		return nil
	}
	sqlDB, err := database.DB()
	if err != nil {
		return err
	}
	return sqlDB.Close()
}

func randomHex4() string {
	var raw [4]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return fmt.Sprintf("%08x", time.Now().UTC().UnixNano()&0xffffffff)
	}
	return hex.EncodeToString(raw[:])
}

func mapWorkerRemoteRefreshStatus(job models.RemoteRefreshJob) string {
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

func mapWorkerBatchReviewStatus(rawStatus string) string {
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

func mapWorkerExportStatus(job models.ExportJob) string {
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
