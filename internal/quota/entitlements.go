package quota

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/sitecal"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var (
	// ErrInvalidEntitlement 表示授予或撤销请求参数非法（如 Free 档、负时长、策略矛盾等）。
	ErrInvalidEntitlement = errors.New("invalid entitlement request")
	// ErrEntitlementConflict 表示同来源或同请求号存在参数不一致的重放冲突。
	ErrEntitlementConflict = errors.New("entitlement source or request conflict")
	// ErrEntitlementIntegrity 表示排期重叠、引用错档或不可解释版本等数据一致性异常，须立即阻断计费与授权。
	ErrEntitlementIntegrity = errors.New("entitlement schedule or benefit integrity error")
	// ErrRevokeNotAllowed 表示试图撤销非 Root 人工授予的会员来源（如订单、CDK、捐域中奖）。
	ErrRevokeNotAllowed = errors.New("only manual root assignments can be revoked")
	// ErrAlreadyRevoked 表示目标人工授予已被撤销。
	ErrAlreadyRevoked = errors.New("entitlement grant has already been revoked")
	// ErrGrantAlreadyElapsed 表示目标有限段已自然结束，无剩余时长可撤销。
	ErrGrantAlreadyElapsed = errors.New("entitlement grant has already ended")
)

const (
	maxCalendarDurationDays    int64 = 365000
	maxAbsoluteDurationSeconds int64 = maxCalendarDurationDays * 86400
)

// GrantRequest 描述任意四类来源向统一权益引擎发起的授予承诺。
type GrantRequest struct {
	UserID          uint
	PlanID          uint
	BenefitID       uint
	SourceKind      string
	SourceID        string
	TermKind        string
	DurationDays    *int64
	DurationSeconds *int64
	DurationPolicy  string
	GrantedAt       time.Time
	ActorID         *uint
}

// GrantResult 返回统一授予后的不可变来源、排期与状态标记。
type GrantResult struct {
	Grant             models.MembershipGrant
	Schedule          *models.MembershipSchedule
	Idempotent        bool
	ClearedDailyLimit bool
	EntitlementRev    int64
}

// GrantPreview 返回干跑预演结果，不写库，用于 Root 授予确认前展示实际排队起止与旧日限影响。
type GrantPreview struct {
	PlanID              uint       `json:"plan_id"`
	BenefitID           uint       `json:"benefit_id"`
	TermKind            string     `json:"term_kind"`
	DurationDays        *int64     `json:"duration_days,omitempty"`
	DurationSeconds     *int64     `json:"duration_seconds,omitempty"`
	DurationPolicy      string     `json:"duration_policy"`
	Effect              string     `json:"effect"`
	PlannedStart        *time.Time `json:"planned_start,omitempty"`
	PlannedEnd          *time.Time `json:"planned_end,omitempty"`
	WillClearDailyLimit bool       `json:"will_clear_daily_limit"`
	CurrentDailyLimit   int64      `json:"current_daily_limit"`
}

// RescheduleDiffItem 记录撤销某笔人工授予后每一笔受影响排期段的前后区间证据。
type RescheduleDiffItem struct {
	GrantID  uint       `json:"grant_id"`
	Action   string     `json:"action"`
	OldStart time.Time  `json:"old_start"`
	OldEnd   *time.Time `json:"old_end,omitempty"`
	NewStart *time.Time `json:"new_start,omitempty"`
	NewEnd   *time.Time `json:"new_end,omitempty"`
}

// RevokeRequest 描述 Root 对指定人工授予发起的撤销请求。
type RevokeRequest struct {
	TargetUserID uint
	GrantID      uint
	ActorID      uint
	RequestID    string
	Reason       string
	RevokedAt    time.Time
}

// RevokePreview 返回撤销预演结果（不写库）。
type RevokePreview struct {
	GrantID                 uint                 `json:"grant_id"`
	PlanID                  uint                 `json:"plan_id"`
	BenefitID               uint                 `json:"benefit_id"`
	TermKind                string               `json:"term_kind"`
	Action                  string               `json:"action"`
	PreviousStart           time.Time            `json:"previous_start"`
	PreviousEnd             *time.Time           `json:"previous_end,omitempty"`
	RetainedUntil           *time.Time           `json:"retained_until,omitempty"`
	RemovedDurationSeconds  int64                `json:"removed_duration_seconds"`
	Affected                []RescheduleDiffItem `json:"affected"`
	FallbackToPermanentBase bool                 `json:"fallback_to_permanent_base"`
	FallbackBenefitID       *uint                `json:"fallback_benefit_id,omitempty"`
}

// RevokeResult 返回撤销持久化结果。
type RevokeResult struct {
	Revocation     models.MembershipRevocation
	Affected       []RescheduleDiffItem
	Idempotent     bool
	EntitlementRev int64
}

// MembershipSourceSummary 是面向只读投影的安全来源摘要，不含他人或付款敏感明细。
type MembershipSourceSummary struct {
	GrantID    uint       `json:"grant_id"`
	PlanID     uint       `json:"plan_id"`
	PlanCode   string     `json:"plan_code"`
	PlanName   string     `json:"plan_name"`
	BenefitID  uint       `json:"benefit_id"`
	SourceKind string     `json:"source_kind"`
	TermKind   string     `json:"term_kind"`
	Effect     string     `json:"effect"`
	State      string     `json:"state"`
	StartAt    *time.Time `json:"start_at,omitempty"`
	EndAt      *time.Time `json:"end_at,omitempty"`
}

