package batchreview

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	appdb "jovemail/internal/db"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

// DefaultLeaseTTL 为 review 扫描职责的角色级选主租约默认时长。
const DefaultLeaseTTL = 15 * time.Second

type reviewRuntime struct {
	mu         sync.Mutex
	draining   atomic.Bool
	loopCancel context.CancelFunc
	inFlight   sync.WaitGroup
	leaseHeld  bool
	leaseFence int64
}

var reviewRuntimeInitMu sync.Mutex

func (s *Service) ensureRuntime() *reviewRuntime {
	reviewRuntimeInitMu.Lock()
	defer reviewRuntimeInitMu.Unlock()
	if s.runtime == nil {
		s.runtime = &reviewRuntime{}
	}
	return s.runtime
}

func (s Service) nowUTC() time.Time {
	if s.DB != nil && s.DB.Config != nil && s.DB.NowFunc != nil {
		return s.DB.NowFunc().UTC()
	}
	return time.Now().UTC()
}

func active(status string) bool { return status == "running" || status == "checking" }

func decision(e evidence, r *models.BatchRound, now time.Time) (string, string) {
	switch {
	case e.selected != "" && !e.ambiguous && !e.pending && !e.unavailable && !now.After(r.CheckUntil):
		return "confirmed", ""
	case now.Before(r.Deadline):
		return "waiting", ""
	case e.pending && now.Before(r.CheckUntil):
		return "waiting", "processing"
	case e.pending || e.unavailable:
		return "incomplete", "evidence_unavailable"
	case e.ambiguous || e.possible:
		return "review", "ambiguous"
	case now.After(r.CheckUntil):
		return "incomplete", "check_timeout"
	default:
		return "missed", ""
	}
}

func finish(tx *gorm.DB, t *models.BatchTask, r *models.BatchRound, now time.Time, stop bool) error {
	if stop {
		if err := tx.Model(&models.BatchTarget{}).Where("task_id = ? AND round_id = ? AND status = ?", t.ID, r.ID, "waiting").Updates(map[string]any{"status": "stopped", "problem": ""}).Error; err != nil {
			return err
		}
	}
	var pending int64
	if err := tx.Model(&models.BatchTarget{}).Where("task_id = ? AND round_id IS NULL", t.ID).Count(&pending).Error; err != nil {
		return err
	}
	status := "completed"
	if stop {
		status = "stopped"
	}
	t.Status = status
	if pending > 0 {
		t.Status = "partial"
	}
	if err := tx.Model(&models.BatchTarget{}).Where("task_id = ? AND round_id = ?", t.ID, r.ID).Updates(map[string]any{"original_status": gorm.Expr("status"), "revision": gorm.Expr("revision + 1")}).Error; err != nil {
		return err
	}
	return tx.Model(r).Updates(map[string]any{"ended_at": now, "status": status}).Error
}

func (s Service) Stop(owner, id, roundID uint, now time.Time) error {
	if roundID == 0 {
		return ErrInvalid
	}
	return s.change(owner, id, func(tx *gorm.DB, t *models.BatchTask) error {
		if !active(t.Status) {
			return ErrConflict
		}
		var r models.BatchRound
		if err := tx.Where("task_id = ? AND ended_at IS NULL", id).First(&r).Error; err != nil {
			return err
		}
		if r.ID != roundID {
			return ErrConflict
		}
		return finish(tx, t, &r, now, true)
	})
}

