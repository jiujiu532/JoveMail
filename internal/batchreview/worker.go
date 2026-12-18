package batchreview

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"gorm.io/gorm"
	"jovemail/internal/models"
)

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

// 全站共用后台循环，按主键推进；单个任务故障不阻塞后面的任务。
func (s Service) Run(ctx context.Context) {
	s.DB = s.DB.WithContext(ctx)
	ticker := time.NewTicker(3 * time.Second)
	defer ticker.Stop()
	for {
		var cursor uint
		for ctx.Err() == nil {
			var tasks []models.BatchTask
			err := s.DB.Select("id,owner_id").Where("status IN ? AND id > ?", []string{"running", "checking"}, cursor).Order("id").Limit(pageSize).Find(&tasks).Error
			if err != nil {
				if ctx.Err() == nil {
					slog.Warn("batch tasks unavailable")
				}
				break
			}
			for _, t := range tasks {
				if ctx.Err() != nil {
					return
				}
				cursor = t.ID
				if err := s.Refresh(t.OwnerID, t.ID, time.Now().UTC()); err != nil && !errors.Is(err, ErrConflict) && !errors.Is(err, gorm.ErrRecordNotFound) && ctx.Err() == nil {
					slog.Warn("batch task refresh deferred", "task_id", t.ID)
				}
			}
			if len(tasks) < pageSize {
				break
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
