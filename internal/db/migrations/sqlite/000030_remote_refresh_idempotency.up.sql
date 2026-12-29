-- 外部邮箱刷新任务幂等意图号（remote_refresh_jobs.request_id / request_fingerprint）：
-- 初装先执行版本脚本，此时 remote_refresh_jobs 表可能尚不存在；
-- SQLite 不支持条件 ALTER，随后由已注册的 RemoteRefreshJob 模型通过 GORM AutoMigrate 补列，
-- 并由 EnsureRemoteRefreshIdempotencySchema 建立 (owner_id, family, request_id) 部分唯一索引。
SELECT 1;
