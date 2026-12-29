package httpapi

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"jovemail/internal/billing"
	"jovemail/internal/db"
	"jovemail/internal/localday"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

func (h *Handler) listMailboxes(c *gin.Context) {
	actor, allowed := h.requireActor(c)
	if !allowed {
		return
	}
	var mailboxes []models.Mailbox
	query := h.DB.Model(&models.Mailbox{})
	ownerID, hasOwner := actor.ownerID()
	if !hasOwner {
		fail(c, http.StatusForbidden, "api key must be bound to an active user")
		return
	}
	query = query.Scopes(activeMailboxScope).Where("owner_id = ?", ownerID)
	if k := actor.APIKey; k != nil && !k.Scope.AllResources {
		query = query.Where("(id IN ? OR domain_id IN ?)", k.Scope.MailboxIDs, k.Scope.DomainIDs)
	}
	search := strings.ToLower(strings.TrimSpace(c.Query("q")))
	if search != "" {
		like := likeContainsLiteral(search)
		query = query.Where("LOWER(email) LIKE ?"+likeEscapeClause+" OR LOWER(local_part) LIKE ?"+likeEscapeClause+" OR LOWER(host) LIKE ?"+likeEscapeClause, like, like, like)
	}
	paged := c.Query("page") != "" || c.Query("per_page") != "" || search != ""
	page := parsePage(c.Query("page"))
	perPage := parseLimit(c.Query("per_page"), 10, 50)
	total := int64(0)
	totalPages := 1
	if paged {
		if err := query.Session(&gorm.Session{}).Count(&total).Error; err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		totalPages = pageCount(total, perPage)
		if page > totalPages {
			page = totalPages
		}
		query = query.Limit(perPage).Offset((page - 1) * perPage)
	}
	if err := query.Order("created_at desc").Find(&mailboxes).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	stats, err := mailboxMessageStats(h.DB, ownerID, mailboxes)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	out := make([]mailboxWithCount, 0, len(mailboxes))
	for _, m := range mailboxes {
		stat := stats[m.ID]
		out = append(out, mailboxWithCount{
			Mailbox:       m,
			MessageCount:  stat.MessageCount,
			LastMessageAt: stat.LastMessageAt,
		})
	}
	if paged {
		ok(c, paginatedResponse[mailboxWithCount]{
			Items:      out,
			Page:       page,
			PerPage:    perPage,
			Total:      total,
			TotalPages: totalPages,
		})
		return
	}
	ok(c, out)
}

type mailboxWithCount struct {
	models.Mailbox
	MessageCount  int64      `json:"message_count"`
	LastMessageAt *time.Time `json:"last_message_at,omitempty"`
}

type mailboxMessageStat struct {
	MessageCount  int64
	LastMessageAt *time.Time
}

func mailboxMessageStats(db *gorm.DB, ownerID uint, mailboxes []models.Mailbox) (map[uint]mailboxMessageStat, error) {
	out := make(map[uint]mailboxMessageStat, len(mailboxes))
	if len(mailboxes) == 0 {
		return out, nil
	}
	ids := make([]uint, 0, len(mailboxes))
	for _, mailbox := range mailboxes {
		ids = append(ids, mailbox.ID)
	}
	type aggregate struct {
		MailboxID    uint
		MessageCount int64
	}
	var rows []aggregate
	if err := db.Model(&models.Message{}).
		Select("mailbox_id, COUNT(*) AS message_count").
		Where("mailbox_id IN ? AND owner_id = ? AND remote_connection_id IS NULL", ids, ownerID).
		Group("mailbox_id").
		Scan(&rows).Error; err != nil {
		return nil, err
	}
	for _, row := range rows {
		out[row.MailboxID] = mailboxMessageStat{
			MessageCount: row.MessageCount,
		}
	}
	type latestRow struct {
		MailboxID uint
		CreatedAt time.Time
	}
	var latestRows []latestRow
	if err := db.Raw(`
		SELECT mailbox_id, created_at
		FROM (
			SELECT mailbox_id, created_at,
				ROW_NUMBER() OVER (PARTITION BY mailbox_id ORDER BY created_at DESC, id DESC) AS row_num
			FROM messages
			WHERE mailbox_id IN ? AND owner_id = ? AND remote_connection_id IS NULL AND deleted_at IS NULL
		) ranked
		WHERE row_num = 1
	`, ids, ownerID).Scan(&latestRows).Error; err != nil {
		return nil, err
	}
	for _, row := range latestRows {
		stat := out[row.MailboxID]
		createdAt := row.CreatedAt
		stat.LastMessageAt = &createdAt
		out[row.MailboxID] = stat
	}
	return out, nil
}

