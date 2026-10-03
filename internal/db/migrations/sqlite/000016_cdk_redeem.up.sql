-- CDK 真核销：新表本刀同时创建，SQL 可真建表。
CREATE TABLE IF NOT EXISTS cdks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code_hash TEXT NOT NULL,
    code_prefix TEXT NOT NULL,
    code_type TEXT NOT NULL,
    payload_json TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    redeem_count INTEGER NOT NULL DEFAULT 0,
    max_uses INTEGER NOT NULL,
    expires_at DATETIME,
    batch TEXT,
    created_by INTEGER,
    created_at DATETIME,
    updated_at DATETIME
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cdks_code_prefix ON cdks (code_prefix);

CREATE TABLE IF NOT EXISTS cdk_redemptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    cdk_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    code_prefix TEXT NOT NULL,
    code_type TEXT NOT NULL,
    created_at DATETIME
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cdk_redemptions_cdk_user
    ON cdk_redemptions (cdk_id, user_id);

CREATE TABLE IF NOT EXISTS user_plan_grants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    plan_id INTEGER NOT NULL,
    expires_at DATETIME,
    cdk_id INTEGER,
    created_at DATETIME,
    updated_at DATETIME
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_plan_grants_user_plan
    ON user_plan_grants (user_id, plan_id);

CREATE TABLE IF NOT EXISTS user_addon_grants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    dimension TEXT NOT NULL,
    extra INTEGER NOT NULL,
    expires_at DATETIME NOT NULL,
    cdk_id INTEGER,
    created_at DATETIME
);
CREATE INDEX IF NOT EXISTS idx_user_addon_grants_user ON user_addon_grants (user_id);
