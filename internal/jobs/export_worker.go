package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"jovemail/internal/exportkit"
	"jovemail/internal/exportstore"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/sitecal"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	// DefaultExportWorkerPollInterval 为导出队列兜底轮询周期。
	DefaultExportWorkerPollInterval = 2 * time.Second
	// DefaultExportWorkerLeaseTTL 为导出任务执行租约默认时长。
	DefaultExportWorkerLeaseTTL = 60 * time.Second
	// DefaultExportWorkerHeartbeatInterval 为导出任务租约心跳续期间隔。
	DefaultExportWorkerHeartbeatInterval = 15 * time.Second
	// DefaultExportWorkerRecoverInterval 为导出过期租约周期恢复间隔。
	DefaultExportWorkerRecoverInterval = 15 * time.Second

	// ExportNotificationTypeCompleted 为导出完成站内通知类型。
	ExportNotificationTypeCompleted = "EXPORT_COMPLETED"

	exportProgressCtxCheckRows  = 250
	exportProgressDBUpdateRows  = 2000
	exportCleanupBatchSize      = 500
	exportObjectLastErrorMaxLen = 200
)

var (
	errExportLeaseLost          = errors.New("export job lease lost")
	errExportEpochStale         = errors.New("export worker role epoch stale")
	errExportStoppedOrLeaseLost = errors.New("export job stopped or lease lost")
	errExportPublishAuthzFailed = errors.New("export job publish authorization failed")
	errExportPublishLeaseLost   = errors.New("export job publish lease invalid")
)

// ExportUpdateHook 在导出任务状态或发布通知事务提交并释放所有锁后触发，用于推送轻量流事件。
type ExportUpdateHook func(job models.ExportJob, completionNotif *models.Notification)

// ExportWorkerConfig 配置后台快照导出执行器。
type ExportWorkerConfig struct {
	DB                  *gorm.DB
	Store               *exportstore.Store
	Clock               localday.Clock
	WorkerID            string
	PollInterval        time.Duration
	LeaseTTL            time.Duration
	HeartbeatInterval   time.Duration
	RecoverInterval     time.Duration
	MaxXLSXRowsPerSheet int
	WaitingWorkerMode   bool
	// CheckEpoch 在高频编码循环及入口快速复核配置代次；返回 false 时拒领、取消编码或拒绝发布。
	CheckEpoch func() bool
	// CheckEpochTx 在全部数据库写事务内及恢复/补发入口原子核验配置代次；返回 false 或报错一律回滚并放弃提交。
	CheckEpochTx func(tx *gorm.DB) (bool, error)
	OnUpdate     ExportUpdateHook
}

// ExportWorker 负责后台导出任务的原子领单、开始前验权、流式编码、唯一发布事务与过期租约恢复。
type ExportWorker struct {
	db                  *gorm.DB
	store               *exportstore.Store
	clock               localday.Clock
	workerID            string
	pollInterval        time.Duration
	leaseTTL            time.Duration
	heartbeatInterval   time.Duration
	recoverInterval     time.Duration
	maxXLSXRowsPerSheet int
	waitingWorkerMode   bool
	checkEpoch          func() bool
	checkEpochTx        func(tx *gorm.DB) (bool, error)
	onUpdate            ExportUpdateHook

	// 以下钩子仅供同包单测在关键临界点注入并发事件，绝不在持锁或事务内调用。
	beforeStartHook   func(job models.ExportJob)
	beforePublishHook func(job models.ExportJob)

	notifyCh chan struct{}

	startOnce sync.Once
	mu        sync.Mutex
	draining  atomic.Bool
	runCancel context.CancelFunc
	workStop  context.CancelFunc
	wg        sync.WaitGroup
}

type backfilledExportNotification struct {
	Job   models.ExportJob
	Notif models.Notification
}

// NewExportWorker 创建后台快照导出执行器实例。
func NewExportWorker(cfg ExportWorkerConfig) *ExportWorker {
	workerID := strings.TrimSpace(cfg.WorkerID)
	if workerID == "" {
		workerID = newWorkerToken("export-worker", 8)
	}
	clock := cfg.Clock
	if clock == nil {
		clock = localday.RealClock{}
	}
	pollInterval := cfg.PollInterval
	if pollInterval <= 0 {
		pollInterval = DefaultExportWorkerPollInterval
	}
	leaseTTL := cfg.LeaseTTL
	if leaseTTL <= 0 {
		leaseTTL = DefaultExportWorkerLeaseTTL
	}
	heartbeatInterval := cfg.HeartbeatInterval
	if heartbeatInterval <= 0 {
		heartbeatInterval = DefaultExportWorkerHeartbeatInterval
	}
	if heartbeatInterval >= leaseTTL {
		heartbeatInterval = leaseTTL / 3
		if heartbeatInterval < 10*time.Millisecond {
			heartbeatInterval = 10 * time.Millisecond
		}
	}
	recoverInterval := cfg.RecoverInterval
	if recoverInterval <= 0 {
		recoverInterval = DefaultExportWorkerRecoverInterval
	}
	maxXLSXRows := cfg.MaxXLSXRowsPerSheet
	if maxXLSXRows <= 0 {
		maxXLSXRows = exportkit.MaxXLSXDataRowsPerSheet
	}
	return &ExportWorker{
		db:                  cfg.DB,
		store:               cfg.Store,
		clock:               clock,
		workerID:            workerID,
		pollInterval:        pollInterval,
		leaseTTL:            leaseTTL,
		heartbeatInterval:   heartbeatInterval,
		recoverInterval:     recoverInterval,
		maxXLSXRowsPerSheet: maxXLSXRows,
		waitingWorkerMode:   cfg.WaitingWorkerMode,
		checkEpoch:          cfg.CheckEpoch,
		checkEpochTx:        cfg.CheckEpochTx,
		onUpdate:            cfg.OnUpdate,
		notifyCh:            make(chan struct{}, 1),
	}
}

func (w *ExportWorker) epochValid() bool {
	return w == nil || w.checkEpoch == nil || w.checkEpoch()
}

func (w *ExportWorker) verifyEpochTx(tx *gorm.DB) error {
	if w == nil || w.checkEpochTx == nil {
		return nil
	}
	ok, err := w.checkEpochTx(tx)
	if err != nil {
		return err
	}
	if !ok {
		return errExportEpochStale
	}
	return nil
}

