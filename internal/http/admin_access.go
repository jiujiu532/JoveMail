package httpapi

import (
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"

	"jovemail/internal/billing"
	"jovemail/internal/jobs"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// hasAnyBusinessAdminPermission 判断用户是否为启用中的管理员且拥有站长身份或至少一项业务管理权限
// （排除仅含 exports 权限或无任何业务权限的管理员）。
func hasAnyBusinessAdminPermission(user *models.User) bool {
	if user == nil || !user.Enabled || user.Role != models.UserRoleAdmin {
		return false
	}
	return user.IsSiteRoot() || models.HasBusinessAdminPermission(user.AdminPermissions)
}

// requireAdminAnyBusinessPerm 校验多业务管理入口权限（如管理端任务中心 A02）：
// 匿名、普通用户、停用管理员、API Key 以及仅 exports 管理员一律隐匿返回 404。
func (h *Handler) requireAdminAnyBusinessPerm(c *gin.Context) (*models.User, bool) {
	user := currentUser(c)
	if currentAPIKey(c) == nil && hasAnyBusinessAdminPermission(user) && canManageRoute(user, c.Request.Method, c.FullPath()) {
		return user, true
	}
	apiRouteNotFound(c)
	return nil, false
}

func (h *Handler) requireAdminAnyBusinessPermMiddleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		if _, ok := h.requireAdminAnyBusinessPerm(c); !ok {
			c.Abort()
			return
		}
		c.Next()
	}
}

// canManageRoute 严格按声明式路由注册表执行 fail-closed 鉴权：
// 未在 route_registry.go 声明为管理面（SurfaceConsoleAdmin）的路由，即使对站长 Root 也一律拒绝。
func canManageRoute(user *models.User, method, routePath string) bool {
	if user == nil || !user.Enabled || user.Role != models.UserRoleAdmin {
		return false
	}
	contract, ok := lookupRouteContract(method, routePath)
	if !ok || contract.Surface != SurfaceConsoleAdmin {
		return false
	}
	if user.IsSiteRoot() {
		return true
	}
	if contract.AdminRootOnly {
		return false
	}
	// exports 属于附属能力，必须伴随至少一项业务管理权限才能进入任何管理面路由。
	if !models.HasBusinessAdminPermission(user.AdminPermissions) {
		return false
	}
	if contract.AdminAnyBusinessPerm {
		return true
	}
	if contract.AdminPermission == "" {
		return false
	}
	return user.HasAdminPermission(contract.AdminPermission)
}

var errAuthzRevisionConflict = errors.New("authorization changed, reload before editing")

type userAuthorizationInput struct {
	Role                  string   `json:"role"`
	AdminPermissions      []string `json:"admin_permissions"`
	ExpectedAuthzRevision int64    `json:"expected_authz_revision"`
	ConfirmDemote         bool     `json:"confirm_demote"`
}

// 校验 PUT /api/admin/users/:id/authorization 的静态输入合法性（不含并发修订号比对）。
func normalizeUserAuthorizationInput(actor, target *models.User, input userAuthorizationInput) (string, models.AdminPermissions, error) {
	if actor == nil || !actor.IsSiteRoot() {
		return "", nil, errors.New("only the site owner can change roles and permissions")
	}
	if target.IsRoot || target.ID == actor.ID {
		return "", nil, errors.New("cannot manage the site owner or your own account")
	}
	if input.ExpectedAuthzRevision <= 0 {
		return "", nil, errors.New("expected_authz_revision must be a positive integer")
	}
	role := strings.TrimSpace(input.Role)
	if role != models.UserRoleUser && role != models.UserRoleAdmin {
		return "", nil, errors.New("invalid role")
	}
	permissions := make(models.AdminPermissions, 0, len(input.AdminPermissions))
	for _, raw := range input.AdminPermissions {
		permission := strings.TrimSpace(raw)
		if !models.ValidAdminPermission(permission) || slices.Contains(permissions, permission) {
			return "", nil, errors.New("invalid or duplicate administrator permission")
		}
		permissions = append(permissions, permission)
	}
	if role == models.UserRoleUser {
		if len(permissions) != 0 {
			return "", nil, errors.New("ordinary users cannot have administrative permissions")
		}
		return models.UserRoleUser, models.AdminPermissions{}, nil
	}
	// 严禁授予仅含 exports 或空业务权限的管理员身份，整单拒绝且不隐式降级。
	if !models.HasBusinessAdminPermission(permissions) {
		return "", nil, errors.New("administrator must have at least one business permission in addition to exports")
	}
	return models.UserRoleAdmin, permissions, nil
}

