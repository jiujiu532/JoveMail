-- T15 任务中心与持久刷新恢复（PostgreSQL 16 存量表幂等补列）：
-- 新表 remote_refresh_job_items 与 remote_connection_sync_leases 由随后的 GORM AutoMigrate 建表，
-- 相关唯一索引与查询索引由 EnsureTaskCenterAndRefreshRecoverySchema 幂等补齐。
DO $$
BEGIN
    IF to_regclass(format('%I.%I', current_schema(), 'remote_refresh_jobs')) IS NOT NULL THEN
        ALTER TABLE remote_refresh_jobs ADD COLUMN IF NOT EXISTS skipped BIGINT NOT NULL DEFAULT 0;
        ALTER TABLE remote_refresh_jobs ADD COLUMN IF NOT EXISTS unknown BIGINT NOT NULL DEFAULT 0;
        ALTER TABLE remote_refresh_jobs ADD COLUMN IF NOT EXISTS has_persisted_items BOOLEAN NOT NULL DEFAULT FALSE;
        ALTER TABLE remote_refresh_jobs ADD COLUMN IF NOT EXISTS lease_owner VARCHAR(128) NOT NULL DEFAULT '';
        ALTER TABLE remote_refresh_jobs ADD COLUMN IF NOT EXISTS lease_fence BIGINT NOT NULL DEFAULT 0;
        ALTER TABLE remote_refresh_jobs ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ;
        ALTER TABLE remote_refresh_jobs ADD COLUMN IF NOT EXISTS available_at TIMESTAMPTZ;
        ALTER TABLE remote_refresh_jobs ADD COLUMN IF NOT EXISTS revision BIGINT NOT NULL DEFAULT 1;
        ALTER TABLE remote_refresh_jobs ADD COLUMN IF NOT EXISTS reason_code VARCHAR(80) NOT NULL DEFAULT '';
        UPDATE remote_refresh_jobs SET revision = 1 WHERE revision IS NULL OR revision < 1;
    END IF;

    IF to_regclass(format('%I.%I', current_schema(), 'remote_import_jobs')) IS NOT NULL THEN
        ALTER TABLE remote_import_jobs ADD COLUMN IF NOT EXISTS revision BIGINT NOT NULL DEFAULT 1;
        ALTER TABLE remote_import_jobs ADD COLUMN IF NOT EXISTS reason_code VARCHAR(80) NOT NULL DEFAULT '';
        UPDATE remote_import_jobs SET revision = 1 WHERE revision IS NULL OR revision < 1;
    END IF;

    IF to_regclass(format('%I.%I', current_schema(), 'domain_check_runs')) IS NOT NULL THEN
        ALTER TABLE domain_check_runs ADD COLUMN IF NOT EXISTS revision BIGINT NOT NULL DEFAULT 1;
        ALTER TABLE domain_check_runs ADD COLUMN IF NOT EXISTS initiator_user_id BIGINT;
        UPDATE domain_check_runs SET revision = 1 WHERE revision IS NULL OR revision < 1;
    END IF;
END $$;
