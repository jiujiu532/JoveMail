package quota

import (
	"encoding/json"
	"fmt"
	"time"

	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/sitecal"

	"gorm.io/gorm"
)

// resolutionContext 保存同一账号的整档与覆盖结果。
type resolutionContext struct {
	user     *models.User
	quotaMap map[Dimension]int64
}

// Resolve 计算用户全部维度的有效配额视图（含 Used 统计）。
// Root 豁免由调用方判断，普通管理员依照有效额度执行。
func Resolve(db *gorm.DB, userID uint) ([]Effective, error) {
	return ResolveWithCalendar(db, nil, userID, time.Now())
}

// ResolveWithCalendar 以单次采样 asOf 与显式站点业务日历计算全部维度配额，杜绝跨午夜分裂。
func ResolveWithCalendar(db *gorm.DB, cal *localday.Calendar, userID uint, asOf time.Time) ([]Effective, error) {
	if asOf.IsZero() {
		asOf = time.Now()
	}
	resolved, err := resolveCalendar(db, cal)
	if err != nil {
		return nil, err
	}
	ctx, err := loadResolutionContext(db, userID, asOf)
	if err != nil {
		return nil, err
	}
	out := make([]Effective, 0, len(AllDimensions()))
	for _, dim := range AllDimensions() {
		eff, err := effectiveFor(db, resolved, ctx, dim, asOf)
		if err != nil {
			return nil, err
		}
		out = append(out, eff)
	}
	return out, nil
}

// ResolveDimension 计算单个维度的有效配额视图（Used 按维度来源取数）。
func ResolveDimension(db *gorm.DB, userID uint, dim Dimension) (Effective, error) {
	return ResolveDimensionWithCalendar(db, nil, userID, dim, time.Now())
}

// ResolveDimensionWithCalendar 以单次采样 asOf 与显式站点业务日历计算单个维度配额。
func ResolveDimensionWithCalendar(db *gorm.DB, cal *localday.Calendar, userID uint, dim Dimension, asOf time.Time) (Effective, error) {
	if !IsValid(dim) {
		return Effective{}, fmt.Errorf("quota: unknown dimension %q", dim)
	}
	if asOf.IsZero() {
		asOf = time.Now()
	}
	resolved, err := resolveCalendar(db, cal)
	if err != nil {
		return Effective{}, err
	}
	ctx, err := loadResolutionContext(db, userID, asOf)
	if err != nil {
		return Effective{}, err
	}
	return effectiveFor(db, resolved, ctx, dim, asOf)
}

