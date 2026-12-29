-- T10 商业与计费工作台：待核实扣款结算凭据表与全站资金/CDK 查询索引（SQLite）。
-- 遵守 glebarez/sqlite AutoMigrate 规范：无内联裸 UNIQUE、无列级 DEFAULT ''、所有 CHECK 置表级 CONSTRAINT，
-- 唯一索引统一通过独立 CREATE UNIQUE INDEX 创建，保证双次 AutoMigrate 零重建表且完整保留约束与索引。

CREATE TABLE IF NOT EXISTS wallet_delivery_settlements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    operation_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    original_ledger_id INTEGER NOT NULL,
    due_cents INTEGER NOT NULL,
    refund_cents INTEGER NOT NULL,
    refund_ledger_id INTEGER,
    actor_id INTEGER,
    actor_kind TEXT NOT NULL,
    reason TEXT NOT NULL,
    settled_at DATETIME NOT NULL,
    CONSTRAINT chk_wallet_delivery_settlements_amounts CHECK (due_cents >= 0 AND refund_cents >= 0),
    CONSTRAINT chk_wallet_delivery_settlements_actor_kind CHECK (actor_kind IN ('root', 'system')),
    CONSTRAINT chk_wallet_delivery_settlements_reason CHECK (length(trim(reason)) > 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_delivery_settlements_operation
    ON wallet_delivery_settlements (operation_id);
CREATE INDEX IF NOT EXISTS idx_wallet_delivery_settlements_user
    ON wallet_delivery_settlements (user_id);
CREATE INDEX IF NOT EXISTS idx_wallet_delivery_settlements_ledger
    ON wallet_delivery_settlements (original_ledger_id);

CREATE INDEX IF NOT EXISTS idx_credit_ledgers_money_created
    ON credit_ledgers (created_at DESC, id DESC)
    WHERE reason <> 'order_paid' AND delta_cents <> 0;
CREATE INDEX IF NOT EXISTS idx_credit_ledgers_money_reason_created
    ON credit_ledgers (reason, created_at DESC, id DESC)
    WHERE reason <> 'order_paid' AND delta_cents <> 0;
CREATE INDEX IF NOT EXISTS idx_cdks_created_id
    ON cdks (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_cdks_batch
    ON cdks (batch);
