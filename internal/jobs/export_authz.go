package jobs

import (
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/models"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	defaultExportRetentionHours = 24
	minExportRetentionHours     = 1
	maxExportRetentionHours     = 168
)

// FormatExportTaskRef 生成导出任务的稳定统一任务引用（app_export_<id> / admin_export_<id>）。
func FormatExportTaskRef(scope string, jobID uint) string {
	return scope + "_export_" + strconv.FormatUint(uint64(jobID), 10)
}

// EffectiveExportRetentionHours 读取当前生效的后台导出成品保留小时数（范围 1..168，默认 24）。
func EffectiveExportRetentionHours(tx *gorm.DB) int {
	if tx == nil || !tx.Migrator().HasTable(&models.SystemQuotaSettings{}) {
		return defaultExportRetentionHours
	}
	var settings models.SystemQuotaSettings
	if err := tx.Order("id ASC").First(&settings).Error; err != nil {
		return defaultExportRetentionHours
	}
	if settings.ExportRetentionHours < minExportRetentionHours || settings.ExportRetentionHours > maxExportRetentionHours {
		return defaultExportRetentionHours
	}
	return settings.ExportRetentionHours
}

// LoadPermissionRevocationGenTx 读取指定账号在某项管理权限上的当前撤权代次（无记录视为 0）。
func LoadPermissionRevocationGenTx(tx *gorm.DB, userID uint, permission string) (int64, error) {
	if tx == nil || userID == 0 || strings.TrimSpace(permission) == "" {
		return 0, nil
	}
	var row models.UserPermissionRevocation
	err := tx.Where("user_id = ? AND permission = ?", userID, permission).First(&row).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	return row.RevocationGen, nil
}

