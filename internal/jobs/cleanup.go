package jobs

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"jovemail/internal/config"
	"jovemail/internal/exportstore"
	"jovemail/internal/models"
	"jovemail/internal/scheduler"
	"jovemail/internal/sitecal"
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
	// 正式文件和写入残片共用同一份完整引用集，不能再单独按后缀清理。
	DeleteOrphans(now time.Time, minAge time.Duration, referenced map[string]struct{}) (int, error)
}

func StartCleanup(ctx context.Context, db *gorm.DB, cfg config.Config) {
	StartCleanupWithStores(ctx, db, cfg, nil, nil)
}

func StartCleanupWithStore(ctx context.Context, db *gorm.DB, cfg config.Config, store BlobStore) {
	StartCleanupWithStores(ctx, db, cfg, store, nil)
}

func StartCleanupWithStores(ctx context.Context, db *gorm.DB, cfg config.Config, store BlobStore, exportStore *exportstore.Store) {
	// 此入口在站点巡检调度和 HTTP 启动前同步执行。恢复失败时下次维护再试。
	recoverChecks := func() bool {
		count, err := recoverInterruptedDomainChecks(db, domainHealthProcessStart)
		if err != nil {
			slog.Warn("domain check recovery failed", "error_type", fmt.Sprintf("%T", err))
			return false
		}
		if count > 0 {
			slog.Info("interrupted domain checks closed", "count", count)
		}
		return true
	}
	recovered := recoverChecks()
	var cursor backfillCursor
	go scheduler.Every(ctx, "cleanup", cleanupInterval, false, func(taskCtx context.Context) {
		if !recovered {
			recovered = recoverChecks()
		}
		if err := runCleanup(db.WithContext(taskCtx), time.Now(), cfg, store, exportStore, &cursor); err != nil {
			slog.Warn("maintenance finished with failed steps")
		}
	})
}

func RunCleanup(db *gorm.DB, now time.Time) error {
	return RunCleanupWithConfig(db, now, config.Config{})
}

func RunCleanupWithConfig(db *gorm.DB, now time.Time, cfg config.Config) error {
	return RunCleanupWithConfigAndStore(db, now, cfg, nil)
}

func RunCleanupWithConfigAndStore(db *gorm.DB, now time.Time, cfg config.Config, store BlobStore) error {
	return RunCleanupWithConfigAndStores(db, now, cfg, store, nil)
}

func RunCleanupWithConfigAndStores(db *gorm.DB, now time.Time, cfg config.Config, store BlobStore, exportStore *exportstore.Store) error {
	return runCleanup(db, now, cfg, store, exportStore, nil)
}

// 各步骤独立提交，保留原有执行顺序。单步出错不阻塞其余维护工作。
func runCleanup(db *gorm.DB, now time.Time, cfg config.Config, store BlobStore, exportStore *exportstore.Store, cursor *backfillCursor) error {
	var stepErrors []error
	run := func(name string, fn func() error) {
		if err := runMaintenanceStep(name, fn); err != nil {
			stepErrors = append(stepErrors, fmt.Errorf("maintenance %s: %w", name, err))
		}
	}

	run("pending_domains", func() error {
		return RunPendingDomainCleanupWithDataProtection(db, now, !cfg.DisablePendingDomainDataProtection)
	})
	run("registrations", func() error { return RunExpiredRegistrationCleanup(db, now) })
	run("messages", func() error { return RunExpiredMessageCleanupWithStore(db, now, store) })
	run("email_delivery", func() error { return RunEmailDeliveryCleanup(db, now) })
	run("audit_logs", func() error {
		return RunAuditLogCleanup(db, now, auditRetentionDays(cfg.AuditLogRetentionDays, defaultAuditLogRetentionDays), auditRetentionDays(cfg.AuditActivityRetentionDays, defaultAuditActivityRetentionDays))
	})
	run("inbound_spool", func() error {
		return RunInboundSpoolCleanup(db, now, auditRetentionDays(cfg.InboundSpoolRetentionDays, defaultInboundSpoolRetentionDays))
	})
	run("delivery_evidence", func() error {
		if !db.Migrator().HasTable(&models.DeliveryEvidence{}) {
			return nil
		}
		return db.Where("accepted_at < ?", now.UTC().Add(-models.DeliveryEvidenceRetention)).Delete(&models.DeliveryEvidence{}).Error
	})
	run("live_claims", func() error { return RunExpiredRemoteLiveMailClaimCleanup(db, now) })
	run("pool_leases", func() error { return RunExpiredPoolLeaseReclaim(db, now) })
	run("mailboxes", func() error { return RunExpiredMailboxCleanup(db, now, store) })
	run("donate_growth", func() error { return RunDonateGrowth(db, now) })
	run("occupied_bytes", func() error {
		_, err := backfillOccupiedBytes(db, store, occupiedBytesBackfillBatch, cursor)
		return err
	})
	run("storage_warnings", func() error { return RunStorageWarnNotifications(db, now) })
	run("export_expiry", func() error {
		_, err := RunExpiredExportCleanup(db, now)
		return err
	})
	run("worker_runtime", func() error {
		return RunWorkerRuntimeCleanup(db, now)
	})
	// 导出私有对象清理与孤儿扫描同样采用安全独立步骤，引用查询失败时只记录告警、绝不误删。
	_ = runMaintenanceStep("export_objects", func() error {
		_, err := RunExportObjectGCCleanup(db, exportStore, now, defaultOrphanBlobMinAge)
		return err
	})
	// 孤儿清理仍是尽力补偿。引用查询失败时只记录告警，不能改走按后缀清理。
	_ = runMaintenanceStep("orphan_blobs", func() error {
		_, err := RunOrphanBlobCleanup(db, store, now, defaultOrphanBlobMinAge)
		return err
	})
	return errors.Join(stepErrors...)
}