func (w *ExportWorker) checkEpochDB(ctx context.Context) (bool, error) {
	if !w.epochValid() {
		return false, nil
	}
	if w == nil || w.checkEpochTx == nil || w.db == nil {
		return true, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	return w.checkEpochTx(w.db.WithContext(ctx).Session(&gorm.Session{NewDB: true}))
}

func (w *ExportWorker) requeueStatus() string {
	if w != nil && w.waitingWorkerMode {
		return models.ExportStatusWaitingWorker
	}
	return models.ExportStatusQueued
}

func (w *ExportWorker) now() time.Time {
	if w == nil || w.clock == nil {
		return time.Now().UTC()
	}
	return w.clock.Now().UTC()
}

// emitUpdate 在数据库事务提交且不持有任何互斥锁后回调 OnUpdate。
func (w *ExportWorker) emitUpdate(jobID uint, completionNotif *models.Notification) {
	if w == nil || w.onUpdate == nil || w.db == nil || jobID == 0 {
		return
	}
	var snapshot models.ExportJob
	if err := w.db.Where("id = ?", jobID).First(&snapshot).Error; err != nil {
		return
	}
	w.onUpdate(snapshot, completionNotif)
}

// Notify 非阻塞唤醒后台领单循环立即检查新入队的导出任务。
func (w *ExportWorker) Notify() {
	if w == nil {
		return
	}
	select {
	case w.notifyCh <- struct{}{}:
	default:
	}
}

// Start 启动后台过期租约恢复循环与导出任务消费循环（非阻塞且幂等）。
func (w *ExportWorker) Start(ctx context.Context) {
	if w == nil || w.db == nil {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	w.startOnce.Do(func() {
		loopCtx, cancelLoop := context.WithCancel(ctx)
		workCtx, cancelWork := context.WithCancel(context.WithoutCancel(ctx))
		w.mu.Lock()
		w.runCancel = cancelLoop
		w.workStop = cancelWork
		w.mu.Unlock()

		// 周期恢复租约已过期的导出任务并补发缺失的完成通知。
		w.wg.Add(1)
		go func() {
			defer w.wg.Done()
			if _, err := w.RecoverOnce(loopCtx); err != nil && loopCtx.Err() == nil {
				slog.Warn("initial export lease recovery failed", "worker_id", w.workerID, "error", err)
			}
			w.backfillNotifications()

			ticker := time.NewTicker(w.recoverInterval)
			defer ticker.Stop()
			for {
				select {
				case <-loopCtx.Done():
					return
				case <-ticker.C:
					if w.draining.Load() {
						return
					}
					if _, err := w.RecoverOnce(loopCtx); err != nil && loopCtx.Err() == nil {
						slog.Warn("periodic export lease recovery failed", "worker_id", w.workerID, "error", err)
					}
					w.backfillNotifications()
				}
			}
		}()

		// 主领单与流式编码消费循环。
		w.wg.Add(1)
		go func() {
			defer w.wg.Done()
			ticker := time.NewTicker(w.pollInterval)
			defer ticker.Stop()
			for {
				if loopCtx.Err() != nil || w.draining.Load() {
					return
				}
				worked, err := w.RunOnce(workCtx)
				if err != nil && loopCtx.Err() == nil && !w.draining.Load() {
					slog.Warn("export worker execution failed", "worker_id", w.workerID, "error", err)
				}
				if worked && !w.draining.Load() && loopCtx.Err() == nil {
					continue
				}
				select {
				case <-loopCtx.Done():
					return
				case <-w.notifyCh:
				case <-ticker.C:
				}
			}
		}()
	})
}

// Drain 停止继续领单，并在 shutdownCtx 截止前等待当前在途导出任务安全退出。
func (w *ExportWorker) Drain(shutdownCtx context.Context) error {
	if w == nil {
		return nil
	}
	if shutdownCtx == nil {
		shutdownCtx = context.Background()
	}
	w.draining.Store(true)
	w.mu.Lock()
	cancelLoop := w.runCancel
	cancelWork := w.workStop
	w.mu.Unlock()

	if cancelLoop != nil {
		cancelLoop()
	}
	w.Notify()

	done := make(chan struct{})
	go func() {
		defer close(done)
		w.wg.Wait()
	}()

	select {
	case <-done:
		if cancelWork != nil {
			cancelWork()
		}
		return nil
	case <-shutdownCtx.Done():
		if cancelWork != nil {
			cancelWork()
		}
		<-done
		return shutdownCtx.Err()
	}
}

// RecoverOnce 执行一次导出任务过期租约恢复；若有任务重新回队，自动唤醒消费循环。
func (w *ExportWorker) RecoverOnce(ctx context.Context) (int, error) {
	if w == nil || w.db == nil {
		return 0, nil
	}
	if ctx != nil && ctx.Err() != nil {
		return 0, ctx.Err()
	}
	ok, err := w.checkEpochDB(ctx)
	if err != nil {
		return 0, err
	}
	if !ok {
		return 0, nil
	}
	n, err := RecoverExpiredExportJobsWithRequeueStatus(w.db, w.now(), w.requeueStatus())
	if n > 0 {
		w.Notify()
	}
	return n, err
}

func (w *ExportWorker) backfillNotifications() {
	if w == nil || w.db == nil {
		return
	}
	ok, err := w.checkEpochDB(context.Background())
	if err != nil {
		slog.Warn("export backfill epoch check failed", "worker_id", w.workerID, "error", err)
		return
	}
	if !ok {
		return
	}
	created, err := backfillMissingExportNotifications(w.db, w.now())
	if err != nil {
		slog.Warn("export completion notification backfill failed", "worker_id", w.workerID, "error", err)
		return
	}
	if w.onUpdate == nil {
		return
	}
	for i := range created {
		notif := created[i].Notif
		w.onUpdate(created[i].Job, &notif)
	}
}

// RunOnce 原子领取最早一条待执行导出任务并完成验权、编码与发布全流程。
func (w *ExportWorker) RunOnce(ctx context.Context) (bool, error) {
	if w == nil || w.db == nil || w.draining.Load() || !w.epochValid() {
		return false, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return false, ctx.Err()
	}
	claimed, err := w.claimNextExportJob(ctx)
	if err != nil {
		return false, err
	}
	if claimed == nil {
		return false, nil
	}
	err = w.executeClaimedJob(ctx, *claimed)
	return true, err
}

// claimNextExportJob 原子领取最早一条 queued/waiting_worker 任务进入 claimed 态，
// 保持 generation_started = false，确保进入生成前可安全回队。
func (w *ExportWorker) claimNextExportJob(ctx context.Context) (*models.ExportJob, error) {
	if !w.db.Migrator().HasTable(&models.ExportJob{}) {
		return nil, nil
	}
	var claimed *models.ExportJob
	for attempt := 0; attempt < 6; attempt++ {
		if ctx.Err() != nil || w.draining.Load() || !w.epochValid() {
			return nil, ctx.Err()
		}
		now := w.now()
		leaseExpires := now.Add(w.leaseTTL)
		claimed = nil
		var contention bool

		err := w.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
			if err := w.verifyEpochTx(tx); err != nil {
				return err
			}
			availCond, availArg := sitecal.TimestampAtOrBeforeExpr(tx, "available_at", now)
			q := tx.Where(
				"status IN ? AND stop_requested = ? AND generation_started = ? AND (available_at IS NULL OR "+availCond+")",
				[]string{models.ExportStatusQueued, models.ExportStatusWaitingWorker},
				false,
				false,
				availArg,
			).Order("id asc")
			if sitecal.IsPostgres(tx) {
				q = q.Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"})
			}
			var candidate models.ExportJob
			if err := q.First(&candidate).Error; err != nil {
				if errors.Is(err, gorm.ErrRecordNotFound) {
					return nil
				}
				return err
			}

			newFence := candidate.LeaseFence + 1
			res := tx.Model(&models.ExportJob{}).
				Where(
					"id = ? AND status IN ? AND stop_requested = ? AND generation_started = ? AND lease_fence = ?",
					candidate.ID,
					[]string{models.ExportStatusQueued, models.ExportStatusWaitingWorker},
					false,
					false,
					candidate.LeaseFence,
				).
				Updates(map[string]any{
					"status":           models.ExportStatusClaimed,
					"lease_owner":      w.workerID,
					"lease_fence":      newFence,
					"lease_expires_at": leaseExpires,
					"available_at":     nil,
					"revision":         gorm.Expr("revision + 1"),
					"updated_at":       now,
				})
			if res.Error != nil {
				return res.Error
			}
			if res.RowsAffected != 1 {
				contention = true
				return nil
			}

			candidate.Status = models.ExportStatusClaimed
			candidate.LeaseOwner = w.workerID
			candidate.LeaseFence = newFence
			candidate.LeaseExpiresAt = &leaseExpires
			candidate.AvailableAt = nil
			candidate.Revision++
			candidate.UpdatedAt = now
			claimed = &candidate
			return nil
		})
		if err != nil {
			if errors.Is(err, errExportEpochStale) {
				return nil, nil
			}
			if isRetryableSQLiteLockErr(err) {
				time.Sleep(time.Duration(attempt+1) * 10 * time.Millisecond)
				continue
			}
			return nil, err
		}
		if claimed != nil || !contention {
			return claimed, nil
		}
	}
	return claimed, nil
}