// MembershipProjection 是某一时刻 asOf 的单一真相会员权益只读投影。
type MembershipProjection struct {
	AsOf             time.Time                  `json:"as_of"`
	Plan             *models.Plan               `json:"-"`
	Benefit          *models.PlanBenefitVersion `json:"-"`
	PlanID           *uint                      `json:"plan_id,omitempty"`
	PlanCode         string                     `json:"plan_code,omitempty"`
	PlanName         string                     `json:"plan_name,omitempty"`
	BenefitID        *uint                      `json:"benefit_id,omitempty"`
	BenefitVersionNo int64                      `json:"benefit_version_no,omitempty"`
	EffectiveTier    int                        `json:"effective_tier"`
	GrantID          *uint                      `json:"grant_id,omitempty"`
	SourceKind       string                     `json:"source_kind,omitempty"`
	SegmentEnd       *time.Time                 `json:"segment_end,omitempty"`
	TimedQueueEnd    *time.Time                 `json:"timed_queue_end,omitempty"`
	HasPermanentBase bool                       `json:"has_permanent_base"`
	NextChangeAt     *time.Time                 `json:"next_change_at,omitempty"`
	SourceSummary    []MembershipSourceSummary  `json:"source_summary"`
	// 仅反映当前仍在生效的 Root 人工授予摘要，供管理端旧字段兼容展示，绝不代表全来源真相。
	ManualPlanID    *uint      `json:"-"`
	ManualPlanName  string     `json:"-"`
	ManualExpiresAt *time.Time `json:"-"`
}

func validSourceKind(kind string) bool {
	switch kind {
	case models.EntitlementSourceOrder,
		models.EntitlementSourceCDKRedemption,
		models.EntitlementSourceDonationDraw,
		models.EntitlementSourceRootAssignment:
		return true
	default:
		return false
	}
}

func validateGrantRequest(req *GrantRequest) error {
	if req == nil || req.UserID == 0 || req.PlanID == 0 || req.BenefitID == 0 {
		return ErrInvalidEntitlement
	}
	req.SourceKind = strings.TrimSpace(req.SourceKind)
	req.SourceID = strings.TrimSpace(req.SourceID)
	req.TermKind = strings.TrimSpace(req.TermKind)
	req.DurationPolicy = strings.TrimSpace(req.DurationPolicy)
	if !validSourceKind(req.SourceKind) || req.SourceID == "" || len(req.SourceID) > 64 {
		return ErrInvalidEntitlement
	}
	if req.GrantedAt.IsZero() {
		req.GrantedAt = time.Now().UTC().Truncate(time.Microsecond)
	} else {
		req.GrantedAt = req.GrantedAt.UTC().Truncate(time.Microsecond)
	}
	switch req.TermKind {
	case models.EntitlementTermPermanent:
		if req.DurationPolicy == "" {
			req.DurationPolicy = models.DurationPolicyPermanent
		}
		if req.DurationPolicy != models.DurationPolicyPermanent || req.DurationDays != nil || req.DurationSeconds != nil {
			return ErrInvalidEntitlement
		}
	case models.EntitlementTermFinite:
		switch req.DurationPolicy {
		case models.DurationPolicyCalendarDays:
			if req.DurationDays == nil || *req.DurationDays <= 0 || *req.DurationDays > maxCalendarDurationDays || req.DurationSeconds != nil {
				return ErrInvalidEntitlement
			}
		case models.DurationPolicyAbsoluteSeconds:
			if req.DurationSeconds == nil || *req.DurationSeconds <= 0 || *req.DurationSeconds > maxAbsoluteDurationSeconds || req.DurationDays != nil {
				return ErrInvalidEntitlement
			}
		default:
			return ErrInvalidEntitlement
		}
	default:
		return ErrInvalidEntitlement
	}
	return nil
}

func advanceSegmentEnd(cal *localday.Calendar, start time.Time, policy string, durationDays, durationSeconds *int64) (time.Time, error) {
	startUTC := start.UTC().Truncate(time.Microsecond)
	var end time.Time
	switch policy {
	case models.DurationPolicyCalendarDays:
		if durationDays == nil {
			return time.Time{}, ErrInvalidEntitlement
		}
		days := *durationDays
		if days <= 0 || days > maxCalendarDurationDays {
			return time.Time{}, ErrInvalidEntitlement
		}
		end = cal.AddCalendarDays(startUTC, int(days)).UTC()
	case models.DurationPolicyAbsoluteSeconds:
		if durationSeconds == nil {
			return time.Time{}, ErrInvalidEntitlement
		}
		// 防 int64 秒转 time.Duration 纳秒溢出（超过约 292 年会回绕）：按 UTC 天数 + 余秒推进。
		totalSecs := *durationSeconds
		if totalSecs <= 0 || totalSecs > maxAbsoluteDurationSeconds {
			return time.Time{}, ErrInvalidEntitlement
		}
		days64 := totalSecs / 86400
		remSecs := totalSecs % 86400
		if days64 < 0 || days64 > maxCalendarDurationDays {
			return time.Time{}, ErrInvalidEntitlement
		}
		end = startUTC.AddDate(0, 0, int(days64)).Add(time.Duration(remSecs) * time.Second).UTC()
	default:
		return time.Time{}, ErrInvalidEntitlement
	}
	if !end.After(startUTC) || end.Year() > 9999 {
		return time.Time{}, ErrInvalidEntitlement
	}
	return end, nil
}

