-- Billing foundation：套餐 / 单用户配额覆盖 / 订单 / 余额流水。
-- 列类型对齐 GORM 模型（AutoMigrate 幂等不重建）；seed free 档在 EnsureBillingSchema。
CREATE TABLE IF NOT EXISTS plans (
    id BIGSERIAL PRIMARY KEY,
    code VARCHAR(40) NOT NULL,
    name VARCHAR(80),
    sort_order INTEGER,
    is_active BOOLEAN DEFAULT true,
    price_monthly_cents BIGINT,
    price_quarterly_cents BIGINT,
    price_yearly_cents BIGINT,
    quota_json TEXT,
    duration_days BIGINT,
    created_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_plans_code ON plans (code);

CREATE TABLE IF NOT EXISTS user_quota_overrides (
    id BIGSERIAL PRIMARY KEY,
    user_id BIGINT,
    dimension VARCHAR(60),
    quota_limit BIGINT,
    expires_at TIMESTAMPTZ,
    note TEXT,
    created_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_uqo_user_dim
    ON user_quota_overrides (user_id, dimension);

CREATE TABLE IF NOT EXISTS orders (
    id BIGSERIAL PRIMARY KEY,
    order_no VARCHAR(64) NOT NULL,
    user_id BIGINT,
    plan_id BIGINT,
    duration VARCHAR(20),
    amount_cents BIGINT,
    status VARCHAR(20) DEFAULT 'pending',
    provider VARCHAR(30),
    provider_trade_no VARCHAR(120),
    paid_at TIMESTAMPTZ,
    expire_at TIMESTAMPTZ,
    meta_json TEXT,
    created_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_order_no ON orders (order_no);
CREATE INDEX IF NOT EXISTS idx_orders_user_id ON orders (user_id);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders (status);
CREATE INDEX IF NOT EXISTS idx_orders_provider_trade_no ON orders (provider_trade_no);

CREATE TABLE IF NOT EXISTS credit_ledgers (
    id BIGSERIAL PRIMARY KEY,
    user_id BIGINT,
    delta_cents BIGINT,
    reason VARCHAR(60),
    ref_id VARCHAR(64),
    created_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_credit_user_reason_ref
    ON credit_ledgers (user_id, reason, ref_id);
