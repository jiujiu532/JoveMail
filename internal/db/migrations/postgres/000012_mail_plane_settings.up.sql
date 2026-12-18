-- 域名邮箱和高级邮箱默认开放，具体类型默认停售。
CREATE TABLE IF NOT EXISTS system_mail_plane_settings (
    id BIGINT PRIMARY KEY,
    domain_enabled BOOLEAN NOT NULL DEFAULT true,
    advanced_enabled BOOLEAN NOT NULL DEFAULT true,
    family_settings_json TEXT,
    created_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ
);