func int64PtrEqual(a, b *int64) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	return *a == *b
}

func grantMatchesRequest(existing models.MembershipGrant, req GrantRequest) bool {
	return existing.UserID == req.UserID &&
		existing.PlanID == req.PlanID &&
		existing.BenefitID == req.BenefitID &&
		existing.TermKind == req.TermKind &&
		existing.DurationPolicy == req.DurationPolicy &&
		int64PtrEqual(existing.DurationDays, req.DurationDays) &&
		int64PtrEqual(existing.DurationSeconds, req.DurationSeconds)
}

func validateTimedSchedulesIntegrity(schedules []models.MembershipSchedule) error {
	for i, seg := range schedules {
		if seg.EndAt == nil || !seg.EndAt.After(seg.StartAt) {
			return fmt.Errorf("%w: timed schedule grant %d has invalid interval", ErrEntitlementIntegrity, seg.GrantID)
		}
		if i > 0 {
			prev := schedules[i-1]
			if prev.EndAt != nil && prev.EndAt.After(seg.StartAt) {
				return fmt.Errorf("%w: timed schedules overlap between grant %d and %d", ErrEntitlementIntegrity, prev.GrantID, seg.GrantID)
			}
		}
	}
	return nil
}

func loadPlanSchedules(tx *gorm.DB, userID, planID uint, forUpdate bool) (bases []models.MembershipSchedule, timed []models.MembershipSchedule, err error) {
	session := tx.Session(&gorm.Session{NewDB: true})
	var rows []models.MembershipSchedule
	q := session.Where("user_id = ? AND plan_id = ?", userID, planID).Order("lane ASC, sequence ASC")
	if forUpdate && sitecal.IsPostgres(session) {
		q = q.Clauses(clause.Locking{Strength: "UPDATE"})
	}
	if err := q.Find(&rows).Error; err != nil {
		return nil, nil, err
	}
	for _, row := range rows {
		switch row.Lane {
		case models.EntitlementLaneBase:
			if row.EndAt != nil {
				return nil, nil, fmt.Errorf("%w: base schedule grant %d has non-null end_at", ErrEntitlementIntegrity, row.GrantID)
			}
			bases = append(bases, row)
		case models.EntitlementLaneTimed:
			timed = append(timed, row)
		default:
			return nil, nil, fmt.Errorf("%w: unknown schedule lane %q", ErrEntitlementIntegrity, row.Lane)
		}
	}
	if err := validateTimedSchedulesIntegrity(timed); err != nil {
		return nil, nil, err
	}
	return bases, timed, nil
}

