-- DNS 变更集上下文与 T12 查询索引（dns_change_sets.zone_id / preview_expires_at / confirm_token_hash / error_message）：
-- 初装先执行版本脚本，此时相关业务表可能尚不存在；
-- SQLite 不支持条件 ALTER，随后由已注册的模型通过 GORM AutoMigrate 建表/补列，
-- 并由 EnsureDNSChangeSetContextSchema 幂等创建 dns_change_sets / donate_domain_ledgers / domain_check_runs 查询索引。
SELECT 1;