// ResolveDomainMailboxDailyBatch 在单次批量查询内计算一组用户的域名邮箱日配额视图，
// 与逐用户 ResolveDimensionWithCalendar(..., DimDomainMailboxDaily, asOf) 口径完全一致，
// 用于管理端额度告警等全表扫描读模型消除 N+1 查询。
func ResolveDomainMailboxDailyBatch(db *gorm.DB, cal *localday.Calendar, users []models.User, asOf time.Time) (map[uint]Effective, error) {
	if asOf.IsZero() {
		asOf = time.Now()
	}
	resolved, err := resolveCalendar(db, cal)
	if err != nil {
		return nil, err
	}
	out := make(map[uint]Effective, len(users))
	if len(users) == 0 {
		return out, nil
	}

	userIDs := make([]uint, 0, len(users))
	needAdminFloor := false
	for i := range users {
		u := users[i]
		if u.ID == 0 || IsRoot(&u) {
			continue
		}
		userIDs = append(userIDs, u.ID)
		if u.Enabled && u.Role == models.UserRoleAdmin && models.HasBusinessAdminPermission(u.AdminPermissions) {
			needAdminFloor = true
		}
	}
	userIDs = uniqueNonZeroUints(userIDs)
	if len(userIDs) == 0 {
		return out, nil
	}

	session := db.Session(&gorm.Session{NewDB: true})
	ds, err := loadEntitlementDataset(session, userIDs)
	if err != nil {
		return nil, err
	}

	var adminFloorLimit int64
	if needAdminFloor {
		floorMap, err := loadAdminFloorQuotaMap(session)
		if err != nil {
			return nil, err
		}
		adminFloorLimit = floorMap[DimDomainMailboxDaily]
	}

	addonExtra := make(map[uint]int64)
	if session.Migrator().HasTable(&models.UserAddonGrant{}) {
		cond, arg := sitecal.TimestampAfterExpr(session, "expires_at", asOf)
		if err := forEachUintChunk(userIDs, func(chunk []uint) error {
			var grants []models.UserAddonGrant
			if err := session.Where("user_id IN ? AND dimension = ? AND "+cond, chunk, string(DimDomainMailboxDaily), arg).Find(&grants).Error; err != nil {
				return fmt.Errorf("quota: batch load addon grants: %w", err)
			}
			for _, g := range grants {
				if g.Extra > 0 {
					addonExtra[g.UserID] += g.Extra
				}
			}
			return nil
		}); err != nil {
			return nil, err
		}
	}

	donateExtra := make(map[uint]int64)
	if session.Migrator().HasTable(&models.DonateRewardGrant{}) {
		cond, arg := sitecal.TimestampAfterExpr(session, "expires_at", asOf)
		if err := forEachUintChunk(userIDs, func(chunk []uint) error {
			var grants []models.DonateRewardGrant
			if err := session.Where("user_id IN ? AND kind = ? AND dimension = ? AND (expires_at IS NULL OR "+cond+")", chunk, models.DonateRewardKindQuotaDelta, string(DimDomainMailboxDaily), arg).Find(&grants).Error; err != nil {
				return fmt.Errorf("quota: batch load donate quota grants: %w", err)
			}
			for _, g := range grants {
				if g.Delta > 0 {
					donateExtra[g.UserID] += g.Delta
				}
			}
			return nil
		}); err != nil {
			return nil, err
		}
	}

	overrideLimit := make(map[uint]int64)
	hasOverride := make(map[uint]bool)
	if err := forEachUintChunk(userIDs, func(chunk []uint) error {
		var overrides []models.UserQuotaOverride
		if err := session.Where("user_id IN ? AND dimension = ?", chunk, string(DimDomainMailboxDaily)).Find(&overrides).Error; err != nil {
			return fmt.Errorf("quota: batch load overrides: %w", err)
		}
		for _, ov := range overrides {
			if OverrideActiveAt(ov, asOf) {
				overrideLimit[ov.UserID] = ov.Limit
				hasOverride[ov.UserID] = true
			}
		}
		return nil
	}); err != nil {
		return nil, err
	}

	// 按 (plan_id, benefit_id) 缓存已解析的 quota_json，避免重复反序列化。
	type planQuotaKey struct {
		planID    uint
		benefitID uint
	}
	parsedLimitCache := make(map[planQuotaKey]int64, len(ds.plansByID)+len(ds.benefitsByID))
	resetAt := resetAtFor(resolved, DimDomainMailboxDaily, asOf)

	for i := range users {
		u := users[i]
		if u.ID == 0 || IsRoot(&u) {
			continue
		}
		proj, err := projectUserFromDataset(ds, u.ID, asOf)
		if err != nil {
			return nil, err
		}
		var limit int64
		if proj.Plan != nil {
			var bid uint
			if proj.BenefitID != nil {
				bid = *proj.BenefitID
			}
			key := planQuotaKey{planID: proj.Plan.ID, benefitID: bid}
			if cached, ok := parsedLimitCache[key]; ok {
				limit = cached
			} else {
				qm, err := parsePlanQuotaMap(proj.Plan)
				if err != nil {
					return nil, err
				}
				limit = qm[DimDomainMailboxDaily]
				parsedLimitCache[key] = limit
			}
		}
		if u.Enabled && u.Role == models.UserRoleAdmin && models.HasBusinessAdminPermission(u.AdminPermissions) {
			if limit > 0 && adminFloorLimit > limit {
				limit = adminFloorLimit
			}
		}
		if limit > 0 {
			limit += addonExtra[u.ID]
			limit += donateExtra[u.ID]
		}
		if hasOverride[u.ID] {
			limit = overrideLimit[u.ID]
		}
		used := UsedDomainMailboxDailyWithCalendar(resolved, &u, asOf)
		out[u.ID] = Effective{
			Dimension: DimDomainMailboxDaily,
			Limit:     limit,
			Used:      used,
			Remaining: remainingFor(limit, used),
			ResetAt:   resetAt,
		}
	}
	return out, nil
}

