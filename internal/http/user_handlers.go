package httpapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"jovemail/internal/auth"
	"jovemail/internal/events"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/remotepool"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const maxNicknameRunes = 40

func normalizeNickname(value string) (string, error) {
	nickname := strings.TrimSpace(value)
	if nickname == "" {
		return "", fmt.Errorf("nickname is required")
	}
	if utf8.RuneCountInString(nickname) > maxNicknameRunes {
		return "", fmt.Errorf("nickname must be %d characters or fewer", maxNicknameRunes)
	}
	for _, r := range nickname {
		if unicode.IsControl(r) {
			return "", fmt.Errorf("nickname contains invalid characters")
		}
	}
	return nickname, nil
}

func oauthNickname(name, email string) string {
	if nickname, err := normalizeNickname(name); err == nil {
		return nickname
	}
	local, _, _ := strings.Cut(strings.TrimSpace(email), "@")
	if nickname, err := normalizeNickname(local); err == nil {
		return nickname
	}
	return ""
}

func (h *Handler) listUsers(c *gin.Context) {
	manager, allowed := h.requireAdminSession(c)
	if !allowed {
		return
	}
	page := parsePage(c.Query("page"))
	pageSize := parseLimit(c.Query("page_size"), 20, 100)
	search := strings.TrimSpace(c.Query("search"))
	role := strings.TrimSpace(c.Query("role"))
	status := strings.TrimSpace(c.Query("status"))

	db := h.DB.Model(&models.User{})
	if !manager.IsSiteRoot() {
		db = db.Where("role = ? AND is_root = ?", models.UserRoleUser, false)
	}
	if search != "" {
		like := likeContainsLiteral(strings.ToLower(search))
		db = db.Where(
			"LOWER(email) LIKE ?"+likeEscapeClause+" OR LOWER(nickname) LIKE ?"+likeEscapeClause+" OR EXISTS (SELECT 1 FROM api_keys WHERE api_keys.owner_id = users.id AND (LOWER(api_keys.name) LIKE ?"+likeEscapeClause+" OR LOWER(api_keys.key_prefix) LIKE ?"+likeEscapeClause+"))",
			like, like, like, like,
		)
	}
	if role == models.UserRoleAdmin || role == models.UserRoleUser {
		db = db.Where("role = ?", role)
	}
	switch status {
	case "enabled":
		db = db.Where("enabled = ?", true)
	case "disabled":
		db = db.Where("enabled = ?", false)
	}
	now := time.Now()
	plans, err := quota.LoadMembershipCatalog(h.DB)
	if err != nil {
		fail(c, http.StatusInternalServerError, "failed to load membership plans")
		return
	}
	if filter := strings.TrimSpace(c.Query("plan_id")); filter != "" {
		switch filter {
		case "none": // 未人工指派，可持有其他来源的有效会员。
			db = db.Where("plan_id IS NULL")
		case "free":
			db = plans.FilterUsersAt(db, 0, now)
		default:
			id, err := auth.ParseUintID(filter)
			if err != nil || id == 0 {
				fail(c, http.StatusBadRequest, "plan_id must be 'free', 'none', or a numeric id")
				return
			}
			db = plans.FilterUsersAt(db, id, now)
		}
	}

	var total int64
	if err := db.Count(&total).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	totalPages := pageCount(total, pageSize)
	if page > totalPages {
		page = totalPages
	}

	var users []models.User
	if err := db.Order("created_at desc, id desc").Offset((page - 1) * pageSize).Limit(pageSize).Find(&users).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	views, err := plans.ViewsAt(h.DB, users, now)
	if err != nil {
		fail(c, http.StatusInternalServerError, "failed to load memberships")
		return
	}
	items := userDTOsWithCalendar(users, h.calendar(), now)
	// 同页用户的会员与个人覆盖均批量回填。
	userIDs := make([]uint, 0, len(users))
	for _, item := range users {
		userIDs = append(userIDs, item.ID)
	}
	if len(userIDs) > 0 {
		var overrides []models.UserQuotaOverride
		if err := h.DB.Where("user_id IN ?", userIDs).Order("user_id ASC, dimension ASC").Find(&overrides).Error; err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		grouped := map[uint][]models.UserQuotaOverride{}
		for _, override := range overrides {
			grouped[override.UserID] = append(grouped[override.UserID], override)
		}
		for i := range items {
			items[i].applyMembership(views[items[i].ID])
			items[i] = items[i].WithQuotaOverrides(grouped[items[i].ID])
		}
	}

	// 筛选也覆盖已下架但仍有效的档位，只返回标识和展示名。
	type planOption struct {
		ID   uint   `json:"id"`
		Code string `json:"code"`
		Name string `json:"name"`
	}
	options := make([]planOption, 0, len(plans))
	for _, p := range plans {
		options = append(options, planOption{ID: p.ID, Code: p.Code, Name: p.Name})
	}
	ok(c, struct {
		paginatedResponse[UserDTO]
		PlanOptions []planOption `json:"plan_options"`
	}{
		paginatedResponse: paginatedResponse[UserDTO]{Items: items, Page: page, PerPage: pageSize, Total: total, TotalPages: totalPages},
		PlanOptions:       options,
	})
}

