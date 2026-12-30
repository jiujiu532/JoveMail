package httpapi

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	appdb "jovemail/internal/db"
	"jovemail/internal/domainpool"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

const (
	donateUnblockMaxSelected = 500
	donateUnblockPreviewTTL  = 10 * time.Minute
)

type adminSiteDomainItem struct {
	ID              uint    `json:"id"`
	Membership      string  `json:"pool_membership"`
	Domain          string  `json:"domain"`
	Origin          string  `json:"origin"`
	OwnerID         *uint   `json:"owner_id,omitempty"`
	OwnerEmail      string  `json:"owner_email,omitempty"`
	DonatedAt       *string `json:"donated_at,omitempty"`
	CreatedAt       string  `json:"created_at"`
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

type adminSiteDomainListResponse struct {
	Items      []adminSiteDomainItem `json:"items"`
	Page       int                   `json:"page"`
	PerPage    int                   `json:"per_page"`
	Total      int64                 `json:"total"`
	TotalPages int                   `json:"total_pages"`
	Summary    map[string]int64      `json:"summary"`
}

type adminSiteDomainsQueryFilter struct {
	Page          int
	PerPage       int
	Status        string
	Origin        string
	MX            string
	Health        string
	Wildcard      *bool
	Query         string
	OwnerQuery    string
	CreatedFrom   *time.Time
	CreatedBefore *time.Time
	Sort          string
	Direction     string
}

func parseAdminSiteDomainsQuery(c *gin.Context) (adminSiteDomainsQueryFilter, error) {
	page, err := parseConsolePage(c.Query("page"))
	if err != nil {
		return adminSiteDomainsQueryFilter{}, err
	}
	perPage, err := parseConsolePerPage(c.Query("per_page"), adminSiteDomainsDatasetSpec)
	if err != nil {
		return adminSiteDomainsQueryFilter{}, err
	}
	fromTime, beforeTime, err := parseConsoleTimeRange(c.Query("created_from"), c.Query("created_before"), adminSiteDomainsDatasetSpec)
	if err != nil {
		return adminSiteDomainsQueryFilter{}, err
	}
	status, err := parseConsoleEnumFilter("status", c.Query("status"), adminSiteDomainsDatasetSpec)
	if err != nil {
		return adminSiteDomainsQueryFilter{}, err
	}
	if status == "paused" {
		status = models.PoolMembershipSuspended
	}
	origin, err := parseConsoleEnumFilter("origin", c.Query("origin"), adminSiteDomainsDatasetSpec)
	if err != nil {
		return adminSiteDomainsQueryFilter{}, err
	}
	mx, err := parseConsoleEnumFilter("mx", c.Query("mx"), adminSiteDomainsDatasetSpec)
	if err != nil {
		return adminSiteDomainsQueryFilter{}, err
	}
	health, err := parseConsoleEnumFilter("health", c.Query("health"), adminSiteDomainsDatasetSpec)
	if err != nil {
		return adminSiteDomainsQueryFilter{}, err
	}
	wildcardRaw, err := parseConsoleEnumFilter("wildcard", c.Query("wildcard"), adminSiteDomainsDatasetSpec)
	if err != nil {
		return adminSiteDomainsQueryFilter{}, err
	}
	var wildcard *bool
	switch wildcardRaw {
	case "1", "true":
		v := true
		wildcard = &v
	case "0", "false":
		v := false
		wildcard = &v
	}
	q, err := parseConsoleSearch(c.Query("q"))
	if err != nil {
		return adminSiteDomainsQueryFilter{}, err
	}
	ownerQ, err := parseConsoleSearch(c.Query("owner_q"))
	if err != nil {
		return adminSiteDomainsQueryFilter{}, err
	}
	sortKey, direction, err := parseConsoleSort(c.Query("sort"), c.Query("direction"), adminSiteDomainsDatasetSpec)
	if err != nil {
		return adminSiteDomainsQueryFilter{}, err
	}
	return adminSiteDomainsQueryFilter{
		Page:          page,
		PerPage:       perPage,
		Status:        status,
		Origin:        origin,
		MX:            mx,
		Health:        health,
		Wildcard:      wildcard,
		Query:         q,
		OwnerQuery:    ownerQ,
		CreatedFrom:   fromTime,
		CreatedBefore: beforeTime,
		Sort:          sortKey,
		Direction:     direction,
	}, nil
}

// applySiteDomainTimeRange 在 donated_at（为空时回退 created_at）上施加精确半开区间 [from, before) 过滤。
func applySiteDomainTimeRange(tx *gorm.DB, from, before *time.Time) *gorm.DB {
	if from == nil && before == nil {
		return tx
	}
	if isPostgresDialector(tx) {
		const expr = "COALESCE(domains.donated_at, domains.created_at)"
		if from != nil {
			tx = tx.Where(expr+" >= ?", from.UTC())
		}
		if before != nil {
			tx = tx.Where(expr+" < ?", before.UTC())
		}
		return tx
	}
	expr := "CASE WHEN domains.donated_at IS NOT NULL AND domains.donated_at <> '' THEN " +
		sqliteCanonicalUTCTimestampExpr("domains.donated_at") +
		" ELSE " + sqliteCanonicalUTCTimestampExpr("domains.created_at") + " END"
	if from != nil {
		tx = tx.Where(expr+" >= ?", from.UTC().Format(consoleCanonicalUTCLayout))
	}
	if before != nil {
		tx = tx.Where(expr+" < ?", before.UTC().Format(consoleCanonicalUTCLayout))
	}
	return tx
}

func siteDomainJoinedOrderExpr(tx *gorm.DB) string {
	if isPostgresDialector(tx) {
		return "COALESCE(domains.donated_at, domains.created_at)"
	}
	return "CASE WHEN domains.donated_at IS NOT NULL AND domains.donated_at <> '' THEN " +
		sqliteCanonicalUTCTimestampExpr("domains.donated_at") +
		" ELSE " + sqliteCanonicalUTCTimestampExpr("domains.created_at") + " END"
}

func (h *Handler) listAdminSiteDomains(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	filter, err := parseAdminSiteDomainsQuery(c)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}

	var resp adminSiteDomainListResponse
	if err := withReadView(h.DB, func(tx *gorm.DB) error {
		query := tx.Model(&models.Domain{}).
			Where("pool_membership IN ?", []string{models.PoolMembershipIn, models.PoolMembershipSuspended})
		if filter.Status != "" {
			query = query.Where("pool_membership = ?", filter.Status)
		}
		if filter.Origin != "" {
			query = query.Where("pool_origin = ?", filter.Origin)
		}
		if filter.Wildcard != nil {
			query = query.Where("wildcard_enabled = ?", *filter.Wildcard)
		}
		switch filter.Health {
		case "healthy":
			query = query.Where("pool_membership = ? AND last_health_status = ?", models.PoolMembershipIn, "healthy")
		case "unhealthy":
			query = query.Where("last_health_status IN ?", []string{"unhealthy", "error", "failed"})
		case "error":
			query = query.Where("last_health_status = ?", "error")
		case "paused":
			query = query.Where("pool_membership = ?", models.PoolMembershipSuspended)
		}
		switch filter.MX {
		case "verified":
			query = query.Where("mx_verified = ?", true)
		case "missing":
			query = query.Where("mx_verified = ? AND (last_mx_records = '' OR last_mx_records IS NULL)", false)
		case "misconfigured":
			query = query.Where("mx_verified = ? AND last_mx_records <> ''", false)
		case "propagating":
			query = query.Where("mx_verified = ?", false)
		}
		if filter.Query != "" {
			like := likeContainsLiteral(strings.ToLower(filter.Query))
			cond := "(LOWER(domains.domain) LIKE ?" + likeEscapeClause +
				" OR EXISTS (SELECT 1 FROM users WHERE users.id = domains.owner_id AND LOWER(users.email) LIKE ?" + likeEscapeClause + ")"
			args := []any{like, like}
			if exactID, ok := parseConsolePositiveInt64(filter.Query); ok {
				cond += " OR domains.owner_id = ?"
				args = append(args, exactID)
			}
			cond += ")"
			query = query.Where(cond, args...)
		}
		if filter.OwnerQuery != "" {
			if exactID, ok := parseConsolePositiveInt64(filter.OwnerQuery); ok {
				query = query.Where("domains.owner_id = ?", exactID)
			} else {
				like := likeContainsLiteral(strings.ToLower(filter.OwnerQuery))
				query = query.Where(
					"EXISTS (SELECT 1 FROM users WHERE users.id = domains.owner_id AND LOWER(users.email) LIKE ?"+likeEscapeClause+")",
					like,
				)
			}
		}
		query = applySiteDomainTimeRange(query, filter.CreatedFrom, filter.CreatedBefore)

		var total int64
		if err := query.Session(&gorm.Session{}).Count(&total).Error; err != nil {
			return err
		}

		// 在同一只读快照视图下计算全集筛选 summary（所有固定键提供真实零值）。
		summary := map[string]int64{
			"total":       total,
			"in_pool":     0,
			"suspended":   0,
			"paused":      0,
			"site_origin": 0,
			"user_origin": 0,
			"mx_verified": 0,
			"unhealthy":   0,
		}
		var aggRows []struct {
			PoolMembership   string
			PoolOrigin       string
			MXVerified       bool
			LastHealthStatus string
		}
		if err := query.Session(&gorm.Session{}).
			Select("pool_membership", "pool_origin", "mx_verified", "last_health_status").
			Find(&aggRows).Error; err != nil {
			return err
		}
		for _, r := range aggRows {
			switch r.PoolMembership {
			case models.PoolMembershipIn:
				summary["in_pool"]++
			case models.PoolMembershipSuspended:
				summary["suspended"]++
				summary["paused"]++
			}
			switch r.PoolOrigin {
			case models.PoolOriginSite:
				summary["site_origin"]++
			case models.PoolOriginUser:
				summary["user_origin"]++
			}
			if r.MXVerified {
				summary["mx_verified"]++
			}
			if r.LastHealthStatus == "unhealthy" ||
				r.LastHealthStatus == "error" ||
				r.LastHealthStatus == "failed" {
				summary["unhealthy"]++
			}
		}

		totalPages := pageCount(total, filter.PerPage)
		page := filter.Page
		if page > totalPages {
			page = totalPages
		}

		dirSQL := "DESC"
		if filter.Direction == "asc" {
			dirSQL = "ASC"
		}
		var orderSQL string
		switch filter.Sort {
		case "created_at":
			orderSQL = consoleTimestampOrderExpr(tx, "domains.created_at") + " " + dirSQL + ", domains.id " + dirSQL
		case "last_check":
			col := consoleTimestampOrderExpr(tx, "domains.last_mx_check_at")
			orderSQL = "CASE WHEN domains.last_mx_check_at IS NULL THEN 1 ELSE 0 END ASC, " + col + " " + dirSQL + ", domains.id " + dirSQL
		case "mailbox_count":
			orderSQL = "(SELECT COUNT(*) FROM mailboxes WHERE mailboxes.domain_id = domains.id) " + dirSQL + ", domains.id " + dirSQL
		case "domain":
			orderSQL = "LOWER(domains.domain) " + dirSQL + ", domains.id " + dirSQL
		case "id":
			orderSQL = "domains.id " + dirSQL
		default:
			orderSQL = siteDomainJoinedOrderExpr(tx) + " " + dirSQL + ", domains.id " + dirSQL
		}

		var domains []models.Domain
		if err := query.Session(&gorm.Session{}).
			Order(orderSQL).
			Offset((page - 1) * filter.PerPage).
			Limit(filter.PerPage).
			Find(&domains).Error; err != nil {
			return err
		}

		messageCounts := messageCountsByDomain(tx, domains)
		mailboxCounts := mailboxCountsByDomainID(tx, domains)
		ownerEmails, err := domainOwnerEmails(tx, domains)
		if err != nil {
			return err
		}
		stages := activeLedgerStages(tx, domains)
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
				CreatedAt:       d.CreatedAt.UTC().Format(time.RFC3339),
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
		resp = adminSiteDomainListResponse{
			Items:      items,
			Page:       page,
			PerPage:    filter.PerPage,
			Total:      total,
			TotalPages: totalPages,
			Summary:    summary,
		}
		return nil
	}); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, resp)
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
	ok(c, adminDonateSettingsDTO(settings))
}

