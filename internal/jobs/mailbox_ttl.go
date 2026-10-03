package jobs

import (
	"time"

	"jovemail/internal/models"
	"jovemail/internal/webhook"

	"gorm.io/gorm"
)

// RunExpiredMailboxCleanup 只扫第一方 mailboxes.expires_at，不扫公共箱或远程。
func RunExpiredMailboxCleanup(db *gorm.DB, now time.Time, store BlobStore) error {
	if db == nil || !db.Migrator().HasTable(&models.Mailbox{}) {
		return nil
	}
	var boxes []models.Mailbox
	if err := db.Where("expires_at IS NOT NULL AND expires_at <= ?", now).Find(&boxes).Error; err != nil {
		return err
	}
	for _, box := range boxes {
		if err := deleteExpiredMailbox(db, box, store); err != nil {
			return err
		}
	}
	return nil
}

func deleteExpiredMailbox(db *gorm.DB, mailbox models.Mailbox, store BlobStore) error {
	var blobKeys []string
	if err := db.Transaction(func(tx *gorm.DB) error {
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
		query := tx.Model(&models.Message{}).Where(
			"remote_connection_id IS NULL AND public_mailbox_id IS NULL AND (mailbox_id = ? OR (owner_id = ? AND recipient = ?) OR (owner_id IS NULL AND recipient = ?))",
			mailbox.ID, mailbox.OwnerID, mailbox.Email, mailbox.Email,
		)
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
		if err := tx.Unscoped().Where(
			"remote_connection_id IS NULL AND public_mailbox_id IS NULL AND (mailbox_id = ? OR (owner_id = ? AND recipient = ?) OR (owner_id IS NULL AND recipient = ?))",
			mailbox.ID, mailbox.OwnerID, mailbox.Email, mailbox.Email,
		).Delete(&models.Message{}).Error; err != nil {
			return err
		}
		return tx.Delete(&mailbox).Error
	}); err != nil {
		return err
	}
	bestEffortDeleteBlobs(store, blobKeys)
	return nil
}