// RevokeAdminExportsForRemovedPermsTx 在调用方已锁定 users 行的同一事务中，严格按
// users -> user_permission_revocations -> export_jobs -> export_objects 顺序：
// 1) 为每项被撤销的管理权限递增 revocation_gen（即使立刻重授也不复活旧导出任务）；
// 2) 停止受影响的未完成管理导出并将已发布成品标为 revoked；
// 3) 解除受影响快照/成品对象引用并标为 pending_delete 等待异步回收。
// 返回所有状态变更的导出任务 ID，供调用方在事务提交后推送轻量任务失效事件。
func RevokeAdminExportsForRemovedPermsTx(tx *gorm.DB, userID uint, removedPerms []string, now time.Time) ([]uint, error) {
	if tx == nil || userID == 0 || len(removedPerms) == 0 {
		return nil, nil
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}

	// 去重并排序，保证多权限同时撤销时跨事务锁定顺序一致，避免 PG 死锁。
	unique := make([]string, 0, len(removedPerms))
	revokesExports := false
	for _, raw := range removedPerms {
		perm := strings.TrimSpace(raw)
		if !models.ValidAdminPermission(perm) {
			continue
		}
		if slices.Contains(unique, perm) {
			continue
		}
		unique = append(unique, perm)
		if perm == models.AdminExports {
			revokesExports = true
		}
	}
	if len(unique) == 0 {
		return nil, nil
	}
	slices.Sort(unique)

	if tx.Migrator().HasTable(&models.UserPermissionRevocation{}) {
		for _, perm := range unique {
			row := models.UserPermissionRevocation{
				UserID:        userID,
				Permission:    perm,
				RevocationGen: 1,
				RevokedAt:     now,
				UpdatedAt:     now,
			}
			if err := tx.Clauses(clause.OnConflict{
				Columns: []clause.Column{{Name: "user_id"}, {Name: "permission"}},
				DoUpdates: clause.Assignments(map[string]any{
					"revocation_gen": gorm.Expr("user_permission_revocations.revocation_gen + 1"),
					"revoked_at":     now,
					"updated_at":     now,
				}),
			}).Create(&row).Error; err != nil {
				return nil, fmt.Errorf("increment permission revocation gen: %w", err)
			}
		}
	}

	if !tx.Migrator().HasTable(&models.ExportJob{}) {
		return nil, nil
	}

	// 查找当前仍需停止（未终态）或仍可下载（completed + file_status=ready）的受影响管理导出。
	jobQuery := tx.Model(&models.ExportJob{}).
		Where("scope = ? AND initiator_id = ?", models.ExportScopeAdmin, userID).
		Where("(status IN ? OR (status = ? AND file_status = ?))",
			[]string{
				models.ExportStatusQueued,
				models.ExportStatusWaitingWorker,
				models.ExportStatusClaimed,
				models.ExportStatusRunning,
			},
			models.ExportStatusCompleted,
			models.ExportFileStatusReady,
		)
	if !revokesExports {
		jobQuery = jobQuery.Where("required_module IN ?", unique)
	}
	if isPostgresTx(tx) {
		jobQuery = jobQuery.Clauses(clause.Locking{Strength: "UPDATE"})
	}
	var affected []models.ExportJob
	if err := jobQuery.Order("id ASC").Find(&affected).Error; err != nil {
		return nil, fmt.Errorf("query affected admin export jobs: %w", err)
	}
	if len(affected) == 0 {
		return nil, nil
	}

	activeIDs := make([]uint, 0, len(affected))
	completedIDs := make([]uint, 0, len(affected))
	allIDs := make([]uint, 0, len(affected))
	objIDSet := make(map[uint]struct{}, len(affected)*2)

	for _, job := range affected {
		allIDs = append(allIDs, job.ID)
		if job.Status == models.ExportStatusCompleted {
			completedIDs = append(completedIDs, job.ID)
		} else {
			activeIDs = append(activeIDs, job.ID)
		}
		if job.SnapshotObjectID != nil && *job.SnapshotObjectID > 0 {
			objIDSet[*job.SnapshotObjectID] = struct{}{}
		}
		if job.ArtifactObjectID != nil && *job.ArtifactObjectID > 0 {
			objIDSet[*job.ArtifactObjectID] = struct{}{}
		}
	}

	if len(activeIDs) > 0 {
		if err := tx.Model(&models.ExportJob{}).
			Where("id IN ?", activeIDs).
			Updates(map[string]any{
				"status":           models.ExportStatusStopped,
				"stop_requested":   true,
				"reason_code":      models.ExportReasonPermissionRevoked,
				"file_status":      models.ExportFileStatusRevoked,
				"finished_at":      now,
				"lease_owner":      "",
				"lease_expires_at": nil,
				"revision":         gorm.Expr("revision + 1"),
				"updated_at":       now,
			}).Error; err != nil {
			return nil, fmt.Errorf("stop revoked admin export jobs: %w", err)
		}
	}

	if len(completedIDs) > 0 {
		if err := tx.Model(&models.ExportJob{}).
			Where("id IN ?", completedIDs).
			Updates(map[string]any{
				"file_status": models.ExportFileStatusRevoked,
				"reason_code": models.ExportReasonPermissionRevoked,
				"revision":    gorm.Expr("revision + 1"),
				"updated_at":  now,
			}).Error; err != nil {
			return nil, fmt.Errorf("revoke completed admin export files: %w", err)
		}
	}

	if tx.Migrator().HasTable(&models.ExportJobScopeTarget{}) {
		if err := tx.Where("job_id IN ?", allIDs).Delete(&models.ExportJobScopeTarget{}).Error; err != nil {
			return nil, fmt.Errorf("delete revoked export scope targets: %w", err)
		}
	}

	if len(objIDSet) > 0 && tx.Migrator().HasTable(&models.ExportObject{}) {
		objIDs := make([]uint, 0, len(objIDSet))
		for id := range objIDSet {
			objIDs = append(objIDs, id)
		}
		slices.Sort(objIDs)
		if err := tx.Model(&models.ExportObject{}).
			Where("id IN ? AND state <> ?", objIDs, models.ExportObjectStateDeleted).
			Updates(map[string]any{
				"state":        models.ExportObjectStatePendingDelete,
				"delete_after": now,
				"updated_at":   now,
			}).Error; err != nil {
			return nil, fmt.Errorf("mark revoked export objects pending_delete: %w", err)
		}
	}

	return allIDs, nil
}