func runMaintenanceStep(name string, fn func() error) (err error) {
	defer func() {
		if recover() != nil {
			err = errors.New("maintenance step panicked")
		}
		if err != nil {
			slog.Warn("maintenance step failed", "step", name, "error_type", fmt.Sprintf("%T", err))
		} else {
			slog.Debug("maintenance step completed", "step", name)
		}
	}()
	return fn()
}

func RunEmailDeliveryCleanup(db *gorm.DB, now time.Time) error {
	if !db.Migrator().HasTable(&models.EmailDelivery{}) {
		return nil
	}
	redactBefore := now.UTC().Add(-24 * time.Hour)
	deleteBefore := now.UTC().Add(-30 * 24 * time.Hour)
	return db.Transaction(func(tx *gorm.DB) error {
		redactCond, redactArg := sitecal.TimestampBeforeExpr(tx, "created_at", redactBefore)
		if err := tx.Model(&models.EmailDelivery{}).
			Where(redactCond+" AND status IN ?",
				redactArg,
				[]string{models.EmailDeliveryStatusSucceeded, models.EmailDeliveryStatusFailed},
			).
			Updates(map[string]any{
				"message_json":  "{}",
				"settings_json": "{}",
			}).Error; err != nil {
			return err
		}
		deleteCond, deleteArg := sitecal.TimestampBeforeExpr(tx, "created_at", deleteBefore)
		return tx.Where(deleteCond, deleteArg).Delete(&models.EmailDelivery{}).Error
	})
}

