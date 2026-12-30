package httpapi

import (
	"cmp"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/events"
	"jovemail/internal/jobs"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

const (
	taskSideApp   = "app"
	taskSideAdmin = "admin"

	taskKindRemoteRefresh = "remote_refresh"
	taskKindRemoteImport  = "remote_import"
	taskKindBatchReview   = "batch_review"
	taskKindDomainCheck   = "domain_check"
	taskKindExport        = "export"

	taskOriginManual = "manual"
	taskOriginSystem = "system"

	taskStatusQueued        = "queued"
	taskStatusRunning       = "running"
	taskStatusWaitingWorker = "waiting_worker"
	taskStatusCompleted     = "completed"
	taskStatusPartial       = "partial"
	taskStatusFailed        = "failed"
	taskStatusStopped       = "stopped"
	taskStatusExpired       = "expired"

	taskActionViewDetail = "view_detail"
	taskActionStop       = "stop"
	taskActionDownload   = "download"

	taskImportNotResumableCode = "IMPORT_NOT_RESUMABLE_RESUBMIT"

	taskAdminAllKey = "admin:all"
)

var (
	// taskStreamHeartbeatInterval 与 taskStreamAuthCheckInterval 为包内可调间隔，便于单测确定性覆盖。
	taskStreamHeartbeatInterval = 25 * time.Second
	taskStreamAuthCheckInterval = 5 * time.Second
)

// ConsoleTaskSummary 是 W02（个人任务中心）与 A02（管理任务中心）共用的统一只读任务投影摘要。
type ConsoleTaskSummary struct {
	TaskRef           string     `json:"task_ref"`
	Side              string     `json:"side"`
	Kind              string     `json:"kind"`
	SourceID          uint       `json:"source_id"`
	Title             string     `json:"title"`
	Family            string     `json:"family,omitempty"`
	Origin            string     `json:"origin"`
	Status            string     `json:"status"`
	SourceStatus      string     `json:"source_status"`
	Revision          int64      `json:"revision"`
	StopRequested     bool       `json:"stop_requested"`
	Total             int64      `json:"total"`
	Processed         int64      `json:"processed"`
	Succeeded         int64      `json:"succeeded"`
	Failed            int64      `json:"failed"`
	Skipped           int64      `json:"skipped"`
	Unknown           int64      `json:"unknown"`
	ProgressPercent   *int       `json:"progress_percent"`
	RoundID           *uint      `json:"round_id,omitempty"`
	CheckUntil        *time.Time `json:"check_until,omitempty"`
	DetailPath        string     `json:"detail_path"`
	PublicReason      string     `json:"public_reason,omitempty"`
	AvailableActions  []string   `json:"available_actions"`
	FileStatus        string     `json:"file_status,omitempty"`
	ExpiresAt         *time.Time `json:"expires_at,omitempty"`
	Dataset           string     `json:"dataset,omitempty"`
	Format            string     `json:"format,omitempty"`
	DownloadPath      string     `json:"download_path,omitempty"`
	ArtifactFilename  string     `json:"artifact_filename,omitempty"`
	ArtifactSizeBytes int64      `json:"artifact_size_bytes,omitempty"`
	AcceptedAt        time.Time  `json:"accepted_at"`
	StartedAt         *time.Time `json:"started_at,omitempty"`
	FinishedAt        *time.Time `json:"finished_at,omitempty"`
	UpdatedAt         time.Time  `json:"updated_at"`
}

// ConsoleTaskStatsSummary 表示同一只读视图全量授权过滤集合上的分状态统计。
type ConsoleTaskStatsSummary struct {
	Total     int64 `json:"total"`
	Active    int64 `json:"active"`
	Completed int64 `json:"completed"`
	Attention int64 `json:"attention"`
	Stopped   int64 `json:"stopped"`
}

// ConsoleTaskPage 是统一任务中心列表分页响应结构。
type ConsoleTaskPage struct {
	Items      []ConsoleTaskSummary    `json:"items"`
	Page       int                     `json:"page"`
	PerPage    int                     `json:"per_page"`
	Total      int64                   `json:"total"`
	TotalPages int                     `json:"total_pages"`
	Summary    ConsoleTaskStatsSummary `json:"summary"`
}

// ConsoleTaskDetail 是统一任务中心详情响应结构（顶层摘要 + 分类明细附加块 detail）。
type ConsoleTaskDetail struct {
	ConsoleTaskSummary
	Detail any `json:"detail"`
}

type taskStreamSnapshot struct {
	Side       string                  `json:"side"`
	Items      []ConsoleTaskSummary    `json:"items"`
	Summary    ConsoleTaskStatsSummary `json:"summary"`
	ServerTime string                  `json:"server_time"`
}

type taskListQueryFilter struct {
	Page          int
	PerPage       int
	Kind          string
	Status        string
	Family        string
	Origin        string
	Q             string
	CreatedFrom   *time.Time
	CreatedBefore *time.Time
	Sort          string
	Direction     string
}

type taskRemoteRefreshLogDTO struct {
	ID           uint      `json:"id"`
	ConnectionID uint      `json:"connection_id"`
	Address      string    `json:"address"`
	Status       string    `json:"status"`
	Imported     int       `json:"imported"`
	Source       string    `json:"source,omitempty"`
	Error        string    `json:"error,omitempty"`
	CreatedAt    time.Time `json:"created_at"`
}

type taskRemoteRefreshDetail struct {
	Family            string                    `json:"family"`
	Concurrency       int                       `json:"concurrency"`
	HasPersistedItems bool                      `json:"has_persisted_items"`
	RequestID         string                    `json:"request_id,omitempty"`
	ItemCounts        map[string]int64          `json:"item_counts"`
	RecentLogs        []taskRemoteRefreshLogDTO `json:"recent_logs"`
}

type taskRemoteImportLogDTO struct {
	ID               uint      `json:"id"`
	Line             int       `json:"line"`
	Address          string    `json:"address"`
	Status           string    `json:"status"`
	ConnectionID     *uint     `json:"connection_id,omitempty"`
	ImportedMessages int       `json:"imported_messages"`
	Error            string    `json:"error,omitempty"`
	CreatedAt        time.Time `json:"created_at"`
}

type taskRemoteImportDetail struct {
	Family           string                   `json:"family"`
	VerifyLive       bool                     `json:"verify_live"`
	Concurrency      int                      `json:"concurrency"`
	Total            int                      `json:"total"`
	Processed        int                      `json:"processed"`
	Created          int                      `json:"created"`
	Skipped          int                      `json:"skipped"`
	Rejected         int                      `json:"rejected"`
	Degraded         int                      `json:"degraded"`
	StorageStopped   int                      `json:"storage_stopped"`
	Failed           int                      `json:"failed"`
	Resumable        bool                     `json:"resumable"`
	ResubmitHintCode string                   `json:"resubmit_hint_code"`
	RecentLogs       []taskRemoteImportLogDTO `json:"recent_logs"`
}

type taskBatchRoundDTO struct {
	ID         uint       `json:"id"`
	Status     string     `json:"status"`
	StartedAt  time.Time  `json:"started_at"`
	Deadline   time.Time  `json:"deadline"`
	CheckUntil time.Time  `json:"check_until"`
	EndedAt    *time.Time `json:"ended_at,omitempty"`
}

type taskBatchReviewDetail struct {
	Mode            string              `json:"mode"`
	DurationMinutes int                 `json:"duration_minutes"`
	RoundID         *uint               `json:"round_id,omitempty"`
	CheckUntil      *time.Time          `json:"check_until,omitempty"`
	ResultCounts    map[string]int64    `json:"result_counts"`
	Rounds          []taskBatchRoundDTO `json:"rounds"`
}

type taskDomainCheckRecordDTO struct {
	ID         uint      `json:"id"`
	DomainID   uint      `json:"domain_id"`
	Domain     string    `json:"domain"`
	ExpectedMX string    `json:"expected_mx"`
	MXVerified bool      `json:"mx_verified"`
	WildcardOK bool      `json:"wildcard_ok"`
	Status     string    `json:"status"`
	DurationMS int64     `json:"duration_ms"`
	CreatedAt  time.Time `json:"created_at"`
}

type taskDomainCheckDetail struct {
	Trigger       string                     `json:"trigger"`
	Origin        string                     `json:"origin"`
	Total         int                        `json:"total"`
	Checked       int                        `json:"checked"`
	Passed        int                        `json:"passed"`
	Failed        int                        `json:"failed"`
	RecentRecords []taskDomainCheckRecordDTO `json:"recent_records"`
}

// taskExportDetail 仅承载快照导出任务的脱敏元数据，严禁包含 object_key、原始筛选条件、行内容或凭据。
type taskExportDetail struct {
	ExportID          string     `json:"export_id"`
	Dataset           string     `json:"dataset"`
	Format            string     `json:"format"`
	ScopeMode         string     `json:"scope_mode"`
	RowCount          int64      `json:"row_count"`
	WrittenRows       int64      `json:"written_rows"`
	FileStatus        string     `json:"file_status"`
	ArtifactFilename  string     `json:"artifact_filename,omitempty"`
	ArtifactSizeBytes int64      `json:"artifact_size_bytes"`
	RetentionHours    int        `json:"retention_hours"`
	ExpiresAt         *time.Time `json:"expires_at,omitempty"`
	DownloadPath      string     `json:"download_path,omitempty"`
	Downloadable      bool       `json:"downloadable"`
	ReasonCode        string     `json:"reason_code,omitempty"`
	Resumable         bool       `json:"resumable"`
}

func taskAppUserKey(ownerID uint) string {
	return "app:user:" + strconv.FormatUint(uint64(ownerID), 10)
}

func taskAdminUserKey(userID uint) string {
	return "admin:user:" + strconv.FormatUint(uint64(userID), 10)
}

func taskAdminPermKey(perm string) string {
	return "admin:perm:" + strings.ToLower(strings.TrimSpace(perm))
}

// publishAppTaskEvent 向本人任务流频道广播轻量任务事件（仅元数据，无敏感载荷）。
func (h *Handler) publishAppTaskEvent(ownerID uint, summary ConsoleTaskSummary) {
	if h == nil || h.Hub == nil || ownerID == 0 {
		return
	}
	h.Hub.PublishTask([]string{taskAppUserKey(ownerID)}, events.TaskEvent{
		Side:     taskSideApp,
		OwnerID:  ownerID,
		TaskRef:  summary.TaskRef,
		Kind:     summary.Kind,
		Revision: summary.Revision,
		Status:   summary.Status,
	})
}

// publishAdminExportTaskEvent 仅向管理端发起人私人频道 admin:user:<id> 推送导出事件，绝不发往 admin:all。
func (h *Handler) publishAdminExportTaskEvent(initiatorID uint, summary ConsoleTaskSummary) {
	if h == nil || h.Hub == nil || initiatorID == 0 {
		return
	}
	h.Hub.PublishTask([]string{taskAdminUserKey(initiatorID)}, events.TaskEvent{
		Side:         taskSideAdmin,
		OwnerID:      initiatorID,
		RequiredPerm: models.AdminExports,
		TaskRef:      summary.TaskRef,
		Kind:         summary.Kind,
		Revision:     summary.Revision,
		Status:       summary.Status,
	})
}

// publishAdminTaskEvent 向管理任务流频道广播共享任务事件（按所需模块权限路由）。
func (h *Handler) publishAdminTaskEvent(requiredPerm string, summary ConsoleTaskSummary) {
	if h == nil || h.Hub == nil || strings.TrimSpace(requiredPerm) == "" {
		return
	}
	h.Hub.PublishTask([]string{taskAdminPermKey(requiredPerm), taskAdminAllKey}, events.TaskEvent{
		Side:         taskSideAdmin,
		RequiredPerm: requiredPerm,
		TaskRef:      summary.TaskRef,
		Kind:         summary.Kind,
		Revision:     summary.Revision,
		Status:       summary.Status,
	})
}

func formatTaskRef(side, kind string, sourceID uint) string {
	return side + "_" + kind + "_" + strconv.FormatUint(uint64(sourceID), 10)
}

// parseTaskRef 按固定视角严格解码 task_ref；跨视角前缀、未知分类或非法 ID 一律拒绝。
func parseTaskRef(expectedSide, raw string) (string, uint, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", 0, false
	}
	var allowedKinds []string
	switch expectedSide {
	case taskSideApp:
		allowedKinds = []string{taskKindRemoteRefresh, taskKindRemoteImport, taskKindBatchReview, taskKindExport}
	case taskSideAdmin:
		allowedKinds = []string{taskKindDomainCheck, taskKindExport}
	default:
		return "", 0, false
	}
	for _, kind := range allowedKinds {
		prefix := expectedSide + "_" + kind + "_"
		if !strings.HasPrefix(raw, prefix) {
			continue
		}
		idPart := strings.TrimPrefix(raw, prefix)
		if _, ok := parseConsolePositiveInt64(idPart); !ok {
			return "", 0, false
		}
		parsedID, err := auth.ParseUintID(idPart)
		if err != nil {
			return "", 0, false
		}
		return kind, parsedID, true
	}
	return "", 0, false
}

