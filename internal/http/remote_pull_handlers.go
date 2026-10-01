package httpapi

import (
	"errors"
	"net/http"

	"jovemail/internal/remotesync"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func (h *Handler) pullAllRemoteMessages(c *gin.Context) {
	connection, authorized := h.managedRemoteConnection(c)
	if !authorized {
		return
	}
	result, err := h.newRemoteSyncRunner().PullAll(c.Request.Context(), connection.ID, h.currentRemoteActorID(c))
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusNotFound, "connection not found")
			return
		}
		remotesync.LogRemoteError("pull_all", connection.ID, err)
		fail(c, http.StatusBadRequest, remotesync.PublicErrorMessage(err))
		return
	}
	payload := gin.H{"imported": result.Imported}
	if result.StoppedReason != "" {
		payload["stopped_reason"] = result.StoppedReason
	}
	ok(c, payload)
}
