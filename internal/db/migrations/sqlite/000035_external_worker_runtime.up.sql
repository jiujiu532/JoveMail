-- T17 可选独立 Worker 运行时表（storage_identities / worker_role_states / worker_instances / runtime_events）：
-- 纯新增 4 张独立运行表，不修改任何存量业务表结构，随后由 GORM AutoMigrate 建表并由 EnsureWorkerRuntimeSchema 幂等补齐索引与默认职责行。
SELECT 1;
