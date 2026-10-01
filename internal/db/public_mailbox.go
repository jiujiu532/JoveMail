package db

import (
	"fmt"

	"jovemail/internal/models"

	"gorm.io/gorm"
)

func defaultPublicSourceCredentialMode(sourceID string) string {
	switch sourceID {
	case models.PublicSourceGuerrilla, models.PublicSourceMailTM:
		return models.PublicCredentialModeNone
	default:
		return models.PublicCredentialModeUserOnly
	}
}

// EnsurePublicSourceSettings 写入五源目录行。已有行不覆盖开关/模式/站点密钥。
func EnsurePublicSourceSettings(db *gorm.DB) error {
	if db == nil {
		return nil
	}
	if !db.Migrator().HasTable(&models.PublicSourceSetting{}) {
		return nil
	}
	for _, sourceID := range models.AllPublicSourceIDs() {
		var existing models.PublicSourceSetting
		err := db.Where("source_id = ?", sourceID).First(&existing).Error
		if err == nil {
			continue
		}
		if err != gorm.ErrRecordNotFound {
			return fmt.Errorf("load public source %s: %w", sourceID, err)
		}
		row := models.PublicSourceSetting{
			SourceID:       sourceID,
			Enabled:        true,
			CredentialMode: defaultPublicSourceCredentialMode(sourceID),
		}
		if err := db.Create(&row).Error; err != nil {
			if err2 := db.Where("source_id = ?", sourceID).First(&existing).Error; err2 != nil {
				return fmt.Errorf("create public source %s: %w", sourceID, err)
			}
		}
	}
	return nil
}
