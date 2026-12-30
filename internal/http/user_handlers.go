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

type adminUsersSummaryDTO struct {
	Total    int64 `gorm:"column:total" json:"total"`
	Enabled  int64 `gorm:"column:enabled" json:"enabled"`
	Disabled int64 `gorm:"column:disabled" json:"disabled"`
	Admin    int64 `gorm:"column:admin" json:"admin"`
	// 使用 regular_users 列别名避开 PostgreSQL 保留关键字 user。
	User int64 `gorm:"column:regular_users" json:"user"`
}

type adminUsersFilter struct {
	Q             string
	Role          string
	Status        string
	PlanFilter    string
	PlanID        uint
	CreatedFrom   *time.Time
	CreatedBefore *time.Time
	Sort          string
	Direction     string
}

func parseAdminUsersQuery(c *gin.Context) (int, int, adminUsersFilter, error) {
	spec := adminUsersDatasetSpec
	page, err := parseConsolePage(c.Query("page"))
	if err != nil {
		return 0, 0, adminUsersFilter{}, err
	}
	perPage, err := parseConsolePerPageCompat(c, spec)
	if err != nil {
		return 0, 0, adminUsersFilter{}, err
	}
	q, err := parseConsoleSearchCompat(c)
	if err != nil {
		return 0, 0, adminUsersFilter{}, err
	}
	role, err := parseConsoleEnumFilter("role", c.Query("role"), spec)
	if err != nil {
		return 0, 0, adminUsersFilter{}, err
	}
	status, err := parseConsoleEnumFilter("status", c.Query("status"), spec)
	if err != nil {
		return 0, 0, adminUsersFilter{}, err
	}
	fromTime, beforeTime, err := parseConsoleTimeRange(c.Query("created_from"), c.Query("created_before"), spec)
	if err != nil {
		return 0, 0, adminUsersFilter{}, err
	}
	sortKey, direction, err := parseConsoleSort(c.Query("sort"), c.Query("direction"), spec)
	if err != nil {
		return 0, 0, adminUsersFilter{}, err
	}

	planRaw := strings.ToLower(strings.TrimSpace(c.Query("plan_id")))
	planFilter := ""
	var planID uint
	switch planRaw {
	case "", "all":
	case "none", "free":
		planFilter = planRaw
	default:
		parsedID, parseErr := auth.ParseUintID(planRaw)
		if parseErr != nil || parsedID == 0 {
			return 0, 0, adminUsersFilter{}, errors.New("plan_id must be 'all', 'free', 'none', or a numeric id")
		}
		planFilter = "id"
		planID = parsedID
	}

	return page, perPage, adminUsersFilter{
		Q:             q,
		Role:          role,
		Status:        status,
		PlanFilter:    planFilter,
		PlanID:        planID,
		CreatedFrom:   fromTime,
		CreatedBefore: beforeTime,
		Sort:          sortKey,
		Direction:     direction,
	}, nil
}

func buildAdminUsersQuery(tx *gorm.DB, manager *models.User, plans quota.MembershipCatalog, now time.Time, filter adminUsersFilter) *gorm.DB {
	query := tx.Model(&models.User{})
	if !manager.IsSiteRoot() {
		query = query.Where("users.role = ? AND users.is_root = ?", models.UserRoleUser, false)
	}
	if filter.Q != "" {
		like := likeContainsLiteral(strings.ToLower(filter.Q))
		cond := "(LOWER(users.email) LIKE ?" + likeEscapeClause +
			" OR LOWER(users.nickname) LIKE ?" + likeEscapeClause +
			" OR EXISTS (SELECT 1 FROM api_keys WHERE api_keys.owner_id = users.id AND (LOWER(api_keys.name) LIKE ?" + likeEscapeClause + " OR LOWER(api_keys.key_prefix) LIKE ?" + likeEscapeClause + "))"
		args := []any{like, like, like, like}
		if idVal, okID := parseConsolePositiveInt64(filter.Q); okID {
			cond += " OR users.id = ?"
			args = append(args, idVal)
		}
		cond += ")"
		query = query.Where(cond, args...)
	}
	if filter.Role != "" {
		query = query.Where("users.role = ?", filter.Role)
	}
	switch filter.Status {
	case "enabled":
		query = query.Where("users.enabled = ?", true)
	case "disabled":
		query = query.Where("users.enabled = ?", false)
	}
	switch filter.PlanFilter {
	case "none":
		query = quota.FilterUsersWithoutManualAt(query, now)
	case "free":
		query = plans.FilterUsersAt(query, 0, now)
	case "id":
		query = plans.FilterUsersAt(query, filter.PlanID, now)
	}
	return applyConsoleTimeRange(query, "users.created_at", filter.CreatedFrom, filter.CreatedBefore)
}

func applyAdminUsersOrder(tx *gorm.DB, sortKey, direction string) *gorm.DB {
	dir := "DESC"
	if direction == "asc" {
		dir = "ASC"
	}
	switch sortKey {
	case "email":
		return tx.Order("LOWER(users.email) " + dir + ", users.id " + dir)
	case "used_today":
		return tx.Order("users.used_today " + dir + ", users.id " + dir)
	case "total_used":
		return tx.Order("users.total_used " + dir + ", users.id " + dir)
	case "last_used_at":
		return tx.Order("CASE WHEN users.last_used_at IS NULL THEN 1 ELSE 0 END ASC, " + consoleTimestampOrderExpr(tx, "users.last_used_at") + " " + dir + ", users.id " + dir)
	case "id":
		return tx.Order("users.id " + dir)
	default:
		return tx.Order(consoleTimestampOrderExpr(tx, "users.created_at") + " " + dir + ", users.id " + dir)
	}
}

