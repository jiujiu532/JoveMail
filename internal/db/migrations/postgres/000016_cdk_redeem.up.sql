-- CDK 真核销：新表本刀同时创建，SQL 可真建表。
CREATE TABLE IF NOT EXISTS cdks (
    id BIGSERIAL PRIMARY KEY,
    code_hash TEXT NOT NULL,
    code_prefix VARCHAR(24) NOT NULL,
    code_type VARCHAR(20) NOT NULL,
    payload_json TEXT,
    status VARCHAR(20) NOT NULL DEFAULT 'active',
    redeem_count INTEGER NOT NULL DEFAULT 0,
    max_uses INTEGER NOT NULL,
    expires_at TIMESTAMPTZ,
    batch VARCHAR(80),
    created_by BIGINT,
    created_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cdks_code_prefix ON cdks (code_prefix);

CREATE TABLE IF NOT EXISTS cdk_redemptions (
    id BIGSERIAL PRIMARY KEY,
    cdk_id BIGINT NOT NULL,
    user_id BIGINT NOT NULL,
    code_prefix VARCHAR(24) NOT NULL,
    code_type VARCHAR(20) NOT NULL,
    created_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cdk_redemptions_cdk_user
    ON cdk_redemptions (cdk_id, user_id);

CREATE TABLE IF NOT EXISTS user_plan_grants (
    id BIGSERIAL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    plan_id BIGINT NOT NULL,
    expires_at TIMESTAMPTZ,
    cdk_id BIGINT,
    created_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_plan_grants_user_plan
    ON user_plan_grants (user_id, plan_id);

CREATE TABLE IF NOT EXISTS user_addon_grants (
    id BIGSERIAL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    dimension VARCHAR(60) NOT NULL,
    extra BIGINT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    cdk_id BIGINT,
    created_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_user_addon_grants_user ON user_addon_grants (user_id);
