package httpapi

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/billing"
	"jovemail/internal/db"
	domaindb "jovemail/internal/domain"
	"jovemail/internal/localday"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

const rootReadyDomainSQL = "mode = ? AND active = ? AND mx_verified = ?"

const wildcardReadyDomainSQL = "mode = ? AND active = ? AND wildcard_enabled = ?"

const mailboxCapableDomainSQL = "mode = ? AND active = ? AND (mx_verified = ? OR wildcard_enabled = ?)"

func rootReadyDomainArgs(mode string) []interface{} {
	return []interface{}{mode, true, true}
}

func publicReadyDomainArgs() []interface{} {
	return rootReadyDomainArgs(models.DomainModePublic)
}

func publicReadyDomainQuery(query *gorm.DB) *gorm.DB {
	return query.Where(rootReadyDomainSQL+" AND pool_membership = ?", append(publicReadyDomainArgs(), models.PoolMembershipIn)...)
}

func ownerKeepPrivatePublicDomainQuery(query *gorm.DB, ownerID uint) *gorm.DB {
	args := append([]interface{}{ownerID, models.PoolMembershipNone}, mailboxCapableDomainArgs(models.DomainModePublic)...)
	return query.Where("owner_id = ? AND pool_membership = ? AND "+mailboxCapableDomainSQL, args...)
}

func privateReadyDomainQuery(query *gorm.DB) *gorm.DB {
	return query.Where(rootReadyDomainSQL, rootReadyDomainArgs(models.DomainModePrivate)...)
}

func wildcardReadyDomainArgs(mode string) []interface{} {
	return []interface{}{mode, true, true}
}

func publicWildcardReadyDomainQuery(query *gorm.DB) *gorm.DB {
	return query.Where(wildcardReadyDomainSQL+" AND pool_membership = ?", append(wildcardReadyDomainArgs(models.DomainModePublic), models.PoolMembershipIn)...)
}

func privateWildcardReadyDomainQuery(query *gorm.DB) *gorm.DB {
	return query.Where(wildcardReadyDomainSQL, wildcardReadyDomainArgs(models.DomainModePrivate)...)
}

func mailboxCapableDomainArgs(mode string) []interface{} {
	return []interface{}{mode, true, true, true}
}

func publicMailboxCapableDomainQuery(query *gorm.DB) *gorm.DB {
	return query.Where(mailboxCapableDomainSQL+" AND pool_membership = ?", append(mailboxCapableDomainArgs(models.DomainModePublic), models.PoolMembershipIn)...)
}

func ownerRootReadyPublicDomainQuery(query *gorm.DB, ownerID uint) *gorm.DB {
	args := append([]interface{}{ownerID}, mailboxCapableDomainArgs(models.DomainModePublic)...)
	return query.Where("owner_id = ? AND "+mailboxCapableDomainSQL, args...)
}

func privateMailboxCapableDomainQuery(query *gorm.DB) *gorm.DB {
	return query.Where(mailboxCapableDomainSQL, mailboxCapableDomainArgs(models.DomainModePrivate)...)
}

func visibleDomainsForOwner(query *gorm.DB, ownerID uint) *gorm.DB {
	args := append([]interface{}{ownerID}, mailboxCapableDomainArgs(models.DomainModePublic)...)
	return query.Where("owner_id = ? OR ("+mailboxCapableDomainSQL+")", args...)
}

func (h *Handler) scopeMessages(actor *requestActor) *gorm.DB {
	query := h.DB.Model(&models.Message{})
	if actor == nil {
		return query.Where("1 = 0")
	}
	ownerID, ok := actor.ownerID()
	if !ok {
		return query.Where("1 = 0")
	}
	return h.scopeOwnedMessages(query, ownerID)
}

func (h *Handler) scopeDomains(actor *requestActor) *gorm.DB {
	query := h.DB.Model(&models.Domain{})
	if actor == nil {
		return query.Where("1 = 0")
	}
	ownerID, ok := actor.ownerID()
	if !ok {
		return query.Where("1 = 0")
	}
	return query.Where("owner_id = ?", ownerID)
}

