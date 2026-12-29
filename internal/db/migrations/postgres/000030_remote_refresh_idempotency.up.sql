-- 为已存在的 remote_refresh_jobs 表幂等补齐 request_id / request_fingerprint 列及部分唯一索引；
-- 全新空库由随后的 GORM AutoMigrate 建表并由 EnsureRemoteRefreshIdempotencySchema 补齐部分唯一索引。
DO $$
BEGIN
    IF to_regclass(format('%I.%I', current_schema(), 'remote_refresh_jobs')) IS NOT NULL THEN
        ALTER TABLE remote_refresh_jobs ADD COLUMN IF NOT EXISTS request_id VARCHAR(128) NOT NULL DEFAULT '';
        ALTER TABLE remote_refresh_jobs ADD COLUMN IF NOT EXISTS request_fingerprint VARCHAR(64) NOT NULL DEFAULT '';
        CREATE UNIQUE INDEX IF NOT EXISTS idx_remote_refresh_jobs_owner_family_request_id
            ON remote_refresh_jobs (owner_id, family, request_id)
            WHERE request_id <> '';
    END IF;
END $$;
