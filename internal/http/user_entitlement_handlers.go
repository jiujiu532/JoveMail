package httpapi

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/sitecal"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var validEntitlementRequestID = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$`)

type adminUserEntitlementGrantDTO struct {
	ID               uint       `json:"id"`
	PlanID           uint       `json:"plan_id"`
	PlanCode         string     `json:"plan_code"`
	PlanName         string     `json:"plan_name"`
	BenefitID        uint       `json:"benefit_id"`
	BenefitVersionNo int64      `json:"benefit_version_no"`
	EffectiveTier    int        `json:"effective_tier"`
	SourceKind       string     `json:"source_kind"`
	SourceID         string     `json:"source_id"`
	TermKind         string     `json:"term_kind"`
	DurationDays     *int64     `json:"duration_days,omitempty"`
	DurationSeconds  *int64     `json:"duration_seconds,omitempty"`
	DurationPolicy   string     `json:"duration_policy"`
	Effect           string     `json:"effect"`
	State            string     `json:"state"`
	StartAt          *time.Time `json:"start_at,omitempty"`
	EndAt            *time.Time `json:"end_at,omitempty"`
	GrantedAt        time.Time  `json:"granted_at"`
	RevokedAt        *time.Time `json:"revoked_at,omitempty"`
	RevokeReason     string     `json:"revoke_reason,omitempty"`
	CanRevoke        bool       `json:"can_revoke"`
}

type adminCandidatePlanBenefitDTO struct {
	PlanID            uint   `json:"plan_id"`
	Code              string `json:"code"`
	Name              string `json:"name"`
	IsActive          bool   `json:"is_active"`
	BenefitID         uint   `json:"benefit_id"`
	VersionNo         int64  `json:"version_no"`
	EffectiveTier     int    `json:"effective_tier"`
	QuotaJSON         string `json:"quota_json"`
	DomainFreeMonthly int64  `json:"domain_free_monthly"`
	RentalDiscountBPS int64  `json:"rental_discount_bps"`
}

type adminUserEntitlementsDTO struct {
	UserID         uint                           `json:"user_id"`
	Email          string                         `json:"email"`
	DailyLimit     int64                          `json:"daily_limit"`
	EntitlementRev int64                          `json:"entitlement_rev"`
	Projection     quota.MembershipProjection     `json:"projection"`
	Grants         []adminUserEntitlementGrantDTO `json:"grants"`
	CandidatePlans []adminCandidatePlanBenefitDTO `json:"candidate_plans"`
}

type manualGrantPreviewInput struct {
	PlanID            uint   `json:"plan_id"`
	ExpectedBenefitID uint   `json:"expected_benefit_id"`
	TermKind          string `json:"term_kind"`
	DurationDays      *int64 `json:"duration_days"`
	ExpiresAt         string `json:"expires_at"`
}

type manualGrantCreateInput struct {
	RequestID         string `json:"request_id"`
	PlanID            uint   `json:"plan_id"`
	ExpectedBenefitID uint   `json:"expected_benefit_id"`
	TermKind          string `json:"term_kind"`
	DurationDays      *int64 `json:"duration_days"`
	ExpiresAt         string `json:"expires_at"`
	Reason            string `json:"reason"`
}

type manualGrantRevokeInput struct {
	RequestID string `json:"request_id"`
	Reason    string `json:"reason"`
}

type parsedManualGrantTerm struct {
	termKind        string
	durationDays    *int64
	durationSeconds *int64
	durationPolicy  string
	expiresAtKey    string
}

