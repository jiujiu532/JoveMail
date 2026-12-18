package jobs

import (
	"time"

	"jovemail/internal/models"
	"jovemail/internal/webhook"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// RunExpiredMailboxCleanup 只扫第一方 mailboxes.expires_at，不清理远程邮件。
func RunExpiredMailboxCleanup(db *gorm.DB, now time.Time, store BlobStore) error {
	if db == nil || !db.Migrator().HasTable(&models.Mailbox{}) {
		return nil
	}
	var boxes []models.Mailbox
	return models.ScopeExpiredMailboxes(db, now).FindInBatches(&boxes, 200, func(_ *gorm.DB, _ int) error {
		for _, box := range boxes {
			if err := deleteExpiredMailbox(db, box, now, store); err != nil {
				return err
			}
		}
		return nil
	}).Error
}

func deleteExpiredMailbox(db *gorm.DB, mailbox models.Mailbox, now time.Time, store BlobStore) error {
	var blobKeys []string
	if err := db.Transaction(func(tx *gorm.DB) error {
		// 扫描和清理间可能已经释放或同址重建。按原实体加锁，不让旧任务接触新箱。
		var current models.Mailbox
		row := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("id = ? AND owner_id = ? AND email = ?", mailbox.ID, mailbox.OwnerID, mailbox.Email).Limit(1).Find(&current)
		if row.Error != nil || row.RowsAffected == 0 || !current.ExpiredAt(now) {
			return row.Error
		}
		if tx.Migrator().HasTable(&models.ShareLink{}) {
			shareLinks := tx.Model(&models.ShareLink{}).Where("resource_type = ? AND mailbox_id = ?", models.ShareResourceTypeMailbox, mailbox.ID)
			if tx.Migrator().HasTable(&models.ShareLinkAccessLog{}) {
				if err := tx.Where("share_link_id IN (?)", shareLinks.Select("id")).Delete(&models.ShareLinkAccessLog{}).Error; err != nil {
					return err
				}
			}
			if err := tx.Where("resource_type = ? AND mailbox_id = ?", models.ShareResourceTypeMailbox, mailbox.ID).Delete(&models.ShareLink{}).Error; err != nil {
				return err
			}
		}
		query := tx.Unscoped().Model(&models.Message{}).
			Where("remote_connection_id IS NULL AND mailbox_id = ? AND (owner_id = ? OR owner_id IS NULL)", current.ID, current.OwnerID).
			Session(&gorm.Session{})
		keys, err := collectExpiredMessageStorageKeys(tx, query)
		if err != nil {
			return err
		}
		blobKeys = keys
		if tx.Migrator().HasTable(&models.WebhookDelivery{}) {
			if err := webhook.RedactMessageDeliveriesForQuery(tx, query, time.Now().UTC(), webhook.RedactionReasonMessageDeleted); err != nil {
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
		if err := query.Delete(&models.Message{}).Error; err != nil {
			return err
		}
		return tx.Delete(&mailbox).Error
	}); err != nil {
		return err
	}
	bestEffortDeleteBlobs(store, blobKeys)
	return nil
}