func (h *Handler) scopeAPIKeys(actor *requestActor) *gorm.DB {
	query := h.DB.Model(&models.APIKey{})
	if actor == nil {
		return query.Where("1 = 0")
	}
	ownerID, ok := actor.ownerID()
	if !ok {
		return query.Where("1 = 0")
	}
	return query.Where("owner_id = ?", ownerID)
}

func (h *Handler) scopeAPIUsage(actor *requestActor) *gorm.DB {
	query := h.DB.Model(&models.APIUsageLog{})
	if actor == nil {
		return query.Where("1 = 0")
	}
	if actor.APIKey != nil {
		return query.Where("api_key_id = ?", actor.APIKey.ID)
	}
	ownerID, ok := actor.ownerID()
	if !ok {
		return query.Where("1 = 0")
	}
	return query.Where("user_id = ?", ownerID)
}

type domainPatchInput struct {
	Active          *bool  `json:"active"`
	MXVerified      *bool  `json:"mx_verified"`
	WildcardEnabled *bool  `json:"wildcard_enabled"`
	Mode            string `json:"mode"`
}

func applyDomainPatch(d *models.Domain, input domainPatchInput, allowAdminFields bool) {
	if allowAdminFields && input.Active != nil {
		d.Active = *input.Active
	}
	if allowAdminFields && input.MXVerified != nil {
		d.MXVerified = *input.MXVerified
	}
	if input.WildcardEnabled != nil {
		d.WildcardRequested = *input.WildcardEnabled
		if !*input.WildcardEnabled {
			d.WildcardEnabled = false
		}
	}
	if input.Mode == models.DomainModePublic || input.Mode == models.DomainModePrivate {
		d.Mode = input.Mode
	}
	applyDomainVerificationLifecycle(d, time.Now(), false)
}

func sanitizeSubdomainLabel(value string) string {
	value = strings.ToLower(strings.TrimSpace(value))
	value = strings.Trim(value, ".-")
	if value == "" || strings.Contains(value, ".") {
		return ""
	}
	var builder strings.Builder
	for _, r := range strings.Trim(value, "-") {
		switch {
		case r >= 'a' && r <= 'z':
			builder.WriteRune(r)
		case r >= '0' && r <= '9':
			builder.WriteRune(r)
		case r == '-':
			builder.WriteRune(r)
		}
	}
	label := strings.Trim(builder.String(), "-")
	if len(label) > 63 {
		return ""
	}
	return label
}

func (h *Handler) ensureSubdomainHostAvailable(host string, parent *models.Domain) error {
	return ensureSubdomainHostAvailable(h.DB, host, parent)
}

func ensureSubdomainHostAvailable(db *gorm.DB, host string, parent *models.Domain) error {
	host = domaindb.NormalizeDomain(host)
	if host == "" || parent == nil || strings.EqualFold(host, parent.Domain) {
		return nil
	}
	for _, candidate := range registeredSubdomainBoundaryCandidates(host, parent.Domain) {
		var existing models.Domain
		err := db.Where("domain = ?", candidate).First(&existing).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			continue
		}
		if err != nil {
			return err
		}
		if existing.ID != parent.ID {
			return httpStatusError{Status: http.StatusConflict, Message: "subdomain is already registered as a domain; choose another subdomain"}
		}
	}
	return nil
}

func registeredSubdomainBoundaryCandidates(host, parent string) []string {
	host = domaindb.NormalizeDomain(host)
	parent = domaindb.NormalizeDomain(parent)
	if host == "" || parent == "" || strings.EqualFold(host, parent) || !strings.HasSuffix(host, "."+parent) {
		return nil
	}
	out := []string{host}
	current := host
	for strings.HasSuffix(current, "."+parent) {
		dot := strings.Index(current, ".")
		if dot < 0 {
			break
		}
		current = current[dot+1:]
		if current == parent {
			break
		}
		out = append(out, current)
	}
	return out
}