func loadAdminFloorQuotaMap(db *gorm.DB) (map[Dimension]int64, error) {
	session := db.Session(&gorm.Session{NewDB: true})
	var plus models.Plan
	res := session.Select("id", "code", "tier", "quota_json", "domain_free_monthly", "rental_discount_bps", "current_benefit_id").
		Where("code = ? AND is_active = ?", models.PlanCodePlus, true).
		Limit(1).
		Find(&plus)
	if res.Error != nil || res.RowsAffected == 0 {
		return map[Dimension]int64{}, res.Error
	}
	if plus.CurrentBenefitID != nil && *plus.CurrentBenefitID > 0 && session.Migrator().HasTable(&models.PlanBenefitVersion{}) {
		benefit, err := LoadPlanBenefitVersion(session, plus.ID, *plus.CurrentBenefitID)
		if err != nil {
			return nil, err
		}
		plus = ApplyBenefitVersionToPlan(plus, *benefit)
	}
	return parsePlanQuotaMap(&plus)
}

func loadResolutionContext(db *gorm.DB, userID uint, now time.Time) (*resolutionContext, error) {
	var user models.User
	if err := db.First(&user, "id = ?", userID).Error; err != nil {
		return nil, fmt.Errorf("quota: load user %d: %w", userID, err)
	}
	quotaMap, err := effectiveQuotaMap(db, &user, now)
	if err != nil {
		return nil, err
	}
	return &resolutionContext{user: &user, quotaMap: quotaMap}, nil
}

// effectiveQuotaMap 折算有效上限（handler 禁止直读 plans / grants / overrides）。
//
// 先选最高有效整档，再叠加有限维度的赠额与单人覆盖。存储加油包保留原有后置逻辑。
func effectiveQuotaMap(db *gorm.DB, user *models.User, now time.Time) (map[Dimension]int64, error) {
	plan, _, err := MembershipAt(db, user, now)
	if err != nil {
		return nil, err
	}
	base, err := parsePlanQuotaMap(plan)
	if err != nil {
		return nil, err
	}

	if user.Enabled && user.Role == models.UserRoleAdmin && !IsRoot(user) && models.HasBusinessAdminPermission(user.AdminPermissions) {
		if err := applyAdminFloor(db, base); err != nil {
			return nil, err
		}
	}
	if err := applyUnexpiredAddonGrants(db, user.ID, now, base); err != nil {
		return nil, err
	}
	if err := applyUnexpiredDonateQuotaDeltas(db, user.ID, now, base); err != nil {
		return nil, err
	}

	var overrides []models.UserQuotaOverride
	if err := db.Where("user_id = ?", user.ID).Find(&overrides).Error; err != nil {
		return nil, fmt.Errorf("quota: load overrides for user %d: %w", user.ID, err)
	}
	for _, override := range overrides {
		dim := Dimension(override.Dimension)
		if IsValid(dim) && OverrideActiveAt(override, now) {
			base[dim] = override.Limit
		}
	}
	return base, nil
}

// OverrideActiveAt 按绝对时刻判断个人覆盖，避免 SQLite 对不同时区的时间文本按字典序比较。
func OverrideActiveAt(override models.UserQuotaOverride, now time.Time) bool {
	return override.ExpiresAt == nil || override.ExpiresAt.After(now)
}