func (w *ExportWorker) executeClaimedJob(ctx context.Context, job models.ExportJob) error {
	if w.beforeStartHook != nil {
		w.beforeStartHook(job)
	}

	// 配置代次失效后旧节点禁止进入生成或改写任务状态。
	if !w.epochValid() {
		return nil
	}

	// 若尚未进入生成阶段就触发排空，直接安全释放回队而不标为中断。
	if w.draining.Load() || ctx.Err() != nil {
		return w.releaseClaimedJob(job)
	}

	started, err := w.beginExportGeneration(ctx, &job)
	if err != nil {
		if errors.Is(err, errExportLeaseLost) {
			return nil
		}
		return err
	}
	if !started {
		return nil
	}

	if w.store == nil {
		return w.failRunningJob(ctx, job, models.ExportReasonGenerationFailed)
	}

	// 读取快照对象与校验清单；快照缺失或损坏时绝不回退查询业务表补行。
	snapObj, manifest, snapErr := w.loadSnapshotMeta(ctx, job)
	if snapErr != nil {
		if errors.Is(snapErr, exportkit.ErrSnapshotCorrupted) {
			return w.failRunningJob(ctx, job, models.ExportReasonSnapshotCorrupted)
		}
		return w.failRunningJob(ctx, job, models.ExportReasonGenerationFailed)
	}

	snapFile, snapSize, openErr := w.store.Open(snapObj.ObjectKey)
	if openErr != nil {
		if isMissingOrInvalidSnapshotErr(openErr) {
			return w.failRunningJob(ctx, job, models.ExportReasonSnapshotCorrupted)
		}
		return w.failRunningJob(ctx, job, models.ExportReasonGenerationFailed)
	}
	defer func() { _ = snapFile.Close() }()

	if snapObj.SizeBytes > 0 && snapSize != snapObj.SizeBytes {
		return w.failRunningJob(ctx, job, models.ExportReasonSnapshotCorrupted)
	}

	sr, srErr := exportkit.NewSnapshotReader(snapFile, manifest)
	if srErr != nil {
		return w.failRunningJob(ctx, job, models.ExportReasonSnapshotCorrupted)
	}
	defer func() { _ = sr.Close() }()

	tmpFile, tmpErr := w.store.CreateTemp(exportstore.PurposeArtifacts)
	if tmpErr != nil {
		return w.failRunningJob(ctx, job, models.ExportReasonGenerationFailed)
	}
	defer func() { _ = tmpFile.Abort() }()

	encodeCtx, cancelEncode := context.WithCancel(ctx)
	defer cancelEncode()

	var leaseLost atomic.Bool
	var stopDetected atomic.Bool
	var leaseExpMu sync.Mutex
	currentLeaseExpires := w.now().Add(w.leaseTTL)
	if job.LeaseExpiresAt != nil {
		currentLeaseExpires = job.LeaseExpiresAt.UTC()
	}

	heartbeatStop := make(chan struct{})
	heartbeatDone := make(chan struct{})
	var stopHeartbeatOnce sync.Once
	stopHeartbeat := func() {
		stopHeartbeatOnce.Do(func() {
			close(heartbeatStop)
			<-heartbeatDone
		})
	}
	defer stopHeartbeat()

	// 后台租约续期协程：心跳失败或任务被停止时立即取消编码上下文。
	go func() {
		defer close(heartbeatDone)
		ticker := time.NewTicker(w.heartbeatInterval)
		defer ticker.Stop()
		for {
			select {
			case <-heartbeatStop:
				return
			case <-encodeCtx.Done():
				return
			case <-ticker.C:
				if !w.epochValid() {
					leaseLost.Store(true)
					cancelEncode()
					return
				}
				now := w.now()
				leaseExpMu.Lock()
				expiredLocally := !currentLeaseExpires.After(now)
				leaseExpMu.Unlock()
				if expiredLocally {
					leaseLost.Store(true)
					cancelEncode()
					return
				}
				newExpires := now.Add(w.leaseTTL)
				renewed, stopped, renewErr := w.renewExportLease(encodeCtx, job, newExpires, now)
				if renewErr != nil || !renewed {
					if stopped {
						stopDetected.Store(true)
					} else {
						leaseLost.Store(true)
					}
					cancelEncode()
					return
				}
				leaseExpMu.Lock()
				currentLeaseExpires = newExpires
				leaseExpMu.Unlock()
			}
		}
	}()

	var readRows int64
	wrappedNextRow := func() ([]exportkit.Cell, bool, error) {
		if readRows%exportProgressCtxCheckRows == 0 {
			if err := encodeCtx.Err(); err != nil {
				return nil, false, err
			}
			if !w.epochValid() {
				leaseLost.Store(true)
				cancelEncode()
				return nil, false, errExportStoppedOrLeaseLost
			}
		}
		row, ok, err := sr.NextRow()
		if err != nil {
			return nil, false, err
		}
		if !ok {
			return nil, false, nil
		}
		readRows++
		if readRows%exportProgressDBUpdateRows == 0 {
			if !w.epochValid() {
				leaseLost.Store(true)
				cancelEncode()
				return nil, false, errExportStoppedOrLeaseLost
			}
			okContinue, stopped, progErr := w.updateExportProgress(encodeCtx, job, readRows)
			if progErr != nil {
				return nil, false, progErr
			}
			if !okContinue {
				if stopped {
					stopDetected.Store(true)
				} else {
					leaseLost.Store(true)
				}
				cancelEncode()
				return nil, false, errExportStoppedOrLeaseLost
			}
			w.emitUpdate(job.ID, nil)
		}
		return row, true, nil
	}

	writtenRows, encErr := exportkit.WriteFormatted(
		tmpFile,
		job.Format,
		manifest.Columns,
		manifest.TotalRows,
		w.maxXLSXRowsPerSheet,
		wrappedNextRow,
	)

	stopHeartbeat()

	if encErr != nil {
		if errors.Is(encErr, exportkit.ErrSnapshotCorrupted) {
			return w.failRunningJob(ctx, job, models.ExportReasonSnapshotCorrupted)
		}
		if stopDetected.Load() || leaseLost.Load() || errors.Is(encErr, errExportStoppedOrLeaseLost) ||
			errors.Is(encErr, context.Canceled) || errors.Is(encErr, context.DeadlineExceeded) {
			if stopDetected.Load() {
				return w.finalizeStoppedRunningJobIfOwned(context.Background(), job)
			}
			if leaseLost.Load() || ctx.Err() != nil || !w.epochValid() {
				return nil
			}
			return w.finalizeStoppedRunningJobIfOwned(ctx, job)
		}
		return w.failRunningJob(ctx, job, models.ExportReasonGenerationFailed)
	}

	if writtenRows != manifest.TotalRows {
		return w.failRunningJob(ctx, job, models.ExportReasonSnapshotCorrupted)
	}
	if stopDetected.Load() {
		return w.finalizeStoppedRunningJobIfOwned(context.Background(), job)
	}
	if leaseLost.Load() || ctx.Err() != nil || !w.epochValid() {
		return nil
	}

	artifactKey, keyErr := w.store.NewKey(exportstore.PurposeArtifacts, "."+strings.ToLower(strings.TrimSpace(job.Format)))
	if keyErr != nil {
		return w.failRunningJob(ctx, job, models.ExportReasonGenerationFailed)
	}
	sizeBytes, sha256Hex, commitErr := w.store.CommitTemp(tmpFile, artifactKey)
	if commitErr != nil {
		return w.failRunningJob(ctx, job, models.ExportReasonGenerationFailed)
	}

	if w.beforePublishHook != nil {
		w.beforePublishHook(job)
	}

	return w.publishExportArtifact(ctx, job, artifactKey, sizeBytes, sha256Hex)
}

func (w *ExportWorker) releaseClaimedJob(job models.ExportJob) error {
	if !w.epochValid() {
		return nil
	}
	fallbackStatus := models.ExportStatusQueued
	if w.waitingWorkerMode {
		fallbackStatus = models.ExportStatusWaitingWorker
	}
	var updated bool
	var lastErr error
	for attempt := 0; attempt < 6; attempt++ {
		if !w.epochValid() {
			return nil
		}
		now := w.now()
		updated = false
		lastErr = w.db.Transaction(func(tx *gorm.DB) error {
			if err := w.verifyEpochTx(tx); err != nil {
				return err
			}
			res := tx.Model(&models.ExportJob{}).
				Where(
					"id = ? AND status = ? AND generation_started = ? AND lease_owner = ? AND lease_fence = ?",
					job.ID, models.ExportStatusClaimed, false, job.LeaseOwner, job.LeaseFence,
				).
				Updates(map[string]any{
					"status":           fallbackStatus,
					"lease_owner":      "",
					"lease_expires_at": nil,
					"lease_fence":      gorm.Expr("lease_fence + 1"),
					"revision":         gorm.Expr("revision + 1"),
					"updated_at":       now,
				})
			if res.Error != nil {
				return res.Error
			}
			updated = res.RowsAffected == 1
			return nil
		})
		if errors.Is(lastErr, errExportEpochStale) {
			return nil
		}
		if lastErr == nil || !isRetryableSQLiteLockErr(lastErr) {
			break
		}
		time.Sleep(time.Duration(attempt+1) * 10 * time.Millisecond)
	}
	if lastErr != nil {
		return lastErr
	}
	if updated {
		w.emitUpdate(job.ID, nil)
	}
	return nil
}

