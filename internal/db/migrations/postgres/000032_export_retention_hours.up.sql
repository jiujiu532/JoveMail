-- 为已存在的 system_quota_settings 表幂等补齐 export_retention_hours 列并归正空值/越界值；
-- 全新空库由随后的 GORM AutoMigrate 建表并由 EnsureSystemQuotaSettings 写入默认 24。
DO $$
BEGIN
    IF to_regclass(format('%I.%I', current_schema(), 'system_quota_settings')) IS NOT NULL THEN
        ALTER TABLE system_quota_settings ADD COLUMN IF NOT EXISTS export_retention_hours BIGINT NOT NULL DEFAULT 24;
        UPDATE system_quota_settings
        SET export_retention_hours = 24
        WHERE export_retention_hours IS NULL OR export_retention_hours < 1 OR export_retention_hours > 168;
    END IF;
END $$;