func parseManualGrantTerm(termKind string, durationDays *int64, expiresAtRaw string, now time.Time) (parsedManualGrantTerm, error) {
	termKind = strings.ToLower(strings.TrimSpace(termKind))
	expiresAtRaw = strings.TrimSpace(expiresAtRaw)
	switch termKind {
	case models.EntitlementTermPermanent:
		if durationDays != nil || expiresAtRaw != "" {
			return parsedManualGrantTerm{}, errors.New("permanent grant must not include duration_days or expires_at")
		}
		return parsedManualGrantTerm{
			termKind:       models.EntitlementTermPermanent,
			durationPolicy: models.DurationPolicyPermanent,
		}, nil
	case models.EntitlementTermFinite:
		hasDays := durationDays != nil
		hasExp := expiresAtRaw != ""
		if hasDays == hasExp {
			return parsedManualGrantTerm{}, errors.New("finite grant requires exactly one of duration_days or expires_at")
		}
		if hasDays {
			if *durationDays <= 0 || *durationDays > 365000 {
				return parsedManualGrantTerm{}, errors.New("duration_days must be between 1 and 365000")
			}
			d := *durationDays
			return parsedManualGrantTerm{
				termKind:       models.EntitlementTermFinite,
				durationDays:   &d,
				durationPolicy: models.DurationPolicyCalendarDays,
			}, nil
		}
		parsedExp, err := parseRFC3339Time(expiresAtRaw)
		if err != nil {
			return parsedManualGrantTerm{}, errors.New("expires_at must be valid RFC3339 timestamp")
		}
		nowUTC := now.UTC()
		parsedExpUTC := parsedExp.UTC()
		if !parsedExpUTC.After(nowUTC) {
			return parsedManualGrantTerm{}, errors.New("expires_at must be in the future")
		}
		if parsedExpUTC.Year() > 9999 {
			return parsedManualGrantTerm{}, errors.New("expires_at out of range")
		}
		secs := parsedExpUTC.Unix() - nowUTC.Unix()
		if secs <= 0 {
			secs = 1
		}
		if secs > 365000*86400 {
			return parsedManualGrantTerm{}, errors.New("expires_at out of range")
		}
		return parsedManualGrantTerm{
			termKind:        models.EntitlementTermFinite,
			durationSeconds: &secs,
			durationPolicy:  models.DurationPolicyAbsoluteSeconds,
			expiresAtKey:    parsedExpUTC.Format(time.RFC3339Nano),
		}, nil
	default:
		return parsedManualGrantTerm{}, errors.New("term_kind must be 'finite' or 'permanent'")
	}
}

func manualAssignmentFingerprint(targetUserID, planID, expectedBenefitID uint, term parsedManualGrantTerm, reason string) string {
	var daysVal int64
	if term.durationDays != nil {
		daysVal = *term.durationDays
	}
	encoded, _ := json.Marshal([]any{
		targetUserID,
		planID,
		expectedBenefitID,
		term.termKind,
		term.durationPolicy,
		daysVal,
		term.expiresAtKey,
		reason,
	})
	sum := sha256.Sum256(encoded)
	return fmt.Sprintf("%x", sum)
}

