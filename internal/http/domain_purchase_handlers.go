package httpapi

import (
	"errors"
	"io"
	"net/http"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/quota"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

type domainPurchaseRequest struct {
	Prefix      string `json:"prefix"`
	Domain      string `json:"domain"`
	AddressType string `json:"address_type"`
	Subdomain   string `json:"subdomain"`
	Count       int    `json:"count"`
	TTLHours    int    `json:"ttl_hours"`
}

type domainPurchaseItemDTO struct {
	ID        uint       `json:"id"`
	Email     string     `json:"email"`
	ExpiresAt *time.Time `json:"expires_at"`
}

type domainPurchaseDTO struct {
	Items []domainPurchaseItemDTO `json:"items"`
}

func (h *Handler) purchaseDomainCatalog(c *gin.Context) {
	actor, allowed := h.requireActor(c)
	if !allowed {
		return
	}
	if currentAPIKey(c) == nil && !h.consumeUserQuota(c) {
		return
	}
	if !h.allowWalletRPS(c, walletRPSPlaneDomain) {
		return
	}
	var input domainPurchaseRequest
	if err := c.ShouldBindJSON(&input); err != nil && !errors.Is(err, io.EOF) {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	settings, _, err := h.loadMailPlaneSettings()
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if !settings.DomainEnabled {
		fail(c, http.StatusConflict, "domain plane is disabled")
		return
	}
	buyMin, buyMax := domainBuyRange(settings)
	if input.Count < buyMin || input.Count > buyMax {
		fail(c, http.StatusConflict, "count is outside the allowed range")
		return
	}
	ttlMin, ttlMax := domainTTLRange(settings)
	if input.TTLHours < ttlMin || input.TTLHours > ttlMax {
		fail(c, http.StatusConflict, "ttl is outside the allowed range")
		return
	}
	target, err := h.generateEmailTarget(generateEmailRequest{
		Prefix:      input.Prefix,
		Domain:      input.Domain,
		AddressType: input.AddressType,
		Subdomain:   input.Subdomain,
	}, actor)
	if err != nil {
		var httpErr httpStatusError
		if errors.As(err, &httpErr) {
			fail(c, httpErr.Status, httpErr.Message)
			return
		}
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	ownerID, err := h.mailboxOwnerID(actor)
	if err != nil {
		fail(c, http.StatusForbidden, err.Error())
		return
	}
	n := int64(input.Count)
	if !actor.isAdmin() {
		if err := quota.CanBuy(h.DB, ownerID, quota.PlaneDomain, n); err != nil {
			var exhausted *quota.ErrQuotaExhausted
			if errors.As(err, &exhausted) {
				failQuota(c, exhausted)
				return
			}
			var disabled *quota.ErrUserDisabled
			if errors.As(err, &disabled) {
				fail(c, http.StatusForbidden, "user disabled")
				return
			}
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		if target.Domain != nil && target.Domain.Mode == models.DomainModePublic {
			if err := h.checkQuotaRemaining(ownerID, quota.DimPublicMailboxDaily, n); err != nil {
				var exhausted *quota.ErrQuotaExhausted
				if errors.As(err, &exhausted) {
					failQuota(c, exhausted)
					return
				}
				fail(c, http.StatusInternalServerError, err.Error())
				return
			}
		}
	}

	var expiresAt *time.Time
	if input.TTLHours > 0 {
		t := time.Now().Add(time.Duration(input.TTLHours) * time.Hour)
		expiresAt = &t
	}

	items := make([]domainPurchaseItemDTO, 0, input.Count)
	txErr := h.DB.Transaction(func(tx *gorm.DB) error {
		if !actor.isAdmin() {
			if err := quota.Consume(tx, ownerID, quota.DimDomainMailboxDaily, n); err != nil {
				return err
			}
		}
		for i := 0; i < input.Count; i++ {
			mailbox, err := h.createDomainCatalogMailbox(tx, ownerID, target, input.Prefix, actor, expiresAt)
			if err != nil {
				return err
			}
			items = append(items, domainPurchaseItemDTO{
				ID:        mailbox.ID,
				Email:     mailbox.Email,
				ExpiresAt: mailbox.ExpiresAt,
			})
		}
		return nil
	})
	if txErr != nil {
		var httpErr httpStatusError
		if errors.As(txErr, &httpErr) {
			fail(c, httpErr.Status, httpErr.Message)
			return
		}
		var exhausted *quota.ErrQuotaExhausted
		if errors.As(txErr, &exhausted) {
			failQuota(c, exhausted)
			return
		}
		fail(c, http.StatusInternalServerError, txErr.Error())
		return
	}
	h.audit("mailbox.batch_create", actor.name(), target.Host, "")
	created(c, domainPurchaseDTO{Items: items})
}

func (h *Handler) createDomainCatalogMailbox(tx *gorm.DB, ownerID uint, target generateEmailTarget, prefix string, actor *requestActor, expiresAt *time.Time) (models.Mailbox, error) {
	d := target.Domain
	localHint := sanitizeLocal(prefix)
	maxRetries := 10
	for attempt := 0; attempt < maxRetries; attempt++ {
		local := localHint
		if local == "" || attempt > 0 {
			local = randomLocal()
		}
		email := local + "@" + target.Host
		mailbox, _, err := h.insertMailboxWithAccounting(tx, ownerID, d, email, local, target.Host, target.RequireWildcard, actor, nil, expiresAt)
		if err != nil {
			if isUniqueConstraintError(err) {
				localHint = ""
				continue
			}
			return models.Mailbox{}, err
		}
		return mailbox, nil
	}
	return models.Mailbox{}, httpStatusError{Status: http.StatusConflict, Message: "email address already in use; change the prefix or generate a random address"}
}

func (h *Handler) checkQuotaRemaining(userID uint, dim quota.Dimension, n int64) error {
	eff, err := quota.ResolveDimension(h.DB, userID, dim)
	if err != nil {
		return err
	}
	return quota.CheckRemaining(dim, eff.Limit, eff.Used, n, eff.ResetAt)
}
