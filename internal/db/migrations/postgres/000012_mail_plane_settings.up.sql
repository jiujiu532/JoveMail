-- 三平面功能开放单例：默认开/开/开；family 开售默认关，由 EnsureSystemMailPlaneSettings 规范化。
CREATE TABLE IF NOT EXISTS system_mail_plane_settings (
    id BIGINT PRIMARY KEY,
    domain_enabled BOOLEAN NOT NULL DEFAULT true,
    advanced_enabled BOOLEAN NOT NULL DEFAULT true,
    public_enabled BOOLEAN NOT NULL DEFAULT true,
    family_settings_json TEXT,
    created_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ
);
