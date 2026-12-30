package jobs

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/remotesync"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	// DefaultRefreshWorkerLeaseTTL 为持久刷新作业默认租约时长。
	DefaultRefreshWorkerLeaseTTL = 30 * time.Second
	// DefaultRefreshWorkerPollInterval 为刷新队列兜底轮询周期。
	DefaultRefreshWorkerPollInterval = 1 * time.Second
	// DefaultRefreshWorkerRecoverInterval 为过期租约周期恢复间隔。
	DefaultRefreshWorkerRecoverInterval = 5 * time.Second
)

// RefreshSyncFunc 封装单条连接的同步调用，便于测试注入确定性执行逻辑。
type RefreshSyncFunc func(ctx context.Context, connectionID, ownerID uint) (remotesync.Result, error)

// RefreshProgressHook 在持久刷新作业进度或终态落库提交后触发（仅作通知，不影响主事务）。
type RefreshProgressHook func(job models.RemoteRefreshJob, logEntry *models.RemoteRefreshLog)

// RefreshWorkerConfig 配置持久化刷新执行器。
type RefreshWorkerConfig struct {
	DB                  *gorm.DB
	InstanceID          string
	LeaseTTL            time.Duration
	PollInterval        time.Duration
	RecoverInterval     time.Duration
	UnknownIsolationTTL time.Duration
	ConnLeaseTTL        time.Duration
	// WaitingWorkerMode 为 true 时，排空释放回队与失租恢复回队均写回 waiting_worker，否则保持 queued。
	WaitingWorkerMode bool
	// CheckEpoch 在领单前、心跳续租与派发/提交前快速校验配置代次；返回 false 时停止领单并取消在途上下文。
	CheckEpoch func() bool
	// CheckEpochTx 在数据库写事务内及恢复入口原子核验职责配置代次；返回 false 或报错一律回滚拒领/拒提交。
	CheckEpochTx  func(tx *gorm.DB) (bool, error)
	SyncFunc      RefreshSyncFunc
	RunnerFactory func() *remotesync.Runner
	OnProgress    RefreshProgressHook
}

// RefreshWorker 负责持久刷新队列的原子领取、租约心跳续期、逐项派发与分类恢复。
type RefreshWorker struct {
	db                  *gorm.DB
	instanceID          string
	leaseTTL            time.Duration
	pollInterval        time.Duration
	recoverInterval     time.Duration
	unknownIsolationTTL time.Duration
	connLeaseTTL        time.Duration
	waitingWorkerMode   bool
	checkEpoch          func() bool
	checkEpochTx        func(tx *gorm.DB) (bool, error)
	syncFunc            RefreshSyncFunc
	runnerFactory       func() *remotesync.Runner
	onProgress          RefreshProgressHook

	notifyCh chan struct{}

	startOnce sync.Once
	mu        sync.Mutex
	draining  atomic.Bool
	loopCtx   context.Context
	runCancel context.CancelFunc
	workCtx   context.Context
	workStop  context.CancelFunc
	wg        sync.WaitGroup
}

type claimedRefreshJob struct {
	ID             uint
	OwnerID        uint
	Family         string
	Concurrency    int
	LeaseOwner     string
	LeaseFence     int64
	LeaseExpiresAt time.Time
}

type dispatchedRefreshItem struct {
	Item      models.RemoteRefreshJobItem
	ConnLease *remotesync.ConnectionSyncLease
}

var (
	errRefreshLeaseLost     = errors.New("refresh job lease lost")
	errRefreshEpochStale    = errors.New("refresh worker role epoch stale")
	errRefreshStopRequested = errors.New("refresh job stop requested")
	errRefreshNoMoreItems   = errors.New("no more not_started items")
	errRefreshItemSkipped   = errors.New("refresh item skipped")
)

func newWorkerToken(prefix string, byteLen int) string {
	buf := make([]byte, byteLen)
	if _, err := rand.Read(buf); err != nil {
		return fmt.Sprintf("%s-%d", prefix, time.Now().UTC().UnixNano())
	}
	return prefix + "-" + hex.EncodeToString(buf)
}