func (h *Handler) authorizeInbox(c *gin.Context, email string) (domaindb.RecipientParts, *models.Domain, bool) {
	parts, err := domaindb.NormalizeRecipient(email)
	if err != nil {
		fail(c, http.StatusBadRequest, "valid email required")
		return parts, nil, false
	}
	actor, allowed := h.requireActor(c)
	if !allowed {
		return parts, nil, false
	}
	d, err := h.inboxDomainForRead(parts.Recipient)
	if err != nil {
		fail(c, http.StatusNotFound, "domain not found or not verified")
		return parts, nil, false
	}
	allowedOwner, err := h.actorOwnsMessageRecipient(actor, parts.Recipient, d)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return parts, d, false
	}
	if allowedOwner {
		return parts, d, true
	}
	fail(c, http.StatusForbidden, "邮箱访问被拒：需要是邮箱所有者、域名所有者或使用有权限的 API key")
	return parts, d, false
}

func (h *Handler) authorizeInboxForUser(c *gin.Context, email string, user *models.User) (domaindb.RecipientParts, *models.Domain, bool) {
	parts, err := domaindb.NormalizeRecipient(email)
	if err != nil {
		fail(c, http.StatusBadRequest, "valid email required")
		return parts, nil, false
	}
	if user == nil {
		fail(c, http.StatusUnauthorized, "login required")
		return parts, nil, false
	}
	d, err := h.inboxDomainForRead(parts.Recipient)
	if err != nil {
		fail(c, http.StatusNotFound, "domain not found or not verified")
		return parts, nil, false
	}
	allowedOwner, err := h.userOwnsMessageRecipient(user, parts.Recipient, d)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return parts, d, false
	}
	if allowedOwner {
		return parts, d, true
	}
	fail(c, http.StatusForbidden, "邮箱访问被拒：需要是邮箱所有者或域名所有者")
	return parts, d, false
}

func (h *Handler) canManageDomain(c *gin.Context, d models.Domain) bool {
	user := currentUser(c)
	if user == nil {
		return false
	}
	return d.OwnerID != nil && *d.OwnerID == user.ID
}

func (h *Handler) canViewDomain(actor *requestActor, d models.Domain) bool {
	if actor == nil {
		return false
	}
	ownerID, ok := actor.ownerID()
	return ok && d.OwnerID != nil && *d.OwnerID == ownerID
}

func (h *Handler) selectDomainForActor(input string, actor *requestActor) (*models.Domain, error) {
	domainName := domaindb.NormalizeDomain(input)
	if domainName != "" {
		var d models.Domain
		err := actor.delegatedDomains(h.DB).Where("domain = ?", domainName).First(&d).Error
		if err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return nil, fmt.Errorf("域名不存在或当前 API key 无权使用该域名")
			}
			return nil, err
		}
		if !d.Active {
			return nil, fmt.Errorf("域名已停用")
		}
		if !d.MXVerified {
			return nil, fmt.Errorf("域名 MX 未验证")
		}
		if d.Mode == models.DomainModePrivate {
			if ownerID, ok := actor.ownerID(); ok && d.OwnerID != nil && *d.OwnerID == ownerID {
				return &d, nil
			}
			return nil, fmt.Errorf("该私有域名仅域名所有者可使用")
		}
		if !h.actorMayUseSpecifiedPublicDomain(d, actor) {
			return nil, fmt.Errorf("域名不存在或当前 API key 无权使用该域名")
		}
		return &d, nil
	}
	return h.randomMailboxDomain(actor, false, "", 1, nil)
}