// 管理员保底仅借用本站 Plus 的基础数量和调用配额，不授予该套餐或消费权限。
// 只提高已有有限数量，缺键、无限和更高的个人权益保持原值。个人覆盖在保底后生效。
func applyAdminFloor(db *gorm.DB, base map[Dimension]int64) error {
	floor, err := loadAdminFloorQuotaMap(db)
	if err != nil || len(floor) == 0 {
		return err
	}
	for _, dim := range []Dimension{
		DimMailboxesTotal, DimDomainMailboxDaily, DimDomainMailboxBatch, DimDomains, DimRemoteConnections,
		DimAdvancedLeaseTotal, DimAdvancedLeaseDaily, DimAdvancedLeaseBatch, DimAPIKeys, DimAPICallDaily, DimAPICallMonthly,
		DimWebhooks, DimWebhookDeliveriesDaily, DimShareLinks,
	} {
		if base[dim] > 0 && floor[dim] > base[dim] {
			base[dim] = floor[dim]
		}
	}
	return nil
}

func applyUnexpiredAddonGrants(db *gorm.DB, userID uint, now time.Time, base map[Dimension]int64) error {
	if !db.Migrator().HasTable(&models.UserAddonGrant{}) {
		return nil
	}
	cond, arg := sitecal.TimestampAfterExpr(db, "expires_at", now)
	var grants []models.UserAddonGrant
	if err := db.Where("user_id = ? AND "+cond, userID, arg).Find(&grants).Error; err != nil {
		return fmt.Errorf("quota: load addon grants for user %d: %w", userID, err)
	}
	for _, grant := range grants {
		dim := Dimension(grant.Dimension)
		if !IsValid(dim) || dim == DimStorageBytes || grant.Extra <= 0 || base[dim] <= 0 {
			continue
		}
		base[dim] += grant.Extra
	}
	return nil
}

func applyUnexpiredDonateQuotaDeltas(db *gorm.DB, userID uint, now time.Time, base map[Dimension]int64) error {
	if !db.Migrator().HasTable(&models.DonateRewardGrant{}) {
		return nil
	}
	cond, arg := sitecal.TimestampAfterExpr(db, "expires_at", now)
	var grants []models.DonateRewardGrant
	if err := db.Where("user_id = ? AND kind = ? AND (expires_at IS NULL OR "+cond+")", userID, models.DonateRewardKindQuotaDelta, arg).Find(&grants).Error; err != nil {
		return fmt.Errorf("quota: load donate quota grants for user %d: %w", userID, err)
	}
	for _, grant := range grants {
		dim := Dimension(grant.Dimension)
		if !IsValid(dim) || grant.Delta <= 0 || base[dim] <= 0 {
			continue
		}
		base[dim] += grant.Delta
	}
	return nil
}

func parsePlanQuotaMap(plan *models.Plan) (map[Dimension]int64, error) {
	out := map[Dimension]int64{}
	if plan == nil {
		return out, nil
	}
	var raw map[string]int64
	if err := json.Unmarshal([]byte(plan.QuotaJSON), &raw); err != nil {
		return nil, fmt.Errorf("quota: parse plan %d quota_json: %w", plan.ID, err)
	}
	for key, value := range raw {
		dim := Dimension(key)
		if IsValid(dim) {
			out[dim] = value
		}
	}
	return out, nil
}

// 源域名不再有独立日限。既有个人 API 日限仍是额外上限。
func dimensionLimit(ctx *resolutionContext, dim Dimension) int64 {
	limit := ctx.quotaMap[dim]
	switch dim {
	case DimAPICallDaily:
		return minPositive(limit, ctx.user.DailyLimit)
	default:
		return limit
	}
}