// NewRefreshWorker 创建持久化刷新队列执行器。
func NewRefreshWorker(cfg RefreshWorkerConfig) *RefreshWorker {
	instanceID := strings.TrimSpace(cfg.InstanceID)
	if instanceID == "" {
		instanceID = newWorkerToken("refresh-worker", 8)
	}
	leaseTTL := cfg.LeaseTTL
	if leaseTTL <= 0 {
		leaseTTL = DefaultRefreshWorkerLeaseTTL
	}
	pollInterval := cfg.PollInterval
	if pollInterval <= 0 {
		pollInterval = DefaultRefreshWorkerPollInterval
	}
	recoverInterval := cfg.RecoverInterval
	if recoverInterval <= 0 {
		recoverInterval = DefaultRefreshWorkerRecoverInterval
	}
	unknownIsolationTTL := cfg.UnknownIsolationTTL
	if unknownIsolationTTL <= 0 {
		unknownIsolationTTL = remotesync.DefaultUnknownIsolationTTL
	}
	connLeaseTTL := cfg.ConnLeaseTTL
	if connLeaseTTL <= 0 {
		connLeaseTTL = remotesync.DefaultConnectionSyncLeaseTTL
	}
	return &RefreshWorker{
		db:                  cfg.DB,
		instanceID:          instanceID,
		leaseTTL:            leaseTTL,
		pollInterval:        pollInterval,
		recoverInterval:     recoverInterval,
		unknownIsolationTTL: unknownIsolationTTL,
		connLeaseTTL:        connLeaseTTL,
		waitingWorkerMode:   cfg.WaitingWorkerMode,
		checkEpoch:          cfg.CheckEpoch,
		checkEpochTx:        cfg.CheckEpochTx,
		syncFunc:            cfg.SyncFunc,
		runnerFactory:       cfg.RunnerFactory,
		onProgress:          cfg.OnProgress,
		notifyCh:            make(chan struct{}, 1),
	}
}

func (w *RefreshWorker) epochValid() bool {
	return w == nil || w.checkEpoch == nil || w.checkEpoch()
}

func (w *RefreshWorker) verifyEpochTx(tx *gorm.DB) error {
	if w == nil || w.checkEpochTx == nil {
		return nil
	}
	ok, err := w.checkEpochTx(tx)
	if err != nil {
		return err
	}
	if !ok {
		return errRefreshEpochStale
	}
	return nil
}

func (w *RefreshWorker) checkEpochDB(ctx context.Context) (bool, error) {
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

func (w *RefreshWorker) loopDoneChan() <-chan struct{} {
	if w == nil {
		return nil
	}
	w.mu.Lock()
	lctx := w.loopCtx
	w.mu.Unlock()
	if lctx == nil {
		return nil
	}
	return lctx.Done()
}

func (w *RefreshWorker) loopStopping() bool {
	if w == nil {
		return false
	}
	w.mu.Lock()
	lctx := w.loopCtx
	w.mu.Unlock()
	return lctx != nil && lctx.Err() != nil
}

func (w *RefreshWorker) requeueStatus() string {
	if w != nil && w.waitingWorkerMode {
		return "waiting_worker"
	}
	return "queued"
}

func (w *RefreshWorker) emitProgress(jobID uint, logEntry *models.RemoteRefreshLog) {
	if w == nil || w.onProgress == nil || w.db == nil || jobID == 0 {
		return
	}
	var snapshot models.RemoteRefreshJob
	if err := w.db.Where("id = ?", jobID).First(&snapshot).Error; err != nil {
		return
	}
	w.onProgress(snapshot, logEntry)
}

// Notify 非阻塞唤醒后台领取循环立即检查新入队的刷新作业。
func (w *RefreshWorker) Notify() {
	if w == nil {
		return
	}
	select {
	case w.notifyCh <- struct{}{}:
	default:
	}
}

// Start 启动后台过期恢复循环与持久刷新领取循环（非阻塞，重复调用幂等）。
func (w *RefreshWorker) Start(ctx context.Context) {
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
		w.loopCtx = loopCtx
		w.runCancel = cancelLoop
		w.workCtx = workCtx
		w.workStop = cancelWork
		w.mu.Unlock()

		// 周期扫描过期租约并分类恢复。
		w.wg.Add(1)
		go func() {
			defer w.wg.Done()
			if _, err := w.RecoverOnce(loopCtx); err != nil && loopCtx.Err() == nil {
				slog.Warn("initial refresh lease recovery failed", "error", err)
			}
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
						slog.Warn("periodic refresh lease recovery failed", "error", err)
					}
				}
			}
		}()

		// 主领取与执行循环：接收 Notify 立即消费，同时按 pollInterval 兜底补扫。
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
					slog.Warn("refresh worker execution failed", "instance_id", w.instanceID, "error", err)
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