func (h *Handler) selectWildcardDomainForActor(input, label string, actor *requestActor) (*models.Domain, error) {
	domainName := domaindb.NormalizeDomain(input)
	if domainName != "" {
		var d models.Domain
		err := actor.delegatedDomains(h.DB).Where("domain = ?", domainName).First(&d).Error
		if err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return nil, fmt.Errorf("domain does not exist or current API key cannot use it")
			}
			return nil, err
		}
		if !d.Active {
			return nil, fmt.Errorf("domain is disabled")
		}
		if !d.WildcardEnabled {
			return nil, fmt.Errorf("domain wildcard MX is not enabled")
		}
		if d.Mode == models.DomainModePrivate {
			if ownerID, ok := actor.ownerID(); ok && d.OwnerID != nil && *d.OwnerID == ownerID {
				return &d, nil
			}
			return nil, fmt.Errorf("private domain can only be used by the domain owner")
		}
		if !h.actorMayUseSpecifiedPublicDomain(d, actor) {
			return nil, fmt.Errorf("domain does not exist or current API key cannot use it")
		}
		return &d, nil
	}

	return h.randomMailboxDomain(actor, true, label, 1, nil)
}

var (
	errNoPublicDomain   = errors.New("暂无可随机选择的公有域名；如需使用私有域名，请传入 domain")
	errNoWildcardDomain = errors.New("no wildcard-enabled parent domain is available; pass a domain with wildcard MX enabled or add one in the web console")
)

// 报价和新购共用整单选域，快捷入口则须允许先复用已有邮箱。
func (h *Handler) domainPurchaseTarget(in domainPurchaseRequest, actor *requestActor, preview bool) (generateEmailTarget, error) {
	input := generateEmailRequest{Prefix: in.Prefix, Domain: in.Domain, AddressType: in.AddressType, Subdomain: in.Subdomain}
	random := domaindb.NormalizeDomain(in.Domain) == ""
	if random {
		kind := strings.ToLower(strings.TrimSpace(in.AddressType))
		star := domainWantsWildcard(in.Domain)
		wildcard := star || kind == generateEmailAddressTypeSubdomain || kind == "wildcard" || strings.TrimSpace(in.Subdomain) != ""
		var confirmed *domainPurchaseRequest
		if !preview {
			confirmed = &in
		}
		d, err := h.randomMailboxDomain(actor, wildcard, sanitizeSubdomainLabel(in.Subdomain), int64(in.Count), confirmed)
		if err != nil {
			if preview && (errors.Is(err, errNoPublicDomain) || errors.Is(err, errNoWildcardDomain)) {
				return generateEmailTarget{}, httpStatusError{Status: http.StatusConflict, Message: "domain purchase unavailable"}
			}
			return generateEmailTarget{}, err
		}
		// 固定本次选择，复用原有地址类型、子域标签和独立登记边界的校验。
		input.Domain = d.Domain
		if star {
			input.Domain = "*." + input.Domain
		}
	}
	target, err := h.generateEmailTarget(input, actor)
	if err != nil || random || target.Domain.Mode != models.DomainModePublic || target.Domain.PoolMembership != models.PoolMembershipIn {
		return target, err
	}
	available, _, err := h.availablePublicDomainsForCount([]models.Domain{*target.Domain}, actor, int64(in.Count))
	if err != nil {
		return generateEmailTarget{}, err
	}
	if len(available) == 0 {
		if preview {
			return generateEmailTarget{}, httpStatusError{Status: http.StatusConflict, Message: "domain purchase unavailable"}
		}
		return generateEmailTarget{}, httpStatusError{Status: http.StatusForbidden, Message: "domain purchase unavailable"}
	}
	return target, nil
}