// beginExportGeneration 按 users -> user_permission_revocations -> export_jobs -> export_objects
// 顺序在开始前复核授权与停止标记；通过后原子推进至 running 且 generation_started = true。
func (w *ExportWorker) beginExportGeneration(ctx context.Context, job *models.ExportJob) (bool, error) {
	var started bool
	var stopped bool
	var lastErr error

	for attempt := 0; attempt < 6; attempt++ {
		if !w.epochValid() {
			return false, errExportLeaseLost
		}
		now := w.now()
		started = false
		stopped = false

		lastErr = w.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
			if err := w.verifyEpochTx(tx); err != nil {
				return err
			}
			authzOK, reasonCode, authErr := VerifyExportJobAuthzTx(tx, job, false)
			if authErr != nil {
				return authErr
			}

			q := tx.Where(
				"id = ? AND status = ? AND lease_owner = ? AND lease_fence = ?",
				job.ID, models.ExportStatusClaimed, job.LeaseOwner, job.LeaseFence,
			)
			if sitecal.IsPostgres(tx) {
				q = q.Clauses(clause.Locking{Strength: "UPDATE"})
			}
			var current models.ExportJob
			if err := q.First(&current).Error; err != nil {
				if errors.Is(err, gorm.ErrRecordNotFound) {
					return errExportLeaseLost
				}
				return err
			}
			if current.LeaseExpiresAt == nil || !current.LeaseExpiresAt.UTC().After(now) {
				return errExportLeaseLost
			}

			if current.StopRequested || !authzOK {
				fileStatus := models.ExportFileStatusUnavailable
				finalReason := current.ReasonCode
				if !authzOK {
					fileStatus = models.ExportFileStatusRevoked
					finalReason = reasonCode
				} else {
					if current.FileStatus == models.ExportFileStatusRevoked {
						fileStatus = models.ExportFileStatusRevoked
					}
					if finalReason == "" {
						finalReason = ReasonCodeStoppedByUser
					}
				}
				res := tx.Model(&models.ExportJob{}).
					Where(
						"id = ? AND status = ? AND lease_owner = ? AND lease_fence = ?",
						job.ID, models.ExportStatusClaimed, job.LeaseOwner, job.LeaseFence,
					).
					Updates(map[string]any{
						"status":           models.ExportStatusStopped,
						"stop_requested":   true,
						"file_status":      fileStatus,
						"reason_code":      finalReason,
						"finished_at":      now,
						"lease_owner":      "",
						"lease_expires_at": nil,
						"lease_fence":      gorm.Expr("lease_fence + 1"),
						"revision":         gorm.Expr("revision + 1"),
						"updated_at":       now,
					})
				if res.Error != nil {
					return res.Error
				}
				if res.RowsAffected != 1 {
					return errExportLeaseLost
				}
				if err := markExportObjectPendingDeleteTx(tx, current.SnapshotObjectID, now); err != nil {
					return err
				}
				if err := deleteExportScopeTargetsTx(tx, current.ID); err != nil {
					return err
				}
				stopped = true
				return nil
			}

			res := tx.Model(&models.ExportJob{}).
				Where(
					"id = ? AND status = ? AND lease_owner = ? AND lease_fence = ? AND stop_requested = ?",
					job.ID, models.ExportStatusClaimed, job.LeaseOwner, job.LeaseFence, false,
				).
				Updates(map[string]any{
					"status":             models.ExportStatusRunning,
					"generation_started": true,
					"started_at":         now,
					"revision":           gorm.Expr("revision + 1"),
					"updated_at":         now,
				})
			if res.Error != nil {
				return res.Error
			}
			if res.RowsAffected != 1 {
				return errExportLeaseLost
			}
			started = true
			return nil
		})
		if errors.Is(lastErr, errExportEpochStale) {
			return false, errExportLeaseLost
		}
		if lastErr == nil || errors.Is(lastErr, errExportLeaseLost) {
			break
		}
		if !isRetryableSQLiteLockErr(lastErr) {
			return false, lastErr
		}
		time.Sleep(time.Duration(attempt+1) * 10 * time.Millisecond)
	}
	if lastErr != nil {
		return false, lastErr
	}
	if stopped {
		w.emitUpdate(job.ID, nil)
		return false, nil
	}
	if started {
		job.Status = models.ExportStatusRunning
		job.GenerationStarted = true
		w.emitUpdate(job.ID, nil)
	}
	return started, nil
}

func (w *ExportWorker) loadSnapshotMeta(ctx context.Context, job models.ExportJob) (models.ExportObject, exportkit.SnapshotManifest, error) {
	if job.SnapshotObjectID == nil || *job.SnapshotObjectID == 0 {
		return models.ExportObject{}, exportkit.SnapshotManifest{}, fmt.Errorf("%w: missing snapshot_object_id", exportkit.ErrSnapshotCorrupted)
	}
	var snapObj models.ExportObject
	if err := w.db.WithContext(ctx).Where("id = ?", *job.SnapshotObjectID).First(&snapObj).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return models.ExportObject{}, exportkit.SnapshotManifest{}, fmt.Errorf("%w: snapshot object not found", exportkit.ErrSnapshotCorrupted)
		}
		return models.ExportObject{}, exportkit.SnapshotManifest{}, err
	}
	if snapObj.State != models.ExportObjectStateActive || snapObj.Purpose != models.ExportObjectPurposeSnapshot {
		return models.ExportObject{}, exportkit.SnapshotManifest{}, fmt.Errorf("%w: snapshot object inactive or wrong purpose", exportkit.ErrSnapshotCorrupted)
	}
	if snapObj.JobID != nil && *snapObj.JobID != job.ID {
		return models.ExportObject{}, exportkit.SnapshotManifest{}, fmt.Errorf("%w: snapshot object job mismatch", exportkit.ErrSnapshotCorrupted)
	}
	var manifest exportkit.SnapshotManifest
	if err := json.Unmarshal([]byte(snapObj.ManifestJSON), &manifest); err != nil {
		return models.ExportObject{}, exportkit.SnapshotManifest{}, fmt.Errorf("%w: invalid manifest json", exportkit.ErrSnapshotCorrupted)
	}
	if manifest.TotalRows != job.RowCount {
		return models.ExportObject{}, exportkit.SnapshotManifest{}, fmt.Errorf("%w: manifest total_rows %d != job row_count %d", exportkit.ErrSnapshotCorrupted, manifest.TotalRows, job.RowCount)
	}
	return snapObj, manifest, nil
}

func isMissingOrInvalidSnapshotErr(err error) bool {
	return errors.Is(err, os.ErrNotExist) ||
		errors.Is(err, exportstore.ErrInvalidKey) ||
		errors.Is(err, exportstore.ErrInvalidPurpose) ||
		errors.Is(err, exportstore.ErrPathEscape)
}

func (w *ExportWorker) renewExportLease(ctx context.Context, job models.ExportJob, newExpires, now time.Time) (renewed bool, stopped bool, err error) {
	for attempt := 0; attempt < 3; attempt++ {
		var rows int64
		var opErr error
		if w.checkEpochTx != nil {
			opErr = w.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
				if err := w.verifyEpochTx(tx); err != nil {
					return err
				}
				res := tx.Model(&models.ExportJob{}).
					Where(
						"id = ? AND status = ? AND lease_owner = ? AND lease_fence = ? AND stop_requested = ?",
						job.ID, models.ExportStatusRunning, job.LeaseOwner, job.LeaseFence, false,
					).
					Updates(map[string]any{
						"lease_expires_at": newExpires,
						"updated_at":       now,
					})
				if res.Error != nil {
					return res.Error
				}
				rows = res.RowsAffected
				return nil
			})
		} else {
			res := w.db.WithContext(ctx).Model(&models.ExportJob{}).
				Where(
					"id = ? AND status = ? AND lease_owner = ? AND lease_fence = ? AND stop_requested = ?",
					job.ID, models.ExportStatusRunning, job.LeaseOwner, job.LeaseFence, false,
				).
				Updates(map[string]any{
					"lease_expires_at": newExpires,
					"updated_at":       now,
				})
			opErr = res.Error
			rows = res.RowsAffected
		}
		if opErr != nil {
			if errors.Is(opErr, errExportEpochStale) {
				return false, false, nil
			}
			if isRetryableSQLiteLockErr(opErr) {
				time.Sleep(time.Duration(attempt+1) * 10 * time.Millisecond)
				continue
			}
			return false, false, opErr
		}
		if rows == 1 {
			return true, false, nil
		}
		return false, w.isOwnedStopRequested(job), nil
	}
	return false, false, nil
}