func (h *Handler) buildAdminUserEntitlements(tx *gorm.DB, target models.User, now time.Time) (adminUserEntitlementsDTO, error) {
	session := tx.Session(&gorm.Session{NewDB: true})
	proj, err := quota.ResolveMembershipAt(session, &target, now)
	if err != nil {
		return adminUserEntitlementsDTO{}, err
	}

	var plans []models.Plan
	if err := session.Order("sort_order ASC, id ASC").Find(&plans).Error; err != nil {
		return adminUserEntitlementsDTO{}, err
	}
	planByID := make(map[uint]models.Plan, len(plans))
	benefitIDSet := map[uint]struct{}{}
	for _, p := range plans {
		planByID[p.ID] = p
		if p.CurrentBenefitID != nil && *p.CurrentBenefitID > 0 {
			benefitIDSet[*p.CurrentBenefitID] = struct{}{}
		}
	}

	var grants []models.MembershipGrant
	if err := session.Where("user_id = ?", target.ID).Order("id DESC").Find(&grants).Error; err != nil {
		return adminUserEntitlementsDTO{}, err
	}
	grantIDs := make([]uint, 0, len(grants))
	for _, g := range grants {
		grantIDs = append(grantIDs, g.ID)
		benefitIDSet[g.BenefitID] = struct{}{}
	}

	schedByGrant := map[uint]models.MembershipSchedule{}
	revByGrant := map[uint]models.MembershipRevocation{}
	if len(grantIDs) > 0 {
		var scheds []models.MembershipSchedule
		if err := session.Where("grant_id IN ?", grantIDs).Find(&scheds).Error; err != nil {
			return adminUserEntitlementsDTO{}, err
		}
		for _, s := range scheds {
			schedByGrant[s.GrantID] = s
		}
		var revs []models.MembershipRevocation
		if err := session.Where("grant_id IN ?", grantIDs).Find(&revs).Error; err != nil {
			return adminUserEntitlementsDTO{}, err
		}
		for _, r := range revs {
			revByGrant[r.GrantID] = r
		}
	}

	benefitByID := map[uint]models.PlanBenefitVersion{}
	if len(benefitIDSet) > 0 {
		bids := make([]uint, 0, len(benefitIDSet))
		for id := range benefitIDSet {
			bids = append(bids, id)
		}
		var benefits []models.PlanBenefitVersion
		if err := session.Where("id IN ?", bids).Find(&benefits).Error; err != nil {
			return adminUserEntitlementsDTO{}, err
		}
		for _, b := range benefits {
			benefitByID[b.ID] = b
		}
	}

	nowUTC := now.UTC()
	grantDTOs := make([]adminUserEntitlementGrantDTO, 0, len(grants))
	for _, g := range grants {
		p := planByID[g.PlanID]
		planName := p.Name
		if planName == "" {
			planName = p.Code
		}
		b := benefitByID[g.BenefitID]
		rev, hasRev := revByGrant[g.ID]
		sched, hasSched := schedByGrant[g.ID]

		var startAt, endAt *time.Time
		state := "elapsed"
		if hasSched {
			s := sched.StartAt.UTC()
			startAt = &s
			if sched.EndAt != nil {
				e := sched.EndAt.UTC()
				endAt = &e
			}
			switch {
			case sched.Lane == models.EntitlementLaneBase:
				if sched.StartAt.After(nowUTC) {
					state = "queued"
				} else {
					state = "active_base"
				}
			case sched.EndAt != nil && !nowUTC.Before(*sched.EndAt):
				if hasRev {
					state = "truncated"
				} else {
					state = "elapsed"
				}
			case nowUTC.Before(sched.StartAt):
				state = "queued"
			default:
				state = "running"
			}
		} else if hasRev {
			if rev.RetainedUntil != nil {
				state = "truncated"
			} else {
				state = "cancelled"
			}
			ps := rev.PreviousStart.UTC()
			startAt = &ps
			endAt = rev.PreviousEnd
		} else if g.Effect == models.EntitlementEffectNoopCoveredByPermanent {
			state = "noop"
		}

		canRevoke := g.SourceKind == models.EntitlementSourceRootAssignment &&
			!hasRev &&
			(state == "running" || state == "queued" || state == "active_base")

		dto := adminUserEntitlementGrantDTO{
			ID:               g.ID,
			PlanID:           g.PlanID,
			PlanCode:         p.Code,
			PlanName:         planName,
			BenefitID:        g.BenefitID,
			BenefitVersionNo: b.VersionNo,
			EffectiveTier:    b.EffectiveTier,
			SourceKind:       g.SourceKind,
			SourceID:         g.SourceID,
			TermKind:         g.TermKind,
			DurationDays:     g.DurationDays,
			DurationSeconds:  g.DurationSeconds,
			DurationPolicy:   g.DurationPolicy,
			Effect:           g.Effect,
			State:            state,
			StartAt:          startAt,
			EndAt:            endAt,
			GrantedAt:        g.GrantedAt.UTC(),
			CanRevoke:        canRevoke,
		}
		if hasRev {
			rt := rev.RevokedAt.UTC()
			dto.RevokedAt = &rt
			dto.RevokeReason = rev.Reason
		}
		grantDTOs = append(grantDTOs, dto)
	}

	candidates := make([]adminCandidatePlanBenefitDTO, 0, len(plans))
	for _, p := range plans {
		if p.Code == models.PlanCodeFree || !p.IsActive || p.CurrentBenefitID == nil || *p.CurrentBenefitID == 0 {
			continue
		}
		b, ok := benefitByID[*p.CurrentBenefitID]
		if !ok || b.PlanID != p.ID {
			continue
		}
		name := p.Name
		if name == "" {
			name = p.Code
		}
		candidates = append(candidates, adminCandidatePlanBenefitDTO{
			PlanID:            p.ID,
			Code:              p.Code,
			Name:              name,
			IsActive:          p.IsActive,
			BenefitID:         b.ID,
			VersionNo:         b.VersionNo,
			EffectiveTier:     b.EffectiveTier,
			QuotaJSON:         b.QuotaJSON,
			DomainFreeMonthly: b.DomainFreeMonthly,
			RentalDiscountBPS: b.RentalDiscountBPS,
		})
	}

	revNum := target.EntitlementRev
	if revNum < 1 {
		revNum = 1
	}
	return adminUserEntitlementsDTO{
		UserID:         target.ID,
		Email:          target.Email,
		DailyLimit:     target.DailyLimit,
		EntitlementRev: revNum,
		Projection:     proj,
		Grants:         grantDTOs,
		CandidatePlans: candidates,
	}, nil
}