func loadGrantsByIDs(tx *gorm.DB, ids []uint) (map[uint]models.MembershipGrant, error) {
	out := make(map[uint]models.MembershipGrant, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	var rows []models.MembershipGrant
	if err := tx.Session(&gorm.Session{NewDB: true}).Where("id IN ?", ids).Find(&rows).Error; err != nil {
		return nil, err
	}
	for _, row := range rows {
		out[row.ID] = row
	}
	return out, nil
}

// earliestActiveBaseGrant 返回该档当前时刻已生效的最早永久底座对应 grant（按 sequence ASC）。
func earliestActiveBaseGrant(tx *gorm.DB, bases []models.MembershipSchedule, asOf time.Time) (*models.MembershipGrant, *models.MembershipSchedule, error) {
	if len(bases) == 0 {
		return nil, nil, nil
	}
	var active *models.MembershipSchedule
	for i := range bases {
		if !bases[i].StartAt.After(asOf) {
			active = &bases[i]
			break
		}
	}
	if active == nil {
		return nil, nil, nil
	}
	grants, err := loadGrantsByIDs(tx, []uint{active.GrantID})
	if err != nil {
		return nil, nil, err
	}
	g, ok := grants[active.GrantID]
	if !ok {
		return nil, nil, fmt.Errorf("%w: base schedule grant %d missing", ErrEntitlementIntegrity, active.GrantID)
	}
	return &g, active, nil
}

func planEntitlementPlacement(
	tx *gorm.DB,
	cal *localday.Calendar,
	req GrantRequest,
	bases []models.MembershipSchedule,
	timed []models.MembershipSchedule,
) (effect string, lane string, nextSeq int64, start *time.Time, end *time.Time, err error) {
	now := req.GrantedAt.UTC().Truncate(time.Microsecond)
	if req.TermKind == models.EntitlementTermPermanent {
		var maxSeq int64
		for _, b := range bases {
			if b.Sequence > maxSeq {
				maxSeq = b.Sequence
			}
		}
		s := now
		return models.EntitlementEffectPermanentBase, models.EntitlementLaneBase, maxSeq + 1, &s, nil, nil
	}

	// 同版有限 CDK 落入已有同版本永久底座时：成功核销、记来源、不延长永久底座、不额外排期（§3.2(2) / §9.1）。
	// 异版限时（无论购买、CDK、中奖、Root）均进入 timed 队列自动临时切换，用完回原永久底座。
	if req.SourceKind == models.EntitlementSourceCDKRedemption {
		baseGrant, _, baseErr := earliestActiveBaseGrant(tx, bases, now)
		if baseErr != nil {
			return "", "", 0, nil, nil, baseErr
		}
		if baseGrant != nil && baseGrant.BenefitID == req.BenefitID {
			return models.EntitlementEffectNoopCoveredByPermanent, "", 0, nil, nil, nil
		}
	}

	var maxSeq int64
	startAt := now
	for _, seg := range timed {
		if seg.Sequence > maxSeq {
			maxSeq = seg.Sequence
		}
		if seg.EndAt != nil && seg.EndAt.After(startAt) {
			startAt = seg.EndAt.UTC().Truncate(time.Microsecond)
		}
	}
	endAt, err := advanceSegmentEnd(cal, startAt, req.DurationPolicy, req.DurationDays, req.DurationSeconds)
	if err != nil {
		return "", "", 0, nil, nil, err
	}
	return models.EntitlementEffectScheduled, models.EntitlementLaneTimed, maxSeq + 1, &startAt, &endAt, nil
}

// PreviewGrantEntitlement 在只读视角预演授予排期与旧日限清零提示（不写库）。
func PreviewGrantEntitlement(db *gorm.DB, cal *localday.Calendar, req GrantRequest) (GrantPreview, error) {
	if db == nil {
		return GrantPreview{}, gorm.ErrInvalidDB
	}
	if err := validateGrantRequest(&req); err != nil {
		return GrantPreview{}, err
	}
	resolved, err := resolveCalendar(db, cal)
	if err != nil {
		return GrantPreview{}, err
	}
	session := db.Session(&gorm.Session{NewDB: true})
	var user models.User
	if err := session.First(&user, "id = ?", req.UserID).Error; err != nil {
		return GrantPreview{}, err
	}
	var plan models.Plan
	if err := session.First(&plan, "id = ?", req.PlanID).Error; err != nil {
		return GrantPreview{}, err
	}
	if plan.Code == models.PlanCodeFree {
		return GrantPreview{}, ErrInvalidEntitlement
	}
	if _, err := LoadPlanBenefitVersion(session, req.PlanID, req.BenefitID); err != nil {
		return GrantPreview{}, err
	}
	bases, timed, err := loadPlanSchedules(session, req.UserID, req.PlanID, false)
	if err != nil {
		return GrantPreview{}, err
	}
	effect, _, _, start, end, err := planEntitlementPlacement(session, resolved, req, bases, timed)
	if err != nil {
		return GrantPreview{}, err
	}
	clearsDailyLimit := (req.SourceKind == models.EntitlementSourceOrder || req.SourceKind == models.EntitlementSourceRootAssignment) && user.DailyLimit > 0
	return GrantPreview{
		PlanID:              req.PlanID,
		BenefitID:           req.BenefitID,
		TermKind:            req.TermKind,
		DurationDays:        req.DurationDays,
		DurationSeconds:     req.DurationSeconds,
		DurationPolicy:      req.DurationPolicy,
		Effect:              effect,
		PlannedStart:        start,
		PlannedEnd:          end,
		WillClearDailyLimit: clearsDailyLimit,
		CurrentDailyLimit:   user.DailyLimit,
	}, nil
}

// GrantEntitlement 是全站四类会员授予来源（订单、CDK、捐域中奖、Root 人工）的唯一事务写入入口。
// 调用方必须在已有事务 tx 中调用（锁序：users 优先，严禁持目录写锁遍历会员）。
func GrantEntitlement(tx *gorm.DB, cal *localday.Calendar, req GrantRequest) (GrantResult, error) {
	if tx == nil {
		return GrantResult{}, gorm.ErrInvalidDB
	}
	if err := validateGrantRequest(&req); err != nil {
		return GrantResult{}, err
	}
	resolved, err := resolveCalendar(tx, cal)
	if err != nil {
		return GrantResult{}, err
	}
	user, err := BilledUser(tx, req.UserID)
	if err != nil {
		return GrantResult{}, err
	}
	session := tx.Session(&gorm.Session{NewDB: true})

	// 来源唯一幂等回读：相同 (source_kind, source_id) 一致参数直接幂等返回，异参报冲突绝不吞错。
	var existing models.MembershipGrant
	res := session.Where("source_kind = ? AND source_id = ?", req.SourceKind, req.SourceID).Limit(1).Find(&existing)
	if res.Error != nil {
		return GrantResult{}, res.Error
	}
	if res.RowsAffected > 0 {
		if !grantMatchesRequest(existing, req) {
			return GrantResult{}, ErrEntitlementConflict
		}
		var sched models.MembershipSchedule
		schedRes := session.Where("grant_id = ?", existing.ID).Limit(1).Find(&sched)
		if schedRes.Error != nil {
			return GrantResult{}, schedRes.Error
		}
		var schedPtr *models.MembershipSchedule
		if schedRes.RowsAffected > 0 {
			schedPtr = &sched
		}
		rev := user.EntitlementRev
		if rev < 1 {
			rev = 1
		}
		return GrantResult{
			Grant:          existing,
			Schedule:       schedPtr,
			Idempotent:     true,
			EntitlementRev: rev,
		}, nil
	}

	var plan models.Plan
	qPlan := session
	if sitecal.IsPostgres(session) {
		qPlan = qPlan.Clauses(clause.Locking{Strength: "SHARE"})
	}
	if err := qPlan.First(&plan, "id = ?", req.PlanID).Error; err != nil {
		return GrantResult{}, err
	}
	if plan.Code == models.PlanCodeFree {
		return GrantResult{}, ErrInvalidEntitlement
	}
	if _, err := LoadPlanBenefitVersion(session, req.PlanID, req.BenefitID); err != nil {
		return GrantResult{}, err
	}

	bases, timed, err := loadPlanSchedules(session, req.UserID, req.PlanID, true)
	if err != nil {
		return GrantResult{}, err
	}
	effect, lane, nextSeq, startAt, endAt, err := planEntitlementPlacement(session, resolved, req, bases, timed)
	if err != nil {
		return GrantResult{}, err
	}

	nowUTC := req.GrantedAt.UTC().Truncate(time.Microsecond)
	nextRev := user.EntitlementRev + 1
	if nextRev < 2 {
		nextRev = 2
	}

	grant := models.MembershipGrant{
		UserID:          req.UserID,
		PlanID:          req.PlanID,
		BenefitID:       req.BenefitID,
		SourceKind:      req.SourceKind,
		SourceID:        req.SourceID,
		TermKind:        req.TermKind,
		DurationDays:    req.DurationDays,
		DurationSeconds: req.DurationSeconds,
		DurationPolicy:  req.DurationPolicy,
		Effect:          effect,
		GrantedAt:       nowUTC,
		ActorID:         req.ActorID,
		OriginalStart:   startAt,
		OriginalEnd:     endAt,
		CreatedAt:       nowUTC,
	}
	if err := session.Create(&grant).Error; err != nil {
		return GrantResult{}, err
	}

	var schedPtr *models.MembershipSchedule
	if lane != "" && startAt != nil {
		sched := models.MembershipSchedule{
			GrantID:     grant.ID,
			UserID:      req.UserID,
			PlanID:      req.PlanID,
			Lane:        lane,
			Sequence:    nextSeq,
			StartAt:     startAt.UTC(),
			EndAt:       endAt,
			ScheduleRev: nextRev,
		}
		if err := session.Create(&sched).Error; err != nil {
			return GrantResult{}, err
		}
		schedPtr = &sched
	}

	// 兼容提案 §9.3：仅支付履约（order）与 Root 人工授予（root_assignment）在成功事务内清除旧正数 daily_limit，
	// CDK 兑换与捐域中奖一律不触碰 daily_limit，且所有来源均不触碰 user_quota_overrides。
	userUpdates := map[string]any{
		"entitlement_rev": nextRev,
		"updated_at":      nowUTC,
	}
	clearedDailyLimit := false
	if (req.SourceKind == models.EntitlementSourceOrder || req.SourceKind == models.EntitlementSourceRootAssignment) && user.DailyLimit > 0 {
		userUpdates["daily_limit"] = 0
		clearedDailyLimit = true
	}
	if err := session.Model(&models.User{}).Where("id = ?", user.ID).Updates(userUpdates).Error; err != nil {
		return GrantResult{}, err
	}

	return GrantResult{
		Grant:             grant,
		Schedule:          schedPtr,
		Idempotent:        false,
		ClearedDailyLimit: clearedDailyLimit,
		EntitlementRev:    nextRev,
	}, nil
}

func revokeFingerprint(targetUserID, grantID uint, reason string) string {
	encoded, _ := json.Marshal([]any{targetUserID, grantID, reason})
	sum := sha256.Sum256(encoded)
	return fmt.Sprintf("%x", sum)
}

type computedRevocationPlan struct {
	grant                   models.MembershipGrant
	targetSched             models.MembershipSchedule
	action                  string
	previousStart           time.Time
	previousEnd             *time.Time
	retainedUntil           *time.Time
	removedDurationSeconds  int64
	affected                []RescheduleDiffItem
	deleteGrantIDs          []uint
	updateSchedules         []models.MembershipSchedule
	fallbackToPermanentBase bool
	fallbackBenefitID       *uint
}

func isEntitlementUniqueConstraintError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, gorm.ErrDuplicatedKey) {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "unique constraint failed") ||
		strings.Contains(msg, "duplicate key") ||
		strings.Contains(msg, "23505")
}

