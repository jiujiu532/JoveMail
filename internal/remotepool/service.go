package remotepool

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"jovemail/internal/models"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var (
	ErrInvalidAssignment     = errors.New("invalid pool assignment")
	ErrPoolUnavailable       = errors.New("pool is unavailable")
	ErrConnectionBusy        = errors.New("connection is already assigned")
	ErrAssignmentNotFound    = gorm.ErrRecordNotFound
	ErrInsufficientInventory = errors.New("not enough available inventory")
	// ErrQuarantineNotClean 保留给旧调用方；ReleaseQuarantine 不再因 leftover 拒放号。
	ErrQuarantineNotClean = errors.New("quarantine cannot be released until leftover messages, attachments, and live claims are cleaned")
)

// Service owns pool assignment state transitions. Callers should use a single
// database transaction through these methods instead of mutating assignment
// rows directly from HTTP handlers.
type Service struct {
	DB *gorm.DB
}

func NewService(db *gorm.DB) *Service {
	return &Service{DB: db}
}

// withTx runs fn on the current transaction when Service was constructed from
// a caller tx; otherwise it opens a new transaction. Nested Transaction/SAVEPOINT
// is refused so disable/delete user flows stay on a single outer tx.
func (s *Service) withTx(fn func(tx *gorm.DB) error) error {
	if s == nil || s.DB == nil {
		return ErrInvalidAssignment
	}
	if _, ok := s.DB.Statement.ConnPool.(gorm.TxCommitter); ok {
		return fn(s.DB)
	}
	return s.DB.Transaction(fn)
}

