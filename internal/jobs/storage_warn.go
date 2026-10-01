package jobs

import (
	"errors"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/quota"

	"gorm.io/gorm"
)

const (
	storageWarnNotificationType = "STORAGE_WARN"
	defaultStorageWarnPercent   = 80
	defaultStorageWarnTemplate  = "存储已超过 {percent}%"
)

// RunStorageWarnNotifications 给已补完占用且达到提醒水位的用户插一条 STORAGE_WARN。
// 未补完不发；24h 内已有同类型通知（已读也算）不再插。percent<=0 关闭。
func RunStorageWarnNotifications(db *gorm.DB, now time.Time) error {
	if db == nil || !db.Migrator().HasTable(&models.Notification{}) {
		return nil
	}
	if now.IsZero() {
		now = time.Now()
	}

	percent, template, err := loadStorageWarnSettings(db)
	if err != nil {
		return err
	}
	if percent <= 0 {
		return nil
	}
	if percent > 100 {
		percent = 100
	}

	ownerIDs, err := countedStorageOwnerIDs(db)
	if err != nil {
		return err
	}

	since := now.Add(-24 * time.Hour)
	message := storageWarnMessage(template, percent)
	for _, ownerID := range ownerIDs {
		if ownerID == 0 {
			continue
		}
		ready, err := quota.AccountingReady(db, ownerID)
		if err != nil {
			return err
		}
		if !ready {
			continue
		}
		eff, err := quota.ResolveDimension(db, ownerID, quota.DimStorageBytes)
		if err != nil {
			return err
		}
		if eff.Limit <= 0 {
			continue
		}
		if eff.Used*100 < eff.Limit*int64(percent) {
			continue
		}
		exists, err := hasRecentStorageWarn(db, ownerID, since)
		if err != nil {
			return err
		}
		if exists {
			continue
		}
		userID := ownerID
		row := models.Notification{
			UserID:    &userID,
			Type:      storageWarnNotificationType,
			Message:   message,
			Read:      false,
			CreatedAt: now,
		}
		if err := db.Create(&row).Error; err != nil {
			return err
		}
	}
	return nil
}

func loadStorageWarnSettings(db *gorm.DB) (int, string, error) {
	if db == nil || !db.Migrator().HasTable(&models.SystemQuotaSettings{}) {
		return defaultStorageWarnPercent, "", nil
	}
	var settings models.SystemQuotaSettings
	err := db.First(&settings).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return defaultStorageWarnPercent, "", nil
	}
	if err != nil {
		return 0, "", err
	}
	return settings.StorageWarnPercent, settings.StorageWarnMessage, nil
}

func countedStorageOwnerIDs(db *gorm.DB) ([]uint, error) {
	if db == nil || !db.Migrator().HasTable(&models.Message{}) {
		return nil, nil
	}
	query := db.Model(&models.Message{}).Where("owner_id IS NOT NULL")
	if db.Migrator().HasTable(&models.RemoteConnection{}) {
		query = query.Where(`remote_connection_id IS NULL OR remote_connection_id IN (
			SELECT id FROM remote_connections WHERE access_mode IS NULL OR lower(trim(access_mode)) <> ?
		)`, models.RemoteAccessModePool)
	} else {
		query = query.Where("remote_connection_id IS NULL")
	}
	var ownerIDs []uint
	if err := query.Distinct("owner_id").Pluck("owner_id", &ownerIDs).Error; err != nil {
		return nil, err
	}
	return ownerIDs, nil
}

func hasRecentStorageWarn(db *gorm.DB, userID uint, since time.Time) (bool, error) {
	var count int64
	if err := db.Model(&models.Notification{}).
		Where("user_id = ? AND type = ? AND created_at > ?", userID, storageWarnNotificationType, since).
		Limit(1).
		Count(&count).Error; err != nil {
		return false, err
	}
	return count > 0, nil
}

func storageWarnMessage(template string, percent int) string {
	template = strings.TrimSpace(template)
	if template == "" {
		template = defaultStorageWarnTemplate
	}
	return strings.ReplaceAll(template, "{percent}", strconv.Itoa(percent))
}