func planManualRevocation(
	tx *gorm.DB,
	cal *localday.Calendar,
	targetUserID, grantID uint,
	now time.Time,
	forUpdate bool,
) (computedRevocationPlan, error) {
	session := tx.Session(&gorm.Session{NewDB: true})
	var grant models.MembershipGrant
	if err := session.First(&grant, "id = ? AND user_id = ?", grantID, targetUserID).Error; err != nil {
		return computedRevocationPlan{}, err
	}
	if grant.SourceKind != models.EntitlementSourceRootAssignment {
		return computedRevocationPlan{}, ErrRevokeNotAllowed
	}
	var existingRev models.MembershipRevocation
	revRes := session.Where("grant_id = ?", grant.ID).Limit(1).Find(&existingRev)
	if revRes.Error != nil {
		return computedRevocationPlan{}, revRes.Error
	}
	if revRes.RowsAffected > 0 {
		return computedRevocationPlan{}, ErrAlreadyRevoked
	}

	bases, timed, err := loadPlanSchedules(session, grant.UserID, grant.PlanID, forUpdate)
	if err != nil {
		return computedRevocationPlan{}, err
	}
	nowUTC := now.UTC().Truncate(time.Microsecond)

	// 永久底座撤销：仅移除本笔人工底座，不动其他永久底座也不动任何 timed 有限段（§9.1）。
	if grant.TermKind == models.EntitlementTermPermanent {
		idx := -1
		for i := range bases {
			if bases[i].GrantID == grant.ID {
				idx = i
				break
			}
		}
		if idx < 0 {
			return computedRevocationPlan{}, ErrAlreadyRevoked
		}
		target := bases[idx]
		var retained *time.Time
		if nowUTC.After(target.StartAt) {
			t := nowUTC
			retained = &t
		}
		remainingBases := make([]models.MembershipSchedule, 0, len(bases)-1)
		for i := range bases {
			if i != idx {
				remainingBases = append(remainingBases, bases[i])
			}
		}
		var fallbackBase bool
		var fallbackBenefitID *uint
		if fbGrant, _, fbErr := earliestActiveBaseGrant(session, remainingBases, nowUTC); fbErr != nil {
			return computedRevocationPlan{}, fbErr
		} else if fbGrant != nil {
			fallbackBase = true
			bid := fbGrant.BenefitID
			fallbackBenefitID = &bid
		}
		return computedRevocationPlan{
			grant:         grant,
			targetSched:   target,
			action:        "base_removed",
			previousStart: target.StartAt.UTC(),
			previousEnd:   nil,
			retainedUntil: retained,
			affected: []RescheduleDiffItem{
				{
					GrantID:  grant.ID,
					Action:   "base_removed",
					OldStart: target.StartAt.UTC(),
				},
			},
			deleteGrantIDs:          []uint{grant.ID},
			fallbackToPermanentBase: fallbackBase,
			fallbackBenefitID:       fallbackBenefitID,
		}, nil
	}

	// 有限段撤销：先定位目标段并校验剩余时长。
	idx := -1
	for i := range timed {
		if timed[i].GrantID == grant.ID {
			idx = i
			break
		}
	}
	if idx < 0 {
		return computedRevocationPlan{}, ErrAlreadyRevoked
	}
	target := timed[idx]
	if target.EndAt == nil {
		return computedRevocationPlan{}, fmt.Errorf("%w: timed schedule grant %d missing end_at", ErrEntitlementIntegrity, target.GrantID)
	}
	prevStart := target.StartAt.UTC()
	prevEnd := target.EndAt.UTC()
	if !nowUTC.Before(prevEnd) {
		return computedRevocationPlan{}, ErrGrantAlreadyElapsed
	}

	plan := computedRevocationPlan{
		grant:         grant,
		targetSched:   target,
		previousStart: prevStart,
		previousEnd:   &prevEnd,
	}

	var cursor time.Time
	if !nowUTC.After(prevStart) {
		// 未开始（含恰好在起点时刻）：整段移除，无剩余有效区间。
		plan.action = "cancelled"
		plan.retainedUntil = nil
		removed := prevEnd.Unix() - prevStart.Unix()
		if removed < 0 {
			removed = 0
		}
		plan.removedDurationSeconds = removed
		plan.deleteGrantIDs = []uint{grant.ID}
		plan.affected = append(plan.affected, RescheduleDiffItem{
			GrantID:  grant.ID,
			Action:   "cancelled",
			OldStart: prevStart,
			OldEnd:   &prevEnd,
		})
		cursor = prevStart
	} else {
		// 进行中：截断至 nowUTC，保留已用前缀 [prevStart, nowUTC)。
		plan.action = "truncated"
		retained := nowUTC
		plan.retainedUntil = &retained
		removed := prevEnd.Unix() - nowUTC.Unix()
		if removed < 0 {
			removed = 0
		}
		plan.removedDurationSeconds = removed
		updatedTarget := target
		updatedTarget.EndAt = &retained
		plan.updateSchedules = append(plan.updateSchedules, updatedTarget)
		plan.affected = append(plan.affected, RescheduleDiffItem{
			GrantID:  grant.ID,
			Action:   "truncated",
			OldStart: prevStart,
			OldEnd:   &prevEnd,
			NewStart: &prevStart,
			NewEnd:   &retained,
		})
		cursor = nowUTC
	}

	// 加载后续所有待前移段的不可变承诺，严格按原顺序保留各段各自承诺时长重算区间。
	followIDs := make([]uint, 0, len(timed)-idx-1)
	for j := idx + 1; j < len(timed); j++ {
		followIDs = append(followIDs, timed[j].GrantID)
	}
	followGrants, err := loadGrantsByIDs(session, followIDs)
	if err != nil {
		return computedRevocationPlan{}, err
	}
	for j := idx + 1; j < len(timed); j++ {
		seg := timed[j]
		fg, ok := followGrants[seg.GrantID]
		if !ok {
			return computedRevocationPlan{}, fmt.Errorf("%w: following grant %d missing", ErrEntitlementIntegrity, seg.GrantID)
		}
		newStart := cursor
		newEnd, err := advanceSegmentEnd(cal, newStart, fg.DurationPolicy, fg.DurationDays, fg.DurationSeconds)
		if err != nil {
			return computedRevocationPlan{}, err
		}
		oldStart := seg.StartAt.UTC()
		var oldEnd *time.Time
		if seg.EndAt != nil {
			oe := seg.EndAt.UTC()
			oldEnd = &oe
		}
		ns := newStart
		ne := newEnd
		updatedSeg := seg
		updatedSeg.StartAt = ns
		updatedSeg.EndAt = &ne
		plan.updateSchedules = append(plan.updateSchedules, updatedSeg)
		plan.affected = append(plan.affected, RescheduleDiffItem{
			GrantID:  seg.GrantID,
			Action:   "shifted",
			OldStart: oldStart,
			OldEnd:   oldEnd,
			NewStart: &ns,
			NewEnd:   &ne,
		})
		cursor = newEnd
	}

	// 若撤销后在 nowUTC 时刻该档再无覆盖的有限段，且存在有效永久底座，提示回落永久底座。
	hasActiveTimedAfter := false
	for k := 0; k < idx; k++ {
		if timed[k].EndAt != nil && !nowUTC.Before(timed[k].StartAt) && nowUTC.Before(*timed[k].EndAt) {
			hasActiveTimedAfter = true
			break
		}
	}
	if !hasActiveTimedAfter {
		for j := idx + 1; j < len(timed); j++ {
			// 第一段后续段从 cursor(<=now 或 prevStart) 起跑，若覆盖 nowUTC 则不会立即回落底座。
			// 取对应的更新项验证。
			for _, upd := range plan.updateSchedules {
				if upd.GrantID == timed[j].GrantID && upd.EndAt != nil && !nowUTC.Before(upd.StartAt) && nowUTC.Before(*upd.EndAt) {
					hasActiveTimedAfter = true
					break
				}
			}
			if hasActiveTimedAfter {
				break
			}
		}
	}
	if !hasActiveTimedAfter {
		if fbGrant, _, fbErr := earliestActiveBaseGrant(session, bases, nowUTC); fbErr != nil {
			return computedRevocationPlan{}, fbErr
		} else if fbGrant != nil {
			plan.fallbackToPermanentBase = true
			bid := fbGrant.BenefitID
			plan.fallbackBenefitID = &bid
		}
	}

	return plan, nil
}

