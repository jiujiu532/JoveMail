// Package batchreview 对本人持有的本站邮箱执行持久化收信核对。
package batchreview

import (
	"errors"
	"net/mail"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"jovemail/internal/models"
)

var (
	ErrInvalid  = errors.New("invalid batch input")
	ErrConflict = errors.New("batch state changed")
	ErrNotReady = errors.New("batch targets not ready")
)

const pageSize = 100
const DefaultGrace = 2 * time.Minute

type Service struct {
	DB    *gorm.DB
	Grace time.Duration
	// 以下可选字段用于 T17 独立 review Worker 的选主租约、配置代次隔离与跨进程事件桥接；
	// 零值时完全保持原有单体无租约全扫行为。
	InstanceID    string
	RoleMode      string
	RoleEpoch     int64
	UseRoleLease  bool
	LeaseTTL      time.Duration
	OnTaskUpdated func(task models.BatchTask)

	runtime *reviewRuntime
}

// NewService 创建预初始化共享运行态的批量核对服务，供后台循环 Run 与优雅排空 Drain 共享状态。
func NewService(cfg Service) *Service {
	if cfg.runtime == nil {
		cfg.runtime = &reviewRuntime{}
	}
	return &cfg
}

type TargetInput struct {
	Email    string `json:"email"`
	Expected string `json:"expected"`
}
type CreateInput struct {
	Name            string        `json:"name"`
	Mode            string        `json:"mode"`
	Sender          string        `json:"sender"`
	Subject         string        `json:"subject"`
	Contains        string        `json:"contains"`
	DurationMinutes int           `json:"duration_minutes"`
	Targets         []TargetInput `json:"targets"`
}
type StartInput struct {
	Split   bool          `json:"split"`
	Targets []TargetInput `json:"targets"`
}
type StopInput struct {
	RoundID uint `json:"round_id"`
}
type CorrectionInput struct {
	TargetID  uint   `json:"target_id"`
	Revision  uint   `json:"revision"`
	MessageID string `json:"message_id"`
	Reason    string `json:"reason"`
}

func cleanTargets(in []TargetInput) ([]TargetInput, error) {
	seen := make(map[string]string, len(in))
	out := make([]TargetInput, 0, len(in))
	for _, v := range in {
		v.Email = strings.ToLower(strings.TrimSpace(v.Email))
		v.Expected = strings.TrimSpace(v.Expected)
		addr, err := mail.ParseAddress(v.Email)
		if err != nil || addr.Address != v.Email || len(v.Email) > 320 || utf8.RuneCountInString(v.Expected) > 512 {
			return nil, ErrInvalid
		}
		if old, ok := seen[v.Email]; ok {
			if old != v.Expected {
				return nil, ErrInvalid
			}
			continue
		}
		seen[v.Email] = v.Expected
		out = append(out, v)
	}
	return out, nil
}

// 只信任当前持有的实体。停止新供应不会撤销未到期的持有权。
func ownedBoxes(db *gorm.DB, owner uint, targets []models.BatchTarget, now time.Time) (map[string]uint, error) {
	out := make(map[string]uint, len(targets))
	for len(targets) > 0 {
		n := min(pageSize, len(targets))
		addresses := make([]string, 0, n)
		for _, v := range targets[:n] {
			addresses = append(addresses, v.Email)
		}
		var boxes []models.Mailbox
		if err := models.ScopeActiveMailboxes(db, now).Select("id,email").Where("owner_id = ? AND email IN ?", owner, addresses).Find(&boxes).Error; err != nil {
			return nil, err
		}
		for _, b := range boxes {
			out[b.Email] = b.ID
		}
		targets = targets[n:]
	}
	return out, nil
}

// 逐址预期适用于整份精准任务，已完成轮次也参与判断。
func requiresExpected(mode string, items []models.BatchTarget) bool {
	if mode == "precise" {
		for _, v := range items {
			if v.Expected != "" || v.Problem == "missing_expected" {
				return true
			}
		}
	}
	return false
}

