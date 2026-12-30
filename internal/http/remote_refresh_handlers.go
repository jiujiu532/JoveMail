package httpapi

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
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

	"jovemail/internal/jobs"
	"jovemail/internal/models"
	"jovemail/internal/remotesync"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	remoteRefreshBatchLimit          = 50
	remoteRefreshPreviewMaxSelect    = 500
	remoteRefreshRequestIDMaxLen     = 128
	remoteRefreshPreviewTokenTTL     = 10 * time.Minute
	remoteRefreshItemInsertBatchSize = 500
	remoteRefreshPreviewTokenVersion = 1
)

var (
	remoteRefreshRequestIDPattern = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$`)

	fallbackRefreshPreviewKeyOnce sync.Once
	fallbackRefreshPreviewKeyVal  []byte

	errRefreshPreviewScopeChanged = errors.New("refresh target scope changed")
	errRefreshIdempotencyConflict = errors.New("refresh request_id conflict")
)

type createRemoteRefreshJobRequest struct {
	Family        string          `json:"family"`
	ConnectionIDs json.RawMessage `json:"connection_ids"`
	PreviewToken  string          `json:"preview_token"`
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
	TargetHash         string `json:"target_hash,omitempty"`
}

type externalAccountsRefreshPreviewResponse struct {
	ScopeMode                   string                                `json:"scope_mode"`
	TotalMatched                int                                   `json:"total_matched"`
	EligibleCount               int                                   `json:"eligible_count"`
	RejectedCount               int                                   `json:"rejected_count"`
	CrossPageExecutionSupported bool                                  `json:"cross_page_execution_supported"`
	MaxBatchSize                int                                   `json:"max_batch_size"`
	PreviewToken                string                                `json:"preview_token,omitempty"`
	Groups                      []externalAccountsRefreshPreviewGroup `json:"groups"`
}

type refreshPreviewFamilySnapshot struct {
	Count      int    `json:"c"`
	TargetHash string `json:"h"`
}

type refreshPreviewTokenPayload struct {
	Version       int                                     `json:"v"`
	OwnerID       uint                                    `json:"oid"`
	ScopeMode     string                                  `json:"sm"`
	Family        string                                  `json:"fam,omitempty"`
	GroupID       *uint                                   `json:"gid,omitempty"`
	Ungrouped     bool                                    `json:"ug,omitempty"`
	TagID         *uint                                   `json:"tid,omitempty"`
	Status        string                                  `json:"st,omitempty"`
	OnlyFailed    bool                                    `json:"of,omitempty"`
	Q             string                                  `json:"q,omitempty"`
	CreatedFrom   string                                  `json:"cf,omitempty"`
	CreatedBefore string                                  `json:"cb,omitempty"`
	SelectedIDs   []uint                                  `json:"sids,omitempty"`
	Families      map[string]refreshPreviewFamilySnapshot `json:"fams"`
	Exp           int64                                   `json:"exp"`
}

type normalizedRefreshPreviewScope struct {
	ScopeMode     string
	Family        string
	GroupID       *uint
	Ungrouped     bool
	TagID         *uint
	Status        string
	OnlyFailed    bool
	Q             string
	CreatedFrom   string
	CreatedBefore string
	FromTime      *time.Time
	BeforeTime    *time.Time
	SelectedIDs   []uint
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

func computeRefreshTargetHash(family string, sortedIDs []uint) string {
	var b strings.Builder
	b.Grow(32 + len(sortedIDs)*8)
	b.WriteString("t15-target-v1|")
	b.WriteString(family)
	b.WriteByte('|')
	for i, id := range sortedIDs {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(strconv.FormatUint(uint64(id), 10))
	}
	sum := sha256.Sum256([]byte(b.String()))
	return hex.EncodeToString(sum[:])
}

func (h *Handler) refreshPreviewSigningKey() []byte {
	secretRaw := strings.TrimSpace(h.Config.SessionSecret)
	if secretRaw != "" {
		sum := sha256.Sum256([]byte("jovemail-refresh-preview-v1:" + secretRaw))
		return sum[:]
	}
	fallbackRefreshPreviewKeyOnce.Do(func() {
		buf := make([]byte, 32)
		if _, err := rand.Read(buf); err != nil {
			sum := sha256.Sum256([]byte("jovemail-refresh-preview-ephemeral"))
			fallbackRefreshPreviewKeyVal = sum[:]
			return
		}
		fallbackRefreshPreviewKeyVal = buf
	})
	return fallbackRefreshPreviewKeyVal
}

func (h *Handler) signRefreshPreviewToken(payload refreshPreviewTokenPayload) (string, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	encoded := base64.RawURLEncoding.EncodeToString(raw)
	mac := hmac.New(sha256.New, h.refreshPreviewSigningKey())
	_, _ = mac.Write([]byte(encoded))
	sig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return encoded + "." + sig, nil
}

func (h *Handler) verifyRefreshPreviewToken(token string) (*refreshPreviewTokenPayload, error) {
	token = strings.TrimSpace(token)
	dot := strings.IndexByte(token, '.')
	if dot <= 0 || dot >= len(token)-1 {
		return nil, errors.New("malformed preview_token")
	}
	encoded := token[:dot]
	sigEncoded := token[dot+1:]
	if strings.ContainsRune(sigEncoded, '.') {
		return nil, errors.New("malformed preview_token")
	}
	providedSig, err := base64.RawURLEncoding.DecodeString(sigEncoded)
	if err != nil {
		return nil, errors.New("invalid preview_token signature")
	}
	mac := hmac.New(sha256.New, h.refreshPreviewSigningKey())
	_, _ = mac.Write([]byte(encoded))
	expectedSig := mac.Sum(nil)
	if !hmac.Equal(providedSig, expectedSig) {
		return nil, errors.New("invalid preview_token signature")
	}
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		return nil, errors.New("invalid preview_token encoding")
	}
	var payload refreshPreviewTokenPayload
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil, errors.New("invalid preview_token payload")
	}
	if payload.Version != remoteRefreshPreviewTokenVersion || payload.OwnerID == 0 || payload.Exp <= 0 {
		return nil, errors.New("invalid preview_token payload")
	}
	if payload.ScopeMode != ConsoleScopeModeMatching && payload.ScopeMode != ConsoleScopeModeSelected {
		return nil, errors.New("invalid preview_token scope")
	}
	return &payload, nil
}

func buildExternalAccountsRefreshScopeQuery(
	db *gorm.DB,
	ownerID uint,
	scope normalizedRefreshPreviewScope,
	overrideFamily string,
) *gorm.DB {
	var allowedKinds []string
	if overrideFamily != "" {
		allowedKinds = models.ProviderKindsForFamily(overrideFamily)
	} else {
		allowedKinds = append(
			models.ProviderKindsForFamily(models.RemoteFamilyOutlook),
			models.ProviderKindsForFamily(models.RemoteFamilyGmail)...,
		)
	}
	base := db.Model(&models.RemoteConnection{}).
		Where("remote_connections.owner_id = ?", ownerID).
		Where("remote_connections.access_mode = ? OR remote_connections.access_mode = '' OR remote_connections.access_mode IS NULL", models.RemoteAccessModeSelfBound).
		Where("remote_connections.provider_kind IN ?", allowedKinds)

	if scope.ScopeMode == ConsoleScopeModeSelected {
		return base.Where("remote_connections.id IN ?", scope.SelectedIDs)
	}
	if overrideFamily == "" && scope.Family != "" {
		base = base.Where("remote_connections.provider_kind IN ?", models.ProviderKindsForFamily(scope.Family))
	} else if overrideFamily != "" && scope.Family != "" && scope.Family != overrideFamily {
		// 预览已锁定单一厂商时，跨厂提交必须零命中。
		return base.Where("1 = 0")
	}
	if scope.GroupID != nil {
		base = base.Where("remote_connections.group_id = ?", *scope.GroupID)
	} else if scope.Ungrouped {
		base = base.Where("remote_connections.group_id IS NULL")
	}
	if scope.TagID != nil {
		base = base.Where(
			"EXISTS (SELECT 1 FROM remote_connection_tag_joins WHERE remote_connection_tag_joins.remote_connection_id = remote_connections.id AND remote_connection_tag_joins.remote_connection_tag_id = ?)",
			*scope.TagID,
		)
	}
	switch scope.Status {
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
	if scope.OnlyFailed {
		base = base.Where("remote_connections.status IN ?", []string{"reauthorization_required", "degraded", "error", "failed"})
	}
	if scope.Q != "" {
		like := likeContainsLiteral(strings.ToLower(scope.Q))
		base = base.Where(
			"(LOWER(remote_connections.address) LIKE ?"+likeEscapeClause+
				" OR LOWER(remote_connections.display_name) LIKE ?"+likeEscapeClause+
				" OR LOWER(remote_connections.note) LIKE ?"+likeEscapeClause+
				" OR EXISTS (SELECT 1 FROM remote_connection_groups g WHERE g.id = remote_connections.group_id AND g.owner_id = remote_connections.owner_id AND LOWER(g.name) LIKE ?"+likeEscapeClause+")"+
				" OR EXISTS (SELECT 1 FROM remote_connection_tag_joins tj INNER JOIN remote_connection_tags t ON t.id = tj.remote_connection_tag_id WHERE tj.remote_connection_id = remote_connections.id AND t.owner_id = remote_connections.owner_id AND LOWER(t.name) LIKE ?"+likeEscapeClause+"))",
			like, like, like, like, like,
		)
	}
	return applyConsoleTimeRange(base, "remote_connections.created_at", scope.FromTime, scope.BeforeTime)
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

func (h *Handler) notifyOrRunRefreshWorker() {
	// 刷新职责已外置给独立 Worker 时，严禁唯一 Server 启动进程内回退执行器代跑。
	if h.Config.IsRoleExternal(models.WorkerRoleRefresh) {
		return
	}
	if h.RefreshNotify != nil {
		h.RefreshNotify()
		return
	}
	go func() {
		worker := jobs.NewRefreshWorker(jobs.RefreshWorkerConfig{
			DB:            h.DB,
			RunnerFactory: h.newRemoteSyncRunner,
			OnProgress: func(job models.RemoteRefreshJob, _ *models.RemoteRefreshLog) {
				h.publishAppTaskEvent(job.OwnerID, projectRemoteRefreshSummary(job))
			},
		})
		if _, err := worker.RunOnce(context.Background()); err != nil {
			slog.Warn("inline refresh worker failed", "error", err)
		}
	}()
}

// createRemoteRefreshJob starts a persistent bulk sync for up to tens of thousands of connections.
// Concurrency default 20, max 50; progress via text/event-stream endpoint.
// Supports cross-page execution via HMAC-signed preview_token with strict target_hash verification.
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

	previewToken := strings.TrimSpace(req.PreviewToken)
	if previewToken != "" && req.ConnectionIDs != nil {
		fail(c, http.StatusBadRequest, "preview_token and connection_ids cannot be combined")
		return
	}

	hasItemsTable := h.DB.Migrator().HasTable(&models.RemoteRefreshJobItem{})

	// 分支 A：携带跨页 preview_token 受理（服务端重算名单并严格校验成员哈希，防同数换人）。
	if previewToken != "" {
		if !hasItemsTable {
			fail(c, http.StatusInternalServerError, "persistent refresh queue unavailable")
			return
		}
		payload, err := h.verifyRefreshPreviewToken(previewToken)
		if err != nil || payload.OwnerID != user.ID {
			fail(c, http.StatusBadRequest, "invalid preview_token")
			return
		}
		now := time.Now().UTC()
		if now.Unix() > payload.Exp {
			failWithCode(c, http.StatusConflict, ErrorCodePreviewExpired, "refresh preview has expired, please preview again")
			return
		}
		snap, hasFamily := payload.Families[family]
		if !hasFamily || snap.Count <= 0 || strings.TrimSpace(snap.TargetHash) == "" {
			fail(c, http.StatusBadRequest, "no connections matched")
			return
		}
		fromTime, beforeTime, err := parseConsoleTimeRange(payload.CreatedFrom, payload.CreatedBefore, adminRemoteInventoryDatasetSpec)
		if err != nil {
			fail(c, http.StatusBadRequest, "invalid preview_token")
			return
		}
		scope := normalizedRefreshPreviewScope{
			ScopeMode:     payload.ScopeMode,
			Family:        payload.Family,
			GroupID:       payload.GroupID,
			Ungrouped:     payload.Ungrouped,
			TagID:         payload.TagID,
			Status:        payload.Status,
			OnlyFailed:    payload.OnlyFailed,
			Q:             payload.Q,
			CreatedFrom:   payload.CreatedFrom,
			CreatedBefore: payload.CreatedBefore,
			FromTime:      fromTime,
			BeforeTime:    beforeTime,
			SelectedIDs:   payload.SelectedIDs,
		}

		var createdJob models.RemoteRefreshJob
		var idempotentJob *models.RemoteRefreshJob

		txErr := h.DB.Transaction(func(tx *gorm.DB) error {
			// 先查幂等记录：若上次提交已成功但客户端丢回执，使用同一 request_id + 同一 preview_token 须直接返回 202。
			if reqID != "" {
				var existing models.RemoteRefreshJob
				err := tx.Where("owner_id = ? AND family = ? AND request_id = ?", user.ID, family, reqID).First(&existing).Error
				if err == nil {
					matched, matchErr := matchExistingPreviewIdempotentJob(tx, &existing, family, snap.TargetHash, payload.OnlyFailed, concurrency)
					if matchErr != nil {
						return matchErr
					}
					if !matched {
						return errRefreshIdempotencyConflict
					}
					idempotentJob = &existing
					return nil
				}
				if !errors.Is(err, gorm.ErrRecordNotFound) {
					return err
				}
			}

			var connections []models.RemoteConnection
			if err := buildExternalAccountsRefreshScopeQuery(tx, user.ID, scope, family).
				Select("remote_connections.id", "remote_connections.address").
				Order("remote_connections.id asc").
				Find(&connections).Error; err != nil {
				return err
			}
			actualIDs := make([]uint, 0, len(connections))
			for _, conn := range connections {
				actualIDs = append(actualIDs, conn.ID)
			}
			actualHash := computeRefreshTargetHash(family, actualIDs)
			if len(actualIDs) != snap.Count || actualHash != snap.TargetHash {
				return errRefreshPreviewScopeChanged
			}

			fingerprint := ""
			if reqID != "" {
				fingerprint = computeRefreshJobFingerprint(family, actualIDs, payload.OnlyFailed, concurrency)
			}
			job, err := h.persistQueuedRefreshJobTx(tx, user.ID, family, reqID, fingerprint, concurrency, connections, now)
			if err != nil {
				return err
			}
			createdJob = job
			return nil
		})
		if txErr != nil {
			if errors.Is(txErr, errRefreshPreviewScopeChanged) {
				failWithCode(c, http.StatusConflict, ErrorCodeTargetScopeChanged, "refresh target scope changed, please preview again")
				return
			}
			if errors.Is(txErr, errRefreshIdempotencyConflict) {
				failWithCode(c, http.StatusConflict, ErrorCodeIdempotencyConflict, "request_id already used with different parameters")
				return
			}
			if reqID != "" && (errors.Is(txErr, gorm.ErrDuplicatedKey) || isUniqueViolation(txErr)) {
				var existing models.RemoteRefreshJob
				if lookupErr := h.DB.Where("owner_id = ? AND family = ? AND request_id = ?", user.ID, family, reqID).First(&existing).Error; lookupErr == nil {
					matched, matchErr := matchExistingPreviewIdempotentJob(h.DB, &existing, family, snap.TargetHash, payload.OnlyFailed, concurrency)
					if matchErr == nil && matched {
						writeJSON(c, http.StatusAccepted, gin.H{"job": existing, "idempotent": true})
						return
					}
					failWithCode(c, http.StatusConflict, ErrorCodeIdempotencyConflict, "request_id already used with different parameters")
					return
				}
			}
			fail(c, http.StatusInternalServerError, "refresh operation failed")
			return
		}
		if idempotentJob != nil {
			writeJSON(c, http.StatusAccepted, gin.H{"job": *idempotentJob, "idempotent": true})
			return
		}
		h.publishAppTaskEvent(createdJob.OwnerID, projectRemoteRefreshSummary(createdJob))
		h.notifyOrRunRefreshWorker()
		created(c, createdJob)
		return
	}

	// 分支 B：传统 connection_ids 或整厂商范围受理。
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

	if hasItemsTable {
		now := time.Now().UTC()
		var createdJob models.RemoteRefreshJob
		err := h.DB.Transaction(func(tx *gorm.DB) error {
			job, txErr := h.persistQueuedRefreshJobTx(tx, user.ID, family, reqID, fingerprint, concurrency, connections, now)
			if txErr != nil {
				return txErr
			}
			createdJob = job
			return nil
		})
		if err != nil {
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
		h.publishAppTaskEvent(createdJob.OwnerID, projectRemoteRefreshSummary(createdJob))
		h.notifyOrRunRefreshWorker()
		created(c, createdJob)
		return
	}

	// 兼容仅迁移了旧表的精简测试库：回退旧内联执行路径。
	now := time.Now()
	job := models.RemoteRefreshJob{
		OwnerID:            user.ID,
		Family:             family,
		RequestID:          reqID,
		RequestFingerprint: fingerprint,
		Status:             "running",
		Total:              len(connections),
		Concurrency:        concurrency,
		Revision:           1,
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

	ids := make([]uint, 0, len(connections))
	addrByID := make(map[uint]string, len(connections))
	for _, conn := range connections {
		ids = append(ids, conn.ID)
		addrByID[conn.ID] = conn.Address
	}
	go h.runRemoteRefreshJob(job.ID, user.ID, family, ids, addrByID, concurrency)
	created(c, job)
}

func matchExistingPreviewIdempotentJob(
	tx *gorm.DB,
	existing *models.RemoteRefreshJob,
	family, targetHash string,
	onlyFailed bool,
	concurrency int,
) (bool, error) {
	if existing == nil || existing.Concurrency != concurrency {
		return false, nil
	}
	var itemConnIDs []uint
	if err := tx.Model(&models.RemoteRefreshJobItem{}).
		Where("job_id = ?", existing.ID).
		Order("connection_id asc").
		Pluck("connection_id", &itemConnIDs).Error; err != nil {
		return false, err
	}
	if len(itemConnIDs) == 0 {
		return false, nil
	}
	if computeRefreshTargetHash(family, itemConnIDs) != targetHash {
		return false, nil
	}
	expectedFP := computeRefreshJobFingerprint(family, itemConnIDs, onlyFailed, concurrency)
	return existing.RequestFingerprint == expectedFP, nil
}

func (h *Handler) persistQueuedRefreshJobTx(
	tx *gorm.DB,
	ownerID uint,
	family, reqID, fingerprint string,
	concurrency int,
	connections []models.RemoteConnection,
	now time.Time,
) (models.RemoteRefreshJob, error) {
	nowUTC := now.UTC()
	initialStatus := "queued"
	if h != nil && h.Config.IsRoleExternal(models.WorkerRoleRefresh) {
		initialStatus = "waiting_worker"
	}
	job := models.RemoteRefreshJob{
		OwnerID:            ownerID,
		Family:             family,
		RequestID:          reqID,
		RequestFingerprint: fingerprint,
		Status:             initialStatus,
		Total:              len(connections),
		HasPersistedItems:  true,
		AvailableAt:        &nowUTC,
		Revision:           1,
		Concurrency:        concurrency,
		CreatedAt:          nowUTC,
		UpdatedAt:          nowUTC,
	}
	if err := tx.Create(&job).Error; err != nil {
		return models.RemoteRefreshJob{}, err
	}
	items := make([]models.RemoteRefreshJobItem, 0, len(connections))
	for i, conn := range connections {
		items = append(items, models.RemoteRefreshJobItem{
			JobID:        job.ID,
			OwnerID:      ownerID,
			Family:       family,
			ConnectionID: conn.ID,
			Address:      conn.Address,
			Ordinal:      i + 1,
			State:        models.RemoteRefreshItemNotStarted,
			CreatedAt:    nowUTC,
			UpdatedAt:    nowUTC,
		})
	}
	if err := tx.CreateInBatches(&items, remoteRefreshItemInsertBatchSize).Error; err != nil {
		return models.RemoteRefreshJob{}, err
	}
	return job, nil
}

// previewExternalAccountsRefresh 返回外部账号批量刷新范围预览（仅限本人 self_bound 连接，按厂商分组）。
// 当总命中数 > 0 时签发 10 分钟有效期的 HMAC-SHA256 preview_token 锁定目标成员哈希，支持跨页安全执行。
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

	scope := normalizedRefreshPreviewScope{
		ScopeMode:     scopeMode,
		Family:        family,
		GroupID:       req.GroupID,
		Ungrouped:     req.Ungrouped,
		TagID:         req.TagID,
		Status:        statusFilter,
		OnlyFailed:    req.OnlyFailed,
		Q:             q,
		CreatedFrom:   strings.TrimSpace(req.CreatedFrom),
		CreatedBefore: strings.TrimSpace(req.CreatedBefore),
		FromTime:      fromTime,
		BeforeTime:    beforeTime,
		SelectedIDs:   uniqueSelected,
	}

	type previewRow struct {
		ID           uint
		ProviderKind string
	}
	var rows []previewRow
	if err := buildExternalAccountsRefreshScopeQuery(h.DB, user.ID, scope, "").
		Select("remote_connections.id", "remote_connections.provider_kind").
		Order("remote_connections.id asc").
		Find(&rows).Error; err != nil {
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
	familySnapshots := make(map[string]refreshPreviewFamilySnapshot, 2)
	for _, fam := range []string{models.RemoteFamilyOutlook, models.RemoteFamilyGmail} {
		famIDs := byFamily[fam]
		if len(famIDs) == 0 {
			continue
		}
		targetHash := computeRefreshTargetHash(fam, famIDs)
		familySnapshots[fam] = refreshPreviewFamilySnapshot{
			Count:      len(famIDs),
			TargetHash: targetHash,
		}
		outIDs := famIDs
		if len(famIDs) > remoteRefreshPreviewMaxSelect {
			outIDs = []uint{}
		}
		groups = append(groups, externalAccountsRefreshPreviewGroup{
			Family:             fam,
			EligibleCount:      len(famIDs),
			ConnectionIDs:      outIDs,
			ExceedsSingleBatch: len(famIDs) > remoteRefreshBatchLimit,
			TargetHash:         targetHash,
		})
	}

	eligibleCount := len(rows)
	rejectedCount := 0
	if scopeMode == ConsoleScopeModeSelected {
		rejectedCount = len(uniqueSelected) - eligibleCount
	}

	previewToken := ""
	if eligibleCount > 0 {
		tokenPayload := refreshPreviewTokenPayload{
			Version:       remoteRefreshPreviewTokenVersion,
			OwnerID:       user.ID,
			ScopeMode:     scopeMode,
			Family:        family,
			GroupID:       req.GroupID,
			Ungrouped:     req.Ungrouped,
			TagID:         req.TagID,
			Status:        statusFilter,
			OnlyFailed:    req.OnlyFailed,
			Q:             q,
			CreatedFrom:   scope.CreatedFrom,
			CreatedBefore: scope.CreatedBefore,
			SelectedIDs:   uniqueSelected,
			Families:      familySnapshots,
			Exp:           time.Now().UTC().Add(remoteRefreshPreviewTokenTTL).Unix(),
		}
		signed, signErr := h.signRefreshPreviewToken(tokenPayload)
		if signErr != nil {
			fail(c, http.StatusInternalServerError, "refresh preview failed")
			return
		}
		previewToken = signed
	}

	ok(c, externalAccountsRefreshPreviewResponse{
		ScopeMode:                   scopeMode,
		TotalMatched:                eligibleCount,
		EligibleCount:               eligibleCount,
		RejectedCount:               rejectedCount,
		CrossPageExecutionSupported: true,
		MaxBatchSize:                remoteRefreshBatchLimit,
		PreviewToken:                previewToken,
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
		"status":      gorm.Expr("CASE WHEN stop_requested THEN 'stopped' ELSE ? END", status),
		"revision":    gorm.Expr("revision + 1"),
		"finished_at": time.Now(),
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
		res := tx.Model(&models.RemoteRefreshJob{}).
			Where("id = ? AND owner_id = ? AND status = ? AND succeeded + failed < total", row.JobID, row.OwnerID, "running").
			Updates(map[string]any{
				column:     gorm.Expr(column + " + 1"),
				"revision": gorm.Expr("revision + 1"),
			})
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
	hasItemsTable := h.DB.Migrator().HasTable(&models.RemoteRefreshJobItem{})
	now := time.Now().UTC()

	var notFound bool
	err := h.DB.Transaction(func(tx *gorm.DB) error {
		var job models.RemoteRefreshJob
		q := tx.Where("id = ? AND owner_id = ? AND family = ?", id, user.ID, family)
		if tx.Dialector != nil && tx.Name() == "postgres" {
			q = q.Clauses(clause.Locking{Strength: "UPDATE"})
		}
		if err := q.First(&job).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				notFound = true
				return nil
			}
			return err
		}

		tryStopQueued := func() (bool, error) {
			res := tx.Model(&models.RemoteRefreshJob{}).
				Where("id = ? AND owner_id = ? AND family = ? AND status IN ?", id, user.ID, family, []string{"queued", "pending", "waiting_worker"}).
				Updates(map[string]any{
					"status":         "stopped",
					"stop_requested": true,
					"reason_code":    jobs.ReasonCodeStoppedByUser,
					"finished_at":    now,
					"available_at":   nil,
					"revision":       gorm.Expr("revision + 1"),
					"updated_at":     now,
				})
			if res.Error != nil {
				return false, res.Error
			}
			if res.RowsAffected != 1 {
				return false, nil
			}
			if hasItemsTable {
				if err := tx.Model(&models.RemoteRefreshJobItem{}).
					Where("job_id = ? AND state = ?", id, models.RemoteRefreshItemNotStarted).
					Updates(map[string]any{
						"state":       models.RemoteRefreshItemCanceled,
						"finished_at": now,
						"updated_at":  now,
					}).Error; err != nil {
					return false, err
				}
			}
			return true, nil
		}

		tryStopRunning := func() (bool, error) {
			res := tx.Model(&models.RemoteRefreshJob{}).
				Where("id = ? AND owner_id = ? AND family = ? AND status = ?", id, user.ID, family, "running").
				Updates(map[string]any{
					"stop_requested": true,
					"reason_code":    jobs.ReasonCodeStoppedByUser,
					"revision":       gorm.Expr("revision + 1"),
					"updated_at":     now,
				})
			if res.Error != nil {
				return false, res.Error
			}
			return res.RowsAffected == 1, nil
		}

		// 依次尝试排队态 -> 运行态 -> 再次排队态，消除 running -> queued 回队窗口导致的误判 404。
		if stopped, err := tryStopQueued(); err != nil || stopped {
			return err
		}
		if stopped, err := tryStopRunning(); err != nil || stopped {
			return err
		}
		if stopped, err := tryStopQueued(); err != nil || stopped {
			return err
		}
		notFound = true
		return nil
	})
	if err != nil {
		fail(c, http.StatusInternalServerError, "refresh update failed")
		return
	}
	if notFound {
		fail(c, http.StatusNotFound, "running refresh job not found")
		return
	}
	if updatedJob, loadErr := h.loadOwnedRefreshJob(user.ID, id, family); loadErr == nil && updatedJob != nil {
		h.publishAppTaskEvent(updatedJob.OwnerID, projectRemoteRefreshSummary(*updatedJob))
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
			// 客户端断开（例如关闭抽屉）只退出流，绝不设置 stop_requested。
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
