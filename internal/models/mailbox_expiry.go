package models

import (
	"time"

	"gorm.io/gorm"
)

// ScopeActiveMailboxes 兼容 SQLite 中携带不同时区偏移的时间文本。未设到期时间的邮箱一直有效。
func ScopeActiveMailboxes(db *gorm.DB, at time.Time) *gorm.DB {
	if db.Dialector.Name() == "sqlite" {
		return db.Where("(expires_at IS NULL OR julianday(expires_at) > julianday(?))", at.UTC())
	}
	return db.Where("(expires_at IS NULL OR expires_at > ?)", at.UTC())
}

// ScopeExpiredMailboxes 只返回有明确到期时间的候选，实际清理前还要锁定行复核。
func ScopeExpiredMailboxes(db *gorm.DB, at time.Time) *gorm.DB {
	if db.Dialector.Name() == "sqlite" {
		return db.Where("julianday(expires_at) <= julianday(?)", at.UTC())
	}
	return db.Where("expires_at <= ?", at.UTC())
}