// 普通地址只从公共池抽取。泛域额外包含自己的私有域和未入池的自留公开域。
func (h *Handler) randomMailboxDomain(actor *requestActor, wildcard bool, label string, count int64, confirmed *domainPurchaseRequest) (*models.Domain, error) {
	parents := func() *gorm.DB {
		query := actor.delegatedDomains(h.DB).Order("domain asc")
		if wildcard && label != "" {
			// 标签只含一级。独立登记的子域即使已停用或不在委托范围内，仍占用该主机名。
			query = query.Where("NOT EXISTS (SELECT 1 FROM domains AS child WHERE child.domain = ? || domains.domain)", label+".")
		}
		return query
	}
	var candidates []models.Domain
	if ownerID, ok := actor.ownerID(); wildcard && ok {
		var privateDomains []models.Domain
		if err := privateWildcardReadyDomainQuery(parents()).Where("owner_id = ?", ownerID).Find(&privateDomains).Error; err != nil {
			return nil, err
		}
		candidates = append(candidates, privateDomains...)
		var keepPrivate []models.Domain
		if err := ownerKeepPrivatePublicDomainQuery(parents(), ownerID).Where("wildcard_enabled = ?", true).Find(&keepPrivate).Error; err != nil {
			return nil, err
		}
		candidates = append(candidates, keepPrivate...)
	}

	ready := publicReadyDomainQuery
	if wildcard {
		ready = publicWildcardReadyDomainQuery
	}
	var publicDomains []models.Domain
	if err := ready(parents()).Find(&publicDomains).Error; err != nil {
		return nil, err
	}
	publicDomains, _, err := h.availablePublicDomainsForCount(publicDomains, actor, count)
	if err != nil {
		return nil, err
	}
	if wildcard && confirmed != nil {
		// 只按已确认的计费类别缩小随机池。实际单价、抵扣及金额仍由 BuyDomain 复算。
		switch {
		case confirmed.confirmedPublicCharge():
			if len(publicDomains) == 0 {
				return nil, billing.ErrPriceChanged
			}
			candidates = nil
		case confirmed.confirmedFreeDomain() && len(publicDomains) > 0:
			price, err := billing.Pricing(h.DB)
			if err != nil {
				return nil, httpStatusError{Status: http.StatusInternalServerError, Message: "billing operation failed"}
			}
			// 公共池单价为零时，两类都不收费，继续按原规则混抽。
			if price.DomainUnitCents != 0 {
				if len(candidates) == 0 {
					return nil, billing.ErrPriceChanged
				}
				publicDomains = nil
			}
		}
	}
	candidates = append(candidates, publicDomains...)
	if len(candidates) == 0 {
		if wildcard && label != "" {
			return nil, httpStatusError{Status: http.StatusConflict, Message: "no available parent for the requested subdomain"}
		}
		if wildcard {
			return nil, errNoWildcardDomain
		}
		return nil, errNoPublicDomain
	}
	return &candidates[randomIndex(len(candidates))], nil
}

func (h *Handler) actorMayUseSpecifiedPublicDomain(d models.Domain, actor *requestActor) bool {
	if d.PoolMembership == models.PoolMembershipIn {
		return true
	}
	return d.PoolMembership == models.PoolMembershipNone && h.canViewDomain(actor, d)
}

func (h *Handler) mailboxOwnerID(actor *requestActor) (uint, error) {
	if ownerID, ok := actor.ownerID(); ok {
		return ownerID, nil
	}
	return 0, fmt.Errorf("api key must be bound to an active user to create mailboxes")
}

func applyDomainVerificationLifecycle(d *models.Domain, now time.Time, allowPendingDelete bool) {
	if d.HasMailboxCapability() {
		if d.FirstVerifiedAt == nil {
			d.FirstVerifiedAt = &now
		}
		d.PendingDeleteAt = nil
		return
	}
	if d.FirstVerifiedAt != nil {
		d.PendingDeleteAt = nil
		return
	}
	if allowPendingDelete {
		pendingDeleteAt := now.Add(models.PendingDomainTTL)
		d.PendingDeleteAt = &pendingDeleteAt
	}
}

func domainWantsWildcard(rawDomain string) bool {
	return strings.HasPrefix(strings.TrimSpace(rawDomain), "*")
}

type availableDomainDTO struct {
	ID                uint     `json:"id"`
	Domain            string   `json:"domain"`
	Mode              string   `json:"mode"`
	MessageCount      int64    `json:"message_count"`
	RootReady         bool     `json:"root_ready"`
	WildcardReady     bool     `json:"wildcard_ready"`
	WildcardRequested bool     `json:"wildcard_requested"`
	WildcardPattern   string   `json:"wildcard_pattern,omitempty"`
	Capabilities      []string `json:"capabilities"`
}