func (h *Handler) listUsers(c *gin.Context) {
	manager, allowed := h.requireAdminSession(c)
	if !allowed {
		return
	}
	page, perPage, filter, err := parseAdminUsersQuery(c)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}

	// 筛选也覆盖已下架但仍有效的档位，只返回标识和展示名。
	type planOption struct {
		ID   uint   `json:"id"`
		Code string `json:"code"`
		Name string `json:"name"`
	}

	now := h.now()
	cal := h.calendar()
	var (
		total      int64
		totalPages int
		summary    adminUsersSummaryDTO
		items      []UserDTO
		options    []planOption
	)
	if err := withReadView(h.DB, func(tx *gorm.DB) error {
		plans, loadErr := quota.LoadMembershipCatalog(tx)
		if loadErr != nil {
			return loadErr
		}
		options = make([]planOption, 0, len(plans))
		for _, p := range plans {
			options = append(options, planOption{ID: p.ID, Code: p.Code, Name: p.Name})
		}

		base := buildAdminUsersQuery(tx, manager, plans, now, filter)
		if err := base.Session(&gorm.Session{}).
			Select(
				"COUNT(*) AS total, "+
					"COALESCE(SUM(CASE WHEN users.enabled = ? THEN 1 ELSE 0 END), 0) AS enabled, "+
					"COALESCE(SUM(CASE WHEN users.enabled = ? THEN 1 ELSE 0 END), 0) AS disabled, "+
					"COALESCE(SUM(CASE WHEN users.role = ? THEN 1 ELSE 0 END), 0) AS admin, "+
					"COALESCE(SUM(CASE WHEN users.role = ? THEN 1 ELSE 0 END), 0) AS regular_users",
				true,
				false,
				models.UserRoleAdmin,
				models.UserRoleUser,
			).
			Scan(&summary).Error; err != nil {
			return err
		}

		total = summary.Total
		totalPages = pageCount(total, perPage)
		if page > totalPages {
			page = totalPages
		}
		if total == 0 {
			items = []UserDTO{}
			return nil
		}

		var users []models.User
		if err := applyAdminUsersOrder(base.Session(&gorm.Session{}), filter.Sort, filter.Direction).
			Offset((page - 1) * perPage).
			Limit(perPage).
			Find(&users).Error; err != nil {
			return err
		}
		views, err := plans.ViewsAt(tx, users, now)
		if err != nil {
			return err
		}
		items = userDTOsWithCalendar(users, cal, now)
		userIDs := make([]uint, 0, len(users))
		for _, item := range users {
			userIDs = append(userIDs, item.ID)
		}
		if len(userIDs) > 0 {
			var overrides []models.UserQuotaOverride
			if err := tx.Where("user_id IN ?", userIDs).Order("user_id ASC, dimension ASC").Find(&overrides).Error; err != nil {
				return err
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
		return nil
	}); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	if items == nil {
		items = []UserDTO{}
	}
	if options == nil {
		options = []planOption{}
	}

	ok(c, struct {
		paginatedResponse[UserDTO]
		Summary     adminUsersSummaryDTO `json:"summary"`
		PlanOptions []planOption         `json:"plan_options"`
	}{
		paginatedResponse: paginatedResponse[UserDTO]{Items: items, Page: page, PerPage: perPage, Total: total, TotalPages: totalPages},
		Summary:           summary,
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
	AdminPermissions json.RawMessage `json:"admin_permissions"`
	Role             json.RawMessage `json:"role"`
	Enabled          *bool           `json:"enabled"`
	DailyLimit       *int64          `json:"daily_limit"`
	TotalLimit       *int64          `json:"total_limit"`
	// PlanID 与 PlanExpiresAt 均采用 json.RawMessage，区分缺省与显式传值（含 0 / null / ""），
	// 确保 PATCH /api/admin/users/:id 只要携带任一键即返回 400 零副作用。
	PlanID         json.RawMessage       `json:"plan_id"`
	PlanExpiresAt  json.RawMessage       `json:"plan_expires_at"`
	QuotaOverrides *[]quotaOverrideInput `json:"quota_overrides"`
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
	if err := h.DB.Transaction(func(tx *gorm.DB) error {
		if input.Enabled != nil && !*input.Enabled {
			if _, err := remotepool.NewService(tx).RevokeForUser(user.ID, "user_disabled"); err != nil {
				return err
			}
		}
		// 只更新提交过的资料与配额旋钮，普通资料 PATCH 绝不触碰会员排期或隐式重置日限。
		updates := map[string]any{}
		if input.Nickname != nil {
			updates["nickname"] = user.Nickname
		}
		if input.Enabled != nil {
			updates["enabled"] = user.Enabled
		}
		if input.DailyLimit != nil {
			updates["daily_limit"] = user.DailyLimit
		}
		if input.TotalLimit != nil {
			updates["total_limit"] = user.TotalLimit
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
