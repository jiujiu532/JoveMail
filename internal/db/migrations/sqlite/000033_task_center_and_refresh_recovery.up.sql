-- T15 任务中心与持久刷新恢复（SQLite 占位迁移）：
-- 初装先执行版本脚本，此时相关业务表可能尚未创建；
-- SQLite 不支持条件 ALTER，随后由 GORM AutoMigrate 幂等建表/补列，
-- 并由 EnsureTaskCenterAndRefreshRecoverySchema 补齐唯一索引与查询索引。
SELECT 1;
