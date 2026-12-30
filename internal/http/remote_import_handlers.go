package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/remotesync"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

const (
	// 列宽上限与 PostgreSQL migration / GORM 模型定义严格对齐，避免超长写入拖垮整批导入。
	remoteImportAddressMaxRunes     = 320
	remoteImportDisplayNameMaxRunes = 120
	remoteImportSecretKindMaxRunes  = 40
	remoteImportLogStatusMaxRunes   = 40
	remoteImportLogErrorMaxRunes    = 1000
)

// remoteImportVerifyTimeout 为单条 verify_live 验活拉信的最大超时时间，测试可按需覆盖。
var remoteImportVerifyTimeout = 90 * time.Second

// clampImportRunes 按 Unicode 字符（rune）数安全截断，保证结果严格 ≤ maxRunes 且不破坏 UTF-8 编码。
func clampImportRunes(value string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	if utf8.RuneCountInString(value) <= maxRunes {
		return value
	}
	count := 0
	for idx := range value {
		if count == maxRunes {
			return value[:idx]
		}
		count++
	}
	return value
}

func isValidRemoteSecretKind(secretKind string) bool {
	if utf8.RuneCountInString(secretKind) > remoteImportSecretKindMaxRunes {
		return false
	}
	switch secretKind {
	case "oauth_refresh", "app_password", "imap_password":
		return true
	default:
		return false
	}
}

func (h *Handler) registerImportCancel(jobID uint, cancel context.CancelFunc) {
	h.importCancelMu.Lock()
	if h.importCancels == nil {
		h.importCancels = make(map[uint]context.CancelFunc)
	}
	h.importCancels[jobID] = cancel
	h.importCancelMu.Unlock()
}

func (h *Handler) unregisterImportCancel(jobID uint) {
	h.importCancelMu.Lock()
	delete(h.importCancels, jobID)
	h.importCancelMu.Unlock()
}

