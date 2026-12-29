-- T07 设置并发版本与白名单配置历史（SQLite）：
-- 1. 仅建两张限定白名单配置历史表与索引；
-- 2. 7 张设置表的新版本列交由随后的 GORM AutoMigrate 自动补齐，再由 BackfillSettingsVersions 回填 <1/NULL 为 1，
--    避免初装空库时对尚不存在的旧表执行 ALTER TABLE。

CREATE TABLE IF NOT EXISTS plan_config_history (
	plan_id INTEGER NOT NULL,
	config_rev INTEGER NOT NULL CONSTRAINT chk_plan_config_history_rev CHECK (config_rev >= 1),
	schema_version INTEGER NOT NULL DEFAULT 1 CONSTRAINT chk_plan_config_history_schema CHECK (schema_version >= 1),
	safe_snapshot TEXT NOT NULL,
	benefit_id INTEGER NULL,
	actor_id INTEGER NOT NULL DEFAULT 0,
	actor_email TEXT NOT NULL DEFAULT '',
	restored_from_rev INTEGER NULL,
	saved_at TIMESTAMP NOT NULL,
	PRIMARY KEY (plan_id, config_rev)
);

CREATE INDEX IF NOT EXISTS idx_plan_config_history_saved_at
	ON plan_config_history (plan_id, saved_at DESC, config_rev DESC);

CREATE TABLE IF NOT EXISTS settings_config_histories (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	scope TEXT NOT NULL CONSTRAINT chk_settings_config_histories_scope CHECK (scope IN ('donate_rewards', 'mail_planes')),
	object_id INTEGER NOT NULL,
	version INTEGER NOT NULL CONSTRAINT chk_settings_config_histories_version CHECK (version >= 1),
	schema_version INTEGER NOT NULL DEFAULT 1 CONSTRAINT chk_settings_config_histories_schema CHECK (schema_version >= 1),
	safe_snapshot TEXT NOT NULL,
	actor_id INTEGER NOT NULL DEFAULT 0,
	actor_email TEXT NOT NULL DEFAULT '',
	restored_from_version INTEGER NULL,
	saved_at TIMESTAMP NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_settings_cfg_hist_scope_obj_ver
	ON settings_config_histories (scope, object_id, version);

CREATE INDEX IF NOT EXISTS idx_settings_cfg_hist_lookup
	ON settings_config_histories (scope, object_id, saved_at DESC, version DESC);
