package httpapi

import (
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"jovemail/internal/auth"
	"jovemail/internal/batchreview"
	"jovemail/internal/billing"
	"jovemail/internal/models"
	"jovemail/internal/quota"
)

const batchResultsPath = "/api/batch-tasks/:id/results"

func allowBatchKey(c *gin.Context, key *models.APIKey) bool {
	if c.FullPath() != batchResultsPath {
		return key.BatchTaskID == nil
	}
	id, err := auth.ParseUintID(c.Param("id"))
	return err == nil && c.Request.Method == http.MethodGet && key.BatchTaskID != nil && *key.BatchTaskID == id && key.OwnerID != nil
}
func (h *Handler) registerBatchRoutes(api *gin.RouterGroup) {
	g := api.Group("/batch-tasks", h.perAPIRateLimit(5, 25))
	g.GET("/:id/results", h.batchResults)
	g.Use(func(c *gin.Context) {
		if _, loggedIn := h.requireLogin(c); !loggedIn {
			c.Abort()
			return
		}
		c.Header("Cache-Control", "private, no-store")
		c.Next()
	})
	g.GET("", h.listBatchTasks)
	g.POST("", h.createBatchTask)
	g.GET("/:id", h.batchDetail)
	g.POST("/:id/start", h.startBatchTask)
	g.POST("/:id/stop", h.stopBatchTask)
	g.POST("/:id/correct", h.correctBatchTarget)
	g.GET("/:id/candidates", h.batchCandidates)
	g.POST("/:id/key", h.createBatchKey)
	g.DELETE("/:id/key/:keyID", h.deleteBatchKey)
	g.DELETE("/:id", h.removeBatchTask)

	// 本人会话控制台内部查询路由（严格禁止任务专用 Key 或普通 API Key 调用）。
	appGroup := api.Group("/app/batch-tasks", h.perAPIRateLimit(5, 25))
	appGroup.Use(func(c *gin.Context) {
		if _, loggedIn := h.requireLogin(c); !loggedIn {
			c.Abort()
			return
		}
		c.Header("Cache-Control", "private, no-store")
		c.Next()
	})
	appGroup.GET("", h.listAppBatchTasks)
	appGroup.GET("/:id/items", h.listAppBatchTaskItems)
}
func (h *Handler) batchService(c *gin.Context) batchreview.Service {
	return batchreview.Service{DB: h.DB.WithContext(c.Request.Context()), Grace: h.Config.BatchReviewGrace}
}
func batchFailure(c *gin.Context, err error) {
	switch {
	case errors.Is(err, batchreview.ErrInvalid):
		fail(c, http.StatusBadRequest, "invalid batch input")
	case errors.Is(err, batchreview.ErrNotReady):
		fail(c, http.StatusConflict, "batch targets not ready")
	case errors.Is(err, batchreview.ErrConflict):
		fail(c, http.StatusConflict, "batch state changed")
	case errors.Is(err, gorm.ErrRecordNotFound):
		fail(c, http.StatusNotFound, "not_found")
	default:
		fail(c, http.StatusInternalServerError, "batch operation failed")
	}
}
func batchID(c *gin.Context) (uint, bool) {
	id, err := auth.ParseUintID(c.Param("id"))
	if err != nil || id == 0 {
		batchFailure(c, batchreview.ErrInvalid)
		return 0, false
	}
	return id, true
}
func (h *Handler) listBatchTasks(c *gin.Context) {
	list, err := h.batchService(c).List(currentUser(c).ID)
	if err != nil {
		batchFailure(c, err)
		return
	}
	ok(c, list)
}
func (h *Handler) createBatchTask(c *gin.Context) {
	var input batchreview.CreateInput
	if c.ShouldBindJSON(&input) != nil {
		batchFailure(c, batchreview.ErrInvalid)
		return
	}
	s := h.batchService(c)
	owner := currentUser(c).ID
	now := time.Now().UTC()
	id, err := s.Create(owner, input, now)
	if err != nil {
		batchFailure(c, err)
		return
	}
	out, err := s.Detail(owner, id, now, false)
	if err != nil {
		batchFailure(c, err)
		return
	}
	created(c, out)
}
func (h *Handler) batchResults(c *gin.Context) {
	key := currentAPIKey(c)
	if key == nil || !allowBatchKey(c, key) {
		fail(c, http.StatusUnauthorized, "task api key required")
		return
	}
	c.Header("Cache-Control", "private, no-store")
	out, err := h.batchService(c).Detail(*key.OwnerID, *key.BatchTaskID, time.Now().UTC(), true)
	if err != nil {
		batchFailure(c, err)
		return
	}
	ok(c, out)
}
func (h *Handler) batchDetail(c *gin.Context) {
	id, valid := batchID(c)
	if !valid {
		return
	}
	out, err := h.batchService(c).Detail(currentUser(c).ID, id, time.Now().UTC(), false)
	if err != nil {
		batchFailure(c, err)
		return
	}
	ok(c, out)
}
func (h *Handler) startBatchTask(c *gin.Context) {
	id, valid := batchID(c)
	if !valid {
		return
	}
	var input batchreview.StartInput
	if c.ShouldBindJSON(&input) != nil {
		batchFailure(c, batchreview.ErrInvalid)
		return
	}
	if err := h.batchService(c).Start(currentUser(c).ID, id, input, time.Now().UTC()); err != nil {
		batchFailure(c, err)
		return
	}
	h.batchDetail(c)
}
func (h *Handler) stopBatchTask(c *gin.Context) {
	id, valid := batchID(c)
	if !valid {
		return
	}
	var input batchreview.StopInput
	if c.ShouldBindJSON(&input) != nil {
		batchFailure(c, batchreview.ErrInvalid)
		return
	}
	if err := h.batchService(c).Stop(currentUser(c).ID, id, input.RoundID, time.Now().UTC()); err != nil {
		batchFailure(c, err)
		return
	}
	h.batchDetail(c)
}
func (h *Handler) correctBatchTarget(c *gin.Context) {
	id, valid := batchID(c)
	if !valid {
		return
	}
	var input batchreview.CorrectionInput
	if c.ShouldBindJSON(&input) != nil {
		batchFailure(c, batchreview.ErrInvalid)
		return
	}
	if err := h.batchService(c).Correct(currentUser(c).ID, id, input, time.Now().UTC()); err != nil {
		batchFailure(c, err)
		return
	}
	h.batchDetail(c)
}
func (h *Handler) batchCandidates(c *gin.Context) {
	id, valid := batchID(c)
	if !valid {
		return
	}
	target, err := auth.ParseUintID(c.Query("target_id"))
	if err != nil {
		batchFailure(c, batchreview.ErrInvalid)
		return
	}
	out, err := h.batchService(c).Candidates(currentUser(c).ID, id, target, time.Now().UTC())
	if err != nil {
		batchFailure(c, err)
		return
	}
	ok(c, out)
}
func (h *Handler) createBatchKey(c *gin.Context) {
	id, valid := batchID(c)
	if !valid {
		return
	}
	var input struct {
		Name string `json:"name"`
	}
	if c.ShouldBindJSON(&input) != nil || strings.TrimSpace(input.Name) == "" || utf8.RuneCountInString(input.Name) > 120 {
		batchFailure(c, batchreview.ErrInvalid)
		return
	}
	owner := currentUser(c).ID
	var key *models.APIKey
	var plain string
	err := h.DB.Transaction(func(tx *gorm.DB) error {
		user, err := quota.BilledUser(tx, owner)
		if err != nil {
			return err
		}
		if err = tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("id = ? AND owner_id = ?", id, owner).First(&models.BatchTask{}).Error; err != nil {
			return err
		}
		if !quota.IsRoot(user) {
			eff, err := quota.ResolveDimension(tx, owner, quota.DimAPIKeys)
			if err != nil {
				return err
			}
			if err = quota.CheckRemaining(quota.DimAPIKeys, eff.Limit, eff.Used, 1, eff.ResetAt); err != nil {
				return err
			}
		}
		service := auth.APIKeyService{DB: tx}
		key, plain, err = service.CreateBatchReader(owner, id, input.Name, h.Config.APIKeyDefaultDailyCap)
		return err
	})
	if err != nil {
		walletFailure(c, err)
		return
	}
	h.audit("batch.key.create", actor(c), c.Param("id"), "")
	created(c, gin.H{"key_id": key.ID, "plain_key": plain})
}
func (h *Handler) deleteBatchKey(c *gin.Context) {
	id, valid := batchID(c)
	if !valid {
		return
	}
	keyID, err := auth.ParseUintID(c.Param("keyID"))
	if err != nil {
		batchFailure(c, batchreview.ErrInvalid)
		return
	}
	h.deleteBatchResource(c, id, &keyID)
}
func (h *Handler) removeBatchTask(c *gin.Context) {
	id, valid := batchID(c)
	if !valid {
		return
	}
	h.deleteBatchResource(c, id, nil)
}
func (h *Handler) deleteBatchResource(c *gin.Context, id uint, keyID *uint) {
	owner := currentUser(c).ID
	err := h.DB.Transaction(func(tx *gorm.DB) error {
		if _, err := quota.BilledUser(tx, owner); err != nil {
			return err
		}
		keys := tx.Model(&models.APIKey{}).Where("owner_id = ? AND batch_task_id = ?", owner, id)
		if keyID != nil {
			keys = keys.Where("id = ?", *keyID)
		}
		var pending int64
		if err := tx.Model(&models.APICallHold{}).Where("api_key_id IN (?)", keys.Select("id")).Count(&pending).Error; err != nil {
			return err
		}
		if pending != 0 {
			return billing.ErrCallPending
		}
		if keyID == nil {
			return (batchreview.Service{DB: tx}).Remove(owner, id)
		}
		res := tx.Where("id = ? AND owner_id = ? AND batch_task_id = ?", *keyID, owner, id).Delete(&models.APIKey{})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			return gorm.ErrRecordNotFound
		}
		return nil
	})
	if err != nil {
		walletFailure(c, err)
		return
	}
	action := "batch.remove"
	if keyID != nil {
		action = "batch.key.revoke"
	}
	h.audit(action, actor(c), c.Param("id"), "")
	ok(c, gin.H{"ok": true})
}

