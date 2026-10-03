package domainpool

import (
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/webhook"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var (
	ErrNotInPool    = errors.New("domain is not in the site pool")
	ErrWrongReason  = errors.New("wipe reason must be mx or admin")
	ErrDomainGone   = errors.New("domain not found")
	ErrLeaveNotIn   = errors.New("domain is not in the site pool")
)

// BlobStore 是出池提交后删除 EML / 附件 / spool 文件的最小面。
type BlobStore interface {
	Delete(key string) error
}

// WipeStats 记录一次硬清仓的记账摘要。
type WipeStats struct {
	Mailboxes      int64
	Messages       int64
	ExitCountAdded bool
	DonateBlocked  bool
}

// WipeResult 把事务内收集的 blob/spool key 交给调用方在 commit 后删文件。
type WipeResult struct {
	BlobKeys  []string
	SpoolKeys []string
	Stats     WipeStats
}

// UsedMailboxesTotal 给父任务接线：used = COUNT(mailboxes where owner_id) + user.QuotaForfeitMailboxes。
// 不要改 internal/quota/resolve.go；Resolve 的 usedFor 应叠上罚没列。
func UsedMailboxesTotal(mailboxCount int64, user models.User) int64 {
	return mailboxCount + user.QuotaForfeitMailboxes
}

// UsedDomains 给父任务接线：used = COUNT(domains where owner_id) + user.QuotaForfeitDomains。
func UsedDomains(domainCount int64, user models.User) int64 {
	return domainCount + user.QuotaForfeitDomains
}

// WipePoolDomain 在已开事务内硬清仓 in 池域名。reason 只能是 mx|admin。
// store 参数保留以对齐设计签名；文件删除由调用方在 commit 后用 BlobKeys∪SpoolKeys 做。
func WipePoolDomain(tx *gorm.DB, _ BlobStore, domain models.Domain, reason string) (WipeResult, error) {
	var out WipeResult
	if tx == nil {
		return out, fmt.Errorf("wipe: nil tx")
	}
	if reason != models.DonateWipeReasonMX && reason != models.DonateWipeReasonAdmin {
		return out, ErrWrongReason
	}

	var d models.Domain
	if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&d, domain.ID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return out, ErrDomainGone
		}
		return out, err
	}
	if d.PoolMembership != models.PoolMembershipIn {
		return out, ErrNotInPool
	}

	var mailboxIDs []uint
	if err := tx.Model(&models.Mailbox{}).Where("domain_id = ?", d.ID).Pluck("id", &mailboxIDs).Error; err != nil {
		return out, err
	}

	var mailboxOwners []mailboxOwnerCount
	if err := tx.Model(&models.Mailbox{}).
		Select("owner_id, COUNT(*) AS count").
		Where("domain_id = ?", d.ID).
		Group("owner_id").
		Scan(&mailboxOwners).Error; err != nil {
		return out, err
	}
	out.Stats.Mailboxes = int64(len(mailboxIDs))

	if err := deleteMailboxShares(tx, mailboxIDs); err != nil {
		return out, err
	}

	messageQuery := firstPartyMessageQuery(tx, d)
	var messageCount int64
	if err := messageQuery.Session(&gorm.Session{}).Count(&messageCount).Error; err != nil {
		return out, err
	}
	out.Stats.Messages = messageCount

	blobKeys, err := collectMessageStorageKeys(tx, messageQuery)
	if err != nil {
		return out, err
	}
	out.BlobKeys = blobKeys

	if err := deleteFirstPartyMessageDependents(tx, messageQuery); err != nil {
		return out, err
	}
	if err := messageQuery.Unscoped().Delete(&models.Message{}).Error; err != nil {
		return out, err
	}

	spoolKeys, err := collectSpoolStorageKeys(tx, d.ID)
	if err != nil {
		return out, err
	}
	out.SpoolKeys = spoolKeys
	if err := tx.Where("domain_id = ?", d.ID).Delete(&models.InboundSpoolItem{}).Error; err != nil {
		return out, err
	}

	if err := deletePoolWebhooks(tx, d.ID, mailboxIDs); err != nil {
		return out, err
	}
	if err := tx.Where("domain_id = ?", d.ID).Delete(&models.Notification{}).Error; err != nil {
		return out, err
	}
	if err := tx.Where("domain_id = ?", d.ID).Delete(&models.Mailbox{}).Error; err != nil {
		return out, err
	}

	if err := applyMailboxForfeit(tx, mailboxOwners); err != nil {
		return out, err
	}
	if d.PoolOrigin == models.PoolOriginUser && d.OwnerID != nil {
		if err := tx.Model(&models.User{}).Where("id = ?", *d.OwnerID).
			UpdateColumn("quota_forfeit_domains", gorm.Expr("quota_forfeit_domains + ?", 1)).Error; err != nil {
			return out, err
		}
	}

	ledgerStatus := models.DonateLedgerExitedAdmin
	if reason == models.DonateWipeReasonMX {
		ledgerStatus = models.DonateLedgerExitedMX
	}
	now := time.Now()
	if err := exitActiveLedgers(tx, d, ledgerStatus, now); err != nil {
		return out, err
	}

	if reason == models.DonateWipeReasonMX && d.PoolOrigin == models.PoolOriginUser && d.OwnerID != nil {
		blocked, err := incrementMXExitCount(tx, *d.OwnerID)
		if err != nil {
			return out, err
		}
		out.Stats.ExitCountAdded = true
		out.Stats.DonateBlocked = blocked
	}

	if err := tx.Delete(&d).Error; err != nil {
		return out, err
	}
	return out, nil
}

