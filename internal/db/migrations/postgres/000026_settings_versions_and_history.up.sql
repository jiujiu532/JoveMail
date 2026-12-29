-- T07 设置并发版本与白名单配置历史（PostgreSQL）：
-- 1. 幂等创建白名单配置历史表与索引；
-- 2. 逐表通过 to_regclass('<table>') 按当前 search_path 判断表是否存在，幂等补齐并发版本列并回填 <1/NULL 为 1。

CREATE TABLE IF NOT EXISTS plan_config_history (
	plan_id BIGINT NOT NULL,
	config_rev BIGINT NOT NULL CONSTRAINT chk_plan_config_history_rev CHECK (config_rev >= 1),
	schema_version BIGINT NOT NULL DEFAULT 1 CONSTRAINT chk_plan_config_history_schema CHECK (schema_version >= 1),
	safe_snapshot TEXT NOT NULL,
	benefit_id BIGINT NULL,
	actor_id BIGINT NOT NULL DEFAULT 0,
	actor_email VARCHAR(255) NOT NULL DEFAULT '',
	restored_from_rev BIGINT NULL,
	saved_at TIMESTAMPTZ NOT NULL,
	PRIMARY KEY (plan_id, config_rev)
);

CREATE INDEX IF NOT EXISTS idx_plan_config_history_saved_at
	ON plan_config_history (plan_id, saved_at DESC, config_rev DESC);

CREATE TABLE IF NOT EXISTS settings_config_histories (
	id BIGSERIAL PRIMARY KEY,
	scope VARCHAR(40) NOT NULL CONSTRAINT chk_settings_config_histories_scope CHECK (scope IN ('donate_rewards', 'mail_planes')),
	object_id BIGINT NOT NULL,
	version BIGINT NOT NULL CONSTRAINT chk_settings_config_histories_version CHECK (version >= 1),
	schema_version BIGINT NOT NULL DEFAULT 1 CONSTRAINT chk_settings_config_histories_schema CHECK (schema_version >= 1),
	safe_snapshot TEXT NOT NULL,
	actor_id BIGINT NOT NULL DEFAULT 0,
	actor_email VARCHAR(255) NOT NULL DEFAULT '',
	restored_from_version BIGINT NULL,
	saved_at TIMESTAMPTZ NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_settings_cfg_hist_scope_obj_ver
	ON settings_config_histories (scope, object_id, version);

CREATE INDEX IF NOT EXISTS idx_settings_cfg_hist_lookup
	ON settings_config_histories (scope, object_id, saved_at DESC, version DESC);

DO $$
BEGIN
	IF to_regclass('system_mail_plane_settings') IS NOT NULL THEN
		ALTER TABLE system_mail_plane_settings ADD COLUMN IF NOT EXISTS revision BIGINT NOT NULL DEFAULT 1;
		UPDATE system_mail_plane_settings SET revision = 1 WHERE revision IS NULL OR revision < 1;
	END IF;
END $$;

DO $$
BEGIN
	IF to_regclass('plans') IS NOT NULL THEN
		ALTER TABLE plans ADD COLUMN IF NOT EXISTS config_rev BIGINT NOT NULL DEFAULT 1;
		UPDATE plans SET config_rev = 1 WHERE config_rev IS NULL OR config_rev < 1;
	END IF;
END $$;

DO $$
BEGIN
	IF to_regclass('system_billing_settings') IS NOT NULL THEN
		ALTER TABLE system_billing_settings ADD COLUMN IF NOT EXISTS pricing_rev BIGINT NOT NULL DEFAULT 1;
		ALTER TABLE system_billing_settings ADD COLUMN IF NOT EXISTS payment_rev BIGINT NOT NULL DEFAULT 1;
		UPDATE system_billing_settings SET pricing_rev = 1 WHERE pricing_rev IS NULL OR pricing_rev < 1;
		UPDATE system_billing_settings SET payment_rev = 1 WHERE payment_rev IS NULL OR payment_rev < 1;
	END IF;
END $$;

DO $$
BEGIN
	IF to_regclass('login_settings') IS NOT NULL THEN
		ALTER TABLE login_settings ADD COLUMN IF NOT EXISTS registration_rev BIGINT NOT NULL DEFAULT 1;
		ALTER TABLE login_settings ADD COLUMN IF NOT EXISTS security_rev BIGINT NOT NULL DEFAULT 1;
		UPDATE login_settings SET registration_rev = 1 WHERE registration_rev IS NULL OR registration_rev < 1;
		UPDATE login_settings SET security_rev = 1 WHERE security_rev IS NULL OR security_rev < 1;
	END IF;
END $$;

DO $$
BEGIN
	IF to_regclass('oauth_provider_settings') IS NOT NULL THEN
		ALTER TABLE oauth_provider_settings ADD COLUMN IF NOT EXISTS revision BIGINT NOT NULL DEFAULT 1;
		UPDATE oauth_provider_settings SET revision = 1 WHERE revision IS NULL OR revision < 1;
	END IF;
END $$;

DO $$
BEGIN
	IF to_regclass('system_quota_settings') IS NOT NULL THEN
		ALTER TABLE system_quota_settings ADD COLUMN IF NOT EXISTS revision BIGINT NOT NULL DEFAULT 1;
		UPDATE system_quota_settings SET revision = 1 WHERE revision IS NULL OR revision < 1;
	END IF;
END $$;

DO $$
BEGIN
	IF to_regclass('domain_check_settings') IS NOT NULL THEN
		ALTER TABLE domain_check_settings ADD COLUMN IF NOT EXISTS revision BIGINT NOT NULL DEFAULT 1;
		UPDATE domain_check_settings SET revision = 1 WHERE revision IS NULL OR revision < 1;
	END IF;
END $$;

DO $$
BEGIN
	IF to_regclass('donate_reward_settings') IS NOT NULL THEN
		ALTER TABLE donate_reward_settings ADD COLUMN IF NOT EXISTS revision BIGINT NOT NULL DEFAULT 1;
		UPDATE donate_reward_settings SET revision = 1 WHERE revision IS NULL OR revision < 1;
	END IF;
END $$;
