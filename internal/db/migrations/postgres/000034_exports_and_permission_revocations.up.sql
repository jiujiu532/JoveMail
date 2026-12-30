-- T16 快照导出与分模块撤权代次（PostgreSQL 16 占位迁移）：
-- 4 张纯新建表（user_permission_revocations、export_jobs、export_job_scope_targets、export_objects）
-- 随后由 GORM AutoMigrate 幂等建表，并由 EnsureExportSchema 补齐唯一索引与查询索引。
SELECT 1;