func parseTaskListQuery(c *gin.Context, side string) (taskListQueryFilter, error) {
	page, err := parseConsolePage(c.Query("page"))
	if err != nil {
		return taskListQueryFilter{}, err
	}
	perPage, err := parseStrictPerPage(c.Query("per_page"), consoleDefaultPerPage, consoleMaxPerPage)
	if err != nil {
		return taskListQueryFilter{}, err
	}
	fromTime, beforeTime, err := parseConsoleTimeRange(c.Query("created_from"), c.Query("created_before"), personalTimeRangeDatasetSpec)
	if err != nil {
		return taskListQueryFilter{}, err
	}
	q, err := parseConsoleSearch(c.Query("q"))
	if err != nil {
		return taskListQueryFilter{}, err
	}

	kind := strings.ToLower(strings.TrimSpace(c.Query("kind")))
	if kind == "" || kind == "all" {
		kind = ""
	} else {
		var validKinds []string
		if side == taskSideApp {
			validKinds = []string{taskKindRemoteRefresh, taskKindRemoteImport, taskKindBatchReview, taskKindExport}
		} else {
			validKinds = []string{taskKindDomainCheck, taskKindExport}
		}
		if !slices.Contains(validKinds, kind) {
			return taskListQueryFilter{}, errors.New("invalid kind filter")
		}
	}

	status := strings.ToLower(strings.TrimSpace(c.Query("status")))
	if status == "" || status == "all" {
		status = ""
	} else if !slices.Contains([]string{
		taskStatusQueued,
		taskStatusRunning,
		taskStatusWaitingWorker,
		taskStatusCompleted,
		taskStatusPartial,
		taskStatusFailed,
		taskStatusStopped,
		taskStatusExpired,
	}, status) {
		return taskListQueryFilter{}, errors.New("invalid status filter")
	}

	var family string
	if side == taskSideApp {
		family = strings.ToLower(strings.TrimSpace(c.Query("family")))
		if family == "" || family == "all" {
			family = ""
		} else if family != models.RemoteFamilyOutlook && family != models.RemoteFamilyGmail {
			return taskListQueryFilter{}, errors.New("invalid family filter")
		}
	}

	var origin string
	if side == taskSideAdmin {
		origin = strings.ToLower(strings.TrimSpace(c.Query("origin")))
		if origin == "" || origin == "all" {
			origin = ""
		} else if origin != taskOriginManual && origin != taskOriginSystem {
			return taskListQueryFilter{}, errors.New("invalid origin filter")
		}
	}

	sortKey := strings.ToLower(strings.TrimSpace(c.Query("sort")))
	if sortKey == "" {
		sortKey = "accepted_at"
	} else if !slices.Contains([]string{"accepted_at", "updated_at", "status"}, sortKey) {
		return taskListQueryFilter{}, fmt.Errorf("invalid sort key %q", sortKey)
	}

	direction := strings.ToLower(strings.TrimSpace(c.Query("direction")))
	if direction == "" {
		direction = "desc"
	} else if direction != "asc" && direction != "desc" {
		return taskListQueryFilter{}, errors.New("direction must be asc or desc")
	}

	return taskListQueryFilter{
		Page:          page,
		PerPage:       perPage,
		Kind:          kind,
		Status:        status,
		Family:        family,
		Origin:        origin,
		Q:             q,
		CreatedFrom:   fromTime,
		CreatedBefore: beforeTime,
		Sort:          sortKey,
		Direction:     direction,
	}, nil
}

// listAppTasks 处理 GET /api/app/tasks（W02 个人任务中心）。
func (h *Handler) listAppTasks(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	filter, err := parseTaskListQuery(c, taskSideApp)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}

	now := h.currentTime()
	var result ConsoleTaskPage
	err = withReadView(h.DB, func(tx *gorm.DB) error {
		rows, loadErr := loadAppTaskSummaries(tx, user.ID, filter.Kind, filter.Family, now)
		if loadErr != nil {
			return loadErr
		}
		result = buildConsoleTaskPage(rows, filter)
		return nil
	})
	if err != nil {
		slog.Warn("failed to load app tasks", "user_id", user.ID, "request_id", requestID(c), "error", err)
		fail(c, http.StatusInternalServerError, "failed to load tasks")
		return
	}
	ok(c, result)
}

