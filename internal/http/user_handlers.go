package httpapi

import (
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"jovemail/internal/auth"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/remotepool"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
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
	if _, ok := h.requireAdminSession(c); !ok {
		return
	}
	page := parsePage(c.Query("page"))
	pageSize := parseLimit(c.Query("page_size"), 20, 100)
	search := strings.TrimSpace(c.Query("search"))
	role := strings.TrimSpace(c.Query("role"))
	status := strings.TrimSpace(c.Query("status"))

	db := h.DB.Model(&models.User{})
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
	if status == "enabled" {
		db = db.Where("enabled = ?", true)
	} else if status == "disabled" {
		db = db.Where("enabled = ?", false)
	}
	if planFilter := strings.TrimSpace(c.Query("plan_id")); planFilter != "" {
		switch planFilter {
		case "free":
			// 未指派或已指派 free 档都算 free 视图。
			var free models.Plan
			if err := h.DB.First(&free, "code = ?", models.PlanCodeFree).Error; err == nil {
				db = db.Where("plan_id IS NULL OR plan_id = ?", free.ID)
			} else {
				db = db.Where("plan_id IS NULL")
			}
		case "none":
			db = db.Where("plan_id IS NULL")
		default:
			planID, err := auth.ParseUintID(planFilter)
			if err != nil {
				fail(c, http.StatusBadRequest, "plan_id must be 'free', 'none', or a numeric id")
				return
			}
			db = db.Where("plan_id = ?", planID)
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
	if err := db.Order("created_at desc").Offset((page - 1) * pageSize).Limit(pageSize).Find(&users).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	h.attachPlanNames(users)
	items := userDTOs(users)
	// admin 列表视图附带 override；每页至多 100 行 × 每行一条索引查询可接受。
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
			items[i] = items[i].WithQuotaOverrides(grouped[items[i].ID])
		}
	}

	ok(c, paginatedResponse[UserDTO]{
		Items:      items,
		Page:       page,
		PerPage:    pageSize,
		Total:      total,
		TotalPages: totalPages,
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
	if strings.TrimSpace(key.KeyValue) == "" {
		fail(c, http.StatusConflict, "plain key is not recoverable; create a new key")
		return
	}
	h.audit("api_key.reveal", actor(c), key.KeyPrefix, "admin user key view")
	ok(c, gin.H{"plain_key": key.KeyValue})
}

func (h *Handler) createUser(c *gin.Context) {
	if _, ok := h.requireAdminSession(c); !ok {
		return
	}
	var input struct {
		Email      string `json:"email"`
		Nickname   string `json:"nickname"`
		Password   string `json:"password"`
		Role       string `json:"role"`
		DailyLimit int64  `json:"daily_limit"`
		TotalLimit int64  `json:"total_limit"`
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
	if role != models.UserRoleAdmin && role != models.UserRoleUser {
		fail(c, http.StatusBadRequest, "role must be 'admin' or 'user'")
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
	h.attachPlanName(&user)
	created(c, userDTO(user))
}

// quotaOverrideInput 是 patchUser 的单条 override 提交；全量替换语义下
// 请求携带的列表即最终状态。
type quotaOverrideInput struct {
	Dimension string  `json:"dimension"`
	Limit     *int64  `json:"limit"`
	ExpiresAt *string `json:"expires_at"`
	Note      string  `json:"note"`
}

func (h *Handler) patchUser(c *gin.Context) {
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
	var input struct {
		Email          string                `json:"email"`
		Nickname       *string               `json:"nickname"`
		Password       string                `json:"password"`
		Role           string                `json:"role"`
		Enabled        *bool                 `json:"enabled"`
		DailyLimit     *int64                `json:"daily_limit"`
		TotalLimit     *int64                `json:"total_limit"`
		PlanID         *uint                 `json:"plan_id"`
		PlanExpiresAt  *string               `json:"plan_expires_at"`
		QuotaOverrides *[]quotaOverrideInput `json:"quota_overrides"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if email := strings.ToLower(strings.TrimSpace(input.Email)); email != "" {
		if !strings.Contains(email, "@") {
			fail(c, http.StatusBadRequest, "valid email required")
			return
		}
		user.Email = email
	}
	if input.Nickname != nil {
		nickname, err := normalizeNickname(*input.Nickname)
		if err != nil {
			fail(c, http.StatusBadRequest, err.Error())
			return
		}
		user.Nickname = nickname
	}
	current := currentUser(c)
	if current != nil && current.ID == user.ID {
		if input.Enabled != nil && !*input.Enabled {
			fail(c, http.StatusBadRequest, "cannot disable your own account")
			return
		}
		if input.Role == models.UserRoleUser && user.Role == models.UserRoleAdmin {
			fail(c, http.StatusBadRequest, "cannot demote your own admin account")
			return
		}
	}
	if user.Role == models.UserRoleAdmin {
		removingAdmin := false
		if input.Enabled != nil && !*input.Enabled {
			removingAdmin = true
		}
		if input.Role == models.UserRoleUser {
			removingAdmin = true
		}
		if removingAdmin {
			count, err := h.enabledAdminCountExcluding(user.ID)
			if err != nil {
				fail(c, http.StatusInternalServerError, err.Error())
				return
			}
			if count == 0 {
				cannotRemoveAdminResponse(c)
				return
			}
		}
	}
	if input.Role == models.UserRoleAdmin || input.Role == models.UserRoleUser {
		user.Role = input.Role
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
		// 0 = 清空指派回退 free；非 0 必须是已存在的 plan。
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
			// resolve 按 PlanExpiresAt 已过期回落 free，指派形同未指派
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
	passwordChanged := false
	if input.Password != "" {
		if len(input.Password) < 8 {
			fail(c, http.StatusBadRequest, "password must be at least 8 characters")
			return
		}
		hash, err := auth.HashSecret(input.Password)
		if err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		user.PasswordHash = hash
		passwordChanged = true
	}
	if err := h.DB.Transaction(func(tx *gorm.DB) error {
		if input.Enabled != nil && !*input.Enabled {
			if _, err := remotepool.NewService(tx).RevokeForUser(user.ID, "user_disabled"); err != nil {
				return err
			}
		}
		// 列白名单更新：仅回写业务可变列，永不触碰 used_today/total_used/
		// month_used/public_mailbox_* 等计数列，避免与并发 Consume 的丢失更新。
		updates := map[string]interface{}{
			"email":           user.Email,
			"nickname":        user.Nickname,
			"role":            user.Role,
			"enabled":         user.Enabled,
			"daily_limit":     user.DailyLimit,
			"total_limit":     user.TotalLimit,
			"plan_id":         user.PlanID,
			"plan_expires_at": user.PlanExpiresAt,
		}
		if passwordChanged {
			updates["password_hash"] = user.PasswordHash
		}
		if err := tx.Model(&models.User{}).Where("id = ?", user.ID).Updates(updates).Error; err != nil {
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
	if passwordChanged {
		// Password re-verify export tokens must not survive a password change.
		h.exportTokenStore().RevokeAllForUser(user.ID)
	}
	h.audit("user.patch", actor(c), user.Email, "")
	var freshOverrides []models.UserQuotaOverride
	if err := h.DB.Where("user_id = ?", user.ID).Order("dimension ASC").Find(&freshOverrides).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.attachPlanName(&user)
	ok(c, userDTO(user).WithQuotaOverrides(freshOverrides))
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
	ok(c, gin.H{"user": userDTO(*user)})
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
	if current := currentUser(c); current != nil && current.ID == user.ID {
		fail(c, http.StatusBadRequest, "cannot delete your own account")
		return
	}
	if user.Role == models.UserRoleAdmin {
		count, err := h.enabledAdminCountExcluding(user.ID)
		if err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		if count == 0 {
			cannotRemoveAdminResponse(c)
			return
		}
	}
	var blobKeys []string
	var publicRemotes []publicRemoteDelete
	if h.DB.Migrator().HasTable(&models.PublicMailbox{}) {
		var publicBoxes []models.PublicMailbox
		if err := h.DB.Where("owner_id = ?", user.ID).Find(&publicBoxes).Error; err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
		for i := range publicBoxes {
			publicRemotes = append(publicRemotes, h.preparePublicRemoteDelete(publicBoxes[i]))
		}
	}
	if err := h.DB.Transaction(func(tx *gorm.DB) error {
		// 私有域归用户所有，可完整清理；公有域是共享资源，禁止因 owner 删除而级联。
		var privateDomainIDs []uint
		if err := tx.Model(&models.Domain{}).
			Where("owner_id = ? AND mode = ?", user.ID, models.DomainModePrivate).
			Pluck("id", &privateDomainIDs).Error; err != nil {
			return err
		}
		var mailboxIDs []uint
		if err := tx.Model(&models.Mailbox{}).Where("owner_id = ?", user.ID).Pluck("id", &mailboxIDs).Error; err != nil {
			return err
		}
		var mailboxEmails []string
		if err := tx.Model(&models.Mailbox{}).Where("owner_id = ?", user.ID).Pluck("email", &mailboxEmails).Error; err != nil {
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
		// 第一方消息范围：用户拥有 / 自有 mailbox / 私有域；始终排除远程导入与公共代取信。
		messageQuery := tx.Model(&models.Message{}).Where("remote_connection_id IS NULL AND public_mailbox_id IS NULL AND owner_id = ?", user.ID)
		if len(mailboxIDs) > 0 {
			messageQuery = messageQuery.Or("remote_connection_id IS NULL AND public_mailbox_id IS NULL AND mailbox_id IN ?", mailboxIDs)
		}
		if len(mailboxEmails) > 0 {
			messageQuery = messageQuery.Or("remote_connection_id IS NULL AND public_mailbox_id IS NULL AND recipient IN ?", mailboxEmails)
		}
		if len(privateDomainIDs) > 0 {
			messageQuery = messageQuery.Or("remote_connection_id IS NULL AND public_mailbox_id IS NULL AND domain_id IN ?", privateDomainIDs)
		}
		keys, err := collectMessageStorageKeys(tx, messageQuery)
		if err != nil {
			return err
		}
		blobKeys = keys
		if err := deleteMessageDependentsForQuery(tx, messageQuery); err != nil {
			return err
		}
		if err := messageQuery.Unscoped().Delete(&models.Message{}).Error; err != nil {
			return err
		}
		if tx.Migrator().HasTable(&models.PublicMailbox{}) {
			var publicBoxes []models.PublicMailbox
			if err := tx.Where("owner_id = ?", user.ID).Find(&publicBoxes).Error; err != nil {
				return err
			}
			for i := range publicBoxes {
				box := publicBoxes[i]
				query := tx.Model(&models.Message{}).Where("public_mailbox_id = ?", box.ID)
				keys, err := collectMessageStorageKeys(tx, query)
				if err != nil {
					return err
				}
				blobKeys = append(blobKeys, keys...)
				if err := deleteMessageDependentsForQuery(tx, query); err != nil {
					return err
				}
				if err := tx.Unscoped().Where("public_mailbox_id = ?", box.ID).Delete(&models.Message{}).Error; err != nil {
					return err
				}
				if err := tx.Delete(&box).Error; err != nil {
					return err
				}
			}
		}
		if tx.Migrator().HasTable(&models.PublicUserCredential{}) {
			if err := tx.Where("owner_id = ?", user.ID).Delete(&models.PublicUserCredential{}).Error; err != nil {
				return err
			}
		}
		if _, err := remotepool.NewService(tx).RevokeForUser(user.ID, "user_deleted"); err != nil {
			return err
		}
		// 远程自绑连接归用户所有；号池库存由 pool/assignment 管理，不能因用户删除而物理删除。
		var remoteConns []models.RemoteConnection
		if err := tx.Where("owner_id = ? AND (access_mode = ? OR access_mode = '' OR access_mode IS NULL)", user.ID, models.RemoteAccessModeSelfBound).Find(&remoteConns).Error; err != nil {
			return err
		}
		for i := range remoteConns {
			remoteKeys, err := h.deleteOwnedRemoteConnectionInTx(tx, user.ID, &remoteConns[i])
			if err != nil {
				return err
			}
			blobKeys = append(blobKeys, remoteKeys...)
		}
		// owner 级远程/DNS/抽取规则（连接级 join 已随连接清理）。
		if err := tx.Where("owner_id = ?", user.ID).Delete(&models.RemoteRefreshLog{}).Error; err != nil {
			return err
		}
		if err := tx.Where("owner_id = ?", user.ID).Delete(&models.RemoteRefreshJob{}).Error; err != nil {
			return err
		}
		if err := tx.Where("owner_id = ?", user.ID).Delete(&models.RemoteAutoAuthItem{}).Error; err != nil {
			return err
		}
		if err := tx.Where("owner_id = ?", user.ID).Delete(&models.RemoteAutoAuthJob{}).Error; err != nil {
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
		if err := tx.Where("owner_id = ?", user.ID).Delete(&models.Mailbox{}).Error; err != nil {
			return err
		}
		if err := tx.Where("user_id = ?", user.ID).Delete(&models.Notification{}).Error; err != nil {
			return err
		}
		if len(privateDomainIDs) > 0 {
			if err := tx.Where("domain_id IN ?", privateDomainIDs).Delete(&models.Notification{}).Error; err != nil {
				return err
			}
			if err := tx.Where("id IN ?", privateDomainIDs).Delete(&models.Domain{}).Error; err != nil {
				return err
			}
		}
		// 公有域保留；仅解除已删用户的 owner 引用。
		if err := tx.Model(&models.Domain{}).
			Where("owner_id = ? AND mode = ?", user.ID, models.DomainModePublic).
			Update("owner_id", nil).Error; err != nil {
			return err
		}
		return tx.Delete(&user).Error
	}); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.bestEffortDeleteMailBlobs(blobKeys)
	for _, item := range publicRemotes {
		h.bestEffortDeletePreparedPublicRemote(c, item)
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
// Limit 语义 0=无限（与 plan 维度一致）；首版不支持 -1 禁用语义。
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
		if !quota.IsValid(dimension) {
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