// applyUserAuthorization 在单事务内锁定并比对 authz_revision，原子写入新角色与权限并递增修订号。
func applyUserAuthorization(tx *gorm.DB, targetID uint, nextRole string, nextPermissions models.AdminPermissions, expectedRevision int64, confirmDemote bool) (models.User, error) {
	var current models.User
	if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&current, "id = ?", targetID).Error; err != nil {
		return models.User{}, err
	}
	if current.IsRoot {
		return models.User{}, httpStatusError{Status: http.StatusBadRequest, Message: "cannot manage the site owner or your own account"}
	}
	currentRevision := current.AuthzRevision
	if currentRevision < 1 {
		currentRevision = 1
	}
	if currentRevision != expectedRevision {
		return models.User{}, errAuthzRevisionConflict
	}
	if nextRole == models.UserRoleUser {
		if current.Role != models.UserRoleAdmin {
			return models.User{}, httpStatusError{Status: http.StatusBadRequest, Message: "target account is already an ordinary user"}
		}
		if !confirmDemote {
			return models.User{}, httpStatusError{Status: http.StatusBadRequest, Message: "confirm_demote is required to revoke administrator role and permissions"}
		}
	} else {
		if !current.Enabled || !current.EmailVerified {
			return models.User{}, httpStatusError{Status: http.StatusBadRequest, Message: "only active verified accounts can be granted permissions"}
		}
	}
	encoded, err := json.Marshal(nextPermissions)
	if err != nil {
		return models.User{}, err
	}
	query := tx.Model(&models.User{}).Where("id = ? AND is_root = ? AND authz_revision = ?", current.ID, false, current.AuthzRevision)
	if nextRole == models.UserRoleAdmin {
		query = query.Where("enabled = ? AND email_verified = ?", true, true)
	}
	result := query.Updates(map[string]any{
		"role":              nextRole,
		"admin_permissions": string(encoded),
		"authz_revision":    currentRevision + 1,
	})
	if result.Error != nil {
		return models.User{}, result.Error
	}
	if result.RowsAffected != 1 {
		return models.User{}, errAuthzRevisionConflict
	}
	// 同事务递增被撤销权限的撤权代次并停止受影响的管理导出（严格遵守 users -> revocations -> export_jobs -> export_objects 锁顺序）。
	if current.Role == models.UserRoleAdmin {
		var removedPerms []string
		if nextRole == models.UserRoleUser {
			removedPerms = append(removedPerms, current.AdminPermissions...)
		} else {
			for _, perm := range current.AdminPermissions {
				if !slices.Contains(nextPermissions, perm) {
					removedPerms = append(removedPerms, perm)
				}
			}
		}
		if len(removedPerms) > 0 {
			if _, revokeErr := jobs.RevokeAdminExportsForRemovedPermsTx(tx, current.ID, removedPerms, time.Now().UTC()); revokeErr != nil {
				return models.User{}, revokeErr
			}
		}
	}
	var updated models.User
	if err := tx.First(&updated, "id = ?", current.ID).Error; err != nil {
		return models.User{}, err
	}
	return updated, nil
}

// 即使有账号管理权限，也不能对自己、其他管理员、Root 或他人的登录凭据执行管理写入。
// PATCH /api/admin/users/:id 明确禁止携带 role / admin_permissions 以及 plan_id / plan_expires_at 字段，
// 权限变更须走 PUT /api/admin/users/:id/authorization，人工会员授予/撤销须走 /api/admin/users/:id/manual-grants。
func validateAccountChange(actor, target *models.User, input userPatchInput) error {
	if target.IsRoot || target.ID == actor.ID {
		return errors.New("cannot manage the site owner or your own account")
	}
	if input.IsRoot != nil || input.Password != "" || (input.Email != "" && input.Email != target.Email) {
		return errors.New("login credentials and site ownership cannot be changed here")
	}
	if len(input.Role) > 0 || len(input.AdminPermissions) > 0 {
		return errors.New("role and admin_permissions cannot be modified via PATCH; use PUT /api/admin/users/:id/authorization")
	}
	if len(input.PlanID) > 0 || len(input.PlanExpiresAt) > 0 {
		return errors.New("plan_id and plan_expires_at cannot be modified via PATCH; use /api/admin/users/:id/manual-grants")
	}
	if !actor.IsSiteRoot() && (target.Role != models.UserRoleUser || input.Enabled == nil ||
		input.Nickname != nil || input.Email != "" ||
		input.DailyLimit != nil || input.TotalLimit != nil || input.QuotaOverrides != nil) {
		return errors.New("only the site owner can change profile, quotas or entitlements")
	}
	return nil
}

// 按角色与非 Root 条件更新允许的账号资料/状态字段，不触碰 role、admin_permissions 与 authz_revision。
func updateManagedUser(tx *gorm.DB, target models.User, previousRole string, updates map[string]any) error {
	if len(updates) == 0 {
		// 仅修改 quota_overrides 等外部关联表时仍校验目标未被并发改角或置 Root。
		var count int64
		if err := tx.Model(&models.User{}).Where("id = ? AND role = ? AND is_root = ?", target.ID, previousRole, false).Count(&count).Error; err != nil {
			return err
		}
		if count != 1 {
			return errors.New("account changed, reload before editing")
		}
		return nil
	}
	result := tx.Model(&models.User{}).Where("id = ? AND role = ? AND is_root = ?", target.ID, previousRole, false).Updates(updates)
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
