package batchreview

import (
	"encoding/json"
	"net/mail"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"gorm.io/gorm"
	"jovemail/internal/models"
)

type Candidate struct {
	ID          string    `json:"id"`
	Subject     string    `json:"subject"`
	FromAddress string    `json:"from_address"`
	AcceptedAt  time.Time `json:"accepted_at"`
}

// 编号完整匹配，避免 PO-7 匹配 PO-70 或 XPO-7。
func hasValue(text, expected string) bool {
	if expected == "" {
		return true
	}
	part := func(r rune) bool {
		return unicode.IsLetter(r) && !unicode.Is(unicode.Han, r) || unicode.IsDigit(r) || r == '_' || r == '-'
	}
	for start := 0; start < len(text); {
		pos := strings.Index(text[start:], expected)
		if pos < 0 {
			return false
		}
		pos += start
		end := pos + len(expected)
		before, _ := utf8.DecodeLastRuneInString(text[:pos])
		after, _ := utf8.DecodeRuneInString(text[end:])
		if !part(before) && !part(after) {
			return true
		}
		start = pos + 1
	}
	return false
}
func eventID(headers string) string {
	var h mail.Header
	if json.Unmarshal([]byte(headers), &h) != nil {
		return ""
	}
	return strings.TrimSpace(h.Get("Message-ID"))
}
func common(t *models.BatchTask, m *models.Message) bool {
	if t.Sender != "" && !strings.EqualFold(t.Sender, m.FromAddress) {
		return false
	}
	if t.Subject != "" && !strings.Contains(strings.ToLower(m.Subject), strings.ToLower(t.Subject)) {
		return false
	}
	return t.Contains == "" || strings.Contains(strings.ToLower(m.TextContent), strings.ToLower(t.Contains))
}
func source(tx *gorm.DB, owner uint, v *models.BatchTarget) *gorm.DB {
	return tx.Model(&models.Message{}).Where("remote_connection_id IS NULL AND owner_id = ? AND mailbox_id = ? AND recipient = ?", owner, v.MailboxID, v.Email)
}

// 接收区间左闭右开，手动终止后不能挑选后来收到的信。
func inRange(at *time.Time, v *models.BatchTarget, r *models.BatchRound, now time.Time) bool {
	return at != nil && !at.Before(*v.EvidenceFrom) && at.Before(r.Deadline) &&
		(r.EndedAt == nil || at.Before(*r.EndedAt)) && !at.After(now)
}

// SQLite 先按绝对时间缩小范围，保留两端的同毫秒记录，由 inRange 精确判定。
func arrivalPage(q *gorm.DB, from, through time.Time) *gorm.DB {
	if q.Dialector.Name() == "sqlite" {
		return q.Where("julianday(accepted_at) BETWEEN julianday(?) AND julianday(?)", from.UTC(), through.UTC())
	}
	return q.Where("accepted_at BETWEEN ? AND ?", from, through)
}

// 只扫描时间列，发现第一条区间内记录就返回。列名仅来自内部固定调用。
func hasArrival(q *gorm.DB, column string, v *models.BatchTarget, r *models.BatchRound, now time.Time) (bool, error) {
	if q.Dialector.Name() == "sqlite" {
		q = q.Where("julianday("+column+") BETWEEN julianday(?) AND julianday(?)", v.EvidenceFrom.UTC(), r.Deadline.UTC())
	} else {
		q = q.Where(column+" >= ? AND "+column+" < ?", v.EvidenceFrom, r.Deadline)
	}
	return anyTime(q, column, func(at time.Time) bool { return inRange(&at, v, r, now) })
}

func anyTime(q *gorm.DB, column string, matches func(time.Time) bool) (bool, error) {
	rows, err := q.Select(column).Rows()
	if err != nil {
		return false, err
	}
	defer rows.Close()
	for rows.Next() {
		var at time.Time
		if err := rows.Scan(&at); err != nil {
			return false, err
		}
		if matches(at) {
			return true, nil
		}
	}
	return false, rows.Err()
}

