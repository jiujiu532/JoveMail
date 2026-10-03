package jobs

import (
	"context"
	"log/slog"
	"strings"
	"time"

	"jovemail/internal/config"
	"jovemail/internal/models"
	"jovemail/internal/scheduler"
	"jovemail/internal/webhook"

	"gorm.io/gorm"
)

const cleanupInterval = 5 * time.Minute
const defaultAuditLogRetentionDays = 180
const defaultAuditActivityRetentionDays = 30
const defaultInboundSpoolRetentionDays = 30
const defaultOrphanBlobMinAge = time.Hour

// inboundSpoolCleanupBatchSize bounds a single delete statement so a first-run
// backlog (this table historically had no cleanup path) does not hold a
// long-running lock/transaction against SQLite/Postgres.
const inboundSpoolCleanupBatchSize = 500

// BlobStore is the mailstore surface used by retention/orphan cleanup.
type BlobStore interface {
	Delete(key string) error
	DeleteOrphans(now time.Time, minAge time.Duration, referenced map[string]struct{}) (int, error)
	PruneStaleTempFiles(now time.Time, minAge time.Duration) (int, error)
}

func StartCleanup(ctx context.Context, db *gorm.DB, cfg config.Config) {
	StartCleanupWithStore(ctx, db, cfg, nil)
}

func StartCleanupWithStore(ctx context.Context, db *gorm.DB, cfg config.Config, store BlobStore) {
	go scheduler.Every(ctx, "cleanup", cleanupInterval, false, func(context.Context) {
		_ = RunCleanupWithConfigAndStore(db, time.Now(), cfg, store)
	})
}

func RunCleanup(db *gorm.DB, now time.Time) error {
	return RunCleanupWithConfig(db, now, config.Config{})
}

func RunCleanupWithConfig(db *gorm.DB, now time.Time, cfg config.Config) error {
	return RunCleanupWithConfigAndStore(db, now, cfg, nil)
}

func RunCleanupWithConfigAndStore(db *gorm.DB, now time.Time, cfg config.Config, store BlobStore) error {
	if err := RunPendingDomainCleanupWithDataProtection(db, now, !cfg.DisablePendingDomainDataProtection); err != nil {
		return err
	}
	if err := RunExpiredRegistrationCleanup(db, now); err != nil {
		return err
	}
	if err := RunExpiredMessageCleanupWithStore(db, now, store); err != nil {
		return err
	}
	if err := RunEmailDeliveryCleanup(db, now); err != nil {
		return err
	}
	if err := RunAuditLogCleanup(db, now, auditRetentionDays(cfg.AuditLogRetentionDays, defaultAuditLogRetentionDays), auditRetentionDays(cfg.AuditActivityRetentionDays, defaultAuditActivityRetentionDays)); err != nil {
		return err
	}
	if err := RunInboundSpoolCleanup(db, now, auditRetentionDays(cfg.InboundSpoolRetentionDays, defaultInboundSpoolRetentionDays)); err != nil {
		return err
	}
	if err := RunExpiredRemoteLiveMailClaimCleanup(db, now); err != nil {
		return err
	}
	if err := RunExpiredPoolLeaseReclaim(db, now); err != nil {
		return err
	}
	if err := RunExpiredPublicMailboxCleanup(db, now, store); err != nil {
		return err
	}
	if err := RunExpiredMailboxCleanup(db, now, store); err != nil {
		return err
	}
	if err := RunDonateGrowth(db, now); err != nil {
		slog.Warn("donate growth accounting failed", "error", err)
	}
	if _, err := RunOccupiedBytesBackfill(db, store, now, 0); err != nil {
		slog.Warn("occupied bytes backfill failed", "error", err)
	}
	if err := RunStorageWarnNotifications(db, now); err != nil {
		slog.Warn("storage warn notifications failed", "error", err)
	}
	if store != nil {
		if _, err := RunOrphanBlobCleanup(db, store, now, defaultOrphanBlobMinAge); err != nil {
			slog.Warn("orphan blob cleanup failed", "error", err)
		}
		if _, err := store.PruneStaleTempFiles(now, defaultOrphanBlobMinAge); err != nil {
			slog.Warn("stale tmp file cleanup failed", "error", err)
		}
	}
	return nil
}

