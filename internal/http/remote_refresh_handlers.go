package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/remotesync"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

const (
	remoteRefreshBatchLimit       = 50
	remoteRefreshPreviewMaxSelect = 500
	remoteRefreshRequestIDMaxLen  = 128
)

var remoteRefreshRequestIDPattern = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$`)

type createRemoteRefreshJobRequest struct {
	Family        string          `json:"family"`
	ConnectionIDs json.RawMessage `json:"connection_ids"`
	OnlyFailed    *bool           `json:"only_failed"`
	Concurrency   int             `json:"concurrency"`
	RequestID     string          `json:"request_id"`
}

type externalAccountsRefreshPreviewRequest struct {
	ScopeMode     string `json:"scope_mode"`
	ConnectionIDs []uint `json:"connection_ids"`
	Family        string `json:"family"`
	GroupID       *uint  `json:"group_id"`
	Ungrouped     bool   `json:"ungrouped"`
	TagID         *uint  `json:"tag_id"`
	Status        string `json:"status"`
	OnlyFailed    bool   `json:"only_failed"`
	Q             string `json:"q"`
	CreatedFrom   string `json:"created_from"`
	CreatedBefore string `json:"created_before"`
}

type externalAccountsRefreshPreviewGroup struct {
	Family             string `json:"family"`
	EligibleCount      int    `json:"eligible_count"`
	ConnectionIDs      []uint `json:"connection_ids"`
	ExceedsSingleBatch bool   `json:"exceeds_single_batch"`
}

type externalAccountsRefreshPreviewResponse struct {
	ScopeMode                   string                                `json:"scope_mode"`
	TotalMatched                int                                   `json:"total_matched"`
	EligibleCount               int                                   `json:"eligible_count"`
	RejectedCount               int                                   `json:"rejected_count"`
	CrossPageExecutionSupported bool                                  `json:"cross_page_execution_supported"`
	MaxBatchSize                int                                   `json:"max_batch_size"`
	Groups                      []externalAccountsRefreshPreviewGroup `json:"groups"`
}

func computeRefreshJobFingerprint(family string, selectedIDs []uint, onlyFailed bool, concurrency int) string {
	sorted := append([]uint(nil), selectedIDs...)
	slices.Sort(sorted)
	var b strings.Builder
	b.Grow(64 + len(sorted)*8)
	b.WriteString("v1|family=")
	b.WriteString(family)
	b.WriteString("|ids=")
	for i, id := range sorted {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(strconv.FormatUint(uint64(id), 10))
	}
	b.WriteString("|only_failed=")
	b.WriteString(strconv.FormatBool(onlyFailed))
	b.WriteString("|concurrency=")
	b.WriteString(strconv.Itoa(concurrency))
	sum := sha256.Sum256([]byte(b.String()))
	return hex.EncodeToString(sum[:])
}

// loadOwnedRefreshJob returns a job only when both owner and family match.
// Family mismatch is indistinguishable from missing (not-found).
func (h *Handler) loadOwnedRefreshJob(ownerID, jobID uint, family string) (*models.RemoteRefreshJob, error) {
	var job models.RemoteRefreshJob
	err := h.DB.Where("id = ? AND owner_id = ? AND family = ?", jobID, ownerID, family).First(&job).Error
	if err != nil {
		return nil, err
	}
	return &job, nil
}

func parseRefreshJobID(c *gin.Context) (uint, bool) {
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil || id == 0 {
		fail(c, http.StatusNotFound, "refresh job not found")
		return 0, false
	}
	return uint(id), true
}

// createRemoteRefreshJob starts a production bulk sync for up to tens of thousands of connections.
// Concurrency default 20, max 50; progress via text/event-stream endpoint.
// Body.family is required and scopes which connections may be selected.
func (h *Handler) createRemoteRefreshJob(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	// 省略 only_failed 时默认 false，显式 null 不能清空筛选条件。
	req := createRemoteRefreshJobRequest{OnlyFailed: new(bool)}
	decoder := json.NewDecoder(c.Request.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&req); err != nil || req.OnlyFailed == nil || decoder.Decode(new(any)) != io.EOF {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	family := strings.TrimSpace(req.Family)
	if !models.IsManagedRemoteFamily(family) {
		fail(c, http.StatusBadRequest, "family must be gmail or outlook")
		return
	}
	kinds := models.ProviderKindsForFamily(family)
	if len(kinds) == 0 {
		fail(c, http.StatusBadRequest, "unsupported provider family")
		return
	}

	reqID := strings.TrimSpace(req.RequestID)
	if reqID != "" && (len(reqID) > remoteRefreshRequestIDMaxLen || !remoteRefreshRequestIDPattern.MatchString(reqID)) {
		fail(c, http.StatusBadRequest, "invalid request_id")
		return
	}

	concurrency := req.Concurrency
	if concurrency <= 0 {
		concurrency = 20
	}
	if concurrency > 50 {
		concurrency = 50
	}

	query := models.ScopeAccessibleRemoteConnections(h.DB, user.ID, family).
		Where("provider_kind IN ?", kinds).
		Where("access_mode = ? OR access_mode = '' OR access_mode IS NULL", models.RemoteAccessModeSelfBound)
	var uniqueSelected []uint
	// 只有省略字段才允许按整个厂商范围刷新，显式选择无效时不能扩大范围。
	if req.ConnectionIDs != nil {
		var selected []uint
		if err := json.Unmarshal(req.ConnectionIDs, &selected); err != nil || len(selected) == 0 {
			fail(c, http.StatusBadRequest, "invalid connection_ids")
			return
		}
		for _, id := range selected {
			if id == 0 || uint64(id) > math.MaxInt64 {
				fail(c, http.StatusBadRequest, "invalid connection_ids")
				return
			}
		}
		uniqueSelected = uniqueUints(selected, 0)
		query = query.Where("id IN ?", uniqueSelected)
	}
	if *req.OnlyFailed {
		query = query.Where("status IN ?", []string{"reauthorization_required", "degraded", "error", "failed"})
	}

	var fingerprint string
	if reqID != "" {
		fingerprint = computeRefreshJobFingerprint(family, uniqueSelected, *req.OnlyFailed, concurrency)
		var existing models.RemoteRefreshJob
		err := h.DB.Where("owner_id = ? AND family = ? AND request_id = ?", user.ID, family, reqID).First(&existing).Error
		if err == nil {
			if existing.RequestFingerprint != fingerprint {
				failWithCode(c, http.StatusConflict, ErrorCodeIdempotencyConflict, "request_id already used with different parameters")
				return
			}
			writeJSON(c, http.StatusAccepted, gin.H{"job": existing, "idempotent": true})
			return
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusInternalServerError, "refresh operation failed")
			return
		}
	}

	var connections []models.RemoteConnection
	if err := query.Order("id asc").Find(&connections).Error; err != nil {
		fail(c, http.StatusInternalServerError, "refresh operation failed")
		return
	}
	if len(connections) == 0 {
		fail(c, http.StatusBadRequest, "no connections matched")
		return
	}

	now := time.Now()
	job := models.RemoteRefreshJob{
		OwnerID:            user.ID,
		Family:             family,
		RequestID:          reqID,
		RequestFingerprint: fingerprint,
		Status:             "running",
		Total:              len(connections),
		Concurrency:        concurrency,
		StartedAt:          &now,
	}
	if err := h.DB.Create(&job).Error; err != nil {
		if reqID != "" && (errors.Is(err, gorm.ErrDuplicatedKey) || isUniqueViolation(err)) {
			var existing models.RemoteRefreshJob
			if lookupErr := h.DB.Where("owner_id = ? AND family = ? AND request_id = ?", user.ID, family, reqID).First(&existing).Error; lookupErr == nil {
				if existing.RequestFingerprint != fingerprint {
					failWithCode(c, http.StatusConflict, ErrorCodeIdempotencyConflict, "request_id already used with different parameters")
					return
				}
				writeJSON(c, http.StatusAccepted, gin.H{"job": existing, "idempotent": true})
				return
			}
		}
		fail(c, http.StatusInternalServerError, "refresh operation failed")
		return
	}

	// Snapshot IDs for background worker (do not hold request context forever).
	ids := make([]uint, 0, len(connections))
	addrByID := make(map[uint]string, len(connections))
	for _, conn := range connections {
		ids = append(ids, conn.ID)
		addrByID[conn.ID] = conn.Address
	}
	go h.runRemoteRefreshJob(job.ID, user.ID, family, ids, addrByID, concurrency)
	created(c, job)
}

// previewExternalAccountsRefresh 返回外部账号批量刷新范围预览（仅限本人 self_bound 连接，按厂商分组）。
// 当某厂商命中超过单批上限（50）时标记 exceeds_single_batch=true 且 connection_ids=[]，跨页新执行留 T15 验收。
func (h *Handler) previewExternalAccountsRefresh(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var req externalAccountsRefreshPreviewRequest
	if err := decodeStrictJSON(c, &req); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	scopeMode := strings.ToLower(strings.TrimSpace(req.ScopeMode))
	if scopeMode != ConsoleScopeModeMatching && scopeMode != ConsoleScopeModeSelected {
		fail(c, http.StatusBadRequest, "scope_mode must be matching or selected")
		return
	}
	family := strings.ToLower(strings.TrimSpace(req.Family))
	switch family {
	case "", "all":
		family = ""
	case models.RemoteFamilyGmail, models.RemoteFamilyOutlook:
	default:
		fail(c, http.StatusBadRequest, "family must be all, gmail, or outlook")
		return
	}
	statusFilter := strings.ToLower(strings.TrimSpace(req.Status))
	switch statusFilter {
	case "", "all":
		statusFilter = ""
	case "healthy", "reauth", "error", "ok", "paused", "syncing":
	default:
		fail(c, http.StatusBadRequest, "invalid status filter")
		return
	}
	if req.GroupID != nil && *req.GroupID == 0 {
		fail(c, http.StatusBadRequest, "invalid group_id")
		return
	}
	if req.Ungrouped && req.GroupID != nil {
		fail(c, http.StatusBadRequest, "ungrouped and group_id cannot be combined")
		return
	}
	if req.TagID != nil && *req.TagID == 0 {
		fail(c, http.StatusBadRequest, "invalid tag_id")
		return
	}
	q, err := parseConsoleSearch(req.Q)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	fromTime, beforeTime, err := parseConsoleTimeRange(req.CreatedFrom, req.CreatedBefore, adminRemoteInventoryDatasetSpec)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}

	var uniqueSelected []uint
	if scopeMode == ConsoleScopeModeSelected {
		if len(req.ConnectionIDs) == 0 || len(req.ConnectionIDs) > remoteRefreshPreviewMaxSelect {
			fail(c, http.StatusBadRequest, "connection_ids must contain 1 to 500 positive integers")
			return
		}
		for _, id := range req.ConnectionIDs {
			if id == 0 || uint64(id) > math.MaxInt64 {
				fail(c, http.StatusBadRequest, "invalid connection_ids")
				return
			}
		}
		uniqueSelected = uniqueUints(req.ConnectionIDs, 0)
	} else if len(req.ConnectionIDs) > 0 {
		fail(c, http.StatusBadRequest, "matching scope must not include connection_ids")
		return
	}

	managedKinds := append(models.ProviderKindsForFamily(models.RemoteFamilyOutlook), models.ProviderKindsForFamily(models.RemoteFamilyGmail)...)
	base := h.DB.Model(&models.RemoteConnection{}).
		Where("remote_connections.owner_id = ?", user.ID).
		Where("remote_connections.access_mode = ? OR remote_connections.access_mode = '' OR remote_connections.access_mode IS NULL", models.RemoteAccessModeSelfBound).
		Where("remote_connections.provider_kind IN ?", managedKinds)

	if scopeMode == ConsoleScopeModeSelected {
		base = base.Where("remote_connections.id IN ?", uniqueSelected)
	} else {
		if family != "" {
			base = base.Where("remote_connections.provider_kind IN ?", models.ProviderKindsForFamily(family))
		}
		if req.GroupID != nil {
			base = base.Where("remote_connections.group_id = ?", *req.GroupID)
		} else if req.Ungrouped {
			base = base.Where("remote_connections.group_id IS NULL")
		}
		if req.TagID != nil {
			base = base.Where(
				"EXISTS (SELECT 1 FROM remote_connection_tag_joins WHERE remote_connection_tag_joins.remote_connection_id = remote_connections.id AND remote_connection_tag_joins.remote_connection_tag_id = ?)",
				*req.TagID,
			)
		}
		switch statusFilter {
		case "healthy", "ok":
			base = base.Where("LOWER(remote_connections.status) IN ?", []string{"healthy", "ok", "ready", "synced"})
		case "reauth":
			base = base.Where("LOWER(remote_connections.status) IN ?", []string{"reauthorization_required", "reauth_required"})
		case "error":
			base = base.Where("LOWER(remote_connections.status) NOT IN ?", []string{"healthy", "ok", "ready", "synced", "reauthorization_required", "reauth_required"})
		case "paused":
			base = base.Where("LOWER(remote_connections.status) = ?", "paused")
		case "syncing":
			base = base.Where("LOWER(remote_connections.status) = ?", "syncing")
		}
		if req.OnlyFailed {
			base = base.Where("remote_connections.status IN ?", []string{"reauthorization_required", "degraded", "error", "failed"})
		}
		if q != "" {
			like := likeContainsLiteral(strings.ToLower(q))
			base = base.Where(
				"(LOWER(remote_connections.address) LIKE ?"+likeEscapeClause+
					" OR LOWER(remote_connections.display_name) LIKE ?"+likeEscapeClause+
					" OR LOWER(remote_connections.note) LIKE ?"+likeEscapeClause+
					" OR EXISTS (SELECT 1 FROM remote_connection_groups g WHERE g.id = remote_connections.group_id AND g.owner_id = remote_connections.owner_id AND LOWER(g.name) LIKE ?"+likeEscapeClause+")"+
					" OR EXISTS (SELECT 1 FROM remote_connection_tag_joins tj INNER JOIN remote_connection_tags t ON t.id = tj.remote_connection_tag_id WHERE tj.remote_connection_id = remote_connections.id AND t.owner_id = remote_connections.owner_id AND LOWER(t.name) LIKE ?"+likeEscapeClause+"))",
				like, like, like, like, like,
			)
		}
		base = applyConsoleTimeRange(base, "remote_connections.created_at", fromTime, beforeTime)
	}

	type previewRow struct {
		ID           uint
		ProviderKind string
	}
	var rows []previewRow
	if err := base.Select("remote_connections.id", "remote_connections.provider_kind").Order("remote_connections.id asc").Find(&rows).Error; err != nil {
		fail(c, http.StatusInternalServerError, "refresh preview failed")
		return
	}

	byFamily := map[string][]uint{
		models.RemoteFamilyOutlook: {},
		models.RemoteFamilyGmail:   {},
	}
	for _, row := range rows {
		fam := models.RemoteProviderFamily(row.ProviderKind)
		if fam == models.RemoteFamilyOutlook || fam == models.RemoteFamilyGmail {
			byFamily[fam] = append(byFamily[fam], row.ID)
		}
	}

	groups := make([]externalAccountsRefreshPreviewGroup, 0, 2)
	for _, fam := range []string{models.RemoteFamilyOutlook, models.RemoteFamilyGmail} {
		famIDs := byFamily[fam]
		if len(famIDs) == 0 {
			continue
		}
		exceeds := len(famIDs) > remoteRefreshBatchLimit
		outIDs := famIDs
		if exceeds {
			outIDs = []uint{}
		}
		groups = append(groups, externalAccountsRefreshPreviewGroup{
			Family:             fam,
			EligibleCount:      len(famIDs),
			ConnectionIDs:      outIDs,
			ExceedsSingleBatch: exceeds,
		})
	}

	eligibleCount := len(rows)
	rejectedCount := 0
	if scopeMode == ConsoleScopeModeSelected {
		rejectedCount = len(uniqueSelected) - eligibleCount
	}
	ok(c, externalAccountsRefreshPreviewResponse{
		ScopeMode:                   scopeMode,
		TotalMatched:                eligibleCount,
		EligibleCount:               eligibleCount,
		RejectedCount:               rejectedCount,
		CrossPageExecutionSupported: false,
		MaxBatchSize:                remoteRefreshBatchLimit,
		Groups:                      groups,
	})
}

func (h *Handler) runRemoteRefreshJob(jobID, ownerID uint, family string, connectionIDs []uint, addrByID map[uint]string, concurrency int) {
	ctx := context.Background()
	runner := h.newRemoteSyncRunner()
	sem := make(chan struct{}, concurrency)
	var wait sync.WaitGroup
	var interrupted atomic.Bool

	for _, id := range connectionIDs {
		// 取得并发名额后再查终止标记，不能在等待期间多派一次。
		sem <- struct{}{}
		var job models.RemoteRefreshJob
		err := h.DB.Select("status", "stop_requested").Where("id = ? AND owner_id = ? AND family = ?", jobID, ownerID, family).First(&job).Error
		if err != nil || job.Status != "running" || job.StopRequested || interrupted.Load() {
			<-sem
			if err != nil {
				interrupted.Store(true)
			}
			break
		}
		wait.Add(1)
		go func(connectionID uint) {
			defer wait.Done()
			defer func() { <-sem }()
			logRow := models.RemoteRefreshLog{
				JobID:        jobID,
				OwnerID:      ownerID,
				ConnectionID: connectionID,
				Address:      addrByID[connectionID],
				Status:       "error",
				CreatedAt:    time.Now(),
			}
			defer func() {
				if err := h.recordRefreshOutcome(&logRow); err != nil {
					interrupted.Store(true)
					slog.Warn("refresh result was not recorded", "job_id", jobID, "connection_id", connectionID)
				}
			}()
			access, accessErr := models.LookupManagedRemoteConnection(h.DB, ownerID, connectionID, family)
			if accessErr != nil {
				logRow.Status = "not_found"
				logRow.Error = "connection no longer available"
				return
			}
			result, err := runner.SyncConnection(ctx, access.Connection.ID, ownerID)
			logRow.Imported = result.Imported
			logRow.Source = result.Status
			if err != nil {
				public, status := remotesync.ClassifyRemoteError(err)
				if status == "" {
					status = "error"
				}
				logRow.Error = public
				logRow.Status = status
				if logRow.Source == "" {
					logRow.Source = "sync"
				}
			} else {
				logRow.Status = "success"
				if !result.Complete {
					logRow.Status = result.StoppedReason
				}
			}
		}(id)
	}
	wait.Wait()
	status := "completed"
	if interrupted.Load() {
		status = "failed"
	}
	if err := h.DB.Model(&models.RemoteRefreshJob{}).Where("id = ? AND owner_id = ? AND status = ?", jobID, ownerID, "running").Updates(map[string]any{
		"status": gorm.Expr("CASE WHEN stop_requested THEN 'stopped' ELSE ? END", status), "finished_at": time.Now(),
	}).Error; err != nil {
		slog.Warn("refresh job finalization failed", "job_id", jobID)
	}
}

// 日志与进度同事务递增，慢请求不能用先前读到的计数覆盖新结果。
func (h *Handler) recordRefreshOutcome(row *models.RemoteRefreshLog) error {
	column := "failed"
	if row.Status == "success" {
		column = "succeeded"
	}
	return h.DB.Transaction(func(tx *gorm.DB) error {
		res := tx.Model(&models.RemoteRefreshJob{}).Where("id = ? AND owner_id = ? AND status = ? AND succeeded + failed < total", row.JobID, row.OwnerID, "running").Update(column, gorm.Expr(column+" + 1"))
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected != 1 {
			return gorm.ErrRecordNotFound
		}
		return tx.Create(row).Error
	})
}

func (h *Handler) getRemoteRefreshJob(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	family, okFamily := requireRemoteFamilyQuery(c)
	if !okFamily {
		return
	}
	id, okID := parseRefreshJobID(c)
	if !okID {
		return
	}
	job, err := h.loadOwnedRefreshJob(user.ID, id, family)
	if err != nil {
		fail(c, http.StatusNotFound, "refresh job not found")
		return
	}
	ok(c, job)
}

func (h *Handler) stopRemoteRefreshJob(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	family, okFamily := requireRemoteFamilyQuery(c)
	if !okFamily {
		return
	}
	id, okID := parseRefreshJobID(c)
	if !okID {
		return
	}
	res := h.DB.Model(&models.RemoteRefreshJob{}).
		Where("id = ? AND owner_id = ? AND family = ? AND status = ?", id, user.ID, family, "running").
		Updates(map[string]any{"stop_requested": true})
	if res.Error != nil {
		fail(c, http.StatusInternalServerError, "refresh update failed")
		return
	}
	if res.RowsAffected == 0 {
		fail(c, http.StatusNotFound, "running refresh job not found")
		return
	}
	ok(c, gin.H{"ok": true, "stop_requested": true})
}

func (h *Handler) streamRemoteRefreshJob(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	family, okFamily := requireRemoteFamilyQuery(c)
	if !okFamily {
		return
	}
	id, okID := parseRefreshJobID(c)
	if !okID {
		return
	}
	job, err := h.loadOwnedRefreshJob(user.ID, id, family)
	if err != nil {
		fail(c, http.StatusNotFound, "refresh job not found")
		return
	}
	c.Writer.Header().Set("Content-Type", "text/event-stream")
	c.Writer.Header().Set("Cache-Control", "no-cache")
	c.Writer.Header().Set("Connection", "keep-alive")
	flusher, okFlush := c.Writer.(http.Flusher)
	if !okFlush {
		fail(c, http.StatusInternalServerError, "streaming unsupported")
		return
	}
	ctx := c.Request.Context()
	send := func(event string, data any) bool {
		if ctx.Err() != nil {
			return false
		}
		payload, err := json.Marshal(data)
		if err != nil {
			return false
		}
		_, err = fmt.Fprintf(c.Writer, "event: %s\ndata: %s\n\n", event, payload)
		return err == nil
	}
	const batch = 100
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	var lastLogID uint
	for {
		terminal := job.Status == "completed" || job.Status == "failed" || job.Status == "stopped"
		// 先排尽终态日志，避免客户端收到终态 job 后取消订阅。
		if !terminal && !send("job", job) {
			return
		}
		for {
			var logs []models.RemoteRefreshLog
			if err := h.DB.WithContext(ctx).Where("job_id = ? AND owner_id = ? AND id > ?", id, user.ID, lastLogID).Order("id asc").Limit(batch).Find(&logs).Error; err != nil {
				if !c.Writer.Written() {
					fail(c, http.StatusInternalServerError, "refresh logs unavailable")
				}
				return
			}
			for _, row := range logs {
				if !send("log", row) {
					return
				}
				lastLogID = row.ID
			}
			flusher.Flush()
			if !terminal || len(logs) < batch {
				break
			}
		}
		if terminal {
			if send("job", job) && send("done", job) {
				flusher.Flush()
			}
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			job, err = h.loadOwnedRefreshJob(user.ID, id, family)
			if err != nil {
				return
			}
		}
	}
}

func (h *Handler) listRemoteRefreshJobs(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	family, okFamily := requireRemoteFamilyQuery(c)
	if !okFamily {
		return
	}
	limit := parseLimit(c.Query("limit"), 20, 100)
	// Filter by family before limit so other-family jobs cannot push this panel out of the window.
	query := h.DB.Where("owner_id = ? AND family = ?", user.ID, family)
	if reqID := strings.TrimSpace(c.Query("request_id")); reqID != "" {
		query = query.Where("request_id = ?", reqID)
	}
	var jobs []models.RemoteRefreshJob
	if err := query.
		Order("id desc").
		Limit(limit).
		Find(&jobs).Error; err != nil {
		fail(c, http.StatusInternalServerError, "refresh operation failed")
		return
	}
	ok(c, jobs)
}

func (h *Handler) listRemoteRefreshLogs(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	family, okFamily := requireRemoteFamilyQuery(c)
	if !okFamily {
		return
	}
	query := h.DB.Where("owner_id = ?", user.ID)
	if jobIDRaw := strings.TrimSpace(c.Query("job_id")); jobIDRaw != "" {
		jobID, err := strconv.ParseUint(jobIDRaw, 10, 64)
		if err != nil || jobID == 0 {
			fail(c, http.StatusNotFound, "refresh job not found")
			return
		}
		if _, err := h.loadOwnedRefreshJob(user.ID, uint(jobID), family); err != nil {
			// Owner-scoped but wrong family must look like not-found.
			fail(c, http.StatusNotFound, "refresh job not found")
			return
		}
		query = query.Where("job_id = ?", jobID)
	} else {
		// Restrict to jobs of the requested family when listing without job_id.
		sub := h.DB.Model(&models.RemoteRefreshJob{}).
			Select("id").
			Where("owner_id = ? AND family = ?", user.ID, family)
		query = query.Where("job_id IN (?)", sub)
	}
	if status := strings.TrimSpace(c.Query("status")); status != "" {
		query = query.Where("status = ?", status)
	}
	if raw := c.Query("before_id"); raw != "" {
		before, err := strconv.ParseUint(raw, 10, 63)
		if err != nil || before == 0 {
			fail(c, http.StatusBadRequest, "invalid before_id")
			return
		}
		query = query.Where("id < ?", before)
	}
	limit := parseLimit(c.Query("limit"), 100, 500)
	var logs []models.RemoteRefreshLog
	if err := query.Order("id desc").Limit(limit).Find(&logs).Error; err != nil {
		fail(c, http.StatusInternalServerError, "refresh operation failed")
		return
	}
	ok(c, logs)
}
