-- RemoteLiveMailClaim：live 取信本地 CAS claim 表。
-- (remote_connection_id, provider_message_id) 复合唯一；过期行由 cleanup GC。
CREATE TABLE IF NOT EXISTS remote_live_mail_claims (
    id BIGSERIAL PRIMARY KEY,
    remote_connection_id BIGINT NOT NULL,
    provider_message_id VARCHAR(512) NOT NULL,
    owner_id BIGINT NOT NULL,
    claimed_at TIMESTAMPTZ NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_remote_live_claim_conn_pid
    ON remote_live_mail_claims (remote_connection_id, provider_message_id);
CREATE INDEX IF NOT EXISTS idx_remote_live_mail_claims_owner_id
    ON remote_live_mail_claims (owner_id);
CREATE INDEX IF NOT EXISTS idx_remote_live_mail_claims_expires_at
    ON remote_live_mail_claims (expires_at);
CREATE INDEX IF NOT EXISTS idx_remote_live_mail_claims_remote_connection_id
    ON remote_live_mail_claims (remote_connection_id);