func effectiveFor(db *gorm.DB, cal *localday.Calendar, ctx *resolutionContext, dim Dimension, asOf time.Time) (Effective, error) {
	limit := dimensionLimit(ctx, dim)
	if dim == DimStorageBytes && limit > 0 {
		limit += extraStorageBytes(db, ctx.user.ID)
	}
	used, err := usedFor(db, cal, ctx, dim, asOf)
	if err != nil {
		return Effective{}, err
	}
	return Effective{
		Dimension: dim,
		Limit:     limit,
		Used:      used,
		Remaining: remainingFor(limit, used),
		ResetAt:   resetAtFor(cal, dim, asOf),
	}, nil
}

func usedFor(db *gorm.DB, cal *localday.Calendar, ctx *resolutionContext, dim Dimension, now time.Time) (int64, error) {
	user := ctx.user
	switch dim {
	case DimAPICallDaily:
		if user.LastUsedAt == nil || !cal.SameDay(*user.LastUsedAt, now) {
			return 0, nil
		}
		return user.UsedToday, nil
	case DimAPICallMonthly:
		if user.MonthKey != cal.MonthKey(now) {
			return 0, nil
		}
		return user.MonthUsed, nil
	case DimMailboxesTotal:
		count, err := CountUnexpiredMailboxes(db, user.ID, now)
		if err != nil {
			return 0, err
		}
		return count + user.QuotaForfeitMailboxes, nil
	case DimDomains:
		count, err := countOwner(db, &models.Domain{}, user.ID)
		if err != nil {
			return 0, err
		}
		return count + user.QuotaForfeitDomains, nil
	case DimDomainMailboxDaily:
		return UsedDomainMailboxDailyWithCalendar(cal, user, now), nil
	case DimAdvancedLeaseTotal:
		if !db.Migrator().HasTable(&models.RemotePoolAssignment{}) {
			return 0, nil
		}
		return CountActiveUnexpiredLeases(db, user.ID, now)
	case DimAdvancedLeaseDaily:
		return UsedAdvancedLeaseDailyWithCalendar(cal, user, now), nil
	case DimDomainRPS:
		return UsedDomainRPS(user, now), nil
	case DimAdvancedRPS:
		return UsedAdvancedRPS(user, now), nil
	case DimAPIKeys:
		return countOwner(db, &models.APIKey{}, user.ID)
	case DimWebhooks:
		return countOwner(db, &models.WebhookEndpoint{}, user.ID)
	case DimShareLinks:
		// 吊销的分享不再提供访问能力，不占套餐额度（软删行同样被 GORM 默认
		// scope 排除）。
		var count int64
		if err := db.Model(&models.ShareLink{}).
			Where("owner_id = ? AND revoked_at IS NULL", user.ID).
			Count(&count).Error; err != nil {
			return 0, fmt.Errorf("quota: count share links: %w", err)
		}
		return count, nil
	case DimRemoteConnections:
		return countOwner(db, &models.RemoteConnection{}, user.ID)
	case DimWebhookDeliveriesDaily:
		dayStart, _ := cal.DayBounds(now)
		cond, arg := sitecal.TimestampAtOrAfterExpr(db, "created_at", dayStart)
		var count int64
		if err := db.Model(&models.WebhookDelivery{}).
			Where("owner_id = ? AND "+cond, user.ID, arg).
			Count(&count).Error; err != nil {
			return 0, fmt.Errorf("quota: count webhook deliveries: %w", err)
		}
		return count, nil
	case DimStorageBytes:
		return countedUsedBytes(db, user.ID)
	default:
		// mailbox_retention_days / message_size_mb 是静态型旋钮，暂无用量计数器。
		return 0, nil
	}
}

// countOwner 统计各数量型维度的属主行数。
func countOwner(db *gorm.DB, model interface{}, ownerID uint) (int64, error) {
	var count int64
	if err := db.Model(model).Where("owner_id = ?", ownerID).Count(&count).Error; err != nil {
		return 0, fmt.Errorf("quota: count %T: %w", model, err)
	}
	return count, nil
}
