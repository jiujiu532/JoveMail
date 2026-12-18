package httpapi

import (
	"jovemail/internal/messagekit"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

type messageOwnerSource = messagekit.OwnerSource

const (
	messageOwnerSourceMailbox       messageOwnerSource = messagekit.OwnerSourceMailbox
	messageOwnerSourcePrivateDomain messageOwnerSource = messagekit.OwnerSourcePrivateDomain
)

type messageOwnerInfo = messagekit.OwnerInfo

func (h *Handler) messageOwnerForMessage(msg models.Message) (messageOwnerInfo, bool, error) {
	return messagekit.OwnerForMessage(h.DB, msg)
}

func (h *Handler) messageOwnerForRecipient(recipient string, d *models.Domain) (messageOwnerInfo, bool, error) {
	return messagekit.OwnerForRecipient(h.DB, recipient, d)
}

func (h *Handler) actorOwnsMessageRecipient(actor *requestActor, recipient string, d *models.Domain) (bool, error) {
	if actor == nil {
		return false, nil
	}
	ownerID, ok := actor.ownerID()
	if !ok {
		return false, nil
	}
	owner, exists, err := h.messageOwnerForRecipient(recipient, d)
	if err != nil || !exists {
		return false, err
	}
	return owner.OwnerID == ownerID && actor.allowsInbox(owner, d), nil
}

func (h *Handler) userOwnsMessageRecipient(user *models.User, recipient string, d *models.Domain) (bool, error) {
	if user == nil {
		return false, nil
	}
	owner, exists, err := h.messageOwnerForRecipient(recipient, d)
	if err != nil || !exists {
		return false, err
	}
	return owner.OwnerID == user.ID, nil
}

func (h *Handler) scopeOwnedMessages(query *gorm.DB, ownerID uint) *gorm.DB {
	return messagekit.ScopeOwnedMessages(h.DB, query, ownerID)
}

func (h *Handler) scopeInboxMessages(query *gorm.DB, actor *requestActor, recipient string, d *models.Domain) (*gorm.DB, error) {
	if actor == nil {
		return query.Where("1 = 0"), nil
	}
	// 使用请求查询所在的事务连接，清空时不能占着 SQLite 的唯一连接再向外层取连接。
	owner, exists, err := messagekit.OwnerForRecipient(query.Session(&gorm.Session{NewDB: true}), recipient, d)
	if err != nil || !exists {
		return query.Where("1 = 0"), err
	}
	actorOwnerID, ok := actor.ownerID()
	if !ok || actorOwnerID != owner.OwnerID || !actor.allowsInbox(owner, d) {
		return query.Where("1 = 0"), nil
	}
	return h.scopeInboxMessagesForOwner(query, recipient, owner), nil
}

func (h *Handler) scopeInboxMessagesForUser(query *gorm.DB, user *models.User, recipient string, d *models.Domain) (*gorm.DB, error) {
	if user == nil {
		return query.Where("1 = 0"), nil
	}
	owner, exists, err := h.messageOwnerForRecipient(recipient, d)
	if err != nil || !exists {
		return query.Where("1 = 0"), err
	}
	if owner.OwnerID != user.ID {
		return query.Where("1 = 0"), nil
	}
	return h.scopeInboxMessagesForOwner(query, recipient, owner), nil
}

func (h *Handler) scopeInboxMessagesForMailbox(query *gorm.DB, mailbox models.Mailbox) *gorm.DB {
	return query.Where("mailbox_id = ? AND owner_id = ? AND remote_connection_id IS NULL", mailbox.ID, mailbox.OwnerID)
}

func (h *Handler) scopeInboxMessagesForOwner(query *gorm.DB, recipient string, owner messageOwnerInfo) *gorm.DB {
	// 域名收件箱排除远程导入邮件。
	if owner.MailboxID != nil {
		return query.Where("mailbox_id = ? AND owner_id = ? AND remote_connection_id IS NULL", *owner.MailboxID, owner.OwnerID)
	}
	return query.Where("owner_id = ? AND recipient = ? AND mailbox_id IS NULL AND remote_connection_id IS NULL", owner.OwnerID, recipient)
}

func isRemoteImportedMessage(msg models.Message) bool {
	return msg.RemoteConnectionID != nil
}

func (h *Handler) actorCanAccessMessage(actor *requestActor, msg models.Message) (bool, error) {
	if actor == nil {
		return false, nil
	}
	// 按 ID 访问域名邮件时同样排除远程导入邮件。
	if isRemoteImportedMessage(msg) {
		return false, nil
	}
	ownerID, ok := actor.ownerID()
	if !ok {
		return false, nil
	}
	owner, exists, err := h.messageOwnerForMessage(msg)
	if err != nil || !exists {
		return false, err
	}
	if actor.APIKey != nil && !actor.APIKey.Scope.AllResources {
		var domainID uint
		if owner.DomainID != nil {
			domainID = *owner.DomainID
		}
		if !actor.APIKey.Scope.AllowsMailbox(owner.MailboxID, domainID) {
			return false, nil
		}
	}
	return owner.OwnerID == ownerID, nil
}