// getAppTask 处理 GET /api/app/tasks/:ref（W02 个人任务详情）。
func (h *Handler) getAppTask(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	kind, sourceID, valid := parseTaskRef(taskSideApp, c.Param("ref"))
	if !valid {
		fail(c, http.StatusNotFound, "task not found")
		return
	}

	now := h.currentTime()
	var detail ConsoleTaskDetail
	var found bool
	err := withReadView(h.DB, func(tx *gorm.DB) error {
		var loadErr error
		detail, found, loadErr = loadAppTaskDetail(tx, user.ID, kind, sourceID, now)
		return loadErr
	})
	if err != nil {
		slog.Warn("failed to load app task detail", "user_id", user.ID, "kind", kind, "source_id", sourceID, "request_id", requestID(c), "error", err)
		fail(c, http.StatusInternalServerError, "failed to load task detail")
		return
	}
	if !found {
		fail(c, http.StatusNotFound, "task not found")
		return
	}
	ok(c, detail)
}

// listAdminTasks 处理 GET /api/admin/tasks（A02 管理任务中心：零个人任务，按当前模块权限共享巡检）。
func (h *Handler) listAdminTasks(c *gin.Context) {
	user, allowed := h.requireAdminAnyBusinessPerm(c)
	if !allowed {
		return
	}
	filter, err := parseTaskListQuery(c, taskSideAdmin)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}

	now := h.currentTime()
	var result ConsoleTaskPage
	err = withReadView(h.DB, func(tx *gorm.DB) error {
		rows, loadErr := loadAdminTaskSummaries(tx, user, filter.Kind, now)
		if loadErr != nil {
			return loadErr
		}
		result = buildConsoleTaskPage(rows, filter)
		return nil
	})
	if err != nil {
		slog.Warn("failed to load admin tasks", "user_id", user.ID, "request_id", requestID(c), "error", err)
		fail(c, http.StatusInternalServerError, "failed to load tasks")
		return
	}
	ok(c, result)
}

// getAdminTask 处理 GET /api/admin/tasks/:ref（A02 管理任务详情：无权或跨视角一律 404）。
func (h *Handler) getAdminTask(c *gin.Context) {
	user, allowed := h.requireAdminAnyBusinessPerm(c)
	if !allowed {
		return
	}
	kind, sourceID, valid := parseTaskRef(taskSideAdmin, c.Param("ref"))
	if !valid {
		fail(c, http.StatusNotFound, "task not found")
		return
	}

	now := h.currentTime()
	var detail ConsoleTaskDetail
	var found bool
	err := withReadView(h.DB, func(tx *gorm.DB) error {
		var loadErr error
		detail, found, loadErr = loadAdminTaskDetail(tx, user, kind, sourceID, now)
		return loadErr
	})
	if err != nil {
		slog.Warn("failed to load admin task detail", "user_id", user.ID, "kind", kind, "source_id", sourceID, "request_id", requestID(c), "error", err)
		fail(c, http.StatusInternalServerError, "failed to load task detail")
		return
	}
	if !found {
		fail(c, http.StatusNotFound, "task not found")
		return
	}
	ok(c, detail)
}

// streamAppTasks 处理 GET /api/app/tasks/stream（W02 个人任务流，客户端断开不停止任何后台任务）。
func (h *Handler) streamAppTasks(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	if !h.requireSameOriginSessionRead(c) {
		return
	}
	flusher, okFlusher := c.Writer.(http.Flusher)
	if !okFlusher {
		fail(c, http.StatusInternalServerError, "streaming unsupported")
		return
	}

	now := h.currentTime()
	var snapshot taskStreamSnapshot
	err := withReadView(h.DB, func(tx *gorm.DB) error {
		rows, loadErr := loadAppTaskSummaries(tx, user.ID, "", "", now)
		if loadErr != nil {
			return loadErr
		}
		snapshot = buildTaskStreamSnapshot(taskSideApp, rows, now)
		return nil
	})
	if err != nil {
		slog.Warn("failed to open app task stream", "user_id", user.ID, "request_id", requestID(c), "error", err)
		fail(c, http.StatusInternalServerError, "failed to open task stream")
		return
	}

	var ch <-chan events.TaskEvent
	cancel := func() {}
	if h.Hub != nil {
		ch, cancel = h.Hub.SubscribeTasks([]string{taskAppUserKey(user.ID)})
	}
	defer cancel()

	setTaskStreamHeaders(c)
	c.SSEvent("snapshot", snapshot)
	flusher.Flush()

	heartbeat := time.NewTicker(taskStreamHeartbeatInterval)
	defer heartbeat.Stop()

	for {
		select {
		case <-c.Request.Context().Done():
			return
		case ev, open := <-ch:
			if !open {
				return
			}
			if ev.Side != taskSideApp || ev.OwnerID != user.ID {
				continue
			}
			c.SSEvent("task", ev)
			flusher.Flush()
		case <-heartbeat.C:
			_, _ = c.Writer.Write([]byte(": ping\n\n"))
			flusher.Flush()
		}
	}
}

// streamAdminTasks 处理 GET /api/admin/tasks/stream（A02 管理任务流：定期与事件时核对 authz_revision 与权限，失权立即断流）。
func (h *Handler) streamAdminTasks(c *gin.Context) {
	user, allowed := h.requireAdminAnyBusinessPerm(c)
	if !allowed {
		return
	}
	if !h.requireSameOriginSessionRead(c) {
		return
	}
	flusher, okFlusher := c.Writer.(http.Flusher)
	if !okFlusher {
		fail(c, http.StatusInternalServerError, "streaming unsupported")
		return
	}

	initialRev := user.AuthzRevision
	if initialRev < 1 {
		initialRev = 1
	}
	initialHasDomains := canViewAdminDomainChecks(user)
	initialHasExports := canViewAdminExports(user)

	now := h.currentTime()
	var snapshot taskStreamSnapshot
	err := withReadView(h.DB, func(tx *gorm.DB) error {
		rows, loadErr := loadAdminTaskSummaries(tx, user, "", now)
		if loadErr != nil {
			return loadErr
		}
		snapshot = buildTaskStreamSnapshot(taskSideAdmin, rows, now)
		return nil
	})
	if err != nil {
		slog.Warn("failed to open admin task stream", "user_id", user.ID, "request_id", requestID(c), "error", err)
		fail(c, http.StatusInternalServerError, "failed to open task stream")
		return
	}

	var ch <-chan events.TaskEvent
	cancel := func() {}
	if h.Hub != nil {
		keys := adminTaskStreamSubscribeKeys(user)
		if len(keys) > 0 {
			ch, cancel = h.Hub.SubscribeTasks(keys)
		}
	}
	defer cancel()

	setTaskStreamHeaders(c)
	c.SSEvent("snapshot", snapshot)
	flusher.Flush()

	heartbeat := time.NewTicker(taskStreamHeartbeatInterval)
	defer heartbeat.Stop()
	authCheck := time.NewTicker(taskStreamAuthCheckInterval)
	defer authCheck.Stop()

	emitAuthzClosed := func(currentRev int64) {
		c.SSEvent("authz_changed", gin.H{
			"reason":         "authorization_changed",
			"authz_revision": currentRev,
		})
		flusher.Flush()
	}

	for {
		select {
		case <-c.Request.Context().Done():
			return
		case <-authCheck.C:
			currentRev, _, stillValid := h.verifyAdminTaskStreamAuthz(user.ID, initialRev, initialHasDomains, initialHasExports)
			if !stillValid {
				emitAuthzClosed(currentRev)
				return
			}
		case ev, open := <-ch:
			if !open {
				return
			}
			if ev.Side != taskSideAdmin {
				continue
			}
			// 管理端发起人专属事件（如导出）严格限制仅投递本人，绝不泄漏给其他管理员或站长。
			if ev.OwnerID != 0 && ev.OwnerID != user.ID {
				continue
			}
			currentRev, freshUser, stillValid := h.verifyAdminTaskStreamAuthz(user.ID, initialRev, initialHasDomains, initialHasExports)
			if !stillValid {
				emitAuthzClosed(currentRev)
				return
			}
			if ev.RequiredPerm != "" && !freshUser.IsSiteRoot() && !freshUser.HasAdminPermission(ev.RequiredPerm) {
				continue
			}
			c.SSEvent("task", ev)
			flusher.Flush()
		case <-heartbeat.C:
			_, _ = c.Writer.Write([]byte(": ping\n\n"))
			flusher.Flush()
		}
	}
}

