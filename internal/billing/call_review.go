package billing

import (
	"fmt"
	"time"

	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/sitecal"

	"gorm.io/gorm"
)

// ReviewInterruptedCall 仅供受信运维在确认旧请求已停止后逐笔核对。inactiveBefore 是已核实
// 不再有在途请求的分界，不能仅凭超时推断未受理。evidence 是核对编号，不存请求内容。
func ReviewInterruptedCall(db *gorm.DB, userID, actorID uint, holdID string, inactiveBefore time.Time, accepted *bool, evidence string) error {
	cal, err := sitecal.ResolveOrLegacy(db, nil)
	if err != nil {
		return err
	}
	return ReviewInterruptedCallWithCalendar(db, cal, userID, actorID, holdID, inactiveBefore, accepted, evidence)
}

// ReviewInterruptedCallWithCalendar 强制要求有效站点业务日历（传入 nil 时从库严格加载，缺失或损坏直接 fail-closed）。
func ReviewInterruptedCallWithCalendar(db *gorm.DB, cal *localday.Calendar, userID, actorID uint, holdID string, inactiveBefore time.Time, accepted *bool, evidence string) error {
	if cal == nil {
		loaded, err := sitecal.ResolveStrict(db)
		if err != nil {
			return err
		}
		cal = loaded
	}
	if accepted == nil || inactiveBefore.IsZero() || inactiveBefore.After(time.Now()) {
		return ErrUnconfirmed
	}
	if actorID == 0 || !validRef.MatchString(evidence) || !validRef.MatchString(holdID) {
		return ErrInvalidAmount
	}
	return db.Transaction(func(tx *gorm.DB) error {
		var actor models.User
		if err := tx.Select("id", "enabled", "role", "is_root").First(&actor, actorID).Error; err != nil {
			return err
		}
		if !actor.IsSiteRoot() {
			return gorm.ErrRecordNotFound
		}
		if _, err := quota.BilledUser(tx, userID); err != nil {
			return err
		}
		op, fresh, err := operation(tx, userID, "call_review", holdID, []any{actorID, *accepted, evidence})
		if err != nil || !fresh {
			return err
		}
		var hold models.APICallHold
		if err := tx.First(&hold, "user_id = ? AND id = ?", userID, holdID).Error; err != nil {
			return err
		}
		if !hold.CreatedAt.Before(inactiveBefore) {
			return ErrCallPending
		}
		if err := FinishCallWithCalendar(tx, cal, hold, *accepted); err != nil {
			return err
		}
		op.Mode = "release"
		if *accepted {
			op.Mode = "settle"
		}
		if err := tx.Create(&op).Error; err != nil {
			return err
		}
		return tx.Create(&models.AuditLog{
			Category: "billing", Action: "billing.call_" + op.Mode,
			Actor: fmt.Sprintf("user:%d", actorID), TargetType: "api_call_hold", TargetID: hold.ID,
			Target: fmt.Sprintf("user:%d key:%d", userID, hold.APIKeyID), Metadata: evidence,
		}).Error
	})
}
