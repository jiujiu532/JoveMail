package httpapi

import (
	"encoding/json"
	"log/slog"
	"net/http"
	"strings"
	"time"

	appdb "jovemail/internal/db"
	"jovemail/internal/models"
	"jovemail/internal/sitecal"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

const workerStatusHeartbeatWindow = 45 * time.Second

// AdminWorkerRoleStatus 聚合单类可拆执行职责的运行模式、配置代次、健康/排空节点数与待处理作业数。
// 严禁暴露实例主机名、IP、内部存储路径或凭据。
type AdminWorkerRoleStatus struct {
	Role              string `json:"role"`
	Mode              string `json:"mode"`
	ConfigEpoch       int64  `json:"config_epoch"`
	Online            bool   `json:"online"`
	HealthyInstances  int    `json:"healthy_instances"`
	DrainingInstances int    `json:"draining_instances"`
	WaitingJobs       int64  `json:"waiting_jobs"`
}

// AdminWorkerStatusResponse 是站长专属只读接口 GET /api/admin/workers/status 的安全聚合响应。
type AdminWorkerStatusResponse struct {
	CheckedAt               time.Time               `json:"checked_at"`
	HasExternalRoles        bool                    `json:"has_external_roles"`
	HasOfflineExternalRoles bool                    `json:"has_offline_external_roles"`
	OfflineRoles            []string                `json:"offline_roles"`
	Roles                   []AdminWorkerRoleStatus `json:"roles"`
}

type workerInstanceSnapshot struct {
	Roles           string
	SchemaVersion   int64
	ConfigEpochJSON string
	Status          string
	LastHeartbeatAt time.Time
}

type parsedWorkerInstance struct {
	status        string
	schemaVersion int64
	roles         map[string]bool
	epochs        map[string]int64
}

func parseWorkerRolesCSV(raw string) map[string]bool {
	out := make(map[string]bool)
	for _, part := range strings.Split(raw, ",") {
		role := strings.ToLower(strings.TrimSpace(part))
		if role != "" {
			out[role] = true
		}
	}
	return out
}

func parseWorkerConfigEpochs(raw string) map[string]int64 {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil
	}
	var decoded map[string]int64
	if err := json.Unmarshal([]byte(trimmed), &decoded); err != nil || len(decoded) == 0 {
		return nil
	}
	out := make(map[string]int64, len(decoded))
	for k, v := range decoded {
		role := strings.ToLower(strings.TrimSpace(k))
		if role != "" {
			out[role] = v
		}
	}
	return out
}

