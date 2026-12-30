package httpapi

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"jovemail/internal/auth"
	"jovemail/internal/exportkit"
	"jovemail/internal/exportstore"
	"jovemail/internal/jobs"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	defaultExportSyncMaxRows  = 500
	defaultExportSyncMaxCells = 10000
	defaultExportSyncMaxBytes = 512 * 1024
	defaultExportMaxRows      = 200000
	defaultExportListPerPage  = 20
	maxExportListPerPage      = 100
	maxExportRequestIDRunes   = 128
	maxExportFilenameLen      = 160
)

const (
	exportContentTypeXLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
	exportContentTypeCSV  = "text/csv; charset=utf-8"
)

var (
	errExportScopeRevoked        = errors.New("export scope authorization revoked")
	errExportParentDeleted       = errors.New("export parent resource deleted")
	errExportIdempotencyConflict = errors.New("idempotency conflict")
)

type consoleExportCreateRequest struct {
	Resource    string         `json:"resource"`
	ScopeMode   string         `json:"scope_mode"`
	SelectedIDs []string       `json:"selected_ids"`
	Filters     map[string]any `json:"filters"`
	Page        *int           `json:"page"`
	PerPage     *int           `json:"per_page"`
	Sort        string         `json:"sort"`
	Direction   string         `json:"direction"`
	Columns     []string       `json:"columns"`
	Format      string         `json:"format"`
	RequestID   string         `json:"request_id"`
}

type consoleExportAcceptedDTO struct {
	TaskRef    string `json:"task_ref"`
	ExportID   string `json:"export_id"`
	AcceptedAt string `json:"accepted_at"`
	RowCount   int64  `json:"row_count"`
	Status     string `json:"status"`
}

type consoleExportRecordDTO struct {
	ExportID          string     `json:"export_id"`
	TaskRef           string     `json:"task_ref"`
	Resource          string     `json:"resource"`
	Format            string     `json:"format"`
	Status            string     `json:"status"`
	FileStatus        string     `json:"file_status"`
	RowCount          int64      `json:"row_count"`
	WrittenRows       int64      `json:"written_rows"`
	ArtifactFilename  string     `json:"artifact_filename,omitempty"`
	ArtifactSizeBytes int64      `json:"artifact_size_bytes"`
	ScopeMode         string     `json:"scope_mode,omitempty"`
	ReasonCode        string     `json:"reason_code,omitempty"`
	Downloadable      bool       `json:"downloadable"`
	AcceptedAt        time.Time  `json:"accepted_at"`
	CreatedAt         time.Time  `json:"created_at"`
	CompletedAt       *time.Time `json:"completed_at,omitempty"`
	FinishedAt        *time.Time `json:"finished_at,omitempty"`
	ExpiresAt         *time.Time `json:"expires_at,omitempty"`
}

type consoleExportPageDTO struct {
	Items      []consoleExportRecordDTO `json:"items"`
	Page       int                      `json:"page"`
	PerPage    int                      `json:"per_page"`
	Total      int64                    `json:"total"`
	TotalPages int                      `json:"total_pages"`
}

type stagedExportSnapshot struct {
	ObjectKey    string
	SizeBytes    int64
	SHA256       string
	Manifest     exportkit.SnapshotManifest
	ManifestJSON string
}

// ensureExportStore 返回私有导出存储；未注入时按 Config.ExportStorageRoot 无状态构造，避免写 Handler 引发并发竞争。
func (h *Handler) ensureExportStore() (*exportstore.Store, error) {
	if h == nil {
		return nil, exportstore.ErrStoreNil
	}
	if h.ExportStore != nil {
		return h.ExportStore, nil
	}
	root := strings.TrimSpace(h.Config.ExportStorageRoot)
	if root == "" {
		root = "storage/exports"
	}
	return exportstore.New(root)
}

func (h *Handler) exportSyncMaxRowsLimit() int {
	if h != nil && h.ExportSyncMaxRows > 0 {
		return h.ExportSyncMaxRows
	}
	return defaultExportSyncMaxRows
}

func (h *Handler) exportMaxRowsLimit() int {
	if h != nil && h.ExportMaxRows > 0 {
		return h.ExportMaxRows
	}
	return defaultExportMaxRows
}

func (h *Handler) exportXLSXMaxRowsPerSheet() int {
	if h != nil && h.ExportXLSXMaxRowsPerSheet > 0 {
		return h.ExportXLSXMaxRowsPerSheet
	}
	return exportkit.MaxXLSXDataRowsPerSheet
}

// ===== App 个人视角导出路由处理器 =====

func (h *Handler) createAppExport(c *gin.Context) {
	h.handleCreateExport(c, models.ExportScopeApp)
}

func (h *Handler) listAppExports(c *gin.Context) {
	h.handleListExports(c, models.ExportScopeApp)
}

func (h *Handler) getAppExport(c *gin.Context) {
	h.handleGetExport(c, models.ExportScopeApp)
}

func (h *Handler) downloadAppExport(c *gin.Context) {
	h.handleDownloadExport(c, models.ExportScopeApp)
}

// ===== Admin 管理视角导出路由处理器 =====

func (h *Handler) createAdminExport(c *gin.Context) {
	h.handleCreateExport(c, models.ExportScopeAdmin)
}

func (h *Handler) listAdminExports(c *gin.Context) {
	h.handleListExports(c, models.ExportScopeAdmin)
}

func (h *Handler) getAdminExport(c *gin.Context) {
	h.handleGetExport(c, models.ExportScopeAdmin)
}

func (h *Handler) downloadAdminExport(c *gin.Context) {
	h.handleDownloadExport(c, models.ExportScopeAdmin)
}

func (h *Handler) authenticateExportCaller(c *gin.Context, side string) (*models.User, bool) {
	if side == models.ExportScopeAdmin {
		return h.requireAdminSession(c)
	}
	if currentAPIKey(c) != nil {
		fail(c, http.StatusForbidden, "session authentication required")
		return nil, false
	}
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return nil, false
	}
	if !user.Enabled {
		fail(c, http.StatusForbidden, "account disabled")
		return nil, false
	}
	return user, true
}

func hasAdminDatasetExportPermission(user *models.User, requiredModule string) bool {
	if user == nil || !user.Enabled || user.Role != models.UserRoleAdmin {
		return false
	}
	if user.IsSiteRoot() {
		return true
	}
	if !models.HasBusinessAdminPermission(user.AdminPermissions) {
		return false
	}
	if !user.HasAdminPermission(models.AdminExports) {
		return false
	}
	return requiredModule != "" && user.HasAdminPermission(requiredModule)
}

