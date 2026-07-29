-- RemoteAlias 唯一性从全局 normalized_address 改为 (owner_id, normalized_address)。
-- AutoMigrate 不会删除旧唯一索引，必须显式 DROP。
DROP INDEX IF EXISTS idx_remote_alias_normalized;
