package jobs

import (
	"time"

	"jovemail/internal/models"

	"gorm.io/gorm"
)

// CloseInterruptedRefreshes 仅由服务端启动时调用；独立入站 Worker 不接管远端作业。
// 已提交的同步结果不可逆，缺少持久目标清单时不能自动重发或标记为成功。
func CloseInterruptedRefreshes(db *gorm.DB, startedAt time.Time) error {
	return db.Model(&models.RemoteRefreshJob{}).
		Where("status IN ? AND finished_at IS NULL AND created_at < ?", []string{"pending", "running"}, startedAt).
		Updates(map[string]any{
			"status":      gorm.Expr("CASE WHEN stop_requested THEN 'stopped' ELSE 'failed' END"),
			"finished_at": startedAt,
		}).Error
}
