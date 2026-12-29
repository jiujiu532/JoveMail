package quota

import (
	"errors"
	"time"

	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/sitecal"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// IsRoot 仅影响配额，不能扩大任何管理或资源权限。
func IsRoot(user *models.User) bool { return user.IsSiteRoot() }

// PlanTier 不依赖售价或前端排列。内置档位的优先级可由站长显式覆盖。
func PlanTier(p models.Plan) int {
	if p.Code == models.PlanCodeFree {
		return 0
	}
	if p.Tier > 0 {
		return p.Tier
	}
	switch p.Code {
	case models.PlanCodeMax:
		return 3
	case models.PlanCodePro:
		return 2
	default:
		return 1
	}
}

// BilledUser 在业务事务中串行化同一账号的消费、发放、持有名额和计次预占。
func BilledUser(tx *gorm.DB, id uint) (*models.User, error) {
	if id == 0 {
		return nil, gorm.ErrRecordNotFound
	}
	var user models.User
	if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&user, id).Error; err != nil {
		return nil, err
	}
	return &user, nil
}

type membershipTerms map[uint]*time.Time

// 有效期取同档至今最晚的截止时间，nil 代表永久。各来源重复引用同一档不重复加时。
func (terms membershipTerms) add(id uint, until *time.Time, now time.Time) {
	if id == 0 || (until != nil && !until.After(now)) {
		return
	}
	if prev, ok := terms[id]; !ok || (prev != nil && (until == nil || until.After(*prev))) {
		terms[id] = until
	}
}

// SQLite 存储的时间文本可能混用 UTC 与站点偏移，需按跨方言精确 UTC 时间轴比较。
// 列名只使用下方固定的模型字段。
func activeUntilExpr(db *gorm.DB, column string, now time.Time) (string, any) {
	cond, arg := sitecal.TimestampAfterExpr(db, column, now)
	return "(" + column + " IS NULL OR " + cond + ")", arg
}

func activeTermsForUsers(db *gorm.DB, users []models.User, now time.Time) (map[uint]membershipTerms, error) {
	terms := make(map[uint]membershipTerms, len(users))
	ids := make([]uint, 0, len(users))
	for _, user := range users {
		ids = append(ids, user.ID)
		terms[user.ID] = membershipTerms{}
		if user.PlanID != nil {
			terms[user.ID].add(*user.PlanID, user.PlanExpiresAt, now)
		}
	}
	if len(ids) == 0 {
		return terms, nil
	}
	if db.Migrator().HasTable(&models.UserPlanGrant{}) {
		cond, arg := activeUntilExpr(db, "expires_at", now)
		var grants []models.UserPlanGrant
		if err := db.Where("user_id IN ? AND "+cond, ids, arg).Find(&grants).Error; err != nil {
			return nil, err
		}
		for _, g := range grants {
			terms[g.UserID].add(g.PlanID, g.ExpiresAt, now)
		}
	}
	if db.Migrator().HasTable(&models.DonateRewardGrant{}) {
		cond, arg := activeUntilExpr(db, "expires_at", now)
		var grants []models.DonateRewardGrant
		if err := db.Where("user_id IN ? AND kind = ? AND "+cond, ids, models.DonateRewardKindPlan, arg).Find(&grants).Error; err != nil {
			return nil, err
		}
		for _, g := range grants {
			if g.PlanID != nil {
				terms[g.UserID].add(*g.PlanID, g.ExpiresAt, now)
			}
		}
	}
	return terms, nil
}

func activeTerms(db *gorm.DB, user *models.User, now time.Time) (membershipTerms, error) {
	terms, err := activeTermsForUsers(db, []models.User{*user}, now)
	return terms[user.ID], err
}

func outranks(a, b models.Plan) bool {
	return PlanTier(a) > PlanTier(b) || (PlanTier(a) == PlanTier(b) && a.ID < b.ID)
}

// MembershipAt 一次选定整档，停售不影响已有权益。相同等级固定选择较小的 ID。
func MembershipAt(db *gorm.DB, user *models.User, now time.Time) (*models.Plan, *time.Time, error) {
	terms, err := activeTerms(db, user, now)
	if err != nil {
		return nil, nil, err
	}
	ids := make([]uint, 0, len(terms))
	for id := range terms {
		ids = append(ids, id)
	}
	var plans []models.Plan
	if err := db.Where("code = ? OR id IN ?", models.PlanCodeFree, ids).Find(&plans).Error; err != nil {
		return nil, nil, err
	}
	chosen, until := terms.choose(plans)
	return chosen, until, nil
}

func (terms membershipTerms) choose(plans []models.Plan) (*models.Plan, *time.Time) {
	var chosen *models.Plan
	for i, p := range plans {
		if _, ok := terms[p.ID]; !ok && p.Code != models.PlanCodeFree {
			continue
		}
		if chosen == nil || outranks(p, *chosen) {
			chosen = &plans[i]
		}
	}
	if chosen == nil || chosen.Code == models.PlanCodeFree {
		return chosen, nil
	}
	return chosen, terms[chosen.ID]
}

