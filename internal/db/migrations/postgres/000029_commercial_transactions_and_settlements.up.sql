-- T10 商业与计费工作台：待核实扣款结算凭据表与全站资金/CDK 查询索引（PostgreSQL）。
-- 单列唯一键使用独立 CREATE UNIQUE INDEX 避免 gorm.io/driver/postgres@v1.6.0 DROP CONSTRAINT SQLSTATE 42704；
-- 既有表索引通过 to_regclass 按 current_schema() 幂等安装，兼容初装空库与存量库升级。

CREATE TABLE IF NOT EXISTS wallet_delivery_settlements (
    id BIGSERIAL PRIMARY KEY,
    operation_id BIGINT NOT NULL,
    user_id BIGINT NOT NULL,
    original_ledger_id BIGINT NOT NULL,
    due_cents BIGINT NOT NULL,
    refund_cents BIGINT NOT NULL,
    refund_ledger_id BIGINT NULL,
    actor_id BIGINT NULL,
    actor_kind VARCHAR(16) NOT NULL,
    reason VARCHAR(240) NOT NULL,
    settled_at TIMESTAMPTZ NOT NULL,
    CONSTRAINT chk_wallet_delivery_settlements_amounts CHECK (due_cents >= 0 AND refund_cents >= 0),
    CONSTRAINT chk_wallet_delivery_settlements_actor_kind CHECK (actor_kind IN ('root', 'system')),
    CONSTRAINT chk_wallet_delivery_settlements_reason CHECK (length(btrim(reason)) > 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_delivery_settlements_operation
    ON wallet_delivery_settlements (operation_id);
CREATE INDEX IF NOT EXISTS idx_wallet_delivery_settlements_user
    ON wallet_delivery_settlements (user_id);
CREATE INDEX IF NOT EXISTS idx_wallet_delivery_settlements_ledger
    ON wallet_delivery_settlements (original_ledger_id);

DO $$
BEGIN
    IF to_regclass(format('%I.%I', current_schema(), 'credit_ledgers')) IS NOT NULL THEN
        CREATE INDEX IF NOT EXISTS idx_credit_ledgers_money_created
            ON credit_ledgers (created_at DESC, id DESC)
            WHERE reason <> 'order_paid' AND delta_cents <> 0;
        CREATE INDEX IF NOT EXISTS idx_credit_ledgers_money_reason_created
            ON credit_ledgers (reason, created_at DESC, id DESC)
            WHERE reason <> 'order_paid' AND delta_cents <> 0;
    END IF;
END $$;

DO $$
BEGIN
    IF to_regclass(format('%I.%I', current_schema(), 'cdks')) IS NOT NULL THEN
        CREATE INDEX IF NOT EXISTS idx_cdks_created_id
            ON cdks (created_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_cdks_batch
            ON cdks (batch);
    END IF;
END $$;