func RunExpiredRegistrationCleanup(db *gorm.DB, now time.Time) error {
	return db.Transaction(func(tx *gorm.DB) error {
		beforeCond, beforeArg := sitecal.TimestampBeforeExpr(tx, "expires_at", now)
		if tx.Migrator().HasTable(&models.PendingRegistration{}) {
			if err := tx.Where(beforeCond, beforeArg).Delete(&models.PendingRegistration{}).Error; err != nil {
				return err
			}
		}
		if tx.Migrator().HasTable(&models.RegistrationCaptcha{}) {
			return tx.Where(beforeCond, beforeArg).Delete(&models.RegistrationCaptcha{}).Error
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
		// 原信的保留期限可能来自站点本地时区或邮箱的 UTC 到期时间，统一按跨方言精确 UTC 比较。
		expiredMessages := tx.Unscoped().Model(&models.Message{}).Where("remote_connection_id IS NULL")
		beforeCond, beforeArg := sitecal.TimestampBeforeExpr(tx, "expires_at", now)
		expiredMessages = expiredMessages.Where(beforeCond, beforeArg)
		expiredMessages = expiredMessages.Session(&gorm.Session{})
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
		return expiredMessages.Delete(&models.Message{}).Error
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
	if db == nil {
		return nil, gorm.ErrInvalidDB
	}
	// 三张表都必须可读。软删除的邮件和任意状态的入站记录仍可能持有原件。
	referenced := make(map[string]struct{})
	for _, source := range []struct {
		model  any
		column string
	}{
		{&models.Message{}, "raw_storage_key"},
		{&models.MessageAttachment{}, "storage_key"},
		{&models.InboundSpoolItem{}, "raw_storage_key"},
	} {
		var keys []string
		if err := db.Unscoped().Model(source.model).Where(source.column+" <> ''").Pluck(source.column, &keys).Error; err != nil {
			return nil, err
		}
		for _, key := range keys {
			if key = strings.TrimSpace(key); key != "" {
				referenced[key] = struct{}{}
			}
		}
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
	beforeCond, beforeArg := sitecal.TimestampBeforeExpr(db, "pending_delete_at", now)
	return db.Where(
		"active = ? AND first_verified_at IS NULL AND pending_delete_at IS NOT NULL AND "+beforeCond,
		true,
		beforeArg,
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
	// 审计保留期属于绝对持续时长，按纯 UTC 24h 整数倍计算，不受宿主时区与 DST 缩放影响。
	if activityRetentionDays > 0 {
		cutoff := now.UTC().Add(-time.Duration(activityRetentionDays) * 24 * time.Hour)
		cond, arg := sitecal.TimestampBeforeExpr(db, "created_at", cutoff)
		if err := db.Where("category = ? AND "+cond, "activity", arg).Delete(&models.AuditLog{}).Error; err != nil {
			return err
		}
	}
	if securityRetentionDays > 0 {
		cutoff := now.UTC().Add(-time.Duration(securityRetentionDays) * 24 * time.Hour)
		cond, arg := sitecal.TimestampBeforeExpr(db, "created_at", cutoff)
		return db.Where("(category <> ? OR category = '' OR category IS NULL) AND "+cond, "activity", arg).Delete(&models.AuditLog{}).Error
	}
	return nil
}

// RunExpiredRemoteLiveMailClaimCleanup 删除已过期的 live 取信 claim，允许同一封重新交付。
func RunExpiredRemoteLiveMailClaimCleanup(db *gorm.DB, now time.Time) error {
	if db == nil || !db.Migrator().HasTable(&models.RemoteLiveMailClaim{}) {
		return nil
	}
	cond, arg := sitecal.TimestampBeforeExpr(db, "expires_at", now)
	return db.Where(cond, arg).Delete(&models.RemoteLiveMailClaim{}).Error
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
	// 入站暂存清理属于绝对持续时长，按纯 UTC 24h 整数倍计算，不受宿主时区与 DST 影响。
	cutoff := now.UTC().Add(-time.Duration(retentionDays) * 24 * time.Hour)
	cond, arg := sitecal.TimestampBeforeExpr(db, "created_at", cutoff)
	terminalStatuses := []string{models.SpoolStatusCompleted, models.SpoolStatusFailed}
	for {
		var ids []uint
		if err := db.Model(&models.InboundSpoolItem{}).
			Where("status IN ? AND "+cond, terminalStatuses, arg).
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

// RunWorkerRuntimeCleanup 清理 T17 跨进程事件发件箱中的过期记录，并收敛失联僵尸 Worker 实例与陈旧已停历史。
func RunWorkerRuntimeCleanup(db *gorm.DB, now time.Time) error {
	if db == nil {
		return nil
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}

	if db.Migrator().HasTable(&models.RuntimeEvent{}) {
		eventCutoff := now.Add(-time.Hour)
		cond, arg := sitecal.TimestampBeforeExpr(db, "created_at", eventCutoff)
		if err := db.Where(cond, arg).Delete(&models.RuntimeEvent{}).Error; err != nil {
			return err
		}
	}

	if db.Migrator().HasTable(&models.WorkerInstance{}) {
		staleHeartbeatCutoff := now.Add(-5 * time.Minute)
		hbCond, hbArg := sitecal.TimestampBeforeExpr(db, "last_heartbeat_at", staleHeartbeatCutoff)
		if err := db.Model(&models.WorkerInstance{}).
			Where("status <> ? AND "+hbCond, models.WorkerInstanceStatusStopped, hbArg).
			Updates(map[string]any{
				"status":     models.WorkerInstanceStatusStopped,
				"stopped_at": now,
				"updated_at": now,
			}).Error; err != nil {
			return err
		}

		stoppedCutoff := now.Add(-7 * 24 * time.Hour)
		updCond, updArg := sitecal.TimestampBeforeExpr(db, "updated_at", stoppedCutoff)
		if err := db.Where("status = ? AND "+updCond, models.WorkerInstanceStatusStopped, updArg).
			Delete(&models.WorkerInstance{}).Error; err != nil {
			return err
		}
	}
	return nil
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