func (h *Handler) requireRootUserTarget(c *gin.Context) (*models.User, *models.User, bool) {
	manager, allowed := h.requireAdminSession(c)
	if !allowed {
		return nil, nil, false
	}
	if !manager.IsSiteRoot() {
		apiRouteNotFound(c)
		return nil, nil, false
	}
	id, err := auth.ParseUintID(c.Param("id"))
	if err != nil || id == 0 {
		fail(c, http.StatusBadRequest, "invalid user id")
		return nil, nil, false
	}
	var target models.User
	if err := h.DB.First(&target, "id = ?", id).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusNotFound, "user not found")
			return nil, nil, false
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return nil, nil, false
	}
	return manager, &target, true
}

func loadCandidatePlanForManualGrant(tx *gorm.DB, planID, expectedBenefitID uint, forShare bool) (models.Plan, models.PlanBenefitVersion, error) {
	if planID == 0 || expectedBenefitID == 0 {
		return models.Plan{}, models.PlanBenefitVersion{}, httpStatusError{Status: http.StatusBadRequest, Message: "plan_id and expected_benefit_id are required"}
	}
	session := tx.Session(&gorm.Session{NewDB: true})
	q := session
	if forShare && sitecal.IsPostgres(session) {
		q = q.Clauses(clause.Locking{Strength: "SHARE"})
	}
	var plan models.Plan
	if err := q.First(&plan, "id = ?", planID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return models.Plan{}, models.PlanBenefitVersion{}, httpStatusError{Status: http.StatusBadRequest, Message: "plan not found"}
		}
		return models.Plan{}, models.PlanBenefitVersion{}, err
	}
	if plan.Code == models.PlanCodeFree {
		return models.Plan{}, models.PlanBenefitVersion{}, httpStatusError{Status: http.StatusBadRequest, Message: "free plan cannot be manually granted"}
	}
	if !plan.IsActive {
		return models.Plan{}, models.PlanBenefitVersion{}, httpStatusError{Status: http.StatusBadRequest, Message: "inactive plan cannot be manually granted"}
	}
	if plan.CurrentBenefitID == nil || *plan.CurrentBenefitID == 0 {
		return models.Plan{}, models.PlanBenefitVersion{}, httpStatusError{Status: http.StatusConflict, Message: "plan has no published benefit version"}
	}
	benefit, err := quota.LoadPlanBenefitVersion(session, plan.ID, *plan.CurrentBenefitID)
	if err != nil {
		return models.Plan{}, models.PlanBenefitVersion{}, err
	}
	if *plan.CurrentBenefitID != expectedBenefitID {
		planName := plan.Name
		if planName == "" {
			planName = plan.Code
		}
		return plan, *benefit, &settingsVersionConflictError{
			CurrentVersion: benefit.VersionNo,
			Latest: adminCandidatePlanBenefitDTO{
				PlanID:            plan.ID,
				Code:              plan.Code,
				Name:              planName,
				IsActive:          plan.IsActive,
				BenefitID:         benefit.ID,
				VersionNo:         benefit.VersionNo,
				EffectiveTier:     benefit.EffectiveTier,
				QuotaJSON:         benefit.QuotaJSON,
				DomainFreeMonthly: benefit.DomainFreeMonthly,
				RentalDiscountBPS: benefit.RentalDiscountBPS,
			},
			Message: "plan benefit version changed, reload before granting",
		}
	}
	return plan, *benefit, nil
}