// Drain 停止继续领取新作业，并在 shutdownCtx 截止前等待当前在途作业安全排空退出。
func (w *RefreshWorker) Drain(shutdownCtx context.Context) error {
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

// RecoverOnce 执行一次过期租约分类恢复；若有任务重新回队，自动唤醒消费循环。
func (w *RefreshWorker) RecoverOnce(ctx context.Context) (int, error) {
	if w == nil || w.db == nil {
		return 0, nil
	}
	ok, err := w.checkEpochDB(ctx)
	if err != nil {
		return 0, err
	}
	if !ok {
		return 0, nil
	}
	n, err := RecoverExpiredRefreshJobsWithRequeueStatus(ctx, w.db, time.Now().UTC(), w.unknownIsolationTTL, w.requeueStatus())
	if n > 0 {
		w.Notify()
	}
	return n, err
}

// RunOnce 尝试原子领取 1 个可执行刷新作业并执行直至结束、停止、排空或失租。
func (w *RefreshWorker) RunOnce(ctx context.Context) (bool, error) {
	if w == nil || w.db == nil || w.draining.Load() || !w.epochValid() {
		return false, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return false, ctx.Err()
	}
	job, err := w.claimNextJob(ctx)
	if err != nil {
		return false, err
	}
	if job == nil {
		return false, nil
	}
	err = w.executeClaimedJob(ctx, *job)
	return true, err
}

func (w *RefreshWorker) claimNextJob(ctx context.Context) (*claimedRefreshJob, error) {
	if !w.db.Migrator().HasTable(&models.RemoteRefreshJob{}) || !w.db.Migrator().HasTable(&models.RemoteRefreshJobItem{}) {
		return nil, nil
	}
	isPostgres := w.db.Dialector != nil && w.db.Name() == "postgres"
	claimableStatuses := []string{"queued", "pending", "waiting_worker"}
	var claimed *claimedRefreshJob

	for attempt := 0; attempt < 6; attempt++ {
		if ctx.Err() != nil || w.draining.Load() || w.loopStopping() || !w.epochValid() {
			return nil, ctx.Err()
		}
		now := time.Now().UTC()
		leaseExpires := now.Add(w.leaseTTL).UTC()
		claimed = nil
		var contention bool

		err := w.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
			if err := w.verifyEpochTx(tx); err != nil {
				return err
			}
			var candidate models.RemoteRefreshJob
			if isPostgres {
				err := tx.Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"}).
					Where("has_persisted_items = ? AND status IN ? AND stop_requested = ? AND (available_at IS NULL OR available_at <= ?)",
						true, claimableStatuses, false, now).
					Order("id asc").
					First(&candidate).Error
				if errors.Is(err, gorm.ErrRecordNotFound) {
					return nil
				}
				if err != nil {
					return err
				}
			} else {
				var rows []models.RemoteRefreshJob
				if err := tx.Where("has_persisted_items = ? AND status IN ? AND stop_requested = ?",
					true, claimableStatuses, false).
					Order("id asc").
					Limit(16).
					Find(&rows).Error; err != nil {
					return err
				}
				found := false
				for _, row := range rows {
					if row.AvailableAt == nil || !row.AvailableAt.UTC().After(now) {
						candidate = row
						found = true
						break
					}
				}
				if !found {
					return nil
				}
			}

			newFence := candidate.LeaseFence + 1
			updates := map[string]any{
				"status":           "running",
				"lease_owner":      w.instanceID,
				"lease_fence":      newFence,
				"lease_expires_at": leaseExpires,
				"available_at":     nil,
				"revision":         gorm.Expr("revision + 1"),
				"updated_at":       now,
			}
			if candidate.StartedAt == nil {
				updates["started_at"] = now
			}
			res := tx.Model(&models.RemoteRefreshJob{}).
				Where("id = ? AND has_persisted_items = ? AND status IN ? AND stop_requested = ? AND lease_fence = ?",
					candidate.ID, true, claimableStatuses, false, candidate.LeaseFence).
				Updates(updates)
			if res.Error != nil {
				return res.Error
			}
			if res.RowsAffected != 1 {
				contention = true
				return nil
			}
			concurrency := candidate.Concurrency
			if concurrency <= 0 {
				concurrency = 20
			}
			if concurrency > 50 {
				concurrency = 50
			}
			claimed = &claimedRefreshJob{
				ID:             candidate.ID,
				OwnerID:        candidate.OwnerID,
				Family:         candidate.Family,
				Concurrency:    concurrency,
				LeaseOwner:     w.instanceID,
				LeaseFence:     newFence,
				LeaseExpiresAt: leaseExpires,
			}
			return nil
		})
		if err != nil {
			if errors.Is(err, errRefreshEpochStale) {
				return nil, nil
			}
			if isRetryableSQLiteLockErr(err) {
				time.Sleep(time.Duration(attempt+1) * 10 * time.Millisecond)
				continue
			}
			return nil, err
		}
		if claimed != nil || !contention {
			if claimed != nil {
				w.emitProgress(claimed.ID, nil)
			}
			return claimed, nil
		}
	}
	return claimed, nil
}

