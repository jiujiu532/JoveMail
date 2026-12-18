package domainpool

import (
	"errors"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"jovemail/internal/models"
)

// 保持既有启动装配签名。退池只变更供给，不接触已存在的箱、信、队列或文件。
type BlobStore interface{ Delete(key string) error }

func UsedMailboxesTotal(count int64, u models.User) int64 { return count + u.QuotaForfeitMailboxes }
func UsedDomains(count int64, u models.User) int64        { return count + u.QuotaForfeitDomains }

func IsDonation(d models.Domain) bool {
	return d.PoolOrigin == models.PoolOriginUser && (d.PoolMembership == models.PoolMembershipIn || d.PoolMembership == models.PoolMembershipSuspended)
}

func activeDonation(tx *gorm.DB, d models.Domain) (models.DonateAccount, models.DonateDomainLedger, error) {
	var l models.DonateDomainLedger
	if d.OwnerID == nil || !IsDonation(d) {
		return models.DonateAccount{}, l, ErrNotInPool
	}
	a, err := lockAccount(tx, *d.OwnerID)
	if err != nil {
		return a, l, err
	}
	err = tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("domain_id = ? AND user_id = ? AND status = ?", d.ID, *d.OwnerID, models.DonateLedgerActive).First(&l).Error
	return a, l, err
}

func LeavePool(tx *gorm.DB, domain models.Domain, ledgerID uint) error {
	if ledgerID == 0 {
		return ErrOfferChanged
	}
	return exitAt(tx, domain, models.DonateWipeReasonUserLeave, time.Time{}, ledgerID)
}

// MX 退池只能由一条新的明确失败事件触发。管理移出、本人撤回不能传入 MX 代替它。
func ExitAt(tx *gorm.DB, domain models.Domain, reason string, now time.Time) error {
	return exitAt(tx, domain, reason, now, 0)
}

func exitAt(tx *gorm.DB, domain models.Domain, reason string, now time.Time, ledgerID uint) error {
	d, err := lockDomain(tx, domain.ID)
	if err != nil {
		return err
	}
	if ledgerID != 0 && !IsDonation(d) {
		return ErrOfferChanged
	}
	if d.PoolMembership == models.PoolMembershipNone {
		return ErrNotInPool
	}
	// 不能把等待行锁前看到的旧约撤回动作套到重新入池的记录上。
	if domain.DonatedAt != nil && (d.DonatedAt == nil || !d.DonatedAt.Equal(*domain.DonatedAt)) {
		return ErrOfferChanged
	}
	status := models.DonateLedgerExitedAdmin
	switch reason {
	case models.DonateWipeReasonUserLeave:
		if domain.OwnerID == nil || d.OwnerID == nil || *domain.OwnerID != *d.OwnerID || !IsDonation(d) {
			return ErrDomainGone
		}
		status = models.DonateLedgerExitedUser
	case models.DonateWipeReasonAdmin:
	default:
		return ErrNotInPool
	}
	if !IsDonation(d) {
		return removeSupply(tx, d)
	}
	a, l, err := activeDonation(tx, d)
	// 页面可能早于本次请求看到旧单。只对锁定后仍匹配的原单计算资格与信用。
	if ledgerID != 0 && (errors.Is(err, gorm.ErrRecordNotFound) || (err == nil && l.ID != ledgerID)) {
		return ErrOfferChanged
	}
	if errors.Is(err, gorm.ErrRecordNotFound) && status == models.DonateLedgerExitedAdmin {
		return removeSupply(tx, d)
	}
	if err != nil {
		return err
	}
	if now.IsZero() {
		now = tx.NowFunc()
	}
	return finishDonation(tx, d, a, l, status, now)
}

func finishDonation(tx *gorm.DB, d models.Domain, a models.DonateAccount, l models.DonateDomainLedger, status string, now time.Time) error {
	qualify(&l, now)
	// 暂停期间撤回也按已累计有效时间判定。
	effective := now
	if l.PausedAt != nil {
		effective = *l.PausedAt
	}
	early := status == models.DonateLedgerExitedUser && l.RewardEligible && l.QualifiedAt != nil && l.CommitUntil != nil && effective.Before(*l.CommitUntil)
	l.Status = status
	l.ExitedAt = &now
	if err := tx.Save(&l).Error; err != nil {
		return err
	}
	if early || status == models.DonateLedgerExitedMX {
		v := models.DonateViolation{UserID: l.UserID, LedgerID: l.ID, Reason: status, CreatedAt: now, ExpiresAt: now.Add(time.Duration(l.ViolationDays) * day)}
		if err := tx.Create(&v).Error; err != nil {
			return err
		}
	}
	if err := refreshSupply(tx, a, now); err != nil {
		return err
	}
	return removeSupply(tx, d)
}

func removeSupply(tx *gorm.DB, d models.Domain) error {
	return tx.Model(&d).Updates(map[string]any{"pool_membership": models.PoolMembershipNone, "pool_origin": "", "donated_at": nil, "pool_entered_by": nil}).Error
}

// ApplyDonationHealth 由持有域名行锁的巡检事务调用。无结论的探测不进入此函数。
func ApplyDonationHealth(tx *gorm.DB, d models.Domain, passed, confirmed bool, now time.Time) (string, error) {
	a, l, err := activeDonation(tx, d)
	if err != nil {
		return "", err
	}
	// 其他域名可能在等待账号锁期间已结算成长。锁内取时，避免把新起点往回拨。
	if now.IsZero() {
		now = tx.NowFunc()
	}
	qualify(&l, now)
	event := ""
	switch {
	case passed:
		if l.SuspendedAt == nil || !confirmed {
			return "", nil
		}
		if l.PausedAt != nil {
			pause := now.Sub(*l.PausedAt)
			if pause < 0 {
				return "", ErrOfferChanged
			}
			if l.QualifiedAt == nil {
				l.EligibleFrom = l.EligibleFrom.Add(pause)
			}
			if l.CommitUntil != nil && l.PausedAt.Before(*l.CommitUntil) {
				until := l.CommitUntil.Add(pause)
				l.CommitUntil = &until
			}
		}
		l.SuspendedAt = nil
		l.PausedAt = nil
		l.RepairUntil = nil
		d.PoolMembership = models.PoolMembershipIn
		event = "MX_RECOVERED"
	case l.PausedAt != nil:
		if l.RepairUntil == nil || now.Before(*l.RepairUntil) {
			return "", nil
		}
		return "DONATE_EXITED_MX", finishDonation(tx, d, a, l, models.DonateLedgerExitedMX, now)
	default:
		if l.SuspendedAt == nil {
			l.SuspendedAt = &now
			d.PoolMembership = models.PoolMembershipSuspended
			event = "DONATE_MX_WARNING"
		}
		if confirmed {
			deadline := now.Add(time.Duration(l.RepairDays) * day)
			l.PausedAt = &now
			l.RepairUntil = &deadline
			event = "DONATE_PAUSED"
		}
	}
	if err := tx.Save(&l).Error; err != nil {
		return "", err
	}
	if err := tx.Model(&d).Update("pool_membership", d.PoolMembership).Error; err != nil {
		return "", err
	}
	return event, refreshSupply(tx, a, now)
}
