package jobs

import (
	"log/slog"
	"strings"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/quota"

	"gorm.io/gorm"
)

const occupiedBytesBackfillBatch = 200

// BlobReader 是回填占用字节时可选的读接口。cleanup 传入的 *mailstore.Store 实现 Read，
// 但 BlobStore 本身不能加方法，避免波及全部 cleanup 实现。
type BlobReader interface {
	Read(key string) ([]byte, error)
}

type backfillCursor struct {
	createdAt time.Time
	id        string
}

// RunOccupiedBytesBackfill 最多补齐 batch 封旧信。原信不可读时继续向后查找，
// 不用正文替代原件，也不把本条标为已完成。无原件时按正文和附件计算。
func RunOccupiedBytesBackfill(db *gorm.DB, store BlobStore, now time.Time, batch int) (int, error) {
	return backfillOccupiedBytes(db, store, batch, nil)
}

func backfillOccupiedBytes(db *gorm.DB, store BlobStore, batch int, resume *backfillCursor) (int, error) {
	if db == nil || !db.Migrator().HasTable(&models.Message{}) {
		return 0, nil
	}
	if batch <= 0 {
		batch = occupiedBytesBackfillBatch
	}

	reader, hasReader := blobReaderOf(store)
	updated, skipped := 0, 0
	// 调度器每轮最多读两页，下一轮接着查，扫完再重试前面跳过的原件。
	// 单次调用没有跨轮状态，按页查到补齐上限或扫完为止。
	cursor := resume
	if cursor == nil {
		cursor = &backfillCursor{}
	}
	defer func() {
		if skipped > 0 {
			slog.Warn("storage accounting pending", "unreadable", skipped, "updated", updated)
		}
	}()

	for page := 0; resume == nil || page < 2; page++ {
		query := db.Select("id", "created_at", "raw_storage_key", "text_content", "html_content").
			Where("occupied_bytes_ready = ?", false).
			Order("created_at asc, id asc").
			Limit(batch)
		if cursor.id != "" {
			query = query.Where("created_at > ? OR (created_at = ? AND id > ?)", cursor.createdAt, cursor.createdAt, cursor.id)
		}
		var messages []models.Message
		if err := query.Find(&messages).Error; err != nil {
			return updated, err
		}
		for i := range messages {
			msg := messages[i]
			*cursor = backfillCursor{createdAt: msg.CreatedAt, id: msg.ID}
			occupied, ok, err := occupiedBytesForBackfill(db, reader, hasReader, msg)
			if err != nil {
				return updated, err
			}
			if !ok {
				skipped++
				continue
			}
			result := db.Model(&models.Message{}).
				Where("id = ? AND occupied_bytes_ready = ?", msg.ID, false).
				Updates(map[string]any{
					"occupied_bytes":       occupied,
					"occupied_bytes_ready": true,
				})
			if result.Error != nil {
				return updated, result.Error
			}
			updated += int(result.RowsAffected)
			if updated == batch {
				return updated, nil
			}
		}
		if len(messages) < batch {
			*cursor = backfillCursor{}
			break
		}
	}
	return updated, nil
}

func blobReaderOf(store BlobStore) (BlobReader, bool) {
	if store == nil {
		return nil, false
	}
	reader, ok := store.(BlobReader)
	return reader, ok
}

func occupiedBytesForBackfill(db *gorm.DB, reader BlobReader, hasReader bool, msg models.Message) (int64, bool, error) {
	key := strings.TrimSpace(msg.RawStorageKey)
	if key != "" {
		if !hasReader || reader == nil {
			return 0, false, nil
		}
		data, err := reader.Read(key)
		if err != nil {
			return 0, false, nil
		}
		return quota.OccupiedOf(key, int64(len(data)), msg.TextContent, msg.HTMLContent, 0), true, nil
	}

	attSum, err := sumAttachmentBytes(db, msg.ID)
	if err != nil {
		return 0, false, err
	}
	return quota.OccupiedOf("", 0, msg.TextContent, msg.HTMLContent, attSum), true, nil
}

func sumAttachmentBytes(db *gorm.DB, messageID string) (int64, error) {
	if db == nil || strings.TrimSpace(messageID) == "" || !db.Migrator().HasTable(&models.MessageAttachment{}) {
		return 0, nil
	}
	var total int64
	if err := db.Model(&models.MessageAttachment{}).
		Where("message_id = ?", messageID).
		Select("COALESCE(SUM(size_bytes), 0)").
		Scan(&total).Error; err != nil {
		return 0, err
	}
	return total, nil
}
