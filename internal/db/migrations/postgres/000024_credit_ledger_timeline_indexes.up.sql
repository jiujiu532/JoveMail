-- 账务时间线（GET /api/billing/timeline）查询索引：
-- 加速按 (user_id, reason) 分批扫描与按 (created_at DESC, id DESC) 分页排序。
CREATE INDEX IF NOT EXISTS idx_credit_user_reason_id
    ON credit_ledgers (user_id, reason, id);
CREATE INDEX IF NOT EXISTS idx_credit_user_reason_created_id
    ON credit_ledgers (user_id, reason, created_at, id);
