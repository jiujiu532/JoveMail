package httpapi

import (
	"fmt"
	"net/http"
	"strings"
	"time"

	"jovemail/internal/billing"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/quota"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

func (h *Handler) listAPIKeys(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var keys []models.APIKey
	query := h.DB.Where("owner_id = ?", user.ID).Order("created_at desc")
	if err := query.Find(&keys).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if err := billing.PopulateExchangeUsageWithCalendar(h.DB, h.calendar(), user.ID, keys, h.now()); err != nil {
		walletFailure(c, err)
		return
	}
	ok(c, keys)
}

func (h *Handler) createAPIKey(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var input struct {
		keyBillingInput
		Scope      *models.APIKeyScope `json:"scope"`
		Name       string              `json:"name"`
		DailyLimit *int64              `json:"daily_limit"`
		TotalLimit *int64              `json:"total_limit"`
		ExpiresAt  string              `json:"expires_at"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if strings.TrimSpace(input.Name) == "" {
		fail(c, http.StatusBadRequest, "name is required")
		return
	}
	dailyLimit := h.Config.APIKeyDefaultDailyCap
	if input.DailyLimit != nil {
		dailyLimit = *input.DailyLimit
	}
	totalLimit := int64(0)
	if input.TotalLimit != nil {
		totalLimit = *input.TotalLimit
	}
	if dailyLimit < 0 || totalLimit < 0 {
		fail(c, http.StatusBadRequest, "quota limits must be zero or greater")
		return
	}
	var policy models.APIKeyBilling
	if !input.apply(&policy) {
		fail(c, http.StatusBadRequest, "invalid wallet authorization or budget")
		return
	}
	expiresAt, err := parseAPIKeyExpiresAt(input.ExpiresAt)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	var key *models.APIKey
	var plain string
	cal := h.calendar()
	now := h.now()
	err = h.DB.Transaction(func(tx *gorm.DB) error {
		owner, err := quota.BilledUser(tx, user.ID)
		if err != nil {
			return err
		}
		if !quota.IsRoot(owner) {
			eff, err := quota.ResolveDimensionWithCalendar(tx, cal, user.ID, quota.DimAPIKeys, now)
			if err != nil {
				return err
			}
			if err := quota.CheckRemaining(quota.DimAPIKeys, eff.Limit, eff.Used, 1, eff.ResetAt); err != nil {
				return err
			}
		}
		service := h.APIKeys
		service.DB = tx
		service.Calendar = cal
		if h.Clock != nil {
			service.Clock = h.Clock
		}
		scope := models.APIKeyScope{AllResources: true, Operations: []string{"listMailboxes", "listEmails", "getEmail"}}
		if input.Scope != nil {
			scope = *input.Scope
		}
		if err := validateKeyScope(tx, user.ID, scope); err != nil {
			return err
		}
		key, plain, err = service.CreateScoped(user.ID, input.Name, dailyLimit, totalLimit, expiresAt, scope)
		if err != nil {
			return err
		}
		key.APIKeyBilling = policy
		if err := tx.Model(key).Updates(policy).Error; err != nil {
			return err
		}
		return h.populateKeyBudget(tx, cal, user.ID, key, now)
	})
	if err != nil {
		walletFailure(c, err)
		return
	}
	h.audit("api_key.create", actor(c), key.KeyPrefix, "")
	created(c, gin.H{"api_key": key, "plain_key": plain})
}

func (h *Handler) populateKeyBudget(tx *gorm.DB, cal *localday.Calendar, userID uint, key *models.APIKey, now time.Time) error {
	keys := []models.APIKey{*key}
	if err := billing.PopulateExchangeUsageWithCalendar(tx, cal, userID, keys, now); err != nil {
		return err
	}
	key.APIKeyBilling = keys[0].APIKeyBilling
	return nil
}

func (h *Handler) patchAPIKey(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var key models.APIKey
	if err := h.DB.First(&key, "id = ?", c.Param("id")).Error; err != nil {
		fail(c, http.StatusNotFound, "api key not found")
		return
	}
	if key.OwnerID == nil || *key.OwnerID != user.ID {
		fail(c, http.StatusForbidden, "api key access denied")
		return
	}
	var input struct {
		keyBillingInput
		Scope      *models.APIKeyScope `json:"scope"`
		Enabled    *bool               `json:"enabled"`
		Name       string              `json:"name"`
		DailyLimit *int64              `json:"daily_limit"`
		TotalLimit *int64              `json:"total_limit"`
		ExpiresAt  *string             `json:"expires_at"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if input.Enabled != nil {
		key.Enabled = *input.Enabled
	}
	trimmedName := strings.TrimSpace(input.Name)
	if trimmedName != "" {
		if len([]rune(trimmedName)) > 120 {
			fail(c, http.StatusBadRequest, "name must be 120 characters or fewer")
			return
		}
		key.Name = trimmedName
	}
	if input.DailyLimit != nil {
		key.DailyLimit = *input.DailyLimit
	}
	if input.TotalLimit != nil {
		key.TotalLimit = *input.TotalLimit
	}
	if key.DailyLimit < 0 || key.TotalLimit < 0 || !input.apply(&key.APIKeyBilling) {
		fail(c, http.StatusBadRequest, "invalid key limit, wallet authorization or budget")
		return
	}
	// 用指针区分未提交与显式清空：传空串改为永不过期，省略保持原值。
	var nextExpiresAt *time.Time
	updateExpiresAt := input.ExpiresAt != nil
	if updateExpiresAt {
		if strings.TrimSpace(*input.ExpiresAt) == "" {
			nextExpiresAt = nil
		} else {
			expiresAt, err := parseAPIKeyExpiresAt(*input.ExpiresAt)
			if err != nil {
				fail(c, http.StatusBadRequest, err.Error())
				return
			}
			nextExpiresAt = expiresAt
		}
		key.ExpiresAt = nextExpiresAt
	}
	// 只更新本人本次提交的配置，不能把读表时的过期调用计数写回。
	cal := h.calendar()
	now := h.now()
	err := h.DB.Transaction(func(tx *gorm.DB) error {
		if _, err := quota.BilledUser(tx, user.ID); err != nil {
			return err
		}
		var fresh models.APIKey
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&fresh, "id = ? AND owner_id = ?", key.ID, user.ID).Error; err != nil {
			return err
		}
		if input.Enabled != nil {
			fresh.Enabled = *input.Enabled
		}
		if trimmedName != "" {
			fresh.Name = key.Name
		}
		if input.DailyLimit != nil {
			fresh.DailyLimit = key.DailyLimit
		}
		if input.TotalLimit != nil {
			fresh.TotalLimit = key.TotalLimit
		}
		if updateExpiresAt {
			fresh.ExpiresAt = nextExpiresAt
		}
		if fresh.BatchTaskID != nil && (input.Scope != nil || input.AllowMailboxSpend != nil && *input.AllowMailboxSpend) {
			return httpStatusError{Status: http.StatusBadRequest, Message: "task delegation cannot be expanded"}
		}
		if input.Scope != nil {
			if err := validateKeyScope(tx, user.ID, *input.Scope); err != nil {
				return err
			}
			fresh.Scope = *input.Scope
		}
		if !input.apply(&fresh.APIKeyBilling) {
			return billing.ErrInvalidAmount
		}
		key = fresh
		if err := tx.Model(&key).Select("enabled", "name", "daily_limit", "total_limit", "expires_at", "scope", "allow_api_wallet", "auto_exchange", "exchange_daily_cents", "exchange_monthly_cents", "allow_mailbox_spend").Updates(&key).Error; err != nil {
			return err
		}
		return h.populateKeyBudget(tx, cal, user.ID, &key, now)
	})
	if err != nil {
		walletFailure(c, err)
		return
	}
	h.audit("api_key.patch", actor(c), key.KeyPrefix, "")
	ok(c, key)
}

func (h *Handler) deleteAPIKey(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var key models.APIKey
	if err := h.DB.First(&key, "id = ?", c.Param("id")).Error; err != nil {
		fail(c, http.StatusNotFound, "api key not found")
		return
	}
	if key.OwnerID == nil || *key.OwnerID != user.ID {
		fail(c, http.StatusForbidden, "api key access denied")
		return
	}
	if err := h.DB.Transaction(func(tx *gorm.DB) error {
		if _, err := quota.BilledUser(tx, user.ID); err != nil {
			return err
		}
		var pending int64
		if err := tx.Model(&models.APICallHold{}).Where("api_key_id = ?", key.ID).Count(&pending).Error; err != nil {
			return err
		}
		if pending > 0 {
			return billing.ErrCallPending
		}
		return tx.Where("owner_id = ?", user.ID).Delete(&key).Error
	}); err != nil {
		walletFailure(c, err)
		return
	}
	h.audit("api_key.delete", actor(c), key.KeyPrefix, "")
	ok(c, gin.H{"deleted": true})
}

func (h *Handler) revealAPIKey(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	if currentAPIKey(c) != nil {
		fail(c, http.StatusForbidden, "api key auth not allowed for this endpoint")
		return
	}
	var key models.APIKey
	if err := h.DB.First(&key, "id = ?", c.Param("id")).Error; err != nil {
		fail(c, http.StatusNotFound, "api key not found")
		return
	}
	if key.OwnerID == nil || *key.OwnerID != user.ID {
		fail(c, http.StatusForbidden, "api key access denied")
		return
	}
	if strings.TrimSpace(key.KeyValue) == "" {
		fail(c, http.StatusConflict, "plain key is not recoverable; create a new key")
		return
	}
	h.audit("api_key.reveal", actor(c), key.KeyPrefix, "")
	ok(c, gin.H{"plain_key": key.KeyValue})
}

func parseAPIKeyExpiresAt(value string) (*time.Time, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return nil, nil
	}
	parsed, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		return nil, fmt.Errorf("expires_at must be an RFC3339 time")
	}
	if !parsed.After(time.Now()) {
		return nil, fmt.Errorf("expires_at must be in the future")
	}
	return &parsed, nil
}