type appBatchTasksQueryFilter struct {
	Page          int
	PerPage       int
	Status        string
	Mode          string
	Q             string
	CreatedFrom   *time.Time
	CreatedBefore *time.Time
	Sort          string
	Direction     string
}

func parseAppBatchTasksQuery(c *gin.Context) (appBatchTasksQueryFilter, error) {
	spec := appBatchTasksDatasetSpec
	page, err := parseConsolePage(c.Query("page"))
	if err != nil {
		return appBatchTasksQueryFilter{}, err
	}
	perPage, err := parseConsolePerPage(c.Query("per_page"), spec)
	if err != nil {
		return appBatchTasksQueryFilter{}, err
	}
	status, err := parseConsoleEnumFilter("status", c.Query("status"), spec)
	if err != nil {
		return appBatchTasksQueryFilter{}, err
	}
	mode, err := parseConsoleEnumFilter("mode", c.Query("mode"), spec)
	if err != nil {
		return appBatchTasksQueryFilter{}, err
	}
	q, err := parseConsoleSearch(c.Query("q"))
	if err != nil {
		return appBatchTasksQueryFilter{}, err
	}
	fromTime, beforeTime, err := parseConsoleTimeRange(c.Query("created_from"), c.Query("created_before"), spec)
	if err != nil {
		return appBatchTasksQueryFilter{}, err
	}
	sortKey, direction, err := parseConsoleSort(c.Query("sort"), c.Query("direction"), spec)
	if err != nil {
		return appBatchTasksQueryFilter{}, err
	}
	return appBatchTasksQueryFilter{
		Page:          page,
		PerPage:       perPage,
		Status:        status,
		Mode:          mode,
		Q:             q,
		CreatedFrom:   fromTime,
		CreatedBefore: beforeTime,
		Sort:          sortKey,
		Direction:     direction,
	}, nil
}