// Assign atomically claims an available pool connection for a user. A new
// generation is allocated for every assignment, including after quarantine.
func (s *Service) Assign(poolID, connectionID, userID uint) (*models.RemotePoolAssignment, error) {
	if s == nil || s.DB == nil || poolID == 0 || connectionID == 0 || userID == 0 {
		return nil, ErrInvalidAssignment
	}
	var out models.RemotePoolAssignment
	err := s.DB.Transaction(func(tx *gorm.DB) error {
		var pool models.RemotePool
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&pool, "id = ?", poolID).Error; err != nil {
			return err
		}
		if !pool.Enabled {
			return ErrPoolUnavailable
		}
		var conn models.RemoteConnection
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&conn, "id = ?", connectionID).Error; err != nil {
			return err
		}
		if !conn.IsPoolAccess() || conn.PoolID == nil || *conn.PoolID != pool.ID ||
			models.RemoteProviderFamily(conn.ProviderKind) != pool.Family {
			return ErrInvalidAssignment
		}
		if conn.InventoryStatus != models.RemotePoolInventoryAvailable {
			return ErrPoolUnavailable
		}
		var active int64
		if err := tx.Model(&models.RemotePoolAssignment{}).
			Where("remote_connection_id = ? AND status = ?", conn.ID, models.RemoteAssignmentStatusActive).
			Count(&active).Error; err != nil {
			return err
		}
		if active != 0 {
			return ErrConnectionBusy
		}
		generation := conn.AccessGeneration + 1
		if generation == 0 {
			generation = 1
		}
		now := time.Now()
		out = models.RemotePoolAssignment{
			PoolID:             pool.ID,
			RemoteConnectionID: conn.ID,
			UserID:             userID,
			Status:             models.RemoteAssignmentStatusActive,
			Generation:         generation,
			AssignedAt:         now,
		}
		if err := tx.Create(&out).Error; err != nil {
			return err
		}
		if err := tx.Model(&models.RemoteConnection{}).Where("id = ?", conn.ID).Updates(map[string]any{
			"inventory_status":  models.RemotePoolInventoryAssigned,
			"access_generation": generation,
		}).Error; err != nil {
			return err
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// AssignMany 按 family 随机抽 n 只启用池 available 号；不足或任一只失败则整单回滚。
func (s *Service) AssignMany(userID uint, family string, n int, expiresAt *time.Time) ([]models.RemotePoolAssignment, error) {
	kinds := models.ProviderKindsForFamily(family)
	if s == nil || s.DB == nil || userID == 0 || n <= 0 || len(kinds) == 0 {
		return nil, ErrInvalidAssignment
	}
	var out []models.RemotePoolAssignment
	err := s.DB.Transaction(func(tx *gorm.DB) error {
		var conns []models.RemoteConnection
		if err := tx.Model(&models.RemoteConnection{}).
			Select("remote_connections.*").
			Joins("JOIN remote_pools ON remote_pools.id = remote_connections.pool_id").
			Where("remote_connections.access_mode = ?", models.RemoteAccessModePool).
			Where("remote_connections.inventory_status = ?", models.RemotePoolInventoryAvailable).
			Where("remote_connections.provider_kind IN ?", kinds).
			Where("remote_pools.enabled = ?", true).
			Clauses(clause.Locking{Strength: "UPDATE"}).
			Order("RANDOM()").
			Limit(n).
			Find(&conns).Error; err != nil {
			return err
		}
		if len(conns) < n {
			return ErrInsufficientInventory
		}
		now := time.Now()
		out = make([]models.RemotePoolAssignment, 0, n)
		for i := range conns {
			assignment, err := createActiveAssignment(tx, conns[i], userID, now, expiresAt)
			if err != nil {
				return err
			}
			out = append(out, assignment)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func createActiveAssignment(tx *gorm.DB, conn models.RemoteConnection, userID uint, now time.Time, expiresAt *time.Time) (models.RemotePoolAssignment, error) {
	if conn.PoolID == nil || !conn.IsPoolAccess() {
		return models.RemotePoolAssignment{}, ErrInvalidAssignment
	}
	if conn.InventoryStatus != models.RemotePoolInventoryAvailable {
		return models.RemotePoolAssignment{}, ErrPoolUnavailable
	}
	var active int64
	if err := tx.Model(&models.RemotePoolAssignment{}).
		Where("remote_connection_id = ? AND status = ?", conn.ID, models.RemoteAssignmentStatusActive).
		Count(&active).Error; err != nil {
		return models.RemotePoolAssignment{}, err
	}
	if active != 0 {
		return models.RemotePoolAssignment{}, ErrConnectionBusy
	}
	generation := conn.AccessGeneration + 1
	if generation == 0 {
		generation = 1
	}
	assignment := models.RemotePoolAssignment{
		PoolID:             *conn.PoolID,
		RemoteConnectionID: conn.ID,
		UserID:             userID,
		Status:             models.RemoteAssignmentStatusActive,
		Generation:         generation,
		AssignedAt:         now,
		ExpiresAt:          expiresAt,
	}
	if err := tx.Create(&assignment).Error; err != nil {
		return models.RemotePoolAssignment{}, err
	}
	if err := tx.Model(&models.RemoteConnection{}).Where("id = ?", conn.ID).Updates(map[string]any{
		"inventory_status":  models.RemotePoolInventoryAssigned,
		"access_generation": generation,
	}).Error; err != nil {
		return models.RemotePoolAssignment{}, err
	}
	return assignment, nil
}

func (s *Service) Return(assignmentID uint) error {
	return s.transition(assignmentID, models.RemoteAssignmentStatusReturned, "returned", models.RemotePoolInventoryAvailable)
}

// Reclaim 到期收回：assignment 非 active，库存回 available，不进 quarantine、不扫 leftover。
func (s *Service) Reclaim(assignmentID uint) error {
	return s.transition(assignmentID, models.RemoteAssignmentStatusReturned, "reclaimed", models.RemotePoolInventoryAvailable)
}

func (s *Service) Revoke(assignmentID uint, reason string) error {
	reason = strings.TrimSpace(reason)
	if reason == "" {
		reason = "revoked"
	}
	return s.transition(assignmentID, models.RemoteAssignmentStatusRevoked, reason, models.RemotePoolInventoryQuarantine)
}

func (s *Service) transition(assignmentID uint, status, reason, inventory string) error {
	if s == nil || s.DB == nil || assignmentID == 0 {
		return ErrInvalidAssignment
	}
	return s.DB.Transaction(func(tx *gorm.DB) error {
		var assignment models.RemotePoolAssignment
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&assignment, "id = ?", assignmentID).Error; err != nil {
			return err
		}
		if assignment.Status != models.RemoteAssignmentStatusActive {
			return fmt.Errorf("assignment is not active: %w", ErrAssignmentNotFound)
		}
		now := time.Now()
		updates := map[string]any{
			"status":      status,
			"returned_at": now,
		}
		if status == models.RemoteAssignmentStatusRevoked {
			updates["revoke_reason"] = reason
		}
		if err := tx.Model(&assignment).Updates(updates).Error; err != nil {
			return err
		}
		return tx.Model(&models.RemoteConnection{}).
			Where("id = ?", assignment.RemoteConnectionID).
			Update("inventory_status", inventory).Error
	})
}

// RevokeForUser revokes every active assignment in one transaction. It is used
// by user disable/delete flows and intentionally keeps assignment history.
func (s *Service) RevokeForUser(userID uint, reason string) (int, error) {
	if s == nil || s.DB == nil || userID == 0 {
		return 0, ErrInvalidAssignment
	}
	reason = strings.TrimSpace(reason)
	if reason == "" {
		reason = "user_revoked"
	}
	count := 0
	err := s.withTx(func(tx *gorm.DB) error {
		var assignments []models.RemotePoolAssignment
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("user_id = ? AND status = ?", userID, models.RemoteAssignmentStatusActive).
			Find(&assignments).Error; err != nil {
			return err
		}
		for i := range assignments {
			if err := tx.Model(&assignments[i]).Updates(map[string]any{
				"status":        models.RemoteAssignmentStatusRevoked,
				"returned_at":   time.Now(),
				"revoke_reason": reason,
			}).Error; err != nil {
				return err
			}
			if err := tx.Model(&models.RemoteConnection{}).
				Where("id = ?", assignments[i].RemoteConnectionID).
				Update("inventory_status", models.RemotePoolInventoryQuarantine).Error; err != nil {
				return err
			}
			count++
		}
		return nil
	})
	return count, err
}

// ReleaseQuarantine 把 quarantine 库存放回 available。有 active assignment 仍拒；
// leftover 消息/附件/live claim 不再挡放号（不删信即可转租）。
func (s *Service) ReleaseQuarantine(connectionID uint) error {
	if s == nil || s.DB == nil || connectionID == 0 {
		return ErrInvalidAssignment
	}
	return s.DB.Transaction(func(tx *gorm.DB) error {
		var conn models.RemoteConnection
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&conn, "id = ?", connectionID).Error; err != nil {
			return err
		}
		if conn.InventoryStatus != models.RemotePoolInventoryQuarantine {
			return ErrPoolUnavailable
		}
		var active int64
		if err := tx.Model(&models.RemotePoolAssignment{}).
			Where("remote_connection_id = ? AND status = ?", connectionID, models.RemoteAssignmentStatusActive).
			Count(&active).Error; err != nil {
			return err
		}
		if active != 0 {
			return ErrConnectionBusy
		}
		return tx.Model(&conn).Update("inventory_status", models.RemotePoolInventoryAvailable).Error
	})
}

func hasLeftoverPoolLocalResources(tx *gorm.DB, connectionID uint) (bool, error) {
	if tx == nil || connectionID == 0 {
		return false, nil
	}
	if tx.Migrator().HasTable(&models.Message{}) {
		var messages int64
		if err := tx.Unscoped().Model(&models.Message{}).
			Where("remote_connection_id = ?", connectionID).
			Count(&messages).Error; err != nil {
			return false, err
		}
		if messages > 0 {
			return true, nil
		}
		if tx.Migrator().HasTable(&models.MessageAttachment{}) {
			var attachments int64
			if err := tx.Model(&models.MessageAttachment{}).
				Where("message_id IN (?)", tx.Unscoped().Model(&models.Message{}).Select("id").Where("remote_connection_id = ?", connectionID)).
				Count(&attachments).Error; err != nil {
				return false, err
			}
			if attachments > 0 {
				return true, nil
			}
		}
	}
	if tx.Migrator().HasTable(&models.RemoteLiveMailClaim{}) {
		var claims int64
		if err := tx.Model(&models.RemoteLiveMailClaim{}).
			Where("remote_connection_id = ?", connectionID).
			Count(&claims).Error; err != nil {
			return false, err
		}
		if claims > 0 {
			return true, nil
		}
	}
	return false, nil
}