func readiness(v *models.BatchTarget, boxes map[string]uint, needsValue bool) {
	id := boxes[v.Email]
	v.Problem = ""
	if id == 0 || (v.MailboxID != 0 && v.MailboxID != id) {
		v.Problem = "mailbox_unavailable"
		return
	}
	v.MailboxID = id
	if needsValue && v.Expected == "" {
		v.Problem = "missing_expected"
	}
}
func (s Service) Create(owner uint, in CreateInput, now time.Time) (uint, error) {
	t := models.BatchTask{OwnerID: owner, Name: strings.TrimSpace(in.Name), Mode: in.Mode, Sender: strings.ToLower(strings.TrimSpace(in.Sender)), Subject: strings.TrimSpace(in.Subject), Contains: strings.TrimSpace(in.Contains), DurationMinutes: in.DurationMinutes, Status: "draft", CreatedAt: now}
	if owner == 0 || t.Name == "" || utf8.RuneCountInString(t.Name) > 160 || (t.Mode != "quick" && t.Mode != "precise") || t.DurationMinutes < 1 || t.DurationMinutes > 60*24*365 || len(t.Sender) > 320 || utf8.RuneCountInString(t.Subject) > 512 || utf8.RuneCountInString(t.Contains) > 512 || len(in.Targets) == 0 {
		return 0, ErrInvalid
	}
	clean, err := cleanTargets(in.Targets)
	if err != nil {
		return 0, err
	}
	err = s.DB.Transaction(func(tx *gorm.DB) error {
		if err := tx.Create(&t).Error; err != nil {
			return err
		}
		items := make([]models.BatchTarget, len(clean))
		for i, v := range clean {
			items[i] = models.BatchTarget{TaskID: t.ID, Email: v.Email, Expected: v.Expected, Status: "pending"}
		}
		perAddress := requiresExpected(t.Mode, items)
		boxes, err := ownedBoxes(tx, owner, items, now)
		if err != nil {
			return err
		}
		for i := range items {
			readiness(&items[i], boxes, perAddress)
		}
		return tx.CreateInBatches(&items, 50).Error
	})
	if err != nil {
		return 0, err
	}
	return t.ID, nil
}

// 写操作统一锁住任务，并以版本条件提交。SQLite 无行锁时也不能覆盖已提交的终止或更正。
func (s Service) change(owner, id uint, f func(*gorm.DB, *models.BatchTask) error) error {
	var updated models.BatchTask
	err := s.DB.Transaction(func(tx *gorm.DB) error {
		var t models.BatchTask
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("owner_id = ? AND id = ?", owner, id).First(&t).Error; err != nil {
			return err
		}
		if err := f(tx, &t); err != nil {
			return err
		}
		res := tx.Model(&models.BatchTask{}).Where("id = ? AND owner_id = ? AND revision = ?", id, owner, t.Revision).Updates(map[string]any{"first_started_at": t.FirstStartedAt, "status": t.Status, "revision": t.Revision + 1})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected != 1 {
			return ErrConflict
		}
		t.Revision++
		updated = t
		return nil
	})
	if err != nil {
		return err
	}
	// 仅在事务成功提交且释放锁后回调，供独立 Worker 写入跨进程任务事件。
	if s.OnTaskUpdated != nil {
		s.OnTaskUpdated(updated)
	}
	return nil
}
func (s Service) Start(owner, id uint, in StartInput, now time.Time) error {
	clean, err := cleanTargets(in.Targets)
	if err != nil {
		return err
	}
	return s.change(owner, id, func(tx *gorm.DB, t *models.BatchTask) error {
		if t.Status != "draft" && t.Status != "partial" {
			return ErrConflict
		}
		var items []models.BatchTarget
		if err := tx.Where("task_id = ?", id).Order("id").Find(&items).Error; err != nil {
			return err
		}
		updates := make(map[string]string, len(clean))
		for _, v := range clean {
			updates[v.Email] = v.Expected
		}
		for i := range items {
			v := &items[i]
			if v.RoundID != nil {
				continue
			}
			if expected, ok := updates[v.Email]; ok {
				if v.Expected != "" && expected != v.Expected {
					v.EvidenceFrom = &now
				}
				v.Expected = expected
				delete(updates, v.Email)
			}
		}
		if len(updates) != 0 {
			return ErrInvalid
		}
		perAddress := requiresExpected(t.Mode, items)
		pending := slices.DeleteFunc(items, func(v models.BatchTarget) bool { return v.RoundID != nil })
		boxes, err := ownedBoxes(tx, owner, pending, now)
		if err != nil {
			return err
		}
		if t.FirstStartedAt == nil {
			t.FirstStartedAt = &now
		}
		ready := 0
		for i := range pending {
			readiness(&pending[i], boxes, perAddress)
			if pending[i].Problem == "" {
				ready++
			}
		}
		if ready == 0 || (!in.Split && ready < len(pending)) {
			return ErrNotReady
		}
		grace := s.Grace
		if grace <= 0 {
			grace = DefaultGrace
		}
		deadline := now.Add(time.Duration(t.DurationMinutes) * time.Minute)
		r := models.BatchRound{TaskID: id, StartedAt: now, Deadline: deadline, CheckUntil: deadline.Add(grace), Status: "running"}
		if err := tx.Create(&r).Error; err != nil {
			return err
		}
		for i := range pending {
			v := &pending[i]
			if v.Problem == "" {
				v.Status = "waiting"
				v.RoundID = &r.ID
				if t.Mode == "quick" {
					v.EvidenceFrom = &now
				} else if v.EvidenceFrom == nil {
					v.EvidenceFrom = t.FirstStartedAt
				}
			}
			if err := tx.Model(v).Select("Expected", "MailboxID", "Status", "RoundID", "EvidenceFrom", "Problem").Updates(v).Error; err != nil {
				return err
			}
		}
		t.Status = "running"
		return nil
	})
}