func (w *RefreshWorker) executeClaimedJob(ctx context.Context, job claimedRefreshJob) error {
	leaseCtx, cancelLease := context.WithCancel(ctx)
	defer cancelLease()

	var leaseLost atomic.Bool
	var leaseExpMu sync.Mutex
	currentLeaseExpires := job.LeaseExpiresAt

	// 启动后台心跳续租协程，周期为 leaseTTL / 3；失租或本地已过租期立即取消 leaseCtx 停派新项。
	heartbeatStop := make(chan struct{})
	heartbeatDone := make(chan struct{})
	go func() {
		defer close(heartbeatDone)
		interval := w.leaseTTL / 3
		if interval < 10*time.Millisecond {
			interval = 10 * time.Millisecond
		}
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-heartbeatStop:
				return
			case <-leaseCtx.Done():
				return
			case <-ticker.C:
				if !w.epochValid() {
					leaseLost.Store(true)
					cancelLease()
					return
				}
				now := time.Now().UTC()
				leaseExpMu.Lock()
				expiredLocally := !currentLeaseExpires.After(now)
				leaseExpMu.Unlock()
				if expiredLocally {
					leaseLost.Store(true)
					cancelLease()
					return
				}
				newExpires := now.Add(w.leaseTTL).UTC()
				renewed, err := w.renewJobLease(leaseCtx, job, newExpires, now)
				if err != nil || !renewed {
					leaseLost.Store(true)
					cancelLease()
					return
				}
				leaseExpMu.Lock()
				currentLeaseExpires = newExpires
				leaseExpMu.Unlock()
			}
		}
	}()

	hasLeaseTable := w.db.Migrator().HasTable(&models.RemoteConnectionSyncLease{})
	hasLogsTable := w.db.Migrator().HasTable(&models.RemoteRefreshLog{})
	hasConnsTable := w.db.Migrator().HasTable(&models.RemoteConnection{})

	syncFn := w.resolveSyncFunc()
	sem := make(chan struct{}, job.Concurrency)
	var itemWG sync.WaitGroup
	stoppedByDrain := false
	loopDone := w.loopDoneChan()

dispatchLoop:
	for {
		if leaseLost.Load() || leaseCtx.Err() != nil {
			break dispatchLoop
		}
		if !w.epochValid() {
			leaseLost.Store(true)
			cancelLease()
			break dispatchLoop
		}
		if w.draining.Load() || w.loopStopping() {
			stoppedByDrain = true
			break dispatchLoop
		}

		// 先获取并发名额再派发，防止超发或把未开始项提前推进为 running。
		select {
		case sem <- struct{}{}:
		case <-leaseCtx.Done():
			break dispatchLoop
		case <-loopDone:
			stoppedByDrain = true
			break dispatchLoop
		}

		if leaseLost.Load() || leaseCtx.Err() != nil || !w.epochValid() || w.draining.Load() || w.loopStopping() {
			<-sem
			if !w.epochValid() {
				leaseLost.Store(true)
				cancelLease()
			} else if w.draining.Load() || w.loopStopping() {
				stoppedByDrain = true
			}
			break dispatchLoop
		}

		dispatched, dispatchErr := w.dispatchNextItem(leaseCtx, job, hasConnsTable, hasLogsTable, hasLeaseTable)
		if dispatchErr != nil {
			<-sem
			switch {
			case errors.Is(dispatchErr, errRefreshItemSkipped):
				continue dispatchLoop
			case errors.Is(dispatchErr, errRefreshNoMoreItems):
				break dispatchLoop
			case errors.Is(dispatchErr, errRefreshStopRequested):
				break dispatchLoop
			case errors.Is(dispatchErr, errRefreshLeaseLost):
				leaseLost.Store(true)
				cancelLease()
				break dispatchLoop
			default:
				slog.Warn("refresh item dispatch failed", "job_id", job.ID, "error", dispatchErr)
				leaseLost.Store(true)
				cancelLease()
				break dispatchLoop
			}
		}

		itemWG.Add(1)
		go func(d dispatchedRefreshItem) {
			defer itemWG.Done()
			defer func() { <-sem }()

			itemCtx := leaseCtx
			if d.ConnLease != nil {
				itemCtx = remotesync.WithConnectionSyncLease(leaseCtx, *d.ConnLease)
			}
			result, syncErr := syncFn(itemCtx, d.Item.ConnectionID, job.OwnerID)

			// 失租或配置代次失效期间绝不将未决在途结果写回，交给分类恢复转为 unknown 并保持连接隔离。
			if leaseLost.Load() || ctx.Err() != nil || !w.epochValid() {
				return
			}
			if err := w.completeDispatchedItem(leaseCtx, job, d, result, syncErr, hasLogsTable, hasLeaseTable); err != nil {
				if errors.Is(err, errRefreshLeaseLost) {
					leaseLost.Store(true)
					cancelLease()
					return
				}
				slog.Warn("refresh item completion write failed", "job_id", job.ID, "item_id", d.Item.ID, "error", err)
			}
		}(dispatched)
	}

	itemWG.Wait()
	close(heartbeatStop)
	<-heartbeatDone

	if leaseLost.Load() || ctx.Err() != nil {
		return nil
	}
	return w.finalizeJob(ctx, job, stoppedByDrain)
}

