package httpapi

import (
	"errors"
	"net/http"
	"strconv"

	"jovemail/internal/domainpool"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func (h *Handler) donateDomain(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	d, okDomain := h.ownedDomainByParam(c, user)
	if !okDomain {
		return
	}
	fresh, err := h.reloadUser(user.ID)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	var ledger models.DonateDomainLedger
	err = h.DB.Transaction(func(tx *gorm.DB) error {
		var txErr error
		ledger, txErr = domainpool.DonateDomain(tx, fresh, d)
		return txErr
	})
	if err != nil {
		writeDonateError(c, err)
		return
	}
	h.audit("domain.donate", actor(c), d.Domain, "")
	ok(c, gin.H{"domain": domainWithCount(h.DB, mustReloadDomain(h.DB, d.ID)), "ledger": ledger})
}

func (h *Handler) leavePoolDomain(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	d, okDomain := h.ownedDomainByParam(c, user)
	if !okDomain {
		return
	}
	err := h.DB.Transaction(func(tx *gorm.DB) error {
		return domainpool.LeavePool(tx, d)
	})
	if err != nil {
		writeDonateError(c, err)
		return
	}
	h.audit("domain.leave_pool", actor(c), d.Domain, "")
	ok(c, domainWithCount(h.DB, mustReloadDomain(h.DB, d.ID)))
}

func (h *Handler) donateRewardsMe(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	fresh, err := h.reloadUser(user.ID)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	var active []models.DonateDomainLedger
	if err := h.DB.Where("user_id = ? AND status = ?", fresh.ID, models.DonateLedgerActive).
		Order("id asc").Find(&active).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	var history []models.DonateDomainLedger
	if err := h.DB.Where("user_id = ? AND status <> ?", fresh.ID, models.DonateLedgerActive).
		Order("exited_at desc, id desc").Limit(20).Find(&history).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	settings, err := domainpool.LoadSettings(h.DB)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, gin.H{
		"donate_blocked":    fresh.DonateBlocked,
		"donate_exit_count": fresh.DonateExitCount,
		"exit_limit":        settings.ExitLimit,
		"min_stay_days":     settings.MinStayDays,
		"ledgers":           active,
		"history":           history,
		"machine_json":      settings.MachineJSON,
	})
}

func (h *Handler) donateRewardDraw(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var input struct {
		LedgerID uint `json:"ledger_id"`
	}
	if err := c.ShouldBindJSON(&input); err != nil || input.LedgerID == 0 {
		fail(c, http.StatusBadRequest, "ledger_id required")
		return
	}
	var result domainpool.DrawResult
	err := h.DB.Transaction(func(tx *gorm.DB) error {
		var txErr error
		result, txErr = domainpool.DrawOnce(tx, user.ID, input.LedgerID)
		return txErr
	})
	if err != nil {
		writeDonateError(c, err)
		return
	}
	ok(c, gin.H{
		"prize_id":         result.Prize.ID,
		"prize_kind":       result.Prize.Kind,
		"label":            result.Prize.Label,
		"granted":          result.Granted,
		"draws_available":  result.Ledger.DrawsAvailable,
		"stage":            result.Ledger.Stage,
		"growth_days":      result.Ledger.GrowthDays,
		"draw_id":          result.Draw.ID,
	})
}

func (h *Handler) ownedDomainByParam(c *gin.Context, user *models.User) (models.Domain, bool) {
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil || id == 0 {
		notFoundPublic(c)
		return models.Domain{}, false
	}
	var d models.Domain
	if err := h.DB.First(&d, "id = ?", id).Error; err != nil {
		notFoundPublic(c)
		return models.Domain{}, false
	}
	if d.OwnerID == nil || *d.OwnerID != user.ID {
		notFoundPublic(c)
		return models.Domain{}, false
	}
	return d, true
}

func (h *Handler) reloadUser(id uint) (models.User, error) {
	var user models.User
	err := h.DB.First(&user, id).Error
	return user, err
}

func mustReloadDomain(db *gorm.DB, id uint) models.Domain {
	var d models.Domain
	if db != nil {
		_ = db.First(&d, id).Error
	}
	return d
}

func writeDonateError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, domainpool.ErrDonateBlocked):
		fail(c, http.StatusConflict, "donate blocked")
	case errors.Is(err, domainpool.ErrAlreadyInPool):
		fail(c, http.StatusConflict, "domain already in pool")
	case errors.Is(err, domainpool.ErrActiveLedger):
		fail(c, http.StatusConflict, "domain already in pool")
	case errors.Is(err, domainpool.ErrDomainUnready):
		fail(c, http.StatusBadRequest, "domain is not verified")
	case errors.Is(err, domainpool.ErrDrawUnavailable):
		fail(c, http.StatusConflict, "no draws available")
	case errors.Is(err, domainpool.ErrLedgerInactive):
		fail(c, http.StatusConflict, "ledger is not active")
	case errors.Is(err, domainpool.ErrLedgerNotFound), errors.Is(err, domainpool.ErrLedgerNotOwned), errors.Is(err, domainpool.ErrDomainGone):
		notFoundPublic(c)
	case errors.Is(err, domainpool.ErrEmptyPrizePool), errors.Is(err, domainpool.ErrIllegalPrizeKind), errors.Is(err, domainpool.ErrIllegalPrize):
		fail(c, http.StatusBadRequest, err.Error())
	default:
		fail(c, http.StatusInternalServerError, err.Error())
	}
}

