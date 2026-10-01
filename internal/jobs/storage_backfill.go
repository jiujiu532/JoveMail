package jobs

import (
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

// RunOccupiedBytesBackfill 给 occupied_bytes_ready=false 的旧信补占用字节。
// 有 EML 且可读则只计文件长度；读失败本行跳过、不标 ready。无 EML 按正文+附件公式。
// 不删信、不闸。batch<=0 时按 200。
func RunOccupiedBytesBackfill(db *gorm.DB, store BlobStore, now time.Time, batch int) (int, error) {
	if db == nil || !db.Migrator().HasTable(&models.Message{}) {
		return 0, nil
	}
	if batch <= 0 {
		batch = occupiedBytesBackfillBatch
	}

	var messages []models.Message
	if err := db.Where("occupied_bytes_ready = ?", false).
		Order("created_at asc").
		Limit(batch).
		Find(&messages).Error; err != nil {
		return 0, err
	}

	reader, hasReader := blobReaderOf(store)
	updated := 0
	for i := range messages {
		msg := messages[i]
		occupied, ok, err := occupiedBytesForBackfill(db, reader, hasReader, msg)
		if err != nil {
			return updated, err
		}
		if !ok {
			continue
		}
		if err := db.Model(&models.Message{}).
			Where("id = ?", msg.ID).
			Updates(map[string]any{
				"occupied_bytes":       occupied,
				"occupied_bytes_ready": true,
			}).Error; err != nil {
			return updated, err
		}
		updated++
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
