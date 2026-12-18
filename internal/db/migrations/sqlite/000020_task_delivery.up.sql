-- 新装先执行版本脚本，随后由 AutoMigrate 创建核对、委托、钱包、捐域与租期模型。
-- 依赖 messages.accepted_at 的索引在模型就绪后创建，避免空库提前引用列。
SELECT 1;
