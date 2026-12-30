-- 为已存在的 dns_change_sets 表幂等补齐 zone_id / preview_expires_at / confirm_token_hash / error_message 列，
-- 并为 dns_change_sets、donate_domain_ledgers、domain_check_runs 补齐 T12 分页与过滤查询索引；
-- 全新空库由随后的 GORM AutoMigrate 建表并由 EnsureDNSChangeSetContextSchema 幂等补齐全部索引。
DO $$
BEGIN
    IF to_regclass(format('%I.%I', current_schema(), 'dns_change_sets')) IS NOT NULL THEN
        ALTER TABLE dns_change_sets ADD COLUMN IF NOT EXISTS zone_id VARCHAR(128) NOT NULL DEFAULT '';
        ALTER TABLE dns_change_sets ADD COLUMN IF NOT EXISTS preview_expires_at TIMESTAMPTZ;
        ALTER TABLE dns_change_sets ADD COLUMN IF NOT EXISTS confirm_token_hash VARCHAR(64) NOT NULL DEFAULT '';
        ALTER TABLE dns_change_sets ADD COLUMN IF NOT EXISTS error_message TEXT NOT NULL DEFAULT '';
        CREATE INDEX IF NOT EXISTS idx_dns_change_sets_zone_id
            ON dns_change_sets (zone_id);
        CREATE INDEX IF NOT EXISTS idx_dns_change_sets_user_created_id
            ON dns_change_sets (requested_by_user_id, created_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_dns_change_sets_user_provider_zone_status
            ON dns_change_sets (requested_by_user_id, provider_account_id, zone_id, status);
    END IF;

    IF to_regclass(format('%I.%I', current_schema(), 'donate_domain_ledgers')) IS NOT NULL THEN
        CREATE INDEX IF NOT EXISTS idx_donate_domain_ledgers_created_id
            ON donate_domain_ledgers (created_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_donate_domain_ledgers_status_created_id
            ON donate_domain_ledgers (status, created_at DESC, id DESC);
    END IF;

    IF to_regclass(format('%I.%I', current_schema(), 'domain_check_runs')) IS NOT NULL THEN
        CREATE INDEX IF NOT EXISTS idx_domain_check_runs_started_id
            ON domain_check_runs (started_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_domain_check_runs_status_started_id
            ON domain_check_runs (status, started_at DESC, id DESC);
    END IF;
END $$;