// handleCreateExport 处理 POST /api/{app,admin}/exports：
// 严格校验数据集与列白名单，在单遍 T0 读视图内执行同步 200 / 异步 202 自动分流与幂等保护。
func (h *Handler) handleCreateExport(c *gin.Context, side string) {
	user, okCaller := h.authenticateExportCaller(c, side)
	if !okCaller {
		return
	}

	req, err := decodeExportCreateRequest(c.Request.Body)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}

	meta, okDataset := lookupExportDataset(req.Resource)
	if !okDataset || meta.Scope != side {
		fail(c, http.StatusBadRequest, "unsupported export resource")
		return
	}
	if side == models.ExportScopeAdmin && !hasAdminDatasetExportPermission(user, meta.RequiredModule) {
		failWithCode(c, http.StatusForbidden, models.ExportReasonPermissionRevoked, "insufficient permissions for export")
		return
	}

	scopeMode := strings.ToLower(strings.TrimSpace(req.ScopeMode))
	if scopeMode != models.ExportScopeModeMatching && scopeMode != models.ExportScopeModeSelected {
		fail(c, http.StatusBadRequest, "scope_mode must be matching or selected")
		return
	}

	format := strings.ToLower(strings.TrimSpace(req.Format))
	if format != models.ExportFormatXLSX && format != models.ExportFormatCSV {
		fail(c, http.StatusBadRequest, "format must be xlsx or csv")
		return
	}

	requestIDVal, err := validateExportRequestID(req.RequestID)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}

	colDefs, err := meta.resolveColumns(req.Columns)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	normalizedCols := make([]string, len(colDefs))
	for i, def := range colDefs {
		normalizedCols[i] = def.Key
	}

	var pageNum, perPageNum int
	if (req.Page != nil) != (req.PerPage != nil) {
		fail(c, http.StatusBadRequest, "page and per_page must be provided together")
		return
	}
	if req.Page != nil {
		if *req.Page <= 0 {
			fail(c, http.StatusBadRequest, "page must be a positive integer")
			return
		}
		pageNum = *req.Page
	}
	if req.PerPage != nil {
		if *req.PerPage <= 0 || *req.PerPage > consoleMaxPerPage {
			fail(c, http.StatusBadRequest, fmt.Sprintf("per_page must be an integer between 1 and %d", consoleMaxPerPage))
			return
		}
		perPageNum = *req.PerPage
	}

	var selectedUintIDs []uint
	var normalizedSelectedIDs []string
	if scopeMode == models.ExportScopeModeMatching {
		if len(req.SelectedIDs) > 0 {
			fail(c, http.StatusBadRequest, "matching scope must not include selected_ids")
			return
		}
	} else {
		selectedUintIDs, normalizedSelectedIDs, err = parseStrictSelectedExportIDs(req.SelectedIDs)
		if err != nil {
			fail(c, http.StatusBadRequest, err.Error())
			return
		}
	}

	parsedQuery, err := parseExportDatasetQuery(meta, req.Filters, req.Sort, req.Direction, h.calendar())
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}

	fingerprint, err := computeExportRequestFingerprint(side, meta.Resource, scopeMode, normalizedSelectedIDs, req.Filters, pageNum, perPageNum, req.Sort, req.Direction, normalizedCols, format)
	if err != nil {
		slog.Warn("failed to compute export fingerprint", "user_id", user.ID, "dataset", meta.Resource, "request_id", requestID(c), "error", err)
		fail(c, http.StatusInternalServerError, "failed to prepare export")
		return
	}

	// 1. 幂等预检：同 (scope, initiator_id, request_id) 已存在后台任务时，指纹冲突返 409，一致经当前验权后返原任务 202。
	handled, err := h.checkExistingExportIdempotency(c, side, user.ID, requestIDVal, fingerprint)
	if err != nil {
		slog.Warn("failed to check export idempotency", "user_id", user.ID, "dataset", meta.Resource, "request_id", requestID(c), "error", err)
		fail(c, http.StatusInternalServerError, "failed to check export request")
		return
	}
	if handled {
		return
	}

	syncMaxRows := h.exportSyncMaxRowsLimit()
	syncMaxCells := defaultExportSyncMaxCells
	syncMaxBytes := int64(defaultExportSyncMaxBytes)
	maxExportRows := h.exportMaxRowsLimit()
	xlsxMaxRows := h.exportXLSXMaxRowsPerSheet()

	acceptedAt := h.currentTime()
	scopeFilter := exportScopeFilter{
		ScopeMode:   scopeMode,
		SelectedIDs: selectedUintIDs,
		Page:        pageNum,
		PerPage:     perPageNum,
	}

	var (
		initiatorWasRoot      bool
		acceptedExportsRevGen int64
		acceptedModuleRevGen  int64
		authScopeKind         = models.ExportAuthScopeModule
		parentResourceType    string
		parentResourceID      *uint
		scopeTargetIDs        []uint
		scopeTargetSeen       map[uint]struct{}

		rowCount   int64
		cellCount  int64
		estBytes   int64
		syncPrefix [][]exportkit.Cell

		store      *exportstore.Store
		tmpFile    *exportstore.TempFile
		snapWriter *exportkit.ChunkedSnapshotWriter
		stagedSnap *stagedExportSnapshot
	)

	abortPendingTemp := func() {
		if tmpFile != nil {
			_ = tmpFile.Abort()
			tmpFile = nil
		}
	}
	cleanupStagedObject := func() {
		if stagedSnap != nil && store != nil {
			_ = store.Delete(stagedSnap.ObjectKey)
			stagedSnap = nil
		}
	}

	// 2. 单遍 T0 读视图：冻结数据与关联字段，同时完成同步前缀缓冲或分块快照落盘，绝不二次查库。
	readErr := withReadView(h.DB.WithContext(c.Request.Context()), func(tx *gorm.DB) error {
		var freshUser models.User
		if err := tx.First(&freshUser, "id = ?", user.ID).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return errExportPermRevoked
			}
			return err
		}
		if !freshUser.Enabled {
			return errExportPermRevoked
		}
		if side == models.ExportScopeAdmin {
			initiatorWasRoot = freshUser.IsSiteRoot()
			if !hasAdminDatasetExportPermission(&freshUser, meta.RequiredModule) {
				return errExportPermRevoked
			}
			var revErr error
			acceptedExportsRevGen, revErr = jobs.LoadPermissionRevocationGenTx(tx, freshUser.ID, models.AdminExports)
			if revErr != nil {
				return revErr
			}
			acceptedModuleRevGen, revErr = jobs.LoadPermissionRevocationGenTx(tx, freshUser.ID, meta.RequiredModule)
			if revErr != nil {
				return revErr
			}
			if meta.Resource == models.ExportResourceAdminUsers && !initiatorWasRoot {
				authScopeKind = models.ExportAuthScopeNonRootUsers
				scopeTargetSeen = make(map[uint]struct{})
			}
		} else if meta.Resource == models.ExportResourceAppBatchResults {
			authScopeKind = models.ExportAuthScopeBatchTask
			parentResourceType = models.ExportParentBatchTask
			tid := parsedQuery.BatchTaskID
			parentResourceID = &tid
		}

		onRow := func(rowID uint, cells []exportkit.Cell) error {
			rowCount++
			cellCount += int64(len(cells))
			estBytes += estimateExportCellsBytes(cells)
			if rowCount > int64(maxExportRows) {
				return errExportTooManyRows
			}
			if authScopeKind == models.ExportAuthScopeNonRootUsers {
				if _, dup := scopeTargetSeen[rowID]; !dup {
					scopeTargetSeen[rowID] = struct{}{}
					scopeTargetIDs = append(scopeTargetIDs, rowID)
				}
			}

			if snapWriter == nil && rowCount <= int64(syncMaxRows) && cellCount <= int64(syncMaxCells) && estBytes <= syncMaxBytes {
				syncPrefix = append(syncPrefix, cells)
				return nil
			}
			if snapWriter == nil {
				var err error
				store, err = h.ensureExportStore()
				if err != nil {
					return err
				}
				tmpFile, err = store.CreateTemp(exportstore.PurposeSnapshots)
				if err != nil {
					return err
				}
				snapWriter, err = exportkit.NewChunkedSnapshotWriter(tmpFile, meta.Resource, colDefs, exportkit.DefaultSnapshotChunkRows)
				if err != nil {
					return err
				}
				for _, buffered := range syncPrefix {
					if err := snapWriter.WriteRow(buffered); err != nil {
						return err
					}
				}
				syncPrefix = nil
			}
			return snapWriter.WriteRow(cells)
		}

		if err := streamExportDataset(tx, meta, &freshUser, acceptedAt, parsedQuery, scopeFilter, colDefs, maxExportRows, onRow); err != nil {
			return err
		}
		if rowCount == 0 {
			return errExportEmptyResult
		}
		if snapWriter != nil {
			manifest, err := snapWriter.Close()
			if err != nil {
				return err
			}
			manifestBytes, err := json.Marshal(manifest)
			if err != nil {
				return err
			}
			snapKey, err := store.NewKey(exportstore.PurposeSnapshots, ".snap")
			if err != nil {
				return err
			}
			sizeBytes, shaHex, err := store.CommitTemp(tmpFile, snapKey)
			tmpFile = nil
			if err != nil {
				return err
			}
			stagedSnap = &stagedExportSnapshot{
				ObjectKey:    snapKey,
				SizeBytes:    sizeBytes,
				SHA256:       shaHex,
				Manifest:     manifest,
				ManifestJSON: string(manifestBytes),
			}
		}
		return nil
	})
	if readErr != nil {
		abortPendingTemp()
		cleanupStagedObject()
		h.writeExportError(c, readErr, user.ID, meta.Resource)
		return
	}

	// 3. 同步直出分支：全部行落在预算内时直接编码，发首字节前二次复核权限/范围；若编码后体积超限则原样转入异步快照，不重查库。
	if stagedSnap == nil {
		var buf bytes.Buffer
		rowIdx := 0
		nextRow := func() ([]exportkit.Cell, bool, error) {
			if rowIdx >= len(syncPrefix) {
				return nil, false, nil
			}
			r := syncPrefix[rowIdx]
			rowIdx++
			return r, true, nil
		}
		if _, err := exportkit.WriteFormatted(&buf, format, colDefs, rowCount, xlsxMaxRows, nextRow); err != nil {
			slog.Warn("failed to encode sync export", "user_id", user.ID, "dataset", meta.Resource, "format", format, "request_id", requestID(c), "error", err)
			fail(c, http.StatusInternalServerError, "failed to encode export file")
			return
		}

		if int64(buf.Len()) <= syncMaxBytes {
			recheckErr := h.verifySyncExportPreSend(c, side, user.ID, meta.RequiredModule, initiatorWasRoot, acceptedExportsRevGen, acceptedModuleRevGen, authScopeKind, scopeTargetIDs, parentResourceID)
			if recheckErr != nil {
				h.writeExportError(c, recheckErr, user.ID, meta.Resource)
				return
			}
			filename := buildExportDownloadFilename(meta.Resource, acceptedAt, format)
			h.audit("export.sync", actor(c), meta.Resource, fmt.Sprintf("format=%s scope=%s rows=%d", format, scopeMode, rowCount))
			writeExportAttachmentHeaders(c, format, filename, int64(buf.Len()))
			c.Data(http.StatusOK, exportContentType(format), buf.Bytes())
			return
		}

		// 编码后体积超过同步上限：沿用同一 T0 内存前缀落盘为分块快照，转为异步 202，绝不重新查库。
		var spillErr error
		store, spillErr = h.ensureExportStore()
		if spillErr != nil {
			slog.Warn("failed to initialize export store for spill", "user_id", user.ID, "dataset", meta.Resource, "request_id", requestID(c), "error", spillErr)
			fail(c, http.StatusInternalServerError, "failed to store export snapshot")
			return
		}
		stagedSnap, spillErr = spillRowsToStagedSnapshot(store, meta.Resource, colDefs, syncPrefix)
		if spillErr != nil {
			slog.Warn("failed to spill sync prefix to snapshot", "user_id", user.ID, "dataset", meta.Resource, "request_id", requestID(c), "error", spillErr)
			fail(c, http.StatusInternalServerError, "failed to store export snapshot")
			return
		}
		syncPrefix = nil
	}

	// 4. 异步 202 短写事务登记：严格按 users -> user_permission_revocations -> export_jobs -> export_objects 顺序锁定与写入。
	colsJSONBytes, err := json.Marshal(normalizedCols)
	if err != nil {
		cleanupStagedObject()
		slog.Warn("failed to marshal export columns", "user_id", user.ID, "dataset", meta.Resource, "request_id", requestID(c), "error", err)
		fail(c, http.StatusInternalServerError, "failed to register export job")
		return
	}

	initialStatus := models.ExportStatusQueued
	if strings.EqualFold(strings.TrimSpace(h.Config.ExportWorkerMode), "external") {
		initialStatus = models.ExportStatusWaitingWorker
	}
	queuedAt := h.currentTime()
	artifactFilename := buildExportDownloadFilename(meta.Resource, acceptedAt, format)

	var (
		createdJob   models.ExportJob
		winnerJob    *models.ExportJob
		transferSnap bool
	)

	writeErr := h.DB.WithContext(c.Request.Context()).Transaction(func(tx *gorm.DB) error {
		// (a) 锁定发起人 users 行并复核当前权限及撤权代次未变。
		userQuery := tx.Model(&models.User{})
		if isPostgresDialector(tx) {
			userQuery = userQuery.Clauses(clause.Locking{Strength: "UPDATE"})
		}
		var freshUser models.User
		if err := userQuery.First(&freshUser, "id = ?", user.ID).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return errExportPermRevoked
			}
			return err
		}
		if !freshUser.Enabled {
			return errExportPermRevoked
		}

		if side == models.ExportScopeAdmin {
			if initiatorWasRoot {
				if !freshUser.IsSiteRoot() {
					return errExportPermRevoked
				}
			} else {
				if !hasAdminDatasetExportPermission(&freshUser, meta.RequiredModule) {
					return errExportPermRevoked
				}
				exportsGen, err := jobs.LoadPermissionRevocationGenTx(tx, freshUser.ID, models.AdminExports)
				if err != nil {
					return err
				}
				if exportsGen != acceptedExportsRevGen {
					return errExportPermRevoked
				}
				modGen, err := jobs.LoadPermissionRevocationGenTx(tx, freshUser.ID, meta.RequiredModule)
				if err != nil {
					return err
				}
				if modGen != acceptedModuleRevGen {
					return errExportPermRevoked
				}
			}
			if authScopeKind == models.ExportAuthScopeNonRootUsers && !freshUser.IsSiteRoot() && len(scopeTargetIDs) > 0 {
				escalated, err := hasEscalatedScopeTargetsTx(tx, scopeTargetIDs)
				if err != nil {
					return err
				}
				if escalated {
					return errExportScopeRevoked
				}
			}
		} else if authScopeKind == models.ExportAuthScopeBatchTask {
			if parentResourceID == nil || *parentResourceID == 0 {
				return errExportParentDeleted
			}
			var count int64
			if err := tx.Model(&models.BatchTask{}).
				Where("id = ? AND owner_id = ?", *parentResourceID, freshUser.ID).
				Count(&count).Error; err != nil {
				return err
			}
			if count != 1 {
				return errExportParentDeleted
			}
		}

		// (b) 再次检查幂等键（处理并发提交竞态）。
		var existing models.ExportJob
		err := tx.Where("scope = ? AND initiator_id = ? AND request_id = ?", side, user.ID, requestIDVal).First(&existing).Error
		if err == nil {
			if existing.RequestFingerprint != fingerprint {
				return errExportIdempotencyConflict
			}
			copied := existing
			winnerJob = &copied
			return nil
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}

		// (c) 写入 export_jobs 与 export_objects 并绑定引用。
		snapObj := models.ExportObject{
			ObjectKey:    stagedSnap.ObjectKey,
			Purpose:      models.ExportObjectPurposeSnapshot,
			WriteGen:     1,
			SizeBytes:    stagedSnap.SizeBytes,
			SHA256:       stagedSnap.SHA256,
			ChunkCount:   len(stagedSnap.Manifest.Chunks),
			ManifestJSON: stagedSnap.ManifestJSON,
			State:        models.ExportObjectStateActive,
		}
		if err := tx.Create(&snapObj).Error; err != nil {
			return err
		}

		job := models.ExportJob{
			Scope:                        side,
			InitiatorID:                  user.ID,
			Dataset:                      meta.Resource,
			RequiredModule:               meta.RequiredModule,
			RequestID:                    requestIDVal,
			RequestFingerprint:           fingerprint,
			AcceptedAt:                   acceptedAt,
			QueuedAt:                     queuedAt,
			ScopeMode:                    scopeMode,
			Format:                       format,
			ProjectionVersion:            exportkit.SnapshotFormatVersion,
			ColumnsJSON:                  string(colsJSONBytes),
			RowCount:                     rowCount,
			WrittenRows:                  0,
			AcceptedModuleRevocationGen:  acceptedModuleRevGen,
			AcceptedExportsRevocationGen: acceptedExportsRevGen,
			InitiatorWasRoot:             initiatorWasRoot,
			ParentResourceType:           parentResourceType,
			ParentResourceID:             parentResourceID,
			AuthScopeKind:                authScopeKind,
			Status:                       initialStatus,
			Revision:                     1,
			SnapshotObjectID:             &snapObj.ID,
			FileStatus:                   models.ExportFileStatusNone,
			ArtifactFilename:             artifactFilename,
		}
		if err := tx.Create(&job).Error; err != nil {
			return err
		}

		if err := tx.Model(&models.ExportObject{}).
			Where("id = ?", snapObj.ID).
			Update("job_id", job.ID).Error; err != nil {
			return err
		}

		if len(scopeTargetIDs) > 0 {
			targets := make([]models.ExportJobScopeTarget, len(scopeTargetIDs))
			for i, tid := range scopeTargetIDs {
				targets[i] = models.ExportJobScopeTarget{
					JobID:    job.ID,
					TargetID: tid,
				}
			}
			if err := tx.CreateInBatches(&targets, exportStreamBatchSize).Error; err != nil {
				return err
			}
		}

		createdJob = job
		transferSnap = true
		return nil
	})

	if !transferSnap {
		cleanupStagedObject()
	}

	if writeErr != nil {
		// 并发唯一键冲突兜底：回读胜者任务按幂等规则返回。
		if isExportUniqueConstraintErr(writeErr) {
			handledRace, raceErr := h.checkExistingExportIdempotency(c, side, user.ID, requestIDVal, fingerprint)
			if raceErr == nil && handledRace {
				return
			}
		}
		h.writeExportError(c, writeErr, user.ID, meta.Resource)
		return
	}

	if winnerJob != nil {
		h.respondIdempotentWinner(c, *winnerJob)
		return
	}

	h.audit("export.create", actor(c), fmt.Sprintf("%s:%d", meta.Resource, createdJob.ID), fmt.Sprintf("format=%s scope=%s rows=%d status=%s", format, scopeMode, rowCount, createdJob.Status))
	summary := projectExportTaskSummary(createdJob, h.currentTime(), true, "")
	if side == models.ExportScopeApp {
		h.publishAppTaskEvent(user.ID, summary)
	} else {
		h.publishAdminExportTaskEvent(user.ID, summary)
	}
	if h.ExportNotify != nil {
		h.ExportNotify()
	}

	writeJSON(c, http.StatusAccepted, consoleExportAcceptedDTO{
		TaskRef:    jobs.FormatExportTaskRef(createdJob.Scope, createdJob.ID),
		ExportID:   strconv.FormatUint(uint64(createdJob.ID), 10),
		AcceptedAt: createdJob.AcceptedAt.UTC().Format(time.RFC3339),
		RowCount:   createdJob.RowCount,
		Status:     createdJob.Status,
	})
}