// GET /api/admin/users/:id/entitlements — Root 查看指定用户的分段会员投影、全来源明细与候选套餐权益版本。
func (h *Handler) getAdminUserEntitlements(c *gin.Context) {
	_, target, okTarget := h.requireRootUserTarget(c)
	if !okTarget {
		return
	}
	dto, err := h.buildAdminUserEntitlements(h.dbWithCalendar(), *target, h.now())
	if err != nil {
		handleEntitlementWriteError(c, err)
		return
	}
	ok(c, dto)
}

// POST /api/admin/users/:id/manual-grants/preview — Root 授予前只读预演（不写库），返回候选版本、预计起止与旧日限影响。
func (h *Handler) previewAdminUserManualGrant(c *gin.Context) {
	_, target, okTarget := h.requireRootUserTarget(c)
	if !okTarget {
		return
	}
	var input manualGrantPreviewInput
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	now := h.now()
	term, err := parseManualGrantTerm(input.TermKind, input.DurationDays, input.ExpiresAt, now)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	plan, benefit, err := loadCandidatePlanForManualGrant(h.DB, input.PlanID, input.ExpectedBenefitID, false)
	if err != nil {
		handleEntitlementWriteError(c, err)
		return
	}
	preview, err := quota.PreviewGrantEntitlement(h.dbWithCalendar(), h.calendar(), quota.GrantRequest{
		UserID:          target.ID,
		PlanID:          plan.ID,
		BenefitID:       benefit.ID,
		SourceKind:      models.EntitlementSourceRootAssignment,
		SourceID:        "preview",
		TermKind:        term.termKind,
		DurationDays:    term.durationDays,
		DurationSeconds: term.durationSeconds,
		DurationPolicy:  term.durationPolicy,
		GrantedAt:       now,
	})
	if err != nil {
		handleEntitlementWriteError(c, err)
		return
	}
	ok(c, gin.H{
		"plan_id":                preview.PlanID,
		"benefit_id":             preview.BenefitID,
		"version_no":             benefit.VersionNo,
		"term_kind":              preview.TermKind,
		"duration_days":          preview.DurationDays,
		"duration_seconds":       preview.DurationSeconds,
		"duration_policy":        preview.DurationPolicy,
		"effect":                 preview.Effect,
		"planned_start":          preview.PlannedStart,
		"planned_end":            preview.PlannedEnd,
		"will_clear_daily_limit": preview.WillClearDailyLimit,
		"current_daily_limit":    preview.CurrentDailyLimit,
	})
}

