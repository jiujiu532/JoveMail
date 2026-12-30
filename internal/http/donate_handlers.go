package httpapi

import (
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	appdb "jovemail/internal/db"
	"jovemail/internal/domain"
	"jovemail/internal/domainpool"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func (h *Handler) donateDomain(c *gin.Context) {
	u, allowed := h.requireLogin(c)
	if !allowed {
		return
	}
	d, owned := h.ownedDomainByParam(c, u)
	if !owned {
		return
	}
	var input struct {
		Offer *domainpool.Offer `json:"offer"`
	}
	if err := c.ShouldBindJSON(&input); err != nil || input.Offer == nil {
		fail(c, http.StatusBadRequest, "donation preview required")
		return
	}
	var ledger models.DonateDomainLedger
	err := h.DB.Transaction(func(tx *gorm.DB) error {
		var err error
		ledger, err = domainpool.DonateAt(tx, u.ID, d.ID, input.Offer, time.Time{})
		if err != nil {
			return err
		}
		return tx.First(&d, d.ID).Error
	})
	if err != nil {
		writeDonateError(c, err)
		return
	}
	h.audit("domain.donate", actor(c), d.Domain, "")
	ok(c, gin.H{"domain": domainWithCount(h.DB, d), "ledger": ledgerDTO(ledger)})
}

func (h *Handler) leavePoolDomain(c *gin.Context) {
	u, allowed := h.requireLogin(c)
	if !allowed {
		return
	}
	d, owned := h.ownedDomainByParam(c, u)
	if !owned {
		return
	}
	var input struct {
		LedgerID uint `json:"ledger_id"`
	}
	if err := c.ShouldBindJSON(&input); err != nil || input.LedgerID == 0 {
		fail(c, http.StatusBadRequest, "positive ledger_id required")
		return
	}
	var updated models.Domain
	err := h.DB.Transaction(func(tx *gorm.DB) error {
		if err := domainpool.LeavePool(tx, d, input.LedgerID); err != nil {
			return err
		}
		return tx.First(&updated, d.ID).Error
	})
	if err != nil {
		writeDonateError(c, err)
		return
	}
	h.audit("domain.leave_pool", actor(c), d.Domain, "")
	ok(c, domainWithCount(h.DB, updated))
}

func ledgerDTO(l models.DonateDomainLedger) gin.H {
	return gin.H{
		"id": l.ID, "domain": l.Domain, "domain_id": l.DomainID, "status": l.Status,
		"stage": l.Stage, "factor_bps": l.FactorBPS,
		"reward_eligible": l.RewardEligible, "reward_cents": l.RewardCents, "reward_api_calls": l.RewardAPICalls, "reward_draws": l.RewardDraws,
		"eligible_from": l.EligibleFrom, "commit_until": l.CommitUntil, "qualified_at": l.QualifiedAt, "granted_at": l.GrantedAt,
		"suspended_at": l.SuspendedAt, "paused_at": l.PausedAt, "repair_until": l.RepairUntil,
		"exited_at": l.ExitedAt, "created_at": l.CreatedAt,
		"min_stay_days": l.MinStayDays, "commitment_days": l.CommitmentDays, "repair_days": l.RepairDays, "violation_days": l.ViolationDays,
	}
}

func (h *Handler) donateRewardsMe(c *gin.Context) {
	u, allowed := h.requireLogin(c)
	if !allowed {
		return
	}
	now := h.DB.NowFunc()
	if raw, has := c.GetQuery("domain_id"); has {
		id, err := strconv.ParseUint(raw, 10, 64)
		if err != nil || id == 0 {
			donateNotFound(c)
			return
		}
		var d models.Domain
		if err := h.DB.Where("id = ? AND owner_id = ?", id, u.ID).First(&d).Error; err != nil {
			writeDonateError(c, err)
			return
		}
		offer, err := domainpool.Preview(h.DB, d, u.ID, now)
		if err != nil {
			writeDonateError(c, err)
			return
		}
		ok(c, gin.H{"domain_id": id, "domain": d.Domain, "offer": offer})
		return
	}
	s, err := domainpool.LoadSettings(h.DB)
	if err != nil {
		writeDonateError(c, err)
		return
	}
	machine, err := domainpool.ParseMachine(s.MachineJSON)
	if err != nil {
		writeDonateError(c, err)
		return
	}
	summary, err := domainpool.ReadSummary(h.DB, u.ID, machine, now)
	if err != nil {
		writeDonateError(c, err)
		return
	}
	var violations []models.DonateViolation
	if err := domainpool.ActiveViolations(h.DB, u.ID, now).Order("expires_at, id").Find(&violations).Error; err != nil {
		writeDonateError(c, err)
		return
	}
	strikes := make([]gin.H, 0, len(violations))
	for _, v := range violations {
		strikes = append(strikes, gin.H{"id": v.ID, "ledger_id": v.LedgerID, "reason": v.Reason, "created_at": v.CreatedAt, "expires_at": v.ExpiresAt})
	}
	var active, history []models.DonateDomainLedger
	if err := h.DB.Where("user_id = ? AND status = ?", u.ID, models.DonateLedgerActive).Order("id").Find(&active).Error; err != nil {
		writeDonateError(c, err)
		return
	}
	if err := h.DB.Where("user_id = ? AND status <> ?", u.ID, models.DonateLedgerActive).Order("exited_at desc, id desc").Limit(20).Find(&history).Error; err != nil {
		writeDonateError(c, err)
		return
	}
	rows := func(ledgers []models.DonateDomainLedger) []gin.H {
		items := make([]gin.H, 0, len(ledgers))
		for _, l := range ledgers {
			items = append(items, ledgerDTO(l))
		}
		return items
	}
	var latest models.DonateDomainDraw
	if err := h.DB.Where("user_id = ?", u.ID).Order("id desc").Limit(1).Find(&latest).Error; err != nil {
		writeDonateError(c, err)
		return
	}
	s.MachineJSON = machine.JSON()
	data := donateSettingsDTO(s)
	data["account"] = summary
	data["donate_blocked"] = len(strikes) >= s.ExitLimit
	data["donate_exit_count"] = len(strikes)
	data["violations"] = strikes
	data["ledgers"] = rows(active)
	data["history"] = rows(history)
	data["dns"] = domain.Instructions("", h.Config.ExpectedMX)
	if latest.ID != 0 {
		data["last_draw"] = gin.H{"draw_id": latest.ID, "prize_id": latest.PrizeID, "prize_kind": latest.PrizeKind, "granted": latest.Granted, "payload_json": latest.PayloadJSON, "created_at": latest.CreatedAt}
	}
	ok(c, data)
}

func (h *Handler) donateRewardDraw(c *gin.Context) {
	u, allowed := h.requireLogin(c)
	if !allowed {
		return
	}
	var input struct {
		RequestID string `json:"request_id"`
	}
	if c.Request.Body != nil && c.Request.ContentLength != 0 {
		if err := c.ShouldBindJSON(&input); err != nil && !errors.Is(err, io.EOF) {
			fail(c, http.StatusBadRequest, "invalid json")
			return
		}
	}
	requestID := strings.TrimSpace(input.RequestID)
	var result domainpool.DrawResult
	cal := h.calendar()
	now := h.now()
	err := h.DB.Transaction(func(tx *gorm.DB) error {
		var err error
		result, err = domainpool.DrawOnceWithRequest(appdb.WithCalendar(tx, cal), u.ID, requestID, now)
		return err
	})
	if err != nil {
		writeDonateError(c, err)
		return
	}
	ok(c, gin.H{"prize_id": result.Prize.ID, "prize_kind": result.Prize.Kind, "prize": result.Prize, "granted": result.Granted, "draws_available": result.DrawsAvailable, "stage": result.Stage, "growth_days": result.GrowthDays, "draw_id": result.DrawID})
}

func (h *Handler) ownedDomainByParam(c *gin.Context, u *models.User) (models.Domain, bool) {
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil || id == 0 {
		donateNotFound(c)
		return models.Domain{}, false
	}
	var d models.Domain
	if err := h.DB.Where("id = ? AND owner_id = ?", id, u.ID).First(&d).Error; err != nil {
		writeDonateError(c, err)
		return d, false
	}
	return d, true
}

func donateNotFound(c *gin.Context) { fail(c, http.StatusNotFound, "not_found") }
func writeDonateError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, domainpool.ErrDonateNotBlocked):
		failWithCode(c, http.StatusConflict, "not_blocked", "not_blocked")
	case errors.Is(err, domainpool.ErrExitLimitChanged):
		fail(c, http.StatusConflict, err.Error())
	case errors.Is(err, domainpool.ErrDonateBlocked), errors.Is(err, domainpool.ErrAlreadyInPool), errors.Is(err, domainpool.ErrOfferChanged), errors.Is(err, domainpool.ErrDrawUnavailable), errors.Is(err, domainpool.ErrUnconfigured), errors.Is(err, domainpool.ErrDrawReplayConflict):
		fail(c, http.StatusConflict, err.Error())
	case errors.Is(err, domainpool.ErrDomainGone), errors.Is(err, domainpool.ErrNotInPool), errors.Is(err, gorm.ErrRecordNotFound):
		donateNotFound(c)
	case errors.Is(err, domainpool.ErrDomainUnready), errors.Is(err, domainpool.ErrDomainName), errors.Is(err, domainpool.ErrEmptyPrizePool), errors.Is(err, domainpool.ErrIllegalPrizeKind), errors.Is(err, domainpool.ErrIllegalPrize), errors.Is(err, domainpool.ErrInvalidRequestID):
		fail(c, http.StatusBadRequest, err.Error())
	default:
		fail(c, http.StatusInternalServerError, "donation operation failed")
	}
}

func donateSettingsDTO(s models.DonateRewardSettings) gin.H {
	version := normalizedPositiveVersion(s.Revision)
	return gin.H{
		"version":         version,
		"revision":        strconv.FormatInt(version, 10),
		"min_stay_days":   s.MinStayDays,
		"commitment_days": s.CommitmentDays,
		"repair_days":     s.RepairDays,
		"violation_days":  s.ViolationDays,
		"exit_limit":      s.ExitLimit,
		"machine_json":    s.MachineJSON,
		"updated_at":      s.UpdatedAt,
	}
}

// adminDonateSettingsDTO 仅供管理端配置读写与 409 最新基线使用：
// 底层数据库 revision 列仅在此适配层转换为契约字段 version，不向外暴露 revision 字段。
func adminDonateSettingsDTO(s models.DonateRewardSettings) gin.H {
	return gin.H{
		"version":         normalizedPositiveVersion(s.Revision),
		"min_stay_days":   s.MinStayDays,
		"commitment_days": s.CommitmentDays,
		"repair_days":     s.RepairDays,
		"violation_days":  s.ViolationDays,
		"exit_limit":      s.ExitLimit,
		"machine_json":    s.MachineJSON,
		"updated_at":      s.UpdatedAt,
	}
}
