-- Billing foundation：套餐 / 单用户配额覆盖 / 订单 / 余额流水。
-- 列类型对齐 GORM 模型（AutoMigrate 幂等不重建）；seed free 档在 EnsureBillingSchema。
CREATE TABLE IF NOT EXISTS plans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL,
    name TEXT,
    sort_order INTEGER,
    is_active NUMERIC DEFAULT true,
    price_monthly_cents INTEGER,
    price_quarterly_cents INTEGER,
    price_yearly_cents INTEGER,
    quota_json TEXT,
    duration_days INTEGER,
    created_at DATETIME,
    updated_at DATETIME
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_plans_code ON plans (code);

CREATE TABLE IF NOT EXISTS user_quota_overrides (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    dimension TEXT,
    quota_limit INTEGER,
    expires_at DATETIME,
    note TEXT,
    created_at DATETIME,
    updated_at DATETIME
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_uqo_user_dim
    ON user_quota_overrides (user_id, dimension);

CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_no TEXT NOT NULL,
    user_id INTEGER,
    plan_id INTEGER,
    duration TEXT,
    amount_cents INTEGER,
    status TEXT DEFAULT "pending",
    provider TEXT,
    provider_trade_no TEXT,
    paid_at DATETIME,
    expire_at DATETIME,
    meta_json TEXT,
    created_at DATETIME,
    updated_at DATETIME
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_order_no ON orders (order_no);
CREATE INDEX IF NOT EXISTS idx_orders_user_id ON orders (user_id);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders (status);
CREATE INDEX IF NOT EXISTS idx_orders_provider_trade_no ON orders (provider_trade_no);

CREATE TABLE IF NOT EXISTS credit_ledgers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    delta_cents INTEGER,
    reason TEXT,
    ref_id TEXT,
    created_at DATETIME
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_credit_user_reason_ref
    ON credit_ledgers (user_id, reason, ref_id);
