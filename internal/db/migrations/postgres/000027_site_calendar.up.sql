-- 站点业务日历（单行 id=1）与日历周期作业幂等领取表。
-- 列类型对齐 GORM PostgreSQL 模型，确保 AutoMigrate 零 AlterColumn 幂等。
CREATE TABLE IF NOT EXISTS site_calendar (
    id BIGINT PRIMARY KEY CHECK (id = 1),
    timezone_name VARCHAR(128) NOT NULL CHECK (length(btrim(timezone_name)) > 0),
    confirmed_at TIMESTAMPTZ NOT NULL,
    confirmed_by BIGINT,
    source VARCHAR(32) NOT NULL CHECK (source IN ('install', 'upgrade_auto', 'upgrade_confirm', 'cli')),
    rules_build VARCHAR(64) NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS calendar_job_runs (
    id BIGSERIAL PRIMARY KEY,
    job_kind VARCHAR(64) NOT NULL,
    scope VARCHAR(64) NOT NULL DEFAULT 'site',
    period_key VARCHAR(32) NOT NULL,
    started_at TIMESTAMPTZ NOT NULL,
    finished_at TIMESTAMPTZ,
    status VARCHAR(32) NOT NULL DEFAULT 'running',
    created_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_calendar_job_runs_unique
    ON calendar_job_runs(job_kind, scope, period_key);
