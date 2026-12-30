-- 后台导出成品保留时间（小时，system_quota_settings.export_retention_hours，默认 24，合法范围 1..168）：
-- 初装先执行版本脚本，此时 system_quota_settings 表可能尚不存在；
-- SQLite 不支持条件 ALTER，随后由已注册的 SystemQuotaSettings 模型通过 GORM AutoMigrate 补列，
-- 并由 EnsureSystemQuotaSettings 对小于 1 或大于 168 的值归正回填为 24。
SELECT 1;