func (h *Handler) cancelImportJob(jobID uint) {
	h.importCancelMu.Lock()
	cancel := h.importCancels[jobID]
	h.importCancelMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

type remoteImportItemRequest struct {
	Line         int    `json:"line"`
	ProviderKind string `json:"provider_kind"`
	Address      string `json:"address"`
	Secret       string `json:"secret"`
	SecretKind   string `json:"secret_kind"`
	ClientID     string `json:"client_id"`
	Scopes       string `json:"scopes"`
	Resource     string `json:"resource"`
	ProxyURL     string `json:"proxy_url"`
	DisplayName  string `json:"display_name"`
}

type createRemoteImportJobRequest struct {
	Family      string                    `json:"family"`
	VerifyLive  bool                      `json:"verify_live"`
	GroupID     *uint                     `json:"group_id"`
	TagIDs      []uint                    `json:"tag_ids"`
	Note        string                    `json:"note"`
	Concurrency int                       `json:"concurrency"`
	Connections []remoteImportItemRequest `json:"connections"`
}

// preparedRemoteImportItem 仅携带主线程已加密后的密文，后台协程永不接触明文凭据。
type preparedRemoteImportItem struct {
	Line           int
	ProviderKind   string
	Address        string
	SecretCipher   string
	SecretKind     string
	ClientID       string
	Scopes         string
	Resource       string
	ProxyURLCipher string
	DisplayName    string
	PreErr         string
}

// loadOwnedImportJob 仅当 owner 与 family 同时匹配时返回任务，跨用户/跨 family 一律视为不存在。
func (h *Handler) loadOwnedImportJob(ownerID, jobID uint, family string) (*models.RemoteImportJob, error) {
	var job models.RemoteImportJob
	err := h.DB.Where("id = ? AND owner_id = ? AND family = ?", jobID, ownerID, family).First(&job).Error
	if err != nil {
		return nil, err
	}
	return &job, nil
}

func parseImportJobID(c *gin.Context) (uint, bool) {
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil || id == 0 {
		fail(c, http.StatusNotFound, "import job not found")
		return 0, false
	}
	return uint(id), true
}

// createRemoteImportJob 创建大批量外部邮箱后台导入任务（支持可选验活拉信并剔除失效账号）。
// 单次最多 10,000 条、请求体最大 10 MiB、同一用户同时只允许 1 个运行中任务。
func (h *Handler) createRemoteImportJob(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, models.RemoteImportMaxBodyBytes)
	var req createRemoteImportJobRequest
	decoder := json.NewDecoder(c.Request.Body)
	if err := decoder.Decode(&req); err != nil {
		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			fail(c, http.StatusRequestEntityTooLarge, "request body exceeds maximum size of 10 MiB")
			return
		}
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			fail(c, http.StatusRequestEntityTooLarge, "request body exceeds maximum size of 10 MiB")
			return
		}
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}

	family := strings.TrimSpace(req.Family)
	if !models.IsManagedRemoteFamily(family) {
		fail(c, http.StatusBadRequest, "family must be gmail or outlook")
		return
	}
	if !h.requireRemoteFamilyBindEnabled(c, family) {
		return
	}
	if len(req.Connections) == 0 {
		fail(c, http.StatusBadRequest, "connections required")
		return
	}
	if len(req.Connections) > models.RemoteImportJobMaxItems {
		fail(c, http.StatusBadRequest, fmt.Sprintf("connections exceed max import size of %d", models.RemoteImportJobMaxItems))
		return
	}

	concurrency := req.Concurrency
	if concurrency <= 0 {
		concurrency = models.RemoteImportDefaultConcurrency
	}
	if concurrency > models.RemoteImportMaxConcurrency {
		concurrency = models.RemoteImportMaxConcurrency
	}

	// 预先校验 group_id 与 tag_ids 归属，避免无效配置导致整批全错。
	var groupID *uint
	if req.GroupID != nil {
		var group models.RemoteConnectionGroup
		if err := h.DB.Where("id = ? AND owner_id = ?", *req.GroupID, user.ID).First(&group).Error; err != nil {
			fail(c, http.StatusBadRequest, "group not found")
			return
		}
		if group.Family != family {
			fail(c, http.StatusBadRequest, "group family does not match provider")
			return
		}
		idCopy := group.ID
		groupID = &idCopy
	}
	var tagIDs []uint
	if len(req.TagIDs) > 0 {
		for _, id := range req.TagIDs {
			if id == 0 {
				fail(c, http.StatusBadRequest, "one or more tags not found")
				return
			}
		}
		tagIDs = uniqueUints(req.TagIDs, 100)
		var tagCount int64
		if err := h.DB.Model(&models.RemoteConnectionTag{}).Where("owner_id = ? AND id IN ?", user.ID, tagIDs).Count(&tagCount).Error; err != nil {
			fail(c, http.StatusInternalServerError, "failed to validate tags")
			return
		}
		if int(tagCount) != len(tagIDs) {
			fail(c, http.StatusBadRequest, "one or more tags not found")
			return
		}
	}

	// 提前在主线程校验加密服务可用性，避免创建任务后全部加密失败。
	if _, err := h.sealSecret("probe"); err != nil {
		fail(c, http.StatusBadRequest, "secret encryption is unavailable")
		return
	}

	// 在主线程即完成凭据与代理加密，后台协程只接收最小加密副本，不保留明文。
	prepared := make([]preparedRemoteImportItem, 0, len(req.Connections))
	for i, item := range req.Connections {
		line := item.Line
		if line <= 0 {
			line = i + 1
		}
		kind := strings.TrimSpace(item.ProviderKind)
		address := strings.ToLower(strings.TrimSpace(item.Address))
		secretValue := strings.TrimSpace(item.Secret)
		entry := preparedRemoteImportItem{
			Line:        line,
			Address:     clampImportRunes(address, remoteImportAddressMaxRunes),
			DisplayName: clampImportRunes(strings.TrimSpace(item.DisplayName), remoteImportDisplayNameMaxRunes),
			Scopes:      strings.TrimSpace(item.Scopes),
			Resource:    strings.TrimSpace(item.Resource),
		}
		if kind == "" || address == "" || secretValue == "" {
			entry.PreErr = "provider_kind, address and secret are required"
			prepared = append(prepared, entry)
			continue
		}
		if utf8.RuneCountInString(address) > remoteImportAddressMaxRunes {
			entry.PreErr = "email address is too long"
			prepared = append(prepared, entry)
			continue
		}
		if !models.IsRemoteProviderKind(kind) {
			entry.PreErr = "unsupported provider_kind"
			prepared = append(prepared, entry)
			continue
		}
		if models.RemoteProviderFamily(kind) != family {
			entry.PreErr = "provider_kind does not belong to requested family"
			prepared = append(prepared, entry)
			continue
		}
		secretKind := strings.TrimSpace(item.SecretKind)
		if secretKind == "" {
			if kind == "microsoft_graph" || kind == "microsoft_imap" {
				secretKind = "oauth_refresh" //nolint:gosec // G101: 凭据类型枚举值，非硬编码密钥
			} else {
				secretKind = "app_password"
			}
		} else if !isValidRemoteSecretKind(secretKind) {
			entry.PreErr = "unsupported secret_kind"
			prepared = append(prepared, entry)
			continue
		}
		secretCipher, err := h.sealSecret(secretValue)
		if err != nil {
			entry.PreErr = "secret encryption is unavailable"
			prepared = append(prepared, entry)
			continue
		}
		proxyCipher, err := h.sealProxyURL(item.ProxyURL)
		if err != nil {
			entry.PreErr = remotePublicWriteError(err, "invalid proxy_url")
			prepared = append(prepared, entry)
			continue
		}
		clientID := strings.TrimSpace(item.ClientID)
		if (kind == "microsoft_graph" || kind == "microsoft_imap") && clientID == "" {
			clientID = h.defaultMicrosoftOAuthClientID()
		}
		entry.ProviderKind = kind
		entry.SecretCipher = secretCipher
		entry.SecretKind = secretKind
		entry.ClientID = clientID
		entry.ProxyURLCipher = proxyCipher
		prepared = append(prepared, entry)
	}

	note := clampImportRunes(strings.TrimSpace(req.Note), models.RemoteNoteMaxLen)
	now := time.Now()
	job := models.RemoteImportJob{
		OwnerID:     user.ID,
		Family:      family,
		Status:      "running",
		VerifyLive:  req.VerifyLive,
		Total:       len(prepared),
		Concurrency: concurrency,
		Revision:    1,
		StartedAt:   &now,
	}

	h.importStartMu.Lock()
	var activeCount int64
	if err := h.DB.Model(&models.RemoteImportJob{}).
		Where("owner_id = ? AND status IN ?", user.ID, []string{"pending", "running"}).
		Count(&activeCount).Error; err != nil {
		h.importStartMu.Unlock()
		fail(c, http.StatusInternalServerError, "import operation failed")
		return
	}
	if activeCount > 0 {
		h.importStartMu.Unlock()
		fail(c, http.StatusConflict, "已有正在进行的导入任务，请等待完成或先停止后再发起")
		return
	}
	if err := h.DB.Create(&job).Error; err != nil {
		h.importStartMu.Unlock()
		fail(c, http.StatusInternalServerError, "import operation failed")
		return
	}
	h.importStartMu.Unlock()

	isRoot := quota.IsRoot(user)
	go h.runRemoteImportJob(job.ID, user.ID, family, isRoot, req.VerifyLive, concurrency, groupID, tagIDs, note, prepared)
	created(c, job)
}

