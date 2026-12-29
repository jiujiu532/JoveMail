-- T09 会员权益版本、来源幂等账本与分段排期表（SQLite）。
-- 列类型严格对齐 GORM SQLite 模型（INTEGER/TEXT/DATETIME），所有 CHECK 与 FOREIGN KEY 置于表级 CONSTRAINT，
-- 且所有唯一键通过独立 CREATE UNIQUE INDEX 创建，保证列尾 DEFAULT 无后缀干扰 glebarez/sqlite 正则解析，
-- 使 GORM AutoMigrate 零 AlterColumn 不重建表、完整保留全部 CHECK、复合外键与唯一索引。
-- 既有表（plans/users/orders/cdks/donate_domain_draws）的新增列由随后的 GORM AutoMigrate 与 EnsureEntitlementSchema 补齐。

CREATE TABLE IF NOT EXISTS plan_benefit_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    plan_id INTEGER NOT NULL,
    version_no INTEGER NOT NULL,
    schema_version INTEGER NOT NULL DEFAULT 1,
    effective_tier INTEGER NOT NULL DEFAULT 0,
    quota_json TEXT NOT NULL,
    domain_free_monthly INTEGER NOT NULL DEFAULT 0,
    rental_discount_bps INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL,
    created_by INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT chk_pbv_version_no CHECK (version_no >= 1),
    CONSTRAINT chk_pbv_schema_version CHECK (schema_version >= 1),
    CONSTRAINT chk_pbv_effective_tier CHECK (effective_tier >= 0),
    CONSTRAINT chk_pbv_domain_free CHECK (domain_free_monthly >= 0),
    CONSTRAINT chk_pbv_rental_discount CHECK (rental_discount_bps >= 0 AND rental_discount_bps < 10000)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_pbv_plan_version ON plan_benefit_versions(plan_id, version_no);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pbv_plan_id ON plan_benefit_versions(plan_id, id);

