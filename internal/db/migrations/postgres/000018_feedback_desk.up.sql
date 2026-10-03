-- 反馈工单：新表。不碰 announcements / notifications。
CREATE TABLE IF NOT EXISTS feedback_tickets (
    id BIGSERIAL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    subject VARCHAR(200) NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'open',
    last_message_at TIMESTAMPTZ,
    last_author_role VARCHAR(20) NOT NULL DEFAULT 'user',
    closed_at TIMESTAMPTZ,
    closed_by_id BIGINT,
    created_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_feedback_tickets_user_created
    ON feedback_tickets (user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_feedback_tickets_status_last
    ON feedback_tickets (status, last_message_at);

CREATE TABLE IF NOT EXISTS feedback_messages (
    id BIGSERIAL PRIMARY KEY,
    ticket_id BIGINT NOT NULL,
    author_id BIGINT NOT NULL,
    author_role VARCHAR(20) NOT NULL,
    body TEXT NOT NULL,
    created_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_feedback_messages_ticket
    ON feedback_messages (ticket_id, created_at);