func (h *Handler) isImportJobStopping(jobID, ownerID uint, family string) bool {
	var job models.RemoteImportJob
	err := h.DB.Select("status", "stop_requested").
		Where("id = ? AND owner_id = ? AND family = ?", jobID, ownerID, family).
		First(&job).Error
	return err != nil || job.Status != "running" || job.StopRequested
}

func (h *Handler) insertPreparedRemoteConnection(ownerID uint, entry preparedRemoteImportItem, groupID *uint, tagIDs []uint, note string) (*models.RemoteConnection, error) {
	row := models.RemoteConnection{
		OwnerID:        ownerID,
		AccessMode:     models.RemoteAccessModeSelfBound,
		ProviderKind:   entry.ProviderKind,
		Address:        clampImportRunes(entry.Address, remoteImportAddressMaxRunes),
		DisplayName:    clampImportRunes(entry.DisplayName, remoteImportDisplayNameMaxRunes),
		Note:           clampImportRunes(note, models.RemoteNoteMaxLen),
		GroupID:        groupID,
		Status:         "initial",
		SecretCipher:   entry.SecretCipher,
		SecretKind:     clampImportRunes(entry.SecretKind, remoteImportSecretKindMaxRunes),
		ScopesJSON:     entry.Scopes,
		ClientID:       entry.ClientID,
		Resource:       entry.Resource,
		ProxyURLCipher: entry.ProxyURLCipher,
	}
	if err := h.DB.Transaction(func(tx *gorm.DB) error {
		if err := tx.Create(&row).Error; err != nil {
			return err
		}
		if len(tagIDs) > 0 {
			return h.replaceConnectionTags(tx, ownerID, row.ID, tagIDs)
		}
		return nil
	}); err != nil {
		return nil, err
	}
	row.SecretCipher = ""
	row.ProxyURLCipher = ""
	return &row, nil
}

