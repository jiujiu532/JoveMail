-- T09 会员权益版本、来源幂等账本与分段排期表（PostgreSQL）。
-- 1. 按依赖顺序幂等创建 6 张核心表、复合唯一/外键（ON DELETE RESTRICT）与 CHECK 约束；
-- 2. 按 current_schema()（to_regclass）幂等为既有表补齐锁版与修订列，兼容初装空库与存量库升级检查。

CREATE TABLE IF NOT EXISTS plan_benefit_versions (
    id BIGSERIAL PRIMARY KEY,
    plan_id BIGINT NOT NULL,
    version_no BIGINT NOT NULL CHECK (version_no >= 1),
    schema_version BIGINT NOT NULL DEFAULT 1 CHECK (schema_version >= 1),
    effective_tier BIGINT NOT NULL DEFAULT 0 CHECK (effective_tier >= 0),
    quota_json TEXT NOT NULL,
    domain_free_monthly BIGINT NOT NULL DEFAULT 0 CHECK (domain_free_monthly >= 0),
    rental_discount_bps BIGINT NOT NULL DEFAULT 0 CHECK (rental_discount_bps >= 0 AND rental_discount_bps < 10000),
    created_at TIMESTAMPTZ NOT NULL,
    created_by BIGINT NOT NULL DEFAULT 0,
    CONSTRAINT idx_pbv_plan_version UNIQUE (plan_id, version_no),
    CONSTRAINT idx_pbv_plan_id UNIQUE (plan_id, id)
);

