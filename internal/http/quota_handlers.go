package httpapi

import (
	"net/http"

	"jovemail/internal/quota"

	"github.com/gin-gonic/gin"
)

// quotaUsage 返回当前登录用户在生效套餐下各维配额的用量视图
// [{name, used, limit, remaining, reset_at}]；limit=0 表示无上限，
// remaining=-1 表示无上限。storage_bytes 另带 accounting_ready。
func (h *Handler) quotaUsage(c *gin.Context) {
	actor, allowed := h.requireActor(c)
	if !allowed {
		return
	}
	ownerID, hasOwner := actor.ownerID()
	if !hasOwner {
		fail(c, http.StatusForbidden, "api key must be bound to an active user")
		return
	}
	items, err := quota.UsageSnapshotWithCalendar(h.DB, h.calendar(), ownerID, h.now())
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, items)
}