func (h *Handler) putAdminDonateRewardSettings(c *gin.Context) {
	admin, allowed := h.requireAdminSession(c)
	if !allowed {
		return
	}
	var input struct {
		MinStayDays         int    `json:"min_stay_days"`
		CommitmentDays      int    `json:"commitment_days"`
		RepairDays          int    `json:"repair_days"`
		ViolationDays       int    `json:"violation_days"`
		ExitLimit           int    `json:"exit_limit"`
		MachineJSON         string `json:"machine_json"`
		ExpectedVersion     *int64 `json:"expected_version"`
		RestoredFromVersion *int64 `json:"restored_from_version"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	expectedVersion, err := requirePositiveExpectedVersion(input.ExpectedVersion)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	restoredFrom, err := validateRestoredFromVersion(input.RestoredFromVersion, expectedVersion)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}

	candidate := models.DonateRewardSettings{
		ID:             1,
		MinStayDays:    input.MinStayDays,
		CommitmentDays: input.CommitmentDays,
		RepairDays:     input.RepairDays,
		ViolationDays:  input.ViolationDays,
		ExitLimit:      input.ExitLimit,
		MachineJSON:    input.MachineJSON,
	}
	m, err := domainpool.ValidatedMachine(candidate, h.DB)
	if err != nil {
		fail(c, http.StatusBadRequest, "invalid donation terms, levels or prize pool")
		return
	}
	candidate.MachineJSON = m.JSON()

	if _, err := domainpool.LoadSettings(h.DB); err != nil {
		writeDonateError(c, err)
		return
	}

	var updated models.DonateRewardSettings
	err = h.DB.Transaction(func(tx *gorm.DB) error {
		var current models.DonateRewardSettings
		if err := lockForUpdate(tx).First(&current, 1).Error; err != nil {
			return err
		}
		currentRev := normalizedPositiveVersion(current.Revision)
		if cm, parseErr := domainpool.ParseMachine(current.MachineJSON); parseErr == nil {
			current.MachineJSON = cm.JSON()
		}
		if currentRev != expectedVersion {
			return &settingsVersionConflictError{
				CurrentVersion: currentRev,
				Latest:         adminDonateSettingsDTO(current),
				Message:        "donation settings changed, reload before saving",
			}
		}
		now := time.Now().UTC()
		baseJSON, snapErr := marshalSafeSnapshot(buildDonateRewardSafeSnapshot(current))
		if snapErr != nil {
			return snapErr
		}
		if err := appdb.EnsureSettingsBaselineHistory(tx, models.SettingsConfigHistory{
			Scope:         models.SettingsHistoryScopeDonateRewards,
			ObjectID:      1,
			Version:       currentRev,
			SchemaVersion: models.SettingsHistorySchemaVersionV1,
			SafeSnapshot:  baseJSON,
			ActorID:       0,
			ActorEmail:    "system",
			SavedAt:       baselineSavedAt(current.UpdatedAt, current.CreatedAt, now),
		}); err != nil {
			return err
		}
		if restoredFrom != nil {
			if _, histErr := appdb.GetSettingsHistoryVersion(tx, models.SettingsHistoryScopeDonateRewards, 1, *restoredFrom); histErr != nil {
				return httpStatusError{Status: http.StatusBadRequest, Message: "restored_from_version does not exist"}
			}
		}

		nextRev := currentRev + 1
		res := tx.Model(&models.DonateRewardSettings{}).
			Where("id = ? AND revision = ?", 1, current.Revision).
			Updates(map[string]any{
				"revision":        nextRev,
				"min_stay_days":   candidate.MinStayDays,
				"commitment_days": candidate.CommitmentDays,
				"repair_days":     candidate.RepairDays,
				"violation_days":  candidate.ViolationDays,
				"exit_limit":      candidate.ExitLimit,
				"machine_json":    candidate.MachineJSON,
			})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected != 1 {
			var latest models.DonateRewardSettings
			if reloadErr := tx.First(&latest, 1).Error; reloadErr != nil {
				return reloadErr
			}
			if lm, parseErr := domainpool.ParseMachine(latest.MachineJSON); parseErr == nil {
				latest.MachineJSON = lm.JSON()
			}
			return &settingsVersionConflictError{
				CurrentVersion: normalizedPositiveVersion(latest.Revision),
				Latest:         adminDonateSettingsDTO(latest),
				Message:        "donation settings changed, reload before saving",
			}
		}
		if err := tx.First(&updated, 1).Error; err != nil {
			return err
		}
		if um, parseErr := domainpool.ParseMachine(updated.MachineJSON); parseErr == nil {
			updated.MachineJSON = um.JSON()
		}
		nextJSON, snapErr := marshalSafeSnapshot(buildDonateRewardSafeSnapshot(updated))
		if snapErr != nil {
			return snapErr
		}
		return appdb.RecordSettingsHistory(tx, models.SettingsConfigHistory{
			Scope:               models.SettingsHistoryScopeDonateRewards,
			ObjectID:            1,
			Version:             nextRev,
			SchemaVersion:       models.SettingsHistorySchemaVersionV1,
			SafeSnapshot:        nextJSON,
			ActorID:             admin.ID,
			ActorEmail:          admin.Email,
			RestoredFromVersion: restoredFrom,
			SavedAt:             now,
		})
	})
	if err != nil {
		handleSettingsWriteError(c, err)
		return
	}
	meta := fmt.Sprintf("version=%d", updated.Revision)
	if restoredFrom != nil {
		meta = fmt.Sprintf("version=%d restored_from=%d", updated.Revision, *restoredFrom)
	}
	h.audit("donate.settings", actor(c), "donate", meta)
	ok(c, adminDonateSettingsDTO(updated))
}

type donateLedgerFilterInput struct {
	Status        string `json:"status,omitempty"`
	Violation     string `json:"violation,omitempty"`
	Event         string `json:"event,omitempty"`
	Q             string `json:"q,omitempty"`
	CreatedFrom   string `json:"created_from,omitempty"`
	CreatedBefore string `json:"created_before,omitempty"`
}

type parsedDonateLedgerFilter struct {
	Status        string
	Violation     string
	Event         string
	Query         string
	CreatedFrom   *time.Time
	CreatedBefore *time.Time
}

func parseDonateLedgerFilter(raw donateLedgerFilterInput) (parsedDonateLedgerFilter, error) {
	fromTime, beforeTime, err := parseConsoleTimeRange(raw.CreatedFrom, raw.CreatedBefore, adminDonateLedgersDatasetSpec)
	if err != nil {
		return parsedDonateLedgerFilter{}, err
	}
	status, err := parseConsoleEnumFilter("status", raw.Status, adminDonateLedgersDatasetSpec)
	if err != nil {
		return parsedDonateLedgerFilter{}, err
	}
	violation, err := parseConsoleEnumFilter("violation", raw.Violation, adminDonateLedgersDatasetSpec)
	if err != nil {
		return parsedDonateLedgerFilter{}, err
	}
	event, err := parseConsoleEnumFilter("event", raw.Event, adminDonateLedgersDatasetSpec)
	if err != nil {
		return parsedDonateLedgerFilter{}, err
	}
	q, err := parseConsoleSearch(raw.Q)
	if err != nil {
		return parsedDonateLedgerFilter{}, err
	}
	return parsedDonateLedgerFilter{
		Status:        status,
		Violation:     violation,
		Event:         event,
		Query:         q,
		CreatedFrom:   fromTime,
		CreatedBefore: beforeTime,
	}, nil
}

func (f parsedDonateLedgerFilter) canonicalInput() donateLedgerFilterInput {
	out := donateLedgerFilterInput{
		Status:    f.Status,
		Violation: f.Violation,
		Event:     f.Event,
		Q:         f.Query,
	}
	if f.CreatedFrom != nil {
		out.CreatedFrom = f.CreatedFrom.UTC().Format(time.RFC3339Nano)
	}
	if f.CreatedBefore != nil {
		out.CreatedBefore = f.CreatedBefore.UTC().Format(time.RFC3339Nano)
	}
	return out
}

func applyDonateLedgerFilter(query *gorm.DB, filter parsedDonateLedgerFilter, exitLimit int, now time.Time) *gorm.DB {
	if filter.Status != "" {
		query = query.Where("donate_domain_ledgers.status = ?", filter.Status)
	}
	switch filter.Event {
	case "cooling":
		query = query.Where("donate_domain_ledgers.status = ? AND donate_domain_ledgers.qualified_at IS NULL AND donate_domain_ledgers.paused_at IS NULL", models.DonateLedgerActive)
	case "qualified":
		query = query.Where("donate_domain_ledgers.status = ? AND donate_domain_ledgers.qualified_at IS NOT NULL AND donate_domain_ledgers.granted_at IS NULL", models.DonateLedgerActive)
	case "granted":
		query = query.Where("donate_domain_ledgers.granted_at IS NOT NULL")
	case "paused":
		query = query.Where("donate_domain_ledgers.status = ? AND (donate_domain_ledgers.paused_at IS NOT NULL OR donate_domain_ledgers.suspended_at IS NOT NULL)", models.DonateLedgerActive)
	case "exited":
		query = query.Where("donate_domain_ledgers.status <> ?", models.DonateLedgerActive)
	}

	activeAfterCond, activeAfterArg := appdb.TimestampAfterExpr(query, "v.expires_at", now.UTC())
	expiredCond, expiredArg := appdb.TimestampAtOrBeforeExpr(query, "v.expires_at", now.UTC())
	switch filter.Violation {
	case "none":
		query = query.Where("NOT EXISTS (SELECT 1 FROM donate_violations v WHERE v.ledger_id = donate_domain_ledgers.id)")
	case "active":
		query = query.Where("EXISTS (SELECT 1 FROM donate_violations v WHERE v.ledger_id = donate_domain_ledgers.id AND v.released_at IS NULL AND "+activeAfterCond+")", activeAfterArg)
	case "released":
		query = query.Where("EXISTS (SELECT 1 FROM donate_violations v WHERE v.ledger_id = donate_domain_ledgers.id AND v.released_at IS NOT NULL)")
	case "expired":
		query = query.Where("EXISTS (SELECT 1 FROM donate_violations v WHERE v.ledger_id = donate_domain_ledgers.id AND v.released_at IS NULL AND "+expiredCond+")", expiredArg)
	case "blocked":
		subCond, subArg := appdb.TimestampAfterExpr(query, "expires_at", now.UTC())
		query = query.Where(
			"donate_domain_ledgers.user_id IN (SELECT user_id FROM donate_violations WHERE released_at IS NULL AND "+subCond+" GROUP BY user_id HAVING COUNT(*) >= ?)",
			subArg, exitLimit,
		)
	}

	if filter.Query != "" {
		like := likeContainsLiteral(strings.ToLower(filter.Query))
		cond := "(LOWER(donate_domain_ledgers.domain) LIKE ?" + likeEscapeClause +
			" OR EXISTS (SELECT 1 FROM users WHERE users.id = donate_domain_ledgers.user_id AND LOWER(users.email) LIKE ?" + likeEscapeClause + ")"
		args := []any{like, like}
		if exactID, ok := parseConsolePositiveInt64(filter.Query); ok {
			cond += " OR donate_domain_ledgers.user_id = ?"
			args = append(args, exactID)
		}
		cond += ")"
		query = query.Where(cond, args...)
	}

	return applyConsoleTimeRange(query, "donate_domain_ledgers.created_at", filter.CreatedFrom, filter.CreatedBefore)
}

func (h *Handler) listAdminDonateLedgers(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	page, err := parseConsolePage(c.Query("page"))
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	perPage, err := parseConsolePerPage(c.Query("per_page"), adminDonateLedgersDatasetSpec)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	filter, err := parseDonateLedgerFilter(donateLedgerFilterInput{
		Status:        c.Query("status"),
		Violation:     c.Query("violation"),
		Event:         c.Query("event"),
		Q:             c.Query("q"),
		CreatedFrom:   c.Query("created_from"),
		CreatedBefore: c.Query("created_before"),
	})
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	sortKey, direction, err := parseConsoleSort(c.Query("sort"), c.Query("direction"), adminDonateLedgersDatasetSpec)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}

	now := h.now().UTC()
	var (
		rows                 []gin.H
		total                int64
		totalPages           int
		effectivePage        int
		summary              map[string]int64
		eligibleUnblockUsers int64
		currentExitLimit     int
	)
	if err := withReadView(h.DB, func(tx *gorm.DB) error {
		settings, sErr := domainpool.LoadSettingsReadOnly(tx)
		if sErr != nil {
			return sErr
		}
		currentExitLimit = settings.ExitLimit
		base := applyDonateLedgerFilter(tx.Model(&models.DonateDomainLedger{}), filter, currentExitLimit, now)

		// 在同一只读快照视图下通过 SQL 聚合与子查询计算跨页 summary（严禁全表拉取进内存或拼接无上限 IN 参数）。
		var agg struct {
			Total         int64
			DistinctUsers int64
			InPool        int64
			Exited        int64
			Cooling       int64
			Granted       int64
		}
		if err := base.Session(&gorm.Session{}).
			Select(
				"COUNT(*) AS total, "+
					"COUNT(DISTINCT donate_domain_ledgers.user_id) AS distinct_users, "+
					"COALESCE(SUM(CASE WHEN donate_domain_ledgers.status = ? THEN 1 ELSE 0 END), 0) AS in_pool, "+
					"COALESCE(SUM(CASE WHEN donate_domain_ledgers.status <> ? THEN 1 ELSE 0 END), 0) AS exited, "+
					"COALESCE(SUM(CASE WHEN donate_domain_ledgers.status = ? AND donate_domain_ledgers.qualified_at IS NULL AND donate_domain_ledgers.paused_at IS NULL THEN 1 ELSE 0 END), 0) AS cooling, "+
					"COALESCE(SUM(CASE WHEN donate_domain_ledgers.granted_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS granted",
				models.DonateLedgerActive,
				models.DonateLedgerActive,
				models.DonateLedgerActive,
			).
			Scan(&agg).Error; err != nil {
			return err
		}
		total = agg.Total

		var eligibleRow struct {
			Total int64
		}
		vCond, vArg := appdb.TimestampAfterExpr(tx, "expires_at", now)
		if err := base.Session(&gorm.Session{}).
			Select("COUNT(DISTINCT donate_domain_ledgers.user_id) AS total").
			Where(
				"donate_domain_ledgers.user_id IN (SELECT user_id FROM donate_violations WHERE released_at IS NULL AND "+vCond+" GROUP BY user_id HAVING COUNT(*) >= ?)",
				vArg, currentExitLimit,
			).
			Scan(&eligibleRow).Error; err != nil {
			return err
		}
		eligibleUnblockUsers = eligibleRow.Total

		var activeViolations int64
		if total > 0 {
			afterCond, afterArg := appdb.TimestampAfterExpr(tx, "donate_violations.expires_at", now)
			matchedIDSubquery := base.Session(&gorm.Session{}).Select("donate_domain_ledgers.id")
			if err := tx.Model(&models.DonateViolation{}).
				Where("donate_violations.released_at IS NULL AND "+afterCond+" AND donate_violations.ledger_id IN (?)", afterArg, matchedIDSubquery).
				Count(&activeViolations).Error; err != nil {
				return err
			}
		}
		summary = map[string]int64{
			"total":                  total,
			"distinct_users":         agg.DistinctUsers,
			"eligible_unblock_users": eligibleUnblockUsers,
			"in_pool":                agg.InPool,
			"exited":                 agg.Exited,
			"cooling":                agg.Cooling,
			"granted":                agg.Granted,
			"active_violations":      activeViolations,
		}

		totalPages = pageCount(total, perPage)
		effectivePage = page
		if effectivePage > totalPages {
			effectivePage = totalPages
		}

		dirSQL := "DESC"
		if direction == "asc" {
			dirSQL = "ASC"
		}
		var orderSQL string
		switch sortKey {
		case "id":
			orderSQL = "donate_domain_ledgers.id " + dirSQL
		case "domain":
			orderSQL = "LOWER(donate_domain_ledgers.domain) " + dirSQL + ", donate_domain_ledgers.id " + dirSQL
		case "user_id":
			orderSQL = "donate_domain_ledgers.user_id " + dirSQL + ", donate_domain_ledgers.id " + dirSQL
		case "reward_cents":
			orderSQL = "donate_domain_ledgers.reward_cents " + dirSQL + ", donate_domain_ledgers.id " + dirSQL
		case "exited_at":
			col := consoleTimestampOrderExpr(tx, "donate_domain_ledgers.exited_at")
			orderSQL = "CASE WHEN donate_domain_ledgers.exited_at IS NULL THEN 1 ELSE 0 END ASC, " + col + " " + dirSQL + ", donate_domain_ledgers.id " + dirSQL
		default:
			orderSQL = consoleTimestampOrderExpr(tx, "donate_domain_ledgers.created_at") + " " + dirSQL + ", donate_domain_ledgers.id " + dirSQL
		}

		var items []models.DonateDomainLedger
		if err := base.Session(&gorm.Session{}).
			Order(orderSQL).
			Offset((effectivePage - 1) * perPage).
			Limit(perPage).
			Find(&items).Error; err != nil {
			return err
		}

		ids := make([]uint, 0, len(items))
		pageUserIDs := make([]uint, 0, len(items))
		seenPageUser := make(map[uint]struct{}, len(items))
		for _, item := range items {
			ids = append(ids, item.ID)
			if _, ok := seenPageUser[item.UserID]; !ok {
				seenPageUser[item.UserID] = struct{}{}
				pageUserIDs = append(pageUserIDs, item.UserID)
			}
		}

		var violations []models.DonateViolation
		if len(ids) > 0 {
			if err := tx.Where("ledger_id IN ?", ids).Find(&violations).Error; err != nil {
				return err
			}
		}
		byLedger := make(map[uint]models.DonateViolation, len(violations))
		for _, v := range violations {
			byLedger[v.LedgerID] = v
		}

		userEmails := make(map[uint]string, len(pageUserIDs))
		if len(pageUserIDs) > 0 {
			var users []models.User
			if err := tx.Select("id", "email").Where("id IN ?", pageUserIDs).Find(&users).Error; err != nil {
				return err
			}
			for _, u := range users {
				userEmails[u.ID] = u.Email
			}
		}
		activeByUser, err := domainpool.ActiveViolationCountsByUser(tx, pageUserIDs, now)
		if err != nil {
			return err
		}

		rows = make([]gin.H, 0, len(items))
		for _, l := range items {
			item := ledgerDTO(l)
			activeCount := activeByUser[l.UserID]
			item["user_id"] = l.UserID
			item["user_email"] = userEmails[l.UserID]
			item["active_violation_count"] = activeCount
			item["user_blocked"] = activeCount >= int64(currentExitLimit)
			item["exit_limit"] = currentExitLimit
			if v, ok := byLedger[l.ID]; ok {
				item["violation"] = gin.H{
					"reason":      v.Reason,
					"expires_at":  v.ExpiresAt,
					"released_at": v.ReleasedAt,
					"released_by": v.ReleasedBy,
				}
			}
			rows = append(rows, item)
		}
		return nil
	}); err != nil {
		writeDonateError(c, err)
		return
	}

	ok(c, gin.H{
		"items":           rows,
		"page":            effectivePage,
		"per_page":        perPage,
		"total":           total,
		"total_pages":     totalPages,
		"summary":         summary,
		"eligible_counts": gin.H{"unblock_users": eligibleUnblockUsers},
		"exit_limit":      currentExitLimit,
	})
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
	now := h.now().UTC()
	var outcome domainpool.UnblockOutcome
	err = h.DB.Transaction(func(tx *gorm.DB) error {
		if err := tx.Select("id").First(&models.User{}, id).Error; err != nil {
			return err
		}
		var unblockErr error
		outcome, unblockErr = domainpool.ReleaseViolationsIfBlocked(tx, uint(id), admin.ID, now)
		return unblockErr
	})
	if err != nil {
		writeDonateError(c, err)
		return
	}
	h.audit(
		"donate.unblock",
		actor(c),
		strconv.FormatUint(id, 10),
		fmt.Sprintf("mode=single released=%d active_before=%d exit_limit=%d", outcome.Released, outcome.ActiveBefore, outcome.ExitLimit),
	)
	ok(c, gin.H{
		"unblocked":           true,
		"user_id":             uint(id),
		"released_violations": outcome.Released,
		"exit_limit":          outcome.ExitLimit,
	})
}

type donateUnblockPreviewRequest struct {
	ScopeMode string                   `json:"scope_mode"`
	LedgerIDs []uint                   `json:"ledger_ids,omitempty"`
	Filters   *donateLedgerFilterInput `json:"filters,omitempty"`
}

type donateUnblockTokenClaims struct {
	ActorID             uint                     `json:"actor_id"`
	AuthzRevision       int64                    `json:"authz_revision"`
	ScopeMode           string                   `json:"scope_mode"`
	LedgerIDs           []uint                   `json:"ledger_ids,omitempty"`
	Filters             *donateLedgerFilterInput `json:"filters,omitempty"`
	EligibleUserIDs     []uint                   `json:"eligible_user_ids"`
	EligibleUserIDsHash string                   `json:"eligible_user_ids_hash"`
	ExitLimit           int                      `json:"exit_limit"`
	Exp                 int64                    `json:"exp"`
}

// donateUnblockHMACKey 优先使用 SessionSecret，其次 SecretEncryptionKey；
// 若均未配置（如单实例测试环境），在 Handler 实例内使用 crypto/rand 惰性生成 32 字节不可预测密钥，
// 彻底杜绝任何源码硬编码弱密钥，同时保证未配置密钥的单实例预览→执行闭环可用且重启后旧令牌自动失效。
func (h *Handler) donateUnblockHMACKey() ([]byte, error) {
	seed := strings.TrimSpace(h.Config.SessionSecret)
	if seed == "" {
		seed = strings.TrimSpace(h.Config.SecretEncryptionKey)
	}
	if seed != "" {
		sum := sha256.Sum256([]byte("jovemail:donate-unblock-preview:v1:" + seed))
		return sum[:], nil
	}
	h.donateUnblockKeyMu.Lock()
	defer h.donateUnblockKeyMu.Unlock()
	if len(h.donateUnblockRandKey) == 0 {
		buf := make([]byte, 32)
		if _, err := rand.Read(buf); err != nil {
			return nil, fmt.Errorf("generate donate unblock preview key: %w", err)
		}
		h.donateUnblockRandKey = buf
	}
	out := make([]byte, len(h.donateUnblockRandKey))
	copy(out, h.donateUnblockRandKey)
	return out, nil
}

// consumeDonateUnblockToken 以令牌摘要登记一次性消费状态并按 TTL 清理过期记录，防止 10 分钟内重放同一令牌。
func (h *Handler) consumeDonateUnblockToken(token string, exp int64, now time.Time) bool {
	digestArr := sha256.Sum256([]byte(strings.TrimSpace(token)))
	digest := hex.EncodeToString(digestArr[:])
	expiresAt := time.Unix(exp, 0).UTC().Add(time.Minute)

	h.donateUnblockUsedMu.Lock()
	defer h.donateUnblockUsedMu.Unlock()
	if h.donateUnblockUsed == nil {
		h.donateUnblockUsed = make(map[string]time.Time)
	}
	for k, until := range h.donateUnblockUsed {
		if !until.After(now) {
			delete(h.donateUnblockUsed, k)
		}
	}
	if _, used := h.donateUnblockUsed[digest]; used {
		return false
	}
	h.donateUnblockUsed[digest] = expiresAt
	return true
}

func hashSortedUintIDs(ids []uint) string {
	parts := make([]string, len(ids))
	for i, id := range ids {
		parts[i] = strconv.FormatUint(uint64(id), 10)
	}
	sum := sha256.Sum256([]byte(strings.Join(parts, ",")))
	return hex.EncodeToString(sum[:])
}

func (h *Handler) signDonateUnblockToken(claims donateUnblockTokenClaims) (string, error) {
	key, err := h.donateUnblockHMACKey()
	if err != nil {
		return "", err
	}
	raw, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}
	payload := base64.RawURLEncoding.EncodeToString(raw)
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte(payload))
	sig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return payload + "." + sig, nil
}

func (h *Handler) verifyDonateUnblockToken(token string) (donateUnblockTokenClaims, error) {
	var claims donateUnblockTokenClaims
	payload, sig, ok := strings.Cut(strings.TrimSpace(token), ".")
	if !ok || payload == "" || sig == "" {
		return claims, errors.New("invalid preview_token format")
	}
	key, err := h.donateUnblockHMACKey()
	if err != nil {
		return claims, errors.New("preview_token verification unavailable")
	}
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte(payload))
	expected := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	if !hmac.Equal([]byte(sig), []byte(expected)) {
		return claims, errors.New("invalid preview_token signature")
	}
	raw, err := base64.RawURLEncoding.DecodeString(payload)
	if err != nil {
		return claims, errors.New("invalid preview_token encoding")
	}
	if err := json.Unmarshal(raw, &claims); err != nil {
		return claims, errors.New("invalid preview_token payload")
	}
	if hashSortedUintIDs(claims.EligibleUserIDs) != claims.EligibleUserIDsHash {
		return claims, errors.New("preview_token target hash mismatch")
	}
	return claims, nil
}

type donateUnblockScopeResolution struct {
	MatchedLedgerCount  int64
	DistinctUserIDs     []uint
	EligibleUserIDs     []uint
	IneligibleUserCount int64
	ExitLimit           int
}

func resolveDonateUnblockScope(
	tx *gorm.DB,
	scopeMode string,
	ledgerIDs []uint,
	filter parsedDonateLedgerFilter,
	now time.Time,
) (donateUnblockScopeResolution, error) {
	settings, err := domainpool.LoadSettingsReadOnly(tx)
	if err != nil {
		return donateUnblockScopeResolution{}, err
	}
	exitLimit := settings.ExitLimit

	var scopeQuery *gorm.DB
	switch scopeMode {
	case ConsoleScopeModeSelected:
		scopeQuery = tx.Model(&models.DonateDomainLedger{}).Where("donate_domain_ledgers.id IN ?", ledgerIDs)
	case ConsoleScopeModeMatching:
		scopeQuery = applyDonateLedgerFilter(tx.Model(&models.DonateDomainLedger{}), filter, exitLimit, now)
	default:
		return donateUnblockScopeResolution{}, errors.New("scope_mode must be selected or matching")
	}

	var matchedLedgerCount int64
	if err := scopeQuery.Session(&gorm.Session{}).Count(&matchedLedgerCount).Error; err != nil {
		return donateUnblockScopeResolution{}, err
	}

	var distinctIDs []uint
	if matchedLedgerCount > 0 {
		if err := scopeQuery.Session(&gorm.Session{}).
			Distinct("donate_domain_ledgers.user_id").
			Order("donate_domain_ledgers.user_id ASC").
			Pluck("donate_domain_ledgers.user_id", &distinctIDs).Error; err != nil {
			return donateUnblockScopeResolution{}, err
		}
	}
	slices.Sort(distinctIDs)

	activeByUser, err := domainpool.ActiveViolationCountsByUser(tx, distinctIDs, now)
	if err != nil {
		return donateUnblockScopeResolution{}, err
	}
	eligible := make([]uint, 0, len(distinctIDs))
	var ineligible int64
	for _, uid := range distinctIDs {
		if activeByUser[uid] >= int64(exitLimit) {
			eligible = append(eligible, uid)
		} else {
			ineligible++
		}
	}
	return donateUnblockScopeResolution{
		MatchedLedgerCount:  matchedLedgerCount,
		DistinctUserIDs:     distinctIDs,
		EligibleUserIDs:     eligible,
		IneligibleUserCount: ineligible,
		ExitLimit:           exitLimit,
	}, nil
}

// POST /api/admin/donate-rewards/unblock-preview — 按当前阈值去重预演批量解封范围并签发防扩大预览令牌。
func (h *Handler) previewAdminDonateUnblock(c *gin.Context) {
	admin, allowed := h.requireAdminSession(c)
	if !allowed {
		return
	}
	var req donateUnblockPreviewRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	mode := strings.ToLower(strings.TrimSpace(req.ScopeMode))
	var (
		selectedIDs   []uint
		parsedFilter  parsedDonateLedgerFilter
		canonicalFilt *donateLedgerFilterInput
	)
	switch mode {
	case ConsoleScopeModeSelected:
		if req.Filters != nil {
			fail(c, http.StatusBadRequest, "selected scope must not include filters")
			return
		}
		if len(req.LedgerIDs) == 0 || len(req.LedgerIDs) > donateUnblockMaxSelected {
			fail(c, http.StatusBadRequest, fmt.Sprintf("ledger_ids must contain between 1 and %d items", donateUnblockMaxSelected))
			return
		}
		seen := make(map[uint]struct{}, len(req.LedgerIDs))
		selectedIDs = make([]uint, 0, len(req.LedgerIDs))
		for _, id := range req.LedgerIDs {
			if id == 0 {
				fail(c, http.StatusBadRequest, "ledger_ids must contain positive integers")
				return
			}
			if _, dup := seen[id]; dup {
				continue
			}
			seen[id] = struct{}{}
			selectedIDs = append(selectedIDs, id)
		}
		slices.Sort(selectedIDs)
	case ConsoleScopeModeMatching:
		if len(req.LedgerIDs) > 0 {
			fail(c, http.StatusBadRequest, "matching scope must not include ledger_ids")
			return
		}
		if req.Filters == nil {
			fail(c, http.StatusBadRequest, "matching scope requires explicit filters")
			return
		}
		var err error
		parsedFilter, err = parseDonateLedgerFilter(*req.Filters)
		if err != nil {
			fail(c, http.StatusBadRequest, err.Error())
			return
		}
		cf := parsedFilter.canonicalInput()
		canonicalFilt = &cf
	default:
		fail(c, http.StatusBadRequest, "scope_mode must be selected or matching")
		return
	}

	now := h.now().UTC()
	var resolved donateUnblockScopeResolution
	if err := withReadView(h.DB, func(tx *gorm.DB) error {
		var err error
		resolved, err = resolveDonateUnblockScope(tx, mode, selectedIDs, parsedFilter, now)
		return err
	}); err != nil {
		writeDonateError(c, err)
		return
	}

	expiresAt := now.Add(donateUnblockPreviewTTL)
	claims := donateUnblockTokenClaims{
		ActorID:             admin.ID,
		AuthzRevision:       admin.AuthzRevision,
		ScopeMode:           mode,
		LedgerIDs:           selectedIDs,
		Filters:             canonicalFilt,
		EligibleUserIDs:     resolved.EligibleUserIDs,
		EligibleUserIDsHash: hashSortedUintIDs(resolved.EligibleUserIDs),
		ExitLimit:           resolved.ExitLimit,
		Exp:                 expiresAt.Unix(),
	}
	token, err := h.signDonateUnblockToken(claims)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	ok(c, gin.H{
		"scope_mode":            mode,
		"matched_ledger_count":  resolved.MatchedLedgerCount,
		"distinct_user_count":   int64(len(resolved.DistinctUserIDs)),
		"eligible_user_count":   int64(len(resolved.EligibleUserIDs)),
		"ineligible_user_count": resolved.IneligibleUserCount,
		"exit_limit":            resolved.ExitLimit,
		"preview_token":         token,
		"expires_at":            expiresAt.Format(time.RFC3339),
	})
}

type donateUnblockExecuteRequest struct {
	PreviewToken string `json:"preview_token"`
}

// POST /api/admin/donate-rewards/unblock — 校验预览令牌、防止确认期间目标扩大，并对去重达标用户逐人解封一次。
func (h *Handler) executeAdminDonateUnblock(c *gin.Context) {
	admin, allowed := h.requireAdminSession(c)
	if !allowed {
		return
	}
	var req donateUnblockExecuteRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if strings.TrimSpace(req.PreviewToken) == "" {
		fail(c, http.StatusBadRequest, "preview_token is required")
		return
	}
	claims, err := h.verifyDonateUnblockToken(req.PreviewToken)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	now := h.now().UTC()
	if now.Unix() > claims.Exp {
		fail(c, http.StatusConflict, "preview expired; please preview again")
		return
	}
	if claims.ActorID != admin.ID {
		fail(c, http.StatusConflict, "preview_token belongs to another operator; please preview again")
		return
	}
	if claims.AuthzRevision != admin.AuthzRevision {
		fail(c, http.StatusConflict, "operator permissions changed; please preview again")
		return
	}
	if len(claims.EligibleUserIDs) == 0 {
		fail(c, http.StatusConflict, "no eligible blocked users to unblock")
		return
	}

	var parsedFilter parsedDonateLedgerFilter
	if claims.ScopeMode == ConsoleScopeModeMatching {
		if claims.Filters == nil {
			fail(c, http.StatusBadRequest, "invalid preview_token filters")
			return
		}
		parsedFilter, err = parseDonateLedgerFilter(*claims.Filters)
		if err != nil {
			fail(c, http.StatusBadRequest, err.Error())
			return
		}
	}

	// 核验当前生效 exit_limit 未变更，且重新解析同一范围后不存在任何预览确认集合之外的新目标用户（严禁静默扩大目标）。
	var recheck donateUnblockScopeResolution
	if err := withReadView(h.DB, func(tx *gorm.DB) error {
		var rErr error
		recheck, rErr = resolveDonateUnblockScope(tx, claims.ScopeMode, claims.LedgerIDs, parsedFilter, now)
		return rErr
	}); err != nil {
		writeDonateError(c, err)
		return
	}
	if recheck.ExitLimit != claims.ExitLimit {
		fail(c, http.StatusConflict, "donation exit_limit changed since preview; please preview again")
		return
	}
	approvedSet := make(map[uint]struct{}, len(claims.EligibleUserIDs))
	for _, uid := range claims.EligibleUserIDs {
		approvedSet[uid] = struct{}{}
	}
	for _, uid := range recheck.EligibleUserIDs {
		if _, approved := approvedSet[uid]; !approved {
			fail(c, http.StatusConflict, "target scope expanded since preview; please preview again")
			return
		}
	}

	// 一次性消费 preview_token，防止 10 分钟 TTL 内重复/并发重放同一预览令牌。
	if !h.consumeDonateUnblockToken(req.PreviewToken, claims.Exp, now) {
		fail(c, http.StatusConflict, "preview_token already used; please preview again")
		return
	}

	// 对预览确认的去重用户集合按升序逐人执行解封；
	// 事务内再次核验 exit_limit 防止 TOCTOU 漂移；确认期间已不再达标者跳过且保留其有效违规。
	var (
		succeededUsers     int64
		skippedUsers       int64
		failedUsers        int64
		releasedViolations int64
	)
	for _, uid := range claims.EligibleUserIDs {
		var outcome domainpool.UnblockOutcome
		txErr := h.DB.Transaction(func(tx *gorm.DB) error {
			var u models.User
			if err := tx.Select("id").First(&u, uid).Error; err != nil {
				return err
			}
			var uErr error
			outcome, uErr = domainpool.ReleaseViolationsIfBlockedWithExpectedLimit(tx, uid, admin.ID, claims.ExitLimit, now)
			return uErr
		})
		switch {
		case txErr == nil:
			succeededUsers++
			releasedViolations += outcome.Released
		case errors.Is(txErr, domainpool.ErrExitLimitChanged):
			h.audit(
				"donate.unblock.bulk",
				actor(c),
				"scope="+claims.ScopeMode,
				fmt.Sprintf(
					"aborted=exit_limit_changed eligible=%d succeeded=%d skipped=%d failed=%d released=%d expected_exit_limit=%d",
					len(claims.EligibleUserIDs),
					succeededUsers,
					skippedUsers,
					failedUsers,
					releasedViolations,
					claims.ExitLimit,
				),
			)
			fail(c, http.StatusConflict, "donation exit_limit changed since preview; please preview again")
			return
		case errors.Is(txErr, domainpool.ErrDonateNotBlocked), errors.Is(txErr, gorm.ErrRecordNotFound):
			skippedUsers++
		default:
			failedUsers++
		}
	}

	h.audit(
		"donate.unblock.bulk",
		actor(c),
		"scope="+claims.ScopeMode,
		fmt.Sprintf(
			"eligible=%d succeeded=%d skipped=%d failed=%d released=%d exit_limit=%d",
			len(claims.EligibleUserIDs),
			succeededUsers,
			skippedUsers,
			failedUsers,
			releasedViolations,
			claims.ExitLimit,
		),
	)
	ok(c, gin.H{
		"succeeded_users":     succeededUsers,
		"skipped_users":       skippedUsers,
		"failed_users":        failedUsers,
		"released_violations": releasedViolations,
		"exit_limit":          claims.ExitLimit,
	})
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