func (h *Handler) checkExistingExportIdempotency(c *gin.Context, side string, initiatorID uint, reqID, fingerprint string) (bool, error) {
	var existing models.ExportJob
	err := h.DB.WithContext(c.Request.Context()).
		Where("scope = ? AND initiator_id = ? AND request_id = ?", side, initiatorID, reqID).
		First(&existing).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if existing.RequestFingerprint != fingerprint {
		failWithCode(c, http.StatusConflict, ErrorCodeIdempotencyConflict, "idempotency conflict: request_id already used with different parameters")
		return true, nil
	}
	h.respondIdempotentWinner(c, existing)
	return true, nil
}

func (h *Handler) respondIdempotentWinner(c *gin.Context, existing models.ExportJob) {
	var (
		allowed    bool
		reasonCode string
	)
	err := withReadView(h.DB.WithContext(c.Request.Context()), func(tx *gorm.DB) error {
		var vErr error
		allowed, reasonCode, vErr = jobs.VerifyExportJobAuthzTx(tx, &existing, false)
		return vErr
	})
	if err != nil {
		slog.Warn("failed to verify idempotent export authz", "job_id", existing.ID, "request_id", requestID(c), "error", err)
		fail(c, http.StatusInternalServerError, "failed to verify export authorization")
		return
	}
	if !allowed {
		code := reasonCode
		if code == "" {
			code = ErrorCodeExportScopeRevoked
		}
		failWithCode(c, http.StatusForbidden, code, "export authorization revoked")
		return
	}
	if existing.FileStatus == models.ExportFileStatusRevoked {
		code := sanitizeTaskReasonCode(existing.ReasonCode)
		if code == "" {
			code = ErrorCodeExportScopeRevoked
		}
		failWithCode(c, http.StatusForbidden, code, "export authorization revoked")
		return
	}
	writeJSON(c, http.StatusAccepted, consoleExportAcceptedDTO{
		TaskRef:    jobs.FormatExportTaskRef(existing.Scope, existing.ID),
		ExportID:   strconv.FormatUint(uint64(existing.ID), 10),
		AcceptedAt: existing.AcceptedAt.UTC().Format(time.RFC3339),
		RowCount:   existing.RowCount,
		Status:     existing.Status,
	})
}