func (w *RefreshWorker) resolveSyncFunc() RefreshSyncFunc {
	if w.syncFunc != nil {
		return w.syncFunc
	}
	return func(ctx context.Context, connectionID, ownerID uint) (remotesync.Result, error) {
		var runner *remotesync.Runner
		if w.runnerFactory != nil {
			runner = w.runnerFactory()
		} else {
			runner = &remotesync.Runner{DB: w.db}
		}
		return runner.SyncConnection(ctx, connectionID, ownerID)
	}
}

func (w *RefreshWorker) renewJobLease(ctx context.Context, job claimedRefreshJob, newExpires, now time.Time) (bool, error) {
	for attempt := 0; attempt < 3; attempt++ {
		var renewed bool
		var opErr error
		if w.checkEpochTx != nil {
			opErr = w.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
				if err := w.verifyEpochTx(tx); err != nil {
					return err
				}
				res := tx.Model(&models.RemoteRefreshJob{}).
					Where("id = ? AND status = ? AND lease_owner = ? AND lease_fence = ?",
						job.ID, "running", job.LeaseOwner, job.LeaseFence).
					Updates(map[string]any{
						"lease_expires_at": newExpires,
						"updated_at":       now,
					})
				if res.Error != nil {
					return res.Error
				}
				renewed = res.RowsAffected == 1
				return nil
			})
		} else {
			res := w.db.WithContext(ctx).Model(&models.RemoteRefreshJob{}).
				Where("id = ? AND status = ? AND lease_owner = ? AND lease_fence = ?",
					job.ID, "running", job.LeaseOwner, job.LeaseFence).
				Updates(map[string]any{
					"lease_expires_at": newExpires,
					"updated_at":       now,
				})
			opErr = res.Error
			renewed = res.RowsAffected == 1
		}
		if opErr != nil {
			if errors.Is(opErr, errRefreshEpochStale) {
				return false, nil
			}
			if isRetryableSQLiteLockErr(opErr) {
				time.Sleep(time.Duration(attempt+1) * 10 * time.Millisecond)
				continue
			}
			return false, opErr
		}
		return renewed, nil
	}
	return false, nil
}

