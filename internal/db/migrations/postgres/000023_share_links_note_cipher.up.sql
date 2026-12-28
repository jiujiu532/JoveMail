-- 初装先运行版本脚本，此时分享链接表可能尚不存在。随后由已注册的 ShareLink 模型通过 AutoMigrate 新增 note、token_cipher、access_key_cipher 列。
SELECT 1;
