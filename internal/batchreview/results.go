package batchreview

import (
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"jovemail/internal/models"
)

type TargetDTO struct {
	ID               uint   `json:"id"`
	Email            string `json:"email"`
	Expected         string `json:"expected,omitempty"`
	Revision         uint   `json:"revision,omitempty"`
	Status           string `json:"status"`
	Problem          string `json:"problem"`
	RoundID          *uint  `json:"round_id,omitempty"`
	OriginalStatus   string `json:"original_status,omitempty"`
	MessageAvailable bool   `json:"message_available"`
	Corrected        bool   `json:"corrected"`
}
type RoundDTO struct {
	ID        uint      `json:"id"`
	StartedAt time.Time `json:"started_at"`
	Deadline  time.Time `json:"deadline"`
	Status    string    `json:"status"`
	Total     int       `json:"total"`
	Confirmed int       `json:"confirmed"`
}
type KeyDTO struct {
	ID   uint   `json:"id"`
	Name string `json:"name"`
}
type CorrectionDTO struct {
	TargetID  uint      `json:"target_id"`
	Reason    string    `json:"reason"`
	CreatedAt time.Time `json:"created_at"`
	Action    string    `json:"action"`
}
type TaskDTO struct {
	ID              uint            `json:"id"`
	Name            string          `json:"name"`
	Mode            string          `json:"mode"`
	Sender          string          `json:"sender,omitempty"`
	Subject         string          `json:"subject,omitempty"`
	Contains        string          `json:"contains,omitempty"`
	DurationMinutes int             `json:"duration_minutes"`
	Status          string          `json:"status"`
	CreatedAt       time.Time       `json:"created_at"`
	FirstStartedAt  *time.Time      `json:"first_started_at,omitempty"`
	Total           int             `json:"total"`
	Confirmed       int             `json:"confirmed"`
	Pending         int             `json:"pending"`
	Targets         []TargetDTO     `json:"targets,omitempty" gorm:"-"`
	Rounds          []RoundDTO      `json:"rounds,omitempty" gorm:"-"`
	Keys            []KeyDTO        `json:"keys,omitempty" gorm:"-"`
	Corrections     []CorrectionDTO `json:"corrections,omitempty" gorm:"-"`
}

func summary(t models.BatchTask) TaskDTO {
	return TaskDTO{ID: t.ID, Name: t.Name, Mode: t.Mode, DurationMinutes: t.DurationMinutes, Status: t.Status, CreatedAt: t.CreatedAt, FirstStartedAt: t.FirstStartedAt}
}
func (s Service) List(owner uint) ([]TaskDTO, error) {
	out := []TaskDTO{}
	err := s.DB.Model(&models.BatchTask{}).Select(`batch_tasks.id,name,mode,duration_minutes,batch_tasks.status,batch_tasks.created_at,first_started_at,
		count(v.id) AS total,sum(CASE WHEN v.status = 'confirmed' THEN 1 ELSE 0 END) AS confirmed,sum(CASE WHEN v.status = 'pending' THEN 1 ELSE 0 END) AS pending`).
		Joins("LEFT JOIN batch_targets v ON v.task_id = batch_tasks.id").Where("batch_tasks.owner_id = ?", owner).Group("batch_tasks.id").Order("batch_tasks.id DESC").Scan(&out).Error
	return out, err
}