// GET /api/app/batch-tasks — 本人批量核对任务分页查询（仅本人会话，严格按 owner_id 隔离，只读快照汇总）。
func (h *Handler) listAppBatchTasks(c *gin.Context) {
	ownerID := currentUser(c).ID
	filter, err := parseAppBatchTasksQuery(c)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}

	var (
		items         []batchreview.TaskDTO
		total         int64
		totalPages    int
		effectivePage int
		summary       map[string]int64
	)

	if err := withReadView(h.DB.WithContext(c.Request.Context()), func(tx *gorm.DB) error {
		base := tx.Model(&models.BatchTask{}).Where("batch_tasks.owner_id = ?", ownerID)
		if filter.Status != "" {
			base = base.Where("batch_tasks.status = ?", filter.Status)
		}
		if filter.Mode != "" {
			base = base.Where("batch_tasks.mode = ?", filter.Mode)
		}
		if filter.Q != "" {
			like := likeContainsLiteral(strings.ToLower(filter.Q))
			cond := "(LOWER(batch_tasks.name) LIKE ?" + likeEscapeClause
			args := []any{like}
			if exactID, okID := parseConsolePositiveInt64(filter.Q); okID {
				cond += " OR batch_tasks.id = ?"
				args = append(args, exactID)
			}
			cond += ")"
			base = base.Where(cond, args...)
		}
		base = applyConsoleTimeRange(base, "batch_tasks.created_at", filter.CreatedFrom, filter.CreatedBefore)

		var agg struct {
			Total     int64
			Draft     int64
			Partial   int64
			Running   int64
			Checking  int64
			Completed int64
			Stopped   int64
		}
		if err := base.Session(&gorm.Session{}).
			Select(
				"COUNT(*) AS total, " +
					"COALESCE(SUM(CASE WHEN batch_tasks.status = 'draft' THEN 1 ELSE 0 END), 0) AS draft, " +
					"COALESCE(SUM(CASE WHEN batch_tasks.status = 'partial' THEN 1 ELSE 0 END), 0) AS partial, " +
					"COALESCE(SUM(CASE WHEN batch_tasks.status = 'running' THEN 1 ELSE 0 END), 0) AS running, " +
					"COALESCE(SUM(CASE WHEN batch_tasks.status = 'checking' THEN 1 ELSE 0 END), 0) AS checking, " +
					"COALESCE(SUM(CASE WHEN batch_tasks.status = 'completed' THEN 1 ELSE 0 END), 0) AS completed, " +
					"COALESCE(SUM(CASE WHEN batch_tasks.status = 'stopped' THEN 1 ELSE 0 END), 0) AS stopped",
			).
			Scan(&agg).Error; err != nil {
			return err
		}

		total = agg.Total
		summary = map[string]int64{
			"total":     agg.Total,
			"draft":     agg.Draft,
			"partial":   agg.Partial,
			"running":   agg.Running,
			"checking":  agg.Checking,
			"completed": agg.Completed,
			"stopped":   agg.Stopped,
		}

		totalPages = pageCount(total, filter.PerPage)
		effectivePage = filter.Page
		if effectivePage > totalPages {
			effectivePage = totalPages
		}
		if total == 0 {
			items = []batchreview.TaskDTO{}
			return nil
		}

		dirSQL := "DESC"
		if filter.Direction == "asc" {
			dirSQL = "ASC"
		}
		var orderSQL string
		switch filter.Sort {
		case "updated_at":
			orderSQL = consoleTimestampOrderExpr(tx, "batch_tasks.updated_at") + " " + dirSQL + ", batch_tasks.id " + dirSQL
		case "status":
			orderSQL = "batch_tasks.status " + dirSQL + ", batch_tasks.id " + dirSQL
		case "id":
			orderSQL = "batch_tasks.id " + dirSQL
		default:
			orderSQL = consoleTimestampOrderExpr(tx, "batch_tasks.created_at") + " " + dirSQL + ", batch_tasks.id " + dirSQL
		}

		var tasks []models.BatchTask
		if err := base.Session(&gorm.Session{}).
			Order(orderSQL).
			Offset((effectivePage - 1) * filter.PerPage).
			Limit(filter.PerPage).
			Find(&tasks).Error; err != nil {
			return err
		}

		var buildErr error
		items, buildErr = batchreview.BuildTaskDTOs(tx, tasks)
		return buildErr
	}); err != nil {
		batchFailure(c, err)
		return
	}

	ok(c, gin.H{
		"items":       items,
		"page":        effectivePage,
		"per_page":    filter.PerPage,
		"total":       total,
		"total_pages": totalPages,
		"summary":     summary,
	})
}

