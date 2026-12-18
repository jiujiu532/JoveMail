package httpapi

import (
	"errors"
	"net/http"
	"time"

	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// 核心权利变化时仅提升对应类别版本。网页逐次确认，不写入自动化预确认记录。
const (
	domainTermsVersion    = "domain-v1"
	inventoryTermsVersion = "inventory-v1"
)

type purchaseConsentDTO struct {
	Category   string     `json:"category"`
	Version    string     `json:"version"`
	Accepted   bool       `json:"accepted"`
	AcceptedAt *time.Time `json:"accepted_at,omitempty"`
}

func (h *Handler) registerIdentityRoutes(api *gin.RouterGroup) {
	group := api.Group("/user/purchase-consents", h.perAPIRateLimit(1, 5))
	group.GET("", h.purchaseConsents)
	group.PUT("/:category", h.setPurchaseConsent)
}

func purchaseTermsVersion(category string) string {
	switch category {
	case "domain":
		return domainTermsVersion
	case "inventory":
		return inventoryTermsVersion
	default:
		return ""
	}
}

func (h *Handler) purchaseConsents(c *gin.Context) {
	user, okSession := h.requireLogin(c)
	if !okSession {
		return
	}
	var records []models.PurchaseConsent
	if err := h.DB.Where("user_id = ?", user.ID).Find(&records).Error; err != nil {
		fail(c, http.StatusInternalServerError, "cannot read purchase consent")
		return
	}
	items := make([]purchaseConsentDTO, 0, 2)
	for _, category := range []string{"domain", "inventory"} {
		item := purchaseConsentDTO{Category: category, Version: purchaseTermsVersion(category)}
		for _, row := range records {
			if row.Category == category && row.Version == item.Version && !row.AcceptedAt.IsZero() {
				item.Accepted, item.AcceptedAt = true, &row.AcceptedAt
			}
		}
		items = append(items, item)
	}
	ok(c, gin.H{"items": items})
}

func (h *Handler) setPurchaseConsent(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	category := c.Param("category")
	version := purchaseTermsVersion(category)
	var input struct {
		UserID   *uint  `json:"user_id"`
		Version  string `json:"version"`
		Accepted *bool  `json:"accepted"`
	}
	if version == "" || c.ShouldBindJSON(&input) != nil || input.Accepted == nil || input.UserID != nil {
		fail(c, http.StatusBadRequest, "invalid purchase consent")
		return
	}
	if input.Version != version {
		fail(c, http.StatusConflict, "purchase terms changed, review the current version")
		return
	}
	row := models.PurchaseConsent{UserID: user.ID, Category: category, Version: version, AcceptedAt: time.Now()}
	var err error
	if *input.Accepted {
		err = h.DB.Clauses(clause.OnConflict{
			Columns:   []clause.Column{{Name: "user_id"}, {Name: "category"}},
			DoUpdates: clause.AssignmentColumns([]string{"version", "accepted_at"}),
		}).Create(&row).Error
	} else {
		err = h.DB.Where("user_id = ? AND category = ?", user.ID, category).Delete(&models.PurchaseConsent{}).Error
	}
	if err != nil {
		fail(c, http.StatusInternalServerError, "cannot update purchase consent")
		return
	}
	result := purchaseConsentDTO{Category: category, Version: version, Accepted: *input.Accepted}
	action := "purchase_consent.revoke"
	if result.Accepted {
		action, result.AcceptedAt = "purchase_consent.accept", &row.AcceptedAt
	}
	h.audit(action, user.Email, category, version)
	ok(c, result)
}

// 自动化只能使用密钥本人的既有确认。请求体和同时携带的其他会话均不能代签。
func (h *Handler) requirePurchaseConsent(c *gin.Context, category, submitted string) bool {
	version := purchaseTermsVersion(category)
	actor := h.currentActor(c)
	ownerID, bound := actor.ownerID()
	if version == "" || !bound || ownerID == 0 {
		fail(c, http.StatusForbidden, "purchase requires an active account")
		return false
	}
	if actor.APIKey == nil {
		if submitted == version {
			return true
		}
	} else if actor.APIKey.OwnerID != nil && *actor.APIKey.OwnerID == ownerID {
		var record models.PurchaseConsent
		err := h.DB.Where("user_id = ? AND category = ? AND version = ?", ownerID, category, version).Take(&record).Error
		if err == nil && !record.AcceptedAt.IsZero() {
			return true
		}
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusInternalServerError, "cannot verify purchase consent")
			return false
		}
	}
	fail(c, http.StatusPreconditionRequired, "review and accept the current "+category+" purchase terms in the console")
	return false
}
