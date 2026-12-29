package quota

import (
	"fmt"
	"sort"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/sitecal"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// IsRoot 仅影响配额，不能扩大任何管理或资源权限。
func IsRoot(user *models.User) bool { return user.IsSiteRoot() }

// PlanTier 不依赖售价或前端排列。内置档位的优先级可由站长显式覆盖。
func PlanTier(p models.Plan) int {
	return models.CanonicalPlanTier(p.Code, p.Tier)
}

// BilledUser 在业务事务中串行化同一账号的消费、发放、持有名额和计次预占。
// PostgreSQL 使用行级 FOR UPDATE 锁；SQLite 在事务内先执行无副作用 UPDATE 提前拿到写锁，
// 防止多连接 WAL 下读升写触发 SQLITE_BUSY。
func BilledUser(tx *gorm.DB, id uint) (*models.User, error) {
	if id == 0 {
		return nil, gorm.ErrRecordNotFound
	}
	if !sitecal.IsPostgres(tx) {
		if err := tx.Session(&gorm.Session{NewDB: true}).
			Exec("UPDATE users SET updated_at = updated_at WHERE id = ?", id).Error; err != nil {
			return nil, err
		}
	}
	var user models.User
	q := tx.Session(&gorm.Session{NewDB: true})
	if sitecal.IsPostgres(q) {
		q = q.Clauses(clause.Locking{Strength: "UPDATE"})
	}
	if err := q.First(&user, id).Error; err != nil {
		return nil, err
	}
	return &user, nil
}

type entitlementDataset struct {
	plansByID     map[uint]models.Plan
	freePlan      *models.Plan
	benefitsByID  map[uint]models.PlanBenefitVersion
	grantsByUser  map[uint][]models.MembershipGrant
	schedsByUser  map[uint][]models.MembershipSchedule
	revokedGrants map[uint]bool
}

const entitlementBatchChunkSize = 500

func uniqueNonZeroUints(ids []uint) []uint {
	if len(ids) == 0 {
		return nil
	}
	seen := make(map[uint]struct{}, len(ids))
	out := make([]uint, 0, len(ids))
	for _, id := range ids {
		if id == 0 {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	return out
}

func forEachUintChunk(ids []uint, fn func(chunk []uint) error) error {
	for start := 0; start < len(ids); start += entitlementBatchChunkSize {
		end := start + entitlementBatchChunkSize
		if end > len(ids) {
			end = len(ids)
		}
		if err := fn(ids[start:end]); err != nil {
			return err
		}
	}
	return nil
}

func loadEntitlementDataset(db *gorm.DB, userIDs []uint) (*entitlementDataset, error) {
	session := db.Session(&gorm.Session{NewDB: true})
	ds := &entitlementDataset{
		plansByID:     map[uint]models.Plan{},
		benefitsByID:  map[uint]models.PlanBenefitVersion{},
		grantsByUser:  map[uint][]models.MembershipGrant{},
		schedsByUser:  map[uint][]models.MembershipSchedule{},
		revokedGrants: map[uint]bool{},
	}

	var plans []models.Plan
	if session.Migrator().HasTable(&models.Plan{}) {
		if err := session.Order("id ASC").Find(&plans).Error; err != nil {
			return nil, err
		}
		for i := range plans {
			p := plans[i]
			ds.plansByID[p.ID] = p
			if p.Code == models.PlanCodeFree {
				cp := p
				ds.freePlan = &cp
			}
		}
	}

	hasBenefitTable := session.Migrator().HasTable(&models.PlanBenefitVersion{})
	hasSchedule := hasBenefitTable &&
		session.Migrator().HasTable(&models.MembershipSchedule{}) &&
		session.Migrator().HasTable(&models.MembershipGrant{})

	benefitIDSet := map[uint]struct{}{}
	if ds.freePlan != nil && ds.freePlan.CurrentBenefitID != nil && *ds.freePlan.CurrentBenefitID > 0 {
		benefitIDSet[*ds.freePlan.CurrentBenefitID] = struct{}{}
	}

	uniqueUsers := uniqueNonZeroUints(userIDs)
	if hasSchedule && len(uniqueUsers) > 0 {
		if err := forEachUintChunk(uniqueUsers, func(chunk []uint) error {
			var scheds []models.MembershipSchedule
			if err := session.Where("user_id IN ?", chunk).
				Order("user_id ASC, plan_id ASC, lane ASC, sequence ASC").
				Find(&scheds).Error; err != nil {
				return err
			}
			for _, s := range scheds {
				ds.schedsByUser[s.UserID] = append(ds.schedsByUser[s.UserID], s)
			}
			return nil
		}); err != nil {
			return nil, err
		}

		grantIDs := make([]uint, 0)
		if err := forEachUintChunk(uniqueUsers, func(chunk []uint) error {
			var grants []models.MembershipGrant
			if err := session.Where("user_id IN ?", chunk).
				Order("user_id ASC, id ASC").
				Find(&grants).Error; err != nil {
				return err
			}
			for _, g := range grants {
				ds.grantsByUser[g.UserID] = append(ds.grantsByUser[g.UserID], g)
				grantIDs = append(grantIDs, g.ID)
				benefitIDSet[g.BenefitID] = struct{}{}
			}
			return nil
		}); err != nil {
			return nil, err
		}

		if len(grantIDs) > 0 && session.Migrator().HasTable(&models.MembershipRevocation{}) {
			if err := forEachUintChunk(grantIDs, func(chunk []uint) error {
				var revokedIDs []uint
				if err := session.Model(&models.MembershipRevocation{}).
					Where("grant_id IN ?", chunk).
					Pluck("grant_id", &revokedIDs).Error; err != nil {
					return err
				}
				for _, gid := range revokedIDs {
					ds.revokedGrants[gid] = true
				}
				return nil
			}); err != nil {
				return nil, err
			}
		}
	}

	if len(benefitIDSet) > 0 && hasBenefitTable {
		benefitIDs := make([]uint, 0, len(benefitIDSet))
		for id := range benefitIDSet {
			benefitIDs = append(benefitIDs, id)
		}
		if err := forEachUintChunk(benefitIDs, func(chunk []uint) error {
			var benefits []models.PlanBenefitVersion
			if err := session.Where("id IN ?", chunk).Find(&benefits).Error; err != nil {
				return err
			}
			for _, b := range benefits {
				ds.benefitsByID[b.ID] = b
			}
			return nil
		}); err != nil {
			return nil, err
		}
	}

	return ds, nil
}

type planCandidate struct {
	plan             models.Plan
	benefit          models.PlanBenefitVersion
	grant            models.MembershipGrant
	schedule         models.MembershipSchedule
	segmentEnd       *time.Time
	timedQueueEnd    *time.Time
	hasPermanentBase bool
}

func candidateOutranks(a, b planCandidate) bool {
	if a.benefit.EffectiveTier != b.benefit.EffectiveTier {
		return a.benefit.EffectiveTier > b.benefit.EffectiveTier
	}
	return a.plan.ID < b.plan.ID
}

func projectUserFromDataset(ds *entitlementDataset, userID uint, asOf time.Time) (MembershipProjection, error) {
	asOfUTC := asOf.UTC()
	proj := MembershipProjection{
		AsOf:          asOfUTC,
		SourceSummary: []MembershipSourceSummary{},
	}

	grants := ds.grantsByUser[userID]
	grantByID := make(map[uint]models.MembershipGrant, len(grants))
	for _, g := range grants {
		grantByID[g.ID] = g
	}

	scheds := ds.schedsByUser[userID]
	schedByGrantID := make(map[uint]models.MembershipSchedule, len(scheds))
	basesByPlan := map[uint][]models.MembershipSchedule{}
	timedByPlan := map[uint][]models.MembershipSchedule{}
	planIDSet := map[uint]struct{}{}

	for _, s := range scheds {
		schedByGrantID[s.GrantID] = s
		planIDSet[s.PlanID] = struct{}{}
		switch s.Lane {
		case models.EntitlementLaneBase:
			if s.EndAt != nil {
				return MembershipProjection{}, fmt.Errorf("%w: base schedule grant %d has non-null end_at", ErrEntitlementIntegrity, s.GrantID)
			}
			basesByPlan[s.PlanID] = append(basesByPlan[s.PlanID], s)
		case models.EntitlementLaneTimed:
			timedByPlan[s.PlanID] = append(timedByPlan[s.PlanID], s)
		default:
			return MembershipProjection{}, fmt.Errorf("%w: unknown schedule lane %q", ErrEntitlementIntegrity, s.Lane)
		}
	}

	planIDs := make([]uint, 0, len(planIDSet))
	for pid := range planIDSet {
		planIDs = append(planIDs, pid)
	}
	sort.Slice(planIDs, func(i, j int) bool { return planIDs[i] < planIDs[j] })

	var winner *planCandidate
	var bestManual *planCandidate
	var nextChange *time.Time
	trackNext := func(t time.Time) {
		tu := t.UTC()
		if !tu.After(asOfUTC) {
			return
		}
		if nextChange == nil || tu.Before(*nextChange) {
			cp := tu
			nextChange = &cp
		}
	}

	for _, pid := range planIDs {
		planRow, ok := ds.plansByID[pid]
		if !ok {
			return MembershipProjection{}, fmt.Errorf("%w: plan %d referenced by schedule is missing", ErrEntitlementIntegrity, pid)
		}
		timed := timedByPlan[pid]
		if err := validateTimedSchedulesIntegrity(timed); err != nil {
			return MembershipProjection{}, err
		}
		bases := basesByPlan[pid]

		var activeTimed *models.MembershipSchedule
		var timedQueueEnd *time.Time
		for i := range timed {
			seg := timed[i]
			trackNext(seg.StartAt)
			if seg.EndAt != nil {
				trackNext(*seg.EndAt)
				if seg.EndAt.After(asOfUTC) && (timedQueueEnd == nil || seg.EndAt.After(*timedQueueEnd)) {
					e := seg.EndAt.UTC()
					timedQueueEnd = &e
				}
				if !asOfUTC.Before(seg.StartAt) && asOfUTC.Before(*seg.EndAt) {
					if activeTimed != nil {
						return MembershipProjection{}, fmt.Errorf("%w: overlapping active timed schedules on plan %d", ErrEntitlementIntegrity, pid)
					}
					cp := seg
					activeTimed = &cp
				}
			}
		}

		var activeBase *models.MembershipSchedule
		for i := range bases {
			trackNext(bases[i].StartAt)
			if !bases[i].StartAt.After(asOfUTC) && activeBase == nil {
				cp := bases[i]
				activeBase = &cp
			}
		}

		// 检查各来源是否存在进行中的 Root 人工授予（用于填充兼容只读字段 ManualPlan*）。
		inspectManual := func(seg *models.MembershipSchedule) error {
			if seg == nil {
				return nil
			}
			g, ok := grantByID[seg.GrantID]
			if !ok {
				return fmt.Errorf("%w: schedule grant %d missing", ErrEntitlementIntegrity, seg.GrantID)
			}
			if g.SourceKind != models.EntitlementSourceRootAssignment {
				return nil
			}
			b, ok := ds.benefitsByID[g.BenefitID]
			if !ok || b.PlanID != g.PlanID || b.SchemaVersion != models.PlanBenefitSchemaVersionV1 {
				return fmt.Errorf("%w: invalid benefit %d for grant %d", ErrEntitlementIntegrity, g.BenefitID, g.ID)
			}
			cand := planCandidate{
				plan:     ApplyBenefitVersionToPlan(planRow, b),
				benefit:  b,
				grant:    g,
				schedule: *seg,
			}
			if seg.EndAt != nil {
				e := seg.EndAt.UTC()
				cand.segmentEnd = &e
			}
			if bestManual == nil || candidateOutranks(cand, *bestManual) {
				cp := cand
				bestManual = &cp
			}
			return nil
		}
		if err := inspectManual(activeTimed); err != nil {
			return MembershipProjection{}, err
		}
		for i := range bases {
			if !bases[i].StartAt.After(asOfUTC) {
				if err := inspectManual(&bases[i]); err != nil {
					return MembershipProjection{}, err
				}
			}
		}

		chosenSeg := activeTimed
		if chosenSeg == nil {
			chosenSeg = activeBase
		}
		if chosenSeg == nil {
			continue
		}
		g, ok := grantByID[chosenSeg.GrantID]
		if !ok {
			return MembershipProjection{}, fmt.Errorf("%w: schedule grant %d missing", ErrEntitlementIntegrity, chosenSeg.GrantID)
		}
		if g.PlanID != pid {
			return MembershipProjection{}, fmt.Errorf("%w: schedule plan %d mismatches grant plan %d", ErrEntitlementIntegrity, pid, g.PlanID)
		}
		b, ok := ds.benefitsByID[g.BenefitID]
		if !ok || b.PlanID != g.PlanID || b.SchemaVersion != models.PlanBenefitSchemaVersionV1 {
			return MembershipProjection{}, fmt.Errorf("%w: benefit version %d invalid for plan %d", ErrEntitlementIntegrity, g.BenefitID, g.PlanID)
		}
		if b.EffectiveTier <= 0 {
			continue
		}
		cand := planCandidate{
			plan:             ApplyBenefitVersionToPlan(planRow, b),
			benefit:          b,
			grant:            g,
			schedule:         *chosenSeg,
			timedQueueEnd:    timedQueueEnd,
			hasPermanentBase: activeBase != nil,
		}
		if chosenSeg.EndAt != nil {
			e := chosenSeg.EndAt.UTC()
			cand.segmentEnd = &e
		}
		if winner == nil || candidateOutranks(cand, *winner) {
			cp := cand
			winner = &cp
		}
	}

	// 构建安全来源摘要（仅暴露当前有效与未来排队的来源，或永久底座）。
	for _, g := range grants {
		p := ds.plansByID[g.PlanID]
		name := p.Name
		if name == "" {
			name = p.Code
		}
		item := MembershipSourceSummary{
			GrantID:    g.ID,
			PlanID:     g.PlanID,
			PlanCode:   p.Code,
			PlanName:   name,
			BenefitID:  g.BenefitID,
			SourceKind: g.SourceKind,
			TermKind:   g.TermKind,
			Effect:     g.Effect,
		}
		if sched, ok := schedByGrantID[g.ID]; ok {
			s := sched.StartAt.UTC()
			item.StartAt = &s
			if sched.EndAt != nil {
				e := sched.EndAt.UTC()
				item.EndAt = &e
			}
			switch {
			case sched.Lane == models.EntitlementLaneBase:
				if sched.StartAt.After(asOfUTC) {
					item.State = "queued"
				} else {
					item.State = "active_base"
				}
			case sched.EndAt != nil && !asOfUTC.Before(*sched.EndAt):
				if ds.revokedGrants[g.ID] {
					item.State = "truncated"
				} else {
					item.State = "elapsed"
				}
			case asOfUTC.Before(sched.StartAt):
				item.State = "queued"
			default:
				item.State = "running"
			}
		} else if ds.revokedGrants[g.ID] {
			item.State = "cancelled"
		} else if g.Effect == models.EntitlementEffectNoopCoveredByPermanent {
			item.State = "noop"
		} else {
			item.State = "elapsed"
		}
		if item.State == "running" || item.State == "queued" || item.State == "active_base" {
			proj.SourceSummary = append(proj.SourceSummary, item)
		}
	}

	if bestManual != nil {
		id := bestManual.plan.ID
		name := bestManual.plan.Name
		if name == "" {
			name = bestManual.plan.Code
		}
		proj.ManualPlanID = &id
		proj.ManualPlanName = name
		proj.ManualExpiresAt = bestManual.segmentEnd
	}

	if winner != nil {
		planCopy := winner.plan
		benefitCopy := winner.benefit
		pid := planCopy.ID
		bid := benefitCopy.ID
		gid := winner.grant.ID
		name := planCopy.Name
		if name == "" {
			name = planCopy.Code
		}
		proj.Plan = &planCopy
		proj.Benefit = &benefitCopy
		proj.PlanID = &pid
		proj.PlanCode = planCopy.Code
		proj.PlanName = name
		proj.BenefitID = &bid
		proj.BenefitVersionNo = benefitCopy.VersionNo
		proj.EffectiveTier = benefitCopy.EffectiveTier
		proj.GrantID = &gid
		proj.SourceKind = winner.grant.SourceKind
		proj.SegmentEnd = winner.segmentEnd
		proj.TimedQueueEnd = winner.timedQueueEnd
		proj.HasPermanentBase = winner.hasPermanentBase
		proj.NextChangeAt = nextChange
		return proj, nil
	}

	// 无有效付费档时回落站点 Free 档。
	if ds.freePlan != nil {
		freeCopy := *ds.freePlan
		if freeCopy.CurrentBenefitID != nil && *freeCopy.CurrentBenefitID > 0 {
			b, ok := ds.benefitsByID[*freeCopy.CurrentBenefitID]
			if !ok || b.PlanID != freeCopy.ID || b.SchemaVersion != models.PlanBenefitSchemaVersionV1 {
				return MembershipProjection{}, fmt.Errorf("%w: free plan current benefit version %d invalid", ErrEntitlementIntegrity, *freeCopy.CurrentBenefitID)
			}
			freeCopy = ApplyBenefitVersionToPlan(freeCopy, b)
			bCopy := b
			bid := b.ID
			proj.Benefit = &bCopy
			proj.BenefitID = &bid
			proj.BenefitVersionNo = b.VersionNo
			proj.EffectiveTier = b.EffectiveTier
		}
		pid := freeCopy.ID
		name := freeCopy.Name
		if name == "" {
			name = freeCopy.Code
		}
		proj.Plan = &freeCopy
		proj.PlanID = &pid
		proj.PlanCode = freeCopy.Code
		proj.PlanName = name
	}
	proj.NextChangeAt = nextChange
	return proj, nil
}

// enrichNextChangeAt 补充赠额、个人覆盖与站点自然日重置边界，确保 next_change_at 涵盖所有可能影响结果的最早变化点。
func enrichNextChangeAt(db *gorm.DB, userID uint, asOf time.Time, current *time.Time) (*time.Time, error) {
	session := db.Session(&gorm.Session{NewDB: true})
	asOfUTC := asOf.UTC()
	best := current
	consider := func(t time.Time) {
		tu := t.UTC()
		if !tu.After(asOfUTC) {
			return
		}
		if best == nil || tu.Before(*best) {
			cp := tu
			best = &cp
		}
	}

	if cal, err := resolveCalendar(session, nil); err == nil && cal != nil {
		consider(cal.NextDayReset(asOfUTC))
	}

	if session.Migrator().HasTable(&models.UserQuotaOverride{}) {
		var overrides []models.UserQuotaOverride
		if err := session.Select("expires_at").Where("user_id = ? AND expires_at IS NOT NULL", userID).Find(&overrides).Error; err != nil {
			return nil, err
		}
		for _, o := range overrides {
			if o.ExpiresAt != nil {
				consider(*o.ExpiresAt)
			}
		}
	}
	if session.Migrator().HasTable(&models.UserAddonGrant{}) {
		var addons []models.UserAddonGrant
		if err := session.Select("expires_at").Where("user_id = ?", userID).Find(&addons).Error; err != nil {
			return nil, err
		}
		for _, a := range addons {
			consider(a.ExpiresAt)
		}
	}
	if session.Migrator().HasTable(&models.DonateRewardGrant{}) {
		var rewards []models.DonateRewardGrant
		if err := session.Select("expires_at").
			Where("user_id = ? AND kind = ? AND expires_at IS NOT NULL", userID, models.DonateRewardKindQuotaDelta).
			Find(&rewards).Error; err != nil {
			return nil, err
		}
		for _, r := range rewards {
			if r.ExpiresAt != nil {
				consider(*r.ExpiresAt)
			}
		}
	}
	return best, nil
}

func resolveMembershipCore(db *gorm.DB, user *models.User, asOf time.Time) (MembershipProjection, error) {
	if db == nil {
		return MembershipProjection{}, gorm.ErrInvalidDB
	}
	if user == nil || user.ID == 0 {
		return MembershipProjection{}, gorm.ErrRecordNotFound
	}
	if asOf.IsZero() {
		asOf = time.Now().UTC()
	}
	ds, err := loadEntitlementDataset(db, []uint{user.ID})
	if err != nil {
		return MembershipProjection{}, err
	}
	return projectUserFromDataset(ds, user.ID, asOf)
}

// ResolveMembershipAt 以单一采样时刻 asOf 解析用户完整会员权益投影（读模型唯一真相）。
func ResolveMembershipAt(db *gorm.DB, user *models.User, asOf time.Time) (MembershipProjection, error) {
	if asOf.IsZero() {
		asOf = time.Now().UTC()
	}
	proj, err := resolveMembershipCore(db, user, asOf)
	if err != nil {
		return MembershipProjection{}, err
	}
	nextAt, err := enrichNextChangeAt(db, user.ID, asOf, proj.NextChangeAt)
	if err != nil {
		return MembershipProjection{}, err
	}
	if proj.SourceSummary == nil {
		proj.SourceSummary = []MembershipSourceSummary{}
	}
	proj.NextChangeAt = nextAt
	return proj, nil
}

// MembershipAt 一次选定整档，返回以不可变权益版本覆写后的套餐与有效总截止时刻（永久或 Free 为 nil）。
// 停售或目录改版不影响已有权益；同锁定优先级固定选择较小 plan_id。
func MembershipAt(db *gorm.DB, user *models.User, now time.Time) (*models.Plan, *time.Time, error) {
	proj, err := resolveMembershipCore(db, user, now)
	if err != nil {
		return nil, nil, err
	}
	if proj.Plan == nil || proj.Plan.Code == models.PlanCodeFree {
		return proj.Plan, nil, nil
	}
	if proj.HasPermanentBase {
		return proj.Plan, nil, nil
	}
	return proj.Plan, proj.TimedQueueEnd, nil
}

// MembershipCatalog 仅取展示与选项字段；停售档仍可持有。
type MembershipCatalog []models.Plan

func LoadMembershipCatalog(db *gorm.DB) (MembershipCatalog, error) {
	var plans MembershipCatalog
	err := db.Session(&gorm.Session{NewDB: true}).
		Select("id,code,name,tier,current_benefit_id").
		Order("id ASC").
		Find(&plans).Error
	return plans, err
}

// MembershipView 承载批量用户列表的单行会员投影（与 ResolveMembershipAt 共用同一选档规则）。
type MembershipView struct {
	AssignedPlanID   *uint
	AssignedName     string
	AssignedExpires  *time.Time
	Plan             *models.Plan
	ExpiresAt        *time.Time
	BenefitID        *uint
	SegmentEnd       *time.Time
	TimedQueueEnd    *time.Time
	HasPermanentBase bool
	NextChangeAt     *time.Time
}

func (plans MembershipCatalog) ViewsAt(db *gorm.DB, users []models.User, now time.Time) (map[uint]MembershipView, error) {
	if now.IsZero() {
		now = time.Now().UTC()
	}
	views := make(map[uint]MembershipView, len(users))
	if len(users) == 0 {
		return views, nil
	}
	ids := make([]uint, 0, len(users))
	for _, user := range users {
		ids = append(ids, user.ID)
	}
	ds, err := loadEntitlementDataset(db, ids)
	if err != nil {
		return nil, err
	}
	for _, user := range users {
		proj, err := projectUserFromDataset(ds, user.ID, now)
		if err != nil {
			return nil, err
		}
		var expires *time.Time
		if proj.Plan != nil && proj.Plan.Code != models.PlanCodeFree && !proj.HasPermanentBase {
			expires = proj.TimedQueueEnd
		}
		views[user.ID] = MembershipView{
			AssignedPlanID:   proj.ManualPlanID,
			AssignedName:     proj.ManualPlanName,
			AssignedExpires:  proj.ManualExpiresAt,
			Plan:             proj.Plan,
			ExpiresAt:        expires,
			BenefitID:        proj.BenefitID,
			SegmentEnd:       proj.SegmentEnd,
			TimedQueueEnd:    proj.TimedQueueEnd,
			HasPermanentBase: proj.HasPermanentBase,
			NextChangeAt:     proj.NextChangeAt,
		}
	}
	return views, nil
}

// 以下 6 组纯常量 SQL 字面量按方言（PostgreSQL 原生 timestamptz / SQLite 30 字符定长 UTC 规范串）
// 分别表达同口径候选段判定与选档过滤，杜绝动态拼接 SQL 与 gosec G201/G202 风险。
const (
	filterUsersFreePostgresSQL = `NOT EXISTS (
	SELECT 1
	FROM membership_schedule ms
	INNER JOIN membership_grants mg ON mg.id = ms.grant_id
	INNER JOIN plan_benefit_versions pbv ON pbv.id = mg.benefit_id AND pbv.plan_id = mg.plan_id
	WHERE ms.user_id = users.id
	  AND pbv.effective_tier > 0
	  AND (
		(ms.lane = ? AND ms.start_at <= ? AND ms.end_at > ?)
		OR (
			ms.lane = ? AND ms.start_at <= ?
			AND NOT EXISTS (
				SELECT 1 FROM membership_schedule mt_ms
				WHERE mt_ms.user_id = ms.user_id AND mt_ms.plan_id = ms.plan_id
				  AND mt_ms.lane = ? AND mt_ms.start_at <= ? AND mt_ms.end_at > ?
			)
			AND NOT EXISTS (
				SELECT 1 FROM membership_schedule mb_ms
				WHERE mb_ms.user_id = ms.user_id AND mb_ms.plan_id = ms.plan_id
				  AND mb_ms.lane = ? AND mb_ms.start_at <= ? AND mb_ms.sequence < ms.sequence
			)
		)
	  )
)`

	filterUsersFreeSQLiteSQL = `NOT EXISTS (
	WITH ms_norm AS NOT MATERIALIZED (
		SELECT grant_id, user_id, plan_id, lane, sequence,
			(CASE WHEN start_at IS NULL THEN NULL WHEN substr(start_at, 20, 1) = '.' THEN strftime('%Y-%m-%dT%H:%M:%S', substr(start_at, 1, 19) || (trim(CASE WHEN instr(substr(start_at, 21), '+') > 0 THEN substr(substr(start_at, 21), instr(substr(start_at, 21), '+')) WHEN instr(substr(start_at, 21), '-') > 0 THEN substr(substr(start_at, 21), instr(substr(start_at, 21), '-')) WHEN instr(upper(substr(start_at, 21)), 'Z') > 0 THEN 'Z' ELSE '' END))) || '.' || substr((trim(CASE WHEN instr(substr(start_at, 21), '+') > 0 THEN substr(substr(start_at, 21), 1, instr(substr(start_at, 21), '+') - 1) WHEN instr(substr(start_at, 21), '-') > 0 THEN substr(substr(start_at, 21), 1, instr(substr(start_at, 21), '-') - 1) WHEN instr(upper(substr(start_at, 21)), 'Z') > 0 THEN substr(substr(start_at, 21), 1, instr(upper(substr(start_at, 21)), 'Z') - 1) ELSE substr(start_at, 21) END)) || '000000000', 1, 9) || 'Z' ELSE strftime('%Y-%m-%dT%H:%M:%S', substr(start_at, 1, 19) || trim(substr(start_at, 20))) || '.000000000Z' END) AS start_at_utc,
			(CASE WHEN end_at IS NULL THEN NULL WHEN substr(end_at, 20, 1) = '.' THEN strftime('%Y-%m-%dT%H:%M:%S', substr(end_at, 1, 19) || (trim(CASE WHEN instr(substr(end_at, 21), '+') > 0 THEN substr(substr(end_at, 21), instr(substr(end_at, 21), '+')) WHEN instr(substr(end_at, 21), '-') > 0 THEN substr(substr(end_at, 21), instr(substr(end_at, 21), '-')) WHEN instr(upper(substr(end_at, 21)), 'Z') > 0 THEN 'Z' ELSE '' END))) || '.' || substr((trim(CASE WHEN instr(substr(end_at, 21), '+') > 0 THEN substr(substr(end_at, 21), 1, instr(substr(end_at, 21), '+') - 1) WHEN instr(substr(end_at, 21), '-') > 0 THEN substr(substr(end_at, 21), 1, instr(substr(end_at, 21), '-') - 1) WHEN instr(upper(substr(end_at, 21)), 'Z') > 0 THEN substr(substr(end_at, 21), 1, instr(upper(substr(end_at, 21)), 'Z') - 1) ELSE substr(end_at, 21) END)) || '000000000', 1, 9) || 'Z' ELSE strftime('%Y-%m-%dT%H:%M:%S', substr(end_at, 1, 19) || trim(substr(end_at, 20))) || '.000000000Z' END) AS end_at_utc
		FROM membership_schedule
	)
	SELECT 1
	FROM ms_norm ms
	INNER JOIN membership_grants mg ON mg.id = ms.grant_id
	INNER JOIN plan_benefit_versions pbv ON pbv.id = mg.benefit_id AND pbv.plan_id = mg.plan_id
	WHERE ms.user_id = users.id
	  AND pbv.effective_tier > 0
	  AND (
		(ms.lane = ? AND ms.start_at_utc <= ? AND ms.end_at_utc > ?)
		OR (
			ms.lane = ? AND ms.start_at_utc <= ?
			AND NOT EXISTS (
				SELECT 1 FROM ms_norm mt_ms
				WHERE mt_ms.user_id = ms.user_id AND mt_ms.plan_id = ms.plan_id
				  AND mt_ms.lane = ? AND mt_ms.start_at_utc <= ? AND mt_ms.end_at_utc > ?
			)
			AND NOT EXISTS (
				SELECT 1 FROM ms_norm mb_ms
				WHERE mb_ms.user_id = ms.user_id AND mb_ms.plan_id = ms.plan_id
				  AND mb_ms.lane = ? AND mb_ms.start_at_utc <= ? AND mb_ms.sequence < ms.sequence
			)
		)
	  )
)`

	filterUsersPlanPostgresSQL = `EXISTS (
	SELECT 1
	FROM membership_schedule ms
	INNER JOIN membership_grants mg ON mg.id = ms.grant_id
	INNER JOIN plan_benefit_versions pbv ON pbv.id = mg.benefit_id AND pbv.plan_id = mg.plan_id
	WHERE ms.user_id = users.id
	  AND ms.plan_id = ?
	  AND pbv.effective_tier > 0
	  AND (
		(ms.lane = ? AND ms.start_at <= ? AND ms.end_at > ?)
		OR (
			ms.lane = ? AND ms.start_at <= ?
			AND NOT EXISTS (
				SELECT 1 FROM membership_schedule mt_ms
				WHERE mt_ms.user_id = ms.user_id AND mt_ms.plan_id = ms.plan_id
				  AND mt_ms.lane = ? AND mt_ms.start_at <= ? AND mt_ms.end_at > ?
			)
			AND NOT EXISTS (
				SELECT 1 FROM membership_schedule mb_ms
				WHERE mb_ms.user_id = ms.user_id AND mb_ms.plan_id = ms.plan_id
				  AND mb_ms.lane = ? AND mb_ms.start_at <= ? AND mb_ms.sequence < ms.sequence
			)
		)
	  )
	  AND NOT EXISTS (
		SELECT 1
		FROM membership_schedule ms2
		INNER JOIN membership_grants mg2 ON mg2.id = ms2.grant_id
		INNER JOIN plan_benefit_versions pbv2 ON pbv2.id = mg2.benefit_id AND pbv2.plan_id = mg2.plan_id
		WHERE ms2.user_id = users.id
		  AND pbv2.effective_tier > 0
		  AND (
			(ms2.lane = ? AND ms2.start_at <= ? AND ms2.end_at > ?)
			OR (
				ms2.lane = ? AND ms2.start_at <= ?
				AND NOT EXISTS (
					SELECT 1 FROM membership_schedule mt_ms2
					WHERE mt_ms2.user_id = ms2.user_id AND mt_ms2.plan_id = ms2.plan_id
					  AND mt_ms2.lane = ? AND mt_ms2.start_at <= ? AND mt_ms2.end_at > ?
				)
				AND NOT EXISTS (
					SELECT 1 FROM membership_schedule mb_ms2
					WHERE mb_ms2.user_id = ms2.user_id AND mb_ms2.plan_id = ms2.plan_id
					  AND mb_ms2.lane = ? AND mb_ms2.start_at <= ? AND mb_ms2.sequence < ms2.sequence
				)
			)
		  )
		  AND (pbv2.effective_tier > pbv.effective_tier OR (pbv2.effective_tier = pbv.effective_tier AND ms2.plan_id < ms.plan_id))
	  )
)`

	filterUsersPlanSQLiteSQL = `EXISTS (
	WITH ms_norm AS NOT MATERIALIZED (
		SELECT grant_id, user_id, plan_id, lane, sequence,
			(CASE WHEN start_at IS NULL THEN NULL WHEN substr(start_at, 20, 1) = '.' THEN strftime('%Y-%m-%dT%H:%M:%S', substr(start_at, 1, 19) || (trim(CASE WHEN instr(substr(start_at, 21), '+') > 0 THEN substr(substr(start_at, 21), instr(substr(start_at, 21), '+')) WHEN instr(substr(start_at, 21), '-') > 0 THEN substr(substr(start_at, 21), instr(substr(start_at, 21), '-')) WHEN instr(upper(substr(start_at, 21)), 'Z') > 0 THEN 'Z' ELSE '' END))) || '.' || substr((trim(CASE WHEN instr(substr(start_at, 21), '+') > 0 THEN substr(substr(start_at, 21), 1, instr(substr(start_at, 21), '+') - 1) WHEN instr(substr(start_at, 21), '-') > 0 THEN substr(substr(start_at, 21), 1, instr(substr(start_at, 21), '-') - 1) WHEN instr(upper(substr(start_at, 21)), 'Z') > 0 THEN substr(substr(start_at, 21), 1, instr(upper(substr(start_at, 21)), 'Z') - 1) ELSE substr(start_at, 21) END)) || '000000000', 1, 9) || 'Z' ELSE strftime('%Y-%m-%dT%H:%M:%S', substr(start_at, 1, 19) || trim(substr(start_at, 20))) || '.000000000Z' END) AS start_at_utc,
			(CASE WHEN end_at IS NULL THEN NULL WHEN substr(end_at, 20, 1) = '.' THEN strftime('%Y-%m-%dT%H:%M:%S', substr(end_at, 1, 19) || (trim(CASE WHEN instr(substr(end_at, 21), '+') > 0 THEN substr(substr(end_at, 21), instr(substr(end_at, 21), '+')) WHEN instr(substr(end_at, 21), '-') > 0 THEN substr(substr(end_at, 21), instr(substr(end_at, 21), '-')) WHEN instr(upper(substr(end_at, 21)), 'Z') > 0 THEN 'Z' ELSE '' END))) || '.' || substr((trim(CASE WHEN instr(substr(end_at, 21), '+') > 0 THEN substr(substr(end_at, 21), 1, instr(substr(end_at, 21), '+') - 1) WHEN instr(substr(end_at, 21), '-') > 0 THEN substr(substr(end_at, 21), 1, instr(substr(end_at, 21), '-') - 1) WHEN instr(upper(substr(end_at, 21)), 'Z') > 0 THEN substr(substr(end_at, 21), 1, instr(upper(substr(end_at, 21)), 'Z') - 1) ELSE substr(end_at, 21) END)) || '000000000', 1, 9) || 'Z' ELSE strftime('%Y-%m-%dT%H:%M:%S', substr(end_at, 1, 19) || trim(substr(end_at, 20))) || '.000000000Z' END) AS end_at_utc
		FROM membership_schedule
	)
	SELECT 1
	FROM ms_norm ms
	INNER JOIN membership_grants mg ON mg.id = ms.grant_id
	INNER JOIN plan_benefit_versions pbv ON pbv.id = mg.benefit_id AND pbv.plan_id = mg.plan_id
	WHERE ms.user_id = users.id
	  AND ms.plan_id = ?
	  AND pbv.effective_tier > 0
	  AND (
		(ms.lane = ? AND ms.start_at_utc <= ? AND ms.end_at_utc > ?)
		OR (
			ms.lane = ? AND ms.start_at_utc <= ?
			AND NOT EXISTS (
				SELECT 1 FROM ms_norm mt_ms
				WHERE mt_ms.user_id = ms.user_id AND mt_ms.plan_id = ms.plan_id
				  AND mt_ms.lane = ? AND mt_ms.start_at_utc <= ? AND mt_ms.end_at_utc > ?
			)
			AND NOT EXISTS (
				SELECT 1 FROM ms_norm mb_ms
				WHERE mb_ms.user_id = ms.user_id AND mb_ms.plan_id = ms.plan_id
				  AND mb_ms.lane = ? AND mb_ms.start_at_utc <= ? AND mb_ms.sequence < ms.sequence
			)
		)
	  )
	  AND NOT EXISTS (
		SELECT 1
		FROM ms_norm ms2
		INNER JOIN membership_grants mg2 ON mg2.id = ms2.grant_id
		INNER JOIN plan_benefit_versions pbv2 ON pbv2.id = mg2.benefit_id AND pbv2.plan_id = mg2.plan_id
		WHERE ms2.user_id = users.id
		  AND pbv2.effective_tier > 0
		  AND (
			(ms2.lane = ? AND ms2.start_at_utc <= ? AND ms2.end_at_utc > ?)
			OR (
				ms2.lane = ? AND ms2.start_at_utc <= ?
				AND NOT EXISTS (
					SELECT 1 FROM ms_norm mt_ms2
					WHERE mt_ms2.user_id = ms2.user_id AND mt_ms2.plan_id = ms2.plan_id
					  AND mt_ms2.lane = ? AND mt_ms2.start_at_utc <= ? AND mt_ms2.end_at_utc > ?
				)
				AND NOT EXISTS (
					SELECT 1 FROM ms_norm mb_ms2
					WHERE mb_ms2.user_id = ms2.user_id AND mb_ms2.plan_id = ms2.plan_id
					  AND mb_ms2.lane = ? AND mb_ms2.start_at_utc <= ? AND mb_ms2.sequence < ms2.sequence
				)
			)
		  )
		  AND (pbv2.effective_tier > pbv.effective_tier OR (pbv2.effective_tier = pbv.effective_tier AND ms2.plan_id < ms.plan_id))
	  )
)`

	filterUsersWithoutManualPostgresSQL = `NOT EXISTS (
	SELECT 1
	FROM membership_schedule ms
	INNER JOIN membership_grants mg ON mg.id = ms.grant_id
	WHERE ms.user_id = users.id
	  AND mg.source_kind = ?
	  AND (
		(ms.lane = ? AND ms.start_at <= ? AND ms.end_at > ?)
		OR (ms.lane = ? AND ms.start_at <= ?)
	  )
)`

	filterUsersWithoutManualSQLiteSQL = `NOT EXISTS (
	WITH ms_norm AS NOT MATERIALIZED (
		SELECT grant_id, user_id, lane,
			(CASE WHEN start_at IS NULL THEN NULL WHEN substr(start_at, 20, 1) = '.' THEN strftime('%Y-%m-%dT%H:%M:%S', substr(start_at, 1, 19) || (trim(CASE WHEN instr(substr(start_at, 21), '+') > 0 THEN substr(substr(start_at, 21), instr(substr(start_at, 21), '+')) WHEN instr(substr(start_at, 21), '-') > 0 THEN substr(substr(start_at, 21), instr(substr(start_at, 21), '-')) WHEN instr(upper(substr(start_at, 21)), 'Z') > 0 THEN 'Z' ELSE '' END))) || '.' || substr((trim(CASE WHEN instr(substr(start_at, 21), '+') > 0 THEN substr(substr(start_at, 21), 1, instr(substr(start_at, 21), '+') - 1) WHEN instr(substr(start_at, 21), '-') > 0 THEN substr(substr(start_at, 21), 1, instr(substr(start_at, 21), '-') - 1) WHEN instr(upper(substr(start_at, 21)), 'Z') > 0 THEN substr(substr(start_at, 21), 1, instr(upper(substr(start_at, 21)), 'Z') - 1) ELSE substr(start_at, 21) END)) || '000000000', 1, 9) || 'Z' ELSE strftime('%Y-%m-%dT%H:%M:%S', substr(start_at, 1, 19) || trim(substr(start_at, 20))) || '.000000000Z' END) AS start_at_utc,
			(CASE WHEN end_at IS NULL THEN NULL WHEN substr(end_at, 20, 1) = '.' THEN strftime('%Y-%m-%dT%H:%M:%S', substr(end_at, 1, 19) || (trim(CASE WHEN instr(substr(end_at, 21), '+') > 0 THEN substr(substr(end_at, 21), instr(substr(end_at, 21), '+')) WHEN instr(substr(end_at, 21), '-') > 0 THEN substr(substr(end_at, 21), instr(substr(end_at, 21), '-')) WHEN instr(upper(substr(end_at, 21)), 'Z') > 0 THEN 'Z' ELSE '' END))) || '.' || substr((trim(CASE WHEN instr(substr(end_at, 21), '+') > 0 THEN substr(substr(end_at, 21), 1, instr(substr(end_at, 21), '+') - 1) WHEN instr(substr(end_at, 21), '-') > 0 THEN substr(substr(end_at, 21), 1, instr(substr(end_at, 21), '-') - 1) WHEN instr(upper(substr(end_at, 21)), 'Z') > 0 THEN substr(substr(end_at, 21), 1, instr(upper(substr(end_at, 21)), 'Z') - 1) ELSE substr(end_at, 21) END)) || '000000000', 1, 9) || 'Z' ELSE strftime('%Y-%m-%dT%H:%M:%S', substr(end_at, 1, 19) || trim(substr(end_at, 20))) || '.000000000Z' END) AS end_at_utc
		FROM membership_schedule
	)
	SELECT 1
	FROM ms_norm ms
	INNER JOIN membership_grants mg ON mg.id = ms.grant_id
	WHERE ms.user_id = users.id
	  AND mg.source_kind = ?
	  AND (
		(ms.lane = ? AND ms.start_at_utc <= ? AND ms.end_at_utc > ?)
		OR (ms.lane = ? AND ms.start_at_utc <= ?)
	  )
)`
)

func activeScheduleCandidateArgs(nowArg any) []any {
	return []any{
		models.EntitlementLaneTimed, nowArg, nowArg,
		models.EntitlementLaneBase, nowArg,
		models.EntitlementLaneTimed, nowArg, nowArg,
		models.EntitlementLaneBase, nowArg,
	}
}

// FilterUsersAt 在计数和分页之前严格按同一 as_of 时刻与各候选段锁定的 pbv.effective_tier 选档筛选。
// 不依赖现行目录 plans.tier，也不再读取旧表 users.plan_id / user_plan_grants / donate_reward_grants。
// id=0 代表 Free 回落档。
func (plans MembershipCatalog) FilterUsersAt(db *gorm.DB, id uint, now time.Time) *gorm.DB {
	if now.IsZero() {
		now = time.Now().UTC()
	}
	if id != 0 {
		found := false
		for _, p := range plans {
			if p.ID == id {
				if p.Code == models.PlanCodeFree {
					id = 0
				}
				found = true
				break
			}
		}
		if !found {
			return db.Where("1=0")
		}
	}

	nowArg := sitecal.TimestampArg(db, now)
	candArgs := activeScheduleCandidateArgs(nowArg)
	if id == 0 {
		if sitecal.IsPostgres(db) {
			return db.Where(filterUsersFreePostgresSQL, candArgs...)
		}
		return db.Where(filterUsersFreeSQLiteSQL, candArgs...)
	}

	args := make([]any, 0, 1+2*len(candArgs))
	args = append(args, id)
	args = append(args, candArgs...)
	args = append(args, candArgs...)
	if sitecal.IsPostgres(db) {
		return db.Where(filterUsersPlanPostgresSQL, args...)
	}
	return db.Where(filterUsersPlanSQLiteSQL, args...)
}

// FilterUsersWithoutManualAt 筛选在 now 时刻没有生效 Root 人工授予的账号（对应管理端 plan_id=none 筛选）。
func FilterUsersWithoutManualAt(db *gorm.DB, now time.Time) *gorm.DB {
	if now.IsZero() {
		now = time.Now().UTC()
	}
	nowArg := sitecal.TimestampArg(db, now)
	args := []any{
		models.EntitlementSourceRootAssignment,
		models.EntitlementLaneTimed, nowArg, nowArg,
		models.EntitlementLaneBase, nowArg,
	}
	if sitecal.IsPostgres(db) {
		return db.Where(filterUsersWithoutManualPostgresSQL, args...)
	}
	return db.Where(filterUsersWithoutManualSQLiteSQL, args...)
}