func (h *Handler) runRemoteImportJob(
	jobID, ownerID uint,
	family string,
	isRoot, verifyLive bool,
	concurrency int,
	groupID *uint,
	tagIDs []uint,
	note string,
	items []preparedRemoteImportItem,
) {
	jobCtx, cancel := context.WithCancel(context.Background())
	h.registerImportCancel(jobID, cancel)

	var wait sync.WaitGroup
	var interrupted atomic.Bool
	var createMu sync.Mutex
	createCond := sync.NewCond(&createMu)
	inFlightVerifying := 0

	// 监听取消信号，确保 stop 时立刻唤醒所有阻塞在 createCond.Wait() 的协程；
	// 主任务退出前通过 defer cancel() 保证此监听协程必然退出不泄漏。
	cancelWatchDone := make(chan struct{})
	go func() {
		defer close(cancelWatchDone)
		<-jobCtx.Done()
		createMu.Lock()
		createCond.Broadcast()
		createMu.Unlock()
	}()

	// 顶层异常恢复与清理：无论正常结束还是发生未预期 panic，都先取消并等待监听协程退出、注销取消句柄；
	// 若发生 panic，则等待已派生子协程收尾后将运行中任务落为 failed + finished_at，彻底避免崩溃或锁死 409。
	defer func() {
		r := recover()
		cancel()
		<-cancelWatchDone
		h.unregisterImportCancel(jobID)
		if r != nil {
			slog.Error("remote import job panicked", "job_id", jobID, "owner_id", ownerID, "family", family, "panic_type", fmt.Sprintf("%T", r))
			wait.Wait()
			if err := h.DB.Model(&models.RemoteImportJob{}).
				Where("id = ? AND owner_id = ? AND status = ?", jobID, ownerID, "running").
				Updates(map[string]any{
					"status":      "failed",
					"reason_code": "interrupted_by_error",
					"revision":    gorm.Expr("revision + 1"),
					"finished_at": time.Now(),
				}).Error; err != nil {
				slog.Warn("import job panic finalization failed", "job_id", jobID)
			}
		}
	}()

	// 注册取消句柄后补查一次停止状态，消除 stop 与 goroutine 启动竞态。
	if h.isImportJobStopping(jobID, ownerID, family) {
		cancel()
	}

	verifyTimeout := remoteImportVerifyTimeout
	if verifyTimeout <= 0 {
		verifyTimeout = 90 * time.Second
	}

	syncFn := h.remoteImportSyncFunc
	if syncFn == nil && verifyLive {
		runner := h.newRemoteSyncRunner()
		syncFn = runner.SyncConnection
	}

	sem := make(chan struct{}, concurrency)
	seenAddresses := make(map[string]int, len(items))

loop:
	for _, item := range items {
		// 取得并发槽位时同时响应取消，避免排队期间继续派发。
		select {
		case sem <- struct{}{}:
		case <-jobCtx.Done():
			break loop
		}
		if jobCtx.Err() != nil || interrupted.Load() {
			<-sem
			break
		}
		var jobState models.RemoteImportJob
		err := h.DB.Select("status", "stop_requested").
			Where("id = ? AND owner_id = ? AND family = ?", jobID, ownerID, family).
			First(&jobState).Error
		if err != nil || jobState.Status != "running" || jobState.StopRequested || interrupted.Load() {
			<-sem
			if err != nil {
				interrupted.Store(true)
			}
			break
		}

		// 同一任务内批内重复地址直接跳过，不占并发建连名额。
		if item.PreErr == "" && item.Address != "" {
			if firstLine, dup := seenAddresses[item.Address]; dup {
				<-sem
				logRow := models.RemoteImportLog{
					JobID:     jobID,
					OwnerID:   ownerID,
					Line:      item.Line,
					Address:   clampImportRunes(item.Address, remoteImportAddressMaxRunes),
					Status:    "skipped",
					Error:     fmt.Sprintf("duplicate address in batch (first at line %d)", firstLine),
					CreatedAt: time.Now(),
				}
				if recErr := h.recordImportOutcome(&logRow); recErr != nil {
					interrupted.Store(true)
					slog.Warn("import duplicate result was not recorded", "job_id", jobID, "line", item.Line)
					break
				}
				continue
			}
			seenAddresses[item.Address] = item.Line
		}

		wait.Add(1)
		go func(entry preparedRemoteImportItem) {
			defer wait.Done()
			defer func() { <-sem }()
			// 外层兜底安全网：防止收尾写库自身异常时将未捕获 panic 扩散到进程级。
			defer func() {
				if r := recover(); r != nil {
					interrupted.Store(true)
					slog.Error("remote import worker cleanup panicked", "job_id", jobID, "owner_id", ownerID, "line", entry.Line, "panic_type", fmt.Sprintf("%T", r))
				}
			}()

			logRow := models.RemoteImportLog{
				JobID:     jobID,
				OwnerID:   ownerID,
				Line:      entry.Line,
				Address:   clampImportRunes(entry.Address, remoteImportAddressMaxRunes),
				Status:    "error",
				CreatedAt: time.Now(),
			}
			recordOutcome := true
			holdingCreateMu := false
			verifying := false
			var row *models.RemoteConnection

			// 统一收尾：捕获业务 panic、释放意外持有的互斥锁、递减 inFlightVerifying 并广播条件变量，随后落库明细日志。
			defer func() {
				if r := recover(); r != nil {
					slog.Error("remote import worker panicked", "job_id", jobID, "owner_id", ownerID, "line", entry.Line, "panic_type", fmt.Sprintf("%T", r))
					if holdingCreateMu {
						holdingCreateMu = false
						createMu.Unlock()
					}
					if row != nil {
						connID := row.ID
						logRow.ConnectionID = &connID
						_ = h.DB.Model(&models.RemoteConnection{}).
							Where("id = ? AND owner_id = ?", row.ID, ownerID).
							Updates(map[string]any{"status": "degraded", "last_error": "remote provider request failed"}).Error
					}
					logRow.Status = "error"
					logRow.Error = "import worker failed"
					recordOutcome = true
				}
				if verifying {
					createMu.Lock()
					inFlightVerifying--
					createCond.Broadcast()
					createMu.Unlock()
					verifying = false
				}
				if !recordOutcome {
					return
				}
				if recErr := h.recordImportOutcome(&logRow); recErr != nil {
					interrupted.Store(true)
					slog.Warn("import result was not recorded", "job_id", jobID, "line", entry.Line)
				}
			}()

			if entry.PreErr != "" {
				logRow.Status = "error"
				logRow.Error = entry.PreErr
				return
			}

			// 局部互斥锁保护「查库重 + 查套餐余量 + 创建连接」，防止并发验活超发上限，
			// 且某条验活剔除删库后即时释放名额供后续条目复用。
			createMu.Lock()
			holdingCreateMu = true
			for {
				if jobCtx.Err() != nil || interrupted.Load() || h.isImportJobStopping(jobID, ownerID, family) {
					holdingCreateMu = false
					createMu.Unlock()
					recordOutcome = false
					return
				}
				var existingCount int64
				if err := h.DB.Model(&models.RemoteConnection{}).
					Where("owner_id = ? AND address = ?", ownerID, entry.Address).
					Count(&existingCount).Error; err != nil {
					holdingCreateMu = false
					createMu.Unlock()
					logRow.Status = "error"
					logRow.Error = "failed to create remote connection"
					return
				}
				if existingCount > 0 {
					holdingCreateMu = false
					createMu.Unlock()
					logRow.Status = "skipped"
					logRow.Error = "address already exists"
					return
				}
				if !isRoot {
					eff, err := quota.ResolveDimension(h.DB, ownerID, quota.DimRemoteConnections)
					if err != nil {
						holdingCreateMu = false
						createMu.Unlock()
						logRow.Status = "error"
						logRow.Error = "failed to check quota"
						return
					}
					if eff.Limit > 0 && eff.Remaining <= 0 {
						// 并发验活期间若仍有在途验活占用名额，等待其完成（可能剔除删库）或收到任务取消再复查。
						if verifyLive && inFlightVerifying > 0 {
							if jobCtx.Err() != nil {
								holdingCreateMu = false
								createMu.Unlock()
								recordOutcome = false
								return
							}
							createCond.Wait()
							continue
						}
						holdingCreateMu = false
						createMu.Unlock()
						logRow.Status = "quota_exceeded"
						logRow.Error = "远程邮箱连接数已达当前套餐上限"
						return
					}
				}
				createdRow, createErr := h.insertPreparedRemoteConnection(ownerID, entry, groupID, tagIDs, note)
				if createErr != nil {
					holdingCreateMu = false
					createMu.Unlock()
					if isUniqueViolation(createErr) {
						logRow.Status = "skipped"
						logRow.Error = "address already exists"
						return
					}
					logRow.Status = "error"
					logRow.Error = remotePublicWriteError(createErr, "failed to create remote connection")
					return
				}
				row = createdRow
				if verifyLive {
					inFlightVerifying++
					verifying = true
				}
				holdingCreateMu = false
				createMu.Unlock()
				break
			}

			if !verifyLive {
				connID := row.ID
				logRow.Status = "created"
				logRow.ConnectionID = &connID
				return
			}

			result, syncErr := func() (remotesync.Result, error) {
				itemCtx, itemCancel := context.WithTimeout(jobCtx, verifyTimeout)
				defer itemCancel()
				return syncFn(itemCtx, row.ID, ownerID)
			}()
			if syncErr != nil {
				public, classified := remotesync.ClassifyRemoteError(syncErr)
				if classified == "reauthorization_required" {
					// 明确凭据失效：立即删库释放名额，不占用套餐配额。
					if delErr := h.deleteOwnedRemoteConnection(ownerID, row); delErr != nil {
						slog.Warn("failed to delete rejected import connection", "job_id", jobID, "connection_id", row.ID)
					}
					logRow.Status = "rejected_invalid"
					logRow.ConnectionID = nil
					logRow.Error = public
					return
				}
				// 网络超时、取消或临时限流等非凭据失效错误：保留入库并标记异常，避免误杀好号。
				_ = h.DB.Model(&models.RemoteConnection{}).
					Where("id = ? AND owner_id = ?", row.ID, ownerID).
					Updates(map[string]any{"status": "degraded", "last_error": public}).Error
				connID := row.ID
				logRow.Status = "degraded"
				logRow.ConnectionID = &connID
				logRow.ImportedMessages = result.Imported
				logRow.Error = public
				return
			}
			if !result.Complete {
				// 账号存活但本地存储已满：保留连接并记录 storage_exhausted。
				connID := row.ID
				logRow.Status = "storage_exhausted"
				logRow.ConnectionID = &connID
				logRow.ImportedMessages = result.Imported
				logRow.Error = "local storage exhausted"
				return
			}
			connID := row.ID
			logRow.Status = "created"
			logRow.ConnectionID = &connID
			logRow.ImportedMessages = result.Imported
		}(item)
	}

	wait.Wait()
	status := "completed"
	reasonOnNonStop := ""
	if interrupted.Load() {
		status = "failed"
		reasonOnNonStop = "interrupted_by_error"
	}
	if err := h.DB.Model(&models.RemoteImportJob{}).
		Where("id = ? AND owner_id = ? AND status = ?", jobID, ownerID, "running").
		Updates(map[string]any{
			"status":      gorm.Expr("CASE WHEN stop_requested THEN 'stopped' ELSE ? END", status),
			"reason_code": gorm.Expr("CASE WHEN stop_requested THEN 'stopped_by_user' ELSE ? END", reasonOnNonStop),
			"revision":    gorm.Expr("revision + 1"),
			"finished_at": time.Now(),
		}).Error; err != nil {
		slog.Warn("import job finalization failed", "job_id", jobID)
	}
}