func (w *RefreshWorker) dispatchNextItem(
	ctx context.Context,
	job claimedRefreshJob,
	hasConnsTable, hasLogsTable, hasLeaseTable bool,
) (dispatchedRefreshItem, error) {
	var dispatched dispatchedRefreshItem
	var lastErr error

	for attempt := 0; attempt < 6; attempt++ {
		if ctx.Err() != nil {
			return dispatchedRefreshItem{}, errRefreshLeaseLost
		}
		now := time.Now().UTC()
		dispatched = dispatchedRefreshItem{}
		var itemSkipped bool

		lastErr = w.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
			if err := w.verifyEpochTx(tx); err != nil {
				if errors.Is(err, errRefreshEpochStale) {
					return errRefreshLeaseLost
				}
				return err
			}
			var currentJob models.RemoteRefreshJob
			if err := tx.Where("id = ? AND status = ? AND lease_owner = ? AND lease_fence = ?",
				job.ID, "running", job.LeaseOwner, job.LeaseFence).
				First(&currentJob).Error; err != nil {
				if errors.Is(err, gorm.ErrRecordNotFound) {
					return errRefreshLeaseLost
				}
				return err
			}
			if currentJob.LeaseExpiresAt == nil || !currentJob.LeaseExpiresAt.UTC().After(now) {
				return errRefreshLeaseLost
			}
			if currentJob.StopRequested {
				return errRefreshStopRequested
			}

			var item models.RemoteRefreshJobItem
			q := tx.Where("job_id = ? AND state = ?", job.ID, models.RemoteRefreshItemNotStarted).
				Order("ordinal asc")
			if tx.Dialector != nil && tx.Name() == "postgres" {
				q = q.Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"})
			}
			if err := q.First(&item).Error; err != nil {
				if errors.Is(err, gorm.ErrRecordNotFound) {
					return errRefreshNoMoreItems
				}
				return err
			}

			// 实时复核连接资格（本人、同厂商、self_bound 且未删除）。
			eligible := false
			if hasConnsTable {
				var conn models.RemoteConnection
				if err := tx.Where("id = ?", item.ConnectionID).First(&conn).Error; err == nil {
					if conn.OwnerID == job.OwnerID &&
						models.RemoteProviderFamily(conn.ProviderKind) == job.Family &&
						conn.IsSelfBoundAccess() {
						eligible = true
					}
				} else if !errors.Is(err, gorm.ErrRecordNotFound) {
					return err
				}
			}
			if !eligible {
				if err := markItemSkippedTx(tx, job, item, refreshSkippedPublicError, hasLogsTable, now); err != nil {
					return err
				}
				// 必须返回 nil 提交跳过记录，否则事务回滚会导致死循环重复取同一项。
				itemSkipped = true
				return nil
			}

			attemptToken := newWorkerToken("att", 16)
			var connLeasePtr *remotesync.ConnectionSyncLease
			if hasLeaseTable {
				jobIDCopy := job.ID
				lease, leaseErr := remotesync.AcquireConnectionSyncLease(
					ctx,
					tx,
					item.ConnectionID,
					job.LeaseOwner,
					&jobIDCopy,
					attemptToken,
					w.connLeaseTTL,
					now,
				)
				if leaseErr != nil {
					if errors.Is(leaseErr, remotesync.ErrConnectionUnknownIsolated) || errors.Is(leaseErr, remotesync.ErrConnectionSyncBusy) {
						if err := markItemSkippedTx(tx, job, item, leaseErr.Error(), hasLogsTable, now); err != nil {
							return err
						}
						itemSkipped = true
						return nil
					}
					return leaseErr
				}
				connLeasePtr = &lease
			}

			upd := tx.Model(&models.RemoteRefreshJobItem{}).
				Where("id = ? AND job_id = ? AND state = ?", item.ID, job.ID, models.RemoteRefreshItemNotStarted).
				Updates(map[string]any{
					"state":         models.RemoteRefreshItemRunning,
					"attempt_token": attemptToken,
					"attempt_fence": job.LeaseFence,
					"started_at":    now,
					"updated_at":    now,
				})
			if upd.Error != nil {
				return upd.Error
			}
			if upd.RowsAffected != 1 {
				return errRefreshLeaseLost
			}
			item.State = models.RemoteRefreshItemRunning
			item.AttemptToken = attemptToken
			item.AttemptFence = job.LeaseFence
			item.StartedAt = &now
			dispatched = dispatchedRefreshItem{
				Item:      item,
				ConnLease: connLeasePtr,
			}
			return nil
		})

		if lastErr == nil && itemSkipped {
			return dispatchedRefreshItem{}, errRefreshItemSkipped
		}
		if lastErr == nil ||
			errors.Is(lastErr, errRefreshNoMoreItems) ||
			errors.Is(lastErr, errRefreshStopRequested) ||
			errors.Is(lastErr, errRefreshLeaseLost) {
			return dispatched, lastErr
		}
		if !isRetryableSQLiteLockErr(lastErr) {
			return dispatchedRefreshItem{}, lastErr
		}
		time.Sleep(time.Duration(attempt+1) * 10 * time.Millisecond)
	}
	return dispatchedRefreshItem{}, lastErr
}

func markItemSkippedTx(
	tx *gorm.DB,
	job claimedRefreshJob,
	item models.RemoteRefreshJobItem,
	publicErr string,
	hasLogsTable bool,
	now time.Time,
) error {
	var logID *uint
	if hasLogsTable {
		logRow := models.RemoteRefreshLog{
			JobID:        job.ID,
			OwnerID:      job.OwnerID,
			ConnectionID: item.ConnectionID,
			Address:      item.Address,
			Status:       "skipped",
			Error:        publicErr,
			CreatedAt:    now,
		}
		if err := tx.Create(&logRow).Error; err != nil {
			return err
		}
		logID = &logRow.ID
	}
	upd := tx.Model(&models.RemoteRefreshJobItem{}).
		Where("id = ? AND job_id = ? AND state = ?", item.ID, job.ID, models.RemoteRefreshItemNotStarted).
		Updates(map[string]any{
			"state":        models.RemoteRefreshItemSkipped,
			"log_id":       logID,
			"public_error": publicErr,
			"finished_at":  now,
			"updated_at":   now,
		})
	if upd.Error != nil {
		return upd.Error
	}
	if upd.RowsAffected != 1 {
		return errRefreshLeaseLost
	}
	jobUpd := tx.Model(&models.RemoteRefreshJob{}).
		Where("id = ? AND status = ? AND lease_owner = ? AND lease_fence = ?",
			job.ID, "running", job.LeaseOwner, job.LeaseFence).
		Updates(map[string]any{
			"skipped":    gorm.Expr("skipped + 1"),
			"revision":   gorm.Expr("revision + 1"),
			"updated_at": now,
		})
	if jobUpd.Error != nil {
		return jobUpd.Error
	}
	if jobUpd.RowsAffected != 1 {
		return errRefreshLeaseLost
	}
	return nil
}

