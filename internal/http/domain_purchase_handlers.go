package httpapi

import (
	"errors"
	"io"
	"net/http"
	"time"

	"jovemail/internal/billing"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

type domainPurchaseRequest struct {
	TermsVersion      string `json:"terms_version"`
	PaymentMode       string `json:"payment_mode"`
	RequestID         string `json:"request_id"`
	ExpectedCents     *int64 `json:"expected_cents"`
	ExpectedCovered   *int64 `json:"expected_covered"`
	ExpectedUnitCents *int64 `json:"expected_unit_cents"`
	Prefix            string `json:"prefix"`
	Domain            string `json:"domain"`
	AddressType       string `json:"address_type"`
	Subdomain         string `json:"subdomain"`
	Count             int    `json:"count"`
	TTLHours          int    `json:"ttl_hours"`
}

type domainPurchaseItemDTO struct {
	ID        uint       `json:"id"`
	Email     string     `json:"email"`
	ExpiresAt *time.Time `json:"expires_at"`
}

type domainPurchaseDTO struct {
	Items []domainPurchaseItemDTO `json:"items"`
}

func domainBuyRange(settings *models.SystemMailPlaneSettings) (int, int) {
	if settings == nil {
		return 1, 20
	}
	buyMin := settings.DomainBuyMin
	buyMax := settings.DomainBuyMax
	if buyMin < 1 {
		buyMin = 1
	}
	if buyMax < buyMin {
		buyMax = 20
	}
	return buyMin, min(buyMax, maxMailboxBuyCount)
}

func domainTTLRange(settings *models.SystemMailPlaneSettings) (int, int) {
	if settings == nil {
		return 0, 72
	}
	ttlMin := settings.DomainTTLMinHours
	ttlMax := settings.DomainTTLMaxHours
	if ttlMin < 0 {
		ttlMin = 0
	}
	if ttlMax < ttlMin {
		ttlMax = 72
	}
	// 到期时间按整小时换算为 time.Duration，报价与成交都不能超过其上限。
	return ttlMin, min(ttlMax, maxMailboxHours)
}

func (h *Handler) checkDomainPurchase(count, ttlHours int, quick bool) error {
	settings, _, err := h.loadMailPlaneSettings()
	if err != nil {
		return err
	}
	if !settings.DomainEnabled {
		return httpStatusError{Status: http.StatusConflict, Message: "domain plane is disabled"}
	}
	buyMin, buyMax := domainBuyRange(settings)
	if count < buyMin || count > buyMax {
		return httpStatusError{Status: http.StatusConflict, Message: "count is outside the allowed range"}
	}
	ttlMin, ttlMax := domainTTLRange(settings)
	if ttlHours < ttlMin || ttlHours > ttlMax {
		if quick {
			return httpStatusError{Status: http.StatusConflict, Message: "a mailbox expiry is required; specify ttl_hours via /api/domain-catalog/purchase"}
		}
		return httpStatusError{Status: http.StatusConflict, Message: "ttl is outside the allowed range"}
	}
	return nil
}

func (in domainPurchaseRequest) confirmedPublicCharge() bool {
	return in.ExpectedUnitCents != nil && *in.ExpectedUnitCents > 0 ||
		in.ExpectedCovered != nil && *in.ExpectedCovered > 0 ||
		in.ExpectedCents != nil && *in.ExpectedCents > 0
}

func (in domainPurchaseRequest) confirmedFreeDomain() bool {
	// 仅确认实付为零时，仍有可能是全额套餐抵扣。
	return in.ExpectedUnitCents != nil && *in.ExpectedUnitCents == 0 ||
		in.ExpectedCents != nil && *in.ExpectedCents == 0 &&
			(in.PaymentMode == billing.PaymentBalance || in.ExpectedCovered != nil && *in.ExpectedCovered == 0)
}

func (h *Handler) purchaseDomainCatalog(c *gin.Context) {
	actor, allowed := h.requireActor(c)
	if !allowed {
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
	ownerID, err := h.mailboxOwnerID(actor)
	if err != nil {
		fail(c, http.StatusForbidden, err.Error())
		return
	}
	var keyID uint
	if actor.APIKey != nil {
		keyID = actor.APIKey.ID
	}
	// 无请求号的网页新单若尚未确认协议，仍优先提示范围错误。可重放请求不预查供给。
	if input.RequestID == "" && actor.APIKey == nil && input.TermsVersion != domainTermsVersion {
		if err := h.checkDomainPurchase(input.Count, input.TTLHours, false); err != nil {
			walletFailure(c, err)
			return
		}
	}
	if !h.requirePurchaseConsent(c, "domain", input.TermsVersion) {
		return
	}
	order := input.order(ownerID, keyID, 0)
	var target generateEmailTarget
	order.SelectDomain = func(tx *gorm.DB) (uint, error) {
		selector := Handler{DB: tx}
		if err := selector.checkDomainPurchase(input.Count, input.TTLHours, false); err != nil {
			return 0, err
		}
		selected, err := selector.domainPurchaseTarget(input, actor, false)
		if err != nil {
			var status httpStatusError
			if errors.As(err, &status) || errors.Is(err, billing.ErrPriceChanged) {
				return 0, err
			}
			return 0, httpStatusError{Status: http.StatusBadRequest, Message: err.Error()}
		}
		target = selected
		return target.Domain.ID, nil
	}
	var items []domainPurchaseItemDTO
	cal := h.calendar()
	now := h.now()
	txErr := h.DB.Transaction(func(tx *gorm.DB) error {
		ids, err := billing.BuyDomainWithCalendar(tx, cal, order, now, func() ([]uint, error) {
			// 新单通过站点与账号限制后才换算期限、按实际交付量扩容。
			var expiresAt *time.Time
			if input.TTLHours > 0 {
				t := now.UTC().Add(time.Duration(input.TTLHours) * time.Hour)
				expiresAt = &t
			}
			var ids []uint
			prefix := input.Prefix
			for i := 0; i < input.Count; i++ {
				mailbox, err := h.createDomainCatalogMailbox(tx, ownerID, target, prefix, actor, expiresAt)
				if err != nil {
					return nil, err
				}
				prefix = "" // 指定前缀只供首箱尝试一次。
				ids = append(ids, mailbox.ID)
				items = append(items, domainPurchaseItemDTO{ID: mailbox.ID, Email: mailbox.Email, ExpiresAt: mailbox.ExpiresAt})
			}
			return ids, nil
		})
		if err != nil {
			return err
		}
		if len(items) == 0 {
			var rows []models.Mailbox
			if err := tx.Scopes(activeMailboxScope).Where("owner_id = ? AND id IN ?", ownerID, ids).Order("id ASC").Find(&rows).Error; err != nil {
				return err
			}
			if len(rows) != input.Count {
				return billing.ErrUnconfirmed
			}
			for _, row := range rows {
				if actor.APIKey != nil && !actor.APIKey.Scope.AllowsMailbox(nil, row.DomainID) {
					return gorm.ErrRecordNotFound
				}
				items = append(items, domainPurchaseItemDTO{ID: row.ID, Email: row.Email, ExpiresAt: row.ExpiresAt})
			}
		}
		return settleAcceptedCall(tx, c)
	})
	if txErr != nil {
		walletFailure(c, txErr)
		return
	}
	if target.Domain != nil {
		h.audit("mailbox.batch_create", actor.name(), target.Host, "")
	}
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
		if errors.Is(err, errMailboxEmailTaken) {
			continue
		}
		if err != nil {
			return models.Mailbox{}, err
		}
		return mailbox, nil
	}
	return models.Mailbox{}, httpStatusError{Status: http.StatusConflict, Message: "email address already in use; change the prefix or generate a random address"}
}