// recordImportOutcome 在同一事务内原子递增任务计数并写入导入明细日志。
func (h *Handler) recordImportOutcome(row *models.RemoteImportLog) error {
	row.Address = clampImportRunes(row.Address, remoteImportAddressMaxRunes)
	row.Status = clampImportRunes(row.Status, remoteImportLogStatusMaxRunes)
	row.Error = clampImportRunes(row.Error, remoteImportLogErrorMaxRunes)
	updates := map[string]any{
		"processed": gorm.Expr("processed + 1"),
		"revision":  gorm.Expr("revision + 1"),
	}
	switch row.Status {
	case "created":
		updates["created"] = gorm.Expr("created + 1")
	case "skipped":
		updates["skipped"] = gorm.Expr("skipped + 1")
	case "rejected_invalid":
		updates["rejected"] = gorm.Expr("rejected + 1")
	case "degraded":
		updates["created"] = gorm.Expr("created + 1")
		updates["degraded"] = gorm.Expr("degraded + 1")
	case "storage_exhausted":
		updates["created"] = gorm.Expr("created + 1")
		updates["storage_stopped"] = gorm.Expr("storage_stopped + 1")
	case "quota_exceeded", "error":
		updates["failed"] = gorm.Expr("failed + 1")
	default:
		updates["failed"] = gorm.Expr("failed + 1")
	}
	return h.DB.Transaction(func(tx *gorm.DB) error {
		res := tx.Model(&models.RemoteImportJob{}).
			Where("id = ? AND owner_id = ? AND status = ? AND processed < total", row.JobID, row.OwnerID, "running").
			Updates(updates)
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected != 1 {
			return gorm.ErrRecordNotFound
		}
		return tx.Create(row).Error
	})
}