// PreviewRevokeManualGrant 预演撤销指定 Root 人工授予的影响（不写库）。
func PreviewRevokeManualGrant(db *gorm.DB, cal *localday.Calendar, targetUserID, grantID uint, now time.Time) (RevokePreview, error) {
	if db == nil {
		return RevokePreview{}, gorm.ErrInvalidDB
	}
	if targetUserID == 0 || grantID == 0 {
		return RevokePreview{}, ErrInvalidEntitlement
	}
	if now.IsZero() {
		now = time.Now().UTC().Truncate(time.Microsecond)
	} else {
		now = now.UTC().Truncate(time.Microsecond)
	}
	resolved, err := resolveCalendar(db, cal)
	if err != nil {
		return RevokePreview{}, err
	}
	plan, err := planManualRevocation(db.Session(&gorm.Session{NewDB: true}), resolved, targetUserID, grantID, now, false)
	if err != nil {
		return RevokePreview{}, err
	}
	return RevokePreview{
		GrantID:                 plan.grant.ID,
		PlanID:                  plan.grant.PlanID,
		BenefitID:               plan.grant.BenefitID,
		TermKind:                plan.grant.TermKind,
		Action:                  plan.action,
		PreviousStart:           plan.previousStart,
		PreviousEnd:             plan.previousEnd,
		RetainedUntil:           plan.retainedUntil,
		RemovedDurationSeconds:  plan.removedDurationSeconds,
		Affected:                plan.affected,
		FallbackToPermanentBase: plan.fallbackToPermanentBase,
		FallbackBenefitID:       plan.fallbackBenefitID,
	}, nil
}

