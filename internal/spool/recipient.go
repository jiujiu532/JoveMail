package spool

import (
	"errors"
	"time"

	"jovemail/internal/domain"
	"jovemail/internal/models"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// DeliveryDB 让 GORM 自动填写的创建和更新时间也使用 UTC，不改变其他业务的时钟。
func DeliveryDB(db *gorm.DB) *gorm.DB {
	return db.Session(&gorm.Session{NowFunc: func() time.Time { return db.NowFunc().UTC() }})
}

var errRecipientPaused = errors.New("inbound recipient temporarily disabled")

var errRecipientGone = errors.New("inbound recipient is no longer available")

// LockRecipient 在写事务中核对原投递对象。已收邮件不按后续套餐、供给和 MX 状态重新准入。
// 返回当前根域，并将快照中的邮箱期限收紧到仍有效的最早截止时间。
func LockRecipient(tx *gorm.DB, item *models.InboundSpoolItem) (string, error) {
	if item.DomainID == nil || item.OwnerID == nil {
		return "", errRecipientGone
	}
	// 每条查询独立继承行锁，尤其不能让精确域未命中的条件污染泛域查询。
	locked := tx.Clauses(clause.Locking{Strength: "SHARE"}).Session(&gorm.Session{})
	var owner models.User
	err := locked.Select("id", "enabled").Where("id = ?", *item.OwnerID).Take(&owner).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return "", errRecipientGone
	}
	if err != nil {
		return "", err
	}
	if !owner.Enabled {
		return "", errRecipientPaused
	}
	d, err := (domain.Resolver{DB: locked}).ResolveStoredDomain(item.Recipient)
	if errors.Is(err, domain.ErrDomainNotFound) {
		return "", errRecipientGone
	}
	if err != nil {
		return "", err
	}
	if d.ID != *item.DomainID {
		return "", errRecipientGone
	}
	var box models.Mailbox
	err = locked.Select("id", "owner_id", "expires_at").Where("domain_id = ? AND email = ?", d.ID, item.Recipient).Take(&box).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		// 已删除的实体箱不能回退成泛收，原泛收也不能转交给后来建立的同址箱。
		if item.MailboxID == nil && d.Mode == models.DomainModePrivate && d.OwnerID != nil && *d.OwnerID == owner.ID {
			return d.Domain, nil
		}
		return "", errRecipientGone
	}
	if err != nil {
		return "", err
	}
	if item.MailboxID == nil || *item.MailboxID != box.ID || owner.ID != box.OwnerID {
		return "", errRecipientGone
	}
	if box.ExpiresAt != nil && (item.MailboxExpiresAt == nil || box.ExpiresAt.Before(*item.MailboxExpiresAt)) {
		expires := box.ExpiresAt.UTC()
		item.MailboxExpiresAt = &expires
	}
	return d.Domain, nil
}