func RunEmailDeliveryCleanup(db *gorm.DB, now time.Time) error {
	if !db.Migrator().HasTable(&models.EmailDelivery{}) {
		return nil
	}
	redactBefore := now.Add(-24 * time.Hour)
	deleteBefore := now.Add(-30 * 24 * time.Hour)
	return db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Model(&models.EmailDelivery{}).
			Where("created_at < ? AND status IN ?",
				redactBefore,
				[]string{models.EmailDeliveryStatusSucceeded, models.EmailDeliveryStatusFailed},
			).
			Updates(map[string]any{
				"message_json":  "{}",
				"settings_json": "{}",
			}).Error; err != nil {
			return err
		}
		return tx.Where("created_at < ?", deleteBefore).Delete(&models.EmailDelivery{}).Error
	})
}

func RunExpiredRegistrationCleanup(db *gorm.DB, now time.Time) error {
	return db.Transaction(func(tx *gorm.DB) error {
		if tx.Migrator().HasTable(&models.PendingRegistration{}) {
			if err := tx.Where("expires_at < ?", now).Delete(&models.PendingRegistration{}).Error; err != nil {
				return err
			}
		}
		if tx.Migrator().HasTable(&models.RegistrationCaptcha{}) {
			return tx.Where("expires_at < ?", now).Delete(&models.RegistrationCaptcha{}).Error
		}
		return nil
	})
}

func RunExpiredMessageCleanup(db *gorm.DB, now time.Time) error {
	return RunExpiredMessageCleanupWithStore(db, now, nil)
}

func RunExpiredMessageCleanupWithStore(db *gorm.DB, now time.Time, store BlobStore) error {
	var blobKeys []string
	if err := db.Transaction(func(tx *gorm.DB) error {
		expiredMessages := tx.Model(&models.Message{}).Where("expires_at < ? AND remote_connection_id IS NULL AND public_mailbox_id IS NULL", now)
		if store != nil {
			keys, err := collectExpiredMessageStorageKeys(tx, expiredMessages)
			if err != nil {
				return err
			}
			blobKeys = keys
		}
		expiredShareLinks := tx.Model(&models.ShareLink{}).Where("resource_type = ? AND message_id IN (?)", models.ShareResourceTypeMessage, expiredMessages.Select("id"))
		if err := webhook.RedactMessageDeliveriesForQuery(tx, expiredMessages, now, webhook.RedactionReasonMessageExpired); err != nil {
			return err
		}
		if err := tx.Where("share_link_id IN (?)", expiredShareLinks.Select("id")).Delete(&models.ShareLinkAccessLog{}).Error; err != nil {
			return err
		}
		if err := tx.Where("resource_type = ? AND message_id IN (?)", models.ShareResourceTypeMessage, expiredMessages.Select("id")).Delete(&models.ShareLink{}).Error; err != nil {
			return err
		}
		if err := tx.Where("message_id IN (?)", expiredMessages.Select("id")).Delete(&models.ExtractionResult{}).Error; err != nil {
			return err
		}
		if err := tx.Where("message_id IN (?)", expiredMessages.Select("id")).Delete(&models.MessageAttachment{}).Error; err != nil {
			return err
		}
		return tx.Unscoped().Where("expires_at < ? AND remote_connection_id IS NULL AND public_mailbox_id IS NULL", now).Delete(&models.Message{}).Error
	}); err != nil {
		return err
	}
	bestEffortDeleteBlobs(store, blobKeys)
	return nil
}

func collectExpiredMessageStorageKeys(tx *gorm.DB, expiredMessages *gorm.DB) ([]string, error) {
	seen := make(map[string]struct{})
	var rawKeys []string
	if err := tx.Model(&models.Message{}).
		Where("id IN (?)", expiredMessages.Select("id")).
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
	var attKeys []string
	if err := tx.Model(&models.MessageAttachment{}).
		Where("message_id IN (?)", expiredMessages.Select("id")).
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
	out := make([]string, 0, len(seen))
	for key := range seen {
		out = append(out, key)
	}
	return out, nil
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
			slog.Warn("mail blob delete failed; left for orphan gc", "key", key, "error", err)
		}
	}
}