func (h *Handler) verifySyncExportPreSend(
	c *gin.Context,
	side string,
	userID uint,
	requiredModule string,
	initiatorWasRoot bool,
	acceptedExportsRevGen int64,
	acceptedModuleRevGen int64,
	authScopeKind string,
	scopeTargetIDs []uint,
	parentResourceID *uint,
) error {
	return withReadView(h.DB.WithContext(c.Request.Context()), func(tx *gorm.DB) error {
		var freshUser models.User
		if err := tx.First(&freshUser, "id = ?", userID).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return errExportPermRevoked
			}
			return err
		}
		if !freshUser.Enabled {
			return errExportPermRevoked
		}
		if side == models.ExportScopeAdmin {
			if initiatorWasRoot {
				if !freshUser.IsSiteRoot() {
					return errExportPermRevoked
				}
			} else {
				if !hasAdminDatasetExportPermission(&freshUser, requiredModule) {
					return errExportPermRevoked
				}
				exportsGen, err := jobs.LoadPermissionRevocationGenTx(tx, freshUser.ID, models.AdminExports)
				if err != nil {
					return err
				}
				if exportsGen != acceptedExportsRevGen {
					return errExportPermRevoked
				}
				modGen, err := jobs.LoadPermissionRevocationGenTx(tx, freshUser.ID, requiredModule)
				if err != nil {
					return err
				}
				if modGen != acceptedModuleRevGen {
					return errExportPermRevoked
				}
			}
			if authScopeKind == models.ExportAuthScopeNonRootUsers && !freshUser.IsSiteRoot() && len(scopeTargetIDs) > 0 {
				escalated, err := hasEscalatedScopeTargetsTx(tx, scopeTargetIDs)
				if err != nil {
					return err
				}
				if escalated {
					return errExportScopeRevoked
				}
			}
			return nil
		}
		if authScopeKind == models.ExportAuthScopeBatchTask {
			if parentResourceID == nil || *parentResourceID == 0 {
				return errExportParentDeleted
			}
			var count int64
			if err := tx.Model(&models.BatchTask{}).
				Where("id = ? AND owner_id = ?", *parentResourceID, freshUser.ID).
				Count(&count).Error; err != nil {
				return err
			}
			if count != 1 {
				return errExportParentDeleted
			}
		}
		return nil
	})
}