func (h *Handler) verifyAdminTaskStreamAuthz(userID uint, initialRev int64, initialHasDomains, initialHasExports bool) (int64, *models.User, bool) {
	if h == nil || h.DB == nil {
		return 0, nil, false
	}
	var fresh models.User
	if err := h.DB.First(&fresh, "id = ?", userID).Error; err != nil {
		return 0, nil, false
	}
	currentRev := fresh.AuthzRevision
	if currentRev < 1 {
		currentRev = 1
	}
	if !hasAnyBusinessAdminPermission(&fresh) {
		return currentRev, nil, false
	}
	if currentRev != initialRev {
		return currentRev, nil, false
	}
	if canViewAdminDomainChecks(&fresh) != initialHasDomains {
		return currentRev, nil, false
	}
	if canViewAdminExports(&fresh) != initialHasExports {
		return currentRev, nil, false
	}
	return currentRev, &fresh, true
}

func adminTaskStreamSubscribeKeys(user *models.User) []string {
	if user == nil {
		return nil
	}
	keys := make([]string, 0, 3)
	if user.IsSiteRoot() {
		keys = append(keys, taskAdminAllKey, taskAdminPermKey(models.AdminDomains))
	} else if user.HasAdminPermission(models.AdminDomains) {
		keys = append(keys, taskAdminPermKey(models.AdminDomains))
	}
	if canViewAdminExports(user) {
		keys = append(keys, taskAdminUserKey(user.ID))
	}
	return keys
}

func setTaskStreamHeaders(c *gin.Context) {
	c.Writer.Header().Set("Content-Type", "text/event-stream")
	c.Writer.Header().Set("Cache-Control", "no-cache")
	c.Writer.Header().Set("Connection", "keep-alive")
	c.Writer.Header().Set("X-Accel-Buffering", "no")
}

func (h *Handler) currentTime() time.Time {
	if h != nil && h.Clock != nil {
		return h.Clock.Now().UTC()
	}
	return time.Now().UTC()
}

func canViewAdminDomainChecks(user *models.User) bool {
	return user != nil && user.Enabled && user.Role == models.UserRoleAdmin &&
		(user.IsSiteRoot() || user.HasAdminPermission(models.AdminDomains))
}

func canViewAdminExports(user *models.User) bool {
	return user != nil && user.Enabled && user.Role == models.UserRoleAdmin &&
		(user.IsSiteRoot() || (models.HasBusinessAdminPermission(user.AdminPermissions) && user.HasAdminPermission(models.AdminExports)))
}

// loadAppTaskSummaries 在单一只读事务中读取当前账号有权可见的全部个人任务来源并投影为摘要。
func loadAppTaskSummaries(tx *gorm.DB, ownerID uint, kindFilter, familyFilter string, now time.Time) ([]ConsoleTaskSummary, error) {
	summaries := make([]ConsoleTaskSummary, 0)

	if kindFilter == "" || kindFilter == taskKindRemoteRefresh {
		query := tx.Where("owner_id = ?", ownerID)
		if familyFilter != "" {
			query = query.Where("family = ?", familyFilter)
		}
		var refreshJobs []models.RemoteRefreshJob
		if err := query.Find(&refreshJobs).Error; err != nil {
			return nil, err
		}
		for _, job := range refreshJobs {
			summaries = append(summaries, projectRemoteRefreshSummary(job))
		}
	}

	if kindFilter == "" || kindFilter == taskKindRemoteImport {
		query := tx.Where("owner_id = ?", ownerID)
		if familyFilter != "" {
			query = query.Where("family = ?", familyFilter)
		}
		var importJobs []models.RemoteImportJob
		if err := query.Find(&importJobs).Error; err != nil {
			return nil, err
		}
		for _, job := range importJobs {
			summaries = append(summaries, projectRemoteImportSummary(job))
		}
	}

	if (kindFilter == "" || kindFilter == taskKindBatchReview) && familyFilter == "" {
		var tasks []models.BatchTask
		if err := tx.Where("owner_id = ?", ownerID).Find(&tasks).Error; err != nil {
			return nil, err
		}
		if len(tasks) > 0 {
			taskIDs := make([]uint, 0, len(tasks))
			for _, task := range tasks {
				taskIDs = append(taskIDs, task.ID)
			}
			latestRoundByTask, err := loadLatestBatchRounds(tx, taskIDs)
			if err != nil {
				return nil, err
			}
			countsByTask, err := loadBatchTargetCounts(tx, taskIDs)
			if err != nil {
				return nil, err
			}
			for _, task := range tasks {
				summaries = append(summaries, projectBatchReviewSummary(task, latestRoundByTask[task.ID], countsByTask[task.ID]))
			}
		}
	}

	if (kindFilter == "" || kindFilter == taskKindExport) && familyFilter == "" && tx.Migrator().HasTable(&models.ExportJob{}) {
		var exportJobs []models.ExportJob
		if err := tx.Where("scope = ? AND initiator_id = ?", models.ExportScopeApp, ownerID).Find(&exportJobs).Error; err != nil {
			return nil, err
		}
		for i := range exportJobs {
			authzOK, reasonCode, err := jobs.VerifyExportJobAuthzTx(tx, &exportJobs[i], false)
			if err != nil {
				return nil, err
			}
			summaries = append(summaries, projectExportTaskSummary(exportJobs[i], now, authzOK, reasonCode))
		}
	}

	return summaries, nil
}

// loadAdminTaskSummaries 在单一只读事务中按模块权限读取管理端共享任务与发起人本人管理导出（严禁混入任何个人任务或他人导出）。
func loadAdminTaskSummaries(tx *gorm.DB, user *models.User, kindFilter string, now time.Time) ([]ConsoleTaskSummary, error) {
	summaries := make([]ConsoleTaskSummary, 0)
	if canViewAdminDomainChecks(user) && (kindFilter == "" || kindFilter == taskKindDomainCheck) {
		var runs []models.DomainCheckRun
		if err := tx.Find(&runs).Error; err != nil {
			return nil, err
		}
		for _, run := range runs {
			summaries = append(summaries, projectDomainCheckSummary(run))
		}
	}
	if canViewAdminExports(user) && (kindFilter == "" || kindFilter == taskKindExport) && tx.Migrator().HasTable(&models.ExportJob{}) {
		var exportJobs []models.ExportJob
		if err := tx.Where("scope = ? AND initiator_id = ?", models.ExportScopeAdmin, user.ID).Find(&exportJobs).Error; err != nil {
			return nil, err
		}
		for i := range exportJobs {
			visible, err := adminExportJobVisibleInTaskCenterTx(tx, user, exportJobs[i])
			if err != nil {
				return nil, err
			}
			if !visible {
				continue
			}
			authzOK, reasonCode, err := jobs.VerifyExportJobAuthzTx(tx, &exportJobs[i], false)
			if err != nil {
				return nil, err
			}
			summaries = append(summaries, projectExportTaskSummary(exportJobs[i], now, authzOK, reasonCode))
		}
	}
	return summaries, nil
}

