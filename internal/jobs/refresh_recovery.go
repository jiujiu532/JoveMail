package jobs

import (
	"context"
	"errors"
	"strings"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/remotesync"

	"gorm.io/gorm"
)

const (
	// ReasonCodeLegacyMissingTargetList 表示旧版缺少持久目标清单的刷新作业无法安全续跑。
	ReasonCodeLegacyMissingTargetList = "legacy_missing_target_list"
	// ReasonCodeInterruptedByRestart 表示导入任务因服务进程重启中断，不持久化待导入凭据，需重交新任务。
	ReasonCodeInterruptedByRestart = "interrupted_by_restart"
	// ReasonCodeStoppedByUser 表示作业因用户显式请求停止而结束。
	ReasonCodeStoppedByUser = "stopped_by_user"
	// ReasonCodeCompletedWithUnknown 表示持久化刷新已处理完所有可确定项，但包含在途失租后结果未明的项。
	ReasonCodeCompletedWithUnknown = "completed_with_unknown"

	refreshUnknownPublicError = "refresh outcome unknown after worker lease expired"
	refreshSkippedPublicError = "connection no longer eligible for refresh"

	refreshRecoveryBatchSize = 500
)

// CloseInterruptedRefreshes 仅由服务端启动时调用；独立入站 Worker 不接管远端作业。
// 严格收窄为仅处理 has_persisted_items = false 的遗留刷新任务，严禁按启动时间误收尾
// has_persisted_items = true 的持久化活任务（持久化任务统一由租约到期分类恢复处置）。
func CloseInterruptedRefreshes(db *gorm.DB, startedAt time.Time) error {
	if db == nil || !db.Migrator().HasTable(&models.RemoteRefreshJob{}) {
		return nil
	}
	return db.Model(&models.RemoteRefreshJob{}).
		Where("has_persisted_items = ? AND status IN ? AND finished_at IS NULL AND created_at < ?",
			false, []string{"pending", "running"}, startedAt).
		Updates(map[string]any{
			"status":      gorm.Expr("CASE WHEN stop_requested THEN 'stopped' ELSE 'failed' END"),
			"reason_code": ReasonCodeLegacyMissingTargetList,
			"revision":    gorm.Expr("revision + 1"),
			"finished_at": startedAt,
		}).Error
}

// CloseInterruptedImports 仅由服务端启动时调用；独立入站 Worker 不接管远端导入作业。
// 进程重启后残留的孤儿运行中任务无法恢复内存凭据清单，需收敛为终态并释放用户并发锁。
func CloseInterruptedImports(db *gorm.DB, startedAt time.Time) error {
	if db == nil || !db.Migrator().HasTable(&models.RemoteImportJob{}) {
		return nil
	}
	return db.Model(&models.RemoteImportJob{}).
		Where("status IN ? AND finished_at IS NULL AND created_at < ?", []string{"pending", "running"}, startedAt).
		Updates(map[string]any{
			"status":      gorm.Expr("CASE WHEN stop_requested THEN 'stopped' ELSE 'failed' END"),
			"reason_code": ReasonCodeInterruptedByRestart,
			"revision":    gorm.Expr("revision + 1"),
			"finished_at": startedAt,
		}).Error
}

func isRetryableSQLiteLockErr(err error) bool {
	if err == nil {
		return false
	}
	lower := strings.ToLower(err.Error())
	return strings.Contains(lower, "database is locked") ||
		strings.Contains(lower, "database table is locked") ||
		strings.Contains(lower, "sqlite_busy") ||
		strings.Contains(lower, "deadlock detected")
}

func normalizeRefreshRequeueStatus(status string) string {
	if strings.EqualFold(strings.TrimSpace(status), "waiting_worker") {
		return "waiting_worker"
	}
	return "queued"
}

// RecoverExpiredRefreshJobs 扫描并分类恢复租约已过期的运行中刷新作业，有合格未开始项时回队为 queued。
// 多个恢复者并发执行时，通过 lease_fence 条件 CAS 竞争唯一处置权，确保同一失租事件只处置一次。
func RecoverExpiredRefreshJobs(ctx context.Context, db *gorm.DB, now time.Time, unknownIsolationTTL time.Duration) (int, error) {
	return RecoverExpiredRefreshJobsWithRequeueStatus(ctx, db, now, unknownIsolationTTL, "queued")
}