func hasEscalatedScopeTargetsTx(tx *gorm.DB, targetIDs []uint) (bool, error) {
	for start := 0; start < len(targetIDs); start += exportStreamBatchSize {
		end := min(start+exportStreamBatchSize, len(targetIDs))
		var escalated int64
		if err := tx.Model(&models.User{}).
			Where("id IN ? AND (role <> ? OR is_root = ?)", targetIDs[start:end], models.UserRoleUser, true).
			Count(&escalated).Error; err != nil {
			return false, err
		}
		if escalated > 0 {
			return true, nil
		}
	}
	return false, nil
}

func spillRowsToStagedSnapshot(store *exportstore.Store, dataset string, cols []exportkit.ColumnDef, rows [][]exportkit.Cell) (*stagedExportSnapshot, error) {
	tmp, err := store.CreateTemp(exportstore.PurposeSnapshots)
	if err != nil {
		return nil, err
	}
	committed := false
	defer func() {
		if !committed {
			_ = tmp.Abort()
		}
	}()

	sw, err := exportkit.NewChunkedSnapshotWriter(tmp, dataset, cols, exportkit.DefaultSnapshotChunkRows)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		if err := sw.WriteRow(row); err != nil {
			return nil, err
		}
	}
	manifest, err := sw.Close()
	if err != nil {
		return nil, err
	}
	manifestBytes, err := json.Marshal(manifest)
	if err != nil {
		return nil, err
	}
	key, err := store.NewKey(exportstore.PurposeSnapshots, ".snap")
	if err != nil {
		return nil, err
	}
	sizeBytes, shaHex, err := store.CommitTemp(tmp, key)
	if err != nil {
		return nil, err
	}
	committed = true
	return &stagedExportSnapshot{
		ObjectKey:    key,
		SizeBytes:    sizeBytes,
		SHA256:       shaHex,
		Manifest:     manifest,
		ManifestJSON: string(manifestBytes),
	}, nil
}

func (h *Handler) writeExportError(c *gin.Context, err error, userID uint, resource string) {
	switch {
	case errors.Is(err, errExportEmptyResult):
		failWithCode(c, http.StatusBadRequest, ErrorCodeExportEmptyResult, "no matching rows to export")
	case errors.Is(err, errExportTooManyRows):
		fail(c, http.StatusBadRequest, "export row count exceeds maximum limit")
	case errors.Is(err, errExportScopeChanged):
		failWithCode(c, http.StatusConflict, ErrorCodeExportScopeChanged, "selected rows changed or are no longer on the requested page")
	case errors.Is(err, errExportIdempotencyConflict):
		failWithCode(c, http.StatusConflict, ErrorCodeIdempotencyConflict, "idempotency conflict: request_id already used with different parameters")
	case errors.Is(err, errExportNotFound):
		fail(c, http.StatusNotFound, "export source resource not found")
	case errors.Is(err, errExportPermRevoked):
		failWithCode(c, http.StatusForbidden, models.ExportReasonPermissionRevoked, "export permission revoked")
	case errors.Is(err, errExportScopeRevoked):
		failWithCode(c, http.StatusForbidden, ErrorCodeExportScopeRevoked, "export scope authorization revoked")
	case errors.Is(err, errExportParentDeleted):
		failWithCode(c, http.StatusForbidden, models.ExportReasonParentDeleted, "export parent resource deleted")
	default:
		slog.Warn("export operation failed", "user_id", userID, "dataset", resource, "request_id", requestID(c), "error", err)
		fail(c, http.StatusInternalServerError, "failed to process export")
	}
}