// RunOrphanBlobCleanup deletes store objects not referenced by messages,
// attachments, or any inbound spool item and older than minAge.
func RunOrphanBlobCleanup(db *gorm.DB, store BlobStore, now time.Time, minAge time.Duration) (int, error) {
	if store == nil {
		return 0, nil
	}
	referenced, err := loadReferencedBlobKeys(db)
	if err != nil {
		return 0, err
	}
	return store.DeleteOrphans(now, minAge, referenced)
}

func loadReferencedBlobKeys(db *gorm.DB) (map[string]struct{}, error) {
	referenced := make(map[string]struct{})
	add := func(keys []string) {
		for _, key := range keys {
			key = strings.TrimSpace(key)
			if key == "" {
				continue
			}
			referenced[key] = struct{}{}
		}
	}
	if db.Migrator().HasTable(&models.Message{}) {
		var keys []string
		if err := db.Model(&models.Message{}).
			Where("raw_storage_key IS NOT NULL AND raw_storage_key <> ''").
			Pluck("raw_storage_key", &keys).Error; err != nil {
			return nil, err
		}
		add(keys)
	}
	if db.Migrator().HasTable(&models.MessageAttachment{}) {
		var keys []string
		if err := db.Model(&models.MessageAttachment{}).
			Where("storage_key IS NOT NULL AND storage_key <> ''").
			Pluck("storage_key", &keys).Error; err != nil {
			return nil, err
		}
		add(keys)
	}
	// Protect every spool-held raw EML, including failed rows that still reference
	// storage. Completed rows usually share keys with Message; including them is
	// still correct and matches the PRD "any InboundSpoolItem ref" rule.
	if db.Migrator().HasTable(&models.InboundSpoolItem{}) {
		var keys []string
		if err := db.Model(&models.InboundSpoolItem{}).
			Where("raw_storage_key IS NOT NULL AND raw_storage_key <> ''").
			Pluck("raw_storage_key", &keys).Error; err != nil {
			return nil, err
		}
		add(keys)
	}
	return referenced, nil
}

func RunPendingDomainCleanup(db *gorm.DB, now time.Time) error {
	return RunPendingDomainCleanupWithDataProtection(db, now, true)
}

func RunPendingDomainCleanupWithDataProtection(db *gorm.DB, now time.Time, protectBusinessData bool) error {
	return db.Transaction(func(tx *gorm.DB) error {
		query := expiredPendingDomainQuery(tx, now)
		if protectBusinessData {
			query = protectDomainsWithBusinessData(query)
		}
		if err := webhook.RedactMessageDeliveriesForDomainQuery(tx, query, now, webhook.RedactionReasonDomainDeleted); err != nil {
			return err
		}
		return query.Delete(&models.Domain{}).Error
	})
}

func expiredPendingDomainQuery(db *gorm.DB, now time.Time) *gorm.DB {
	return db.Where(
		"active = ? AND first_verified_at IS NULL AND pending_delete_at IS NOT NULL AND pending_delete_at < ?",
		true,
		now,
	)
}

func protectDomainsWithBusinessData(query *gorm.DB) *gorm.DB {
	if query.Migrator().HasTable(&models.Mailbox{}) {
		query = query.Where("NOT EXISTS (SELECT 1 FROM mailboxes WHERE mailboxes.domain_id = domains.id)")
	}
	if query.Migrator().HasTable(&models.Message{}) {
		query = query.Where("NOT EXISTS (SELECT 1 FROM messages WHERE messages.domain_id = domains.id OR messages.root_domain = domains.domain)")
	}
	if query.Migrator().HasTable(&models.Notification{}) {
		query = query.Where("NOT EXISTS (SELECT 1 FROM notifications WHERE notifications.domain_id = domains.id)")
	}
	return query
}

