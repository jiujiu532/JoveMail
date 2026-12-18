-- 域名邮箱和高级邮箱默认开放，具体类型默认停售。
CREATE TABLE IF NOT EXISTS system_mail_plane_settings (
    id INTEGER PRIMARY KEY,
    domain_enabled NUMERIC NOT NULL DEFAULT true,
    advanced_enabled NUMERIC NOT NULL DEFAULT true,
    family_settings_json TEXT,
    created_at DATETIME,
    updated_at DATETIME
);