// handleListExports 处理 GET /api/{app,admin}/exports：
// 严格仅返回当前登录用户本人发起的导出记录（含 Root 亦不可查看他人），按当前权与到期时间实时投影。
func (h *Handler) handleListExports(c *gin.Context, side string) {
	user, okCaller := h.authenticateExportCaller(c, side)
	if !okCaller {
		return
	}

	page, err := parseConsolePage(c.Query("page"))
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	perPage, err := parseStrictPerPage(c.Query("per_page"), defaultExportListPerPage, maxExportListPerPage)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}

	resourceFilter := strings.ToLower(strings.TrimSpace(c.Query("resource")))
	if resourceFilter != "" {
		meta, exists := lookupExportDataset(resourceFilter)
		if !exists || meta.Scope != side {
			fail(c, http.StatusBadRequest, "invalid resource filter")
			return
		}
		if side == models.ExportScopeAdmin && !hasAdminDatasetExportPermission(user, meta.RequiredModule) {
			failWithCode(c, http.StatusForbidden, models.ExportReasonPermissionRevoked, "insufficient permissions for export resource")
			return
		}
		resourceFilter = meta.Resource
	}

	now := h.currentTime()
	var result consoleExportPageDTO
	err = withReadView(h.DB.WithContext(c.Request.Context()), func(tx *gorm.DB) error {
		var freshUser models.User
		if err := tx.First(&freshUser, "id = ?", user.ID).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return errExportPermRevoked
			}
			return err
		}
		if !freshUser.Enabled {
			return errExportPermRevoked
		}

		query := tx.Model(&models.ExportJob{}).
			Where("export_jobs.scope = ? AND export_jobs.initiator_id = ?", side, freshUser.ID)

		if side == models.ExportScopeAdmin {
			allowedDatasets := allowedAdminExportDatasets(&freshUser)
			if len(allowedDatasets) == 0 {
				result = consoleExportPageDTO{
					Items:      []consoleExportRecordDTO{},
					Page:       1,
					PerPage:    perPage,
					Total:      0,
					TotalPages: 1,
				}
				return nil
			}
			if resourceFilter != "" {
				if !slices.Contains(allowedDatasets, resourceFilter) {
					return errExportPermRevoked
				}
				query = query.Where("export_jobs.dataset = ?", resourceFilter)
			} else {
				query = query.Where("export_jobs.dataset IN ?", allowedDatasets)
			}
		} else if resourceFilter != "" {
			query = query.Where("export_jobs.dataset = ?", resourceFilter)
		}

		var total int64
		if err := query.Session(&gorm.Session{}).Count(&total).Error; err != nil {
			return err
		}
		totalPages := pageCount(total, perPage)
		effectivePage := page
		if effectivePage > totalPages {
			effectivePage = totalPages
		}
		if total == 0 {
			result = consoleExportPageDTO{
				Items:      []consoleExportRecordDTO{},
				Page:       effectivePage,
				PerPage:    perPage,
				Total:      0,
				TotalPages: totalPages,
			}
			return nil
		}

		var rows []models.ExportJob
		if err := query.Session(&gorm.Session{}).
			Order(consoleTimestampOrderExpr(tx, "export_jobs.accepted_at") + " DESC, export_jobs.id DESC").
			Offset((effectivePage - 1) * perPage).
			Limit(perPage).
			Find(&rows).Error; err != nil {
			return err
		}

		items := make([]consoleExportRecordDTO, 0, len(rows))
		for i := range rows {
			authzOK, reasonCode, vErr := jobs.VerifyExportJobAuthzTx(tx, &rows[i], false)
			if vErr != nil {
				return vErr
			}
			items = append(items, projectConsoleExportRecord(rows[i], now, authzOK, reasonCode))
		}
		result = consoleExportPageDTO{
			Items:      items,
			Page:       effectivePage,
			PerPage:    perPage,
			Total:      total,
			TotalPages: totalPages,
		}
		return nil
	})
	if err != nil {
		h.writeExportError(c, err, user.ID, resourceFilter)
		return
	}
	ok(c, result)
}

// handleGetExport 处理 GET /api/{app,admin}/exports/:exportId：
// 仅发起人本人可见，跨视角或他人（含 Root）一律 404 不泄漏存在性。
func (h *Handler) handleGetExport(c *gin.Context, side string) {
	user, okCaller := h.authenticateExportCaller(c, side)
	if !okCaller {
		return
	}
	exportID, okID := parseExportPathID(c.Param("exportId"))
	if !okID {
		fail(c, http.StatusNotFound, "export not found")
		return
	}

	now := h.currentTime()
	var (
		record consoleExportRecordDTO
		found  bool
	)
	err := withReadView(h.DB.WithContext(c.Request.Context()), func(tx *gorm.DB) error {
		var freshUser models.User
		if err := tx.First(&freshUser, "id = ?", user.ID).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return errExportPermRevoked
			}
			return err
		}
		if !freshUser.Enabled {
			return errExportPermRevoked
		}
		var job models.ExportJob
		if err := tx.Where("id = ? AND scope = ? AND initiator_id = ?", exportID, side, freshUser.ID).First(&job).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return nil
			}
			return err
		}
		if side == models.ExportScopeAdmin && !hasAdminDatasetExportPermission(&freshUser, job.RequiredModule) {
			return nil
		}
		authzOK, reasonCode, vErr := jobs.VerifyExportJobAuthzTx(tx, &job, false)
		if vErr != nil {
			return vErr
		}
		record = projectConsoleExportRecord(job, now, authzOK, reasonCode)
		found = true
		return nil
	})
	if err != nil {
		h.writeExportError(c, err, user.ID, "")
		return
	}
	if !found {
		fail(c, http.StatusNotFound, "export not found")
		return
	}
	ok(c, record)
}

