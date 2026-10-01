package jobs

import (
	"strings"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/webhook"

	"gorm.io/gorm"
)

func RunExpiredPublicMailboxCleanup(db *gorm.DB, now time.Time, store BlobStore) error {
	if db == nil || !db.Migrator().HasTable(&models.PublicMailbox{}) {
		return nil
	}
	var boxes []models.PublicMailbox
	if err := db.Where("expires_at IS NOT NULL AND expires_at < ?", now).Find(&boxes).Error; err != nil {
		return err
	}
	for _, box := range boxes {
		if err := deleteExpiredPublicMailbox(db, box, store); err != nil {
			return err
		}
	}
	return nil
}

func deleteExpiredPublicMailbox(db *gorm.DB, box models.PublicMailbox, store BlobStore) error {
	var blobKeys []string
	if err := db.Transaction(func(tx *gorm.DB) error {
		query := tx.Model(&models.Message{}).Where("public_mailbox_id = ?", box.ID)
		keys, err := collectPublicMailboxStorageKeys(tx, query)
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
		if err := tx.Unscoped().Where("public_mailbox_id = ?", box.ID).Delete(&models.Message{}).Error; err != nil {
			return err
		}
		return tx.Delete(&box).Error
	}); err != nil {
		return err
	}
	bestEffortDeleteBlobs(store, blobKeys)
	return nil
}

func collectPublicMailboxStorageKeys(tx *gorm.DB, query *gorm.DB) ([]string, error) {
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