func usableMessage(tx *gorm.DB, owner uint, v *models.BatchTarget, r *models.BatchRound, id string, now time.Time) (models.Message, error) {
	var m models.Message
	err := source(tx, owner, v).Select("id,accepted_at,expires_at,from_address,subject,text_content").Where("id = ?", id).First(&m).Error
	if err == nil && (!inRange(m.AcceptedAt, v, r, now) || !m.ExpiresAt.After(now)) {
		err = gorm.ErrRecordNotFound
	}
	return m, err
}

func priorDelivery(tx *gorm.DB, owner uint, v *models.BatchTarget, m *models.Message, ledger bool) (string, bool, error) {
	fingerprint := models.DeliveryFingerprint(*m)
	if ledger {
		var recorded models.DeliveryEvidence
		res := tx.Select("fingerprint").Where("owner_id = ? AND mailbox_id = ? AND message_id = ?", owner, v.MailboxID, m.ID).Limit(1).Find(&recorded)
		if res.Error != nil {
			return "", false, res.Error
		}
		if res.RowsAffected != 0 {
			fingerprint = recorded.Fingerprint
		}
		if fingerprint == "" {
			return "", false, nil
		}
		q := tx.Model(&models.DeliveryEvidence{}).Where("owner_id = ? AND mailbox_id = ? AND fingerprint = ? AND message_id <> ?", owner, v.MailboxID, fingerprint, m.ID)
		repeat, err := anyTime(q, "accepted_at", v.EvidenceFrom.After)
		if err != nil || repeat || res.RowsAffected != 0 {
			return fingerprint, repeat, err
		}
	}
	if fingerprint == "" {
		return "", false, nil
	}
	// 没有持久记录时，仍检查同一邮箱里保留的原信和软删除记录。
	encoded, err := json.Marshal(eventID(m.HeadersJSON))
	if err != nil {
		return "", false, err
	}
	escaped := strings.NewReplacer("!", "!!", "%", "!%", "_", "!_").Replace(string(encoded))
	q := source(tx, owner, v).Unscoped().Where("id <> ? AND accepted_at IS NOT NULL AND from_address = ? AND headers_json LIKE ? ESCAPE '!'", m.ID, m.FromAddress, "%"+escaped+"%")
	repeat, err := anyTime(q, "accepted_at", v.EvidenceFrom.After)
	return fingerprint, repeat, err
}

type evidence struct {
	selected    string
	ambiguous   bool
	possible    bool
	unavailable bool
	pending     bool
}