func (h *Handler) listRemoteImportJobs(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	family, okFamily := requireRemoteFamilyQuery(c)
	if !okFamily {
		return
	}
	limit := parseLimit(c.Query("limit"), 20, 100)
	jobs := make([]models.RemoteImportJob, 0)
	if err := h.DB.Where("owner_id = ? AND family = ?", user.ID, family).
		Order("id desc").
		Limit(limit).
		Find(&jobs).Error; err != nil {
		fail(c, http.StatusInternalServerError, "import operation failed")
		return
	}
	ok(c, jobs)
}

func (h *Handler) getRemoteImportJob(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	family, okFamily := requireRemoteFamilyQuery(c)
	if !okFamily {
		return
	}
	id, okID := parseImportJobID(c)
	if !okID {
		return
	}
	job, err := h.loadOwnedImportJob(user.ID, id, family)
	if err != nil {
		fail(c, http.StatusNotFound, "import job not found")
		return
	}
	ok(c, job)
}

func (h *Handler) stopRemoteImportJob(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	family, okFamily := requireRemoteFamilyQuery(c)
	if !okFamily {
		return
	}
	id, okID := parseImportJobID(c)
	if !okID {
		return
	}
	res := h.DB.Model(&models.RemoteImportJob{}).
		Where("id = ? AND owner_id = ? AND family = ? AND status = ?", id, user.ID, family, "running").
		Updates(map[string]any{
			"stop_requested": true,
			"reason_code":    "stopped_by_user",
			"revision":       gorm.Expr("revision + 1"),
		})
	if res.Error != nil {
		fail(c, http.StatusInternalServerError, "import update failed")
		return
	}
	if res.RowsAffected == 0 {
		fail(c, http.StatusNotFound, "running import job not found")
		return
	}
	h.cancelImportJob(id)
	ok(c, gin.H{"ok": true, "stop_requested": true})
}