CREATE TABLE IF NOT EXISTS cdk_issue_specs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    issue_id TEXT NOT NULL,
    spec_no INTEGER NOT NULL DEFAULT 1,
    plan_id INTEGER NOT NULL,
    benefit_id INTEGER NOT NULL,
    term_kind TEXT NOT NULL,
    duration_days INTEGER,
    duration_policy TEXT NOT NULL,
    created_by INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL,
    CONSTRAINT chk_cdk_issue_specs_issue_id CHECK (length(trim(issue_id)) > 0),
    CONSTRAINT chk_cdk_issue_specs_spec_no CHECK (spec_no >= 1),
    CONSTRAINT chk_cdk_issue_specs_term_kind CHECK (term_kind IN ('finite', 'permanent')),
    CONSTRAINT chk_cdk_issue_specs_policy CHECK (duration_policy IN ('calendar_days', 'permanent')),
    CONSTRAINT chk_cdk_issue_specs_duration CHECK (
        (term_kind = 'permanent' AND duration_days IS NULL AND duration_policy = 'permanent') OR
        (term_kind = 'finite' AND duration_days IS NOT NULL AND duration_days > 0 AND duration_policy = 'calendar_days')
    ),
    CONSTRAINT fk_cdk_issue_specs_benefit FOREIGN KEY (plan_id, benefit_id) REFERENCES plan_benefit_versions(plan_id, id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_cdk_issue_specs_issue_spec ON cdk_issue_specs(issue_id, spec_no);
CREATE INDEX IF NOT EXISTS idx_cdk_issue_specs_plan ON cdk_issue_specs(plan_id);
CREATE INDEX IF NOT EXISTS idx_cdk_issue_specs_benefit ON cdk_issue_specs(benefit_id);

CREATE TABLE IF NOT EXISTS root_assignments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_id INTEGER NOT NULL,
    target_user_id INTEGER NOT NULL,
    request_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    plan_id INTEGER NOT NULL,
    benefit_id INTEGER NOT NULL,
    term_kind TEXT NOT NULL,
    duration_days INTEGER,
    duration_seconds INTEGER,
    duration_policy TEXT NOT NULL,
    reason TEXT NOT NULL,
    confirmed_at DATETIME NOT NULL,
    created_at DATETIME NOT NULL,
    CONSTRAINT chk_ra_request_id CHECK (length(trim(request_id)) > 0),
    CONSTRAINT chk_ra_fingerprint CHECK (length(trim(fingerprint)) > 0),
    CONSTRAINT chk_ra_term_kind CHECK (term_kind IN ('finite', 'permanent')),
    CONSTRAINT chk_ra_policy CHECK (duration_policy IN ('calendar_days', 'absolute_seconds', 'permanent')),
    CONSTRAINT chk_ra_duration CHECK (
        (term_kind = 'permanent' AND duration_days IS NULL AND duration_seconds IS NULL AND duration_policy = 'permanent') OR
        (term_kind = 'finite' AND (
            (duration_policy = 'calendar_days' AND duration_days IS NOT NULL AND duration_days > 0 AND duration_seconds IS NULL) OR
            (duration_policy = 'absolute_seconds' AND duration_seconds IS NOT NULL AND duration_seconds > 0 AND duration_days IS NULL)
        ))
    ),
    CONSTRAINT fk_ra_benefit FOREIGN KEY (plan_id, benefit_id) REFERENCES plan_benefit_versions(plan_id, id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_root_assignments_actor_req ON root_assignments(actor_id, request_id);
CREATE INDEX IF NOT EXISTS idx_root_assignments_target ON root_assignments(target_user_id);
CREATE INDEX IF NOT EXISTS idx_root_assignments_plan ON root_assignments(plan_id);

CREATE TABLE IF NOT EXISTS membership_grants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    plan_id INTEGER NOT NULL,
    benefit_id INTEGER NOT NULL,
    source_kind TEXT NOT NULL,
    source_id TEXT NOT NULL,
    term_kind TEXT NOT NULL,
    duration_days INTEGER,
    duration_seconds INTEGER,
    duration_policy TEXT NOT NULL,
    effect TEXT NOT NULL,
    granted_at DATETIME NOT NULL,
    actor_id INTEGER,
    original_start DATETIME,
    original_end DATETIME,
    created_at DATETIME NOT NULL,
    CONSTRAINT chk_mg_source_kind CHECK (source_kind IN ('order', 'cdk_redemption', 'donation_draw', 'root_assignment')),
    CONSTRAINT chk_mg_source_id CHECK (length(trim(source_id)) > 0),
    CONSTRAINT chk_mg_term_kind CHECK (term_kind IN ('finite', 'permanent')),
    CONSTRAINT chk_mg_policy CHECK (duration_policy IN ('calendar_days', 'absolute_seconds', 'permanent')),
    CONSTRAINT chk_mg_effect CHECK (effect IN ('scheduled', 'permanent_base', 'noop_covered_by_permanent')),
    CONSTRAINT chk_mg_duration CHECK (
        (term_kind = 'permanent' AND duration_days IS NULL AND duration_seconds IS NULL AND duration_policy = 'permanent') OR
        (term_kind = 'finite' AND (
            (duration_policy = 'calendar_days' AND duration_days IS NOT NULL AND duration_days > 0 AND duration_seconds IS NULL) OR
            (duration_policy = 'absolute_seconds' AND duration_seconds IS NOT NULL AND duration_seconds > 0 AND duration_days IS NULL)
        ))
    ),
    CONSTRAINT fk_mg_benefit FOREIGN KEY (plan_id, benefit_id) REFERENCES plan_benefit_versions(plan_id, id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_membership_grants_source ON membership_grants(source_kind, source_id);
CREATE INDEX IF NOT EXISTS idx_membership_grants_user_plan ON membership_grants(user_id, plan_id);
CREATE INDEX IF NOT EXISTS idx_membership_grants_benefit ON membership_grants(benefit_id);

CREATE TABLE IF NOT EXISTS membership_schedule (
    grant_id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL,
    plan_id INTEGER NOT NULL,
    lane TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    start_at DATETIME NOT NULL,
    end_at DATETIME,
    schedule_rev INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT chk_ms_lane CHECK (lane IN ('base', 'timed')),
    CONSTRAINT chk_ms_sequence CHECK (sequence >= 1),
    CONSTRAINT chk_ms_rev CHECK (schedule_rev >= 1),
    CONSTRAINT chk_ms_lane_end CHECK (
        (lane = 'base' AND end_at IS NULL) OR
        (lane = 'timed' AND end_at IS NOT NULL AND end_at > start_at)
    ),
    CONSTRAINT fk_ms_grant FOREIGN KEY (grant_id) REFERENCES membership_grants(id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_membership_schedule_order ON membership_schedule(user_id, plan_id, lane, sequence);
CREATE INDEX IF NOT EXISTS idx_membership_schedule_candidates ON membership_schedule(user_id, plan_id, lane, end_at, start_at);

CREATE TABLE IF NOT EXISTS membership_revocations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    grant_id INTEGER NOT NULL,
    actor_id INTEGER NOT NULL,
    request_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    revoked_at DATETIME NOT NULL,
    reason TEXT NOT NULL,
    previous_start DATETIME NOT NULL,
    previous_end DATETIME,
    retained_until DATETIME,
    removed_duration_seconds INTEGER NOT NULL DEFAULT 0,
    schedule_rev INTEGER NOT NULL,
    reschedule_diff_json TEXT NOT NULL,
    created_at DATETIME NOT NULL,
    CONSTRAINT chk_mr_request_id CHECK (length(trim(request_id)) > 0),
    CONSTRAINT chk_mr_fingerprint CHECK (length(trim(fingerprint)) > 0),
    CONSTRAINT chk_mr_reason CHECK (length(trim(reason)) > 0),
    CONSTRAINT chk_mr_removed_secs CHECK (removed_duration_seconds >= 0),
    CONSTRAINT chk_mr_rev CHECK (schedule_rev >= 1),
    CONSTRAINT fk_mr_grant FOREIGN KEY (grant_id) REFERENCES membership_grants(id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_membership_revocations_grant ON membership_revocations(grant_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_membership_revocations_actor_req ON membership_revocations(actor_id, request_id);
