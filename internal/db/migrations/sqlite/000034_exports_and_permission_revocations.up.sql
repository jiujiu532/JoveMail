-- T16 快照导出与分模块撤权代次（SQLite 占位迁移）：
-- 4 张新表（user_permission_revocations、export_jobs、export_job_scope_targets、export_objects）
-- 随后由 GORM AutoMigrate 幂等创建，并由 EnsureExportSchema 补齐唯一索引与查询索引。
SELECT 1;