// getAdminWorkerStatus 处理 GET /api/admin/workers/status（站长 Root 专属只读聚合接口）。
// 非 Root 管理员、普通用户、匿名访问及 API Key 一律隐匿返回 404，绝不向非站长暴露任何节点状态。
func (h *Handler) getAdminWorkerStatus(c *gin.Context) {
	admin, okAdmin := h.requireAdminSession(c)
	if !okAdmin {
		return
	}
	if !admin.IsSiteRoot() {
		apiRouteNotFound(c)
		return
	}

	expectedSchemaRaw, err := appdb.ExpectedSchemaVersion(h.DB)
	if err != nil {
		slog.Warn("failed to resolve expected schema version", "user_id", admin.ID, "request_id", requestID(c), "error", err)
		fail(c, http.StatusInternalServerError, "failed to load worker status")
		return
	}
	expectedSchemaVer := appdb.SafeUint64ToInt64(expectedSchemaRaw)

	now := h.currentTime()
	freshCutoff := now.Add(-workerStatusHeartbeatWindow)

	roleStates := make(map[string]models.WorkerRoleState)
	var instances []workerInstanceSnapshot
	waitingCounts := make(map[string]int64, 4)

	err = withReadView(h.DB.WithContext(c.Request.Context()), func(tx *gorm.DB) error {
		if tx.Migrator().HasTable(&models.WorkerRoleState{}) {
			var rows []models.WorkerRoleState
			if qErr := tx.Find(&rows).Error; qErr != nil {
				return qErr
			}
			for _, row := range rows {
				roleStates[strings.ToLower(strings.TrimSpace(row.Role))] = row
			}
		}

		if tx.Migrator().HasTable(&models.WorkerInstance{}) {
			hbCond, hbArg := sitecal.TimestampAfterExpr(tx, "last_heartbeat_at", freshCutoff)
			if qErr := tx.Model(&models.WorkerInstance{}).
				Select("roles", "schema_version", "config_epoch_json", "status", "last_heartbeat_at").
				Where("status IN ? AND "+hbCond, []string{models.WorkerInstanceStatusReady, models.WorkerInstanceStatusDraining}, hbArg).
				Find(&instances).Error; qErr != nil {
				return qErr
			}
		}

		if tx.Migrator().HasTable(&models.InboundSpoolItem{}) {
			var cnt int64
			if qErr := tx.Model(&models.InboundSpoolItem{}).
				Where("status = ?", models.SpoolStatusPending).
				Count(&cnt).Error; qErr != nil {
				return qErr
			}
			waitingCounts[models.WorkerRoleInbound] = cnt
		}

		if tx.Migrator().HasTable(&models.RemoteRefreshJob{}) {
			var cnt int64
			if qErr := tx.Model(&models.RemoteRefreshJob{}).
				Where("status IN ? AND stop_requested = ?", []string{"queued", "pending", "waiting_worker"}, false).
				Count(&cnt).Error; qErr != nil {
				return qErr
			}
			waitingCounts[models.WorkerRoleRefresh] = cnt
		}

		if tx.Migrator().HasTable(&models.BatchTask{}) {
			var cnt int64
			if qErr := tx.Model(&models.BatchTask{}).
				Where("status IN ?", []string{"running", "checking"}).
				Count(&cnt).Error; qErr != nil {
				return qErr
			}
			waitingCounts[models.WorkerRoleReview] = cnt
		}

		if tx.Migrator().HasTable(&models.ExportJob{}) {
			var cnt int64
			if qErr := tx.Model(&models.ExportJob{}).
				Where("status IN ? AND stop_requested = ?", []string{models.ExportStatusQueued, models.ExportStatusWaitingWorker}, false).
				Count(&cnt).Error; qErr != nil {
				return qErr
			}
			waitingCounts[models.WorkerRoleExport] = cnt
		}
		return nil
	})
	if err != nil {
		slog.Warn("failed to load admin worker status", "user_id", admin.ID, "request_id", requestID(c), "error", err)
		fail(c, http.StatusInternalServerError, "failed to load worker status")
		return
	}

	parsedInstances := make([]parsedWorkerInstance, 0, len(instances))
	for _, inst := range instances {
		if !inst.LastHeartbeatAt.UTC().After(freshCutoff) {
			continue
		}
		status := strings.ToLower(strings.TrimSpace(inst.Status))
		if status != models.WorkerInstanceStatusReady && status != models.WorkerInstanceStatusDraining {
			continue
		}
		parsedInstances = append(parsedInstances, parsedWorkerInstance{
			status:        status,
			schemaVersion: inst.SchemaVersion,
			roles:         parseWorkerRolesCSV(inst.Roles),
			epochs:        parseWorkerConfigEpochs(inst.ConfigEpochJSON),
		})
	}

	allRoles := models.AllWorkerRoles()
	roleStatuses := make([]AdminWorkerRoleStatus, 0, len(allRoles))
	offlineRoles := make([]string, 0)
	hasExternal := false
	hasOffline := false

	for _, role := range allRoles {
		mode := h.Config.RoleMode(role)
		configEpoch := int64(1)
		if st, exists := roleStates[role]; exists && st.ConfigEpoch > 0 {
			configEpoch = st.ConfigEpoch
		}

		healthy := 0
		draining := 0
		for _, inst := range parsedInstances {
			if inst.schemaVersion != expectedSchemaVer {
				continue
			}
			if !inst.roles[role] {
				continue
			}
			instEpoch, hasEpoch := inst.epochs[role]
			if !hasEpoch || instEpoch != configEpoch {
				continue
			}
			switch inst.status {
			case models.WorkerInstanceStatusReady:
				healthy++
			case models.WorkerInstanceStatusDraining:
				draining++
			}
		}

		online := true
		if mode == models.WorkerModeExternal {
			hasExternal = true
			online = healthy > 0
			if !online {
				hasOffline = true
				offlineRoles = append(offlineRoles, role)
			}
		}

		roleStatuses = append(roleStatuses, AdminWorkerRoleStatus{
			Role:              role,
			Mode:              mode,
			ConfigEpoch:       configEpoch,
			Online:            online,
			HealthyInstances:  healthy,
			DrainingInstances: draining,
			WaitingJobs:       waitingCounts[role],
		})
	}

	ok(c, AdminWorkerStatusResponse{
		CheckedAt:               now,
		HasExternalRoles:        hasExternal,
		HasOfflineExternalRoles: hasOffline,
		OfflineRoles:            offlineRoles,
		Roles:                   roleStatuses,
	})
}
