package httpapi

import (
	"net/http"
	"time"

	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
)

type requestActor struct {
	User   *models.User
	APIKey *models.APIKey
	Global bool
}

func (h *Handler) currentActor(c *gin.Context) *requestActor {
	if key := currentAPIKey(c); key != nil {
		return &requestActor{
			User:   currentAPIKeyUser(c),
			APIKey: key,
			Global: key.OwnerID == nil,
		}
	}
	if user := currentUser(c); user != nil {
		return &requestActor{User: user}
	}
	return nil
}

func (h *Handler) requireActor(c *gin.Context) (*requestActor, bool) {
	actor := h.currentActor(c)
	if actor == nil {
		fail(c, http.StatusUnauthorized, "login or api key required")
		return nil, false
	}
	return actor, true
}

func (a *requestActor) isAdmin() bool {
	return a != nil && a.APIKey == nil && a.User != nil && a.User.Role == models.UserRoleAdmin
}

func (a *requestActor) ownerID() (uint, bool) {
	if a == nil || a.User == nil {
		return 0, false
	}
	return a.User.ID, true
}

func (a *requestActor) name() string {
	if a == nil {
		return "system"
	}
	if a.User != nil {
		return a.User.Email
	}
	if a.APIKey != nil {
		return a.APIKey.KeyPrefix
	}
	return "system"
}

func (h *Handler) health(c *gin.Context) {
	ok(c, gin.H{"status": "ok", "time": time.Now().Format(time.RFC3339)})
}