// 大段的证据读取在写事务外完成。终止、更正或另一轮先提交后，旧结果整批作废。
func (s Service) Refresh(owner, id uint, now time.Time) error {
	var t models.BatchTask
	if err := s.DB.Where("id = ? AND owner_id = ?", id, owner).First(&t).Error; err != nil {
		return err
	}
	if !active(t.Status) {
		return nil
	}
	var r models.BatchRound
	if err := s.DB.Where("task_id = ? AND ended_at IS NULL", id).First(&r).Error; err != nil {
		return err
	}
	ledger := s.DB.Migrator().HasTable(&models.DeliveryEvidence{})
	statuses := []string{"waiting"}
	if t.Mode == "precise" {
		// 整轮结束前，其他目标仍在等待时也可能再收到独立的匹配信。
		statuses = append(statuses, "confirmed")
	}
	var cursor uint
	var changes []models.BatchTarget
	// 整轮是否还需核对和单项是否已经确认分别判断。每次扫描都重算，重启后也能收轮。
	waiting := false
	for {
		var targets []models.BatchTarget
		if err := s.DB.Where("task_id = ? AND round_id = ? AND status IN ? AND id > ?", id, r.ID, statuses, cursor).Order("id").Limit(pageSize).Find(&targets).Error; err != nil {
			return err
		}
		if len(targets) == 0 {
			break
		}
		boxes, err := ownedBoxes(s.DB, owner, targets, now)
		if err != nil {
			return err
		}
		// 等待期间仅对有来信或已确认的目标逐项核对，截止时检查全部未决项。
		hasMail := map[uint]bool{}
		if now.Before(r.Deadline) {
			boxIDs := make([]uint, 0, len(targets))
			for _, v := range targets {
				boxIDs = append(boxIDs, v.MailboxID)
			}
			var found []uint
			q := s.DB.Model(&models.Message{}).Where("remote_connection_id IS NULL AND owner_id = ? AND mailbox_id IN ?", owner, boxIDs)
			if t.FirstStartedAt == nil {
				return ErrConflict
			}
			if err := arrivalPage(q, *t.FirstStartedAt, now).Distinct("mailbox_id").Pluck("mailbox_id", &found).Error; err != nil {
				return err
			}
			for _, b := range found {
				hasMail[b] = true
			}
		}
		for _, v := range targets {
			cursor = v.ID
			if v.MailboxID == 0 || boxes[v.Email] != v.MailboxID || v.EvidenceFrom == nil {
				if v.Status == "confirmed" {
					continue
				}
				v.Status = "incomplete"
				v.Problem = "mailbox_unavailable"
			} else {
				if now.Before(r.Deadline) && !hasMail[v.MailboxID] && v.Status != "confirmed" {
					waiting = true
					continue
				}
				e, err := inspect(s.DB, &t, &v, &r, now, nil, ledger)
				if err != nil {
					return err
				}
				if v.Status == "confirmed" && !e.ambiguous && !e.pending && !e.unavailable {
					continue
				}
				status, problem := decision(e, &r, now)
				if status == "waiting" {
					waiting = true
					// 新来信尚未核完，保留原确认及其证据，供终止和后续匹配使用。
					if v.Status == "confirmed" {
						continue
					}
				}
				if status == v.Status && problem == v.Problem {
					continue
				}
				v.Status = status
				v.Problem = problem
				v.MessageID = ""
				if status == "confirmed" {
					v.MessageID = e.selected
				}
			}
			changes = append(changes, v)
		}
		if len(targets) < pageSize {
			break
		}
	}
	if waiting && len(changes) == 0 && (now.Before(r.Deadline) || t.Status == "checking") {
		return nil
	}
	return s.change(owner, id, func(tx *gorm.DB, current *models.BatchTask) error {
		if !active(current.Status) || current.Revision != t.Revision {
			return ErrConflict
		}
		boxes, err := ownedBoxes(tx, owner, changes, now)
		if err != nil {
			return err
		}
		for i := range changes {
			v := &changes[i]
			if boxes[v.Email] != v.MailboxID {
				v.Status = "incomplete"
				v.Problem = "mailbox_unavailable"
				v.MessageID = ""
			}
			if v.Status == "confirmed" {
				_, err := usableMessage(tx, owner, v, &r, v.MessageID, now)
				if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
					return err
				}
				if err != nil {
					v.Status = "incomplete"
					v.Problem = "evidence_unavailable"
					v.MessageID = ""
				}
			}
			if err := tx.Model(v).Where("status IN ? AND round_id = ?", statuses, r.ID).Select("Status", "Problem", "MessageID").Updates(v).Error; err != nil {
				return err
			}
		}
		if waiting {
			if now.Before(r.Deadline) {
				return nil
			}
			current.Status = "checking"
			return tx.Model(&r).Update("status", current.Status).Error
		}
		return finish(tx, current, &r, now, false)
	})
}