// 仅比较原信引用和现在的归属，不复查内容或改变已保存的结论。
func available(tx *gorm.DB, owner uint, items []models.BatchTarget, now time.Time) (map[string]uint, error) {
	out := map[string]uint{}
	for len(items) > 0 {
		n := min(pageSize, len(items))
		ids := make([]string, 0, n)
		for _, v := range items[:n] {
			if v.MessageID != "" {
				ids = append(ids, v.MessageID)
			}
		}
		items = items[n:]
		if len(ids) == 0 {
			continue
		}
		var messages []models.Message
		err := tx.Select("id,mailbox_id,expires_at").Where("owner_id = ? AND id IN ? AND remote_connection_id IS NULL", owner, ids).Find(&messages).Error
		if err != nil {
			return nil, err
		}
		for _, m := range messages {
			if m.MailboxID != nil && m.ExpiresAt.After(now) {
				out[m.ID] = *m.MailboxID
			}
		}
	}
	return out, nil
}
func (s Service) Detail(owner, id uint, now time.Time, delegated bool) (TaskDTO, error) {
	var out TaskDTO
	err := s.DB.Transaction(func(tx *gorm.DB) error {
		var t models.BatchTask
		if err := tx.Clauses(clause.Locking{Strength: "SHARE"}).Where("id = ? AND owner_id = ?", id, owner).First(&t).Error; err != nil {
			return err
		}
		out = summary(t)
		var rounds []models.BatchRound
		if err := tx.Where("task_id = ?", id).Order("id").Find(&rounds).Error; err != nil {
			return err
		}
		byID := make(map[uint]int, len(rounds))
		for i, r := range rounds {
			byID[r.ID] = i
			out.Rounds = append(out.Rounds, RoundDTO{ID: r.ID, StartedAt: r.StartedAt, Deadline: r.Deadline, Status: r.Status})
		}
		var items []models.BatchTarget
		if err := tx.Where("task_id = ?", id).Order("id").Find(&items).Error; err != nil {
			return err
		}
		boxes, err := ownedBoxes(tx, owner, items, now)
		if err != nil {
			return err
		}
		// 失去已绑定邮箱的权限后，整份委托停止披露。原信到期不影响本人保留任务结论。
		if delegated {
			for _, v := range items {
				if v.MailboxID != 0 && boxes[v.Email] != v.MailboxID {
					return gorm.ErrRecordNotFound
				}
			}
		}
		messages, err := available(tx, owner, items, now)
		if err != nil {
			return err
		}
		needsValue := requiresExpected(t.Mode, items)
		for _, v := range items {
			out.Total++
			if v.Status == "confirmed" {
				out.Confirmed++
			}
			if v.RoundID == nil {
				out.Pending++
				readiness(&v, boxes, needsValue)
			} else if i, ok := byID[*v.RoundID]; ok {
				out.Rounds[i].Total++
				if v.Status == "confirmed" {
					out.Rounds[i].Confirmed++
				}
			}
			row := TargetDTO{ID: v.ID, Email: v.Email, Status: v.Status, Problem: v.Problem, RoundID: v.RoundID, OriginalStatus: v.OriginalStatus, Corrected: v.Corrected, MessageAvailable: v.MessageID != "" && boxes[v.Email] == v.MailboxID && messages[v.MessageID] == v.MailboxID}
			if !delegated {
				row.Expected = v.Expected
				row.Revision = v.Revision
			}
			out.Targets = append(out.Targets, row)
		}
		// 委托仅返回汇总和逐项结果，不包含预期值、条件、更正理由、凭据或原信标识。
		if delegated {
			return nil
		}
		out.Sender = t.Sender
		out.Subject = t.Subject
		out.Contains = t.Contains
		if err := tx.Model(&models.APIKey{}).Select("id,name").Where("owner_id = ? AND batch_task_id = ?", owner, id).Order("id").Scan(&out.Keys).Error; err != nil {
			return err
		}
		return tx.Model(&models.BatchCorrection{}).Select("target_id,reason,created_at,action").Where("task_id = ?", id).Order("id").Scan(&out.Corrections).Error
	})
	if err != nil {
		return TaskDTO{}, err
	}
	return out, nil
}
func (s Service) Remove(owner, id uint) error {
	return s.DB.Transaction(func(tx *gorm.DB) error {
		var t models.BatchTask
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("id = ? AND owner_id = ?", id, owner).First(&t).Error; err != nil {
			return err
		}
		if err := tx.Where("batch_task_id = ?", id).Delete(&models.APIKey{}).Error; err != nil {
			return err
		}
		for _, m := range []any{&models.BatchCorrection{}, &models.BatchTarget{}, &models.BatchRound{}} {
			if err := tx.Where("task_id = ?", id).Delete(m).Error; err != nil {
				return err
			}
		}
		return tx.Delete(&t).Error
	})
}