// RecoverExpiredRefreshJobsWithRequeueStatus 扫描并分类恢复租约已过期的运行中刷新作业；
// 当仍有合格 not_started 项时，按 requeueStatus（queued 或 waiting_worker）回队等待领取。
// 本函数仅处置 remote_refresh_jobs，绝不触碰 export_jobs 或其他任务表。
func RecoverExpiredRefreshJobsWithRequeueStatus(
	ctx context.Context,
	db *gorm.DB,
	now time.Time,
	unknownIsolationTTL time.Duration,
	requeueStatus string,
) (int, error) {
	if db == nil || !db.Migrator().HasTable(&models.RemoteRefreshJob{}) {
		return 0, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}
	if unknownIsolationTTL <= 0 {
		unknownIsolationTTL = remotesync.DefaultUnknownIsolationTTL
	}
	targetRequeueStatus := normalizeRefreshRequeueStatus(requeueStatus)

	isPostgres := db.Dialector != nil && db.Name() == "postgres"
	hasItemsTable := db.Migrator().HasTable(&models.RemoteRefreshJobItem{})
	hasLogsTable := db.Migrator().HasTable(&models.RemoteRefreshLog{})
	hasConnsTable := db.Migrator().HasTable(&models.RemoteConnection{})
	hasLeaseTable := db.Migrator().HasTable(&models.RemoteConnectionSyncLease{})

	// PG 用 TIMESTAMPTZ 原生过滤；SQLite 先按非空拉取候选再用 Go 绝对 UTC 时间精确过滤，避免混合时区字符串比较偏差。
	var candidates []models.RemoteRefreshJob
	query := db.WithContext(ctx).
		Where("status = ? AND lease_expires_at IS NOT NULL", "running").
		Order("id asc")
	if isPostgres {
		query = query.Where("lease_expires_at <= ?", now)
	}
	if err := query.Find(&candidates).Error; err != nil {
		return 0, err
	}

	recovered := 0
	for _, candidate := range candidates {
		if ctx.Err() != nil {
			return recovered, ctx.Err()
		}
		if candidate.LeaseExpiresAt == nil || candidate.LeaseExpiresAt.UTC().After(now) {
			continue
		}
		won, err := recoverOneExpiredRefreshJob(
			ctx,
			db,
			candidate,
			now,
			unknownIsolationTTL,
			targetRequeueStatus,
			isPostgres,
			hasItemsTable,
			hasLogsTable,
			hasConnsTable,
			hasLeaseTable,
		)
		if err != nil {
			return recovered, err
		}
		if won {
			recovered++
		}
	}
	return recovered, nil
}