func (w *ExportWorker) updateExportProgress(ctx context.Context, job models.ExportJob, writtenRows int64) (okContinue bool, stopped bool, err error) {
	for attempt := 0; attempt < 3; attempt++ {
		now := w.now()
		var rows int64
		var opErr error
		if w.checkEpochTx != nil {
			opErr = w.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
				if err := w.verifyEpochTx(tx); err != nil {
					return err
				}
				res := tx.Model(&models.ExportJob{}).
					Where(
						"id = ? AND status = ? AND lease_owner = ? AND lease_fence = ? AND stop_requested = ?",
						job.ID, models.ExportStatusRunning, job.LeaseOwner, job.LeaseFence, false,
					).
					Updates(map[string]any{
						"written_rows": writtenRows,
						"revision":     gorm.Expr("revision + 1"),
						"updated_at":   now,
					})
				if res.Error != nil {
					return res.Error
				}
				rows = res.RowsAffected
				return nil
			})
		} else {
			res := w.db.WithContext(ctx).Model(&models.ExportJob{}).
				Where(
					"id = ? AND status = ? AND lease_owner = ? AND lease_fence = ? AND stop_requested = ?",
					job.ID, models.ExportStatusRunning, job.LeaseOwner, job.LeaseFence, false,
				).
				Updates(map[string]any{
					"written_rows": writtenRows,
					"revision":     gorm.Expr("revision + 1"),
					"updated_at":   now,
				})
			opErr = res.Error
			rows = res.RowsAffected
		}
		if opErr != nil {
			if errors.Is(opErr, errExportEpochStale) {
				return false, false, nil
			}
			if isRetryableSQLiteLockErr(opErr) {
				time.Sleep(time.Duration(attempt+1) * 10 * time.Millisecond)
				continue
			}
			return false, false, opErr
		}
		if rows == 1 {
			return true, false, nil
		}
		return false, w.isOwnedStopRequested(job), nil
	}
	return false, false, nil
}

func (w *ExportWorker) isOwnedStopRequested(job models.ExportJob) bool {
	var count int64
	if err := w.db.Model(&models.ExportJob{}).
		Where(
			"id = ? AND status = ? AND lease_owner = ? AND lease_fence = ? AND stop_requested = ?",
			job.ID, models.ExportStatusRunning, job.LeaseOwner, job.LeaseFence, true,
		).
		Count(&count).Error; err != nil {
		return false
	}
	return count == 1
}

// publishExportArtifact 执行导出唯一发布短事务（严格锁定顺序：users -> user_permission_revocations -> export_jobs -> export_objects）。
// 若任一验权或租约校验失败，事务回滚并在事务外立即物理删除未引用成品文件。
func (w *ExportWorker) publishExportArtifact(
	ctx context.Context,
	job models.ExportJob,
	artifactKey string,
	sizeBytes int64,
	sha256Hex string,
) error {
	var publishedJob models.ExportJob
	var createdNotif *models.Notification
	var authzReason string
	var epochRevoked bool
	var lastErr error

	for attempt := 0; attempt < 6; attempt++ {
		if !w.epochValid() {
			epochRevoked = true
			lastErr = errExportPublishLeaseLost
			break
		}
		now := w.now()
		publishedJob = models.ExportJob{}
		createdNotif = nil
		authzReason = ""

		lastErr = w.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
			// 0. 原子复核外部 Worker 职责配置代次，消除心跳空窗内旧节点发布成品的窗口。
			if err := w.verifyEpochTx(tx); err != nil {
				return err
			}
			// 1. 锁定用户行并持续复核当前权限、撤权代次、非 Root 目标升权及批量核对父任务。
			authzOK, reasonCode, authErr := VerifyExportJobAuthzTx(tx, &job, true)
			if authErr != nil {
				return authErr
			}
			if !authzOK {
				authzReason = reasonCode
				return errExportPublishAuthzFailed
			}

			// 2. 锁定并复核任务仍归当前租约持有者执行中且未被停止。
			q := tx.Where(
				"id = ? AND status = ? AND lease_owner = ? AND lease_fence = ? AND stop_requested = ?",
				job.ID, models.ExportStatusRunning, job.LeaseOwner, job.LeaseFence, false,
			)
			if sitecal.IsPostgres(tx) {
				q = q.Clauses(clause.Locking{Strength: "UPDATE"})
			}
			var current models.ExportJob
			if err := q.First(&current).Error; err != nil {
				if errors.Is(err, gorm.ErrRecordNotFound) {
					return errExportPublishLeaseLost
				}
				return err
			}
			if current.LeaseExpiresAt == nil || !current.LeaseExpiresAt.UTC().After(now) {
				return errExportPublishLeaseLost
			}

			// 3. 固化保留小时数、完成时间与到期时间（后改配置不追溯已发布成品）。
			retentionHours := EffectiveExportRetentionHours(tx)
			finishedAt := now
			expiresAt := finishedAt.Add(time.Duration(retentionHours) * time.Hour)
			artifactFilename := formatExportArtifactFilename(current.Dataset, finishedAt, current.Format)

			// 4. 登记成品私有对象。
			jobIDCopy := current.ID
			artifactObj := models.ExportObject{
				ObjectKey: artifactKey,
				Purpose:   models.ExportObjectPurposeArtifact,
				JobID:     &jobIDCopy,
				WriteGen:  current.LeaseFence,
				SizeBytes: sizeBytes,
				SHA256:    sha256Hex,
				State:     models.ExportObjectStateActive,
				CreatedAt: finishedAt,
				UpdatedAt: finishedAt,
			}
			if err := tx.Create(&artifactObj).Error; err != nil {
				return err
			}

			// 5. 仅向发起人写入唯一一条安全站内完成通知（绝不含行内容/筛选词/路径/凭据）。
			var completionNotifiedAt *time.Time
			if tx.Migrator().HasTable(&models.Notification{}) {
				initiatorID := current.InitiatorID
				notif := models.Notification{
					UserID:    &initiatorID,
					Type:      ExportNotificationTypeCompleted,
					Message:   buildExportCompletedNotificationMessage(current),
					Read:      false,
					CreatedAt: finishedAt,
				}
				if err := tx.Create(&notif).Error; err != nil {
					return err
				}
				createdNotif = &notif
				completionNotifiedAt = &finishedAt
			}

			// 6. 原子发布任务为 completed + file_status=ready，保留 export_job_scope_targets 供下载时持续复核。
			res := tx.Model(&models.ExportJob{}).
				Where(
					"id = ? AND status = ? AND lease_owner = ? AND lease_fence = ? AND stop_requested = ?",
					current.ID, models.ExportStatusRunning, job.LeaseOwner, job.LeaseFence, false,
				).
				Updates(map[string]any{
					"status":                 models.ExportStatusCompleted,
					"file_status":            models.ExportFileStatusReady,
					"written_rows":           current.RowCount,
					"artifact_object_id":     artifactObj.ID,
					"artifact_filename":      artifactFilename,
					"artifact_size_bytes":    sizeBytes,
					"artifact_sha256":        sha256Hex,
					"retention_hours":        retentionHours,
					"finished_at":            finishedAt,
					"expires_at":             expiresAt,
					"completion_notified_at": completionNotifiedAt,
					"lease_owner":            "",
					"lease_expires_at":       nil,
					"revision":               gorm.Expr("revision + 1"),
					"updated_at":             finishedAt,
				})
			if res.Error != nil {
				return res.Error
			}
			if res.RowsAffected != 1 {
				return errExportPublishLeaseLost
			}

			// 7. 解除快照对象活跃引用并标记为待清理。
			if err := markExportObjectPendingDeleteTx(tx, current.SnapshotObjectID, finishedAt); err != nil {
				return err
			}

			if err := tx.Where("id = ?", current.ID).First(&publishedJob).Error; err != nil {
				return err
			}
			return nil
		})

		if errors.Is(lastErr, errExportEpochStale) {
			epochRevoked = true
			break
		}
		if lastErr == nil || errors.Is(lastErr, errExportPublishAuthzFailed) || errors.Is(lastErr, errExportPublishLeaseLost) {
			break
		}
		if !isRetryableSQLiteLockErr(lastErr) {
			break
		}
		time.Sleep(time.Duration(attempt+1) * 10 * time.Millisecond)
	}

	if lastErr == nil {
		if w.onUpdate != nil {
			w.onUpdate(publishedJob, createdNotif)
		}
		return nil
	}

	// 发布事务已回滚或配置代次已失效：必须在事务外立即物理删除刚落盘但未被引用的成品文件，不留可下载孤儿。
	if delErr := w.store.Delete(artifactKey); delErr != nil {
		slog.Warn("failed to delete unreferenced export artifact after aborted publish", "job_id", job.ID, "error", sanitizeExportObjectError(delErr, w.store.Root))
	}

	if epochRevoked {
		return nil
	}
	if errors.Is(lastErr, errExportPublishAuthzFailed) {
		return w.stopRunningJobRevoked(ctx, job, authzReason)
	}
	if errors.Is(lastErr, errExportPublishLeaseLost) {
		return w.finalizeStoppedRunningJobIfOwned(ctx, job)
	}
	return lastErr
}

