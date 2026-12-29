-- 站点业务日历（单行 id=1）与日历周期作业幂等领取表。
-- 列类型对齐 GORM SQLite 模型（DATETIME 与可空时间戳），确保 AutoMigrate 零 AlterColumn 不重建表、完整保留 CHECK 约束。
CREATE TABLE IF NOT EXISTS site_calendar (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    timezone_name TEXT NOT NULL CHECK (length(trim(timezone_name)) > 0),
    confirmed_at DATETIME NOT NULL,
    confirmed_by INTEGER,
    source TEXT NOT NULL CHECK (source IN ('install', 'upgrade_auto', 'upgrade_confirm', 'cli')),
    rules_build TEXT NOT NULL DEFAULT '',
    created_at DATETIME,
    updated_at DATETIME
);

CREATE TABLE IF NOT EXISTS calendar_job_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_kind TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'site',
    period_key TEXT NOT NULL,
    started_at DATETIME NOT NULL,
    finished_at DATETIME,
    status TEXT NOT NULL DEFAULT 'running',
    created_at DATETIME,
    updated_at DATETIME
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_calendar_job_runs_unique
    ON calendar_job_runs(job_kind, scope, period_key);