// handleDownloadExport 处理 GET /api/{app,admin}/exports/:exportId/download：
// 严格校验本人归属、持续授权（撤权/重授不复活/目标升权/父任务删除）、就绪状态与实时过期（410 Gone）。
func (h *Handler) handleDownloadExport(c *gin.Context, side string) {
	user, okCaller := h.authenticateExportCaller(c, side)
	if !okCaller {
		return
	}
	if strings.EqualFold(strings.TrimSpace(c.GetHeader("Sec-Fetch-Site")), "cross-site") {
		fail(c, http.StatusForbidden, "same-origin request required")
		return
	}
	exportID, okID := parseExportPathID(c.Param("exportId"))
	if !okID {
		fail(c, http.StatusNotFound, "export not found")
		return
	}

	now := h.currentTime()
	var (
		job       models.ExportJob
		obj       models.ExportObject
		errStatus int
		errCode   string
		errMsg    string
	)
	readErr := withReadView(h.DB.WithContext(c.Request.Context()), func(tx *gorm.DB) error {
		if err := tx.Where("id = ? AND scope = ? AND initiator_id = ?", exportID, side, user.ID).First(&job).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				errStatus = http.StatusNotFound
				errMsg = "export not found"
				return nil
			}
			return err
		}

		// 持续验权：任何撤权、撤权重授、非 Root 目标升权或父任务删除均整份拒绝，绝不缩行。
		authzOK, reasonCode, vErr := jobs.VerifyExportJobAuthzTx(tx, &job, false)
		if vErr != nil {
			return vErr
		}
		if !authzOK {
			errStatus = http.StatusForbidden
			errCode = reasonCode
			if errCode == "" {
				errCode = ErrorCodeExportScopeRevoked
			}
			errMsg = "export authorization revoked"
			return nil
		}

		if job.FileStatus == models.ExportFileStatusRevoked {
			errStatus = http.StatusForbidden
			errCode = sanitizeTaskReasonCode(job.ReasonCode)
			if errCode == "" {
				errCode = models.ExportReasonPermissionRevoked
			}
			errMsg = "export file revoked"
			return nil
		}

		if job.Status != models.ExportStatusCompleted {
			errStatus = http.StatusConflict
			errCode = ErrorCodeExportNotReady
			errMsg = "export file is not ready"
			return nil
		}

		// 实时到期判定：即便后台清理任务尚未运行，到达 expires_at 即刻返回 410 Gone。
		if job.FileStatus == models.ExportFileStatusExpired || (job.ExpiresAt != nil && !now.Before(*job.ExpiresAt)) {
			errStatus = http.StatusGone
			errCode = ErrorCodeExportFileExpired
			errMsg = "export file has expired"
			return nil
		}

		if job.FileStatus != models.ExportFileStatusReady || job.ArtifactObjectID == nil || *job.ArtifactObjectID == 0 {
			errStatus = http.StatusNotFound
			errMsg = "export file unavailable"
			return nil
		}

		if err := tx.Where("id = ? AND purpose = ? AND state = ?", *job.ArtifactObjectID, models.ExportObjectPurposeArtifact, models.ExportObjectStateActive).
			First(&obj).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				errStatus = http.StatusNotFound
				errMsg = "export file unavailable"
				return nil
			}
			return err
		}
		return nil
	})
	if readErr != nil {
		slog.Warn("failed to load export for download", "user_id", user.ID, "export_id", exportID, "request_id", requestID(c), "error", readErr)
		fail(c, http.StatusInternalServerError, "failed to load export")
		return
	}
	if errStatus != 0 {
		if errCode != "" {
			failWithCode(c, errStatus, errCode, errMsg)
		} else {
			fail(c, errStatus, errMsg)
		}
		return
	}

	store, err := h.ensureExportStore()
	if err != nil {
		slog.Warn("failed to open export store", "user_id", user.ID, "export_id", exportID, "request_id", requestID(c), "error", err)
		fail(c, http.StatusInternalServerError, "export storage unavailable")
		return
	}
	f, size, err := store.Open(obj.ObjectKey)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			fail(c, http.StatusNotFound, "export file unavailable")
			return
		}
		slog.Warn("failed to open export artifact", "user_id", user.ID, "export_id", exportID, "request_id", requestID(c), "error", err)
		fail(c, http.StatusInternalServerError, "failed to read export file")
		return
	}
	defer func() { _ = f.Close() }()

	filename := sanitizeExportFilename(job.ArtifactFilename, buildExportDownloadFilename(job.Dataset, job.AcceptedAt, job.Format))
	h.audit("export.download", actor(c), fmt.Sprintf("%s:%d", job.Dataset, job.ID), fmt.Sprintf("format=%s rows=%d", job.Format, job.RowCount))
	writeExportAttachmentHeaders(c, job.Format, filename, size)
	c.Status(http.StatusOK)
	if _, copyErr := io.Copy(c.Writer, f); copyErr != nil {
		slog.Warn("export artifact stream interrupted", "user_id", user.ID, "export_id", exportID, "request_id", requestID(c), "error", copyErr)
	}
}

func allowedAdminExportDatasets(user *models.User) []string {
	out := make([]string, 0, len(exportDatasetOrder))
	for _, res := range exportDatasetOrder {
		meta := exportDatasetRegistry[res]
		if meta.Scope != models.ExportScopeAdmin {
			continue
		}
		if hasAdminDatasetExportPermission(user, meta.RequiredModule) {
			out = append(out, res)
		}
	}
	return out
}

// projectExportEffectiveFileStatus 依据当前时间与持续授权结果实时计算文件状态与可下载标记（绝不篡改任务终态）。
func projectExportEffectiveFileStatus(job models.ExportJob, now time.Time, authzOK bool, authzReason string) (fileStatus string, reasonCode string, downloadable bool) {
	fileStatus = strings.TrimSpace(job.FileStatus)
	if fileStatus == "" {
		fileStatus = models.ExportFileStatusNone
	}
	reasonCode = sanitizeTaskReasonCode(job.ReasonCode)

	if !authzOK {
		if fileStatus == models.ExportFileStatusReady || job.Status == models.ExportStatusCompleted {
			fileStatus = models.ExportFileStatusRevoked
		}
		if r := sanitizeTaskReasonCode(authzReason); r != "" {
			reasonCode = r
		}
		return fileStatus, reasonCode, false
	}

	if fileStatus == models.ExportFileStatusReady && job.ExpiresAt != nil && !now.Before(*job.ExpiresAt) {
		fileStatus = models.ExportFileStatusExpired
		if reasonCode == "" {
			reasonCode = models.ExportReasonFileExpired
		}
	}

	downloadable = job.Status == models.ExportStatusCompleted &&
		fileStatus == models.ExportFileStatusReady &&
		(job.ExpiresAt == nil || now.Before(*job.ExpiresAt))
	return fileStatus, reasonCode, downloadable
}

func projectConsoleExportRecord(job models.ExportJob, now time.Time, authzOK bool, authzReason string) consoleExportRecordDTO {
	fileStatus, reasonCode, downloadable := projectExportEffectiveFileStatus(job, now, authzOK, authzReason)
	var completedAt *time.Time
	if job.Status == models.ExportStatusCompleted && job.FinishedAt != nil {
		t := job.FinishedAt.UTC()
		completedAt = &t
	}
	var finishedAt *time.Time
	if job.FinishedAt != nil {
		t := job.FinishedAt.UTC()
		finishedAt = &t
	}
	var expiresAt *time.Time
	if job.ExpiresAt != nil {
		t := job.ExpiresAt.UTC()
		expiresAt = &t
	}
	return consoleExportRecordDTO{
		ExportID:          strconv.FormatUint(uint64(job.ID), 10),
		TaskRef:           jobs.FormatExportTaskRef(job.Scope, job.ID),
		Resource:          job.Dataset,
		Format:            job.Format,
		Status:            job.Status,
		FileStatus:        fileStatus,
		RowCount:          job.RowCount,
		WrittenRows:       job.WrittenRows,
		ArtifactFilename:  job.ArtifactFilename,
		ArtifactSizeBytes: job.ArtifactSizeBytes,
		ScopeMode:         job.ScopeMode,
		ReasonCode:        reasonCode,
		Downloadable:      downloadable,
		AcceptedAt:        job.AcceptedAt.UTC(),
		CreatedAt:         job.CreatedAt.UTC(),
		CompletedAt:       completedAt,
		FinishedAt:        finishedAt,
		ExpiresAt:         expiresAt,
	}
}

