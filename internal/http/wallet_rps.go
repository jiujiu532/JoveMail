package httpapi

import (
	"fmt"

	"jovemail/internal/quota"

	"github.com/gin-gonic/gin"
	"golang.org/x/time/rate"
)

const (
	walletRPSPlaneDomain   = "domain"
	walletRPSPlaneAdvanced = "advanced"
)

func walletRPSDimension(plane string) quota.Dimension {
	switch plane {
	case walletRPSPlaneDomain:
		return quota.DimDomainRPS
	case walletRPSPlaneAdvanced:
		return quota.DimAdvancedRPS
	default:
		return quota.DimDomainRPS
	}
}

// allowWalletRPS 按平面套餐维限速；limit=0 跳过。仅 Root 会话豁免。
// 429 走 failQuota（*_rps），与路由桶「rate limit exceeded」分开。
func (h *Handler) allowWalletRPS(c *gin.Context, plane string) bool {
	actor := h.currentActor(c)
	if actor.quotaExemptSession() {
		return true
	}
	userID, ok := actor.ownerID()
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