// ExecuteWipe 开事务跑 WipePoolDomain，提交后尽力删 blob/spool 文件。
func ExecuteWipe(db *gorm.DB, store BlobStore, domain models.Domain, reason string) (WipeResult, error) {
	var result WipeResult
	if db == nil {
		return result, fmt.Errorf("wipe: nil db")
	}
	err := db.Transaction(func(tx *gorm.DB) error {
		var txErr error
		result, txErr = WipePoolDomain(tx, store, domain, reason)
		return txErr
	})
	if err != nil {
		return result, err
	}
	bestEffortDeleteBlobs(store, append(append([]string{}, result.BlobKeys...), result.SpoolKeys...))
	return result, nil
}

// LeavePool 用户改回仅自己用：离池留行，不 +1、不罚没、不删箱信。
func LeavePool(tx *gorm.DB, domain models.Domain) error {
	if tx == nil {
		return fmt.Errorf("leave-pool: nil tx")
	}
	var d models.Domain
	if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&d, domain.ID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return ErrDomainGone
		}
		return err
	}
	if d.PoolMembership != models.PoolMembershipIn {
		return nil
	}
	now := time.Now()
	if err := exitActiveLedgers(tx, d, models.DonateLedgerExitedUser, now); err != nil {
		return err
	}
	return tx.Model(&d).Updates(map[string]interface{}{
		"pool_membership": models.PoolMembershipNone,
		"pool_origin":     "",
		"donated_at":      nil,
		"pool_entered_by": nil,
	}).Error
}

func firstPartyMessageQuery(tx *gorm.DB, d models.Domain) *gorm.DB {
	return tx.Model(&models.Message{}).Where(
		"remote_connection_id IS NULL AND public_mailbox_id IS NULL AND (domain_id = ? OR (domain_id IS NULL AND root_domain = ?))",
		d.ID, d.Domain,
	)
}

func collectMessageStorageKeys(tx *gorm.DB, query *gorm.DB) ([]string, error) {
	if tx == nil || query == nil {
		return nil, nil
	}
	seen := make(map[string]struct{})
	var rawKeys []string
	if err := tx.Model(&models.Message{}).
		Where("id IN (?)", query.Select("id")).
		Where("raw_storage_key IS NOT NULL AND raw_storage_key <> ''").
		Pluck("raw_storage_key", &rawKeys).Error; err != nil {
		return nil, err
	}
	for _, key := range rawKeys {
		key = strings.TrimSpace(key)
		if key == "" {
			continue
		}
		seen[key] = struct{}{}
	}
	if tx.Migrator().HasTable(&models.MessageAttachment{}) {
		var attKeys []string
		if err := tx.Model(&models.MessageAttachment{}).
			Where("message_id IN (?)", query.Select("id")).
			Where("storage_key IS NOT NULL AND storage_key <> ''").
			Pluck("storage_key", &attKeys).Error; err != nil {
			return nil, err
		}
		for _, key := range attKeys {
			key = strings.TrimSpace(key)
			if key == "" {
				continue
			}
			seen[key] = struct{}{}
		}
	}
	out := make([]string, 0, len(seen))
	for key := range seen {
		out = append(out, key)
	}
	return out, nil
}

func collectSpoolStorageKeys(tx *gorm.DB, domainID uint) ([]string, error) {
	if tx == nil || !tx.Migrator().HasTable(&models.InboundSpoolItem{}) {
		return nil, nil
	}
	var keys []string
	if err := tx.Model(&models.InboundSpoolItem{}).
		Where("domain_id = ?", domainID).
		Where("raw_storage_key IS NOT NULL AND raw_storage_key <> ''").
		Pluck("raw_storage_key", &keys).Error; err != nil {
		return nil, err
	}
	out := make([]string, 0, len(keys))
	seen := map[string]struct{}{}
	for _, key := range keys {
		key = strings.TrimSpace(key)
		if key == "" {
			continue
		}
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, key)
	}
	return out, nil
}