// RunOnce 执行一次批量核对活动任务全扫；
// 当启用 UseRoleLease 时先尝试获取/续期 review 角色选主租约，未获租约（被活节点持有或配置代次已回退）
// 直接返回 (false, nil) 跳过全扫。底层仍保留 BatchTask.Revision 乐观锁防止旧写覆盖。
func (s *Service) RunOnce(ctx context.Context) (bool, error) {
	if s == nil || s.DB == nil {
		return false, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return false, ctx.Err()
	}

	rt := s.ensureRuntime()
	rt.mu.Lock()
	if rt.draining.Load() {
		rt.mu.Unlock()
		return false, nil
	}
	rt.inFlight.Add(1)
	rt.mu.Unlock()
	defer rt.inFlight.Done()

	acquireLease := func() (bool, error) {
		ttl := s.LeaseTTL
		if ttl <= 0 {
			ttl = DefaultLeaseTTL
		}
		fence, acquired, err := appdb.TryAcquireWorkerRoleLease(
			s.DB.WithContext(ctx),
			models.WorkerRoleReview,
			s.InstanceID,
			s.RoleMode,
			s.RoleEpoch,
			ttl,
			s.nowUTC(),
		)
		if err != nil {
			return false, err
		}
		if !acquired {
			rt.mu.Lock()
			rt.leaseHeld = false
			rt.mu.Unlock()
			return false, nil
		}
		rt.mu.Lock()
		rt.leaseHeld = true
		rt.leaseFence = fence
		rt.mu.Unlock()
		return true, nil
	}

	if s.UseRoleLease {
		acquired, err := acquireLease()
		if err != nil || !acquired {
			return false, err
		}
	}

	scanSvc := *s
	scanSvc.DB = s.DB.WithContext(ctx)
	var cursor uint
	scanned := false
	for ctx.Err() == nil && !rt.draining.Load() {
		if cursor > 0 && s.UseRoleLease {
			acquired, err := acquireLease()
			if err != nil {
				return scanned, err
			}
			if !acquired {
				return scanned, nil
			}
		}
		var tasks []models.BatchTask
		err := scanSvc.DB.Select("id,owner_id").
			Where("status IN ? AND id > ?", []string{"running", "checking"}, cursor).
			Order("id").
			Limit(pageSize).
			Find(&tasks).Error
		if err != nil {
			if ctx.Err() == nil {
				slog.Warn("batch tasks unavailable")
			}
			return scanned, err
		}
		for _, t := range tasks {
			if ctx.Err() != nil || rt.draining.Load() {
				return scanned, ctx.Err()
			}
			cursor = t.ID
			scanned = true
			if err := scanSvc.Refresh(t.OwnerID, t.ID, scanSvc.nowUTC()); err != nil &&
				!errors.Is(err, ErrConflict) &&
				!errors.Is(err, gorm.ErrRecordNotFound) &&
				ctx.Err() == nil {
				slog.Warn("batch task refresh deferred", "task_id", t.ID)
			}
		}
		if len(tasks) < pageSize {
			break
		}
	}
	if s.UseRoleLease {
		return true, nil
	}
	return scanned, nil
}

// Drain 停止新的扫描轮次，等待当前在途 RunOnce 完成，并在启用角色租约时立即释放选主租约加速备用节点接管。
func (s *Service) Drain(ctx context.Context) error {
	if s == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	rt := s.ensureRuntime()
	rt.mu.Lock()
	rt.draining.Store(true)
	cancelLoop := rt.loopCancel
	rt.mu.Unlock()
	if cancelLoop != nil {
		cancelLoop()
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		rt.inFlight.Wait()
	}()

	select {
	case <-done:
	case <-ctx.Done():
		return ctx.Err()
	}

	if s.UseRoleLease && s.DB != nil && strings.TrimSpace(s.InstanceID) != "" {
		rt.mu.Lock()
		held := rt.leaseHeld
		fence := rt.leaseFence
		rt.leaseHeld = false
		rt.mu.Unlock()
		if held {
			if err := appdb.ReleaseWorkerRoleLease(s.DB.WithContext(ctx), models.WorkerRoleReview, s.InstanceID, fence, s.nowUTC()); err != nil {
				return err
			}
		}
	}
	return nil
}

// 全站共用后台循环，按主键推进；单个任务故障不阻塞后面的任务。
// 使用指针接收者确保未通过 NewService 预初始化的 &Service{} 也能在 Run 与 Drain 间共享运行态与租约句柄。
func (s *Service) Run(ctx context.Context) {
	if s == nil {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	rt := s.ensureRuntime()
	loopCtx, cancelLoop := context.WithCancel(ctx)
	// 在途一轮扫描不因排空取消循环而被强行掐断，配合 Drain 等待当前批次平稳收尾。
	workCtx := context.WithoutCancel(ctx)

	rt.mu.Lock()
	rt.loopCancel = cancelLoop
	rt.mu.Unlock()
	defer func() {
		cancelLoop()
		rt.mu.Lock()
		rt.loopCancel = nil
		rt.mu.Unlock()
	}()

	ticker := time.NewTicker(3 * time.Second)
	defer ticker.Stop()
	for {
		if loopCtx.Err() != nil || rt.draining.Load() {
			return
		}
		if _, err := s.RunOnce(workCtx); err != nil && loopCtx.Err() == nil && !rt.draining.Load() {
			slog.Warn("batch tasks unavailable")
		}
		if loopCtx.Err() != nil || rt.draining.Load() {
			return
		}
		select {
		case <-loopCtx.Done():
			return
		case <-ticker.C:
		}
	}
}