func (w *ExportWorker) stopRunningJobRevoked(ctx context.Context, job models.ExportJob, reasonCode string) error {
	if !w.epochValid() {
		return nil
	}
	if reasonCode == "" {
		reasonCode = models.ExportReasonPermissionRevoked
	}
	var updated bool
	var lastErr error
	for attempt := 0; attempt < 6; attempt++ {
		if !w.epochValid() {
			return nil
		}
		now := w.now()
		updated = false
		lastErr = w.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
			if err := w.verifyEpochTx(tx); err != nil {
				return err
			}
			res := tx.Model(&models.ExportJob{}).
				Where(
					"id = ? AND status = ? AND lease_owner = ? AND lease_fence = ?",
					job.ID, models.ExportStatusRunning, job.LeaseOwner, job.LeaseFence,
				).
				Updates(map[string]any{
					"status":           models.ExportStatusStopped,
					"stop_requested":   true,
					"file_status":      models.ExportFileStatusRevoked,
					"reason_code":      reasonCode,
					"finished_at":      now,
					"lease_owner":      "",
					"lease_expires_at": nil,
					"lease_fence":      gorm.Expr("lease_fence + 1"),
					"revision":         gorm.Expr("revision + 1"),
					"updated_at":       now,
				})
			if res.Error != nil {
				return res.Error
			}
			if res.RowsAffected != 1 {
				return nil
			}
			if err := markExportObjectPendingDeleteTx(tx, job.SnapshotObjectID, now); err != nil {
				return err
			}
			if err := deleteExportScopeTargetsTx(tx, job.ID); err != nil {
				return err
			}
			updated = true
			return nil
		})
		if errors.Is(lastErr, errExportEpochStale) {
			return nil
		}
		if lastErr == nil || !isRetryableSQLiteLockErr(lastErr) {
			break
		}
		time.Sleep(time.Duration(attempt+1) * 10 * time.Millisecond)
	}
	if lastErr != nil {
		return lastErr
	}
	if updated {
		w.emitUpdate(job.ID, nil)
	}
	return nil
}

func (w *ExportWorker) finalizeStoppedRunningJobIfOwned(ctx context.Context, job models.ExportJob) error {
	if !w.epochValid() {
		return nil
	}
	var updated bool
	var lastErr error
	for attempt := 0; attempt < 6; attempt++ {
		if !w.epochValid() {
			return nil
		}
		now := w.now()
		updated = false
		lastErr = w.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
			if err := w.verifyEpochTx(tx); err != nil {
				return err
			}
			q := tx.Where(
				"id = ? AND status = ? AND lease_owner = ? AND lease_fence = ? AND stop_requested = ?",
				job.ID, models.ExportStatusRunning, job.LeaseOwner, job.LeaseFence, true,
			)
			if sitecal.IsPostgres(tx) {
				q = q.Clauses(clause.Locking{Strength: "UPDATE"})
			}
			var current models.ExportJob
			if err := q.First(&current).Error; err != nil {
				if errors.Is(err, gorm.ErrRecordNotFound) {
					return nil
				}
				return err
			}
			fileStatus := models.ExportFileStatusUnavailable
			if current.FileStatus == models.ExportFileStatusRevoked {
				fileStatus = models.ExportFileStatusRevoked
			}
			reasonCode := current.ReasonCode
			if reasonCode == "" {
				reasonCode = ReasonCodeStoppedByUser
			}
			res := tx.Model(&models.ExportJob{}).
				Where(
					"id = ? AND status = ? AND lease_owner = ? AND lease_fence = ? AND stop_requested = ?",
					job.ID, models.ExportStatusRunning, job.LeaseOwner, job.LeaseFence, true,
				).
				Updates(map[string]any{
					"status":           models.ExportStatusStopped,
					"file_status":      fileStatus,
					"reason_code":      reasonCode,
					"finished_at":      now,
					"lease_owner":      "",
					"lease_expires_at": nil,
					"lease_fence":      gorm.Expr("lease_fence + 1"),
					"revision":         gorm.Expr("revision + 1"),
					"updated_at":       now,
				})
			if res.Error != nil {
				return res.Error
			}
			if res.RowsAffected != 1 {
				return nil
			}
			if err := markExportObjectPendingDeleteTx(tx, current.SnapshotObjectID, now); err != nil {
				return err
			}
			if err := deleteExportScopeTargetsTx(tx, current.ID); err != nil {
				return err
			}
			updated = true
			return nil
		})
		if errors.Is(lastErr, errExportEpochStale) {
			return nil
		}
		if lastErr == nil || !isRetryableSQLiteLockErr(lastErr) {
			break
		}
		time.Sleep(time.Duration(attempt+1) * 10 * time.Millisecond)
	}
	if lastErr != nil {
		return lastErr
	}
	if updated {
		w.emitUpdate(job.ID, nil)
	}
	return nil
}

func (w *ExportWorker) failRunningJob(ctx context.Context, job models.ExportJob, reasonCode string) error {
	if !w.epochValid() {
		return nil
	}
	if reasonCode == "" {
		reasonCode = models.ExportReasonGenerationFailed
	}
	var updated bool
	var lastErr error
	for attempt := 0; attempt < 6; attempt++ {
		if !w.epochValid() {
			return nil
		}
		now := w.now()
		updated = false
		lastErr = w.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
			if err := w.verifyEpochTx(tx); err != nil {
				return err
			}
			res := tx.Model(&models.ExportJob{}).
				Where(
					"id = ? AND status = ? AND lease_owner = ? AND lease_fence = ?",
					job.ID, models.ExportStatusRunning, job.LeaseOwner, job.LeaseFence,
				).
				Updates(map[string]any{
					"status":           models.ExportStatusFailed,
					"reason_code":      reasonCode,
					"file_status":      models.ExportFileStatusUnavailable,
					"finished_at":      now,
					"lease_owner":      "",
					"lease_expires_at": nil,
					"lease_fence":      gorm.Expr("lease_fence + 1"),
					"revision":         gorm.Expr("revision + 1"),
					"updated_at":       now,
				})
			if res.Error != nil {
				return res.Error
			}
			if res.RowsAffected != 1 {
				return nil
			}
			if err := markExportObjectPendingDeleteTx(tx, job.SnapshotObjectID, now); err != nil {
				return err
			}
			if err := deleteExportScopeTargetsTx(tx, job.ID); err != nil {
				return err
			}
			updated = true
			return nil
		})
		if errors.Is(lastErr, errExportEpochStale) {
			return nil
		}
		if lastErr == nil || !isRetryableSQLiteLockErr(lastErr) {
			break
		}
		time.Sleep(time.Duration(attempt+1) * 10 * time.Millisecond)
	}
	if lastErr != nil {
		return lastErr
	}
	if updated {
		w.emitUpdate(job.ID, nil)
	}
	return nil
}

func normalizeExportRequeueStatus(status string) string {
	if strings.EqualFold(strings.TrimSpace(status), models.ExportStatusWaitingWorker) {
		return models.ExportStatusWaitingWorker
	}
	return models.ExportStatusQueued
}

// RecoverExpiredExportJobs 仅扫描租约已过期的 claimed/running 导出任务并按阶段分类恢复，
// 未开始的 claimed 任务默认回队为 queued。
func RecoverExpiredExportJobs(db *gorm.DB, now time.Time) (int, error) {
	return RecoverExpiredExportJobsWithRequeueStatus(db, now, models.ExportStatusQueued)
}

// RecoverExpiredExportJobsWithRequeueStatus 仅扫描租约已过期的 claimed/running 导出任务并按阶段分类恢复：
// - 绝不触碰 queued 或 waiting_worker 任务（排队不算中断）；
// - stop_requested = true -> stopped + file_status=unavailable/revoked + 快照标 pending_delete；
// - generation_started = false -> 安全回队到 requeueStatus（queued 或 waiting_worker），保留原快照与范围依据；
// - generation_started = true -> 终态 interrupted（绝不回队或续跑），快照标 pending_delete。
func RecoverExpiredExportJobsWithRequeueStatus(db *gorm.DB, now time.Time, requeueStatus string) (int, error) {
	if db == nil || !db.Migrator().HasTable(&models.ExportJob{}) {
		return 0, nil
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}
	targetRequeueStatus := normalizeExportRequeueStatus(requeueStatus)

	leCond, leArg := sitecal.TimestampAtOrBeforeExpr(db, "lease_expires_at", now)
	var candidates []models.ExportJob
	if err := db.Where(
		"status IN ? AND lease_expires_at IS NOT NULL AND "+leCond,
		[]string{models.ExportStatusClaimed, models.ExportStatusRunning},
		leArg,
	).Order("id asc").Find(&candidates).Error; err != nil {
		return 0, err
	}

	recovered := 0
	for _, candidate := range candidates {
		won, err := recoverOneExpiredExportJob(db, candidate, now, targetRequeueStatus)
		if err != nil {
			return recovered, err
		}
		if won {
			recovered++
		}
	}
	return recovered, nil
}

