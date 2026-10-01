package httpapi

import (
	"log/slog"
	"strings"

	"jovemail/internal/models"

	"gorm.io/gorm"
)

type mailBlobDeleter interface {
	Delete(key string) error
}

// collectMessageStorageKeys gathers EML/attachment storage keys for messages
// selected by query before those rows are deleted from the database.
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
	var attKeys []string
	if tx.Migrator().HasTable(&models.MessageAttachment{}) {
		if err := tx.Model(&models.MessageAttachment{}).
			Where("message_id IN (?)", query.Select("id")).
			Where("storage_key IS NOT NULL AND storage_key <> ''").
			Pluck("storage_key", &attKeys).Error; err != nil {
			return nil, err
		}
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

func bestEffortDeleteMailBlobs(store any, keys []string) {
	if store == nil || len(keys) == 0 {
		return
	}
	deleter, ok := store.(mailBlobDeleter)
	if !ok {
		return
	}
	for _, key := range keys {
		key = strings.TrimSpace(key)
		if key == "" {
			continue
		}
		if err := deleter.Delete(key); err != nil {
			slog.Warn("mail blob delete failed; left for orphan gc", "key", key, "error", err)
		}
	}
}

func (h *Handler) bestEffortDeleteMailBlobs(keys []string) {
	if h == nil {
		return
	}
	bestEffortDeleteMailBlobs(h.MailStore, keys)
}
