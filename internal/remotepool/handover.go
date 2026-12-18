package remotepool

import (
	"time"

	"jovemail/internal/models"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// AvailableInventory 供目录计数和实际成交共用。未完成交接、异常和仍有活动记录的连接都不可售。
func AvailableInventory(db *gorm.DB, family string) *gorm.DB {
	return db.Model(&models.RemoteConnection{}).
		Joins("JOIN remote_pools ON remote_pools.id = remote_connections.pool_id").
		Where("remote_pools.enabled = ? AND remote_pools.family = ?", true, family).
		Where("remote_connections.access_mode = ? AND remote_connections.inventory_status = ?", models.RemoteAccessModePool, models.RemotePoolInventoryAvailable).
		Where("remote_connections.provider_kind IN ?", models.ProviderKindsForFamily(family)).
		Where("remote_connections.status IN ?", usableStatuses).
		Where("COALESCE(remote_connections.cursor, '') = ''").
		Where(`NOT EXISTS (SELECT 1 FROM remote_pool_assignments a WHERE a.remote_connection_id = remote_connections.id AND a.status = ?)`, models.RemoteAssignmentStatusActive)
}

var usableStatuses = []string{"initial", "ready", "healthy"}

// BeginRead 只在调用服务商前短暂占用数据库。库存状态持久化，跨进程也不能在旧请求未结束时转租。
func BeginRead(db *gorm.DB, access *models.RemoteAccessContext) error {
	if access == nil || !access.CanRead() || !access.Connection.IsPoolAccess() {
		return gorm.ErrRecordNotFound
	}
	a := access.Assignment
	active := models.ScopeActivePoolAssignments(db, time.Now()).Select("1").Where("id = ? AND user_id = ? AND generation = ? AND remote_connection_id = ?", a.ID, a.UserID, a.Generation, a.RemoteConnectionID)
	// 领取时核对观察到的游标，过期上下文不能覆盖另一请求刚写入的失败状态。
	prior := access.Connection.Cursor
	prefix := poolReadPrefix
	switch prior {
	case failedRead:
		prefix = poolRetryPrefix
	case "":
	default:
		return ErrConnectionBusy
	}
	marker := prefix + uuid.NewString()
	localReads.Store(marker, struct{}{})
	result := db.Model(&models.RemoteConnection{}).
		Where("id = ? AND access_mode = ? AND pool_id = ? AND access_generation = ?", a.RemoteConnectionID, models.RemoteAccessModePool, a.PoolID, a.Generation).
		Where("inventory_status = ? AND COALESCE(cursor, '') = ? AND EXISTS (?)", models.RemotePoolInventoryAssigned, prior, active).
		UpdateColumns(map[string]any{"inventory_status": models.RemotePoolInventoryReading, "cursor": marker})
	if result.Error != nil || result.RowsAffected != 1 {
		localReads.Delete(marker)
		if result.Error != nil {
			return result.Error
		}
		return ErrConnectionBusy
	}
	access.Connection.Cursor = marker
	return nil
}

// FinishRead 必须在丢弃过期结果之前释放占用。若无法确认交接状态，事务回滚，保持不可售。
func FinishRead(db *gorm.DB, access *models.RemoteAccessContext, providerOK bool) error {
	if access == nil || access.Assignment == nil || access.Connection == nil || access.Connection.Cursor == "" {
		return ErrInvalidAssignment
	}
	marker := access.Connection.Cursor
	defer localReads.Delete(marker)
	a := access.Assignment
	var valid bool
	err := db.Transaction(func(tx *gorm.DB) error {
		var c models.RemoteConnection
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Select("id", "inventory_status", "status", "cursor", "access_generation").
			Where("id = ? AND pool_id = ? AND access_generation = ? AND access_mode = ? AND cursor = ?", a.RemoteConnectionID, a.PoolID, a.Generation, models.RemoteAccessModePool, marker).First(&c).Error; err != nil {
			return err
		}
		var current models.RemotePoolAssignment
		if err := tx.Where("id = ? AND user_id = ? AND remote_connection_id = ? AND generation = ?", a.ID, a.UserID, c.ID, a.Generation).First(&current).Error; err != nil {
			return err
		}
		state := models.RemotePoolInventoryQuarantine
		cursor := ""
		switch c.InventoryStatus {
		case models.RemotePoolInventoryReading:
			if current.Status != models.RemoteAssignmentStatusActive {
				return ErrInvalidAssignment
			}
			state = models.RemotePoolInventoryAssigned
			// 不提前收回租约。保留上次失败，直到本租约成功重读或归还时转入隔离。
			if !providerOK {
				cursor = failedRead
			}
			valid = current.IsActive() && current.AssignedAt.Equal(a.AssignedAt) && sameExpiry(current.ExpiresAt, a.ExpiresAt)
		case models.RemotePoolInventoryHandover:
			if current.Status != models.RemoteAssignmentStatusReturned || current.ReturnedAt == nil {
				return ErrInvalidAssignment
			}
			if providerOK && inventoryUsable(c) {
				state = models.RemotePoolInventoryAvailable
			}
		case models.RemotePoolInventoryRevoking:
			if current.Status != models.RemoteAssignmentStatusRevoked {
				return ErrInvalidAssignment
			}
		default:
			return ErrInvalidAssignment
		}
		return endRead(tx, c, state, cursor)
	})
	if err != nil {
		return err
	}
	if !valid {
		return gorm.ErrRecordNotFound
	}
	return nil
}

func sameExpiry(a, b *time.Time) bool {
	return a == nil && b == nil || a != nil && b != nil && a.Equal(*b)
}

func inventoryUsable(c models.RemoteConnection) bool {
	for _, s := range usableStatuses {
		if s == c.Status {
			return true
		}
	}
	return false
}

func changeInventory(tx *gorm.DB, id, generation uint, from, to string) error {
	result := tx.Model(&models.RemoteConnection{}).Where("id = ? AND access_mode = ? AND access_generation = ? AND inventory_status = ?", id, models.RemoteAccessModePool, generation, from).UpdateColumn("inventory_status", to)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrConnectionBusy
	}
	return nil
}

func closeAssignment(tx *gorm.DB, a *models.RemotePoolAssignment, status, reason string, now time.Time) error {
	var c models.RemoteConnection
	if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&c, a.RemoteConnectionID).Error; err != nil {
		return err
	}
	if !a.Matches(c) {
		return ErrInvalidAssignment
	}
	updates := map[string]any{"status": status, "returned_at": now}
	state := models.RemotePoolInventoryAvailable
	if !inventoryUsable(c) {
		state = models.RemotePoolInventoryQuarantine
	}
	if c.InventoryStatus == models.RemotePoolInventoryReading {
		state = models.RemotePoolInventoryHandover
	}
	if status == models.RemoteAssignmentStatusRevoked {
		updates["revoke_reason"] = reason
		state = models.RemotePoolInventoryQuarantine
		if c.InventoryStatus == models.RemotePoolInventoryReading {
			state = models.RemotePoolInventoryRevoking
		}
	}
	result := tx.Model(a).Where("status = ? AND generation = ?", models.RemoteAssignmentStatusActive, a.Generation).Updates(updates)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrAssignmentNotFound
	}
	if c.InventoryStatus == models.RemotePoolInventoryAssigned && c.Cursor == failedRead {
		return endRead(tx, c, models.RemotePoolInventoryQuarantine, "")
	}
	return changeInventory(tx, c.ID, c.AccessGeneration, c.InventoryStatus, state)
}