func (h *Handler) streamRemoteImportJob(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	family, okFamily := requireRemoteFamilyQuery(c)
	if !okFamily {
		return
	}
	id, okID := parseImportJobID(c)
	if !okID {
		return
	}
	job, err := h.loadOwnedImportJob(user.ID, id, family)
	if err != nil {
		fail(c, http.StatusNotFound, "import job not found")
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
		// 先排尽终态日志再发最终 job 与 done 事件，避免客户端提前断流漏收日志。
		if !terminal && !send("job", job) {
			return
		}
		for {
			var logs []models.RemoteImportLog
			if err := h.DB.WithContext(ctx).
				Where("job_id = ? AND owner_id = ? AND id > ?", id, user.ID, lastLogID).
				Order("id asc").
				Limit(batch).
				Find(&logs).Error; err != nil {
				if !c.Writer.Written() {
					fail(c, http.StatusInternalServerError, "import logs unavailable")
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
			job, err = h.loadOwnedImportJob(user.ID, id, family)
			if err != nil {
				return
			}
		}
	}
}

func (h *Handler) listRemoteImportLogs(c *gin.Context) {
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
			fail(c, http.StatusNotFound, "import job not found")
			return
		}
		if _, err := h.loadOwnedImportJob(user.ID, uint(jobID), family); err != nil {
			fail(c, http.StatusNotFound, "import job not found")
			return
		}
		query = query.Where("job_id = ?", jobID)
	} else {
		sub := h.DB.Model(&models.RemoteImportJob{}).
			Select("id").
			Where("owner_id = ? AND family = ?", user.ID, family)
		query = query.Where("job_id IN (?)", sub)
	}
	if status := strings.TrimSpace(c.Query("status")); status != "" {
		query = query.Where("status = ?", status)
	}
	if onlyIssues := strings.TrimSpace(c.Query("only_issues")); strings.EqualFold(onlyIssues, "true") || onlyIssues == "1" {
		query = query.Where("status <> ?", "created")
	}
	if raw := strings.TrimSpace(c.Query("before_id")); raw != "" {
		before, err := strconv.ParseUint(raw, 10, 63)
		if err != nil || before == 0 {
			fail(c, http.StatusBadRequest, "invalid before_id")
			return
		}
		query = query.Where("id < ?", before)
	}
	limit := parseLimit(c.Query("limit"), 100, 500)
	logs := make([]models.RemoteImportLog, 0)
	if err := query.Order("id desc").Limit(limit).Find(&logs).Error; err != nil {
		fail(c, http.StatusInternalServerError, "import operation failed")
		return
	}
	ok(c, logs)
}