type appBatchTaskItemsQueryFilter struct {
	Page      int
	PerPage   int
	Status    string
	Corrected *bool
	RoundID   *int64
	Q         string
	Sort      string
	Direction string
}

func parseAppBatchTaskItemsQuery(c *gin.Context) (appBatchTaskItemsQueryFilter, error) {
	spec := batchReviewResultsDatasetSpec
	page, err := parseConsolePage(c.Query("page"))
	if err != nil {
		return appBatchTaskItemsQueryFilter{}, err
	}
	perPage, err := parseConsolePerPage(c.Query("per_page"), spec)
	if err != nil {
		return appBatchTaskItemsQueryFilter{}, err
	}
	if _, _, err := parseConsoleTimeRange(c.Query("created_from"), c.Query("created_before"), spec); err != nil {
		return appBatchTaskItemsQueryFilter{}, err
	}
	status, err := parseConsoleEnumFilter("status", c.Query("status"), spec)
	if err != nil {
		return appBatchTaskItemsQueryFilter{}, err
	}
	correctedRaw, err := parseConsoleEnumFilter("corrected", c.Query("corrected"), spec)
	if err != nil {
		return appBatchTaskItemsQueryFilter{}, err
	}
	var corrected *bool
	switch correctedRaw {
	case "true":
		v := true
		corrected = &v
	case "false":
		v := false
		corrected = &v
	}
	var roundID *int64
	if raw := strings.TrimSpace(c.Query("round_id")); raw != "" {
		parsed, okID := parseConsolePositiveInt64(raw)
		if !okID {
			return appBatchTaskItemsQueryFilter{}, errors.New("round_id must be a positive integer")
		}
		roundID = &parsed
	}
	q, err := parseConsoleSearch(c.Query("q"))
	if err != nil {
		return appBatchTaskItemsQueryFilter{}, err
	}
	sortKey, direction, err := parseConsoleSort(c.Query("sort"), c.Query("direction"), spec)
	if err != nil {
		return appBatchTaskItemsQueryFilter{}, err
	}
	return appBatchTaskItemsQueryFilter{
		Page:      page,
		PerPage:   perPage,
		Status:    status,
		Corrected: corrected,
		RoundID:   roundID,
		Q:         q,
		Sort:      sortKey,
		Direction: direction,
	}, nil
}