func (h *Handler) deleteMailbox(c *gin.Context) {
	actor, allowed := h.requireActor(c)
	if !allowed {
		return
	}
	var mailbox models.Mailbox
	if err := h.DB.Scopes(activeMailboxScope).First(&mailbox, "id = ?", c.Param("id")).Error; err != nil {
		fail(c, http.StatusNotFound, "mailbox not found")
		return
	}
	ownerID, hasOwner := actor.ownerID()
	if !hasOwner || mailbox.OwnerID != ownerID || actor.APIKey != nil && !actor.APIKey.Scope.AllowsMailbox(&mailbox.ID, mailbox.DomainID) {
		fail(c, http.StatusForbidden, "mailbox access denied")
		return
	}
	var messagesDeleted int64
	var blobKeys []string
	if err := h.DB.Transaction(func(tx *gorm.DB) error {
		// 删除前在事务内锁定同一实体并再次核对有效期，避免清理后同址新箱被连带处理。
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Scopes(activeMailboxScope).
			First(&mailbox, "id = ? AND owner_id = ? AND email = ?", mailbox.ID, ownerID, mailbox.Email).Error; err != nil {
			return err
		}
		if err := deleteShareLinksForMailboxQuery(tx, mailbox.ID); err != nil {
			return err
		}
		// 地址兼容清理仅用于缺少实体编号的旧信，不处理其他属主的邮件和远程邮件。
		messageQuery := tx.Model(&models.Message{}).Where(
			"remote_connection_id IS NULL AND (owner_id = ? OR owner_id IS NULL) AND (mailbox_id = ? OR (mailbox_id IS NULL AND recipient = ?))",
			ownerID, mailbox.ID, mailbox.Email,
		)
		keys, err := collectMessageStorageKeys(tx, messageQuery)
		if err != nil {
			return err
		}
		blobKeys = keys
		if err := deleteMailboxMessageDependentsForQuery(tx, messageQuery); err != nil {
			return err
		}
		result := messageQuery.Unscoped().Delete(&models.Message{})
		if result.Error != nil {
			return result.Error
		}
		messagesDeleted = result.RowsAffected
		return tx.Delete(&mailbox).Error
	}); err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusNotFound, "mailbox not found")
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.bestEffortDeleteMailBlobs(blobKeys)
	h.audit("mailbox.delete", actor.name(), mailbox.Email, "")
	ok(c, gin.H{"deleted": true, "messages_deleted": messagesDeleted})
}

func (h *Handler) createMailboxWithAccounting(c *gin.Context, ownerID uint, target generateEmailTarget, email, local string, expectedUnitCents *int64, actor *requestActor, share *pendingMailboxShare) (models.Mailbox, *models.ShareLink, error) {
	var mailbox models.Mailbox
	var link *models.ShareLink
	cal := h.calendar()
	now := h.now()
	err := h.DB.Transaction(func(tx *gorm.DB) error {
		// 快捷入口只申请一只永久箱。复用已有箱不进入新建事务，也不重算期限。
		order := billing.DomainOrder{UserID: ownerID, Count: 1, Mode: billing.PaymentPlan, Target: email, ExpectedUnitCents: expectedUnitCents}
		order.SelectDomain = func(tx *gorm.DB) (uint, error) {
			selector := Handler{DB: tx}
			return target.Domain.ID, selector.checkDomainPurchase(1, 0, true)
		}
		_, err := billing.BuyDomainWithCalendar(tx, cal, order, now, func() ([]uint, error) {
			var err error
			mailbox, link, err = h.insertMailboxWithAccounting(tx, ownerID, target.Domain, email, local, target.Host, target.RequireWildcard, actor, share, nil)
			if err != nil {
				return nil, err
			}
			return []uint{mailbox.ID}, nil
		})
		if err != nil {
			return err
		}
		return settleAcceptedCall(tx, c)
	})
	if err != nil {
		return models.Mailbox{}, nil, err
	}
	return mailbox, link, nil
}

var errMailboxEmailTaken = errors.New("duplicate mailbox email")

