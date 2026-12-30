package remotesync

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"

	"jovemail/internal/models"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	// DefaultConnectionSyncLeaseTTL 为单次连接级同步互斥租约默认有效期。
	DefaultConnectionSyncLeaseTTL = 2 * time.Minute
	// DefaultUnknownIsolationTTL 为在途失租后未知结果连接的默认隔离窗口。
	DefaultUnknownIsolationTTL = 5 * time.Minute
)

var (
	// ErrConnectionSyncBusy 表示该连接已被其他作业或单次同步持有有效租约。
	ErrConnectionSyncBusy = errors.New("connection sync is already in progress")
	// ErrConnectionUnknownIsolated 表示该连接上一次在途同步结果未明，隔离窗口内禁止自动重入。
	ErrConnectionUnknownIsolated = errors.New("connection sync outcome is unknown and temporarily isolated")
)

// ConnectionSyncLease 表示已成功获取的连接级同步租约令牌，用于防旧写与安全释放。
type ConnectionSyncLease struct {
	ConnectionID uint
	Holder       string
	JobID        *uint
	AttemptToken string
	Fence        int64
	ExpiresAt    time.Time
}

type connectionSyncLeaseContextKey struct{}

// WithConnectionSyncLease 将已持有的连接同步租约附着到上下文，供 Runner.SyncConnection 复用。
func WithConnectionSyncLease(ctx context.Context, lease ConnectionSyncLease) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, connectionSyncLeaseContextKey{}, lease)
}

// ConnectionSyncLeaseFromContext 从上下文读取已持有的连接同步租约。
func ConnectionSyncLeaseFromContext(ctx context.Context) (ConnectionSyncLease, bool) {
	if ctx == nil {
		return ConnectionSyncLease{}, false
	}
	lease, ok := ctx.Value(connectionSyncLeaseContextKey{}).(ConnectionSyncLease)
	if !ok || lease.ConnectionID == 0 || lease.Holder == "" || lease.AttemptToken == "" || lease.Fence <= 0 {
		return ConnectionSyncLease{}, false
	}
	return lease, true
}

func randomLeaseToken(byteLen int) string {
	buf := make([]byte, byteLen)
	if _, err := rand.Read(buf); err != nil {
		return fmt.Sprintf("fallback-%d", time.Now().UTC().UnixNano())
	}
	return hex.EncodeToString(buf)
}

func isInTx(db *gorm.DB) bool {
	if db == nil {
		return false
	}
	if db.Statement != nil {
		if _, ok := db.Statement.ConnPool.(gorm.TxCommitter); ok {
			return true
		}
	}
	if db.Config != nil {
		if _, ok := db.ConnPool.(gorm.TxCommitter); ok {
			return true
		}
	}
	return false
}

