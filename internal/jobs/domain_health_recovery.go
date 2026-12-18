package jobs

import (
	"time"

	"jovemail/internal/models"

	"gorm.io/gorm"
)

// 当前站点只有一个巡检调度进程。重复初始化或延后重试时仍使用同一启动边界，
// 避免把本进程刚发起的巡检判成中断。独立入站 worker 不负责巡检恢复。
var domainHealthProcessStart = time.Now()

// 仅结束上次进程遗留的运行记录，保留已提交的计数和逐域明细。
// 部分结果可能已通知或改变供给状态，不能自动重放原任务。
func recoverInterruptedDomainChecks(db *gorm.DB, startedAt time.Time) (int64, error) {
	result := db.Model(&models.DomainCheckRun{}).
		Where("status = ? AND started_at < ?", DomainCheckStatusRunning, startedAt).
		Updates(map[string]any{
			"status":        DomainCheckStatusFailed,
			"finished_at":   startedAt,
			"error_message": "domain check interrupted by service restart",
		})
	return result.RowsAffected, result.Error
}
