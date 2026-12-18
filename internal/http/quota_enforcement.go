package httpapi

import (
	"errors"
	"net/http"

	"jovemail/internal/models"
	"jovemail/internal/quota"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

// checkQuotaDimension 返回数量型维度的超限错误；nil 表示放行。
// 数量维度是「存量计数」语义：创建成功自然 +1，不做原子 Consume 写操作。
func (h *Handler) checkQuotaDimension(userID uint, dim quota.Dimension) error {
	eff, err := quota.ResolveDimension(h.DB, userID, dim)
	if err != nil {
		return err
	}
	if eff.Limit > 0 && eff.Remaining <= 0 {
		return &quota.ErrQuotaExhausted{Dimension: dim, Used: eff.Used, Limit: eff.Limit, ResetAt: eff.ResetAt}
	}
	return nil
}

// quotaDimensionAllowed 检查数量型维度剩余额度；超限时写结构化 429 信封并返回 false。
func (h *Handler) quotaDimensionAllowed(c *gin.Context, userID uint, dim quota.Dimension) bool {
	if err := h.checkQuotaDimension(userID, dim); err != nil {
		var exhausted *quota.ErrQuotaExhausted
		if errors.As(err, &exhausted) {
			failQuota(c, exhausted)
			return false
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return false
	}
	return true
}

// quotaDimensionAllowedQuiet 只报告数量型维度是否仍有剩余，不写响应。
// 供「超限降级而非拒绝」的路径使用（如 generate-email 的分享附加）。
// 解析失败按无剩余处理，fail closed。
func (h *Handler) quotaDimensionAllowedQuiet(userID uint, dim quota.Dimension) bool {
	eff, err := quota.ResolveDimension(h.DB, userID, dim)
	if err != nil {
		return false
	}
	return !(eff.Limit > 0 && eff.Remaining <= 0)
}

// 管理权限不授予个人额度豁免。涉及站点供给的判断沿用会话边界。
func (actor *requestActor) quotaExemptSession() bool {
	return actor.isAdmin() && quota.IsRoot(actor.User)
}

func (h *Handler) quotaDimensionAllowedForUser(c *gin.Context, user *models.User, dim quota.Dimension) bool {
	if user == nil || quota.IsRoot(user) {
		return true
	}
	return h.quotaDimensionAllowed(c, user.ID, dim)
}

// domainQuotaAllowsNew 判定本次域名申请是否会新增属主行且额度仍有剩余。
// 重复申请自己名下的域名是更新语义，不新增行，不受数量额度约束。
func (h *Handler) domainQuotaAllowsNew(c *gin.Context, user *models.User, normalizedDomain string) bool {
	if quota.IsRoot(user) {
		return true
	}
	var existing models.Domain
	err := h.DB.Select("id, owner_id").First(&existing, "domain = ?", normalizedDomain).Error
	if err == nil && existing.OwnerID != nil && *existing.OwnerID == user.ID {
		return true
	}
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		fail(c, http.StatusInternalServerError, err.Error())
		return false
	}
	return h.quotaDimensionAllowed(c, user.ID, quota.DimDomains)
}

// remoteConnectionQuotaExhausted 报告用户新建远程连接是否超套餐上限（仅 Root 豁免）。
// 供后台 auto-auth 等无 gin 上下文的路径使用；解析失败按不可确认处理（fail closed）。
func (h *Handler) remoteConnectionQuotaExhausted(ownerID uint) (bool, error) {
	var owner models.User
	if err := h.DB.Select("id, role, enabled, is_root").First(&owner, "id = ?", ownerID).Error; err != nil {
		return true, err
	}
	if quota.IsRoot(&owner) {
		return false, nil
	}
	return quotaDimensionExhausted(h.DB, ownerID, quota.DimRemoteConnections)
}

func quotaDimensionExhausted(db *gorm.DB, userID uint, dim quota.Dimension) (bool, error) {
	eff, err := quota.ResolveDimension(db, userID, dim)
	if err != nil {
		return true, err
	}
	return eff.Limit > 0 && eff.Remaining <= 0, nil
}
