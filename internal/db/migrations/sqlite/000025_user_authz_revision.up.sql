-- 授权修订号（users.authz_revision）：初装先执行版本脚本，此时 users 表可能尚不存在；
-- SQLite 不支持条件 ALTER，随后由已注册的 User 模型通过 GORM AutoMigrate 创建 authz_revision INTEGER NOT NULL DEFAULT 1，
-- 并由 BackfillUserAuthzRevision 为历史行回填默认值 1。
SELECT 1;
