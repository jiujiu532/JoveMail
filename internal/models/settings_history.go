package models

import "time"

const (
	// SettingsHistoryScopeDonateRewards 为捐域奖励整套配置的历史白名单标识。
	SettingsHistoryScopeDonateRewards = "donate_rewards"
	// SettingsHistoryScopeMailPlanes 为邮件平面渠道整页配置的历史白名单标识。
	SettingsHistoryScopeMailPlanes = "mail_planes"
	// SettingsHistoryScopePlan 为单套餐配置的历史逻辑标识（落库于 plan_config_history）。
	SettingsHistoryScopePlan = "plan"

	// SettingsHistorySchemaVersionV1 是配置安全快照当前结构版本号。
	SettingsHistorySchemaVersionV1 = 1
)

// IsAllowedSettingsHistoryScope 校验 settings_config_histories 允许持久化的白名单范围。
// 严格禁止对白名单之外的系统设置（如支付密钥、注册发信、全局配额等）落历史快照。
func IsAllowedSettingsHistoryScope(scope string) bool {
	return scope == SettingsHistoryScopeDonateRewards || scope == SettingsHistoryScopeMailPlanes
}

// PlanConfigHistory 记录单个会员套餐的每次发布安全快照（仅配置版本，不混用权益版本生命周期）。
type PlanConfigHistory struct {
	PlanID          uint      `gorm:"primaryKey;autoIncrement:false;index:idx_plan_config_history_saved_at,priority:1" json:"plan_id"`
	ConfigRev       int64     `gorm:"primaryKey;autoIncrement:false;index:idx_plan_config_history_saved_at,priority:3,sort:desc;check:chk_plan_config_history_rev,config_rev >= 1" json:"version"`
	SchemaVersion   int       `gorm:"not null;default:1;check:chk_plan_config_history_schema,schema_version >= 1" json:"schema_version"`
	SafeSnapshot    string    `gorm:"type:text;not null" json:"safe_snapshot"`
	BenefitID       *uint     `gorm:"index" json:"benefit_id,omitempty"`
	ActorID         uint      `gorm:"not null;default:0" json:"actor_id"`
	ActorEmail      string    `gorm:"size:255;not null;default:''" json:"actor_email"`
	RestoredFromRev *int64    `json:"restored_from_version,omitempty"`
	SavedAt         time.Time `gorm:"index:idx_plan_config_history_saved_at,priority:2,sort:desc;not null" json:"saved_at"`
}

func (PlanConfigHistory) TableName() string {
	return "plan_config_history"
}

// SettingsConfigHistory 仅记录白名单两类单例配置（donate_rewards / mail_planes）的安全历史快照。
// 数据库层通过 CHECK 约束硬阻断任何非白名单 scope 写入。
type SettingsConfigHistory struct {
	ID                  uint      `gorm:"primaryKey" json:"id"`
	Scope               string    `gorm:"size:40;not null;uniqueIndex:idx_settings_cfg_hist_scope_obj_ver,priority:1;index:idx_settings_cfg_hist_lookup,priority:1;check:chk_settings_config_histories_scope,scope IN ('donate_rewards', 'mail_planes')" json:"scope"`
	ObjectID            uint      `gorm:"not null;uniqueIndex:idx_settings_cfg_hist_scope_obj_ver,priority:2;index:idx_settings_cfg_hist_lookup,priority:2" json:"object_id"`
	Version             int64     `gorm:"not null;uniqueIndex:idx_settings_cfg_hist_scope_obj_ver,priority:3;index:idx_settings_cfg_hist_lookup,priority:4,sort:desc;check:chk_settings_config_histories_version,version >= 1" json:"version"`
	SchemaVersion       int       `gorm:"not null;default:1;check:chk_settings_config_histories_schema,schema_version >= 1" json:"schema_version"`
	SafeSnapshot        string    `gorm:"type:text;not null" json:"safe_snapshot"`
	ActorID             uint      `gorm:"not null;default:0" json:"actor_id"`
	ActorEmail          string    `gorm:"size:255;not null;default:''" json:"actor_email"`
	RestoredFromVersion *int64    `json:"restored_from_version,omitempty"`
	SavedAt             time.Time `gorm:"not null;index:idx_settings_cfg_hist_lookup,priority:3,sort:desc" json:"saved_at"`
}

func (SettingsConfigHistory) TableName() string {
	return "settings_config_histories"
}