// RevokeManualGrant 在事务内原子撤销指定 Root 人工授予、重算后续排期、记录唯一撤销证据并递增账号权益修订号。
// 不触碰 users.daily_limit、user_quota_overrides、其他来源、别档时钟或历史已用记录。
func RevokeManualGrant(tx *gorm.DB, cal *localday.Calendar, req RevokeRequest) (RevokeResult, error) {
	if tx == nil {
		return RevokeResult{}, gorm.ErrInvalidDB
	}
	req.RequestID = strings.TrimSpace(req.RequestID)
	req.Reason = strings.TrimSpace(req.Reason)
	if req.TargetUserID == 0 || req.GrantID == 0 || req.ActorID == 0 ||
		req.RequestID == "" || len(req.RequestID) > 64 ||
		req.Reason == "" || len(req.Reason) > 240 {
		return RevokeResult{}, ErrInvalidEntitlement
	}
	if req.RevokedAt.IsZero() {
		req.RevokedAt = time.Now().UTC().Truncate(time.Microsecond)
	} else {
		req.RevokedAt = req.RevokedAt.UTC().Truncate(time.Microsecond)
	}
	resolved, err := resolveCalendar(tx, cal)
	if err != nil {
		return RevokeResult{}, err
	}
	user, err := BilledUser(tx, req.TargetUserID)
	if err != nil {
		return RevokeResult{}, err
	}
	session := tx.Session(&gorm.Session{NewDB: true})
	fp := revokeFingerprint(req.TargetUserID, req.GrantID, req.Reason)

	// (actor_id, request_id) 幂等重放：相同参数返回原结果，绝不二次前移；同号异参直接冲突。
	var byReq models.MembershipRevocation
	reqRes := session.Where("actor_id = ? AND request_id = ?", req.ActorID, req.RequestID).Limit(1).Find(&byReq)
	if reqRes.Error != nil {
		return RevokeResult{}, reqRes.Error
	}
	if reqRes.RowsAffected > 0 {
		if byReq.Fingerprint != fp || byReq.GrantID != req.GrantID {
			return RevokeResult{}, ErrEntitlementConflict
		}
		var diff []RescheduleDiffItem
		_ = json.Unmarshal([]byte(byReq.RescheduleDiffJSON), &diff)
		rev := user.EntitlementRev
		if rev < 1 {
			rev = 1
		}
		return RevokeResult{
			Revocation:     byReq,
			Affected:       diff,
			Idempotent:     true,
			EntitlementRev: rev,
		}, nil
	}

	plan, err := planManualRevocation(session, resolved, req.TargetUserID, req.GrantID, req.RevokedAt, true)
	if err != nil {
		return RevokeResult{}, err
	}

	nextRev := user.EntitlementRev + 1
	if nextRev < 2 {
		nextRev = 2
	}

	if len(plan.deleteGrantIDs) > 0 {
		if err := session.Where("grant_id IN ?", plan.deleteGrantIDs).Delete(&models.MembershipSchedule{}).Error; err != nil {
			return RevokeResult{}, err
		}
	}
	for _, upd := range plan.updateSchedules {
		if err := session.Model(&models.MembershipSchedule{}).
			Where("grant_id = ?", upd.GrantID).
			Updates(map[string]any{
				"start_at":     upd.StartAt.UTC(),
				"end_at":       upd.EndAt,
				"schedule_rev": nextRev,
			}).Error; err != nil {
			return RevokeResult{}, err
		}
	}

	diffBytes, err := json.Marshal(plan.affected)
	if err != nil {
		return RevokeResult{}, err
	}
	revocation := models.MembershipRevocation{
		GrantID:                plan.grant.ID,
		ActorID:                req.ActorID,
		RequestID:              req.RequestID,
		Fingerprint:            fp,
		RevokedAt:              req.RevokedAt,
		Reason:                 req.Reason,
		PreviousStart:          plan.previousStart,
		PreviousEnd:            plan.previousEnd,
		RetainedUntil:          plan.retainedUntil,
		RemovedDurationSeconds: plan.removedDurationSeconds,
		ScheduleRev:            nextRev,
		RescheduleDiffJSON:     string(diffBytes),
		CreatedAt:              req.RevokedAt,
	}
	if err := session.Create(&revocation).Error; err != nil {
		if isEntitlementUniqueConstraintError(err) {
			msg := strings.ToLower(err.Error())
			if strings.Contains(msg, "idx_membership_revocations_grant") || strings.Contains(msg, "membership_revocations.grant_id") {
				return RevokeResult{}, ErrAlreadyRevoked
			}
			if strings.Contains(msg, "idx_membership_revocations_actor_req") || strings.Contains(msg, "request_id") {
				return RevokeResult{}, ErrEntitlementConflict
			}
			if !sitecal.IsPostgres(session) {
				var existingGrantRev models.MembershipRevocation
				if gRes := session.Where("grant_id = ?", plan.grant.ID).Limit(1).Find(&existingGrantRev); gRes.Error == nil && gRes.RowsAffected > 0 {
					return RevokeResult{}, ErrAlreadyRevoked
				}
			}
			return RevokeResult{}, ErrEntitlementConflict
		}
		return RevokeResult{}, err
	}

	if err := session.Model(&models.User{}).Where("id = ?", user.ID).Updates(map[string]any{
		"entitlement_rev": nextRev,
		"updated_at":      req.RevokedAt,
	}).Error; err != nil {
		return RevokeResult{}, err
	}

	return RevokeResult{
		Revocation:     revocation,
		Affected:       plan.affected,
		Idempotent:     false,
		EntitlementRev: nextRev,
	}, nil
}