func recoverOneExpiredExportJob(db *gorm.DB, candidate models.ExportJob, now time.Time, requeueStatus string) (bool, error) {
	var won bool
	var lastErr error
	for attempt := 0; attempt < 6; attempt++ {
		won = false
		lastErr = db.Transaction(func(tx *gorm.DB) error {
			leCond, leArg := sitecal.TimestampAtOrBeforeExpr(tx, "lease_expires_at", now)
			q := tx.Where(
				"id = ? AND status = ? AND lease_fence = ? AND lease_expires_at IS NOT NULL AND "+leCond,
				candidate.ID, candidate.Status, candidate.LeaseFence, leArg,
			)
			if sitecal.IsPostgres(tx) {
				q = q.Clauses(clause.Locking{Strength: "UPDATE"})
			}
			var current models.ExportJob
			if err := q.First(&current).Error; err != nil {
				if errors.Is(err, gorm.ErrRecordNotFound) {
					return nil
				}
				return err
			}

			var updates map[string]any
			releaseSnapshot := false

			switch {
			case current.StopRequested:
				fileStatus := models.ExportFileStatusUnavailable
				if current.FileStatus == models.ExportFileStatusRevoked {
					fileStatus = models.ExportFileStatusRevoked
				}
				reasonCode := current.ReasonCode
				if reasonCode == "" {
					reasonCode = ReasonCodeStoppedByUser
				}
				updates = map[string]any{
					"status":           models.ExportStatusStopped,
					"file_status":      fileStatus,
					"reason_code":      reasonCode,
					"finished_at":      now,
					"lease_owner":      "",
					"lease_expires_at": nil,
					"lease_fence":      gorm.Expr("lease_fence + 1"),
					"revision":         gorm.Expr("revision + 1"),
					"updated_at":       now,
				}
				releaseSnapshot = true
			case !current.GenerationStarted:
				updates = map[string]any{
					"status":           requeueStatus,
					"lease_owner":      "",
					"lease_expires_at": nil,
					"lease_fence":      gorm.Expr("lease_fence + 1"),
					"revision":         gorm.Expr("revision + 1"),
					"updated_at":       now,
				}
			default:
				updates = map[string]any{
					"status":           models.ExportStatusInterrupted,
					"reason_code":      models.ExportReasonGenerationInterrupted,
					"file_status":      models.ExportFileStatusUnavailable,
					"finished_at":      now,
					"lease_owner":      "",
					"lease_expires_at": nil,
					"lease_fence":      gorm.Expr("lease_fence + 1"),
					"revision":         gorm.Expr("revision + 1"),
					"updated_at":       now,
				}
				releaseSnapshot = true
			}

			res := tx.Model(&models.ExportJob{}).
				Where("id = ? AND status = ? AND lease_fence = ?", current.ID, current.Status, current.LeaseFence).
				Updates(updates)
			if res.Error != nil {
				return res.Error
			}
			if res.RowsAffected != 1 {
				return nil
			}
			if releaseSnapshot {
				if err := markExportObjectPendingDeleteTx(tx, current.SnapshotObjectID, now); err != nil {
					return err
				}
				if err := deleteExportScopeTargetsTx(tx, current.ID); err != nil {
					return err
				}
			}
			won = true
			return nil
		})
		if lastErr == nil || !isRetryableSQLiteLockErr(lastErr) {
			return won, lastErr
		}
		time.Sleep(time.Duration(attempt+1) * 10 * time.Millisecond)
	}
	return won, lastErr
}

// BackfillMissingExportNotifications 为已发布（completed）但尚未补齐完成通知的任务幂等补发站内通知，
// 绝不重新编码成品文件，也不修改 finished_at / expires_at。
func BackfillMissingExportNotifications(db *gorm.DB, now time.Time) (int, error) {
	created, err := backfillMissingExportNotifications(db, now)
	return len(created), err
}

func backfillMissingExportNotifications(db *gorm.DB, now time.Time) ([]backfilledExportNotification, error) {
	if db == nil || !db.Migrator().HasTable(&models.ExportJob{}) || !db.Migrator().HasTable(&models.Notification{}) {
		return nil, nil
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}

	var candidates []models.ExportJob
	if err := db.Where(
		"status = ? AND file_status = ? AND completion_notified_at IS NULL",
		models.ExportStatusCompleted, models.ExportFileStatusReady,
	).
		Order("id asc").
		Find(&candidates).Error; err != nil {
		return nil, err
	}
	if len(candidates) == 0 {
		return nil, nil
	}

	results := make([]backfilledExportNotification, 0, len(candidates))
	for _, candidate := range candidates {
		var item *backfilledExportNotification
		err := db.Transaction(func(tx *gorm.DB) error {
			q := tx.Where("id = ? AND status = ? AND completion_notified_at IS NULL", candidate.ID, models.ExportStatusCompleted)
			if sitecal.IsPostgres(tx) {
				q = q.Clauses(clause.Locking{Strength: "UPDATE"})
			}
			var current models.ExportJob
			if err := q.First(&current).Error; err != nil {
				if errors.Is(err, gorm.ErrRecordNotFound) {
					return nil
				}
				return err
			}

			// 已撤权或已过期的任务绝不补发下载提示通知；仅标记 completion_notified_at 避免反复扫描。
			skipNotify := current.FileStatus != models.ExportFileStatusReady ||
				(current.ExpiresAt != nil && !now.Before(*current.ExpiresAt))
			if !skipNotify {
				authzOK, _, authErr := VerifyExportJobAuthzTx(tx, &current, false)
				if authErr != nil {
					return authErr
				}
				skipNotify = !authzOK
			}
			if skipNotify {
				return tx.Model(&models.ExportJob{}).
					Where("id = ? AND status = ? AND completion_notified_at IS NULL", current.ID, models.ExportStatusCompleted).
					Updates(map[string]any{
						"completion_notified_at": now,
						"updated_at":             now,
					}).Error
			}

			msg := buildExportCompletedNotificationMessage(current)
			var existing models.Notification
			findErr := tx.Where(
				"user_id = ? AND type = ? AND message = ?",
				current.InitiatorID, ExportNotificationTypeCompleted, msg,
			).First(&existing).Error
			if findErr != nil && !errors.Is(findErr, gorm.ErrRecordNotFound) {
				return findErr
			}

			var newlyCreated *models.Notification
			if errors.Is(findErr, gorm.ErrRecordNotFound) {
				initiatorID := current.InitiatorID
				notif := models.Notification{
					UserID:    &initiatorID,
					Type:      ExportNotificationTypeCompleted,
					Message:   msg,
					Read:      false,
					CreatedAt: now,
				}
				if err := tx.Create(&notif).Error; err != nil {
					return err
				}
				newlyCreated = &notif
			}

			res := tx.Model(&models.ExportJob{}).
				Where("id = ? AND status = ? AND completion_notified_at IS NULL", current.ID, models.ExportStatusCompleted).
				Updates(map[string]any{
					"completion_notified_at": now,
					"updated_at":             now,
				})
			if res.Error != nil {
				return res.Error
			}
			if res.RowsAffected == 1 && newlyCreated != nil {
				current.CompletionNotifiedAt = &now
				current.UpdatedAt = now
				item = &backfilledExportNotification{
					Job:   current,
					Notif: *newlyCreated,
				}
			}
			return nil
		})
		if err != nil {
			return results, err
		}
		if item != nil {
			results = append(results, *item)
		}
	}
	return results, nil
}