// VerifyExportJobAuthzTx 持续核验导出任务当前是否仍能证明全部行列授权：
// 严格遵循 users -> user_permission_revocations -> export_job_scope_targets / batch_tasks 锁定与读取顺序。
// 返回 (true, "", nil) 表示全部授权有效；返回 (false, reasonCode, nil) 表示必须整份拒绝（绝不静默缩行）。
func VerifyExportJobAuthzTx(tx *gorm.DB, job *models.ExportJob, lockUser bool) (bool, string, error) {
	if tx == nil || job == nil {
		return false, models.ExportReasonPermissionRevoked, errors.New("nil tx or export job")
	}
	userQuery := tx.Model(&models.User{})
	if lockUser && isPostgresTx(tx) {
		userQuery = userQuery.Clauses(clause.Locking{Strength: "UPDATE"})
	}
	var user models.User
	err := userQuery.First(&user, "id = ?", job.InitiatorID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return false, models.ExportReasonPermissionRevoked, nil
	}
	if err != nil {
		return false, "", err
	}
	if !user.Enabled {
		return false, models.ExportReasonPermissionRevoked, nil
	}

	switch job.Scope {
	case models.ExportScopeAdmin:
		if user.Role != models.UserRoleAdmin {
			return false, models.ExportReasonPermissionRevoked, nil
		}
		if job.InitiatorWasRoot {
			if !user.IsSiteRoot() {
				return false, models.ExportReasonPermissionRevoked, nil
			}
		} else {
			if !user.IsSiteRoot() {
				if !user.HasAdminPermission(models.AdminExports) {
					return false, models.ExportReasonPermissionRevoked, nil
				}
				if job.RequiredModule == "" || !user.HasAdminPermission(job.RequiredModule) {
					return false, models.ExportReasonPermissionRevoked, nil
				}
			}
			exportsGen, err := LoadPermissionRevocationGenTx(tx, user.ID, models.AdminExports)
			if err != nil {
				return false, "", err
			}
			if exportsGen != job.AcceptedExportsRevocationGen {
				return false, models.ExportReasonPermissionRevoked, nil
			}
			if job.RequiredModule != "" {
				modGen, err := LoadPermissionRevocationGenTx(tx, user.ID, job.RequiredModule)
				if err != nil {
					return false, "", err
				}
				if modGen != job.AcceptedModuleRevocationGen {
					return false, models.ExportReasonPermissionRevoked, nil
				}
			}
		}

		// 非 Root 管理员导出 admin_users 时，必须证明所有目标用户均未被提升为管理员或站长；
		// 已删除的普通用户不算越权（仍返回 T0 快照），但任一目标升为管理员/Root 须整份拒绝。
		if job.AuthScopeKind == models.ExportAuthScopeNonRootUsers && !user.IsSiteRoot() {
			var escalated int64
			if err := tx.Table("export_job_scope_targets AS t").
				Joins("JOIN users AS u ON u.id = t.target_id").
				Where("t.job_id = ? AND (u.role <> ? OR u.is_root = ?)", job.ID, models.UserRoleUser, true).
				Count(&escalated).Error; err != nil {
				return false, "", err
			}
			if escalated > 0 {
				return false, models.ExportReasonScopeRevoked, nil
			}
		}

	case models.ExportScopeApp:
		if job.AuthScopeKind == models.ExportAuthScopeBatchTask {
			if job.ParentResourceType != models.ExportParentBatchTask || job.ParentResourceID == nil || *job.ParentResourceID == 0 {
				return false, models.ExportReasonParentDeleted, nil
			}
			var count int64
			if err := tx.Model(&models.BatchTask{}).
				Where("id = ? AND owner_id = ?", *job.ParentResourceID, job.InitiatorID).
				Count(&count).Error; err != nil {
				return false, "", err
			}
			if count != 1 {
				return false, models.ExportReasonParentDeleted, nil
			}
		}

	default:
		return false, models.ExportReasonPermissionRevoked, nil
	}

	return true, "", nil
}

func isPostgresTx(tx *gorm.DB) bool {
	return tx != nil && tx.Dialector != nil && strings.EqualFold(tx.Name(), "postgres")
}