func (h *Handler) listUserAPIKeys(c *gin.Context) {
	if _, ok := h.requireAdminSession(c); !ok {
		return
	}
	userID, err := auth.ParseUintID(c.Param("id"))
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	var user models.User
	if err := h.DB.First(&user, "id = ?", userID).Error; err != nil {
		fail(c, http.StatusNotFound, "user not found")
		return
	}
	page := parsePage(c.Query("page"))
	pageSize := parseLimit(c.Query("page_size"), 10, 100)
	search := strings.TrimSpace(c.Query("search"))

	query := h.DB.Model(&models.APIKey{}).Where("owner_id = ?", user.ID)
	if search != "" {
		like := likeContainsLiteral(strings.ToLower(search))
		query = query.Where("LOWER(name) LIKE ?"+likeEscapeClause+" OR LOWER(key_prefix) LIKE ?"+likeEscapeClause, like, like)
	}
	var total int64
	if err := query.Session(&gorm.Session{}).Count(&total).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	totalPages := pageCount(total, pageSize)
	if page > totalPages {
		page = totalPages
	}

	var keys []models.APIKey
	if err := query.Order("created_at desc").Offset((page - 1) * pageSize).Limit(pageSize).Find(&keys).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, paginatedResponse[models.APIKey]{
		Items:      keys,
		Page:       page,
		PerPage:    pageSize,
		Total:      total,
		TotalPages: totalPages,
	})
}

func (h *Handler) revealUserAPIKey(c *gin.Context) {
	if _, ok := h.requireAdminSession(c); !ok {
		return
	}
	userID, err := auth.ParseUintID(c.Param("id"))
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	keyID, err := auth.ParseUintID(c.Param("key_id"))
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	var key models.APIKey
	if err := h.DB.First(&key, "id = ? AND owner_id = ?", keyID, userID).Error; err != nil {
		fail(c, http.StatusNotFound, "api key not found")
		return
	}
	// 后台仅展示元数据，旧行存在明文也不得代取个人密钥。
	fail(c, http.StatusConflict, "plain key is not recoverable here; ask its owner to rotate it")
}