// RunExpiredExportCleanup 将已到期的已发布导出成品逻辑标为 expired（保持任务 status = completed 不变），
// 同步将成品对象标为 pending_delete 并清理关联的 export_job_scope_targets。
func RunExpiredExportCleanup(db *gorm.DB, now time.Time) (int64, error) {
	if db == nil || !db.Migrator().HasTable(&models.ExportJob{}) {
		return 0, nil
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}

	var totalExpired int64
	for {
		var batchCount int
		var batchUpdated int64
		err := db.Transaction(func(tx *gorm.DB) error {
			expCond, expArg := sitecal.TimestampAtOrBeforeExpr(tx, "expires_at", now)
			q := tx.Model(&models.ExportJob{}).
				Where(
					"status = ? AND file_status = ? AND expires_at IS NOT NULL AND "+expCond,
					models.ExportStatusCompleted, models.ExportFileStatusReady, expArg,
				).
				Order("id asc").
				Limit(exportCleanupBatchSize)
			if sitecal.IsPostgres(tx) {
				q = q.Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"})
			}
			var expired []models.ExportJob
			if err := q.Find(&expired).Error; err != nil {
				return err
			}
			batchCount = len(expired)
			if batchCount == 0 {
				return nil
			}

			jobIDs := make([]uint, 0, len(expired))
			artifactIDSet := make(map[uint]struct{}, len(expired))
			for _, job := range expired {
				jobIDs = append(jobIDs, job.ID)
				if job.ArtifactObjectID != nil && *job.ArtifactObjectID > 0 {
					artifactIDSet[*job.ArtifactObjectID] = struct{}{}
				}
			}

			res := tx.Model(&models.ExportJob{}).
				Where("id IN ? AND status = ? AND file_status = ?", jobIDs, models.ExportStatusCompleted, models.ExportFileStatusReady).
				Updates(map[string]any{
					"file_status": models.ExportFileStatusExpired,
					"reason_code": models.ExportReasonFileExpired,
					"revision":    gorm.Expr("revision + 1"),
					"updated_at":  now,
				})
			if res.Error != nil {
				return res.Error
			}
			batchUpdated = res.RowsAffected

			if len(artifactIDSet) > 0 && tx.Migrator().HasTable(&models.ExportObject{}) {
				artifactIDs := make([]uint, 0, len(artifactIDSet))
				for id := range artifactIDSet {
					artifactIDs = append(artifactIDs, id)
				}
				slices.Sort(artifactIDs)
				if err := tx.Model(&models.ExportObject{}).
					Where("id IN ? AND state <> ?", artifactIDs, models.ExportObjectStateDeleted).
					Updates(map[string]any{
						"state":        models.ExportObjectStatePendingDelete,
						"delete_after": now,
						"updated_at":   now,
					}).Error; err != nil {
					return err
				}
			}

			if tx.Migrator().HasTable(&models.ExportJobScopeTarget{}) {
				if err := tx.Where("job_id IN ?", jobIDs).Delete(&models.ExportJobScopeTarget{}).Error; err != nil {
					return err
				}
			}
			return nil
		})
		if err != nil {
			return totalExpired, err
		}
		totalExpired += batchUpdated
		if batchCount < exportCleanupBatchSize {
			return totalExpired, nil
		}
	}
}

// RunExportObjectGCCleanup 分两阶段安全回收私有导出对象：
// 阶段 1：回收已标 pending_delete 且不再被活跃/排队任务或可下载成品引用的对象（物理删除成功才转 deleted）；
// 阶段 2：先全量加载 writing/active/pending_delete 引用集（失败即 fail-closed 停止），再按安全宽限期清理孤儿文件。
func RunExportObjectGCCleanup(db *gorm.DB, store *exportstore.Store, now time.Time, orphanMinAge time.Duration) (int, error) {
	if store == nil {
		return 0, nil
	}
	if db == nil {
		return 0, gorm.ErrInvalidDB
	}
	if !db.Migrator().HasTable(&models.ExportObject{}) {
		return 0, nil
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}

	hasJobsTable := db.Migrator().HasTable(&models.ExportJob{})
	activeJobStatuses := []string{
		models.ExportStatusQueued,
		models.ExportStatusWaitingWorker,
		models.ExportStatusClaimed,
		models.ExportStatusRunning,
	}

	// 阶段 1：回收 pending_delete 且到达 delete_after 的对象。
	delCond, delArg := sitecal.TimestampAtOrBeforeExpr(db, "delete_after", now)
	var pending []models.ExportObject
	if err := db.Where(
		"state = ? AND (delete_after IS NULL OR "+delCond+")",
		models.ExportObjectStatePendingDelete,
		delArg,
	).Order("id asc").Find(&pending).Error; err != nil {
		return 0, err
	}

	var deletedCount int
	var gcErrs []error

	for _, obj := range pending {
		if hasJobsTable {
			var refCount int64
			if err := db.Model(&models.ExportJob{}).
				Where(
					"(snapshot_object_id = ? AND status IN ?) OR (artifact_object_id = ? AND file_status = ?)",
					obj.ID, activeJobStatuses, obj.ID, models.ExportFileStatusReady,
				).
				Count(&refCount).Error; err != nil {
				return deletedCount, err
			}
			if refCount > 0 {
				// 仍被活跃/待排队任务或可下载成品引用，跳过保护。
				continue
			}
		}

		if delErr := store.Delete(obj.ObjectKey); delErr != nil {
			safeErr := sanitizeExportObjectError(delErr, store.Root)
			_ = db.Model(&models.ExportObject{}).
				Where("id = ? AND state = ?", obj.ID, models.ExportObjectStatePendingDelete).
				Updates(map[string]any{
					"last_error": safeErr,
					"updated_at": now,
				}).Error
			gcErrs = append(gcErrs, delErr)
			continue
		}

		res := db.Model(&models.ExportObject{}).
			Where("id = ? AND state = ?", obj.ID, models.ExportObjectStatePendingDelete).
			Updates(map[string]any{
				"state":      models.ExportObjectStateDeleted,
				"last_error": "",
				"updated_at": now,
			})
		if res.Error != nil {
			gcErrs = append(gcErrs, res.Error)
			continue
		}
		deletedCount++
	}

	// 阶段 2：先查询全部未删除对象构造完整引用集；若查询失败立即 fail-closed，绝不扫盘。
	var liveKeys []string
	if err := db.Model(&models.ExportObject{}).
		Where("state IN ?", []string{
			models.ExportObjectStateWriting,
			models.ExportObjectStateActive,
			models.ExportObjectStatePendingDelete,
		}).
		Pluck("object_key", &liveKeys).Error; err != nil {
		return deletedCount, err
	}

	referenced := make(map[string]struct{}, len(liveKeys))
	for _, key := range liveKeys {
		key = strings.TrimSpace(key)
		if key != "" {
			referenced[key] = struct{}{}
		}
	}

	orphanDeleted, orphanErrs := store.DeleteOrphans(now, orphanMinAge, referenced)
	deletedCount += orphanDeleted
	gcErrs = append(gcErrs, orphanErrs...)

	return deletedCount, errors.Join(gcErrs...)
}

func markExportObjectPendingDeleteTx(tx *gorm.DB, objectID *uint, now time.Time) error {
	if tx == nil || objectID == nil || *objectID == 0 || !tx.Migrator().HasTable(&models.ExportObject{}) {
		return nil
	}
	return tx.Model(&models.ExportObject{}).
		Where("id = ? AND state <> ?", *objectID, models.ExportObjectStateDeleted).
		Updates(map[string]any{
			"state":        models.ExportObjectStatePendingDelete,
			"delete_after": now,
			"updated_at":   now,
		}).Error
}

func deleteExportScopeTargetsTx(tx *gorm.DB, jobID uint) error {
	if tx == nil || jobID == 0 || !tx.Migrator().HasTable(&models.ExportJobScopeTarget{}) {
		return nil
	}
	return tx.Where("job_id = ?", jobID).Delete(&models.ExportJobScopeTarget{}).Error
}

func buildExportCompletedNotificationMessage(job models.ExportJob) string {
	ref := FormatExportTaskRef(job.Scope, job.ID)
	return fmt.Sprintf("导出任务 %s 已完成，请前往任务中心下载（限时保留）", ref)
}

func formatExportArtifactFilename(dataset string, finishedAt time.Time, format string) string {
	safeDataset := sanitizeExportFilenameToken(dataset, "export")
	safeFormat := sanitizeExportFilenameToken(strings.ToLower(format), models.ExportFormatCSV)
	return fmt.Sprintf("%s-%s.%s", safeDataset, finishedAt.UTC().Format("20060102-150405"), safeFormat)
}

func sanitizeExportFilenameToken(raw, fallback string) string {
	var b strings.Builder
	b.Grow(len(raw))
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		isValid := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-'
		if isValid {
			b.WriteByte(c)
		}
	}
	if b.Len() == 0 {
		return fallback
	}
	return b.String()
}

func sanitizeExportObjectError(err error, storeRoot string) string {
	if err == nil {
		return ""
	}
	var msg string
	var pathErr *os.PathError
	if errors.As(err, &pathErr) && pathErr.Err != nil {
		msg = fmt.Sprintf("%s failed: %v", pathErr.Op, pathErr.Err)
	} else {
		msg = err.Error()
		if storeRoot != "" {
			msg = strings.ReplaceAll(msg, storeRoot, "<export-store>")
			msg = strings.ReplaceAll(msg, filepath.ToSlash(storeRoot), "<export-store>")
		}
	}
	msg = strings.TrimSpace(msg)
	if len(msg) <= exportObjectLastErrorMaxLen {
		return msg
	}
	var b strings.Builder
	for _, r := range msg {
		if b.Len()+utf8.RuneLen(r) > exportObjectLastErrorMaxLen {
			break
		}
		b.WriteRune(r)
	}
	return b.String()
}
