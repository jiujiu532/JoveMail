package jobs

import (
	"errors"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/remotepool"

	"gorm.io/gorm"
)

// RunExpiredPoolLeaseReclaim 收回已到期的号池租约：assignment 非 active，库存回 available。
// expires_at 为空的租约不过期。由 RunCleanupWithConfigAndStore 在 live-claim 清理之后调用。
func RunExpiredPoolLeaseReclaim(db *gorm.DB, now time.Time) error {
	if db == nil || !db.Migrator().HasTable(&models.RemotePoolAssignment{}) {
		return nil
	}
	var ids []uint
	if err := db.Model(&models.RemotePoolAssignment{}).
		Where("status = ? AND expires_at IS NOT NULL AND expires_at <= ?", models.RemoteAssignmentStatusActive, now).
		Pluck("id", &ids).Error; err != nil {
		return err
	}
	svc := remotepool.NewService(db)
	for _, id := range ids {
		if err := svc.Reclaim(id); err != nil {
			if errors.Is(err, remotepool.ErrAssignmentNotFound) {
				continue
			}
			return err
		}
	}
	return nil
}
