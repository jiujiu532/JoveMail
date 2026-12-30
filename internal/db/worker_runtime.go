package db

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/sitecal"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var (
	// ErrStorageIdentityNotFound 表示数据库尚未登记对应存储卷身份（Server 尚未初始化该卷）。
	ErrStorageIdentityNotFound = errors.New("storage identity not registered in database")
	// ErrWorkerRoleStateNotFound 表示数据库尚未初始化对应职责运行状态行。
	ErrWorkerRoleStateNotFound = errors.New("worker role state not found")
)

// EnsureWorkerRuntimeSchema 在 AutoMigrate 之后幂等确保 T17 运行时表索引及 4 类职责默认行存在，
// 兼容 SQLite 与 PostgreSQL 16 双库、全新空库与双次 AutoMigrate。
func EnsureWorkerRuntimeSchema(db *gorm.DB) error {
	if db == nil {
		return nil
	}
	session := db.Session(&gorm.Session{NewDB: true})
	if session.Migrator().HasTable(&models.WorkerInstance{}) {
		for _, stmt := range []string{
			`CREATE INDEX IF NOT EXISTS idx_worker_instances_status_heartbeat ON worker_instances (status, last_heartbeat_at DESC)`,
		} {
			if err := session.Exec(stmt).Error; err != nil {
				return fmt.Errorf("ensure worker_instances index: %w", err)
			}
		}
	}
	if session.Migrator().HasTable(&models.RuntimeEvent{}) {
		for _, stmt := range []string{
			`CREATE INDEX IF NOT EXISTS idx_runtime_events_created_id ON runtime_events (created_at, id)`,
		} {
			if err := session.Exec(stmt).Error; err != nil {
				return fmt.Errorf("ensure runtime_events index: %w", err)
			}
		}
	}
	if session.Migrator().HasTable(&models.WorkerRoleState{}) {
		now := time.Now().UTC()
		roles := models.AllWorkerRoles()
		seedRows := make([]models.WorkerRoleState, 0, len(roles))
		for _, role := range roles {
			seedRows = append(seedRows, models.WorkerRoleState{
				Role:        role,
				Mode:        models.WorkerModeLocal,
				ConfigEpoch: 1,
				UpdatedAt:   now,
			})
		}
		if err := session.Clauses(clause.OnConflict{DoNothing: true}).Create(&seedRows).Error; err != nil {
			return fmt.Errorf("seed worker_role_states: %w", err)
		}
	}
	return nil
}

// RegisterStorageIdentityRecord 由唯一 Server 在启动时登记当前活跃私有存储目录的身份 ID。
func RegisterStorageIdentityRecord(db *gorm.DB, kind, storageID string, now time.Time) error {
	if db == nil {
		return errors.New("database is nil")
	}
	kind = strings.ToLower(strings.TrimSpace(kind))
	storageID = strings.TrimSpace(storageID)
	if kind == "" || storageID == "" {
		return errors.New("storage kind and id are required")
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}
	row := models.StorageIdentity{
		Kind:      kind,
		StorageID: storageID,
		UpdatedAt: now,
	}
	return db.Session(&gorm.Session{NewDB: true}).Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "kind"}},
		DoUpdates: clause.Assignments(map[string]any{
			"storage_id": storageID,
			"updated_at": now,
		}),
	}).Create(&row).Error
}

// LoadStorageIdentityRecord 读取数据库登记的私有存储卷身份 ID，供独立 Worker 启动 fail-closed 核验。
func LoadStorageIdentityRecord(db *gorm.DB, kind string) (string, error) {
	if db == nil {
		return "", errors.New("database is nil")
	}
	kind = strings.ToLower(strings.TrimSpace(kind))
	var row models.StorageIdentity
	err := db.Session(&gorm.Session{NewDB: true}).Where("kind = ?", kind).First(&row).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return "", fmt.Errorf("%w: %s", ErrStorageIdentityNotFound, kind)
	}
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(row.StorageID) == "" {
		return "", fmt.Errorf("%w: %s", ErrStorageIdentityNotFound, kind)
	}
	return strings.TrimSpace(row.StorageID), nil
}

