package httpapi

import (
	"net/http"
	"strings"
	"time"

	"jovemail/internal/db"
	"jovemail/internal/models"
	"jovemail/internal/quota"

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
	query = query.Where("owner_id = ?", ownerID)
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
	stats, err := mailboxMessageStats(h.DB, mailboxes)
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

func mailboxMessageStats(db *gorm.DB, mailboxes []models.Mailbox) (map[uint]mailboxMessageStat, error) {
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
		Where("mailbox_id IN ?", ids).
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
			WHERE mailbox_id IN ? AND deleted_at IS NULL
		) ranked
		WHERE row_num = 1
	`, ids).Scan(&latestRows).Error; err != nil {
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
	if err := h.DB.First(&mailbox, "id = ?", c.Param("id")).Error; err != nil {
		fail(c, http.StatusNotFound, "mailbox not found")
		return
	}
	ownerID, hasOwner := actor.ownerID()
	if !hasOwner || mailbox.OwnerID != ownerID {
		fail(c, http.StatusForbidden, "mailbox access denied")
		return
	}
	var messagesDeleted int64
	var blobKeys []string
	if err := h.DB.Transaction(func(tx *gorm.DB) error {
		if err := deleteShareLinksForMailboxQuery(tx, mailbox.ID); err != nil {
			return err
		}
		// Never cascade-delete remote-imported mail when removing a first-party mailbox.
		messageQuery := tx.Model(&models.Message{}).Where(
			"remote_connection_id IS NULL AND public_mailbox_id IS NULL AND (mailbox_id = ? OR (owner_id = ? AND recipient = ?) OR (owner_id IS NULL AND recipient = ?))",
			mailbox.ID, mailbox.OwnerID, mailbox.Email, mailbox.Email,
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
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.bestEffortDeleteMailBlobs(blobKeys)
	h.audit("mailbox.delete", actor.name(), mailbox.Email, "")
	ok(c, gin.H{"deleted": true, "messages_deleted": messagesDeleted})
}

func (h *Handler) createMailboxWithAccounting(ownerID uint, d *models.Domain, email, local, host string, requireWildcard bool, actor *requestActor, share *pendingMailboxShare) (models.Mailbox, *models.ShareLink, error) {
	var mailbox models.Mailbox
	var link *models.ShareLink
	err := h.DB.Transaction(func(tx *gorm.DB) error {
		if !actor.isAdmin() {
			if err := quota.CanBuy(tx, ownerID, quota.PlaneDomain, 1); err != nil {
				return err
			}
		}
		created, createdLink, err := h.insertMailboxWithAccounting(tx, ownerID, d, email, local, host, requireWildcard, actor, share, nil)
		if err != nil {
			return err
		}
		if !actor.isAdmin() {
			if err := quota.Consume(tx, ownerID, quota.DimDomainMailboxDaily, 1); err != nil {
				return err
			}
		}
		mailbox = created
		link = createdLink
		return nil
	})
	if err != nil {
		return models.Mailbox{}, nil, err
	}
	return mailbox, link, nil
}

func (h *Handler) insertMailboxWithAccounting(tx *gorm.DB, ownerID uint, d *models.Domain, email, local, host string, requireWildcard bool, actor *requestActor, share *pendingMailboxShare, expiresAt *time.Time) (models.Mailbox, *models.ShareLink, error) {
	var freshDomain models.Domain
	if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&freshDomain, "id = ?", d.ID).Error; err != nil {
		return models.Mailbox{}, nil, err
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
	if err := tx.Create(&mailbox).Error; err != nil {
		return models.Mailbox{}, nil, err
	}
	if err := h.applyMailboxAccounting(tx, ownerID, freshDomain, actor); err != nil {
		return models.Mailbox{}, nil, err
	}
	var link *models.ShareLink
	if share != nil {
		createdLink := models.ShareLink{
			OwnerID:       mailbox.OwnerID,
			TokenHash:     share.TokenHash,
			TokenPrefix:   share.TokenPrefix,
			ResourceType:  models.ShareResourceTypeMailbox,
			MailboxID:     &mailbox.ID,
			AccessKeyHash: share.AccessKeyHash,
			ExpiresAt:     share.ExpiresAt,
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
	if d.Mode == models.DomainModePublic {
		settings, err := db.EnsureSystemQuotaSettings(tx)
		if err != nil {
			return err
		}
		if !actor.isAdmin() {
			if err := h.enforcePublicMailboxRules(tx, userID, d, settings); err != nil {
				return err
			}
		}
		if err := incrementDomainMailboxCount(tx, d.ID, d, actor, settings); err != nil {
			return err
		}
		if !actor.isAdmin() {
			// 非管理员走 quota 单源执法：上限 = min(plan/override, 全局公开邮箱日额度帽)。
			return quota.Consume(tx, userID, quota.DimPublicMailboxDaily, 1)
		}
		// 管理员照旧无条件计数。
		return incrementUserPublicMailboxCount(tx, userID)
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
	if d.Mode == models.DomainModePublic && !actor.isAdmin() && !isOwner && settings.PublicDomainMailboxLimit > 0 {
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

// incrementUserPublicMailboxCount 无条件自增公开邮箱计数器，仅供 admin 豁免
// 路径使用；非管理员的执法版走 quota.Consume(DimPublicMailboxDaily)。
func incrementUserPublicMailboxCount(tx *gorm.DB, userID uint) error {
	today := time.Now().Format("2006-01-02")
	result := tx.Model(&models.User{}).Where("id = ? AND enabled = ?", userID, true).Updates(map[string]interface{}{
		"public_mailbox_created": gorm.Expr("public_mailbox_created + 1"),
		"public_mailbox_today":   gorm.Expr("CASE WHEN public_mailbox_date = ? THEN public_mailbox_today + 1 ELSE 1 END", today),
		"public_mailbox_date":    today,
	})
	return result.Error
}
