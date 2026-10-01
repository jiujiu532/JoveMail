-- 高级 Outlook 真售：购买 1–xx 范围。remote_pool_assignments.expires_at 由 AutoMigrate 加列
--（新库 SQL 先于表创建，禁止在此 ALTER 该表）。
ALTER TABLE system_mail_plane_settings ADD COLUMN IF NOT EXISTS advanced_buy_min INTEGER NOT NULL DEFAULT 1;
ALTER TABLE system_mail_plane_settings ADD COLUMN IF NOT EXISTS advanced_buy_max INTEGER NOT NULL DEFAULT 20;

CREATE TABLE IF NOT EXISTS remote_message_tombstones (
    id BIGSERIAL PRIMARY KEY,
    remote_connection_id BIGINT NOT NULL,
    provider_message_key TEXT NOT NULL,
    created_at TIMESTAMPTZ,
    UNIQUE (remote_connection_id, provider_message_key)
);
