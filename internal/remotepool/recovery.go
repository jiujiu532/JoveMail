package remotepool

import (
	"strings"
	"sync"
	"time"

	"jovemail/internal/models"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// 库存读取编号区分首次读取和失败后的重试，恢复时保留先前的失败状态。
const poolReadPrefix = "pool-read:"
const poolRetryPrefix = "pool-retry:"
const failedRead = "pool-read-failed"

// 本机正在执行的调用即使收到人工恢复请求也不允许被接管。跨进程以数据库读编号核验。
var localReads sync.Map

// ReadRevision 只向库存管理接口提供本次操作编号，不回显任意游标内容。
func ReadRevision(c models.RemoteConnection) string {
	if !c.IsPoolAccess() {
		return ""
	}
	switch c.InventoryStatus {
	case models.RemotePoolInventoryReading, models.RemotePoolInventoryHandover, models.RemotePoolInventoryRevoking:
	default:
		return ""
	}
	revision, ok := strings.CutPrefix(c.Cursor, poolReadPrefix)
	if !ok {
		revision, ok = strings.CutPrefix(c.Cursor, poolRetryPrefix)
	}
	id, err := uuid.Parse(revision)
	if !ok || err != nil || id.String() != revision || id.Version() != 4 {
		return ""
	}
	return revision
}

// 结束或恢复读取都须匹配原编号，否则旧调用可能释放同一租约的下一次读取。
func endRead(tx *gorm.DB, c models.RemoteConnection, state, cursor string) error {
	result := tx.Model(&models.RemoteConnection{}).
		Where("id = ? AND access_mode = ? AND access_generation = ?", c.ID, models.RemoteAccessModePool, c.AccessGeneration).
		Where("inventory_status = ? AND cursor = ?", c.InventoryStatus, c.Cursor).
		UpdateColumns(map[string]any{"inventory_status": state, "cursor": cursor})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrConnectionBusy
	}
	return nil
}

// RecoverInterruptedRead 仅供管理者核实原进程停止后调用。仍在有效期内的租约恢复给原用户，
// 归还、撤销及已过期的连接进入隔离，需另行检查可用性才能放行。绝不靠超时推断已安全交接。
func (s *Service) RecoverInterruptedRead(connectionID, generation uint, revision string) error {
	if connectionID == 0 || generation == 0 || revision == "" {
		return ErrInvalidAssignment
	}
	return s.withTx(func(tx *gorm.DB) error {
		lock := clause.Locking{Strength: "UPDATE"}
		var rows []models.RemotePoolAssignment
		if err := tx.Clauses(lock).Where("remote_connection_id = ? AND generation = ?", connectionID, generation).Limit(2).Find(&rows).Error; err != nil {
			return err
		}
		if len(rows) != 1 {
			return ErrInvalidAssignment
		}
		a := &rows[0]
		var c models.RemoteConnection
		if err := tx.Clauses(lock).Where("id = ? AND pool_id = ? AND access_generation = ?", connectionID, a.PoolID, generation).First(&c).Error; err != nil {
			return err
		}
		if ReadRevision(c) != revision {
			return ErrPoolUnavailable
		}
		if _, busy := localReads.Load(c.Cursor); busy {
			return ErrConnectionBusy
		}
		now := time.Now()
		if a.UserID == 0 || a.AssignedAt.IsZero() || a.AssignedAt.After(now) || a.ExpiresAt == nil || !a.ExpiresAt.After(a.AssignedAt) {
			return ErrInvalidAssignment
		}
		switch c.InventoryStatus {
		case models.RemotePoolInventoryReading:
			if a.Status != models.RemoteAssignmentStatusActive || a.ReturnedAt != nil {
				return ErrInvalidAssignment
			}
			if a.IsActiveAt(now) {
				cursor := ""
				if strings.HasPrefix(c.Cursor, poolRetryPrefix) {
					cursor = failedRead
				}
				return endRead(tx, c, models.RemotePoolInventoryAssigned, cursor)
			}
			if err := closeAssignment(tx, a, models.RemoteAssignmentStatusReturned, "reclaimed", now); err != nil {
				return err
			}
			c.InventoryStatus = models.RemotePoolInventoryHandover
		case models.RemotePoolInventoryHandover:
			if a.Status != models.RemoteAssignmentStatusReturned || a.ReturnedAt == nil {
				return ErrInvalidAssignment
			}
		case models.RemotePoolInventoryRevoking:
			if a.Status != models.RemoteAssignmentStatusRevoked || a.ReturnedAt == nil {
				return ErrInvalidAssignment
			}
		default:
			return ErrPoolUnavailable
		}
		return endRead(tx, c, models.RemotePoolInventoryQuarantine, "")
	})
}