func loadAppTaskDetail(tx *gorm.DB, ownerID uint, kind string, sourceID uint, now time.Time) (ConsoleTaskDetail, bool, error) {
	switch kind {
	case taskKindRemoteRefresh:
		var job models.RemoteRefreshJob
		err := tx.Where("id = ? AND owner_id = ?", sourceID, ownerID).First(&job).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return ConsoleTaskDetail{}, false, nil
		}
		if err != nil {
			return ConsoleTaskDetail{}, false, err
		}

		type itemStateRow struct {
			State string
			Count int64
		}
		var stateRows []itemStateRow
		if err := tx.Model(&models.RemoteRefreshJobItem{}).
			Select("state, COUNT(*) AS count").
			Where("job_id = ? AND owner_id = ?", job.ID, ownerID).
			Group("state").
			Scan(&stateRows).Error; err != nil {
			return ConsoleTaskDetail{}, false, err
		}
		itemCounts := map[string]int64{
			models.RemoteRefreshItemNotStarted: 0,
			models.RemoteRefreshItemRunning:    0,
			models.RemoteRefreshItemSucceeded:  0,
			models.RemoteRefreshItemFailed:     0,
			models.RemoteRefreshItemSkipped:    0,
			models.RemoteRefreshItemUnknown:    0,
			models.RemoteRefreshItemCanceled:   0,
		}
		for _, row := range stateRows {
			itemCounts[row.State] = row.Count
		}

		var logs []models.RemoteRefreshLog
		if err := tx.Where("job_id = ? AND owner_id = ?", job.ID, ownerID).
			Order("id DESC").
			Limit(20).
			Find(&logs).Error; err != nil {
			return ConsoleTaskDetail{}, false, err
		}
		recentLogs := make([]taskRemoteRefreshLogDTO, 0, len(logs))
		for _, row := range logs {
			recentLogs = append(recentLogs, taskRemoteRefreshLogDTO{
				ID:           row.ID,
				ConnectionID: row.ConnectionID,
				Address:      row.Address,
				Status:       row.Status,
				Imported:     row.Imported,
				Source:       row.Source,
				Error:        sanitizeTaskPublicError(row.Error),
				CreatedAt:    row.CreatedAt,
			})
		}
		return ConsoleTaskDetail{
			ConsoleTaskSummary: projectRemoteRefreshSummary(job),
			Detail: taskRemoteRefreshDetail{
				Family:            job.Family,
				Concurrency:       job.Concurrency,
				HasPersistedItems: job.HasPersistedItems,
				RequestID:         job.RequestID,
				ItemCounts:        itemCounts,
				RecentLogs:        recentLogs,
			},
		}, true, nil

	case taskKindRemoteImport:
		var job models.RemoteImportJob
		err := tx.Where("id = ? AND owner_id = ?", sourceID, ownerID).First(&job).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return ConsoleTaskDetail{}, false, nil
		}
		if err != nil {
			return ConsoleTaskDetail{}, false, err
		}
		var logs []models.RemoteImportLog
		if err := tx.Where("job_id = ? AND owner_id = ?", job.ID, ownerID).
			Order("id DESC").
			Limit(20).
			Find(&logs).Error; err != nil {
			return ConsoleTaskDetail{}, false, err
		}
		recentLogs := make([]taskRemoteImportLogDTO, 0, len(logs))
		for _, row := range logs {
			recentLogs = append(recentLogs, taskRemoteImportLogDTO{
				ID:               row.ID,
				Line:             row.Line,
				Address:          row.Address,
				Status:           row.Status,
				ConnectionID:     row.ConnectionID,
				ImportedMessages: row.ImportedMessages,
				Error:            sanitizeTaskPublicError(row.Error),
				CreatedAt:        row.CreatedAt,
			})
		}
		return ConsoleTaskDetail{
			ConsoleTaskSummary: projectRemoteImportSummary(job),
			Detail: taskRemoteImportDetail{
				Family:           job.Family,
				VerifyLive:       job.VerifyLive,
				Concurrency:      job.Concurrency,
				Total:            job.Total,
				Processed:        job.Processed,
				Created:          job.Created,
				Skipped:          job.Skipped,
				Rejected:         job.Rejected,
				Degraded:         job.Degraded,
				StorageStopped:   job.StorageStopped,
				Failed:           job.Failed,
				Resumable:        false,
				ResubmitHintCode: taskImportNotResumableCode,
				RecentLogs:       recentLogs,
			},
		}, true, nil

	case taskKindBatchReview:
		var task models.BatchTask
		err := tx.Where("id = ? AND owner_id = ?", sourceID, ownerID).First(&task).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return ConsoleTaskDetail{}, false, nil
		}
		if err != nil {
			return ConsoleTaskDetail{}, false, err
		}
		var rounds []models.BatchRound
		if err := tx.Where("task_id = ?", task.ID).Order("id DESC").Find(&rounds).Error; err != nil {
			return ConsoleTaskDetail{}, false, err
		}
		var latestRound *models.BatchRound
		roundDTOs := make([]taskBatchRoundDTO, 0, len(rounds))
		for i := range rounds {
			if i == 0 {
				latestRound = &rounds[i]
			}
			roundDTOs = append(roundDTOs, taskBatchRoundDTO{
				ID:         rounds[i].ID,
				Status:     rounds[i].Status,
				StartedAt:  rounds[i].StartedAt,
				Deadline:   rounds[i].Deadline,
				CheckUntil: rounds[i].CheckUntil,
				EndedAt:    rounds[i].EndedAt,
			})
		}
		countsByTask, err := loadBatchTargetCounts(tx, []uint{task.ID})
		if err != nil {
			return ConsoleTaskDetail{}, false, err
		}
		counts := countsByTask[task.ID]
		summary := projectBatchReviewSummary(task, latestRound, counts)
		return ConsoleTaskDetail{
			ConsoleTaskSummary: summary,
			Detail: taskBatchReviewDetail{
				Mode:            task.Mode,
				DurationMinutes: task.DurationMinutes,
				RoundID:         summary.RoundID,
				CheckUntil:      summary.CheckUntil,
				ResultCounts: map[string]int64{
					"total":      counts.total,
					"pending":    counts.pending,
					"waiting":    counts.waiting,
					"review":     counts.review,
					"confirmed":  counts.confirmed,
					"missed":     counts.missed,
					"incomplete": counts.incomplete,
					"stopped":    counts.stopped,
					"corrected":  counts.corrected,
				},
				Rounds: roundDTOs,
			},
		}, true, nil

	case taskKindExport:
		if !tx.Migrator().HasTable(&models.ExportJob{}) {
			return ConsoleTaskDetail{}, false, nil
		}
		var job models.ExportJob
		err := tx.Where("id = ? AND scope = ? AND initiator_id = ?", sourceID, models.ExportScopeApp, ownerID).First(&job).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return ConsoleTaskDetail{}, false, nil
		}
		if err != nil {
			return ConsoleTaskDetail{}, false, err
		}
		authzOK, reasonCode, err := jobs.VerifyExportJobAuthzTx(tx, &job, false)
		if err != nil {
			return ConsoleTaskDetail{}, false, err
		}
		summary := projectExportTaskSummary(job, now, authzOK, reasonCode)
		return ConsoleTaskDetail{
			ConsoleTaskSummary: summary,
			Detail:             buildTaskExportDetail(job, summary),
		}, true, nil
	default:
		return ConsoleTaskDetail{}, false, nil
	}
}

func loadAdminTaskDetail(tx *gorm.DB, user *models.User, kind string, sourceID uint, now time.Time) (ConsoleTaskDetail, bool, error) {
	switch kind {
	case taskKindDomainCheck:
		if !canViewAdminDomainChecks(user) {
			return ConsoleTaskDetail{}, false, nil
		}
		var run models.DomainCheckRun
		err := tx.Where("id = ?", sourceID).First(&run).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return ConsoleTaskDetail{}, false, nil
		}
		if err != nil {
			return ConsoleTaskDetail{}, false, err
		}
		var records []models.DomainCheckResultRecord
		if err := tx.Where("run_id = ?", run.ID).Order("id DESC").Limit(50).Find(&records).Error; err != nil {
			return ConsoleTaskDetail{}, false, err
		}
		recentRecords := make([]taskDomainCheckRecordDTO, 0, len(records))
		for _, rec := range records {
			recentRecords = append(recentRecords, taskDomainCheckRecordDTO{
				ID:         rec.ID,
				DomainID:   rec.DomainID,
				Domain:     rec.Domain,
				ExpectedMX: rec.ExpectedMX,
				MXVerified: rec.MXVerified,
				WildcardOK: rec.WildcardOK,
				Status:     rec.Status,
				DurationMS: rec.DurationMS,
				CreatedAt:  rec.CreatedAt,
			})
		}
		summary := projectDomainCheckSummary(run)
		return ConsoleTaskDetail{
			ConsoleTaskSummary: summary,
			Detail: taskDomainCheckDetail{
				Trigger:       run.Trigger,
				Origin:        summary.Origin,
				Total:         run.Total,
				Checked:       run.Checked,
				Passed:        run.Passed,
				Failed:        run.Failed,
				RecentRecords: recentRecords,
			},
		}, true, nil

	case taskKindExport:
		if !canViewAdminExports(user) || !tx.Migrator().HasTable(&models.ExportJob{}) {
			return ConsoleTaskDetail{}, false, nil
		}
		var job models.ExportJob
		err := tx.Where("id = ? AND scope = ? AND initiator_id = ?", sourceID, models.ExportScopeAdmin, user.ID).First(&job).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return ConsoleTaskDetail{}, false, nil
		}
		if err != nil {
			return ConsoleTaskDetail{}, false, err
		}
		visible, err := adminExportJobVisibleInTaskCenterTx(tx, user, job)
		if err != nil {
			return ConsoleTaskDetail{}, false, err
		}
		if !visible {
			return ConsoleTaskDetail{}, false, nil
		}
		authzOK, reasonCode, err := jobs.VerifyExportJobAuthzTx(tx, &job, false)
		if err != nil {
			return ConsoleTaskDetail{}, false, err
		}
		summary := projectExportTaskSummary(job, now, authzOK, reasonCode)
		return ConsoleTaskDetail{
			ConsoleTaskSummary: summary,
			Detail:             buildTaskExportDetail(job, summary),
		}, true, nil

	default:
		return ConsoleTaskDetail{}, false, nil
	}
}

