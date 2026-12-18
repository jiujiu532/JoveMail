package jobs

import (
	"errors"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/remotepool"

	"gorm.io/gorm"
)

// RunExpiredPoolLeaseReclaim 只收回到期的使用权。仍在读信的库存等交接完成再上架。
func RunExpiredPoolLeaseReclaim(db *gorm.DB, now time.Time) error {
	if db == nil || !db.Migrator().HasTable(&models.RemotePoolAssignment{}) {
		return nil
	}
	svc := remotepool.NewService(db)
	var lastID uint
	var firstErr error
	for {
		var rows []models.RemotePoolAssignment
		q := db.Select("id", "expires_at").Where("id > ? AND status = ? AND expires_at IS NOT NULL", lastID, models.RemoteAssignmentStatusActive)
		if db.Dialector.Name() == "sqlite" {
			// SQLite 文本可能有不同的时区偏移，先粗筛，再由 Go 精确比较到期时刻。
			q = q.Where("julianday(expires_at) <= julianday(?)", now)
		} else {
			q = q.Where("expires_at <= ?", now)
		}
		if err := q.Order("id").Limit(100).Find(&rows).Error; err != nil {
			return err
		}
		if len(rows) == 0 {
			return firstErr
		}
		for _, a := range rows {
			lastID = a.ID
			if a.ExpiresAt == nil || a.ExpiresAt.After(now) {
				continue
			}
			if err := svc.ReclaimAt(a.ID, now); err != nil && !errors.Is(err, remotepool.ErrAssignmentNotFound) && firstErr == nil {
				firstErr = err
			}
		}
	}
}
