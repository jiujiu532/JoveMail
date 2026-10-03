package httpapi

import (
	"errors"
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
	query := h.DB.Model(&models.Domain{}).Where("pool_membership = ?", models.PoolMembershipIn)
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
	if d.PoolMembership != models.PoolMembershipIn {
		fail(c, http.StatusBadRequest, "domain is not in the site pool")
		return
	}
	if _, err := domainpool.ExecuteWipe(h.DB, mailBlobStore(h), d, models.DonateWipeReasonAdmin); err != nil {
		if errors.Is(err, domainpool.ErrNotInPool) || errors.Is(err, domainpool.ErrDomainGone) {
			notFoundPublic(c)
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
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
	ok(c, gin.H{
		"min_stay_days": settings.MinStayDays,
		"exit_limit":    settings.ExitLimit,
		"machine_json":  settings.MachineJSON,
	})
}

func (h *Handler) putAdminDonateRewardSettings(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	var input struct {
		MinStayDays *int   `json:"min_stay_days"`
		ExitLimit   *int   `json:"exit_limit"`
		MachineJSON string `json:"machine_json"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	settings, err := domainpool.LoadSettings(h.DB)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if input.MinStayDays != nil {
		if *input.MinStayDays < 1 {
			fail(c, http.StatusBadRequest, "min_stay_days must be >= 1")
			return
		}
		settings.MinStayDays = *input.MinStayDays
	}
	if input.ExitLimit != nil {
		if *input.ExitLimit < 1 {
			fail(c, http.StatusBadRequest, "exit_limit must be >= 1")
			return
		}
		settings.ExitLimit = *input.ExitLimit
	}
	if strings.TrimSpace(input.MachineJSON) != "" {
		if err := domainpool.ValidateMachineJSON(input.MachineJSON, h.DB); err != nil {
			fail(c, http.StatusBadRequest, err.Error())
			return
		}
		settings.MachineJSON = input.MachineJSON
	}
	if err := h.DB.Save(&settings).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, gin.H{
		"min_stay_days": settings.MinStayDays,
		"exit_limit":    settings.ExitLimit,
		"machine_json":  settings.MachineJSON,
	})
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
	ok(c, paginatedResponse[models.DonateDomainLedger]{
		Items:      items,
		Page:       page,
		PerPage:    perPage,
		Total:      total,
		TotalPages: totalPages,
	})
}

func (h *Handler) unblockDonateUser(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil || id == 0 {
		notFoundPublic(c)
		return
	}
	res := h.DB.Model(&models.User{}).Where("id = ?", id).Updates(map[string]interface{}{
		"donate_blocked":    false,
		"donate_exit_count": 0,
	})
	if res.Error != nil {
		fail(c, http.StatusInternalServerError, res.Error.Error())
		return
	}
	if res.RowsAffected == 0 {
		notFoundPublic(c)
		return
	}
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

func mailBlobStore(h *Handler) domainpool.BlobStore {
	if h == nil || h.MailStore == nil {
		return nil
	}
	return h.MailStore
}
