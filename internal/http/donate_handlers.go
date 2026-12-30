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

type appDonationsQueryFilter struct {
	Page          int
	PerPage       int
	Status        string
	Event         string
	Q             string
	CreatedFrom   *time.Time
	CreatedBefore *time.Time
	Sort          string
	Direction     string
	DonationID    *int64
	DomainID      *int64
}

func parseAppDonationsQuery(c *gin.Context) (appDonationsQueryFilter, error) {
	spec := appDonationsDatasetSpec
	page, err := parseConsolePage(c.Query("page"))
	if err != nil {
		return appDonationsQueryFilter{}, err
	}
	perPage, err := parseConsolePerPage(c.Query("per_page"), spec)
	if err != nil {
		return appDonationsQueryFilter{}, err
	}
	status, err := parseConsoleEnumFilter("status", c.Query("status"), spec)
	if err != nil {
		return appDonationsQueryFilter{}, err
	}
	event, err := parseConsoleEnumFilter("event", c.Query("event"), spec)
	if err != nil {
		return appDonationsQueryFilter{}, err
	}
	q, err := parseConsoleSearch(c.Query("q"))
	if err != nil {
		return appDonationsQueryFilter{}, err
	}
	fromTime, beforeTime, err := parseConsoleTimeRange(c.Query("created_from"), c.Query("created_before"), spec)
	if err != nil {
		return appDonationsQueryFilter{}, err
	}
	sortKey, direction, err := parseConsoleSort(c.Query("sort"), c.Query("direction"), spec)
	if err != nil {
		return appDonationsQueryFilter{}, err
	}

	var donationID *int64
	if raw := strings.TrimSpace(c.Query("donation_id")); raw != "" {
		parsed, okID := parseConsolePositiveInt64(raw)
		if !okID {
			return appDonationsQueryFilter{}, errors.New("donation_id must be a positive integer")
		}
		donationID = &parsed
	}

	var domainID *int64
	if raw := strings.TrimSpace(c.Query("domain_id")); raw != "" {
		parsed, okID := parseConsolePositiveInt64(raw)
		if !okID {
			return appDonationsQueryFilter{}, errors.New("domain_id must be a positive integer")
		}
		domainID = &parsed
	}

	return appDonationsQueryFilter{
		Page:          page,
		PerPage:       perPage,
		Status:        status,
		Event:         event,
		Q:             q,
		CreatedFrom:   fromTime,
		CreatedBefore: beforeTime,
		Sort:          sortKey,
		Direction:     direction,
		DonationID:    donationID,
		DomainID:      domainID,
	}, nil
}

// 本人捐域台账五桶互斥口径（优先级：exited > paused/suspended > granted > qualified > cooling），
// 与前端 DonationsPage 徽章渲染优先级完全一致，供 event 筛选与 summary 汇总共用，保证五桶严格互斥且求和恒等于 total。
const (
	appDonationCondCooling   = "donate_domain_ledgers.status = ? AND donate_domain_ledgers.paused_at IS NULL AND donate_domain_ledgers.suspended_at IS NULL AND donate_domain_ledgers.granted_at IS NULL AND donate_domain_ledgers.qualified_at IS NULL"
	appDonationCondQualified = "donate_domain_ledgers.status = ? AND donate_domain_ledgers.paused_at IS NULL AND donate_domain_ledgers.suspended_at IS NULL AND donate_domain_ledgers.granted_at IS NULL AND donate_domain_ledgers.qualified_at IS NOT NULL"
	appDonationCondGranted   = "donate_domain_ledgers.status = ? AND donate_domain_ledgers.paused_at IS NULL AND donate_domain_ledgers.suspended_at IS NULL AND donate_domain_ledgers.granted_at IS NOT NULL"
	appDonationCondPaused    = "donate_domain_ledgers.status = ? AND (donate_domain_ledgers.paused_at IS NOT NULL OR donate_domain_ledgers.suspended_at IS NOT NULL)"
	appDonationCondExited    = "donate_domain_ledgers.status <> ?"
)

