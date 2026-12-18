package httpapi

import (
	"encoding/json"
	"errors"
	"slices"
	"time"

	"jovemail/internal/billing"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

// 只匹配 Gin 注册的完整方法与路径。登录配置、账号任免、支付配置及未明确开放的新动作归 Root。
func canManageRoute(user *models.User, method, path string) bool {
	if user.IsSiteRoot() {
		return true
	}
	var permission string
	switch method + " " + path {
	case "GET /api/admin/stats", "GET /api/admin/stats/timeseries", "GET /api/admin/quota-alerts":
		permission = models.AdminOverview
	case "GET /api/admin/users", "PATCH /api/admin/users/:id":
		permission = models.AdminUsers
	case "GET /api/admin/domain-health", "POST /api/admin/domains/:id/check-mx", "PATCH /api/admin/domains/:id",
		"GET /api/admin/domain-check-settings", "PATCH /api/admin/domain-check-settings", "POST /api/admin/domain-check-runs",
		"GET /api/admin/domain-check-runs", "GET /api/admin/domain-check-runs/:id", "GET /api/admin/site-domains", "POST /api/admin/site-domains/:id/kick":
		permission = models.AdminDomains
	case "GET /api/dns-providers", "POST /api/dns-providers", "POST /api/dns-providers/:id/validate", "GET /api/dns-providers/:id/zones",
		"GET /api/dns-providers/:id/records", "POST /api/dns-providers/:id/change-sets", "GET /api/dns-change-sets", "POST /api/dns-change-sets/:id/apply":
		permission = models.AdminDNS
	case "PATCH /api/admin/mail-planes":
		permission = models.AdminSupply
	case "GET /api/admin/remote-pools", "POST /api/admin/remote-pools", "GET /api/admin/remote-inventory", "POST /api/admin/remote-inventory",
		"POST /api/admin/remote-inventory/:id/assign", "POST /api/admin/remote-inventory/:id/return", "POST /api/admin/remote-inventory/:id/revoke",
		"POST /api/admin/remote-inventory/:id/release", "GET /api/admin/remote-inventory/:id/messages", "DELETE /api/admin/remote-inventory/:id/messages/:message_id":
		permission = models.AdminInventory
	case "GET /api/admin/donate-rewards/settings", "PUT /api/admin/donate-rewards/settings", "GET /api/admin/donate-rewards/ledgers",
		"POST /api/admin/donate-rewards/users/:id/unblock":
		permission = models.AdminDonations
	case "GET /api/admin/plans", "POST /api/admin/plans", "PATCH /api/admin/plans/:id":
		permission = models.AdminPlans
	case "GET /api/admin/orders", "POST /api/admin/orders/:id/manual-approve", "POST /api/admin/orders/:id/manual-reject":
		permission = models.AdminOrders
	case "GET /api/admin/cdks", "POST /api/admin/cdks", "POST /api/admin/cdks/:id/void":
		permission = models.AdminCodes
	case "GET /api/admin/feedback/tickets", "GET /api/admin/feedback/tickets/:id", "POST /api/admin/feedback/tickets/:id/replies", "POST /api/admin/feedback/tickets/:id/close":
		permission = models.AdminFeedback
	case "GET /api/admin/announcements", "POST /api/admin/announcements", "DELETE /api/admin/announcements/:id":
		permission = models.AdminAnnouncements
	case "GET /api/admin/share-links", "POST /api/admin/share-links/:id/revoke", "DELETE /api/admin/share-links/:id", "GET /api/admin/share-links/:id/access-logs":
		permission = models.AdminShares
	case "GET /api/admin/webhooks", "POST /api/admin/webhooks/:id/disable", "DELETE /api/admin/webhooks/:id", "GET /api/admin/webhooks/:id/deliveries":
		permission = models.AdminWebhooks
	case "GET /api/admin/audit-logs":
		permission = models.AdminAudit
	default:
		return false
	}
	return user.HasAdminPermission(permission)
}

// 即使有账号管理权限，也不能对自己、其他管理员、Root 或他人的登录凭据执行管理写入。
func validateAccountChange(actor, target *models.User, input userPatchInput) error {
	if target.IsRoot || target.ID == actor.ID {
		return errors.New("cannot manage the site owner or your own account")
	}
	if input.IsRoot != nil || input.Password != "" || (input.Email != "" && input.Email != target.Email) {
		return errors.New("login credentials and site ownership cannot be changed here")
	}
	if !actor.IsSiteRoot() && (target.Role != models.UserRoleUser || input.Enabled == nil ||
		input.Role != "" || input.AdminPermissions != nil || input.Nickname != nil || input.Email != "" ||
		input.PlanID != nil || input.PlanExpiresAt != nil || input.DailyLimit != nil || input.TotalLimit != nil || input.QuotaOverrides != nil) {
		return errors.New("only the site owner can change roles, permissions or entitlements")
	}
	if input.Role != "" && input.Role != models.UserRoleUser && input.Role != models.UserRoleAdmin {
		return errors.New("invalid role")
	}
	if input.AdminPermissions == nil && (input.Role == "" || input.Role == target.Role) {
		return nil
	}
	if input.Role == models.UserRoleUser {
		if input.AdminPermissions != nil && len(*input.AdminPermissions) != 0 {
			return errors.New("ordinary users cannot have administrative permissions")
		}
		target.Role, target.AdminPermissions = models.UserRoleUser, nil
		return nil
	}
	if input.Role != models.UserRoleAdmin || input.AdminPermissions == nil || len(*input.AdminPermissions) == 0 {
		return errors.New("select an administrator and at least one permission")
	}
	if !target.Enabled || !target.EmailVerified || (input.Enabled != nil && !*input.Enabled) {
		return errors.New("only active verified accounts can be granted permissions")
	}
	var permissions models.AdminPermissions
	for _, permission := range *input.AdminPermissions {
		if !models.ValidAdminPermission(permission) || slices.Contains(permissions, permission) {
			return errors.New("invalid or duplicate administrator permission")
		}
		permissions = append(permissions, permission)
	}
	target.Role, target.AdminPermissions = models.UserRoleAdmin, permissions
	return nil
}

// 权限和角色同一条条件更新，避免普通编辑或旧请求把刚撤销的权限写回来。
func updateManagedUser(tx *gorm.DB, target models.User, previousRole string, input userPatchInput, updates map[string]any) error {
	if input.AdminPermissions != nil || target.Role != previousRole {
		encoded, err := json.Marshal(target.AdminPermissions)
		if err != nil {
			return err
		}
		updates["admin_permissions"], updates["role"] = string(encoded), target.Role
	}
	query := tx.Model(&models.User{}).Where("id = ? AND role = ? AND is_root = ?", target.ID, previousRole, false)
	if input.AdminPermissions != nil && target.Role == models.UserRoleAdmin {
		query = query.Where("enabled = ? AND email_verified = ?", true, true)
	}
	result := query.Updates(updates)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return errors.New("account changed, reload before editing")
	}
	return nil
}

// 账号停用与销毁分离，防止管理者借删除账号清空个人邮箱或转移站点库存。
var errProtectedAccount = errors.New("account has protected data or pending calls, disable it instead")

func checkAccountRemoval(tx *gorm.DB, id uint) error {
	// 软删除的邮件仍处于原保留周期，不能被管理端的级联清理提前物理删除。
	for _, query := range []*gorm.DB{
		tx.Model(&models.Mailbox{}),
		tx.Model(&models.Message{}),
		tx.Model(&models.BatchTask{}),
		tx.Model(&models.RemoteConnection{}),
		tx.Model(&models.Domain{}).Where("mode = ? OR pool_origin = ?", models.DomainModePrivate, models.PoolOriginUser),
	} {
		var found []string
		if err := query.Unscoped().Where("owner_id = ?", id).Limit(1).Pluck("id", &found).Error; err != nil {
			return err
		}
		if len(found) != 0 {
			return errProtectedAccount
		}
	}
	// 余额、在途调用和待履约订单都需要保留账号及其 Key。
	outstanding, err := billing.HasOutstandingBusiness(tx, id, time.Now())
	if err != nil {
		return err
	}
	if outstanding {
		return errProtectedAccount
	}
	return nil
}
