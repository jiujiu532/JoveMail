package db

import (
	"errors"
	"fmt"
	"time"

	"jovemail/internal/models"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// ErrUnsupportedSettingsHistoryScope 表示调用方试图为非白名单设置读写配置历史。
var ErrUnsupportedSettingsHistoryScope = errors.New("settings config history scope is not allowed")

type settingsVersionTarget struct {
	table   string
	columns []string
}

var settingsVersionTargets = []settingsVersionTarget{
	{table: "system_mail_plane_settings", columns: []string{"revision"}},
	{table: "plans", columns: []string{"config_rev"}},
	{table: "system_billing_settings", columns: []string{"pricing_rev", "payment_rev"}},
	{table: "login_settings", columns: []string{"registration_rev", "security_rev"}},
	{table: "oauth_provider_settings", columns: []string{"revision"}},
	{table: "system_quota_settings", columns: []string{"revision"}},
	{table: "domain_check_settings", columns: []string{"revision"}},
	{table: "donate_reward_settings", columns: []string{"revision"}},
}

// BackfillSettingsVersions 确保所有受并发版本保护的设置表行在迁移或升级后均持有 >= 1 的正整数版本号。
func BackfillSettingsVersions(db *gorm.DB) error {
	if db == nil {
		return nil
	}
	for _, target := range settingsVersionTargets {
		for _, col := range target.columns {
			ok, err := hasTableColumns(db, target.table, col)
			if err != nil {
				return fmt.Errorf("inspect %s.%s: %w", target.table, col, err)
			}
			if !ok {
				continue
			}
			if err := db.Table(target.table).
				Where(col+" IS NULL OR "+col+" < 1").
				Update(col, 1).Error; err != nil {
				return fmt.Errorf("backfill %s.%s: %w", target.table, col, err)
			}
		}
	}
	return nil
}

// EnsureSettingsBaselineHistory 在首次写入白名单设置新版本前，若当前基线版本尚无历史行，
// 则在同事务内幂等补录修改前的基线安全快照，保证相邻版本均可计算真实字段差异。
func EnsureSettingsBaselineHistory(tx *gorm.DB, entry models.SettingsConfigHistory) error {
	if !models.IsAllowedSettingsHistoryScope(entry.Scope) {
		return ErrUnsupportedSettingsHistoryScope
	}
	if entry.ObjectID == 0 || entry.Version < 1 {
		return errors.New("invalid settings history baseline key")
	}
	if entry.SchemaVersion < 1 {
		entry.SchemaVersion = models.SettingsHistorySchemaVersionV1
	}
	if entry.SavedAt.IsZero() {
		entry.SavedAt = time.Now().UTC()
	}
	return tx.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "scope"}, {Name: "object_id"}, {Name: "version"}},
		DoNothing: true,
	}).Create(&entry).Error
}

// RecordSettingsHistory 在同事务中写入白名单配置的新版安全快照。
func RecordSettingsHistory(tx *gorm.DB, entry models.SettingsConfigHistory) error {
	if !models.IsAllowedSettingsHistoryScope(entry.Scope) {
		return ErrUnsupportedSettingsHistoryScope
	}
	if entry.ObjectID == 0 || entry.Version < 1 {
		return errors.New("invalid settings history key")
	}
	if entry.SchemaVersion < 1 {
		entry.SchemaVersion = models.SettingsHistorySchemaVersionV1
	}
	if entry.SavedAt.IsZero() {
		entry.SavedAt = time.Now().UTC()
	}
	return tx.Create(&entry).Error
}

// ListSettingsHistory 按版本号倒序返回白名单配置历史记录。
func ListSettingsHistory(tx *gorm.DB, scope string, objectID uint, limit int) ([]models.SettingsConfigHistory, error) {
	if !models.IsAllowedSettingsHistoryScope(scope) {
		return nil, ErrUnsupportedSettingsHistoryScope
	}
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	var rows []models.SettingsConfigHistory
	err := tx.Where("scope = ? AND object_id = ?", scope, objectID).
		Order("version DESC").
		Limit(limit).
		Find(&rows).Error
	return rows, err
}