// GET /api/app/donations — 本人捐域台账分页查询（仅本人会话，严格按 user_id 隔离，只读快照汇总）。
func (h *Handler) listMyDonations(c *gin.Context) {
	u, allowed := h.requireLogin(c)
	if !allowed {
		return
	}
	c.Header("Cache-Control", "private, no-store")

	filter, err := parseAppDonationsQuery(c)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}

	var (
		rows          []gin.H
		total         int64
		totalPages    int
		effectivePage int
		summary       map[string]int64
	)

	if err := withReadView(h.DB.WithContext(c.Request.Context()), func(tx *gorm.DB) error {
		base := tx.Model(&models.DonateDomainLedger{}).
			Where("donate_domain_ledgers.user_id = ?", u.ID)

		if filter.DonationID != nil {
			base = base.Where("donate_domain_ledgers.id = ?", *filter.DonationID)
		}
		if filter.DomainID != nil {
			base = base.Where("donate_domain_ledgers.domain_id = ?", *filter.DomainID)
		}
		if filter.Status != "" {
			base = base.Where("donate_domain_ledgers.status = ?", filter.Status)
		}
		switch filter.Event {
		case "cooling":
			base = base.Where(appDonationCondCooling, models.DonateLedgerActive)
		case "qualified":
			base = base.Where(appDonationCondQualified, models.DonateLedgerActive)
		case "granted":
			base = base.Where(appDonationCondGranted, models.DonateLedgerActive)
		case "paused":
			base = base.Where(appDonationCondPaused, models.DonateLedgerActive)
		case "exited":
			base = base.Where(appDonationCondExited, models.DonateLedgerActive)
		}
		if filter.Q != "" {
			like := likeContainsLiteral(strings.ToLower(filter.Q))
			cond := "(LOWER(donate_domain_ledgers.domain) LIKE ?" + likeEscapeClause
			args := []any{like}
			if exactID, okID := parseConsolePositiveInt64(filter.Q); okID {
				cond += " OR donate_domain_ledgers.id = ?"
				args = append(args, exactID)
			}
			cond += ")"
			base = base.Where(cond, args...)
		}
		base = applyConsoleTimeRange(base, "donate_domain_ledgers.created_at", filter.CreatedFrom, filter.CreatedBefore)

		var agg struct {
			Total               int64
			Active              int64
			Cooling             int64
			Qualified           int64
			Granted             int64
			Paused              int64
			Exited              int64
			TotalRewardCents    int64
			TotalRewardAPICalls int64
			TotalRewardDraws    int64
		}
		if err := base.Session(&gorm.Session{}).
			Select(
				"COUNT(*) AS total, "+
					"COALESCE(SUM(CASE WHEN donate_domain_ledgers.status = ? THEN 1 ELSE 0 END), 0) AS active, "+
					"COALESCE(SUM(CASE WHEN "+appDonationCondCooling+" THEN 1 ELSE 0 END), 0) AS cooling, "+
					"COALESCE(SUM(CASE WHEN "+appDonationCondQualified+" THEN 1 ELSE 0 END), 0) AS qualified, "+
					"COALESCE(SUM(CASE WHEN "+appDonationCondGranted+" THEN 1 ELSE 0 END), 0) AS granted, "+
					"COALESCE(SUM(CASE WHEN "+appDonationCondPaused+" THEN 1 ELSE 0 END), 0) AS paused, "+
					"COALESCE(SUM(CASE WHEN "+appDonationCondExited+" THEN 1 ELSE 0 END), 0) AS exited, "+
					"COALESCE(SUM(donate_domain_ledgers.reward_cents), 0) AS total_reward_cents, "+
					"COALESCE(SUM(donate_domain_ledgers.reward_api_calls), 0) AS total_reward_api_calls, "+
					"COALESCE(SUM(donate_domain_ledgers.reward_draws), 0) AS total_reward_draws",
				models.DonateLedgerActive,
				models.DonateLedgerActive,
				models.DonateLedgerActive,
				models.DonateLedgerActive,
				models.DonateLedgerActive,
				models.DonateLedgerActive,
			).
			Scan(&agg).Error; err != nil {
			return err
		}

		total = agg.Total
		summary = map[string]int64{
			"total":                  agg.Total,
			"active":                 agg.Active,
			"cooling":                agg.Cooling,
			"qualified":              agg.Qualified,
			"granted":                agg.Granted,
			"paused":                 agg.Paused,
			"exited":                 agg.Exited,
			"total_reward_cents":     agg.TotalRewardCents,
			"total_reward_api_calls": agg.TotalRewardAPICalls,
			"total_reward_draws":     agg.TotalRewardDraws,
		}

		totalPages = pageCount(total, filter.PerPage)
		effectivePage = filter.Page
		if effectivePage > totalPages {
			effectivePage = totalPages
		}
		if total == 0 {
			rows = []gin.H{}
			return nil
		}

		dirSQL := "DESC"
		if filter.Direction == "asc" {
			dirSQL = "ASC"
		}
		var orderSQL string
		switch filter.Sort {
		case "eligible_from":
			col := consoleTimestampOrderExpr(tx, "donate_domain_ledgers.eligible_from")
			orderSQL = "CASE WHEN donate_domain_ledgers.eligible_from IS NULL THEN 1 ELSE 0 END ASC, " + col + " " + dirSQL + ", donate_domain_ledgers.id " + dirSQL
		case "reward_cents":
			orderSQL = "donate_domain_ledgers.reward_cents " + dirSQL + ", donate_domain_ledgers.id " + dirSQL
		case "status":
			orderSQL = "donate_domain_ledgers.status " + dirSQL + ", donate_domain_ledgers.id " + dirSQL
		case "id":
			orderSQL = "donate_domain_ledgers.id " + dirSQL
		default:
			orderSQL = consoleTimestampOrderExpr(tx, "donate_domain_ledgers.created_at") + " " + dirSQL + ", donate_domain_ledgers.id " + dirSQL
		}

		var ledgers []models.DonateDomainLedger
		if err := base.Session(&gorm.Session{}).
			Order(orderSQL).
			Offset((effectivePage - 1) * filter.PerPage).
			Limit(filter.PerPage).
			Find(&ledgers).Error; err != nil {
			return err
		}
		rows = make([]gin.H, 0, len(ledgers))
		for _, l := range ledgers {
			rows = append(rows, ledgerDTO(l))
		}
		return nil
	}); err != nil {
		writeDonateError(c, err)
		return
	}

	ok(c, gin.H{
		"items":       rows,
		"page":        effectivePage,
		"per_page":    filter.PerPage,
		"total":       total,
		"total_pages": totalPages,
		"summary":     summary,
	})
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
