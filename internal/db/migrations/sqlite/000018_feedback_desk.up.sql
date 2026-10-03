-- 反馈工单：新表。不碰 announcements / notifications。
CREATE TABLE IF NOT EXISTS feedback_tickets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    subject TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    last_message_at DATETIME,
    last_author_role TEXT NOT NULL DEFAULT 'user',
    closed_at DATETIME,
    closed_by_id INTEGER,
    created_at DATETIME,
    updated_at DATETIME
);
CREATE INDEX IF NOT EXISTS idx_feedback_tickets_user_created
    ON feedback_tickets (user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_feedback_tickets_status_last
    ON feedback_tickets (status, last_message_at);

CREATE TABLE IF NOT EXISTS feedback_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id INTEGER NOT NULL,
    author_id INTEGER NOT NULL,
    author_role TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at DATETIME
);
CREATE INDEX IF NOT EXISTS idx_feedback_messages_ticket
    ON feedback_messages (ticket_id, created_at);
