package httpapi

import (
	"net/http"
	"slices"
	"strings"
	"time"

	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

// 使用匹配后的路由模板，不按 HTTP 动词推断权限。领取未读和普通查询分别授权。
var delegatedOperations = map[string]string{
	"GET /api/mailboxes":                            "listMailboxes",
	"DELETE /api/mailboxes/:id":                     "deleteMailbox",
	"GET /api/domains/available":                    "availableDomains",
	"POST /api/generate-email":                      "generateEmail",
	"POST /api/domain-catalog/purchase":             "purchaseDomainCatalog",
	"GET /api/emails":                               "listEmails",
	"GET /api/emails/next":                          "nextEmail",
	"GET /api/email/:id":                            "getEmail",
	"PATCH /api/email/:id/read":                     "markEmailRead",
	"GET /api/email/:id/raw":                        "downloadEmailRaw",
	"GET /api/email/:id/attachments/:attachment_id": "downloadEmailAttachment",
	"DELETE /api/email/:id":                         "deleteEmail",
	"DELETE /api/emails/clear":                      "clearEmails",
	"GET /api/remote-mail/accounts":                 "listRemoteMailAccounts",
	"GET /api/remote-mail":                          "listRemoteMail",
	"GET /api/remote-mail/next":                     "nextRemoteMail",
	"GET /api/remote-mail/messages/:message_id":     "getRemoteMailMessage",
	"GET /api/stats":                                "stats",
	"GET /api/mailboxes/stats":                      "stats",
}

func allowedKeyOperation(c *gin.Context, key *models.APIKey) bool {
	if key.BatchTaskID != nil || c.FullPath() == batchResultsPath {
		return allowBatchKey(c, key)
	}
	op := delegatedOperations[c.Request.Method+" "+c.FullPath()]
	return key.Scope.Allows(op) && (op != "stats" || key.Scope.AllResources)
}

func (a *requestActor) allowsInbox(owner messageOwnerInfo, domain *models.Domain) bool {
	if a.APIKey == nil {
		return true
	}
	if domain == nil || owner.DomainID == nil || *owner.DomainID != domain.ID {
		return false
	}
	return a.APIKey.Scope.AllowsMailbox(owner.MailboxID, domain.ID)
}

func (a *requestActor) delegatedDomains(db *gorm.DB) *gorm.DB {
	if a != nil && a.APIKey != nil && !a.APIKey.Scope.AllResources {
		return db.Where("id IN ?", a.APIKey.Scope.DomainIDs)
	}
	return db
}

// 资源选择和保存使用同一个归属查询。执行时业务入口还需按当前状态重新鉴权。
func keyResourceQuery(db *gorm.DB, owner uint, kind string) (query *gorm.DB, id, label string) {
	switch kind {
	case "mailbox":
		return db.Model(&models.Mailbox{}).Scopes(activeMailboxScope).Where("owner_id = ?", owner), "id", "email"
	case "domain":
		// 停供域上已有的个人邮箱仍然可以被授权读取。
		owned := db.Model(&models.Mailbox{}).Scopes(activeMailboxScope).Select("domain_id").Where("owner_id = ?", owner)
		return db.Model(&models.Domain{}).Where("(owner_id = ? OR id IN (?) OR (mode = ? AND pool_membership = ? AND active = ? AND (mx_verified = ? OR wildcard_enabled = ?)))", owner, owned, models.DomainModePublic, models.PoolMembershipIn, true, true, true), "id", "domain"
	case "connection":
		return models.ScopeAllAccessibleRemoteConnections(db, owner).Where("(access_mode IS NULL OR access_mode <> ?)", models.RemoteAccessModePool), "id", "address"
	case "assignment":
		active := models.ScopeActivePoolAssignments(db, time.Now()).Select("id").Where("user_id = ?", owner)
		query = models.ScopeAllAccessibleRemoteConnections(db, owner).
			Joins("JOIN remote_pool_assignments AS lease ON lease.remote_connection_id = remote_connections.id AND lease.pool_id = remote_connections.pool_id AND lease.generation = remote_connections.access_generation").
			Where("remote_connections.access_mode = ? AND lease.id IN (?)", models.RemoteAccessModePool, active)
		return query, "lease.id", "remote_connections.address"
	}
	return nil, "", ""
}

func validateKeyScope(db *gorm.DB, owner uint, scope models.APIKeyScope) error {
	invalid := httpStatusError{Status: http.StatusBadRequest, Message: "invalid api key scope"}
	if len(scope.Operations) == 0 || len(scope.Operations) > len(delegatedOperations)+1 || scope.Allows("stats") && !scope.AllResources || scope.Allows("generateShare") && !scope.Allows("generateEmail") {
		return invalid
	}
	allowed := map[string]bool{"generateShare": true}
	for _, op := range delegatedOperations {
		allowed[op] = true
	}
	for _, op := range scope.Operations {
		if !allowed[op] {
			return invalid
		}
		delete(allowed, op)
	}
	n := len(scope.DomainIDs) + len(scope.MailboxIDs) + len(scope.ConnectionIDs)
	if scope.AllResources && n != 0 || !scope.AllResources && n+len(scope.AssignmentIDs) == 0 {
		return invalid
	}
	for kind, ids := range map[string][]uint{"domain": scope.DomainIDs, "mailbox": scope.MailboxIDs, "connection": scope.ConnectionIDs, "assignment": scope.AssignmentIDs} {
		if len(ids) == 0 {
			continue
		}
		if slices.Contains(ids, 0) {
			return invalid
		}
		query, id, _ := keyResourceQuery(db, owner, kind)
		var count int64
		if err := query.Where(id+" IN ?", ids).Count(&count).Error; err != nil {
			return err
		}
		if count != int64(len(ids)) {
			return invalid
		}
	}
	return nil
}

func (h *Handler) listAPIKeyResources(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	query, id, label := keyResourceQuery(h.DB, user.ID, c.Query("kind"))
	if query == nil {
		fail(c, http.StatusBadRequest, "invalid resource kind")
		return
	}
	if q := strings.ToLower(strings.TrimSpace(c.Query("q"))); q != "" {
		query = query.Where("LOWER("+label+") LIKE ?"+likeEscapeClause, likeContainsLiteral(q))
	}
	type resource struct {
		ID    uint   `json:"id"`
		Label string `json:"label"`
	}
	rows := []resource{}
	if err := query.Select(id + " AS id, " + label + " AS label").Order(label + ", " + id).Limit(50).Scan(&rows).Error; err != nil {
		fail(c, http.StatusInternalServerError, "failed to load api key resources")
		return
	}
	c.Header("Cache-Control", "private, no-store")
	webOK(c, rows)
}
