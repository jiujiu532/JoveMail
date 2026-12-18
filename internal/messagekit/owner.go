package messagekit

import (
	"errors"
	"time"

	"jovemail/internal/models"

	"gorm.io/gorm"
)

type OwnerSource string

const (
	OwnerSourceMailbox       OwnerSource = "mailbox"
	OwnerSourcePrivateDomain OwnerSource = "private_domain"
)

type OwnerInfo struct {
	OwnerID   uint
	Source    OwnerSource
	MailboxID *uint
	DomainID  *uint
}

func OwnerForMessage(db *gorm.DB, msg models.Message) (OwnerInfo, bool, error) {
	if msg.OwnerID != nil {
		if msg.MailboxID != nil {
			var mailbox models.Mailbox
			err := models.ScopeActiveMailboxes(db, time.Now()).Select("id").
				Where("id = ? AND owner_id = ?", *msg.MailboxID, *msg.OwnerID).First(&mailbox).Error
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return OwnerInfo{}, false, nil
			}
			if err != nil {
				return OwnerInfo{}, false, err
			}
		}
		info := OwnerInfo{
			OwnerID:   *msg.OwnerID,
			MailboxID: msg.MailboxID,
			DomainID:  msg.DomainID,
		}
		if msg.MailboxID != nil {
			info.Source = OwnerSourceMailbox
		} else {
			info.Source = OwnerSourcePrivateDomain
		}
		return info, true, nil
	}
	return OwnerInfo{}, false, nil
}

func OwnerForRecipient(db *gorm.DB, recipient string, d *models.Domain) (OwnerInfo, bool, error) {
	var mailbox models.Mailbox
	err := db.Where("email = ?", recipient).First(&mailbox).Error
	if err == nil {
		if d == nil || mailbox.DomainID == d.ID {
			// 已过期的实体地址在清理前也不能回落为私有域泛收。
			if mailbox.ExpiredAt(time.Now()) {
				return OwnerInfo{}, false, nil
			}
			mailboxID := mailbox.ID
			domainID := mailbox.DomainID
			return OwnerInfo{
				OwnerID:   mailbox.OwnerID,
				Source:    OwnerSourceMailbox,
				MailboxID: &mailboxID,
				DomainID:  &domainID,
			}, true, nil
		}
	}
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return OwnerInfo{}, false, err
	}
	if d != nil && d.Mode == models.DomainModePrivate && d.OwnerID != nil {
		domainID := d.ID
		return OwnerInfo{
			OwnerID:  *d.OwnerID,
			Source:   OwnerSourcePrivateDomain,
			DomainID: &domainID,
		}, true, nil
	}
	return OwnerInfo{}, false, nil
}

func ScopeOwnedMessages(db *gorm.DB, query *gorm.DB, ownerID uint) *gorm.DB {
	// 首方统计口径必须与首方 inbox 口径一致：排除远程导入邮件。
	// 参见 http.scopeInboxMessagesForOwner / scopeInboxMessagesForMailbox 的同款处理。
	active := models.ScopeActiveMailboxes(db.Model(&models.Mailbox{}), time.Now()).Select("id").Where("owner_id = ?", ownerID)
	return query.Where("mailbox_id IS NULL OR mailbox_id IN (?)", active).
		Where("owner_id = ? AND remote_connection_id IS NULL", ownerID)
}
