package httpapi

import (
	"errors"
	"time"

	"jovemail/internal/models"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// 停供只影响新建与新投递。读取已存邮件仍需精确的域名边界和后续个人归属校验。
func (h *Handler) inboxDomainForRead(recipient string) (*models.Domain, error) {
	return h.Resolver.ResolveStoredDomain(recipient)
}

func (h *Handler) sameInboxSubscription(recipient string, original messageOwnerInfo) bool {
	d, err := h.inboxDomainForRead(recipient)
	if err != nil || original.DomainID == nil || d.ID != *original.DomainID {
		return false
	}
	owner, ok, err := h.messageOwnerForRecipient(recipient, d)
	if err != nil || !ok || owner.OwnerID != original.OwnerID {
		return false
	}
	if original.MailboxID == nil {
		return owner.MailboxID == nil
	}
	return owner.MailboxID != nil && *original.MailboxID == *owner.MailboxID
}

func domainInSupply(d models.Domain) bool {
	return d.PoolMembership != "" && d.PoolMembership != models.PoolMembershipNone
}

var errProtectedDomain = errors.New("domain is in use; stop new allocations without deleting personal mail")

// 管理面不得代删个人箱信。本人删除待验证域名也只能清理本人资源。
func protectDomainResources(tx *gorm.DB, d models.Domain, personalOwner uint) error {
	var current models.Domain
	if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&current, d.ID).Error; err != nil {
		return err
	}
	if current.Domain != d.Domain || domainInSupply(current) || (personalOwner != 0 &&
		(current.OwnerID == nil || *current.OwnerID != personalOwner || !current.IsWaitingVerification())) {
		return errProtectedDomain
	}
	queries := []*gorm.DB{
		tx.Model(&models.Mailbox{}).Where("domain_id = ?", d.ID),
		tx.Model(&models.Message{}).Where("remote_connection_id IS NULL AND (domain_id = ? OR (domain_id IS NULL AND root_domain = ?))", d.ID, d.Domain),
		tx.Model(&models.WebhookEndpoint{}).Where("domain_id = ?", d.ID),
	}
	for _, query := range queries {
		if personalOwner != 0 {
			query = query.Where("owner_id IS NULL OR owner_id <> ?", personalOwner)
		}
		var found []string
		if err := query.Unscoped().Limit(1).Pluck("id", &found).Error; err != nil {
			return err
		}
		if len(found) != 0 {
			return errProtectedDomain
		}
	}
	var pending []uint
	if err := tx.Model(&models.InboundSpoolItem{}).Where("domain_id = ? AND status <> ?", d.ID, models.SpoolStatusCompleted).Limit(1).Pluck("id", &pending).Error; err != nil {
		return err
	}
	if len(pending) != 0 {
		return errProtectedDomain
	}
	return nil
}

func activeMailboxScope(query *gorm.DB) *gorm.DB {
	return models.ScopeActiveMailboxes(query, time.Now())
}