// keyBillingInput 用指针区别未提交与显式关停。自动兑换不能隐式开启次数消费。
type keyBillingInput struct {
	AllowAPIWallet       *bool  `json:"allow_api_wallet"`
	AutoExchange         *bool  `json:"auto_exchange"`
	ExchangeDailyCents   *int64 `json:"exchange_daily_cents"`
	ExchangeMonthlyCents *int64 `json:"exchange_monthly_cents"`
	AllowMailboxSpend    *bool  `json:"allow_mailbox_spend"`
}

func (v keyBillingInput) apply(p *models.APIKeyBilling) bool {
	if v.AllowAPIWallet != nil {
		p.AllowAPIWallet = *v.AllowAPIWallet
		if !p.AllowAPIWallet {
			p.AutoExchange = false
		}
	}
	if v.AllowMailboxSpend != nil {
		p.AllowMailboxSpend = *v.AllowMailboxSpend
	}
	if v.AutoExchange != nil {
		p.AutoExchange = *v.AutoExchange
	}
	if v.ExchangeDailyCents != nil {
		p.ExchangeDailyCents = *v.ExchangeDailyCents
	}
	if v.ExchangeMonthlyCents != nil {
		p.ExchangeMonthlyCents = *v.ExchangeMonthlyCents
	}
	return p.ExchangeDailyCents >= 0 && p.ExchangeMonthlyCents >= 0 && (!p.AutoExchange || (p.AllowAPIWallet && p.ExchangeDailyCents > 0 && p.ExchangeMonthlyCents > 0))
}