func recoverOneExpiredRefreshJob(
	ctx context.Context,
	db *gorm.DB,
	candidate models.RemoteRefreshJob,
	now time.Time,
	unknownIsolationTTL time.Duration,
	requeueStatus string,
	isPostgres bool,
	hasItemsTable bool,
	hasLogsTable bool,
	hasConnsTable bool,
	hasLeaseTable bool,
) (bool, error) {
	var won bool
	var lastErr error
	for attempt := 0; attempt < 6; attempt++ {
		won = false
		lastErr = db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
			// 双恢复者原子竞争 CAS：推进 lease_fence、清空旧持有者并递增 revision。
			// PG 原生校验 lease_expires_at <= now；SQLite 额外核对原过期时间戳未被续租者改写，
			// 且外层已按绝对 UTC 确认 candidate.LeaseExpiresAt <= now。
			cas := tx.Model(&models.RemoteRefreshJob{}).
				Where("id = ? AND status = ? AND lease_fence = ?", candidate.ID, "running", candidate.LeaseFence)
			if isPostgres {
				cas = cas.Where("lease_expires_at IS NOT NULL AND lease_expires_at <= ?", now)
			} else {
				cas = cas.Where("lease_expires_at = ?", *candidate.LeaseExpiresAt)
			}
			res := cas.Updates(map[string]any{
				"lease_fence":      gorm.Expr("lease_fence + 1"),
				"lease_owner":      "",
				"lease_expires_at": nil,
				"revision":         gorm.Expr("revision + 1"),
				"updated_at":       now,
			})
			if res.Error != nil {
				return res.Error
			}
			if res.RowsAffected != 1 {
				return nil
			}
			won = true

			var job models.RemoteRefreshJob
			if err := tx.Where("id = ?", candidate.ID).First(&job).Error; err != nil {
				return err
			}

			// 旧任务（无持久目标清单）直接收尾为 stopped/failed，注明遗留缺清单原因。
			if !job.HasPersistedItems || !hasItemsTable {
				finalStatus := "failed"
				if job.StopRequested {
					finalStatus = "stopped"
				}
				return tx.Model(&models.RemoteRefreshJob{}).
					Where("id = ?", job.ID).
					Updates(map[string]any{
						"status":       finalStatus,
						"reason_code":  ReasonCodeLegacyMissingTargetList,
						"finished_at":  now,
						"available_at": nil,
						"updated_at":   now,
					}).Error
			}

			// 1. 将所有在途 running 项转 unknown 并对连接写 unknown_isolated 隔离租约，绝不自动重跑或算入 failed。
			var runningItems []models.RemoteRefreshJobItem
			if err := tx.Where("job_id = ? AND state = ?", job.ID, models.RemoteRefreshItemRunning).
				Order("ordinal asc").
				Find(&runningItems).Error; err != nil {
				return err
			}
			newlyUnknown := 0
			for _, item := range runningItems {
				upd := tx.Model(&models.RemoteRefreshJobItem{}).
					Where("id = ? AND state = ?", item.ID, models.RemoteRefreshItemRunning).
					Updates(map[string]any{
						"state":        models.RemoteRefreshItemUnknown,
						"public_error": refreshUnknownPublicError,
						"finished_at":  now,
						"updated_at":   now,
					})
				if upd.Error != nil {
					return upd.Error
				}
				if upd.RowsAffected != 1 {
					continue
				}
				newlyUnknown++
				if hasLeaseTable {
					jobIDCopy := job.ID
					if err := remotesync.IsolateUnknownConnectionSyncLease(
						ctx,
						tx,
						item.ConnectionID,
						&jobIDCopy,
						item.AttemptToken,
						unknownIsolationTTL,
						now,
					); err != nil {
						return err
					}
				}
			}

			totalUnknown := job.Unknown + newlyUnknown

			// 2. 若已提交停止请求：将剩余未开始项全部置 canceled 并直接终态 stopped，绝不再回队领取。
			if job.StopRequested {
				if err := tx.Model(&models.RemoteRefreshJobItem{}).
					Where("job_id = ? AND state = ?", job.ID, models.RemoteRefreshItemNotStarted).
					Updates(map[string]any{
						"state":       models.RemoteRefreshItemCanceled,
						"finished_at": now,
						"updated_at":  now,
					}).Error; err != nil {
					return err
				}
				return tx.Model(&models.RemoteRefreshJob{}).
					Where("id = ?", job.ID).
					Updates(map[string]any{
						"status":       "stopped",
						"reason_code":  ReasonCodeStoppedByUser,
						"unknown":      totalUnknown,
						"finished_at":  now,
						"available_at": nil,
						"updated_at":   now,
					}).Error
			}

			// 3. 未停止：复核剩余 not_started 项的实时连接资格（本人 + 同厂商 + self_bound）。
			var pendingItems []models.RemoteRefreshJobItem
			if err := tx.Where("job_id = ? AND state = ?", job.ID, models.RemoteRefreshItemNotStarted).
				Order("ordinal asc").
				Find(&pendingItems).Error; err != nil {
				return err
			}

			eligibleRemaining := 0
			newlySkipped := 0
			if len(pendingItems) > 0 {
				eligibleConnIDs, err := loadEligibleRefreshConnectionIDs(tx, job.OwnerID, job.Family, pendingItems, hasConnsTable)
				if err != nil {
					return err
				}
				for _, item := range pendingItems {
					if eligibleConnIDs[item.ConnectionID] {
						eligibleRemaining++
						continue
					}
					var logID *uint
					if hasLogsTable {
						logRow := models.RemoteRefreshLog{
							JobID:        job.ID,
							OwnerID:      job.OwnerID,
							ConnectionID: item.ConnectionID,
							Address:      item.Address,
							Status:       "skipped",
							Error:        refreshSkippedPublicError,
							CreatedAt:    now,
						}
						if err := tx.Create(&logRow).Error; err != nil {
							return err
						}
						logID = &logRow.ID
					}
					upd := tx.Model(&models.RemoteRefreshJobItem{}).
						Where("id = ? AND state = ?", item.ID, models.RemoteRefreshItemNotStarted).
						Updates(map[string]any{
							"state":        models.RemoteRefreshItemSkipped,
							"log_id":       logID,
							"public_error": refreshSkippedPublicError,
							"finished_at":  now,
							"updated_at":   now,
						})
					if upd.Error != nil {
						return upd.Error
					}
					if upd.RowsAffected == 1 {
						newlySkipped++
					}
				}
			}

			totalSkipped := job.Skipped + newlySkipped
			if eligibleRemaining > 0 {
				// 仍有合格未开始项：回队等待下次领取，保留原 job.ID、started_at 与已有终态计数。
				return tx.Model(&models.RemoteRefreshJob{}).
					Where("id = ?", job.ID).
					Updates(map[string]any{
						"status":       requeueStatus,
						"available_at": now,
						"unknown":      totalUnknown,
						"skipped":      totalSkipped,
						"updated_at":   now,
					}).Error
			}

			// 无合格剩余项：直接终态收尾；有 unknown 时注明 completed_with_unknown，绝不混算入 failed。
			reasonCode := ""
			if totalUnknown > 0 {
				reasonCode = ReasonCodeCompletedWithUnknown
			}
			return tx.Model(&models.RemoteRefreshJob{}).
				Where("id = ?", job.ID).
				Updates(map[string]any{
					"status":       "completed",
					"reason_code":  reasonCode,
					"unknown":      totalUnknown,
					"skipped":      totalSkipped,
					"finished_at":  now,
					"available_at": nil,
					"updated_at":   now,
				}).Error
		})
		if lastErr == nil {
			return won, nil
		}
		if !isRetryableSQLiteLockErr(lastErr) {
			return false, lastErr
		}
		if errors.Is(ctx.Err(), context.Canceled) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return false, ctx.Err()
		}
		time.Sleep(time.Duration(attempt+1) * 15 * time.Millisecond)
	}
	return false, lastErr
}

