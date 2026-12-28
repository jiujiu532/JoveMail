-- 外部邮箱大批量后台导入任务与明细日志表（零凭据字段）。
-- 列类型对齐 GORM 模型，确保 AutoMigrate 幂等不重建。
CREATE TABLE IF NOT EXISTS remote_import_jobs (
    id BIGSERIAL PRIMARY KEY,
    owner_id BIGINT NOT NULL,
    family VARCHAR(20) NOT NULL,
    status VARCHAR(40) NOT NULL DEFAULT 'running',
    verify_live BOOLEAN NOT NULL DEFAULT FALSE,
    total INTEGER NOT NULL DEFAULT 0,
    processed INTEGER NOT NULL DEFAULT 0,
    created INTEGER NOT NULL DEFAULT 0,
    skipped INTEGER NOT NULL DEFAULT 0,
    rejected INTEGER NOT NULL DEFAULT 0,
    degraded INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    storage_stopped INTEGER NOT NULL DEFAULT 0,
    concurrency INTEGER NOT NULL DEFAULT 10,
    stop_requested BOOLEAN NOT NULL DEFAULT FALSE,
    started_at TIMESTAMPTZ,
    finished_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_remote_import_jobs_owner_id
    ON remote_import_jobs (owner_id);
CREATE INDEX IF NOT EXISTS idx_remote_import_jobs_family
    ON remote_import_jobs (family);
CREATE INDEX IF NOT EXISTS idx_remote_import_jobs_status
    ON remote_import_jobs (status);

CREATE TABLE IF NOT EXISTS remote_import_logs (
    id BIGSERIAL PRIMARY KEY,
    job_id BIGINT NOT NULL,
    owner_id BIGINT NOT NULL,
    line INTEGER NOT NULL DEFAULT 0,
    address VARCHAR(320),
    status VARCHAR(40) NOT NULL,
    connection_id BIGINT,
    imported_messages INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_remote_import_logs_job_id
    ON remote_import_logs (job_id);
CREATE INDEX IF NOT EXISTS idx_remote_import_logs_owner_id
    ON remote_import_logs (owner_id);
CREATE INDEX IF NOT EXISTS idx_remote_import_logs_status
    ON remote_import_logs (status);
CREATE INDEX IF NOT EXISTS idx_remote_import_logs_connection_id
    ON remote_import_logs (connection_id);