func (h *Handler) createUser(c *gin.Context) {
	if _, ok := h.requireAdminSession(c); !ok {
		return
	}
	var input struct {
		Email            string                   `json:"email"`
		Nickname         string                   `json:"nickname"`
		Password         string                   `json:"password"`
		Role             string                   `json:"role"`
		IsRoot           *bool                    `json:"is_root"`
		AdminPermissions *models.AdminPermissions `json:"admin_permissions"`
		DailyLimit       int64                    `json:"daily_limit"`
		TotalLimit       int64                    `json:"total_limit"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	email := strings.ToLower(strings.TrimSpace(input.Email))
	if !strings.Contains(email, "@") || len(input.Password) < 8 {
		fail(c, http.StatusBadRequest, "valid email and 8+ character password required")
		return
	}
	var nickname string
	if strings.TrimSpace(input.Nickname) == "" {
		nickname = oauthNickname("", email)
	} else {
		var err error
		nickname, err = normalizeNickname(input.Nickname)
		if err != nil {
			fail(c, http.StatusBadRequest, err.Error())
			return
		}
	}
	if input.DailyLimit < 0 || input.TotalLimit < 0 {
		fail(c, http.StatusBadRequest, "quota limits must be zero or greater")
		return
	}
	role := input.Role
	if role != models.UserRoleUser || input.IsRoot != nil || input.AdminPermissions != nil {
		fail(c, http.StatusBadRequest, "create an ordinary user before assigning administrative permissions")
		return
	}
	hash, err := auth.HashSecret(input.Password)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	user := models.User{
		Email:         email,
		Nickname:      nickname,
		PasswordHash:  hash,
		EmailVerified: true,
		Role:          role,
		AuthzRevision: 1,
		Enabled:       true,
		DailyLimit:    input.DailyLimit,
		TotalLimit:    input.TotalLimit,
	}
	if err := markNewUserOnboardingRequired(h.DB, &user); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if err := h.DB.Create(&user).Error; err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	h.audit("user.create", actor(c), user.Email, user.Role)
	created(c, h.userWithMembership(user))
}

// quotaOverrideInput 是 patchUser 的单条 override 提交；全量替换语义下
// 请求携带的列表即最终状态。
type quotaOverrideInput struct {
	Dimension string  `json:"dimension"`
	Limit     *int64  `json:"limit"`
	ExpiresAt *string `json:"expires_at"`
	Note      string  `json:"note"`
}

type userPatchInput struct {
	Email    string  `json:"email"`
	Nickname *string `json:"nickname"`
	Password string  `json:"password"`
	IsRoot   *bool   `json:"is_root"`
	// Role 与 AdminPermissions 均采用 json.RawMessage，区分「键缺省」(len==0) 与显式传值（含 "" / null / []），
	// 确保 PATCH /api/admin/users/:id 只要携带任一键即返回 400 零副作用。
	AdminPermissions json.RawMessage       `json:"admin_permissions"`
	Role             json.RawMessage       `json:"role"`
	Enabled          *bool                 `json:"enabled"`
	DailyLimit       *int64                `json:"daily_limit"`
	TotalLimit       *int64                `json:"total_limit"`
	PlanID           *uint                 `json:"plan_id"`
	PlanExpiresAt    *string               `json:"plan_expires_at"`
	QuotaOverrides   *[]quotaOverrideInput `json:"quota_overrides"`
}

func (h *Handler) patchUser(c *gin.Context) {
	manager, allowed := h.requireAdminSession(c)
	if !allowed {
		return
	}
	id, err := auth.ParseUintID(c.Param("id"))
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	var user models.User
	if err := h.DB.First(&user, "id = ?", id).Error; err != nil {
		fail(c, http.StatusNotFound, "user not found")
		return
	}
	var input userPatchInput
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	previousRole := user.Role
	if err := validateAccountChange(manager, &user, input); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	if input.Nickname != nil {
		nickname, err := normalizeNickname(*input.Nickname)
		if err != nil {
			fail(c, http.StatusBadRequest, err.Error())
			return
		}
		user.Nickname = nickname
	}
	if input.Enabled != nil {
		user.Enabled = *input.Enabled
	}
	if input.DailyLimit != nil {
		if *input.DailyLimit < 0 {
			fail(c, http.StatusBadRequest, "daily_limit must be zero or greater")
			return
		}
		user.DailyLimit = *input.DailyLimit
	}
	if input.TotalLimit != nil {
		if *input.TotalLimit < 0 {
			fail(c, http.StatusBadRequest, "total_limit must be zero or greater")
			return
		}
		user.TotalLimit = *input.TotalLimit
	}
	planAssigned := false
	planCleared := false
	if input.PlanID != nil {
		// 0 = 仅清空直接指派；非 0 必须是已存在的 plan。
		if *input.PlanID == 0 {
			user.PlanID = nil
			user.PlanExpiresAt = nil
			planAssigned = true
			planCleared = true
		} else {
			var plan models.Plan
			if err := h.DB.First(&plan, "id = ?", *input.PlanID).Error; err != nil {
				fail(c, http.StatusBadRequest, "plan not found")
				return
			}
			user.PlanID = &plan.ID
			// 改派且本请求未显式给到期时间时清掉旧值：遗留的过去日期会让
			// resolve 忽略过期指派，指派形同未指派
			//（review F11/M-2）。nil = 永久指派，admin 手动改派的运营默认。
			if input.PlanExpiresAt == nil {
				user.PlanExpiresAt = nil
			}
			// 与 FulfillOrder.assignUserPlan 同口径：遗留建号默认 DailyLimit=1000
			// 会把付费套餐的 api_call_daily 钳死在旧值（review F3），仅在该值
			// 大于 0 时归零（0=不限交由 plan 接管；admin 显式设置过的值同样
			// 让位给套餐基线，显式额度可用单维度覆盖表达）。
			if user.DailyLimit > 0 {
				user.DailyLimit = 0
			}
			planAssigned = true
		}
	}
	// 本请求已显式清空套餐时忽略随带的到期时间：free 回退态没有到期语义，
	// 避免落库出「无套餐但带过期时间」的无效状态。
	if input.PlanExpiresAt != nil && !planCleared {
		value := strings.TrimSpace(*input.PlanExpiresAt)
		if value == "" {
			user.PlanExpiresAt = nil
		} else {
			expires, err := parseRFC3339Time(value)
			if err != nil {
				fail(c, http.StatusBadRequest, "plan_expires_at must be RFC3339 or empty")
				return
			}
			user.PlanExpiresAt = &expires
		}
		planAssigned = true
	}
	if err := h.DB.Transaction(func(tx *gorm.DB) error {
		if input.Enabled != nil && !*input.Enabled {
			if _, err := remotepool.NewService(tx).RevokeForUser(user.ID, "user_disabled"); err != nil {
				return err
			}
		}
		// 只更新提交过的字段，停用不能顺带改写账号身份、套餐或任何使用计数。
		updates := map[string]any{}
		if input.Nickname != nil {
			updates["nickname"] = user.Nickname
		}
		if input.Enabled != nil {
			updates["enabled"] = user.Enabled
		}
		if input.DailyLimit != nil || (input.PlanID != nil && !planCleared) {
			updates["daily_limit"] = user.DailyLimit
		}
		if input.TotalLimit != nil {
			updates["total_limit"] = user.TotalLimit
		}
		if input.PlanID != nil {
			updates["plan_id"] = user.PlanID
		}
		if planAssigned {
			updates["plan_expires_at"] = user.PlanExpiresAt
		}
		if err := updateManagedUser(tx, user, previousRole, updates); err != nil {
			return err
		}
		// QuotaOverrides 指针语义：字段缺省 = 不动现有 override；
		// 显式 [] = 全量替换（空数组即清空）。避免只改 enabled 的请求误删覆盖。
		if input.QuotaOverrides != nil {
			if err := replaceQuotaOverrides(tx, user.ID, *input.QuotaOverrides); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	if planAssigned {
		h.audit("user.plan_assign", actor(c), user.Email, fmt.Sprintf("plan_id=%s expires_at=%s", planIDLabel(user.PlanID), planExpiresLabel(user.PlanExpiresAt)))
	}
	h.audit("user.patch", actor(c), user.Email, "")
	var freshOverrides []models.UserQuotaOverride
	if err := h.DB.Where("user_id = ?", user.ID).Order("dimension ASC").Find(&freshOverrides).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, h.userWithMembership(user).WithQuotaOverrides(freshOverrides))
}

// putUserAuthorization 是 Root 专属的管理员角色与模块权限原子写入入口，
// 通过 expected_authz_revision 防止并发覆盖，并阻止仅 exports 身份与未确认的降级操作。
func (h *Handler) putUserAuthorization(c *gin.Context) {
	manager, allowed := h.requireAdminSession(c)
	if !allowed {
		return
	}
	if !manager.IsSiteRoot() {
		apiRouteNotFound(c)
		return
	}
	id, err := auth.ParseUintID(c.Param("id"))
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	var target models.User
	if err := h.DB.First(&target, "id = ?", id).Error; err != nil {
		fail(c, http.StatusNotFound, "user not found")
		return
	}
	var input userAuthorizationInput
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	nextRole, nextPermissions, err := normalizeUserAuthorizationInput(manager, &target, input)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	var updated models.User
	if err := h.DB.Transaction(func(tx *gorm.DB) error {
		var txErr error
		updated, txErr = applyUserAuthorization(tx, target.ID, nextRole, nextPermissions, input.ExpectedAuthzRevision, input.ConfirmDemote)
		return txErr
	}); err != nil {
		if errors.Is(err, errAuthzRevisionConflict) {
			failWithCode(c, http.StatusConflict, ErrorCodeVersionConflict, err.Error())
			return
		}
		if errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusNotFound, "user not found")
			return
		}
		var httpErr httpStatusError
		if errors.As(err, &httpErr) {
			fail(c, httpErr.Status, httpErr.Message)
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.audit("user.authorization", actor(c), updated.Email, fmt.Sprintf("role=%s rev=%d perms=%s", updated.Role, updated.AuthzRevision, strings.Join(updated.AdminPermissions, ",")))
	if h.Hub != nil {
		// 仅发送结构化轻量身份变化事件（Message 留空，避免 NotificationBell 弹出原始文本警告），
		// 前端据此重读 /api/auth/me 并清理管理缓存。
		h.Hub.PublishNotification([]string{notificationUserKey(updated.ID)}, events.NotificationEvent{
			Type:          "authz_changed",
			AuthzRevision: updated.AuthzRevision,
			CreatedAt:     time.Now().UTC().Format(time.RFC3339),
		})
	}
	var freshOverrides []models.UserQuotaOverride
	if err := h.DB.Where("user_id = ?", updated.ID).Order("dimension ASC").Find(&freshOverrides).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, h.userWithMembership(updated).WithQuotaOverrides(freshOverrides))
}

func (h *Handler) patchUserProfile(c *gin.Context) {
	user, loggedIn := h.requireLogin(c)
	if !loggedIn {
		return
	}
	var input struct {
		Nickname string `json:"nickname"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	nickname, err := normalizeNickname(input.Nickname)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	if err := h.DB.Model(&models.User{}).Where("id = ?", user.ID).Update("nickname", nickname).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	user.Nickname = nickname
	h.audit("user.profile.patch", user.Email, user.Email, "")
	ok(c, gin.H{"user": h.userWithMembership(*user)})
}

func (h *Handler) deleteUser(c *gin.Context) {
	if _, ok := h.requireAdminSession(c); !ok {
		return
	}
	id, err := auth.ParseUintID(c.Param("id"))
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	var user models.User
	if err := h.DB.First(&user, "id = ?", id).Error; err != nil {
		fail(c, http.StatusNotFound, "user not found")
		return
	}
	if user.IsRoot || user.Role != models.UserRoleUser || currentUser(c).ID == user.ID {
		fail(c, http.StatusBadRequest, "cannot delete the owner or an administrator")
		return
	}
	if err := h.DB.Transaction(func(tx *gorm.DB) error {
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&user, "id = ? AND role = ? AND is_root = ?", id, models.UserRoleUser, false).Error; err != nil {
			return err
		}
		if err := checkAccountRemoval(tx, user.ID); err != nil {
			return err
		}
		// 空账号只清理自身依赖，不得级联清空个人资产。
		if _, err := remotepool.NewService(tx).RevokeForUser(user.ID, "user_deleted"); err != nil {
			return err
		}
		// owner 级远程/DNS/抽取规则（连接级 join 已随连接清理）。
		if err := tx.Where("owner_id = ?", user.ID).Delete(&models.RemoteImportLog{}).Error; err != nil {
			return err
		}
		if err := tx.Where("owner_id = ?", user.ID).Delete(&models.RemoteImportJob{}).Error; err != nil {
			return err
		}
		if err := tx.Where("owner_id = ?", user.ID).Delete(&models.RemoteRefreshLog{}).Error; err != nil {
			return err
		}
		if err := tx.Where("owner_id = ?", user.ID).Delete(&models.RemoteRefreshJob{}).Error; err != nil {
			return err
		}
		if err := tx.Where("owner_id = ?", user.ID).Delete(&models.RemoteConnectionTag{}).Error; err != nil {
			return err
		}
		if err := tx.Where("owner_id = ?", user.ID).Delete(&models.RemoteConnectionGroup{}).Error; err != nil {
			return err
		}
		if err := tx.Where("owner_id = ?", user.ID).Delete(&models.ExtractorRule{}).Error; err != nil {
			return err
		}
		var dnsAccountIDs []uint
		if err := tx.Model(&models.DNSProviderAccount{}).Where("owner_id = ?", user.ID).Pluck("id", &dnsAccountIDs).Error; err != nil {
			return err
		}
		if len(dnsAccountIDs) > 0 {
			var changeSetIDs []uint
			if err := tx.Model(&models.DNSChangeSet{}).Where("provider_account_id IN ?", dnsAccountIDs).Pluck("id", &changeSetIDs).Error; err != nil {
				return err
			}
			if len(changeSetIDs) > 0 {
				if err := tx.Where("change_set_id IN ?", changeSetIDs).Delete(&models.DNSChangeOperation{}).Error; err != nil {
					return err
				}
				if err := tx.Where("id IN ?", changeSetIDs).Delete(&models.DNSChangeSet{}).Error; err != nil {
					return err
				}
			}
			if err := tx.Where("id IN ?", dnsAccountIDs).Delete(&models.DNSProviderAccount{}).Error; err != nil {
				return err
			}
		}
		userShareLinks := tx.Model(&models.ShareLink{}).Where("owner_id = ?", user.ID)
		if err := tx.Where("share_link_id IN (?)", userShareLinks.Select("id")).Delete(&models.ShareLinkAccessLog{}).Error; err != nil {
			return err
		}
		if err := tx.Where("owner_id = ?", user.ID).Delete(&models.ShareLink{}).Error; err != nil {
			return err
		}
		if err := tx.Where("owner_id = ?", user.ID).Delete(&models.ShareLinkAccessLog{}).Error; err != nil {
			return err
		}
		endpoints := tx.Model(&models.WebhookEndpoint{}).Where("owner_id = ?", user.ID)
		if err := tx.Where("endpoint_id IN (?) OR owner_id = ?", endpoints.Select("id"), user.ID).Delete(&models.WebhookDelivery{}).Error; err != nil {
			return err
		}
		if err := tx.Where("owner_id = ?", user.ID).Delete(&models.WebhookEndpoint{}).Error; err != nil {
			return err
		}
		if err := tx.Where("owner_id = ?", user.ID).Delete(&models.APIKey{}).Error; err != nil {
			return err
		}
		if err := tx.Where("user_id = ?", user.ID).Delete(&models.Notification{}).Error; err != nil {
			return err
		}
		// 公有域保留；仅解除已删用户的 owner 引用。
		if err := tx.Model(&models.Domain{}).
			Where("owner_id = ? AND mode = ?", user.ID, models.DomainModePublic).
			Update("owner_id", nil).Error; err != nil {
			return err
		}
		return tx.Delete(&user).Error
	}); err != nil {
		if errors.Is(err, errProtectedAccount) {
			fail(c, http.StatusConflict, errProtectedAccount.Error())
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.audit("user.delete", actor(c), user.Email, "")
	ok(c, gin.H{"deleted": true})
}

func actor(c *gin.Context) string {
	if user := currentUser(c); user != nil {
		return user.Email
	}
	return "system"
}

// replaceQuotaOverrides 以请求列表为最终状态做全量替换：先删后插，
// 单条 override 提交非法 dimension / 负值 / 坏时间即整体失败回滚。
// 上限为 0 表示不限，月抵扣为 0 表示不赠送。
func replaceQuotaOverrides(tx *gorm.DB, userID uint, inputs []quotaOverrideInput) error {
	if err := tx.Where("user_id = ?", userID).Delete(&models.UserQuotaOverride{}).Error; err != nil {
		return fmt.Errorf("reset quota overrides: %w", err)
	}
	if len(inputs) == 0 {
		return nil
	}
	seen := map[string]bool{}
	overrides := make([]models.UserQuotaOverride, 0, len(inputs))
	for _, item := range inputs {
		dimension := quota.Dimension(strings.TrimSpace(item.Dimension))
		if !quota.IsValid(dimension) && dimension != quota.OverrideDomainFreeMonthly {
			return fmt.Errorf("unknown quota dimension %q", item.Dimension)
		}
		if seen[string(dimension)] {
			return fmt.Errorf("duplicate quota dimension %q", item.Dimension)
		}
		seen[string(dimension)] = true
		limit := int64(0)
		if item.Limit != nil {
			limit = *item.Limit
		}
		if limit < 0 {
			return fmt.Errorf("quota limit for %q must be zero or greater", dimension)
		}
		override := models.UserQuotaOverride{
			UserID:    userID,
			Dimension: string(dimension),
			Limit:     limit,
			Note:      strings.TrimSpace(item.Note),
		}
		if item.ExpiresAt != nil {
			value := strings.TrimSpace(*item.ExpiresAt)
			if value != "" {
				expires, err := parseRFC3339Time(value)
				if err != nil {
					return fmt.Errorf("quota override expires_at for %q must be RFC3339 or empty", dimension)
				}
				override.ExpiresAt = &expires
			}
		}
		overrides = append(overrides, override)
	}
	return tx.Create(&overrides).Error
}

func parseRFC3339Time(value string) (time.Time, error) {
	parsed, err := time.Parse(time.RFC3339, value)
	if err != nil {
		return time.Time{}, fmt.Errorf("invalid RFC3339 timestamp %q", value)
	}
	return parsed.UTC(), nil
}

func planIDLabel(planID *uint) string {
	if planID == nil {
		return "free"
	}
	return fmt.Sprintf("%d", *planID)
}

func planExpiresLabel(expiresAt *time.Time) string {
	if expiresAt == nil {
		return ""
	}
	return expiresAt.UTC().Format(time.RFC3339)
}