func (w *RefreshWorker) completeDispatchedItem(
	ctx context.Context,
	job claimedRefreshJob,
	dispatched dispatchedRefreshItem,
	result remotesync.Result,
	syncErr error,
	hasLogsTable, hasLeaseTable bool,
) error {
	itemState := models.RemoteRefreshItemSucceeded
	counterCol := "succeeded"
	logStatus := "success"
	publicErr := ""
	source := result.Status

	if syncErr != nil {
		public, status := remotesync.ClassifyRemoteError(syncErr)
		if status == "" {
			status = "error"
		}
		if source == "" {
			source = "sync"
		}
		itemState = models.RemoteRefreshItemFailed
		counterCol = "failed"
		logStatus = status
		publicErr = public
	} else if !result.Complete {
		itemState = models.RemoteRefreshItemFailed
		counterCol = "failed"
		logStatus = result.StoppedReason
		if strings.TrimSpace(logStatus) == "" {
			logStatus = "incomplete"
		}
	}

	var lastErr error
	for attempt := 0; attempt < 6; attempt++ {
		if !w.epochValid() {
			return errRefreshLeaseLost
		}
		now := time.Now().UTC()
		lastErr = w.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
			if err := w.verifyEpochTx(tx); err != nil {
				if errors.Is(err, errRefreshEpochStale) {
					return errRefreshLeaseLost
				}
				return err
			}
			// 复核作业租约有效且未失租。
			var currentJob models.RemoteRefreshJob
			if err := tx.Where("id = ? AND status = ? AND lease_owner = ? AND lease_fence = ?",
				job.ID, "running", job.LeaseOwner, job.LeaseFence).
				First(&currentJob).Error; err != nil {
				if errors.Is(err, gorm.ErrRecordNotFound) {
					return errRefreshLeaseLost
				}
				return err
			}
			if currentJob.LeaseExpiresAt == nil || !currentJob.LeaseExpiresAt.UTC().After(now) {
				return errRefreshLeaseLost
			}

			// 先验证项仍处于本次 attempt_token + attempt_fence 的 running 状态（防恢复器转 unknown 后迟到覆盖）。
			var logID *uint
			if hasLogsTable {
				logRow := models.RemoteRefreshLog{
					JobID:        job.ID,
					OwnerID:      job.OwnerID,
					ConnectionID: dispatched.Item.ConnectionID,
					Address:      dispatched.Item.Address,
					Status:       logStatus,
					Imported:     result.Imported,
					Error:        publicErr,
					Source:       source,
					CreatedAt:    now,
				}
				if err := tx.Create(&logRow).Error; err != nil {
					return err
				}
				logID = &logRow.ID
			}

			itemUpd := tx.Model(&models.RemoteRefreshJobItem{}).
				Where("id = ? AND job_id = ? AND state = ? AND attempt_token = ? AND attempt_fence = ?",
					dispatched.Item.ID, job.ID, models.RemoteRefreshItemRunning, dispatched.Item.AttemptToken, dispatched.Item.AttemptFence).
				Updates(map[string]any{
					"state":        itemState,
					"log_id":       logID,
					"public_error": publicErr,
					"finished_at":  now,
					"updated_at":   now,
				})
			if itemUpd.Error != nil {
				return itemUpd.Error
			}
			if itemUpd.RowsAffected != 1 {
				return errRefreshLeaseLost
			}

			jobUpd := tx.Model(&models.RemoteRefreshJob{}).
				Where("id = ? AND status = ? AND lease_owner = ? AND lease_fence = ?",
					job.ID, "running", job.LeaseOwner, job.LeaseFence).
				Updates(map[string]any{
					counterCol:   gorm.Expr(counterCol + " + 1"),
					"revision":   gorm.Expr("revision + 1"),
					"updated_at": now,
				})
			if jobUpd.Error != nil {
				return jobUpd.Error
			}
			if jobUpd.RowsAffected != 1 {
				return errRefreshLeaseLost
			}

			if hasLeaseTable && dispatched.ConnLease != nil {
				if err := remotesync.ReleaseConnectionSyncLease(
					ctx,
					tx,
					dispatched.ConnLease.ConnectionID,
					dispatched.ConnLease.Holder,
					dispatched.ConnLease.AttemptToken,
					dispatched.ConnLease.Fence,
				); err != nil {
					return err
				}
			}
			return nil
		})
		if lastErr == nil || errors.Is(lastErr, errRefreshLeaseLost) {
			if lastErr == nil {
				w.emitProgress(job.ID, nil)
			}
			return lastErr
		}
		if !isRetryableSQLiteLockErr(lastErr) {
			return lastErr
		}
		time.Sleep(time.Duration(attempt+1) * 10 * time.Millisecond)
	}
	return lastErr
}

