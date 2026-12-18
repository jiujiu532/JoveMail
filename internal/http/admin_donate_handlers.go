package httpapi

import (
	"net/http"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/domainpool"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

type adminSiteDomainItem struct {
	ID              uint    `json:"id"`
	Membership      string  `json:"pool_membership"`
	Domain          string  `json:"domain"`
	Origin          string  `json:"origin"`
	OwnerID         *uint   `json:"owner_id,omitempty"`
	OwnerEmail      string  `json:"owner_email,omitempty"`
	DonatedAt       *string `json:"donated_at,omitempty"`
	MXVerified      bool    `json:"mx_verified"`
	WildcardEnabled bool    `json:"wildcard_enabled"`
	Health          string  `json:"health,omitempty"`
	LastCheckAt     *string `json:"last_check_at,omitempty"`
	MailboxCount    int64   `json:"mailbox_count"`
	MessageCount    int64   `json:"message_count"`
	DomainExpiresAt *string `json:"domain_expires_at,omitempty"`
	Stage           string  `json:"stage,omitempty"`
	Mode            string  `json:"mode"`
}

func (h *Handler) listAdminSiteDomains(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	page := parsePage(c.Query("page"))
	perPage := parseLimit(c.Query("per_page"), 20, 100)
	query := h.DB.Model(&models.Domain{}).Where("pool_membership IN ?", []string{models.PoolMembershipIn, models.PoolMembershipSuspended})
	if origin := strings.TrimSpace(c.Query("origin")); origin == models.PoolOriginSite || origin == models.PoolOriginUser {
		query = query.Where("pool_origin = ?", origin)
	}
	if q := strings.TrimSpace(strings.ToLower(c.Query("q"))); q != "" {
		query = query.Where("LOWER(domain) LIKE ?", "%"+q+"%")
	}
	if strings.TrimSpace(c.Query("wildcard")) == "1" {
		query = query.Where("wildcard_enabled = ?", true)
	}
	if health := strings.TrimSpace(c.Query("health")); health == "healthy" || health == "unhealthy" {
		query = query.Where("last_health_status = ?", health)
	}
	switch mx := strings.TrimSpace(c.Query("mx")); mx {
	case "verified":
		query = query.Where("mx_verified = ?", true)
	case "missing":
		query = query.Where("mx_verified = ? AND (last_mx_records = '' OR last_mx_records IS NULL)", false)
	case "misconfigured":
		query = query.Where("mx_verified = ? AND last_mx_records <> ''", false)
	case "propagating":
		query = query.Where("mx_verified = ?", false)
	}
	if ownerQ := strings.TrimSpace(c.Query("owner_q")); ownerQ != "" {
		if id, err := strconv.ParseUint(ownerQ, 10, 64); err == nil && id > 0 {
			query = query.Where("owner_id = ?", id)
		} else {
			query = query.Where("owner_id IN (?)", h.DB.Model(&models.User{}).Select("id").Where("LOWER(email) LIKE ?", "%"+strings.ToLower(ownerQ)+"%"))
		}
	}

	var total int64
	if err := query.Session(&gorm.Session{}).Count(&total).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	totalPages := pageCount(total, perPage)
	if page > totalPages {
		page = totalPages
	}
	order := "donated_at desc, id desc"
	switch strings.TrimSpace(c.Query("sort")) {
	case "last_check":
		order = "last_mx_check_at desc, id desc"
	case "mailbox_count":
		order = "mailbox_created_count desc, id desc"
	case "joined":
		order = "donated_at desc, created_at desc, id desc"
	}
	var domains []models.Domain
	if err := query.Session(&gorm.Session{}).Order(order).Offset((page - 1) * perPage).Limit(perPage).Find(&domains).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	messageCounts := messageCountsByDomain(h.DB, domains)
	mailboxCounts := mailboxCountsByDomainID(h.DB, domains)
	ownerEmails, err := domainOwnerEmails(h.DB, domains)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	stages := activeLedgerStages(h.DB, domains)
	items := make([]adminSiteDomainItem, 0, len(domains))
	for _, d := range domains {
		items = append(items, adminSiteDomainItem{
			ID:              d.ID,
			Membership:      d.PoolMembership,
			Domain:          d.Domain,
			Origin:          d.PoolOrigin,
			OwnerID:         d.OwnerID,
			OwnerEmail:      ownerEmails[domainOwnerID(d.OwnerID)],
			DonatedAt:       formatTimePtr(d.DonatedAt),
			MXVerified:      d.MXVerified,
			WildcardEnabled: d.WildcardEnabled,
			Health:          d.LastHealthStatus,
			LastCheckAt:     formatTimePtr(d.LastMXCheckAt),
			MailboxCount:    mailboxCounts[d.ID],
			MessageCount:    messageCounts[d.Domain],
			DomainExpiresAt: formatTimePtr(d.DomainExpiresAt),
			Stage:           stages[d.ID],
			Mode:            d.Mode,
		})
	}
	ok(c, paginatedResponse[adminSiteDomainItem]{
		Items:      items,
		Page:       page,
		PerPage:    perPage,
		Total:      total,
		TotalPages: totalPages,
	})
}

func (h *Handler) kickAdminSiteDomain(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	d, found := h.adminDomainByID(c)
	if !found {
		return
	}
	if d.PoolMembership != models.PoolMembershipIn && d.PoolMembership != models.PoolMembershipSuspended {
		fail(c, http.StatusBadRequest, "domain is not in the site pool")
		return
	}
	if err := h.DB.Transaction(func(tx *gorm.DB) error { return domainpool.ExitAt(tx, d, models.DonateWipeReasonAdmin, time.Time{}) }); err != nil {
		writeDonateError(c, err)
		return
	}
	h.audit("domain.kick", actor(c), d.Domain, "admin")
	ok(c, gin.H{"kicked": true})
}

func (h *Handler) getAdminDonateRewardSettings(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	settings, err := domainpool.LoadSettings(h.DB)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if m, err := domainpool.ParseMachine(settings.MachineJSON); err == nil {
		settings.MachineJSON = m.JSON()
	}
	ok(c, donateSettingsDTO(settings))
}

func (h *Handler) putAdminDonateRewardSettings(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	var input struct {
		MinStayDays    int    `json:"min_stay_days"`
		CommitmentDays int    `json:"commitment_days"`
		RepairDays     int    `json:"repair_days"`
		ViolationDays  int    `json:"violation_days"`
		ExitLimit      int    `json:"exit_limit"`
		MachineJSON    string `json:"machine_json"`
		Revision       string `json:"revision"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	s := models.DonateRewardSettings{ID: 1, MinStayDays: input.MinStayDays, CommitmentDays: input.CommitmentDays, RepairDays: input.RepairDays, ViolationDays: input.ViolationDays, ExitLimit: input.ExitLimit, MachineJSON: input.MachineJSON}
	m, err := domainpool.ValidatedMachine(s, h.DB)
	if err != nil {
		fail(c, http.StatusBadRequest, "invalid donation terms, levels or prize pool")
		return
	}
	s.MachineJSON = m.JSON()
	rev, err := strconv.ParseInt(input.Revision, 10, 64)
	if err != nil || rev < 1 {
		fail(c, http.StatusBadRequest, "revision required")
		return
	}
	res := h.DB.Model(&s).Where("revision = ?", rev).Updates(map[string]any{"revision": gorm.Expr("revision + 1"), "min_stay_days": s.MinStayDays, "commitment_days": s.CommitmentDays, "repair_days": s.RepairDays, "violation_days": s.ViolationDays, "exit_limit": s.ExitLimit, "machine_json": s.MachineJSON})
	if res.Error != nil {
		writeDonateError(c, res.Error)
		return
	}
	if res.RowsAffected != 1 {
		fail(c, http.StatusConflict, "donation settings changed")
		return
	}
	h.audit("donate.settings", actor(c), "donate", "")
	h.getAdminDonateRewardSettings(c)
}

func (h *Handler) listAdminDonateLedgers(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	page := parsePage(c.Query("page"))
	perPage := parseLimit(c.Query("per_page"), 20, 100)
	query := h.DB.Model(&models.DonateDomainLedger{})
	if status := strings.TrimSpace(c.Query("status")); status != "" {
		query = query.Where("status = ?", status)
	}
	if q := strings.TrimSpace(strings.ToLower(c.Query("q"))); q != "" {
		query = query.Where("LOWER(domain) LIKE ?", "%"+q+"%")
	}
	var total int64
	if err := query.Session(&gorm.Session{}).Count(&total).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	totalPages := pageCount(total, perPage)
	if page > totalPages {
		page = totalPages
	}
	var items []models.DonateDomainLedger
	if err := query.Session(&gorm.Session{}).Order("id desc").Offset((page - 1) * perPage).Limit(perPage).Find(&items).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	rows := make([]gin.H, 0, len(items))
	ids := make([]uint, 0, len(items))
	for _, item := range items {
		ids = append(ids, item.ID)
	}
	var violations []models.DonateViolation
	if len(ids) > 0 {
		if err := h.DB.Where("ledger_id IN ?", ids).Find(&violations).Error; err != nil {
			writeDonateError(c, err)
			return
		}
	}
	byLedger := map[uint]models.DonateViolation{}
	for _, v := range violations {
		byLedger[v.LedgerID] = v
	}
	for _, l := range items {
		item := ledgerDTO(l)
		item["user_id"] = l.UserID
		if v, ok := byLedger[l.ID]; ok {
			item["violation"] = gin.H{"reason": v.Reason, "expires_at": v.ExpiresAt, "released_at": v.ReleasedAt, "released_by": v.ReleasedBy}
		}
		rows = append(rows, item)
	}
	ok(c, paginatedResponse[gin.H]{Items: rows, Page: page, PerPage: perPage, Total: total, TotalPages: totalPages})
}

func (h *Handler) unblockDonateUser(c *gin.Context) {
	admin, allowed := h.requireAdminSession(c)
	if !allowed {
		return
	}
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil || id == 0 {
		donateNotFound(c)
		return
	}
	err = h.DB.Transaction(func(tx *gorm.DB) error {
		if err := tx.Select("id").First(&models.User{}, id).Error; err != nil {
			return err
		}
		return domainpool.ReleaseViolations(tx, uint(id), admin.ID, tx.NowFunc())
	})
	if err != nil {
		writeDonateError(c, err)
		return
	}
	h.audit("donate.unblock", actor(c), strconv.FormatUint(id, 10), "")
	ok(c, gin.H{"unblocked": true})
}

func formatTimePtr(value *time.Time) *string {
	if value == nil || value.IsZero() {
		return nil
	}
	formatted := value.UTC().Format(time.RFC3339)
	return &formatted
}

func activeLedgerStages(db *gorm.DB, domains []models.Domain) map[uint]string {
	out := map[uint]string{}
	if db == nil || len(domains) == 0 || !db.Migrator().HasTable(&models.DonateDomainLedger{}) {
		return out
	}
	ids := make([]uint, 0, len(domains))
	for _, d := range domains {
		ids = append(ids, d.ID)
	}
	var rows []models.DonateDomainLedger
	if err := db.Where("status = ? AND domain_id IN ?", models.DonateLedgerActive, ids).Find(&rows).Error; err != nil {
		return out
	}
	for _, row := range rows {
		if row.DomainID != nil {
			out[*row.DomainID] = row.Stage
		}
	}
	return out
}