// POST /api/admin/users/:id/manual-grants — Root 确认独立人工授予（强校验 request_id 与 expected_benefit_id）。
func (h *Handler) createAdminUserManualGrant(c *gin.Context) {
	manager, target, okTarget := h.requireRootUserTarget(c)
	if !okTarget {
		return
	}
	var input manualGrantCreateInput
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	requestID := strings.TrimSpace(input.RequestID)
	if !validEntitlementRequestID.MatchString(requestID) {
		fail(c, http.StatusBadRequest, "valid request_id is required")
		return
	}
	reason := strings.TrimSpace(input.Reason)
	if len(reason) > 240 {
		fail(c, http.StatusBadRequest, "reason is too long")
		return
	}
	now := h.now()
	term, err := parseManualGrantTerm(input.TermKind, input.DurationDays, input.ExpiresAt, now)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	fp := manualAssignmentFingerprint(target.ID, input.PlanID, input.ExpectedBenefitID, term, reason)
	cal := h.calendar()

	var assignment models.RootAssignment
	var grantRes quota.GrantResult
	var idempotent bool
	var refreshedTarget models.User

	err = h.dbWithCalendar().Transaction(func(tx *gorm.DB) error {
		lockedUser, err := quota.BilledUser(tx, target.ID)
		if err != nil {
			return err
		}
		session := tx.Session(&gorm.Session{NewDB: true})

		// (actor_id, request_id) 幂等重放优先检查，避免同号重试因套餐改版误报冲突或重复排队。
		var existing models.RootAssignment
		findRes := session.Where("actor_id = ? AND request_id = ?", manager.ID, requestID).Limit(1).Find(&existing)
		if findRes.Error != nil {
			return findRes.Error
		}
		if findRes.RowsAffected > 0 {
			if existing.Fingerprint != fp || existing.TargetUserID != target.ID {
				return quota.ErrEntitlementConflict
			}
			var existingGrant models.MembershipGrant
			if err := session.First(&existingGrant, "source_kind = ? AND source_id = ?",
				models.EntitlementSourceRootAssignment, strconv.FormatUint(uint64(existing.ID), 10)).Error; err != nil {
				return err
			}
			var existingSched models.MembershipSchedule
			sRes := session.Where("grant_id = ?", existingGrant.ID).Limit(1).Find(&existingSched)
			if sRes.Error != nil {
				return sRes.Error
			}
			var schedPtr *models.MembershipSchedule
			if sRes.RowsAffected > 0 {
				schedPtr = &existingSched
			}
			assignment = existing
			grantRes = quota.GrantResult{
				Grant:          existingGrant,
				Schedule:       schedPtr,
				Idempotent:     true,
				EntitlementRev: lockedUser.EntitlementRev,
			}
			idempotent = true
			refreshedTarget = *lockedUser
			return nil
		}

		plan, benefit, err := loadCandidatePlanForManualGrant(session, input.PlanID, input.ExpectedBenefitID, true)
		if err != nil {
			return err
		}
		nowUTC := now.UTC().Truncate(time.Microsecond)
		assignment = models.RootAssignment{
			ActorID:         manager.ID,
			TargetUserID:    target.ID,
			RequestID:       requestID,
			Fingerprint:     fp,
			PlanID:          plan.ID,
			BenefitID:       benefit.ID,
			TermKind:        term.termKind,
			DurationDays:    term.durationDays,
			DurationSeconds: term.durationSeconds,
			DurationPolicy:  term.durationPolicy,
			Reason:          reason,
			ConfirmedAt:     nowUTC,
			CreatedAt:       nowUTC,
		}
		if err := session.Create(&assignment).Error; err != nil {
			if isUniqueConstraintError(err) {
				return quota.ErrEntitlementConflict
			}
			return err
		}
		actorID := manager.ID
		grantRes, err = quota.GrantEntitlement(tx, cal, quota.GrantRequest{
			UserID:          target.ID,
			PlanID:          plan.ID,
			BenefitID:       benefit.ID,
			SourceKind:      models.EntitlementSourceRootAssignment,
			SourceID:        strconv.FormatUint(uint64(assignment.ID), 10),
			TermKind:        term.termKind,
			DurationDays:    term.durationDays,
			DurationSeconds: term.durationSeconds,
			DurationPolicy:  term.durationPolicy,
			GrantedAt:       nowUTC,
			ActorID:         &actorID,
		})
		if err != nil {
			return err
		}
		return session.First(&refreshedTarget, "id = ?", target.ID).Error
	})
	if err != nil {
		handleEntitlementWriteError(c, err)
		return
	}

	if !idempotent {
		h.audit("user.entitlement_grant", actor(c), target.Email,
			fmt.Sprintf("assignment=%d grant=%d plan=%d benefit=%d term=%s", assignment.ID, grantRes.Grant.ID, assignment.PlanID, assignment.BenefitID, assignment.TermKind))
	}
	entDTO, err := h.buildAdminUserEntitlements(h.dbWithCalendar(), refreshedTarget, now)
	if err != nil {
		handleEntitlementWriteError(c, err)
		return
	}
	var startAt, endAt *time.Time
	if grantRes.Schedule != nil {
		s := grantRes.Schedule.StartAt.UTC()
		startAt = &s
		endAt = grantRes.Schedule.EndAt
	}
	ok(c, gin.H{
		"assignment_id":       assignment.ID,
		"grant_id":            grantRes.Grant.ID,
		"plan_id":             assignment.PlanID,
		"benefit_id":          assignment.BenefitID,
		"effect":              grantRes.Grant.Effect,
		"start_at":            startAt,
		"end_at":              endAt,
		"cleared_daily_limit": grantRes.ClearedDailyLimit,
		"idempotent":          idempotent,
		"entitlements":        entDTO,
	})
}