type webDomainDTO struct {
	ID                uint       `json:"id"`
	Domain            string     `json:"domain"`
	Mode              string     `json:"mode"`
	OwnerID           *uint      `json:"owner_id,omitempty"`
	Active            bool       `json:"active"`
	MXVerified        bool       `json:"mx_verified"`
	WildcardEnabled   bool       `json:"wildcard_enabled"`
	WildcardRequested bool       `json:"wildcard_requested"`
	LastMXCheckAt     *time.Time `json:"last_mx_check_at,omitempty"`
	DomainExpiresAt   *time.Time `json:"domain_expires_at,omitempty"`
	MessageCount      int64      `json:"message_count"`
	FirstVerifiedAt   *time.Time `json:"first_verified_at,omitempty"`
	PendingDeleteAt   *time.Time `json:"pending_delete_at,omitempty"`
	PoolMembership    string     `json:"pool_membership"`
	PoolOrigin        string     `json:"pool_origin,omitempty"`
	DonatedAt         *time.Time `json:"donated_at,omitempty"`
	CreatedAt         time.Time  `json:"created_at"`
	UpdatedAt         time.Time  `json:"updated_at"`
}

type domainDTO struct {
	models.Domain
	MessageCount int64 `json:"message_count"`
}

func domainNames(domains []models.Domain) []string {
	if len(domains) == 0 {
		return []string{}
	}
	names := make([]string, 0, len(domains))
	for _, d := range domains {
		names = append(names, d.Domain)
	}
	return names
}

func rootReadyDomains(domains []models.Domain) []models.Domain {
	if len(domains) == 0 {
		return []models.Domain{}
	}
	out := make([]models.Domain, 0, len(domains))
	for _, d := range domains {
		if d.IsRootMailboxReady() {
			out = append(out, d)
		}
	}
	return out
}

func messageCountsByDomain(db *gorm.DB, domains []models.Domain) map[string]int64 {
	if len(domains) == 0 {
		return map[string]int64{}
	}
	type countResult struct {
		RootDomain string
		Count      int64
	}
	var counts []countResult
	db.Model(&models.Message{}).
		Select("root_domain, COUNT(*) as count").
		// 域名计数只统计第一方消息，排除远程导入。
		Where("root_domain IN ? AND remote_connection_id IS NULL", domainNames(domains)).
		Group("root_domain").
		Scan(&counts)
	countMap := make(map[string]int64, len(counts))
	for _, c := range counts {
		countMap[c.RootDomain] = c.Count
	}
	return countMap
}

func mailboxCountsByDomainID(db *gorm.DB, domains []models.Domain) map[uint]int64 {
	if len(domains) == 0 {
		return map[uint]int64{}
	}
	ids := make([]uint, 0, len(domains))
	for _, d := range domains {
		ids = append(ids, d.ID)
	}
	type countResult struct {
		DomainID uint
		Count    int64
	}
	var counts []countResult
	db.Model(&models.Mailbox{}).
		Select("domain_id, COUNT(*) as count").
		Where("domain_id IN ?", ids).
		Group("domain_id").
		Scan(&counts)
	countMap := make(map[uint]int64, len(counts))
	for _, c := range counts {
		countMap[c.DomainID] = c.Count
	}
	return countMap
}