// SyncWorkerRoleMode 由唯一 Server 在启动或配置切换时写入某职责的当前运行模式；
// 当模式发生切换（如 external -> local 回退或 local -> external 拆出）时原子递增 config_epoch，
// 立即令携带旧代次的外部 Worker 失效，防止回退一体后旧节点继续领取或提交。
func SyncWorkerRoleMode(db *gorm.DB, role, mode string, now time.Time) (models.WorkerRoleState, error) {
	if db == nil {
		return models.WorkerRoleState{}, errors.New("database is nil")
	}
	role = strings.ToLower(strings.TrimSpace(role))
	if !models.ValidWorkerRole(role) {
		return models.WorkerRoleState{}, fmt.Errorf("unsupported worker role %q", role)
	}
	mode = models.NormalizeWorkerMode(mode)
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}

	var result models.WorkerRoleState
	err := db.Session(&gorm.Session{NewDB: true}).Transaction(func(tx *gorm.DB) error {
		q := tx.Model(&models.WorkerRoleState{})
		if IsPostgres(tx) {
			q = q.Clauses(clause.Locking{Strength: "UPDATE"})
		}
		var existing models.WorkerRoleState
		err := q.Where("role = ?", role).First(&existing).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			created := models.WorkerRoleState{
				Role:        role,
				Mode:        mode,
				ConfigEpoch: 1,
				UpdatedAt:   now,
			}
			if createErr := tx.Create(&created).Error; createErr != nil {
				return createErr
			}
			result = created
			return nil
		}
		if err != nil {
			return err
		}

		nextEpoch := existing.ConfigEpoch
		if nextEpoch < 1 {
			nextEpoch = 1
		}
		updates := map[string]any{
			"mode":       mode,
			"updated_at": now,
		}
		if existing.Mode != mode {
			nextEpoch++
			updates["config_epoch"] = nextEpoch
			// 切换模式时清空旧角色选主租约并推进 fence，杜绝旧节点持旧租约继续执行。
			updates["lease_holder"] = ""
			updates["lease_fence"] = existing.LeaseFence + 1
			updates["lease_expires_at"] = nil
		}
		if err := tx.Model(&models.WorkerRoleState{}).Where("role = ?", role).Updates(updates).Error; err != nil {
			return err
		}
		return tx.Where("role = ?", role).First(&result).Error
	})
	return result, err
}

// LoadWorkerRoleStates 读取全部已登记职责的当前模式与配置代次。
func LoadWorkerRoleStates(db *gorm.DB) (map[string]models.WorkerRoleState, error) {
	if db == nil {
		return nil, errors.New("database is nil")
	}
	var rows []models.WorkerRoleState
	if err := db.Session(&gorm.Session{NewDB: true}).Find(&rows).Error; err != nil {
		return nil, err
	}
	out := make(map[string]models.WorkerRoleState, len(rows))
	for _, row := range rows {
		out[row.Role] = row
	}
	return out, nil
}

// VerifyWorkerRoleEpochTx 在调用方当前写事务 tx 内原子核验指定职责仍处于期望模式且配置代次未变；
// 不新开 Session(NewDB)，确保与业务写操作同事务提交或回滚，彻底消除心跳空窗内的旧写风险。
func VerifyWorkerRoleEpochTx(tx *gorm.DB, role, expectedMode string, expectedEpoch int64) (bool, error) {
	if tx == nil {
		return false, errors.New("database is nil")
	}
	var row models.WorkerRoleState
	q := tx.Where("role = ?", strings.ToLower(strings.TrimSpace(role)))
	if IsPostgres(tx) {
		q = q.Clauses(clause.Locking{Strength: "SHARE"})
	}
	err := q.First(&row).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if row.Mode != expectedMode {
		return false, nil
	}
	if expectedEpoch > 0 && row.ConfigEpoch != expectedEpoch {
		return false, nil
	}
	return true, nil
}

// VerifyWorkerRoleEpoch 校验指定职责仍处于期望模式且配置代次未变（供外部 Worker 在领单与心跳期防旧代次继续运行）。
func VerifyWorkerRoleEpoch(db *gorm.DB, role, expectedMode string, expectedEpoch int64) (bool, error) {
	if db == nil {
		return false, errors.New("database is nil")
	}
	return VerifyWorkerRoleEpochTx(db.Session(&gorm.Session{NewDB: true}), role, expectedMode, expectedEpoch)
}

func isRetryableSQLiteBusyErr(err error) bool {
	if err == nil {
		return false
	}
	lower := strings.ToLower(err.Error())
	return strings.Contains(lower, "database is locked") ||
		strings.Contains(lower, "sqlite_busy") ||
		strings.Contains(lower, "database table is locked")
}