// loadEligibleRefreshConnectionIDs 分批复核目标连接当前是否仍满足：本人、同厂商且 self_bound。
func loadEligibleRefreshConnectionIDs(
	tx *gorm.DB,
	ownerID uint,
	family string,
	items []models.RemoteRefreshJobItem,
	hasConnsTable bool,
) (map[uint]bool, error) {
	eligible := make(map[uint]bool, len(items))
	if !hasConnsTable || len(items) == 0 {
		return eligible, nil
	}
	kinds := models.ProviderKindsForFamily(family)
	if len(kinds) == 0 {
		return eligible, nil
	}
	for start := 0; start < len(items); start += refreshRecoveryBatchSize {
		end := start + refreshRecoveryBatchSize
		if end > len(items) {
			end = len(items)
		}
		ids := make([]uint, 0, end-start)
		for _, item := range items[start:end] {
			ids = append(ids, item.ConnectionID)
		}
		var matchedIDs []uint
		if err := tx.Model(&models.RemoteConnection{}).
			Where("id IN ? AND owner_id = ? AND provider_kind IN ?", ids, ownerID, kinds).
			Where("access_mode = ? OR access_mode = '' OR access_mode IS NULL", models.RemoteAccessModeSelfBound).
			Pluck("id", &matchedIDs).Error; err != nil {
			return nil, err
		}
		for _, id := range matchedIDs {
			eligible[id] = true
		}
	}
	return eligible, nil
}