func availableDomainDTOsWithCountsOrEmpty(db *gorm.DB, domains []models.Domain) []availableDomainDTO {
	if len(domains) == 0 {
		return []availableDomainDTO{}
	}
	countMap := messageCountsByDomain(db, domains)
	out := make([]availableDomainDTO, 0, len(domains))
	for _, d := range domains {
		capabilities := make([]string, 0, 2)
		if d.IsRootMailboxReady() {
			capabilities = append(capabilities, "root_mailbox")
		}
		if d.IsWildcardReady() {
			capabilities = append(capabilities, "subdomain_mailbox")
		}
		wildcardPattern := ""
		if d.WildcardRequested || d.WildcardEnabled {
			wildcardPattern = "*." + d.Domain
		}
		out = append(out, availableDomainDTO{
			ID:                d.ID,
			Domain:            d.Domain,
			Mode:              d.Mode,
			MessageCount:      countMap[d.Domain],
			RootReady:         d.IsRootMailboxReady(),
			WildcardReady:     d.IsWildcardReady(),
			WildcardRequested: d.WildcardRequested,
			WildcardPattern:   wildcardPattern,
			Capabilities:      capabilities,
		})
	}
	return out
}

func webDomainsWithCounts(db *gorm.DB, domains []models.Domain) []webDomainDTO {
	if len(domains) == 0 {
		return []webDomainDTO{}
	}
	countMap := messageCountsByDomain(db, domains)
	out := make([]webDomainDTO, 0, len(domains))
	for _, d := range domains {
		dto := webDomainDTO{
			ID:                d.ID,
			Domain:            d.Domain,
			Mode:              d.Mode,
			OwnerID:           d.OwnerID,
			Active:            d.Active,
			MXVerified:        d.MXVerified,
			WildcardEnabled:   d.WildcardEnabled,
			WildcardRequested: d.WildcardRequested,
			LastMXCheckAt:     d.LastMXCheckAt,
			DomainExpiresAt:   d.DomainExpiresAt,
			MessageCount:      countMap[d.Domain],
			FirstVerifiedAt:   d.FirstVerifiedAt,
			PendingDeleteAt:   d.PendingDeleteAt,
			PoolMembership:    d.PoolMembership,
			PoolOrigin:        d.PoolOrigin,
			DonatedAt:         d.DonatedAt,
			CreatedAt:         d.CreatedAt,
			UpdatedAt:         d.UpdatedAt,
		}
		out = append(out, dto)
	}
	return out
}

func domainsWithCounts(db *gorm.DB, domains []models.Domain) []domainDTO {
	if len(domains) == 0 {
		return nil
	}
	countMap := messageCountsByDomain(db, domains)
	out := make([]domainDTO, 0, len(domains))
	for _, d := range domains {
		dto := domainDTO{Domain: d, MessageCount: countMap[d.Domain]}
		out = append(out, dto)
	}
	return out
}

func domainsWithCountsOrEmpty(db *gorm.DB, domains []models.Domain) []domainDTO {
	if len(domains) == 0 {
		return []domainDTO{}
	}
	return domainsWithCounts(db, domains)
}

func domainWithCount(db *gorm.DB, d models.Domain) domainDTO {
	var count int64
	db.Model(&models.Message{}).Where("root_domain = ? AND remote_connection_id IS NULL", d.Domain).Count(&count)
	dto := domainDTO{Domain: d, MessageCount: count}
	return dto
}

type paginatedResponse[T any] struct {
	Items      []T   `json:"items"`
	Page       int   `json:"page"`
	PerPage    int   `json:"per_page"`
	Total      int64 `json:"total"`
	TotalPages int   `json:"total_pages"`
}

func sanitizeLocal(value string) string {
	value = strings.ToLower(strings.TrimSpace(value))
	var builder strings.Builder
	for _, r := range value {
		switch {
		case r >= 'a' && r <= 'z':
			builder.WriteRune(r)
		case r >= '0' && r <= '9':
			builder.WriteRune(r)
		case r == '.', r == '-', r == '_':
			builder.WriteRune(r)
		}
	}
	return strings.Trim(builder.String(), ".-_")
}

func randomLocal() string {
	buf := make([]byte, 6)
	if _, err := rand.Read(buf); err != nil {
		return "mail" + strconv.FormatInt(time.Now().UnixNano(), 36)
	}
	return "mail" + hex.EncodeToString(buf)
}

