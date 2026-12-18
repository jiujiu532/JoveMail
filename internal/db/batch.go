package db

import "gorm.io/gorm"

// SQL 版本先于模型执行，因此依赖入站字段的索引与两库共用的部分唯一约束在此补齐。
func ensureBatchIndexes(db *gorm.DB) error {
	for _, statement := range []string{
		`CREATE INDEX IF NOT EXISTS idx_batch_evidence ON messages (mailbox_id, accepted_at, id) WHERE remote_connection_id IS NULL`,
		`CREATE INDEX IF NOT EXISTS idx_batch_queue ON inbound_spool_items (mailbox_id, created_at)`,
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_batch_open_round ON batch_rounds (task_id) WHERE ended_at IS NULL`,
		`CREATE INDEX IF NOT EXISTS idx_batch_round_progress ON batch_targets (round_id, status, id)`,
	} {
		if err := db.Exec(statement).Error; err != nil {
			return err
		}
	}
	return nil
}