// 分页读取证据，正文只在当前页参与匹配。候选详情仅用于本人主动核对。
func inspect(tx *gorm.DB, t *models.BatchTask, v *models.BatchTarget, r *models.BatchRound, now time.Time, candidates *[]Candidate, ledger bool) (evidence, error) {
	var e evidence
	confirmed := candidates == nil && v.Status == "confirmed"
	if candidates == nil && (t.Mode == "precise" || !now.Before(r.Deadline)) {
		// 必须先观察在途状态。处理器同事务提交消息和完成标记，若它在读取消息期间
		// 完成，本轮至少仍保留待补核状态，下一次扫描即可读到已提交消息。
		q := tx.Model(&models.InboundSpoolItem{}).Where("mailbox_id = ? AND owner_id = ? AND recipient = ?", v.MailboxID, t.OwnerID, v.Email)
		messages := source(tx, t.OwnerID, v).Select("1").Where("messages.id = inbound_spool_items.message_id AND messages.accepted_at IS NOT NULL")
		q = q.Where("status <> ? OR NOT EXISTS (?)", models.SpoolStatusCompleted, messages)
		if confirmed {
			// 原信失效不撤销已确认结论，只检查其余到站记录。
			q = q.Where("message_id <> ?", v.MessageID)
		}
		pending, err := hasArrival(q, "created_at", v, r, now)
		if err != nil {
			return e, err
		}
		e.pending = pending
	}
	var last, event string
	through := r.Deadline
	if now.Before(through) {
		through = now
	}
	for {
		q := arrivalPage(source(tx, t.OwnerID, v).Unscoped(), *v.EvidenceFrom, through)
		if last != "" {
			q = q.Where("id > ?", last)
		}
		var page []models.Message
		err := q.Select("id,subject,from_address,text_content,accepted_at,deleted_at,expires_at,headers_json").Order("id").Limit(8).Find(&page).Error
		if err != nil {
			return e, err
		}
		for i := range page {
			m := &page[i]
			last = m.ID
			if !inRange(m.AcceptedAt, v, r, now) {
				continue
			}
			if confirmed && m.ID == v.MessageID {
				continue
			}
			if m.DeletedAt.Valid || !m.ExpiresAt.After(now) {
				e.unavailable = true
				continue
			}
			if !common(t, m) {
				continue
			}
			if candidates != nil {
				if eligibleForCorrection(m, v.Expected) {
					*candidates = append(*candidates, Candidate{m.ID, m.Subject, m.FromAddress, *m.AcceptedAt})
				}
				continue
			}
			if t.Mode == "quick" {
				if hasValue(m.Subject, v.Expected) || hasValue(m.TextContent, v.Expected) {
					// 快速模式只要求存在一封匹配的新信。
					return evidence{selected: m.ID}, nil
				}
				continue
			}
			match, possible := attribution(m, v.Expected)
			if !match {
				e.possible = e.possible || possible
				continue
			}
			messageEvent, repeat, err := priorDelivery(tx, t.OwnerID, v, m, ledger)
			if err != nil {
				return e, err
			}
			if repeat {
				e.possible = true
				continue
			}
			if e.selected != "" && (messageEvent == "" || event != messageEvent) {
				e.ambiguous = true
				continue
			}
			e.selected = m.ID
			event = messageEvent
		}
		if len(page) < 8 {
			break
		}
	}
	if candidates != nil {
		return e, nil
	}
	if confirmed && e.selected != "" && !e.ambiguous {
		// 原信可能已被清理。只有持久指纹一致，才能把后来匹配的信视为同一次投递。
		e.ambiguous = true
		if ledger && event != "" {
			var same int64
			if err := tx.Model(&models.DeliveryEvidence{}).Where("owner_id = ? AND mailbox_id = ? AND message_id = ? AND fingerprint = ?", t.OwnerID, v.MailboxID, v.MessageID, event).Count(&same).Error; err != nil {
				return e, err
			}
			e.ambiguous = same == 0
		}
	}
	if now.Before(r.Deadline) && e.selected == "" && !confirmed {
		return e, nil
	}
	var uncertain int64
	q := source(tx, t.OwnerID, v).Unscoped().Where("accepted_at IS NULL")
	if tx.Dialector.Name() == "sqlite" {
		q = q.Where("julianday(created_at) >= julianday(?)", v.EvidenceFrom.UTC())
	} else {
		q = q.Where("created_at >= ?", v.EvidenceFrom)
	}
	if err := q.Count(&uncertain).Error; err != nil {
		return e, err
	}
	e.unavailable = e.unavailable || !ledger || uncertain > 0 || v.EvidenceFrom.Before(now.Add(-models.DeliveryEvidenceRetention))
	if !e.unavailable {
		// 这里再查持久证据，涵盖已清理的队列项以及扫描期间被硬删的原信。
		messages := source(tx, t.OwnerID, v).Select("1").Where("messages.id = delivery_evidences.message_id")
		if tx.Dialector.Name() == "sqlite" {
			messages = messages.Where("julianday(messages.accepted_at) = julianday(delivery_evidences.accepted_at)")
		} else {
			messages = messages.Where("messages.accepted_at = delivery_evidences.accepted_at")
		}
		q := tx.Model(&models.DeliveryEvidence{}).Where("owner_id = ? AND mailbox_id = ?", t.OwnerID, v.MailboxID).Where("NOT EXISTS (?)", messages)
		if confirmed {
			q = q.Where("message_id <> ?", v.MessageID)
		}
		missing, err := hasArrival(q, "accepted_at", v, r, now)
		if err != nil {
			return e, err
		}
		e.unavailable = missing
	}
	return e, nil
}