CREATE TABLE IF NOT EXISTS cdk_issue_specs (
    id BIGSERIAL PRIMARY KEY,
    issue_id VARCHAR(64) NOT NULL CHECK (length(btrim(issue_id)) > 0),
    spec_no BIGINT NOT NULL DEFAULT 1 CHECK (spec_no >= 1),
    plan_id BIGINT NOT NULL,
    benefit_id BIGINT NOT NULL,
    term_kind VARCHAR(16) NOT NULL CHECK (term_kind IN ('finite', 'permanent')),
    duration_days BIGINT NULL,
    duration_policy VARCHAR(32) NOT NULL CHECK (duration_policy IN ('calendar_days', 'permanent')),
    created_by BIGINT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL,
    CONSTRAINT idx_cdk_issue_specs_issue_spec UNIQUE (issue_id, spec_no),
    CHECK (
        (term_kind = 'permanent' AND duration_days IS NULL AND duration_policy = 'permanent') OR
        (term_kind = 'finite' AND duration_days IS NOT NULL AND duration_days > 0 AND duration_policy = 'calendar_days')
    ),
    FOREIGN KEY (plan_id, benefit_id) REFERENCES plan_benefit_versions(plan_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_cdk_issue_specs_plan ON cdk_issue_specs(plan_id);
CREATE INDEX IF NOT EXISTS idx_cdk_issue_specs_benefit ON cdk_issue_specs(benefit_id);

CREATE TABLE IF NOT EXISTS root_assignments (
    id BIGSERIAL PRIMARY KEY,
    actor_id BIGINT NOT NULL,
    target_user_id BIGINT NOT NULL,
    request_id VARCHAR(64) NOT NULL CHECK (length(btrim(request_id)) > 0),
    fingerprint VARCHAR(64) NOT NULL CHECK (length(btrim(fingerprint)) > 0),
    plan_id BIGINT NOT NULL,
    benefit_id BIGINT NOT NULL,
    term_kind VARCHAR(16) NOT NULL CHECK (term_kind IN ('finite', 'permanent')),
    duration_days BIGINT NULL,
    duration_seconds BIGINT NULL,
    duration_policy VARCHAR(32) NOT NULL CHECK (duration_policy IN ('calendar_days', 'absolute_seconds', 'permanent')),
    reason VARCHAR(240) NOT NULL,
    confirmed_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    CONSTRAINT idx_root_assignments_actor_req UNIQUE (actor_id, request_id),
    CHECK (
        (term_kind = 'permanent' AND duration_days IS NULL AND duration_seconds IS NULL AND duration_policy = 'permanent') OR
        (term_kind = 'finite' AND (
            (duration_policy = 'calendar_days' AND duration_days IS NOT NULL AND duration_days > 0 AND duration_seconds IS NULL) OR
            (duration_policy = 'absolute_seconds' AND duration_seconds IS NOT NULL AND duration_seconds > 0 AND duration_days IS NULL)
        ))
    ),
    FOREIGN KEY (plan_id, benefit_id) REFERENCES plan_benefit_versions(plan_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_root_assignments_target ON root_assignments(target_user_id);
CREATE INDEX IF NOT EXISTS idx_root_assignments_plan ON root_assignments(plan_id);

CREATE TABLE IF NOT EXISTS membership_grants (
    id BIGSERIAL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    plan_id BIGINT NOT NULL,
    benefit_id BIGINT NOT NULL,
    source_kind VARCHAR(32) NOT NULL CHECK (source_kind IN ('order', 'cdk_redemption', 'donation_draw', 'root_assignment')),
    source_id VARCHAR(64) NOT NULL CHECK (length(btrim(source_id)) > 0),
    term_kind VARCHAR(16) NOT NULL CHECK (term_kind IN ('finite', 'permanent')),
    duration_days BIGINT NULL,
    duration_seconds BIGINT NULL,
    duration_policy VARCHAR(32) NOT NULL CHECK (duration_policy IN ('calendar_days', 'absolute_seconds', 'permanent')),
    effect VARCHAR(32) NOT NULL CHECK (effect IN ('scheduled', 'permanent_base', 'noop_covered_by_permanent')),
    granted_at TIMESTAMPTZ NOT NULL,
    actor_id BIGINT NULL,
    original_start TIMESTAMPTZ NULL,
    original_end TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL,
    CONSTRAINT idx_membership_grants_source UNIQUE (source_kind, source_id),
    CHECK (
        (term_kind = 'permanent' AND duration_days IS NULL AND duration_seconds IS NULL AND duration_policy = 'permanent') OR
        (term_kind = 'finite' AND (
            (duration_policy = 'calendar_days' AND duration_days IS NOT NULL AND duration_days > 0 AND duration_seconds IS NULL) OR
            (duration_policy = 'absolute_seconds' AND duration_seconds IS NOT NULL AND duration_seconds > 0 AND duration_days IS NULL)
        ))
    ),
    FOREIGN KEY (plan_id, benefit_id) REFERENCES plan_benefit_versions(plan_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_membership_grants_user_plan ON membership_grants(user_id, plan_id);
CREATE INDEX IF NOT EXISTS idx_membership_grants_benefit ON membership_grants(benefit_id);

CREATE TABLE IF NOT EXISTS membership_schedule (
    grant_id BIGINT PRIMARY KEY,
    user_id BIGINT NOT NULL,
    plan_id BIGINT NOT NULL,
    lane VARCHAR(16) NOT NULL CHECK (lane IN ('base', 'timed')),
    sequence BIGINT NOT NULL CHECK (sequence >= 1),
    start_at TIMESTAMPTZ NOT NULL,
    end_at TIMESTAMPTZ NULL,
    schedule_rev BIGINT NOT NULL DEFAULT 1 CHECK (schedule_rev >= 1),
    CONSTRAINT idx_membership_schedule_order UNIQUE (user_id, plan_id, lane, sequence),
    CHECK (
        (lane = 'base' AND end_at IS NULL) OR
        (lane = 'timed' AND end_at IS NOT NULL AND end_at > start_at)
    ),
    FOREIGN KEY (grant_id) REFERENCES membership_grants(id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_membership_schedule_candidates
    ON membership_schedule(user_id, plan_id, lane, end_at, start_at);

CREATE TABLE IF NOT EXISTS membership_revocations (
    id BIGSERIAL PRIMARY KEY,
    grant_id BIGINT NOT NULL,
    actor_id BIGINT NOT NULL,
    request_id VARCHAR(64) NOT NULL CHECK (length(btrim(request_id)) > 0),
    fingerprint VARCHAR(64) NOT NULL CHECK (length(btrim(fingerprint)) > 0),
    revoked_at TIMESTAMPTZ NOT NULL,
    reason VARCHAR(240) NOT NULL CHECK (length(btrim(reason)) > 0),
    previous_start TIMESTAMPTZ NOT NULL,
    previous_end TIMESTAMPTZ NULL,
    retained_until TIMESTAMPTZ NULL,
    removed_duration_seconds BIGINT NOT NULL DEFAULT 0 CHECK (removed_duration_seconds >= 0),
    schedule_rev BIGINT NOT NULL CHECK (schedule_rev >= 1),
    reschedule_diff_json TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    CONSTRAINT idx_membership_revocations_actor_req UNIQUE (actor_id, request_id),
    FOREIGN KEY (grant_id) REFERENCES membership_grants(id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_membership_revocations_grant ON membership_revocations(grant_id);

DO $$
BEGIN
    IF to_regclass(format('%I.%I', current_schema(), 'plans')) IS NOT NULL THEN
        ALTER TABLE plans ADD COLUMN IF NOT EXISTS current_benefit_id BIGINT NULL;
        CREATE INDEX IF NOT EXISTS idx_plans_current_benefit_id ON plans(current_benefit_id);
    END IF;
END $$;

DO $$
BEGIN
    IF to_regclass(format('%I.%I', current_schema(), 'users')) IS NOT NULL THEN
        ALTER TABLE users ADD COLUMN IF NOT EXISTS entitlement_rev BIGINT NOT NULL DEFAULT 1;
        UPDATE users SET entitlement_rev = 1 WHERE entitlement_rev IS NULL OR entitlement_rev < 1;
    END IF;
END $$;

DO $$
BEGIN
    IF to_regclass(format('%I.%I', current_schema(), 'orders')) IS NOT NULL THEN
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS benefit_id BIGINT NULL;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS confirmed_duration_days BIGINT NOT NULL DEFAULT 0;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS duration_policy VARCHAR(32) NOT NULL DEFAULT '';
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS sale_config_rev BIGINT NOT NULL DEFAULT 0;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS display_label_at_sale VARCHAR(160) NOT NULL DEFAULT '';
        CREATE INDEX IF NOT EXISTS idx_orders_benefit_id ON orders(benefit_id);
    END IF;
END $$;

DO $$
BEGIN
    IF to_regclass(format('%I.%I', current_schema(), 'cdks')) IS NOT NULL THEN
        ALTER TABLE cdks ADD COLUMN IF NOT EXISTS issue_spec_id BIGINT NULL;
        ALTER TABLE cdks ADD COLUMN IF NOT EXISTS benefit_id BIGINT NULL;
        CREATE INDEX IF NOT EXISTS idx_cdks_issue_spec_id ON cdks(issue_spec_id);
        CREATE INDEX IF NOT EXISTS idx_cdks_benefit_id ON cdks(benefit_id);
    END IF;
END $$;

DO $$
BEGIN
    IF to_regclass(format('%I.%I', current_schema(), 'donate_domain_draws')) IS NOT NULL THEN
        ALTER TABLE donate_domain_draws ADD COLUMN IF NOT EXISTS request_id VARCHAR(64) NULL;
        ALTER TABLE donate_domain_draws ADD COLUMN IF NOT EXISTS pool_revision BIGINT NOT NULL DEFAULT 0;
        ALTER TABLE donate_domain_draws ADD COLUMN IF NOT EXISTS plan_id BIGINT NULL;
        ALTER TABLE donate_domain_draws ADD COLUMN IF NOT EXISTS benefit_id BIGINT NULL;
        ALTER TABLE donate_domain_draws ADD COLUMN IF NOT EXISTS duration_days BIGINT NOT NULL DEFAULT 0;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_donate_draws_user_req
            ON donate_domain_draws(user_id, request_id)
            WHERE request_id IS NOT NULL;
    END IF;
END $$;