func adminExportJobVisibleInTaskCenterTx(tx *gorm.DB, user *models.User, job models.ExportJob) (bool, error) {
	if user == nil || !canViewAdminExports(user) {
		return false, nil
	}
	if user.IsSiteRoot() {
		return job.InitiatorID == user.ID, nil
	}
	if !hasAdminDatasetExportPermission(user, job.RequiredModule) {
		return false, nil
	}
	exportsGen, err := jobs.LoadPermissionRevocationGenTx(tx, user.ID, models.AdminExports)
	if err != nil {
		return false, err
	}
	if exportsGen != job.AcceptedExportsRevocationGen {
		return false, nil
	}
	if job.RequiredModule != "" {
		modGen, err := jobs.LoadPermissionRevocationGenTx(tx, user.ID, job.RequiredModule)
		if err != nil {
			return false, err
		}
		if modGen != job.AcceptedModuleRevocationGen {
			return false, nil
		}
	}
	return true, nil
}

type batchTargetAggCounts struct {
	total      int64
	pending    int64
	waiting    int64
	review     int64
	confirmed  int64
	missed     int64
	incomplete int64
	stopped    int64
	corrected  int64
}

func loadLatestBatchRounds(tx *gorm.DB, taskIDs []uint) (map[uint]*models.BatchRound, error) {
	result := make(map[uint]*models.BatchRound, len(taskIDs))
	if len(taskIDs) == 0 {
		return result, nil
	}
	var rounds []models.BatchRound
	if err := tx.Where("task_id IN ?", taskIDs).Order("task_id ASC, id DESC").Find(&rounds).Error; err != nil {
		return nil, err
	}
	for i := range rounds {
		r := rounds[i]
		if _, exists := result[r.TaskID]; !exists {
			copied := r
			result[r.TaskID] = &copied
		}
	}
	return result, nil
}

func loadBatchTargetCounts(tx *gorm.DB, taskIDs []uint) (map[uint]batchTargetAggCounts, error) {
	result := make(map[uint]batchTargetAggCounts, len(taskIDs))
	if len(taskIDs) == 0 {
		return result, nil
	}
	type aggRow struct {
		TaskID    uint
		Status    string
		Corrected bool
		Count     int64
	}
	var rows []aggRow
	if err := tx.Model(&models.BatchTarget{}).
		Select("task_id, status, corrected, COUNT(*) AS count").
		Where("task_id IN ?", taskIDs).
		Group("task_id, status, corrected").
		Scan(&rows).Error; err != nil {
		return nil, err
	}
	for _, row := range rows {
		c := result[row.TaskID]
		c.total += row.Count
		if row.Corrected {
			c.corrected += row.Count
		}
		switch row.Status {
		case "pending":
			c.pending += row.Count
		case "waiting":
			c.waiting += row.Count
		case "review":
			c.review += row.Count
		case "confirmed":
			c.confirmed += row.Count
		case "missed":
			c.missed += row.Count
		case "incomplete":
			c.incomplete += row.Count
		case "stopped":
			c.stopped += row.Count
		}
		result[row.TaskID] = c
	}
	return result, nil
}

func projectRemoteRefreshSummary(job models.RemoteRefreshJob) ConsoleTaskSummary {
	status := mapRemoteRefreshStatus(job)
	total := int64(max(job.Total, 0))
	succeeded := int64(max(job.Succeeded, 0))
	failed := int64(max(job.Failed, 0))
	skipped := int64(max(job.Skipped, 0))
	unknown := int64(max(job.Unknown, 0))
	processed := succeeded + failed + skipped + unknown
	if total > 0 && processed > total {
		processed = total
	}
	revision := job.Revision
	if revision < 1 {
		revision = 1
	}
	updatedAt := job.UpdatedAt
	if updatedAt.IsZero() {
		updatedAt = job.CreatedAt
	}
	actions := []string{taskActionViewDetail}
	if isTaskActiveStatus(status) && !job.StopRequested {
		actions = append(actions, taskActionStop)
	}
	return ConsoleTaskSummary{
		TaskRef:          formatTaskRef(taskSideApp, taskKindRemoteRefresh, job.ID),
		Side:             taskSideApp,
		Kind:             taskKindRemoteRefresh,
		SourceID:         job.ID,
		Title:            fmt.Sprintf("%s 批量刷新 #%d", remoteFamilyDisplayLabel(job.Family), job.ID),
		Family:           job.Family,
		Origin:           taskOriginManual,
		Status:           status,
		SourceStatus:     job.Status,
		Revision:         revision,
		StopRequested:    job.StopRequested,
		Total:            total,
		Processed:        processed,
		Succeeded:        succeeded,
		Failed:           failed,
		Skipped:          skipped,
		Unknown:          unknown,
		ProgressPercent:  computeProgressPercent(processed, total),
		DetailPath:       "/app/external-accounts",
		PublicReason:     sanitizeTaskReasonCode(job.ReasonCode),
		AvailableActions: actions,
		AcceptedAt:       job.CreatedAt,
		StartedAt:        job.StartedAt,
		FinishedAt:       job.FinishedAt,
		UpdatedAt:        updatedAt,
	}
}

func projectRemoteImportSummary(job models.RemoteImportJob) ConsoleTaskSummary {
	status := mapRemoteImportStatus(job)
	total := int64(max(job.Total, 0))
	processed := int64(max(job.Processed, 0))
	// Degraded 是已创建连接的验活降级子集，不重复计入 succeeded。
	succeeded := int64(max(job.Created, 0))
	skipped := int64(max(job.Skipped, 0))
	failed := int64(max(job.Failed, 0) + max(job.Rejected, 0) + max(job.StorageStopped, 0))
	if total > 0 && processed > total {
		processed = total
	}
	revision := job.Revision
	if revision < 1 {
		revision = 1
	}
	updatedAt := job.UpdatedAt
	if updatedAt.IsZero() {
		updatedAt = job.CreatedAt
	}
	actions := []string{taskActionViewDetail}
	if isTaskActiveStatus(status) && !job.StopRequested {
		actions = append(actions, taskActionStop)
	}
	reason := sanitizeTaskReasonCode(job.ReasonCode)
	if reason == "" && (status == taskStatusFailed || status == taskStatusStopped) {
		reason = taskImportNotResumableCode
	}
	return ConsoleTaskSummary{
		TaskRef:          formatTaskRef(taskSideApp, taskKindRemoteImport, job.ID),
		Side:             taskSideApp,
		Kind:             taskKindRemoteImport,
		SourceID:         job.ID,
		Title:            fmt.Sprintf("%s 批量导入 #%d", remoteFamilyDisplayLabel(job.Family), job.ID),
		Family:           job.Family,
		Origin:           taskOriginManual,
		Status:           status,
		SourceStatus:     job.Status,
		Revision:         revision,
		StopRequested:    job.StopRequested,
		Total:            total,
		Processed:        processed,
		Succeeded:        succeeded,
		Failed:           failed,
		Skipped:          skipped,
		Unknown:          0,
		ProgressPercent:  computeProgressPercent(processed, total),
		DetailPath:       "/app/external-accounts",
		PublicReason:     reason,
		AvailableActions: actions,
		AcceptedAt:       job.CreatedAt,
		StartedAt:        job.StartedAt,
		FinishedAt:       job.FinishedAt,
		UpdatedAt:        updatedAt,
	}
}

func projectBatchReviewSummary(task models.BatchTask, latestRound *models.BatchRound, counts batchTargetAggCounts) ConsoleTaskSummary {
	status := mapBatchReviewStatus(task.Status, counts)
	processed := counts.confirmed + counts.review + counts.missed + counts.incomplete + counts.stopped
	if counts.total > 0 && processed > counts.total {
		processed = counts.total
	}
	var revision int64 = 1
	if rev := uint64(task.Revision); rev > 0 && rev <= math.MaxInt64 {
		revision = int64(rev)
	}
	title := strings.TrimSpace(task.Name)
	if title == "" {
		title = fmt.Sprintf("批量核对 #%d", task.ID)
	}
	var roundID *uint
	var checkUntil *time.Time
	startedAt := task.FirstStartedAt
	var finishedAt *time.Time
	if latestRound != nil {
		id := latestRound.ID
		roundID = &id
		cu := latestRound.CheckUntil
		checkUntil = &cu
		if startedAt == nil && !latestRound.StartedAt.IsZero() {
			st := latestRound.StartedAt
			startedAt = &st
		}
		if (task.Status == "completed" || task.Status == "stopped") && latestRound.EndedAt != nil {
			finishedAt = latestRound.EndedAt
		}
	}
	updatedAt := task.UpdatedAt
	if updatedAt.IsZero() {
		updatedAt = task.CreatedAt
	}
	actions := []string{taskActionViewDetail}
	if (task.Status == "running" || task.Status == "checking") && latestRound != nil {
		actions = append(actions, taskActionStop)
	}
	return ConsoleTaskSummary{
		TaskRef:          formatTaskRef(taskSideApp, taskKindBatchReview, task.ID),
		Side:             taskSideApp,
		Kind:             taskKindBatchReview,
		SourceID:         task.ID,
		Title:            title,
		Origin:           taskOriginManual,
		Status:           status,
		SourceStatus:     task.Status,
		Revision:         revision,
		StopRequested:    task.Status == "stopped",
		Total:            counts.total,
		Processed:        processed,
		Succeeded:        counts.confirmed,
		Failed:           counts.missed,
		Skipped:          counts.stopped,
		Unknown:          counts.review + counts.incomplete,
		ProgressPercent:  computeProgressPercent(processed, counts.total),
		RoundID:          roundID,
		CheckUntil:       checkUntil,
		DetailPath:       "/app/batch-review/" + strconv.FormatUint(uint64(task.ID), 10),
		AvailableActions: actions,
		AcceptedAt:       task.CreatedAt,
		StartedAt:        startedAt,
		FinishedAt:       finishedAt,
		UpdatedAt:        updatedAt,
	}
}