// GetSettingsHistoryVersion 读取白名单配置的指定版本安全快照。
func GetSettingsHistoryVersion(tx *gorm.DB, scope string, objectID uint, version int64) (models.SettingsConfigHistory, error) {
	if !models.IsAllowedSettingsHistoryScope(scope) {
		return models.SettingsConfigHistory{}, ErrUnsupportedSettingsHistoryScope
	}
	var row models.SettingsConfigHistory
	err := tx.Where("scope = ? AND object_id = ? AND version = ?", scope, objectID, version).First(&row).Error
	return row, err
}

// GetPreviousSettingsHistory 读取指定版本之前最近的一条历史快照（用于单版本详情计算字段差异）。
func GetPreviousSettingsHistory(tx *gorm.DB, scope string, objectID uint, beforeVersion int64) (*models.SettingsConfigHistory, error) {
	if !models.IsAllowedSettingsHistoryScope(scope) {
		return nil, ErrUnsupportedSettingsHistoryScope
	}
	var row models.SettingsConfigHistory
	err := tx.Where("scope = ? AND object_id = ? AND version < ?", scope, objectID, beforeVersion).
		Order("version DESC").
		First(&row).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &row, nil
}

// EnsurePlanBaselineHistory 在首次编辑历史已存在套餐前幂等补录修改前基线快照。
func EnsurePlanBaselineHistory(tx *gorm.DB, entry models.PlanConfigHistory) error {
	if entry.PlanID == 0 || entry.ConfigRev < 1 {
		return errors.New("invalid plan history baseline key")
	}
	if entry.SchemaVersion < 1 {
		entry.SchemaVersion = models.SettingsHistorySchemaVersionV1
	}
	if entry.SavedAt.IsZero() {
		entry.SavedAt = time.Now().UTC()
	}
	return tx.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "plan_id"}, {Name: "config_rev"}},
		DoNothing: true,
	}).Create(&entry).Error
}

// RecordPlanConfigHistory 在同事务中写入单套餐新版本安全快照。
func RecordPlanConfigHistory(tx *gorm.DB, entry models.PlanConfigHistory) error {
	if entry.PlanID == 0 || entry.ConfigRev < 1 {
		return errors.New("invalid plan history key")
	}
	if entry.SchemaVersion < 1 {
		entry.SchemaVersion = models.SettingsHistorySchemaVersionV1
	}
	if entry.SavedAt.IsZero() {
		entry.SavedAt = time.Now().UTC()
	}
	return tx.Create(&entry).Error
}

// ListPlanConfigHistory 按配置版本倒序返回单套餐配置历史。
func ListPlanConfigHistory(tx *gorm.DB, planID uint, limit int) ([]models.PlanConfigHistory, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	var rows []models.PlanConfigHistory
	err := tx.Where("plan_id = ?", planID).
		Order("config_rev DESC").
		Limit(limit).
		Find(&rows).Error
	return rows, err
}

// GetPlanConfigHistoryVersion 读取单套餐指定配置版本快照。
func GetPlanConfigHistoryVersion(tx *gorm.DB, planID uint, configRev int64) (models.PlanConfigHistory, error) {
	var row models.PlanConfigHistory
	err := tx.Where("plan_id = ? AND config_rev = ?", planID, configRev).First(&row).Error
	return row, err
}

// GetPreviousPlanConfigHistory 读取单套餐指定版本之前最近的一条历史快照。
func GetPreviousPlanConfigHistory(tx *gorm.DB, planID uint, beforeRev int64) (*models.PlanConfigHistory, error) {
	var row models.PlanConfigHistory
	err := tx.Where("plan_id = ? AND config_rev < ?", planID, beforeRev).
		Order("config_rev DESC").
		First(&row).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &row, nil
}
