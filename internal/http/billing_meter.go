package httpapi

import (
	"errors"
	"log/slog"
	"net/http"
	"strings"

	"jovemail/internal/auth"
	"jovemail/internal/billing"
	"jovemail/internal/models"
	"jovemail/internal/quota"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func unmeteredPath(path string) bool {
	switch path {
	case "/api/health", "/api/version", "/api/public-stats", "/api/plans", "/api/robots.txt", "/api/sitemap.xml":
		return true
	}
	return !strings.HasPrefix(path, "/api/") || strings.HasPrefix(path, "/api/billing/") || strings.HasPrefix(path, "/api/install/") || strings.HasPrefix(path, "/api/callbacks/")
}

var errKeyOperationDenied = errors.New("operation not delegated to this api key")

func (h *Handler) meteredRequest(c *gin.Context) {
	key := currentAPIKey(c)
	if key == nil || key.OwnerID == nil {
		fail(c, http.StatusForbidden, "api key must be bound to an active user")
		c.Abort()
		return
	}
	hold, err := billing.ReserveCallWithCheck(h.DB, *key.OwnerID, key.ID, c.FullPath(), c.Request.Method, func(fresh models.APIKey) error {
		// 认证与预占之间可能发生撤权。后续资源过滤也必须使用锁内读取的范围。
		*key = fresh
		if !allowedKeyOperation(c, key) {
			return errKeyOperationDenied
		}
		return nil
	})
	if err != nil {
		var exhausted *quota.ErrQuotaExhausted
		var disabled *quota.ErrUserDisabled
		switch {
		case errors.Is(err, errKeyOperationDenied):
			fail(c, http.StatusForbidden, errKeyOperationDenied.Error())
		case errors.As(err, &exhausted):
			failQuota(c, exhausted)
		case errors.Is(err, auth.ErrAPIDailyQuota), errors.Is(err, auth.ErrAPITotalQuota), errors.Is(err, billing.ErrCallPending):
			fail(c, http.StatusTooManyRequests, err.Error())
		case errors.Is(err, auth.ErrAPIKeyDisabled), errors.Is(err, auth.ErrAPIKeyExpired), errors.As(err, &disabled), errors.Is(err, gorm.ErrRecordNotFound):
			fail(c, http.StatusForbidden, "api key unavailable")
		default:
			fail(c, http.StatusInternalServerError, "api quota reservation failed")
		}
		c.Abort()
		return
	}
	w := &meteredWriter{ResponseWriter: c.Writer, db: h.DB, hold: hold, key: key}
	c.Writer = w
	defer func() {
		c.Writer = w.ResponseWriter
		// 中断时默认的 200 不能证明已完成。只读查询尚未写出可释放，
		// 写操作（包括领取未读的 GET）可能已经生效，保留预占供核对。
		if !w.finished {
			if w.interruptedRead() {
				w.finish(false)
			} else {
				w.pending()
			}
		}
	}()
	c.Next()
	if !w.finished && (!c.IsAborted() || w.Status() >= 400) {
		w.commit()
	}
}

func (w *meteredWriter) interruptedRead() bool {
	if w.hold.Method != http.MethodGet || w.Status() == http.StatusAccepted {
		return false
	}
	if w.hold.Path == batchResultsPath {
		return true
	}
	switch delegatedOperations[w.hold.Method+" "+w.hold.Path] {
	case "availableDomains", "listMailboxes", "listEmails", "getEmail", "downloadEmailAttachment", "downloadEmailRaw",
		"listRemoteMailAccounts", "listRemoteMail", "getRemoteMailMessage", "stats":
		return true
	}
	return false
}

// 在首个响应字节之前提交计费。下载可直接流式输出，无需缓存整个响应。
type meteredWriter struct {
	gin.ResponseWriter
	db       *gorm.DB
	hold     models.APICallHold
	key      *models.APIKey
	finished bool
	failed   bool
}

func (w *meteredWriter) finish(ok bool) bool {
	if w.finished {
		return !w.failed
	}
	w.finished = true
	err := billing.FinishCall(w.db, w.hold, ok)
	if err != nil && !ok {
		// 只重试明确未受理的释放。用独立事务按原预占幂等领取，已结算的行不会再次扣款。
		err = billing.FinishCall(w.db, w.hold, false)
	}
	if err != nil {
		w.pending()
		return false
	}
	if ok {
		var fresh models.APIKey
		if err := w.db.Select("used_today", "total_used", "last_used_at").First(&fresh, w.key.ID).Error; err == nil {
			w.key.TotalUsed, w.key.UsedToday, w.key.LastUsedAt = fresh.TotalUsed, fresh.UsedToday, fresh.LastUsedAt
		}
	}
	return true
}

func (w *meteredWriter) pending() {
	w.finished, w.failed = true, true
	slog.Error("api call pending reconciliation", "hold_id", w.hold.ID)
	w.Header().Del("Content-Length")
	w.Header().Del("Content-Disposition")
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.ResponseWriter.WriteHeader(http.StatusInternalServerError)
	_, _ = w.ResponseWriter.WriteString(`{"success":false,"data":null,"error":"call settlement pending"}`)
}

func (w *meteredWriter) commit() bool { return w.finish(w.Status() >= 200 && w.Status() < 300) }
func (w *meteredWriter) Write(b []byte) (int, error) {
	if !w.commit() {
		return 0, billing.ErrUnconfirmed
	}
	return w.ResponseWriter.Write(b)
}
func (w *meteredWriter) WriteString(s string) (int, error) {
	if !w.commit() {
		return 0, billing.ErrUnconfirmed
	}
	return w.ResponseWriter.WriteString(s)
}
func (w *meteredWriter) WriteHeaderNow() {
	if w.commit() {
		w.ResponseWriter.WriteHeaderNow()
	}
}
func (w *meteredWriter) Flush() {
	if w.commit() {
		w.ResponseWriter.Flush()
	}
}

// 购箱等事务内就能确定结果的写操作随业务一并结算。响应阶段重入时原预占已不存在。
func settleAcceptedCall(tx *gorm.DB, c *gin.Context) error {
	if w, ok := c.Writer.(*meteredWriter); ok {
		return billing.FinishCall(tx, w.hold, true)
	}
	return nil
}
