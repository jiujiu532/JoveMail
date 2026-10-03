package httpapi

import (
	"fmt"

	"jovemail/internal/models"
	"jovemail/internal/quota"

	"github.com/gin-gonic/gin"
	"golang.org/x/time/rate"
)

const (
	walletRPSPlaneDomain   = "domain"
	walletRPSPlaneAdvanced = "advanced"
	walletRPSPlanePublic   = "public"
)

func (h *Handler) walletActorUserID(c *gin.Context) (uint, bool) {
	if user := currentUser(c); user != nil {
		return user.ID, true
	}
	if user := currentAPIKeyUser(c); user != nil {
		return user.ID, true
	}
	return 0, false
}

func walletRPSDimension(plane string) quota.Dimension {
	switch plane {
	case walletRPSPlaneDomain:
		return quota.DimDomainRPS
	case walletRPSPlaneAdvanced:
		return quota.DimAdvancedRPS
	case walletRPSPlanePublic:
		return quota.DimPublicRPS
	default:
		return quota.DimDomainRPS
	}
}

// allowWalletRPS 按平面套餐维限速；limit=0 跳过。管理员会话豁免。
// 429 走 failQuota（*_rps），与路由桶「rate limit exceeded」分开。
func (h *Handler) allowWalletRPS(c *gin.Context, plane string) bool {
	if user := currentUser(c); user != nil && user.Role == models.UserRoleAdmin {
		return true
	}
	userID, ok := h.walletActorUserID(c)
	if !ok || userID == 0 {
		return true
	}
	dim := walletRPSDimension(plane)
	eff, err := quota.ResolveDimension(h.DB, userID, dim)
	if err != nil {
		fail(c, 500, err.Error())
		return false
	}
	if eff.Limit <= 0 {
		return true
	}
	burst := int(eff.Limit)
	if burst < 1 {
		burst = 1
	}
	key := fmt.Sprintf("wallet:%s:%d", plane, userID)
	if h.ensureRateLimiter().Allow(key, rate.Limit(eff.Limit), burst) {
		return true
	}
	failQuota(c, &quota.ErrQuotaExhausted{
		Dimension: dim,
		Used:      eff.Limit,
		Limit:     eff.Limit,
	})
	return false
}