// GET /api/app/batch-tasks/:id/items — 本人批量核对任务的逐址明细分页查询（仅本人会话，错人/不存在 404）。
func (h *Handler) listAppBatchTaskItems(c *gin.Context) {
	taskID, valid := batchID(c)
	if !valid {
		return
	}
	filter, err := parseAppBatchTaskItemsQuery(c)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}

	ownerID := currentUser(c).ID
	now := h.now().UTC()
	var (
		items         []batchreview.TargetDTO
		total         int64
		totalPages    int
		effectivePage int
		summary       map[string]int64
	)

	if err := withReadView(h.DB.WithContext(c.Request.Context()), func(tx *gorm.DB) error {
		var task models.BatchTask
		if err := tx.Where("id = ? AND owner_id = ?", taskID, ownerID).First(&task).Error; err != nil {
			return err
		}

		base := tx.Model(&models.BatchTarget{}).Where("batch_targets.task_id = ?", task.ID)
		if filter.Status != "" {
			base = base.Where("batch_targets.status = ?", filter.Status)
		}
		if filter.Corrected != nil {
			base = base.Where("batch_targets.corrected = ?", *filter.Corrected)
		}
		if filter.RoundID != nil {
			base = base.Where("batch_targets.round_id = ?", *filter.RoundID)
		}
		// 仅搜邮箱地址与精确正整数 target id，绝不搜预期值或任何邮件内容。
		if filter.Q != "" {
			like := likeContainsLiteral(strings.ToLower(filter.Q))
			cond := "(LOWER(batch_targets.email) LIKE ?" + likeEscapeClause
			args := []any{like}
			if exactID, okID := parseConsolePositiveInt64(filter.Q); okID {
				cond += " OR batch_targets.id = ?"
				args = append(args, exactID)
			}
			cond += ")"
			base = base.Where(cond, args...)
		}

		var agg struct {
			Total      int64
			Pending    int64
			Waiting    int64
			Review     int64
			Confirmed  int64
			Missed     int64
			Incomplete int64
			Stopped    int64
			Corrected  int64
		}
		if err := base.Session(&gorm.Session{}).
			Select(
				"COUNT(*) AS total, "+
					"COALESCE(SUM(CASE WHEN batch_targets.status = 'pending' THEN 1 ELSE 0 END), 0) AS pending, "+
					"COALESCE(SUM(CASE WHEN batch_targets.status = 'waiting' THEN 1 ELSE 0 END), 0) AS waiting, "+
					"COALESCE(SUM(CASE WHEN batch_targets.status = 'review' THEN 1 ELSE 0 END), 0) AS review, "+
					"COALESCE(SUM(CASE WHEN batch_targets.status = 'confirmed' THEN 1 ELSE 0 END), 0) AS confirmed, "+
					"COALESCE(SUM(CASE WHEN batch_targets.status = 'missed' THEN 1 ELSE 0 END), 0) AS missed, "+
					"COALESCE(SUM(CASE WHEN batch_targets.status = 'incomplete' THEN 1 ELSE 0 END), 0) AS incomplete, "+
					"COALESCE(SUM(CASE WHEN batch_targets.status = 'stopped' THEN 1 ELSE 0 END), 0) AS stopped, "+
					"COALESCE(SUM(CASE WHEN batch_targets.corrected = ? THEN 1 ELSE 0 END), 0) AS corrected",
				true,
			).
			Scan(&agg).Error; err != nil {
			return err
		}

		total = agg.Total
		summary = map[string]int64{
			"total":      agg.Total,
			"pending":    agg.Pending,
			"waiting":    agg.Waiting,
			"review":     agg.Review,
			"confirmed":  agg.Confirmed,
			"missed":     agg.Missed,
			"incomplete": agg.Incomplete,
			"stopped":    agg.Stopped,
			"corrected":  agg.Corrected,
		}

		totalPages = pageCount(total, filter.PerPage)
		effectivePage = filter.Page
		if effectivePage > totalPages {
			effectivePage = totalPages
		}
		if total == 0 {
			items = []batchreview.TargetDTO{}
			return nil
		}

		dirSQL := "ASC"
		if filter.Direction == "desc" {
			dirSQL = "DESC"
		}
		var orderSQL string
		switch filter.Sort {
		case "email":
			orderSQL = "LOWER(batch_targets.email) " + dirSQL + ", batch_targets.id " + dirSQL
		case "status":
			orderSQL = "batch_targets.status " + dirSQL + ", batch_targets.id " + dirSQL
		default:
			orderSQL = "batch_targets.id " + dirSQL
		}

		var rows []models.BatchTarget
		if err := base.Session(&gorm.Session{}).
			Order(orderSQL).
			Offset((effectivePage - 1) * filter.PerPage).
			Limit(filter.PerPage).
			Find(&rows).Error; err != nil {
			return err
		}

		var buildErr error
		items, buildErr = batchreview.BuildTargetDTOs(tx, ownerID, task, rows, now)
		return buildErr
	}); err != nil {
		batchFailure(c, err)
		return
	}

	ok(c, gin.H{
		"items":       items,
		"page":        effectivePage,
		"per_page":    filter.PerPage,
		"total":       total,
		"total_pages": totalPages,
		"summary":     summary,
	})
}