// TryAcquireWorkerRoleLease 尝试为指定职责（如 review 扫描型职责）获取或续期角色级选主租约。
// 仅当职责当前处于 expectedMode、config_epoch 匹配，且租约空闲/过期/由自己持有时成功。
// 非 Postgres 方言遇到 SQLite 忙锁时执行最多 5 次 15ms–60ms 退避重试。
func TryAcquireWorkerRoleLease(db *gorm.DB, role, holder, expectedMode string, expectedEpoch int64, ttl time.Duration, now time.Time) (int64, bool, error) {
	if db == nil || strings.TrimSpace(holder) == "" {
		return 0, false, errors.New("invalid lease arguments")
	}
	role = strings.ToLower(strings.TrimSpace(role))
	if ttl <= 0 {
		ttl = 15 * time.Second
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}
	expiresAt := now.Add(ttl)

	isPostgres := IsPostgres(db)
	inOuterTx := false
	if db.Statement != nil {
		_, inOuterTx = db.Statement.ConnPool.(gorm.TxCommitter)
	}
	if !inOuterTx && db.Config != nil {
		_, inOuterTx = db.ConnPool.(gorm.TxCommitter)
	}
	maxAttempts := 1
	if !isPostgres && !inOuterTx {
		maxAttempts = 6
	}
	var ctx context.Context
	if db.Statement != nil {
		ctx = db.Statement.Context
	}

	var fence int64
	var acquired bool
	var err error
	for attempt := 0; attempt < maxAttempts; attempt++ {
		if ctx != nil && ctx.Err() != nil {
			return 0, false, ctx.Err()
		}
		fence = 0
		acquired = false
		err = db.Session(&gorm.Session{NewDB: true}).Transaction(func(tx *gorm.DB) error {
			q := tx.Model(&models.WorkerRoleState{})
			if IsPostgres(tx) {
				q = q.Clauses(clause.Locking{Strength: "UPDATE"})
			}
			var row models.WorkerRoleState
			err := q.Where("role = ?", role).First(&row).Error
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return nil
			}
			if err != nil {
				return err
			}
			if expectedMode != "" && row.Mode != expectedMode {
				return nil
			}
			if expectedEpoch > 0 && row.ConfigEpoch != expectedEpoch {
				return nil
			}

			// 同一持有者直接续租，保持原 fence；空租约或已过期租约由新持有者抢占并递增 fence。
			if row.LeaseHolder == holder {
				res := tx.Model(&models.WorkerRoleState{}).
					Where("role = ? AND lease_holder = ? AND lease_fence = ?", role, holder, row.LeaseFence).
					Updates(map[string]any{
						"lease_expires_at": expiresAt,
						"updated_at":       now,
					})
				if res.Error != nil {
					return res.Error
				}
				if res.RowsAffected == 1 {
					fence = row.LeaseFence
					acquired = true
				}
				return nil
			}

			if row.LeaseHolder != "" && row.LeaseExpiresAt != nil && row.LeaseExpiresAt.UTC().After(now) {
				return nil
			}

			nextFence := row.LeaseFence + 1
			updateQ := tx.Model(&models.WorkerRoleState{}).Where("role = ? AND lease_fence = ?", role, row.LeaseFence)
			if row.LeaseHolder != "" && row.LeaseExpiresAt != nil {
				expiredCond, expiredArg := sitecal.TimestampAtOrBeforeExpr(tx, "lease_expires_at", now)
				updateQ = updateQ.Where(expiredCond, expiredArg)
			}
			res := updateQ.Updates(map[string]any{
				"lease_holder":     holder,
				"lease_fence":      nextFence,
				"lease_expires_at": expiresAt,
				"updated_at":       now,
			})
			if res.Error != nil {
				return res.Error
			}
			if res.RowsAffected == 1 {
				fence = nextFence
				acquired = true
			}
			return nil
		})
		if err == nil || isPostgres || !isRetryableSQLiteBusyErr(err) || attempt == maxAttempts-1 {
			break
		}
		backoff := time.Duration(attempt+1) * 15 * time.Millisecond
		if backoff > 60*time.Millisecond {
			backoff = 60 * time.Millisecond
		}
		timer := time.NewTimer(backoff)
		if ctx != nil {
			select {
			case <-ctx.Done():
				timer.Stop()
				return 0, false, ctx.Err()
			case <-timer.C:
			}
		} else {
			<-timer.C
		}
	}
	return fence, acquired, err
}

// ReleaseWorkerRoleLease 在优雅排空退出时释放当前持有者的角色级选主租约，加速其余备用节点接管。
func ReleaseWorkerRoleLease(db *gorm.DB, role, holder string, fence int64, now time.Time) error {
	if db == nil || strings.TrimSpace(holder) == "" {
		return nil
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}
	return db.Session(&gorm.Session{NewDB: true}).
		Model(&models.WorkerRoleState{}).
		Where("role = ? AND lease_holder = ? AND lease_fence = ?", strings.ToLower(strings.TrimSpace(role)), holder, fence).
		Updates(map[string]any{
			"lease_holder":     "",
			"lease_expires_at": nil,
			"updated_at":       now,
		}).Error
}

// SafeUint64ToInt64 安全将无符号 schema 版本号收口为 int64，避免 gosec G115。
func SafeUint64ToInt64(v uint64) int64 {
	if v <= math.MaxInt64 {
		return int64(v)
	}
	return math.MaxInt64
}