func domainExpiredPendingDelete(d models.Domain, now time.Time) bool {
	return d.Active && d.FirstVerifiedAt == nil && d.PendingDeleteAt != nil && d.PendingDeleteAt.Before(now)
}

func domainHasBusinessData(db *gorm.DB, d models.Domain) (bool, error) {
	var count int64
	if db.Migrator().HasTable(&models.Mailbox{}) {
		if err := db.Model(&models.Mailbox{}).Where("domain_id = ?", d.ID).Limit(1).Count(&count).Error; err != nil {
			return false, err
		}
		if count > 0 {
			return true, nil
		}
	}
	if db.Migrator().HasTable(&models.Message{}) {
		if err := db.Model(&models.Message{}).
			Where("domain_id = ? OR root_domain = ?", d.ID, d.Domain).
			Limit(1).
			Count(&count).Error; err != nil {
			return false, err
		}
		if count > 0 {
			return true, nil
		}
	}
	if db.Migrator().HasTable(&models.Notification{}) {
		if err := db.Model(&models.Notification{}).Where("domain_id = ?", d.ID).Limit(1).Count(&count).Error; err != nil {
			return false, err
		}
		return count > 0, nil
	}
	return false, nil
}

func RunAuditLogCleanup(db *gorm.DB, now time.Time, securityRetentionDays, activityRetentionDays int) error {
	if activityRetentionDays > 0 {
		cutoff := now.AddDate(0, 0, -activityRetentionDays)
		if err := db.Where("category = ? AND created_at < ?", "activity", cutoff).Delete(&models.AuditLog{}).Error; err != nil {
			return err
		}
	}
	if securityRetentionDays > 0 {
		cutoff := now.AddDate(0, 0, -securityRetentionDays)
		return db.Where("(category <> ? OR category = '' OR category IS NULL) AND created_at < ?", "activity", cutoff).Delete(&models.AuditLog{}).Error
	}
	return nil
}

// RunExpiredRemoteLiveMailClaimCleanup 删除已过期的 live 取信 claim，允许同一封重新交付。
func RunExpiredRemoteLiveMailClaimCleanup(db *gorm.DB, now time.Time) error {
	if db == nil || !db.Migrator().HasTable(&models.RemoteLiveMailClaim{}) {
		return nil
	}
	return db.Where("expires_at < ?", now).Delete(&models.RemoteLiveMailClaim{}).Error
}

// RunInboundSpoolCleanup deletes inbound_spool_items rows that have reached a
// terminal state (completed/failed) and are older than retentionDays. It
// never touches pending/processing rows (still queued/locked by a worker) and
// deliberately does not delete any blob: blob reclamation stays the sole
// responsibility of RunOrphanBlobCleanup + loadReferencedBlobKeys, which keeps
// pinning any InboundSpoolItem row that still exists (see the "iron law" test
// TestRunOrphanBlobCleanupKeepsReferencedAndSpoolKeys). retentionDays <= 0
// disables this cleanup.
func RunInboundSpoolCleanup(db *gorm.DB, now time.Time, retentionDays int) error {
	if retentionDays <= 0 {
		return nil
	}
	if !db.Migrator().HasTable(&models.InboundSpoolItem{}) {
		return nil
	}
	cutoff := now.AddDate(0, 0, -retentionDays)
	terminalStatuses := []string{models.SpoolStatusCompleted, models.SpoolStatusFailed}
	for {
		var ids []uint
		if err := db.Model(&models.InboundSpoolItem{}).
			Where("status IN ? AND created_at < ?", terminalStatuses, cutoff).
			Order("id asc").
			Limit(inboundSpoolCleanupBatchSize).
			Pluck("id", &ids).Error; err != nil {
			return err
		}
		if len(ids) == 0 {
			return nil
		}
		if err := db.Where("id IN ?", ids).Delete(&models.InboundSpoolItem{}).Error; err != nil {
			return err
		}
		if len(ids) < inboundSpoolCleanupBatchSize {
			return nil
		}
	}
}

func auditRetentionDays(value, fallback int) int {
	if value < 0 {
		return 0
	}
	if value == 0 {
		return fallback
	}
	return value
}
