package httpapi

import (
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	domaindb "jovemail/internal/domain"
	"jovemail/internal/domainpool"
	"jovemail/internal/jobs"
	"jovemail/internal/models"
	"jovemail/internal/quota"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

// domainBatchMaxItems 是域名批量申请接口的单次上限。与 models.RemoteBatchMaxItems 数值相同，
// 但域名批量（首方平面）与远程连接批量（远程平面）是两个独立资源域，刻意不复用同一常量，
// 避免未来各自调整上限时互相牵连。
const domainBatchMaxItems = 50

func (h *Handler) requestDomain(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var input struct {
		Domain          string `json:"domain"`
		Mode            string `json:"mode"`
		WildcardEnabled *bool  `json:"wildcard_enabled"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	mode := input.Mode
	if mode != models.DomainModePublic && mode != models.DomainModePrivate {
		mode = models.DomainModePrivate
	}
	wildcard := true
	if input.WildcardEnabled != nil {
		wildcard = *input.WildcardEnabled
	}
	if !h.domainQuotaAllowsNew(c, user, domaindb.NormalizeDomain(input.Domain)) {
		return
	}
	d, dns, err := h.upsertDomain(input.Domain, mode, wildcard, &user.ID, user.Email)
	if err != nil {
		if errors.Is(err, domaindb.ErrVerificationToken) {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	created(c, gin.H{"domain": domainWithCount(h.DB, *d), "dns": dns})
}

func (h *Handler) batchRequestDomain(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var input struct {
		Domains []struct {
			Raw      string `json:"raw"`
			Domain   string `json:"domain"`
			Wildcard bool   `json:"wildcard"`
		} `json:"domains"`
		Mode string `json:"mode"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	mode := input.Mode
	if mode != models.DomainModePublic && mode != models.DomainModePrivate {
		mode = models.DomainModePrivate
	}
	if len(input.Domains) > domainBatchMaxItems {
		fail(c, http.StatusBadRequest, fmt.Sprintf("domains 数组超过批量上限 %d 项", domainBatchMaxItems))
		return
	}
	type batchDomainItemResult struct {
		Raw          string                    `json:"raw"`
		Domain       string                    `json:"domain"`
		Status       string                    `json:"status"`
		DomainRecord *domainDTO                `json:"domain_record,omitempty"`
		DNS          *domaindb.DNSInstructions `json:"dns,omitempty"`
		Error        string                    `json:"error,omitempty"`
	}
	// 批量内的额度口径：预解析一次剩余量，随本批次新建递减；重复申请自己
	// 名下域名的条目是更新语义，不占额度。
	domainLimit, domainRemaining := int64(0), int64(-1)
	if !quota.IsRoot(user) {
		eff, err := quota.ResolveDimension(h.DB, user.ID, quota.DimDomains)
		if err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		domainLimit, domainRemaining = eff.Limit, eff.Remaining
	}
	claimedInBatch := int64(0)
	results := make([]batchDomainItemResult, 0, len(input.Domains))
	for _, item := range input.Domains {
		raw := strings.TrimSpace(item.Raw)
		candidate := strings.TrimSpace(item.Domain)
		if candidate == "" {
			candidate = raw
		}
		domainName := domaindb.NormalizeDomain(candidate)
		wildcard := item.Wildcard || domainWantsWildcard(raw) || domainWantsWildcard(candidate)
		result := batchDomainItemResult{
			Raw:    raw,
			Domain: domainName,
		}
		if domainName == "" || !strings.Contains(domainName, ".") {
			result.Status = "invalid"
			result.Error = "valid domain required"
			results = append(results, result)
			continue
		}
		var existing models.Domain
		lookupErr := h.DB.Where("domain = ?", domainName).First(&existing).Error
		if lookupErr != nil && !errors.Is(lookupErr, gorm.ErrRecordNotFound) {
			result.Status = "error"
			result.Error = lookupErr.Error()
			results = append(results, result)
			continue
		}
		if lookupErr == nil && existing.OwnerID != nil && *existing.OwnerID != user.ID {
			result.Status = "owned_by_other"
			result.Error = "domain is already owned by another user"
			results = append(results, result)
			continue
		}
		wouldCreateRow := lookupErr != nil || existing.OwnerID == nil
		if domainLimit > 0 && wouldCreateRow && claimedInBatch >= domainRemaining {
			result.Status = "error"
			result.Error = "域名数量已达当前套餐上限"
			results = append(results, result)
			continue
		}
		d, dns, err := h.upsertDomain(domainName, mode, wildcard, &user.ID, user.Email)
		if err != nil {
			result.Status = "error"
			result.Error = err.Error()
			results = append(results, result)
			continue
		}
		if wouldCreateRow {
			claimedInBatch++
		}
		status := "created"
		if lookupErr == nil {
			status = "already_exists"
		}
		dto := domainWithCount(h.DB, *d)
		result.Status = status
		result.DomainRecord = &dto
		result.DNS = &dns
		results = append(results, result)
		h.scheduleDomainMXAutoRetry(*d)
	}
	created(c, gin.H{"results": results})
}

func (h *Handler) scheduleDomainMXAutoRetry(d models.Domain) {
	if !d.IsWaitingVerification() {
		return
	}
	if d.FirstVerifiedAt != nil || d.PendingDeleteAt == nil {
		return
	}
	now := time.Now()
	until := *d.PendingDeleteAt
	if !until.After(now) {
		return
	}
	if err := h.DB.Model(&models.Domain{}).Where("id = ? AND active = ?", d.ID, true).Updates(map[string]interface{}{
		"mx_auto_retry_enabled":    true,
		"mx_auto_retry_started_at": now,
		"mx_auto_retry_until":      until,
		"mx_auto_retry_next_at":    now,
		"mx_auto_retry_last_at":    nil,
		"mx_auto_retry_count":      0,
	}).Error; err != nil {
		return
	}
}

func (h *Handler) checkMX(c *gin.Context) {
	if _, loggedIn := h.requireLogin(c); !loggedIn {
		return
	}
	var input struct {
		Domain string `json:"domain"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	var d models.Domain
	if err := h.DB.Where("domain = ?", domaindb.NormalizeDomain(input.Domain)).First(&d).Error; err != nil {
		fail(c, http.StatusNotFound, "domain not found")
		return
	}
	if !h.canManageDomain(c, d) {
		fail(c, http.StatusForbidden, "domain access denied")
		return
	}
	h.checkDomainMX(c, d)
}

func (h *Handler) checkDomainMX(c *gin.Context, d models.Domain) {
	if domainpool.IsDonation(d) {
		job := h.DomainHealth
		if job == nil {
			job = jobs.NewDomainHealthJob(h.DB, h.DNSChecker, h.Hub)
		}
		result, err := job.CheckDonationMX(c.Request.Context(), d)
		if err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		ok(c, result)
		return
	}

	// 普通验证仍即时生效。查询和写回都限定在原登记，避免探测期间入池后覆盖巡检结果。
	checker := h.DNSChecker
	checker.DB = h.DB.Where("id = ? AND pool_membership = ? AND pool_origin = ?", d.ID, d.PoolMembership, d.PoolOrigin).Session(&gorm.Session{})
	result, err := checker.Check(c.Request.Context(), d.Domain)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	ok(c, result)
}

func (h *Handler) listDomains(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var domains []models.Domain
	query := h.DB.Model(&models.Domain{}).Where("owner_id = ?", user.ID).Order("domain asc")
	if err := query.Find(&domains).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, webDomainsWithCounts(h.DB, domains))
}

type availableDomainsResponse struct {
	Domains                 []string             `json:"domains"`
	PublicDomains           []availableDomainDTO `json:"public_domains"`
	PrivateDomains          []availableDomainDTO `json:"private_domains"`
	PublicUnavailableReason string               `json:"public_unavailable_reason,omitempty"`
}

func (h *Handler) availableDomains(c *gin.Context) {
	actor, allowed := h.requireActor(c)
	if !allowed {
		return
	}
	var publicDomains []models.Domain
	if err := publicMailboxCapableDomainQuery(actor.delegatedDomains(h.DB).Order("domain asc")).Find(&publicDomains).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	publicDomains, publicUnavailableReason, err := h.filterAvailablePublicDomains(publicDomains, actor)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	legacyPublicDomains := rootReadyDomains(publicDomains)
	ownerID, hasOwner := actor.ownerID()
	if !hasOwner {
		ok(c, availableDomainsResponse{
			Domains:                 domainNames(legacyPublicDomains),
			PublicDomains:           availableDomainDTOsWithCountsOrEmpty(h.DB, publicDomains),
			PrivateDomains:          []availableDomainDTO{},
			PublicUnavailableReason: publicUnavailableReason,
		})
		return
	}
	privateQuery := privateMailboxCapableDomainQuery(actor.delegatedDomains(h.DB).Order("domain asc")).Where("owner_id = ?", ownerID)
	var privateDomains []models.Domain
	if err := privateQuery.Find(&privateDomains).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	var keepPrivate []models.Domain
	if err := ownerKeepPrivatePublicDomainQuery(actor.delegatedDomains(h.DB).Order("domain asc"), ownerID).Find(&keepPrivate).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	privateDomains = append(privateDomains, keepPrivate...)
	ok(c, availableDomainsResponse{
		Domains:                 domainNames(legacyPublicDomains),
		PublicDomains:           availableDomainDTOsWithCountsOrEmpty(h.DB, publicDomains),
		PrivateDomains:          availableDomainDTOsWithCountsOrEmpty(h.DB, privateDomains),
		PublicUnavailableReason: publicUnavailableReason,
	})
}

func (h *Handler) getDomain(c *gin.Context) {
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil || id == 0 {
		fail(c, http.StatusNotFound, "domain not found")
		return
	}
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	actor := &requestActor{User: user}
	var d models.Domain
	if err := h.DB.First(&d, "id = ?", id).Error; err != nil {
		fail(c, http.StatusNotFound, "domain not found")
		return
	}
	if !h.canViewDomain(actor, d) {
		fail(c, http.StatusForbidden, "domain access denied")
		return
	}
	ok(c, domainWithCount(h.DB, d))
}

func (h *Handler) patchDomain(c *gin.Context) {
	if _, loggedIn := h.requireLogin(c); !loggedIn {
		return
	}
	var d models.Domain
	if err := h.DB.First(&d, "id = ?", c.Param("id")).Error; err != nil {
		fail(c, http.StatusNotFound, "domain not found")
		return
	}
	if !h.canManageDomain(c, d) {
		fail(c, http.StatusForbidden, "domain access denied")
		return
	}
	var input domainPatchInput
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if domainInSupply(d) && input.Mode == models.DomainModePrivate {
		fail(c, http.StatusBadRequest, "leave the site domain pool before switching to private")
		return
	}
	applyDomainPatch(&d, input, false)
	if err := h.DB.Save(&d).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.audit("domain.patch", actor(c), d.Domain, "")
	ok(c, d)
}

func (h *Handler) setDomainMXAutoRetry(c *gin.Context) {
	var d models.Domain
	if err := h.DB.First(&d, "id = ?", c.Param("id")).Error; err != nil {
		fail(c, http.StatusNotFound, "domain not found")
		return
	}
	if !h.canManageDomain(c, d) {
		fail(c, http.StatusForbidden, "domain access denied")
		return
	}
	var input struct {
		Enabled bool `json:"enabled"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	now := time.Now()
	if input.Enabled {
		if d.HasMailboxCapability() {
			fail(c, http.StatusBadRequest, "domain is already verified")
			return
		}
		var until time.Time
		if d.FirstVerifiedAt == nil {
			if d.PendingDeleteAt == nil {
				pendingDeleteAt := now.Add(models.PendingDomainTTL)
				d.PendingDeleteAt = &pendingDeleteAt
			}
			until = *d.PendingDeleteAt
		} else {
			until = now.Add(models.PendingDomainTTL)
		}
		if !until.After(now) {
			d.MXAutoRetryEnabled = false
			d.MXAutoRetryNextAt = nil
			d.LastHealthStatus = "unhealthy"
			d.LastUnhealthyAt = &now
			d.LastCheckMessage = "verification window has expired; domain was retained for safety"
			if err := h.DB.Save(&d).Error; err != nil {
				fail(c, http.StatusInternalServerError, err.Error())
				return
			}
			ok(c, domainWithCount(h.DB, d))
			return
		}
		next := now.Add(10 * time.Minute)
		if next.After(until) {
			next = until
		}
		d.MXAutoRetryEnabled = true
		d.MXAutoRetryStartedAt = &now
		d.MXAutoRetryUntil = &until
		d.MXAutoRetryNextAt = &next
		d.MXAutoRetryLastAt = nil
		d.MXAutoRetryCount = 0
		d.LastCheckMessage = "已开启后台等待验证，系统会每 10 分钟自动检测一次，最多等待 2 小时"
	} else {
		d.MXAutoRetryEnabled = false
		d.MXAutoRetryNextAt = nil
		d.LastCheckMessage = "已停止后台等待验证"
	}
	if err := h.DB.Save(&d).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, domainWithCount(h.DB, d))
}

func (h *Handler) deleteDomain(c *gin.Context) {
	if _, loggedIn := h.requireLogin(c); !loggedIn {
		return
	}
	var d models.Domain
	if err := h.DB.First(&d, "id = ?", c.Param("id")).Error; err != nil {
		fail(c, http.StatusNotFound, "domain not found")
		return
	}
	if !h.canManageDomain(c, d) || !d.IsWaitingVerification() {
		fail(c, http.StatusForbidden, "domain access denied")
		return
	}
	if err := h.deleteDomainWithDependents(d, currentUser(c).ID); err != nil {
		if errors.Is(err, errProtectedDomain) {
			fail(c, http.StatusConflict, errProtectedDomain.Error())
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.audit("domain.delete", actor(c), d.Domain, "")
	ok(c, gin.H{"deleted": true})
}

func (h *Handler) deleteDomainWithDependents(d models.Domain, personalOwner uint) error {
	var blobKeys []string
	if err := h.DB.Transaction(func(tx *gorm.DB) error {
		if err := protectDomainResources(tx, d, personalOwner); err != nil {
			return err
		}
		var mailboxIDs []uint
		if err := tx.Model(&models.Mailbox{}).Where("domain_id = ?", d.ID).Pluck("id", &mailboxIDs).Error; err != nil {
			return err
		}
		if len(mailboxIDs) > 0 {
			mailboxShares := tx.Model(&models.ShareLink{}).Where("resource_type = ? AND mailbox_id IN ?", models.ShareResourceTypeMailbox, mailboxIDs)
			if err := tx.Where("share_link_id IN (?)", mailboxShares.Select("id")).Delete(&models.ShareLinkAccessLog{}).Error; err != nil {
				return err
			}
			if err := tx.Where("resource_type = ? AND mailbox_id IN ?", models.ShareResourceTypeMailbox, mailboxIDs).Delete(&models.ShareLink{}).Error; err != nil {
				return err
			}
		}
		// Domain teardown is first-party only; remote imports may share root_domain labels.
		messageQuery := tx.Model(&models.Message{}).Where(
			"remote_connection_id IS NULL AND (domain_id = ? OR (domain_id IS NULL AND root_domain = ?))",
			d.ID, d.Domain,
		)
		keys, err := collectMessageStorageKeys(tx, messageQuery)
		if err != nil {
			return err
		}
		blobKeys = keys
		if err := deleteDomainMessageDependentsForQuery(tx, messageQuery); err != nil {
			return err
		}
		if err := messageQuery.Unscoped().Delete(&models.Message{}).Error; err != nil {
			return err
		}
		endpoints := tx.Model(&models.WebhookEndpoint{}).Where("domain_id = ?", d.ID)
		if err := tx.Where("endpoint_id IN (?)", endpoints.Select("id")).Delete(&models.WebhookDelivery{}).Error; err != nil {
			return err
		}
		if err := tx.Where("domain_id = ?", d.ID).Delete(&models.WebhookEndpoint{}).Error; err != nil {
			return err
		}
		if err := tx.Where("domain_id = ?", d.ID).Delete(&models.Notification{}).Error; err != nil {
			return err
		}
		if err := tx.Where("domain_id = ?", d.ID).Delete(&models.Mailbox{}).Error; err != nil {
			return err
		}
		return tx.Delete(&d).Error
	}); err != nil {
		return err
	}
	h.bestEffortDeleteMailBlobs(blobKeys)
	return nil
}

func (h *Handler) upsertDomain(rawDomain, mode string, wildcard bool, ownerID *uint, actorName string) (*models.Domain, domaindb.DNSInstructions, error) {
	if domainWantsWildcard(rawDomain) {
		wildcard = true
	}
	domainName := domaindb.NormalizeDomain(rawDomain)
	if domainName == "" || !strings.Contains(domainName, ".") {
		return nil, domaindb.DNSInstructions{}, fmt.Errorf("valid domain required")
	}
	var d models.Domain
	err := h.DB.Where("domain = ?", domainName).First(&d).Error
	now := time.Now()
	isNewDomain := false
	wasActive := false
	if errors.Is(err, gorm.ErrRecordNotFound) {
		verificationToken, err := domaindb.NewVerificationToken()
		if err != nil {
			return nil, domaindb.DNSInstructions{}, err
		}
		isNewDomain = true
		d = models.Domain{
			Domain:            domainName,
			Mode:              mode,
			Active:            true,
			MXVerified:        h.Config.DevMode && strings.HasSuffix(domainName, ".test"),
			WildcardEnabled:   wildcard && h.Config.DevMode && strings.HasSuffix(domainName, ".test"),
			WildcardRequested: wildcard,
			VerificationToken: verificationToken,
			OwnerID:           ownerID,
			PoolMembership:    models.PoolMembershipNone,
		}
		if shouldEnterSitePool(h.DB, ownerID) {
			d.PoolMembership = models.PoolMembershipIn
			d.PoolOrigin = models.PoolOriginSite
		}
	} else if err != nil {
		return nil, domaindb.DNSInstructions{}, err
	} else {
		wasActive = d.Active
		if ownerID != nil && d.OwnerID != nil && *d.OwnerID != *ownerID {
			return nil, domaindb.DNSInstructions{}, fmt.Errorf("domain is already owned by another user")
		}
		if domainInSupply(d) && mode == models.DomainModePrivate && d.Mode != mode {
			return nil, domaindb.DNSInstructions{}, fmt.Errorf("leave the site domain pool before switching to private")
		}
		d.Mode = mode
		d.Active = true
		d.WildcardRequested = wildcard
		if !wildcard {
			d.WildcardEnabled = false
		}
		if ownerID != nil {
			d.OwnerID = ownerID
		}
		if d.VerificationToken == "" {
			verificationToken, err := domaindb.NewVerificationToken()
			if err != nil {
				return nil, domaindb.DNSInstructions{}, err
			}
			d.VerificationToken = verificationToken
		}
		if h.Config.DevMode && strings.HasSuffix(domainName, ".test") {
			d.MXVerified = true
			if wildcard {
				d.WildcardEnabled = true
			}
		}
	}
	applyDomainVerificationLifecycle(&d, now, isNewDomain || !wasActive)
	if d.ID == 0 {
		err = h.DB.Create(&d).Error
		if errors.Is(err, gorm.ErrDuplicatedKey) {
			return nil, domaindb.DNSInstructions{}, fmt.Errorf("domain %s is already registered", domainName)
		}
	} else {
		err = h.DB.Save(&d).Error
	}
	if err != nil {
		return nil, domaindb.DNSInstructions{}, err
	}
	h.audit("domain.request", actorName, d.Domain, mode)
	dns := domaindb.Instructions(d.Domain, h.Config.ExpectedMX)
	return &d, dns, nil
}

func shouldEnterSitePool(db *gorm.DB, ownerID *uint) bool {
	if ownerID == nil {
		return true
	}
	if db == nil {
		return false
	}
	var owner models.User
	if err := db.Select("id", "role", "is_root", "enabled", "admin_permissions").First(&owner, *ownerID).Error; err != nil {
		return false
	}
	return owner.HasAdminPermission(models.AdminDomains)
}