func projectDomainCheckSummary(run models.DomainCheckRun) ConsoleTaskSummary {
	origin := taskOriginSystem
	title := fmt.Sprintf("域名定时巡检 #%d", run.ID)
	if run.Trigger == jobs.DomainCheckTriggerManual {
		origin = taskOriginManual
		title = fmt.Sprintf("域名手动巡检 #%d", run.ID)
	}
	status := mapDomainCheckStatus(run)
	total := int64(max(run.Total, 0))
	processed := int64(max(run.Checked, 0))
	if total > 0 && processed > total {
		processed = total
	}
	revision := run.Revision
	if revision < 1 {
		revision = 1
	}
	startedAt := run.StartedAt
	updatedAt := run.StartedAt
	if run.FinishedAt != nil && !run.FinishedAt.IsZero() {
		updatedAt = *run.FinishedAt
	}
	return ConsoleTaskSummary{
		TaskRef:         formatTaskRef(taskSideAdmin, taskKindDomainCheck, run.ID),
		Side:            taskSideAdmin,
		Kind:            taskKindDomainCheck,
		SourceID:        run.ID,
		Title:           title,
		Origin:          origin,
		Status:          status,
		SourceStatus:    run.Status,
		Revision:        revision,
		StopRequested:   false,
		Total:           total,
		Processed:       processed,
		Succeeded:       int64(max(run.Passed, 0)),
		Failed:          int64(max(run.Failed, 0)),
		Skipped:         0,
		Unknown:         0,
		ProgressPercent: computeProgressPercent(processed, total),
		DetailPath:      "/admin/domains/inspections",
		PublicReason:    sanitizeDomainCheckPublicReason(run.ErrorMessage),
		// 共享巡检仅限只读查看，绝不授予停止或重试控制权。
		AvailableActions: []string{taskActionViewDetail},
		AcceptedAt:       run.StartedAt,
		StartedAt:        &startedAt,
		FinishedAt:       run.FinishedAt,
		UpdatedAt:        updatedAt,
	}
}

func mapExportTaskStatus(rawStatus string) string {
	switch strings.ToLower(strings.TrimSpace(rawStatus)) {
	case models.ExportStatusQueued:
		return taskStatusQueued
	case models.ExportStatusClaimed, models.ExportStatusRunning:
		return taskStatusRunning
	case models.ExportStatusWaitingWorker:
		return taskStatusWaitingWorker
	case models.ExportStatusCompleted:
		return taskStatusCompleted
	case models.ExportStatusStopped:
		return taskStatusStopped
	case models.ExportStatusFailed, models.ExportStatusInterrupted:
		return taskStatusFailed
	default:
		return taskStatusFailed
	}
}

func projectExportTaskSummary(job models.ExportJob, now time.Time, authzOK bool, authzReason string) ConsoleTaskSummary {
	status := mapExportTaskStatus(job.Status)
	fileStatus, reasonCode, downloadable := projectExportEffectiveFileStatus(job, now, authzOK, authzReason)

	total := max(job.RowCount, 0)
	processed := max(job.WrittenRows, 0)
	if total > 0 && processed > total {
		processed = total
	}
	var succeeded int64
	if status == taskStatusCompleted {
		succeeded = total
		if processed == 0 {
			processed = total
		}
	}

	revision := job.Revision
	if revision < 1 {
		revision = 1
	}
	updatedAt := job.UpdatedAt
	if updatedAt.IsZero() {
		updatedAt = job.AcceptedAt
	}

	detailPath := "/app/tasks"
	titleLabel := job.Dataset
	if meta, ok := lookupExportDataset(job.Dataset); ok {
		detailPath = meta.DetailPath
		titleLabel = meta.TitleZH
	}
	if job.Dataset == models.ExportResourceAppBatchResults && job.ParentResourceID != nil && *job.ParentResourceID > 0 {
		detailPath = "/app/batch-review/" + strconv.FormatUint(uint64(*job.ParentResourceID), 10)
	}

	actions := []string{taskActionViewDetail}
	downloadPath := ""
	if downloadable {
		actions = append(actions, taskActionDownload)
		downloadPath = fmt.Sprintf("/api/%s/exports/%d/download", job.Scope, job.ID)
	}

	var expiresAt *time.Time
	if job.ExpiresAt != nil {
		t := job.ExpiresAt.UTC()
		expiresAt = &t
	}

	return ConsoleTaskSummary{
		TaskRef:           jobs.FormatExportTaskRef(job.Scope, job.ID),
		Side:              job.Scope,
		Kind:              taskKindExport,
		SourceID:          job.ID,
		Title:             fmt.Sprintf("%s导出 (%s) #%d", titleLabel, strings.ToUpper(job.Format), job.ID),
		Origin:            taskOriginManual,
		Status:            status,
		SourceStatus:      job.Status,
		Revision:          revision,
		StopRequested:     job.StopRequested,
		Total:             total,
		Processed:         processed,
		Succeeded:         succeeded,
		Failed:            0,
		Skipped:           0,
		Unknown:           0,
		ProgressPercent:   computeProgressPercent(processed, total),
		DetailPath:        detailPath,
		PublicReason:      reasonCode,
		AvailableActions:  actions,
		FileStatus:        fileStatus,
		ExpiresAt:         expiresAt,
		Dataset:           job.Dataset,
		Format:            job.Format,
		DownloadPath:      downloadPath,
		ArtifactFilename:  job.ArtifactFilename,
		ArtifactSizeBytes: job.ArtifactSizeBytes,
		AcceptedAt:        job.AcceptedAt.UTC(),
		StartedAt:         job.StartedAt,
		FinishedAt:        job.FinishedAt,
		UpdatedAt:         updatedAt.UTC(),
	}
}

func buildTaskExportDetail(job models.ExportJob, summary ConsoleTaskSummary) taskExportDetail {
	return taskExportDetail{
		ExportID:          strconv.FormatUint(uint64(job.ID), 10),
		Dataset:           job.Dataset,
		Format:            job.Format,
		ScopeMode:         job.ScopeMode,
		RowCount:          job.RowCount,
		WrittenRows:       job.WrittenRows,
		FileStatus:        summary.FileStatus,
		ArtifactFilename:  job.ArtifactFilename,
		ArtifactSizeBytes: job.ArtifactSizeBytes,
		RetentionHours:    job.RetentionHours,
		ExpiresAt:         summary.ExpiresAt,
		DownloadPath:      summary.DownloadPath,
		Downloadable:      slices.Contains(summary.AvailableActions, taskActionDownload),
		ReasonCode:        summary.PublicReason,
		Resumable:         false,
	}
}

func mapRemoteRefreshStatus(job models.RemoteRefreshJob) string {
	switch strings.ToLower(strings.TrimSpace(job.Status)) {
	case "pending", "queued":
		return taskStatusQueued
	case "waiting_worker":
		return taskStatusWaitingWorker
	case "running":
		return taskStatusRunning
	case "stopped":
		return taskStatusStopped
	case "failed":
		return taskStatusFailed
	case "completed":
		if job.Failed > 0 || job.Unknown > 0 {
			return taskStatusPartial
		}
		return taskStatusCompleted
	default:
		return taskStatusFailed
	}
}

func mapRemoteImportStatus(job models.RemoteImportJob) string {
	switch strings.ToLower(strings.TrimSpace(job.Status)) {
	case "pending", "queued":
		return taskStatusQueued
	case "waiting_worker":
		return taskStatusWaitingWorker
	case "running":
		return taskStatusRunning
	case "stopped":
		return taskStatusStopped
	case "failed":
		return taskStatusFailed
	case "completed":
		if job.Failed > 0 || job.Rejected > 0 || job.StorageStopped > 0 || job.Degraded > 0 {
			return taskStatusPartial
		}
		return taskStatusCompleted
	default:
		return taskStatusFailed
	}
}

