package remotesync

import (
	"context"
	"errors"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/remotepool"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// 服务商调用不持有数据库事务。租用连接退出时再次核对租约，同人同址重新获配也不能继承在途结果。
func withProviderRead[T any](ctx context.Context, r *Runner, access *models.RemoteAccessContext, read func() (T, error)) (result T, err error) {
	conn := access.Connection
	if (conn.ProviderKind == "microsoft_graph" || conn.ProviderKind == "microsoft_imap") && r.RefreshLocks != nil {
		release := r.RefreshLocks.Lock(conn.ID)
		defer release()
	}
	if conn.IsSelfBoundAccess() {
		return read()
	}
	if err = remotepool.BeginRead(r.DB.WithContext(ctx), access); err != nil {
		return result, err
	}
	completed := false
	defer func() {
		// 请求取消也要完成交接。异常中断时保留不可售状态。
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if finishErr := remotepool.FinishRead(r.DB.WithContext(cleanup), access, completed && (err == nil || errors.Is(err, gorm.ErrRecordNotFound))); finishErr != nil {
			var empty T
			result, err = empty, finishErr
		}
	}()
	result, err = read()
	completed = true
	return result, err
}

// 插入前锁定原租约，防止归还或到期后迟到的同步写入。自绑在同一写事务内核对账号容量。
func (r *Runner) saveImportedMessage(ctx context.Context, access *models.RemoteAccessContext, msg *models.Message) error {
	db := r.DB.WithContext(ctx)
	if access.Connection.IsSelfBoundAccess() {
		return db.Transaction(func(tx *gorm.DB) error {
			if r.StorageGate != nil {
				if err := r.StorageGate(tx, access.ActorID, msg.OccupiedBytes); err != nil {
					return err
				}
			}
			var current models.RemoteConnection
			if err := tx.Clauses(clause.Locking{Strength: "SHARE"}).Select("id", "access_mode").Where("id = ? AND owner_id = ?", access.Connection.ID, access.ActorID).Take(&current).Error; err != nil {
				return err
			}
			if !current.IsSelfBoundAccess() {
				return gorm.ErrRecordNotFound
			}
			return tx.Create(msg).Error
		})
	}
	return db.Transaction(func(tx *gorm.DB) error {
		var a models.RemotePoolAssignment
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&a, *access.AssignmentID).Error; err != nil {
			return err
		}
		if !a.IsActive() || a.UserID != access.ActorID || !a.Matches(*access.Connection) || !access.MessageVisible(*msg) {
			return gorm.ErrRecordNotFound
		}
		// 同一租约恢复后可能已有新读取，旧调用不得写入本次结果。
		var current models.RemoteConnection
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Select("id").
			Where("id = ? AND access_mode = ? AND pool_id = ? AND access_generation = ?", a.RemoteConnectionID, models.RemoteAccessModePool, a.PoolID, a.Generation).
			Where("inventory_status = ? AND cursor = ?", models.RemotePoolInventoryReading, access.Connection.Cursor).First(&current).Error; err != nil {
			return err
		}
		return tx.Create(msg).Error
	})
}