func (w *RefreshWorker) finalizeJob(ctx context.Context, job claimedRefreshJob, stoppedByDrain bool) error {
	if !w.epochValid() {
		return nil
	}
	var lastErr error
	for attempt := 0; attempt < 6; attempt++ {
		if !w.epochValid() {
			return nil
		}
		now := time.Now().UTC()
		lastErr = w.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
			if err := w.verifyEpochTx(tx); err != nil {
				return err
			}
			var currentJob models.RemoteRefreshJob
			if err := tx.Where("id = ? AND status = ? AND lease_owner = ? AND lease_fence = ?",
				job.ID, "running", job.LeaseOwner, job.LeaseFence).
				First(&currentJob).Error; err != nil {
				if errors.Is(err, gorm.ErrRecordNotFound) {
					return nil
				}
				return err
			}
			if currentJob.LeaseExpiresAt == nil || !currentJob.LeaseExpiresAt.UTC().After(now) {
				return nil
			}

			var notStartedCount int64
			if err := tx.Model(&models.RemoteRefreshJobItem{}).
				Where("job_id = ? AND state = ?", job.ID, models.RemoteRefreshItemNotStarted).
				Count(&notStartedCount).Error; err != nil {
				return err
			}
			var runningCount int64
			if err := tx.Model(&models.RemoteRefreshJobItem{}).
				Where("job_id = ? AND state = ?", job.ID, models.RemoteRefreshItemRunning).
				Count(&runningCount).Error; err != nil {
				return err
			}

			// 若已请求停止：将剩余未开始项全部置 canceled 并终态收尾为 stopped。
			if currentJob.StopRequested {
				if notStartedCount > 0 {
					if err := tx.Model(&models.RemoteRefreshJobItem{}).
						Where("job_id = ? AND state = ?", job.ID, models.RemoteRefreshItemNotStarted).
						Updates(map[string]any{
							"state":       models.RemoteRefreshItemCanceled,
							"finished_at": now,
							"updated_at":  now,
						}).Error; err != nil {
						return err
					}
				}
				return tx.Model(&models.RemoteRefreshJob{}).
					Where("id = ? AND status = ? AND lease_owner = ? AND lease_fence = ?",
						job.ID, "running", job.LeaseOwner, job.LeaseFence).
					Updates(map[string]any{
						"status":           "stopped",
						"reason_code":      ReasonCodeStoppedByUser,
						"lease_owner":      "",
						"lease_expires_at": nil,
						"lease_fence":      gorm.Expr("lease_fence + 1"),
						"available_at":     nil,
						"finished_at":      now,
						"revision":         gorm.Expr("revision + 1"),
						"updated_at":       now,
					}).Error
			}

			// 进程平滑排空且无在途残留但仍有未开始项：释放租约并平稳回队，便于新实例立即接手。
			if stoppedByDrain && runningCount == 0 && notStartedCount > 0 {
				return tx.Model(&models.RemoteRefreshJob{}).
					Where("id = ? AND status = ? AND lease_owner = ? AND lease_fence = ?",
						job.ID, "running", job.LeaseOwner, job.LeaseFence).
					Updates(map[string]any{
						"status":           w.requeueStatus(),
						"lease_owner":      "",
						"lease_expires_at": nil,
						"lease_fence":      gorm.Expr("lease_fence + 1"),
						"available_at":     now,
						"revision":         gorm.Expr("revision + 1"),
						"updated_at":       now,
					}).Error
			}

			if notStartedCount > 0 || runningCount > 0 {
				return nil
			}

			reasonCode := ""
			if currentJob.Unknown > 0 {
				reasonCode = ReasonCodeCompletedWithUnknown
			}
			return tx.Model(&models.RemoteRefreshJob{}).
				Where("id = ? AND status = ? AND lease_owner = ? AND lease_fence = ?",
					job.ID, "running", job.LeaseOwner, job.LeaseFence).
				Updates(map[string]any{
					"status":           "completed",
					"reason_code":      reasonCode,
					"lease_owner":      "",
					"lease_expires_at": nil,
					"lease_fence":      gorm.Expr("lease_fence + 1"),
					"available_at":     nil,
					"finished_at":      now,
					"revision":         gorm.Expr("revision + 1"),
					"updated_at":       now,
				}).Error
		})
		if errors.Is(lastErr, errRefreshEpochStale) {
			return nil
		}
		if lastErr == nil || !isRetryableSQLiteLockErr(lastErr) {
			if lastErr == nil {
				w.emitProgress(job.ID, nil)
			}
			return lastErr
		}
		time.Sleep(time.Duration(attempt+1) * 10 * time.Millisecond)
	}
	return lastErr
}