func randomIndex(length int) int {
	if length <= 1 {
		return 0
	}
	n, err := rand.Int(rand.Reader, big.NewInt(int64(length)))
	if err != nil {
		return int(time.Now().UnixNano() % int64(length))
	}
	return int(n.Int64())
}

func isUniqueConstraintError(err error) bool {
	if err == nil {
		return false
	}
	text := strings.ToLower(err.Error())
	return strings.Contains(text, "unique") || strings.Contains(text, "duplicate")
}

func parseLimit(value string, fallback, max int) int {
	parsed, err := strconv.Atoi(value)
	if err != nil || parsed <= 0 {
		return fallback
	}
	if parsed > max {
		return max
	}
	return parsed
}

func parsePage(value string) int {
	parsed, err := strconv.Atoi(value)
	if err != nil || parsed <= 0 {
		return 1
	}
	return parsed
}

func pageCount(total int64, perPage int) int {
	if total <= 0 || perPage <= 0 {
		return 1
	}
	pages := int((total + int64(perPage) - 1) / int64(perPage))
	if pages < 1 {
		return 1
	}
	return pages
}

func stripTags(value string) string {
	var builder strings.Builder
	inTag := false
	for _, r := range value {
		switch r {
		case '<':
			inTag = true
		case '>':
			inTag = false
		default:
			if !inTag {
				builder.WriteRune(r)
			}
		}
	}
	return builder.String()
}

func startOfDay(t time.Time) time.Time {
	return localday.StartOf(t)
}

type httpStatusError struct {
	Status  int
	Message string
}

func (e httpStatusError) Error() string {
	return e.Message
}

func hasMailboxCapablePublicDomain(tx *gorm.DB, userID uint) (bool, error) {
	var count int64
	if err := ownerRootReadyPublicDomainQuery(tx.Model(&models.Domain{}), userID).Count(&count).Error; err != nil {
		return false, err
	}
	return count > 0, nil
}

func hasRootReadyPublicDomain(tx *gorm.DB, userID uint) (bool, error) {
	return hasMailboxCapablePublicDomain(tx, userID)
}

func (h *Handler) filterAvailablePublicDomains(domains []models.Domain, actor *requestActor) ([]models.Domain, string, error) {
	return h.availablePublicDomainsForCount(domains, actor, 1)
}

func (h *Handler) availablePublicDomainsForCount(domains []models.Domain, actor *requestActor, count int64) ([]models.Domain, string, error) {
	settings, err := db.EnsureSystemQuotaSettings(h.DB)
	if err != nil {
		return nil, "", err
	}
	if actor != nil && !actor.quotaExemptSession() && settings.RequirePublicDomainForQuota {
		ownerID, ok := actor.ownerID()
		if !ok {
			return []models.Domain{}, "public mailbox creation requires an owned active public domain with MX or wildcard MX verified", nil
		}
		hasPublicDomain, err := hasMailboxCapablePublicDomain(h.DB, ownerID)
		if err != nil {
			return nil, "", err
		}
		if !hasPublicDomain {
			return []models.Domain{}, "public mailbox creation requires an owned active public domain with MX or wildcard MX verified", nil
		}
	}
	if settings.PublicDomainMailboxLimit <= 0 {
		return domains, "", nil
	}
	out := make([]models.Domain, 0, len(domains))
	for _, d := range domains {
		// 整单建在同一个父域，减去申请量再比较，避免累计量加法溢出。
		if actor.quotaExemptSession() || h.canViewDomain(actor, d) || d.MailboxCreatedCount <= settings.PublicDomainMailboxLimit-count {
			out = append(out, d)
		}
	}
	return out, "", nil
}

// subdomainLabelForHost returns the label(s) under root for a mailbox host.
// First-party generate-email responses use this neutral helper.
func subdomainLabelForHost(host, root string) string {
	host = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(host)), ".")
	root = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(root)), ".")
	if host == root || root == "" || !strings.HasSuffix(host, "."+root) {
		return ""
	}
	return strings.TrimSuffix(host[:len(host)-len(root)], ".")
}