func deleteFirstPartyMessageDependents(tx *gorm.DB, query *gorm.DB) error {
	if err := webhook.RedactMessageDeliveriesForQuery(tx, query, time.Now().UTC(), webhook.RedactionReasonDomainDeleted); err != nil {
		return err
	}
	if tx.Migrator().HasTable(&models.ShareLink{}) {
		shareLinks := tx.Model(&models.ShareLink{}).Where("resource_type = ? AND message_id IN (?)", models.ShareResourceTypeMessage, query.Select("id"))
		if err := tx.Where("share_link_id IN (?)", shareLinks.Select("id")).Delete(&models.ShareLinkAccessLog{}).Error; err != nil {
			return err
		}
		if err := tx.Where("resource_type = ? AND message_id IN (?)", models.ShareResourceTypeMessage, query.Select("id")).Delete(&models.ShareLink{}).Error; err != nil {
			return err
		}
	}
	if tx.Migrator().HasTable(&models.ExtractionResult{}) {
		if err := tx.Where("message_id IN (?)", query.Select("id")).Delete(&models.ExtractionResult{}).Error; err != nil {
			return err
		}
	}
	if tx.Migrator().HasTable(&models.MessageAttachment{}) {
		if err := tx.Where("message_id IN (?)", query.Select("id")).Delete(&models.MessageAttachment{}).Error; err != nil {
			return err
		}
	}
	return nil
}

func deleteMailboxShares(tx *gorm.DB, mailboxIDs []uint) error {
	if len(mailboxIDs) == 0 || !tx.Migrator().HasTable(&models.ShareLink{}) {
		return nil
	}
	mailboxShares := tx.Model(&models.ShareLink{}).Where("resource_type = ? AND mailbox_id IN ?", models.ShareResourceTypeMailbox, mailboxIDs)
	if err := tx.Where("share_link_id IN (?)", mailboxShares.Select("id")).Delete(&models.ShareLinkAccessLog{}).Error; err != nil {
		return err
	}
	return tx.Where("resource_type = ? AND mailbox_id IN ?", models.ShareResourceTypeMailbox, mailboxIDs).Delete(&models.ShareLink{}).Error
}

func deletePoolWebhooks(tx *gorm.DB, domainID uint, mailboxIDs []uint) error {
	if !tx.Migrator().HasTable(&models.WebhookEndpoint{}) {
		return nil
	}
	endpoints := tx.Model(&models.WebhookEndpoint{}).Where("scope = ? AND domain_id = ?", models.WebhookScopeDomain, domainID)
	if len(mailboxIDs) > 0 {
		endpoints = tx.Model(&models.WebhookEndpoint{}).Where(
			"(scope = ? AND domain_id = ?) OR (scope = ? AND mailbox_id IN ?)",
			models.WebhookScopeDomain, domainID, models.WebhookScopeMailbox, mailboxIDs,
		)
	}
	if err := tx.Where("endpoint_id IN (?)", endpoints.Select("id")).Delete(&models.WebhookDelivery{}).Error; err != nil {
		return err
	}
	return endpoints.Delete(&models.WebhookEndpoint{}).Error
}

type mailboxOwnerCount struct {
	OwnerID uint  `gorm:"column:owner_id"`
	Count   int64 `gorm:"column:count"`
}

func applyMailboxForfeit(tx *gorm.DB, rows []mailboxOwnerCount) error {
	for _, row := range rows {
		if row.OwnerID == 0 || row.Count <= 0 {
			continue
		}
		if err := tx.Model(&models.User{}).Where("id = ?", row.OwnerID).
			UpdateColumn("quota_forfeit_mailboxes", gorm.Expr("quota_forfeit_mailboxes + ?", row.Count)).Error; err != nil {
			return err
		}
	}
	return nil
}

func exitActiveLedgers(tx *gorm.DB, d models.Domain, status string, now time.Time) error {
	if !tx.Migrator().HasTable(&models.DonateDomainLedger{}) {
		return nil
	}
	return tx.Model(&models.DonateDomainLedger{}).
		Where("status = ? AND (domain_id = ? OR domain = ?)", models.DonateLedgerActive, d.ID, d.Domain).
		Updates(map[string]interface{}{
			"status":          status,
			"exited_at":       now,
			"draws_available": 0,
			"domain_id":       nil,
		}).Error
}

func incrementMXExitCount(tx *gorm.DB, userID uint) (bool, error) {
	var user models.User
	if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&user, userID).Error; err != nil {
		return false, err
	}
	limit := 3
	if settings, err := LoadSettings(tx); err == nil && settings.ExitLimit > 0 {
		limit = settings.ExitLimit
	}
	next := user.DonateExitCount + 1
	blocked := next >= limit
	if err := tx.Model(&models.User{}).Where("id = ?", userID).Updates(map[string]interface{}{
		"donate_exit_count": next,
		"donate_blocked":    blocked,
	}).Error; err != nil {
		return false, err
	}
	return blocked, nil
}

func bestEffortDeleteBlobs(store BlobStore, keys []string) {
	if store == nil || len(keys) == 0 {
		return
	}
	for _, key := range keys {
		key = strings.TrimSpace(key)
		if key == "" {
			continue
		}
		if err := store.Delete(key); err != nil {
			slog.Warn("donate wipe blob delete failed; left for orphan gc", "key", key, "error", err)
		}
	}
}