func runInSyncLeaseTx(ctx context.Context, db *gorm.DB, fn func(tx *gorm.DB) error) error {
	if db == nil {
		return errors.New("database is required")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if isInTx(db) {
		return fn(db.WithContext(ctx))
	}
	return db.WithContext(ctx).Transaction(fn)
}

func querySyncLeaseForUpdate(tx *gorm.DB, connectionID uint) (models.RemoteConnectionSyncLease, error) {
	var row models.RemoteConnectionSyncLease
	q := tx.Where("connection_id = ?", connectionID)
	if tx.Dialector != nil && tx.Name() == "postgres" {
		q = q.Clauses(clause.Locking{Strength: "UPDATE"})
	}
	err := q.First(&row).Error
	return row, err
}

func isSyncLeaseRetryableLockErr(err error) bool {
	if err == nil {
		return false
	}
	lower := strings.ToLower(err.Error())
	return strings.Contains(lower, "database is locked") ||
		strings.Contains(lower, "database table is locked") ||
		strings.Contains(lower, "sqlite_busy") ||
		strings.Contains(lower, "deadlock detected")
}

// AcquireConnectionSyncLease 原子抢占连接级同步租约（跨 SQLite / PostgreSQL 16 安全）。
// 当连接处于未过期 unknown_isolated 状态时返回 ErrConnectionUnknownIsolated；
// 当连接被其他 holder/attempt 持有未过期 active 租约时返回 ErrConnectionSyncBusy。
func AcquireConnectionSyncLease(
	ctx context.Context,
	db *gorm.DB,
	connectionID uint,
	holder string,
	jobID *uint,
	attemptToken string,
	ttl time.Duration,
	now time.Time,
) (ConnectionSyncLease, error) {
	if db == nil || connectionID == 0 {
		return ConnectionSyncLease{}, errors.New("invalid connection sync lease parameters")
	}
	holder = strings.TrimSpace(holder)
	if holder == "" {
		holder = "sync-" + randomLeaseToken(8)
	}
	attemptToken = strings.TrimSpace(attemptToken)
	if attemptToken == "" {
		attemptToken = randomLeaseToken(16)
	}
	if ttl <= 0 {
		ttl = DefaultConnectionSyncLeaseTTL
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}
	expiresAt := now.Add(ttl).UTC()

	inTx := isInTx(db)
	maxAttempts := 4
	if inTx {
		maxAttempts = 1
	}

	var acquired ConnectionSyncLease
	var lastErr error
	for attempt := 0; attempt < maxAttempts; attempt++ {
		lastErr = runInSyncLeaseTx(ctx, db, func(tx *gorm.DB) error {
			existing, err := querySyncLeaseForUpdate(tx, connectionID)
			if errors.Is(err, gorm.ErrRecordNotFound) {
				row := models.RemoteConnectionSyncLease{
					ConnectionID:   connectionID,
					Holder:         holder,
					JobID:          jobID,
					AttemptToken:   attemptToken,
					Fence:          1,
					State:          models.RemoteSyncLeaseActive,
					LeaseExpiresAt: expiresAt,
					UpdatedAt:      now,
				}
				res := tx.Clauses(clause.OnConflict{
					Columns:   []clause.Column{{Name: "connection_id"}},
					DoNothing: true,
				}).Create(&row)
				if res.Error != nil {
					return res.Error
				}
				if res.RowsAffected == 1 {
					acquired = ConnectionSyncLease{
						ConnectionID: connectionID,
						Holder:       holder,
						JobID:        jobID,
						AttemptToken: attemptToken,
						Fence:        1,
						ExpiresAt:    expiresAt,
					}
					return nil
				}
				// 并发首次插入被他人抢先，重新读取当前租约状态判定。
				existing, err = querySyncLeaseForUpdate(tx, connectionID)
				if err != nil {
					return err
				}
			} else if err != nil {
				return err
			}

			unexpired := existing.LeaseExpiresAt.UTC().After(now)
			if existing.State == models.RemoteSyncLeaseUnknownIsolated && unexpired {
				return ErrConnectionUnknownIsolated
			}
			if existing.State == models.RemoteSyncLeaseActive && unexpired {
				if existing.Holder == holder && existing.AttemptToken == attemptToken {
					res := tx.Model(&models.RemoteConnectionSyncLease{}).
						Where("connection_id = ? AND fence = ? AND state = ?", connectionID, existing.Fence, models.RemoteSyncLeaseActive).
						Updates(map[string]any{
							"lease_expires_at": expiresAt,
							"updated_at":       now,
						})
					if res.Error != nil {
						return res.Error
					}
					if res.RowsAffected != 1 {
						return ErrConnectionSyncBusy
					}
					acquired = ConnectionSyncLease{
						ConnectionID: connectionID,
						Holder:       holder,
						JobID:        existing.JobID,
						AttemptToken: attemptToken,
						Fence:        existing.Fence,
						ExpiresAt:    expiresAt,
					}
					return nil
				}
				return ErrConnectionSyncBusy
			}

			// 租约已过期（active 或 unknown_isolated），按 fence 原子 CAS 接管。
			nextFence := existing.Fence + 1
			res := tx.Model(&models.RemoteConnectionSyncLease{}).
				Where("connection_id = ? AND fence = ?", connectionID, existing.Fence).
				Updates(map[string]any{
					"holder":           holder,
					"job_id":           jobID,
					"attempt_token":    attemptToken,
					"fence":            nextFence,
					"state":            models.RemoteSyncLeaseActive,
					"lease_expires_at": expiresAt,
					"updated_at":       now,
				})
			if res.Error != nil {
				return res.Error
			}
			if res.RowsAffected != 1 {
				return ErrConnectionSyncBusy
			}
			acquired = ConnectionSyncLease{
				ConnectionID: connectionID,
				Holder:       holder,
				JobID:        jobID,
				AttemptToken: attemptToken,
				Fence:        nextFence,
				ExpiresAt:    expiresAt,
			}
			return nil
		})
		if lastErr == nil || errors.Is(lastErr, ErrConnectionSyncBusy) || errors.Is(lastErr, ErrConnectionUnknownIsolated) {
			break
		}
		if inTx || !isSyncLeaseRetryableLockErr(lastErr) {
			break
		}
		time.Sleep(time.Duration(attempt+1) * 10 * time.Millisecond)
	}
	if lastErr != nil {
		return ConnectionSyncLease{}, lastErr
	}
	return acquired, nil
}

// ReleaseConnectionSyncLease 仅在持有者、尝试令牌、fence 与 active 状态均匹配时释放租约，
// 防止迟到的旧执行者误删新租约或解除 unknown_isolated 隔离。
func ReleaseConnectionSyncLease(
	ctx context.Context,
	db *gorm.DB,
	connectionID uint,
	holder, attemptToken string,
	fence int64,
) error {
	if db == nil || connectionID == 0 || strings.TrimSpace(holder) == "" || strings.TrimSpace(attemptToken) == "" || fence <= 0 {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	return db.WithContext(ctx).
		Where("connection_id = ? AND holder = ? AND attempt_token = ? AND fence = ? AND state = ?",
			connectionID, holder, attemptToken, fence, models.RemoteSyncLeaseActive).
		Delete(&models.RemoteConnectionSyncLease{}).Error
}

// IsolateUnknownConnectionSyncLease 在在途项失租转 unknown 时对连接写入 unknown_isolated 隔离租约，
// 阻止隔离窗口内的自动重入并推进 fence 使迟到旧执行者无法释放或覆盖。
func IsolateUnknownConnectionSyncLease(
	ctx context.Context,
	db *gorm.DB,
	connectionID uint,
	jobID *uint,
	attemptToken string,
	isolationTTL time.Duration,
	now time.Time,
) error {
	if db == nil || connectionID == 0 {
		return errors.New("invalid connection sync isolation parameters")
	}
	if isolationTTL <= 0 {
		isolationTTL = DefaultUnknownIsolationTTL
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}
	expiresAt := now.Add(isolationTTL).UTC()
	attemptToken = strings.TrimSpace(attemptToken)
	if attemptToken == "" {
		attemptToken = "isolated-" + randomLeaseToken(8)
	}

	inTx := isInTx(db)
	maxAttempts := 4
	if inTx {
		maxAttempts = 1
	}

	var lastErr error
	for attempt := 0; attempt < maxAttempts; attempt++ {
		lastErr = runInSyncLeaseTx(ctx, db, func(tx *gorm.DB) error {
			row := models.RemoteConnectionSyncLease{
				ConnectionID:   connectionID,
				Holder:         "recovery-isolation",
				JobID:          jobID,
				AttemptToken:   attemptToken,
				Fence:          1,
				State:          models.RemoteSyncLeaseUnknownIsolated,
				LeaseExpiresAt: expiresAt,
				UpdatedAt:      now,
			}
			res := tx.Clauses(clause.OnConflict{
				Columns:   []clause.Column{{Name: "connection_id"}},
				DoNothing: true,
			}).Create(&row)
			if res.Error != nil {
				return res.Error
			}
			if res.RowsAffected == 1 {
				return nil
			}

			existing, err := querySyncLeaseForUpdate(tx, connectionID)
			if err != nil {
				return err
			}
			effectiveExpires := expiresAt
			if existing.State == models.RemoteSyncLeaseUnknownIsolated && existing.LeaseExpiresAt.UTC().After(effectiveExpires) {
				effectiveExpires = existing.LeaseExpiresAt.UTC()
			}
			upd := tx.Model(&models.RemoteConnectionSyncLease{}).
				Where("connection_id = ? AND fence = ?", connectionID, existing.Fence).
				Updates(map[string]any{
					"holder":           "recovery-isolation",
					"job_id":           jobID,
					"attempt_token":    attemptToken,
					"fence":            existing.Fence + 1,
					"state":            models.RemoteSyncLeaseUnknownIsolated,
					"lease_expires_at": effectiveExpires,
					"updated_at":       now,
				})
			if upd.Error != nil {
				return upd.Error
			}
			if upd.RowsAffected != 1 {
				return ErrConnectionSyncBusy
			}
			return nil
		})
		if lastErr == nil {
			return nil
		}
		if inTx || (!errors.Is(lastErr, ErrConnectionSyncBusy) && !isSyncLeaseRetryableLockErr(lastErr)) {
			return lastErr
		}
		time.Sleep(time.Duration(attempt+1) * 10 * time.Millisecond)
	}
	return lastErr
}
