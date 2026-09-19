package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/remotesync"

	"github.com/gin-gonic/gin"
)

type createRemoteRefreshJobRequest struct {
	Family        string `json:"family"`
	ConnectionIDs []uint `json:"connection_ids"`
	OnlyFailed    bool   `json:"only_failed"`
	Concurrency   int    `json:"concurrency"`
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
	var req createRemoteRefreshJobRequest
	_ = c.ShouldBindJSON(&req)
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
	if len(req.ConnectionIDs) > 0 {
		ids := uniqueUints(req.ConnectionIDs, 0)
		query = query.Where("id IN ?", ids)
	}
	if req.OnlyFailed {
		query = query.Where("status IN ?", []string{"reauthorization_required", "degraded", "error", "failed"})
	}
	var connections []models.RemoteConnection
	if err := query.Order("id asc").Find(&connections).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if len(connections) == 0 {
		fail(c, http.StatusBadRequest, "no connections matched")
		return
	}

	now := time.Now()
	job := models.RemoteRefreshJob{
		OwnerID:     user.ID,
		Family:      family,
		Status:      "running",
		Total:       len(connections),
		Concurrency: concurrency,
		StartedAt:   &now,
	}
	if err := h.DB.Create(&job).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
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

func (h *Handler) runRemoteRefreshJob(jobID, ownerID uint, family string, connectionIDs []uint, addrByID map[uint]string, concurrency int) {
	ctx := context.Background()
	runner := h.newRemoteSyncRunner()
	sem := make(chan struct{}, concurrency)
	var wait sync.WaitGroup
	var succeeded, failed int64

	for _, id := range connectionIDs {
		// Cooperative stop.
		var job models.RemoteRefreshJob
		if err := h.DB.First(&job, "id = ? AND owner_id = ?", jobID, ownerID).Error; err == nil && job.StopRequested {
			break
		}
		wait.Add(1)
		sem <- struct{}{}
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
			access, accessErr := models.LookupManagedRemoteConnection(h.DB, ownerID, connectionID, family)
			if accessErr != nil {
				logRow.Status = "not_found"
				logRow.Error = "connection no longer available"
				atomic.AddInt64(&failed, 1)
				_ = h.DB.Create(&logRow).Error
				_ = h.DB.Model(&models.RemoteRefreshJob{}).Where("id = ?", jobID).Updates(map[string]any{
					"succeeded": atomic.LoadInt64(&succeeded),
					"failed":    atomic.LoadInt64(&failed),
				}).Error
				return
			}
			result, err := runner.SyncConnection(ctx, access.Connection.ID, ownerID)
			if err != nil {
				public, status := remotesync.ClassifyRemoteError(err)
				if status == "" {
					status = "error"
				}
				logRow.Error = public
				logRow.Status = status
				logRow.Source = result.Status
				if logRow.Source == "" {
					logRow.Source = "sync"
				}
				atomic.AddInt64(&failed, 1)
			} else {
				logRow.Status = "success"
				logRow.Imported = result.Imported
				logRow.Source = result.Status
				atomic.AddInt64(&succeeded, 1)
			}
			_ = h.DB.Create(&logRow).Error
			_ = h.DB.Model(&models.RemoteRefreshJob{}).Where("id = ?", jobID).Updates(map[string]any{
				"succeeded": atomic.LoadInt64(&succeeded),
				"failed":    atomic.LoadInt64(&failed),
			}).Error
		}(id)
	}
	wait.Wait()
	finished := time.Now()
	status := "completed"
	var job models.RemoteRefreshJob
	if err := h.DB.First(&job, "id = ?", jobID).Error; err == nil && job.StopRequested {
		status = "stopped"
	}
	_ = h.DB.Model(&models.RemoteRefreshJob{}).Where("id = ?", jobID).Updates(map[string]any{
		"status":      status,
		"succeeded":   atomic.LoadInt64(&succeeded),
		"failed":      atomic.LoadInt64(&failed),
		"finished_at": finished,
	}).Error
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
		fail(c, http.StatusInternalServerError, res.Error.Error())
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
	ticker := time.NewTicker(1 * time.Second)
	defer ticker.Stop()
	lastLogID := uint(0)
	for {
		select {
		case <-c.Request.Context().Done():
			return
		case <-ticker.C:
			// Re-load with owner+family so a cross-family ID cannot keep streaming.
			fresh, loadErr := h.loadOwnedRefreshJob(user.ID, id, family)
			if loadErr != nil {
				return
			}
			job = fresh
			payload, _ := json.Marshal(job)
			fmt.Fprintf(c.Writer, "event: job\ndata: %s\n\n", payload)
			var logs []models.RemoteRefreshLog
			if err := h.DB.Where("job_id = ? AND id > ?", id, lastLogID).Order("id asc").Limit(100).Find(&logs).Error; err == nil {
				for _, logRow := range logs {
					lastLogID = logRow.ID
					rowJSON, _ := json.Marshal(logRow)
					fmt.Fprintf(c.Writer, "event: log\ndata: %s\n\n", rowJSON)
				}
			}
			flusher.Flush()
			if job.Status == "completed" || job.Status == "stopped" || job.Status == "failed" {
				fmt.Fprintf(c.Writer, "event: done\ndata: %s\n\n", payload)
				flusher.Flush()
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
	var jobs []models.RemoteRefreshJob
	if err := h.DB.Where("owner_id = ? AND family = ?", user.ID, family).
		Order("id desc").
		Limit(limit).
		Find(&jobs).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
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
	limit := parseLimit(c.Query("limit"), 100, 500)
	var logs []models.RemoteRefreshLog
	if err := query.Order("id desc").Limit(limit).Find(&logs).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, logs)
}
