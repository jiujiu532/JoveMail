package models

import (
	"time"

	"gorm.io/gorm"
)

const (
	RemotePoolInventoryReading  = "reading"
	RemotePoolInventoryHandover = "handover"
	RemotePoolInventoryRevoking = "revoking"
	RemoteReceiptHeader         = "x-jovemail-received-at"
	RemoteReceiptFormat         = "2006-01-02T15:04:05.000000000Z"
)

func (RemotePool) TableName() string {
	return "remote_pools"
}

func (RemotePoolAssignment) TableName() string {
	return "remote_pool_assignments"
}

func (a RemotePoolAssignment) IsActive() bool {
	return a.IsActiveAt(time.Now())
}

func (a RemotePoolAssignment) IsActiveAt(now time.Time) bool {
	return a.Status == RemoteAssignmentStatusActive && a.ReturnedAt == nil && a.ContainsReceipt(now)
}

// ContainsReceipt 使用服务商的收件时间，起点包含、终点不包含。未知时间不能证明归属。
func (a RemotePoolAssignment) ContainsReceipt(at time.Time) bool {
	return !a.AssignedAt.IsZero() && !at.IsZero() && !at.Before(a.AssignedAt) &&
		a.ExpiresAt != nil && at.Before(*a.ExpiresAt) && (a.ReturnedAt == nil || at.Before(*a.ReturnedAt))
}

// Matches 还要核对库存当前代际，避免沿用上次查询得到的旧连接。
func (a RemotePoolAssignment) Matches(c RemoteConnection) bool {
	return c.IsPoolAccess() && c.PoolID != nil && *c.PoolID == a.PoolID && a.RemoteConnectionID == c.ID &&
		a.Generation > 0 && a.Generation == c.AccessGeneration &&
		(c.InventoryStatus == RemotePoolInventoryAssigned || c.InventoryStatus == RemotePoolInventoryReading)
}

// ScopeActivePoolAssignments 用同一时点约束列表和地址解析。SQLite 带偏移的时间文本需按绝对时间比较。
func ScopeActivePoolAssignments(db *gorm.DB, now time.Time) *gorm.DB {
	q := db.Model(&RemotePoolAssignment{}).Where("status = ? AND returned_at IS NULL", RemoteAssignmentStatusActive)
	if db.Dialector.Name() == "sqlite" {
		return q.Where("julianday(assigned_at) > julianday('0001-01-01') AND julianday(assigned_at) <= julianday(?) AND julianday(expires_at) > julianday(?)", now, now)
	}
	return q.Where("assigned_at > ? AND assigned_at <= ? AND expires_at > ?", time.Time{}, now, now)
}
