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