func decodeExportCreateRequest(body io.Reader) (consoleExportCreateRequest, error) {
	if body == nil {
		return consoleExportCreateRequest{}, errors.New("request body is required")
	}
	dec := json.NewDecoder(io.LimitReader(body, 2*1024*1024))
	dec.UseNumber()
	var req consoleExportCreateRequest
	if err := dec.Decode(&req); err != nil {
		return consoleExportCreateRequest{}, errors.New("invalid json payload")
	}
	return req, nil
}

func validateExportRequestID(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", errors.New("request_id is required")
	}
	if !utf8.ValidString(trimmed) || utf8.RuneCountInString(trimmed) > maxExportRequestIDRunes {
		return "", fmt.Errorf("request_id must be valid UTF-8 and at most %d characters", maxExportRequestIDRunes)
	}
	for _, r := range trimmed {
		if unicode.IsControl(r) {
			return "", errors.New("request_id contains invalid control characters")
		}
	}
	return trimmed, nil
}

func parseStrictSelectedExportIDs(rawIDs []string) ([]uint, []string, error) {
	if len(rawIDs) == 0 {
		return nil, nil, errors.New("selected_ids must contain at least one id")
	}
	seen := make(map[uint]struct{}, len(rawIDs))
	uintIDs := make([]uint, 0, len(rawIDs))
	normStrs := make([]string, 0, len(rawIDs))
	for _, raw := range rawIDs {
		trimmed := strings.TrimSpace(raw)
		if _, okNum := parseConsolePositiveInt64(trimmed); !okNum {
			return nil, nil, fmt.Errorf("invalid selected_id %q", raw)
		}
		parsed, err := auth.ParseUintID(trimmed)
		if err != nil || parsed == 0 {
			return nil, nil, fmt.Errorf("invalid selected_id %q", raw)
		}
		if _, dup := seen[parsed]; dup {
			return nil, nil, fmt.Errorf("duplicate selected_id %q", trimmed)
		}
		seen[parsed] = struct{}{}
		uintIDs = append(uintIDs, parsed)
		normStrs = append(normStrs, strconv.FormatUint(uint64(parsed), 10))
	}
	return uintIDs, normStrs, nil
}

func parseExportPathID(raw string) (uint, bool) {
	trimmed := strings.TrimSpace(raw)
	if _, okNum := parseConsolePositiveInt64(trimmed); !okNum {
		return 0, false
	}
	id, err := auth.ParseUintID(trimmed)
	if err != nil || id == 0 {
		return 0, false
	}
	return id, true
}

func computeExportRequestFingerprint(
	scope, resource, scopeMode string,
	selectedIDs []string,
	filters map[string]any,
	page, perPage int,
	sortKey, direction string,
	columns []string,
	format string,
) (string, error) {
	type canonicalPayload struct {
		Scope       string   `json:"scope"`
		Resource    string   `json:"resource"`
		ScopeMode   string   `json:"scope_mode"`
		SelectedIDs []string `json:"selected_ids,omitempty"`
		Filters     any      `json:"filters,omitempty"`
		Page        int      `json:"page,omitempty"`
		PerPage     int      `json:"per_page,omitempty"`
		Sort        string   `json:"sort,omitempty"`
		Direction   string   `json:"direction,omitempty"`
		Columns     []string `json:"columns"`
		Format      string   `json:"format"`
	}
	payload := canonicalPayload{
		Scope:       scope,
		Resource:    resource,
		ScopeMode:   scopeMode,
		SelectedIDs: selectedIDs,
		Filters:     canonicalizeJSONValue(filters),
		Page:        page,
		PerPage:     perPage,
		Sort:        strings.ToLower(strings.TrimSpace(sortKey)),
		Direction:   strings.ToLower(strings.TrimSpace(direction)),
		Columns:     columns,
		Format:      format,
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:]), nil
}

func canonicalizeJSONValue(v any) any {
	switch val := v.(type) {
	case nil:
		return nil
	case json.Number:
		return strings.TrimSpace(val.String())
	case map[string]any:
		if len(val) == 0 {
			return nil
		}
		out := make(map[string]any, len(val))
		for k, sub := range val {
			norm := canonicalizeJSONValue(sub)
			if norm == nil {
				continue
			}
			if s, ok := norm.(string); ok && strings.TrimSpace(s) == "" {
				continue
			}
			out[k] = norm
		}
		if len(out) == 0 {
			return nil
		}
		return out
	case []any:
		out := make([]any, len(val))
		for i, sub := range val {
			out[i] = canonicalizeJSONValue(sub)
		}
		return out
	default:
		return val
	}
}

func estimateExportCellsBytes(cells []exportkit.Cell) int64 {
	var total int64 = 16
	for _, cell := range cells {
		if cell.Null {
			total += 2
			continue
		}
		switch cell.Kind {
		case exportkit.CellString:
			total += int64(len(cell.Str)) + 4
		case exportkit.CellTime:
			total += 28
		default:
			total += 16
		}
	}
	return total
}

func exportContentType(format string) string {
	if strings.EqualFold(strings.TrimSpace(format), models.ExportFormatCSV) {
		return exportContentTypeCSV
	}
	return exportContentTypeXLSX
}

func buildExportDownloadFilename(resource string, acceptedAt time.Time, format string) string {
	ext := models.ExportFormatXLSX
	if strings.EqualFold(strings.TrimSpace(format), models.ExportFormatCSV) {
		ext = models.ExportFormatCSV
	}
	ts := acceptedAt.UTC().Format("20060102T150405Z")
	return sanitizeExportFilename(fmt.Sprintf("%s_%s.%s", resource, ts, ext), "export."+ext)
}

func sanitizeExportFilename(raw, fallback string) string {
	cleaned := strings.TrimSpace(raw)
	if cleaned == "" {
		return fallback
	}
	var b strings.Builder
	b.Grow(len(cleaned))
	for _, r := range cleaned {
		if unicode.IsControl(r) || r == '/' || r == '\\' || r == '"' || r == ';' || r == '<' || r == '>' || r == ':' || r == '|' || r == '?' || r == '*' {
			continue
		}
		b.WriteRune(r)
	}
	res := strings.Trim(strings.TrimSpace(b.String()), ".")
	if res == "" || len(res) > maxExportFilenameLen {
		return fallback
	}
	return res
}

func writeExportAttachmentHeaders(c *gin.Context, format, filename string, sizeBytes int64) {
	c.Header("Content-Type", exportContentType(format))
	c.Header("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"; filename*=UTF-8''%s`, filename, url.PathEscape(filename)))
	c.Header("Cache-Control", "private, no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	if sizeBytes >= 0 {
		c.Header("Content-Length", strconv.FormatInt(sizeBytes, 10))
	}
}

func isExportUniqueConstraintErr(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, gorm.ErrDuplicatedKey) {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "unique constraint") ||
		strings.Contains(msg, "duplicate key value") ||
		strings.Contains(msg, "sqlstate 23505")
}