func (h *Handler) insertMailboxWithAccounting(tx *gorm.DB, ownerID uint, d *models.Domain, email, local, host string, requireWildcard bool, actor *requestActor, share *pendingMailboxShare, expiresAt *time.Time) (models.Mailbox, *models.ShareLink, error) {
	var freshDomain models.Domain
	if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&freshDomain, "id = ?", d.ID).Error; err != nil {
		return models.Mailbox{}, nil, err
	}
	if freshDomain.PoolMembership == models.PoolMembershipSuspended {
		return models.Mailbox{}, nil, httpStatusError{Status: http.StatusConflict, Message: "domain supply suspended"}
	}
	if requireWildcard {
		if !freshDomain.IsWildcardReady() {
			return models.Mailbox{}, nil, httpStatusError{Status: http.StatusBadRequest, Message: "domain wildcard MX is not enabled"}
		}
		if err := ensureSubdomainHostAvailable(tx, host, &freshDomain); err != nil {
			return models.Mailbox{}, nil, err
		}
	} else if !freshDomain.IsRootMailboxReady() {
		return models.Mailbox{}, nil, httpStatusError{Status: http.StatusBadRequest, Message: "domain is not active or MX verified"}
	}
	if freshDomain.Mode == models.DomainModePrivate {
		if freshDomain.OwnerID == nil || *freshDomain.OwnerID != ownerID {
			return models.Mailbox{}, nil, httpStatusError{Status: http.StatusForbidden, Message: "该域名是私有域名，只有域名的所有者才能使用"}
		}
	}
	mailbox := models.Mailbox{
		OwnerID:   ownerID,
		Email:     email,
		LocalPart: local,
		Host:      host,
		DomainID:  freshDomain.ID,
		ExpiresAt: expiresAt,
	}
	// 只忽略地址冲突，避免 PostgreSQL 事务中止。未插入的候选地址不能记账或创建分享。
	result := tx.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "email"}}, DoNothing: true}).Create(&mailbox)
	if result.Error != nil {
		return models.Mailbox{}, nil, result.Error
	}
	if result.RowsAffected == 0 {
		return models.Mailbox{}, nil, errMailboxEmailTaken
	}
	if err := h.applyMailboxAccounting(tx, ownerID, freshDomain, actor); err != nil {
		return models.Mailbox{}, nil, err
	}
	var link *models.ShareLink
	if share != nil {
		createdLink := models.ShareLink{
			OwnerID:         mailbox.OwnerID,
			TokenHash:       share.TokenHash,
			TokenPrefix:     share.TokenPrefix,
			TokenCipher:     share.TokenCipher,
			ResourceType:    models.ShareResourceTypeMailbox,
			MailboxID:       &mailbox.ID,
			AccessKeyHash:   share.AccessKeyHash,
			AccessKeyCipher: share.AccessKeyCipher,
			ExpiresAt:       share.ExpiresAt,
		}
		if err := tx.Create(&createdLink).Error; err != nil {
			return models.Mailbox{}, nil, err
		}
		link = &createdLink
	}
	*d = freshDomain
	return mailbox, link, nil
}

func (h *Handler) applyMailboxAccounting(tx *gorm.DB, userID uint, d models.Domain, actor *requestActor) error {
	if d.Mode == models.DomainModePublic && d.PoolMembership == models.PoolMembershipIn {
		settings, err := db.EnsureSystemQuotaSettings(tx)
		if err != nil {
			return err
		}
		if !actor.quotaExemptSession() {
			if err := h.enforcePublicMailboxRules(tx, userID, d, settings); err != nil {
				return err
			}
		}
		if err := incrementDomainMailboxCount(tx, d.ID, d, actor, settings); err != nil {
			return err
		}
		return incrementUserPublicMailboxCount(tx, h.calendarWithDB(tx), userID, h.now())
	}
	if err := tx.Model(&models.Domain{}).Where("id = ?", d.ID).Update("mailbox_created_count", gorm.Expr("mailbox_created_count + 1")).Error; err != nil {
		return err
	}
	return tx.Model(&models.User{}).Where("id = ?", userID).Update("private_mailbox_created", gorm.Expr("private_mailbox_created + 1")).Error
}

func (h *Handler) enforcePublicMailboxRules(tx *gorm.DB, userID uint, d models.Domain, settings *models.SystemQuotaSettings) error {
	if settings.RequirePublicDomainForQuota {
		hasPublicDomain, err := hasMailboxCapablePublicDomain(tx, userID)
		if err != nil {
			return err
		}
		if !hasPublicDomain {
			return httpStatusError{Status: http.StatusForbidden, Message: "需要先上传并验证公开域名后才可创建公开邮箱"}
		}
	}
	return nil
}

func incrementDomainMailboxCount(tx *gorm.DB, domainID uint, d models.Domain, actor *requestActor, settings *models.SystemQuotaSettings) error {
	isOwner := false
	if ownerID, ok := actor.ownerID(); ok {
		isOwner = d.OwnerID != nil && *d.OwnerID == ownerID
	}
	query := tx.Model(&models.Domain{}).Where("id = ?", domainID)
	if d.Mode == models.DomainModePublic && !actor.quotaExemptSession() && !isOwner && settings.PublicDomainMailboxLimit > 0 {
		query = query.Where("mailbox_created_count < ?", settings.PublicDomainMailboxLimit)
	}
	result := query.Update("mailbox_created_count", gorm.Expr("mailbox_created_count + 1"))
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected == 0 {
		return httpStatusError{Status: http.StatusForbidden, Message: "该公开域名邮箱创建已达上限，仅域名所有者可使用"}
	}
	return nil
}

// 来源只用于统计，两个来源的持有与每日新建名额统一在 BuyDomain 中核验。
func incrementUserPublicMailboxCount(tx *gorm.DB, cal *localday.Calendar, userID uint, now time.Time) error {
	today := cal.DayKey(now)
	result := tx.Model(&models.User{}).Where("id = ? AND enabled = ?", userID, true).Updates(map[string]interface{}{
		"public_mailbox_created": gorm.Expr("public_mailbox_created + 1"),
		"public_mailbox_today":   gorm.Expr("CASE WHEN public_mailbox_date = ? THEN public_mailbox_today + 1 ELSE 1 END", today),
		"public_mailbox_date":    today,
	})
	return result.Error
}