// POST /api/admin/users/:id/manual-grants/:grant_id/revoke-preview — Root 撤销指定人工授予前的只读影响预演。
func (h *Handler) previewAdminUserManualGrantRevoke(c *gin.Context) {
	_, target, okTarget := h.requireRootUserTarget(c)
	if !okTarget {
		return
	}
	grantID, err := auth.ParseUintID(c.Param("grant_id"))
	if err != nil || grantID == 0 {
		fail(c, http.StatusBadRequest, "invalid grant_id")
		return
	}
	preview, err := quota.PreviewRevokeManualGrant(h.dbWithCalendar(), h.calendar(), target.ID, grantID, h.now())
	if err != nil {
		handleEntitlementWriteError(c, err)
		return
	}
	ok(c, preview)
}

// POST /api/admin/users/:id/manual-grants/:grant_id/revoke — Root 原子撤销指定人工授予并重算后续排期。
func (h *Handler) revokeAdminUserManualGrant(c *gin.Context) {
	manager, target, okTarget := h.requireRootUserTarget(c)
	if !okTarget {
		return
	}
	grantID, err := auth.ParseUintID(c.Param("grant_id"))
	if err != nil || grantID == 0 {
		fail(c, http.StatusBadRequest, "invalid grant_id")
		return
	}
	var input manualGrantRevokeInput
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	requestID := strings.TrimSpace(input.RequestID)
	if !validEntitlementRequestID.MatchString(requestID) {
		fail(c, http.StatusBadRequest, "valid request_id is required")
		return
	}
	reason := strings.TrimSpace(input.Reason)
	if reason == "" || len(reason) > 240 {
		fail(c, http.StatusBadRequest, "reason is required and must be 240 bytes or fewer")
		return
	}

	now := h.now()
	cal := h.calendar()
	var revRes quota.RevokeResult
	var refreshedTarget models.User
	err = h.dbWithCalendar().Transaction(func(tx *gorm.DB) error {
		var txErr error
		revRes, txErr = quota.RevokeManualGrant(tx, cal, quota.RevokeRequest{
			TargetUserID: target.ID,
			GrantID:      grantID,
			ActorID:      manager.ID,
			RequestID:    requestID,
			Reason:       reason,
			RevokedAt:    now,
		})
		if txErr != nil {
			return txErr
		}
		return tx.Session(&gorm.Session{NewDB: true}).First(&refreshedTarget, "id = ?", target.ID).Error
	})
	if err != nil {
		handleEntitlementWriteError(c, err)
		return
	}

	if !revRes.Idempotent {
		h.audit("user.entitlement_revoke", actor(c), target.Email,
			fmt.Sprintf("revocation=%d grant=%d removed_sec=%d", revRes.Revocation.ID, grantID, revRes.Revocation.RemovedDurationSeconds))
	}
	entDTO, err := h.buildAdminUserEntitlements(h.dbWithCalendar(), refreshedTarget, now)
	if err != nil {
		handleEntitlementWriteError(c, err)
		return
	}
	ok(c, gin.H{
		"revocation_id": revRes.Revocation.ID,
		"grant_id":      revRes.Revocation.GrantID,
		"idempotent":    revRes.Idempotent,
		"affected":      revRes.Affected,
		"entitlements":  entDTO,
	})
}

func handleEntitlementWriteError(c *gin.Context, err error) {
	var conflict *settingsVersionConflictError
	var statusErr httpStatusError
	switch {
	case errors.As(err, &conflict):
		handleSettingsWriteError(c, err)
	case errors.As(err, &statusErr):
		fail(c, statusErr.Status, statusErr.Message)
	case errors.Is(err, gorm.ErrRecordNotFound):
		fail(c, http.StatusNotFound, "not_found")
	case errors.Is(err, quota.ErrInvalidEntitlement), errors.Is(err, quota.ErrRevokeNotAllowed):
		fail(c, http.StatusBadRequest, err.Error())
	case errors.Is(err, quota.ErrEntitlementConflict), errors.Is(err, quota.ErrAlreadyRevoked), errors.Is(err, quota.ErrGrantAlreadyElapsed):
		fail(c, http.StatusConflict, err.Error())
	case errors.Is(err, quota.ErrEntitlementIntegrity):
		fail(c, http.StatusInternalServerError, err.Error())
	default:
		fail(c, http.StatusInternalServerError, "entitlement operation failed")
	}
}