func targetScope(tx *gorm.DB, t *models.BatchTask, target uint, now time.Time) (models.BatchTarget, models.BatchRound, error) {
	var v models.BatchTarget
	var r models.BatchRound
	if t.Mode != "precise" || target == 0 {
		return v, r, ErrInvalid
	}
	if err := tx.Where("task_id = ? AND id = ? AND round_id IS NOT NULL", t.ID, target).First(&v).Error; err != nil {
		return v, r, err
	}
	if err := tx.Where("task_id = ? AND id = ?", t.ID, *v.RoundID).First(&r).Error; err != nil {
		return v, r, err
	}
	if v.EvidenceFrom == nil || r.EndedAt == nil {
		return v, r, ErrConflict
	}
	return v, r, nil
}
func checkOwnership(tx *gorm.DB, t *models.BatchTask, v *models.BatchTarget, now time.Time) error {
	boxes, err := ownedBoxes(tx, t.OwnerID, []models.BatchTarget{*v}, now)
	if err != nil {
		return err
	}
	if v.MailboxID == 0 || boxes[v.Email] != v.MailboxID {
		return ErrNotReady
	}
	return nil
}
func (s Service) Candidates(owner, id, target uint, now time.Time) ([]Candidate, error) {
	out := []Candidate{}
	err := s.DB.Transaction(func(tx *gorm.DB) error {
		var t models.BatchTask
		if err := tx.Where("id = ? AND owner_id = ?", id, owner).First(&t).Error; err != nil {
			return err
		}
		v, r, err := targetScope(tx, &t, target, now)
		if err != nil {
			return err
		}
		if err = checkOwnership(tx, &t, &v, now); err != nil {
			return err
		}
		_, err = inspect(tx, &t, &v, &r, now, &out, false)
		return err
	})
	return out, err
}
func (s Service) Correct(owner, id uint, input CorrectionInput, now time.Time) error {
	reason := strings.TrimSpace(input.Reason)
	if input.Revision == 0 || reason == "" || utf8.RuneCountInString(reason) > 512 || len(input.MessageID) > 36 {
		return ErrInvalid
	}
	return s.change(owner, id, func(tx *gorm.DB, t *models.BatchTask) error {
		v, r, err := targetScope(tx, t, input.TargetID, now)
		if err != nil {
			return err
		}
		if v.Revision != input.Revision || v.MessageID == input.MessageID {
			return ErrConflict
		}
		log := models.BatchCorrection{TaskID: id, TargetID: v.ID, ActorID: owner, PreviousID: v.MessageID, MessageID: input.MessageID, Reason: reason, CreatedAt: now, Action: "withdraw"}
		v.Status = "review"
		if input.MessageID != "" {
			if err := checkOwnership(tx, t, &v, now); err != nil {
				return err
			}
			m, err := usableMessage(tx, owner, &v, &r, input.MessageID, now)
			if err != nil {
				return err
			}
			if !common(t, &m) || !eligibleForCorrection(&m, v.Expected) {
				return ErrInvalid
			}
			log.Action = "confirm"
			if v.MessageID != "" {
				log.Action = "replace"
			}
			v.Status = "confirmed"
		}
		res := tx.Model(&v).Where("revision = ?", input.Revision).Updates(map[string]any{
			"status": v.Status, "message_id": input.MessageID, "corrected": true, "problem": "", "revision": v.Revision + 1,
		})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected != 1 {
			return ErrConflict
		}
		return tx.Create(&log).Error
	})
}