// MembershipCatalog 仅取展示与选档字段；停售档仍可持有。
type MembershipCatalog []models.Plan

func LoadMembershipCatalog(db *gorm.DB) (MembershipCatalog, error) {
	var plans MembershipCatalog
	err := db.Select("id,code,name,tier").Order("id ASC").Find(&plans).Error
	return plans, err
}

type MembershipView struct {
	AssignedName string
	Plan         *models.Plan
	ExpiresAt    *time.Time
}

func (plans MembershipCatalog) ViewsAt(db *gorm.DB, users []models.User, now time.Time) (map[uint]MembershipView, error) {
	terms, err := activeTermsForUsers(db, users, now)
	if err != nil {
		return nil, err
	}
	views := make(map[uint]MembershipView, len(users))
	for _, user := range users {
		selected, until := terms[user.ID].choose(plans)
		view := MembershipView{Plan: selected, ExpiresAt: until}
		if user.PlanID != nil {
			for _, p := range plans {
				if p.ID == *user.PlanID {
					view.AssignedName = p.Name
					if view.AssignedName == "" {
						view.AssignedName = p.Code
					}
					break
				}
			}
		}
		views[user.ID] = view
	}
	return views, nil
}

// FilterUsersAt 在计数和分页之前筛选。目标档必须有效，且不能有排序更靠前的有效档。
// id=0 代表 Free，包含未配置免费套餐行的站点。
func (plans MembershipCatalog) FilterUsersAt(db *gorm.DB, id uint, now time.Time) *gorm.DB {
	target := models.Plan{Code: models.PlanCodeFree}
	if id != 0 {
		for _, p := range plans {
			if p.ID == id {
				target = p
				break
			}
		}
		if target.ID == 0 {
			return db.Where("1=0")
		}
	}
	var higher []uint
	for _, p := range plans {
		if outranks(p, target) {
			higher = append(higher, p.ID)
		}
	}
	// COALESCE 防止未指派时 NOT(NULL OR false) 排除本应回落的用户。
	userCond, userArg := activeUntilExpr(db, "users.plan_expires_at", now)
	grantCond, grantArg := activeUntilExpr(db, "g.expires_at", now)
	donateCond, donateArg := activeUntilExpr(db, "r.expires_at", now)
	active := `COALESCE(users.plan_id,0) IN ? AND ` + userCond + `
 OR EXISTS (SELECT 1 FROM user_plan_grants g WHERE g.user_id=users.id AND g.plan_id IN ? AND ` + grantCond + `)
 OR EXISTS (SELECT 1 FROM donate_reward_grants r WHERE r.user_id=users.id AND r.kind=? AND r.plan_id IN ? AND ` + donateCond + `)`
	if target.Code != models.PlanCodeFree {
		ids := []uint{id}
		db = db.Where("("+active+")", ids, userArg, ids, grantArg, models.DonateRewardKindPlan, ids, donateArg)
	}
	if len(higher) > 0 {
		db = db.Where("NOT ("+active+")", higher, userArg, higher, grantArg, models.DonateRewardKindPlan, higher, donateArg)
	}
	return db
}

// ExtendMembership 共用一份同档时钟。调用方在同一事务内保证本次授予编号唯一。
func ExtendMembership(tx *gorm.DB, userID, planID uint, days int64, cdkID *uint, now time.Time) (*time.Time, error) {
	return ExtendMembershipWithCalendar(tx, nil, userID, planID, days, cdkID, now)
}

// ExtendMembershipWithCalendar 在站点业务时区内按自然日历天续期会员，跨迁机不偏移。
func ExtendMembershipWithCalendar(tx *gorm.DB, cal *localday.Calendar, userID, planID uint, days int64, cdkID *uint, now time.Time) (*time.Time, error) {
	if planID == 0 || days < 0 || days > 365000 {
		return nil, errors.New("invalid membership duration or plan")
	}
	resolved, err := resolveCalendar(tx, cal)
	if err != nil {
		return nil, err
	}
	user, err := BilledUser(tx, userID)
	if err != nil {
		return nil, err
	}
	var plan models.Plan
	if err := tx.First(&plan, planID).Error; err != nil {
		return nil, err
	}
	if plan.Code == models.PlanCodeFree {
		return nil, errors.New("free plan cannot be granted")
	}
	terms, err := activeTerms(tx, user, now)
	if err != nil {
		return nil, err
	}
	prev, exists := terms[planID]
	var expiry *time.Time
	if days > 0 && (!exists || prev != nil) {
		base := now
		if prev != nil {
			base = *prev
		}
		next := resolved.AddCalendarDays(base, int(days))
		if next.Year() > 9999 {
			return nil, errors.New("membership expiry out of range")
		}
		expiry = &next
	}
	grant := models.UserPlanGrant{UserID: userID, PlanID: planID, ExpiresAt: expiry, CDKID: cdkID}
	columns := []string{"expires_at", "updated_at"}
	if cdkID != nil {
		columns = append(columns, "cdk_id")
	}
	err = tx.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "user_id"}, {Name: "plan_id"}}, DoUpdates: clause.AssignmentColumns(columns)}).Create(&grant).Error
	return expiry, err
}