func mapBatchReviewStatus(rawStatus string, counts batchTargetAggCounts) string {
	switch strings.ToLower(strings.TrimSpace(rawStatus)) {
	case "draft":
		return taskStatusQueued
	case "running", "checking":
		return taskStatusRunning
	case "partial":
		return taskStatusPartial
	case "stopped":
		return taskStatusStopped
	case "completed":
		if counts.missed > 0 || counts.review > 0 || counts.incomplete > 0 {
			return taskStatusPartial
		}
		return taskStatusCompleted
	default:
		return taskStatusRunning
	}
}

func mapDomainCheckStatus(run models.DomainCheckRun) string {
	switch strings.ToLower(strings.TrimSpace(run.Status)) {
	case "pending", "queued":
		return taskStatusQueued
	case jobs.DomainCheckStatusRunning:
		return taskStatusRunning
	case jobs.DomainCheckStatusSuccess, "completed":
		if run.Failed > 0 {
			return taskStatusPartial
		}
		return taskStatusCompleted
	case jobs.DomainCheckStatusCanceled, "stopped":
		return taskStatusStopped
	case jobs.DomainCheckStatusFailed:
		return taskStatusFailed
	default:
		return taskStatusFailed
	}
}

func isTaskActiveStatus(status string) bool {
	return status == taskStatusQueued || status == taskStatusRunning || status == taskStatusWaitingWorker
}

func computeProgressPercent(processed, total int64) *int {
	if total <= 0 {
		return nil
	}
	pct64 := (processed * 100) / total
	if pct64 < 0 {
		pct64 = 0
	}
	if pct64 > 100 {
		pct64 = 100
	}
	pct := int(pct64)
	return &pct
}

func remoteFamilyDisplayLabel(family string) string {
	switch strings.ToLower(strings.TrimSpace(family)) {
	case models.RemoteFamilyOutlook:
		return "Outlook"
	case models.RemoteFamilyGmail:
		return "Gmail"
	default:
		return "外部邮箱"
	}
}

func sanitizeTaskReasonCode(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" || len(raw) > 80 {
		return ""
	}
	for i := 0; i < len(raw); i++ {
		ch := raw[i]
		if (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '_' || ch == '-' {
			continue
		}
		return ""
	}
	return raw
}

func sanitizeDomainCheckPublicReason(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	lower := strings.ToLower(trimmed)
	if strings.Contains(lower, "restart") || strings.Contains(lower, "interrupt") {
		return "DOMAIN_CHECK_INTERRUPTED"
	}
	return "DOMAIN_CHECK_ERROR"
}

func sanitizeTaskPublicError(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	lower := strings.ToLower(trimmed)
	for _, secretHint := range []string{"bearer ", "refresh_token", "client_secret", "password", "secret_cipher", "key-jovemail-"} {
		if strings.Contains(lower, secretHint) {
			return "remote provider request failed"
		}
	}
	if len(trimmed) > 200 {
		return trimmed[:200]
	}
	return trimmed
}

func buildConsoleTaskPage(all []ConsoleTaskSummary, filter taskListQueryFilter) ConsoleTaskPage {
	filtered := make([]ConsoleTaskSummary, 0, len(all))
	for _, item := range all {
		if !matchesTaskFilter(item, filter) {
			continue
		}
		filtered = append(filtered, item)
	}

	summary := computeConsoleTaskStats(filtered)
	sortConsoleTaskSummaries(filtered, filter.Sort, filter.Direction)

	total := int64(len(filtered))
	totalPages := pageCount(total, filter.PerPage)
	page := filter.Page
	if page > totalPages {
		page = totalPages
	}
	if page < 1 {
		page = 1
	}

	start := (page - 1) * filter.PerPage
	if start >= len(filtered) {
		return ConsoleTaskPage{
			Items:      []ConsoleTaskSummary{},
			Page:       page,
			PerPage:    filter.PerPage,
			Total:      total,
			TotalPages: totalPages,
			Summary:    summary,
		}
	}
	end := start + filter.PerPage
	if end > len(filtered) {
		end = len(filtered)
	}
	pageItems := make([]ConsoleTaskSummary, end-start)
	copy(pageItems, filtered[start:end])

	return ConsoleTaskPage{
		Items:      pageItems,
		Page:       page,
		PerPage:    filter.PerPage,
		Total:      total,
		TotalPages: totalPages,
		Summary:    summary,
	}
}

func buildTaskStreamSnapshot(side string, all []ConsoleTaskSummary, now time.Time) taskStreamSnapshot {
	summary := computeConsoleTaskStats(all)
	active := make([]ConsoleTaskSummary, 0)
	for _, item := range all {
		if isTaskActiveStatus(item.Status) {
			active = append(active, item)
		}
	}
	sortConsoleTaskSummaries(active, "accepted_at", "desc")
	if len(active) > 50 {
		active = active[:50]
	}
	return taskStreamSnapshot{
		Side:       side,
		Items:      active,
		Summary:    summary,
		ServerTime: now.UTC().Format(time.RFC3339),
	}
}

func matchesTaskFilter(item ConsoleTaskSummary, filter taskListQueryFilter) bool {
	if filter.Kind != "" && item.Kind != filter.Kind {
		return false
	}
	if filter.Status != "" && item.Status != filter.Status {
		return false
	}
	if filter.Family != "" && item.Family != filter.Family {
		return false
	}
	if filter.Origin != "" && item.Origin != filter.Origin {
		return false
	}
	acceptedUTC := item.AcceptedAt.UTC()
	if filter.CreatedFrom != nil && acceptedUTC.Before(*filter.CreatedFrom) {
		return false
	}
	if filter.CreatedBefore != nil && !acceptedUTC.Before(*filter.CreatedBefore) {
		return false
	}
	if filter.Q != "" {
		if _, ok := parseConsolePositiveInt64(filter.Q); ok && strconv.FormatUint(uint64(item.SourceID), 10) == filter.Q {
			return true
		}
		needle := strings.ToLower(filter.Q)
		if strings.Contains(strings.ToLower(item.TaskRef), needle) ||
			strings.Contains(strings.ToLower(item.Title), needle) ||
			strings.Contains(strings.ToLower(item.Family), needle) ||
			strings.Contains(strings.ToLower(item.Origin), needle) ||
			strings.Contains(strings.ToLower(item.Dataset), needle) ||
			strings.Contains(strings.ToLower(item.Format), needle) {
			return true
		}
		return false
	}
	return true
}

func computeConsoleTaskStats(items []ConsoleTaskSummary) ConsoleTaskStatsSummary {
	var stats ConsoleTaskStatsSummary
	stats.Total = int64(len(items))
	for _, item := range items {
		switch item.Status {
		case taskStatusQueued, taskStatusRunning, taskStatusWaitingWorker:
			stats.Active++
		case taskStatusCompleted:
			stats.Completed++
		case taskStatusPartial, taskStatusFailed:
			stats.Attention++
		case taskStatusStopped, taskStatusExpired:
			stats.Stopped++
		}
	}
	return stats
}

func taskStatusSortRank(status string) int {
	switch status {
	case taskStatusRunning:
		return 1
	case taskStatusWaitingWorker:
		return 2
	case taskStatusQueued:
		return 3
	case taskStatusPartial:
		return 4
	case taskStatusFailed:
		return 5
	case taskStatusStopped:
		return 6
	case taskStatusExpired:
		return 7
	case taskStatusCompleted:
		return 8
	default:
		return 9
	}
}

func sortConsoleTaskSummaries(items []ConsoleTaskSummary, sortKey, direction string) {
	desc := direction != "asc"
	slices.SortStableFunc(items, func(a, b ConsoleTaskSummary) int {
		var primary int
		switch sortKey {
		case "updated_at":
			primary = a.UpdatedAt.UTC().Compare(b.UpdatedAt.UTC())
		case "status":
			primary = cmp.Compare(taskStatusSortRank(a.Status), taskStatusSortRank(b.Status))
		default:
			primary = a.AcceptedAt.UTC().Compare(b.AcceptedAt.UTC())
		}
		if primary != 0 {
			if desc {
				return -primary
			}
			return primary
		}
		// 稳定补键：(accepted_at, kind, source_id)
		if c := a.AcceptedAt.UTC().Compare(b.AcceptedAt.UTC()); c != 0 {
			if desc {
				return -c
			}
			return c
		}
		if c := cmp.Compare(a.Kind, b.Kind); c != 0 {
			if desc {
				return -c
			}
			return c
		}
		if c := cmp.Compare(a.SourceID, b.SourceID); c != 0 {
			if desc {
				return -c
			}
			return c
		}
		return 0
	})
}
