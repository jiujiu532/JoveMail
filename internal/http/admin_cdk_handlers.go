package httpapi

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/cdk"
	"jovemail/internal/models"
	"jovemail/internal/sitecal"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

const cdkBatchMaxItems = 50

type adminCDKCreateRequest struct {
	Type              string          `json:"type"`
	Payload           json.RawMessage `json:"payload"`
	MaxUses           *int            `json:"max_uses"`
	ExpiresAt         string          `json:"expires_at"`
	Batch             string          `json:"batch"`
	Count             *int            `json:"count"`
	IssueID           string          `json:"issue_id"`
	ExpectedBenefitID *uint           `json:"expected_benefit_id"`
}

// adminCDKPlanOptionDTO 是仅授予 codes 权限时可读取的受限发码套餐选项，
// 绝不透出定价、配额、配置版本或配置历史字段。
type adminCDKPlanOptionDTO struct {
	ID                      uint   `json:"id"`
	Code                    string `json:"code"`
	Name                    string `json:"name"`
	CurrentBenefitID        uint   `json:"current_benefit_id"`
	CurrentBenefitVersionNo int64  `json:"current_benefit_version_no"`
}

type adminCDKDTO struct {
	ID               uint       `json:"id"`
	Prefix           string     `json:"prefix"`
	Type             string     `json:"type"`
	Status           string     `json:"status"`
	EffectiveStatus  string     `json:"effective_status"`
	RedeemCount      int        `json:"redeem_count"`
	MaxUses          int        `json:"max_uses"`
	ExpiresAt        *time.Time `json:"expires_at,omitempty"`
	Batch            string     `json:"batch,omitempty"`
	IssueSpecID      *uint      `json:"issue_spec_id,omitempty"`
	BenefitID        *uint      `json:"benefit_id,omitempty"`
	BenefitVersionNo int64      `json:"benefit_version_no,omitempty"`
	PlanID           *uint      `json:"plan_id,omitempty"`
	PlanName         string     `json:"plan_name,omitempty"`
	DurationDays     *int64     `json:"duration_days,omitempty"`
	TermKind         string     `json:"term_kind,omitempty"`
	AmountCents      *int64     `json:"amount_cents,omitempty"`
	CreatedAt        time.Time  `json:"created_at"`
}

type adminCDKCreatedDTO struct {
	adminCDKDTO
	Code string `json:"code"`
}

type adminCDKsQueryFilter struct {
	Type          string
	Status        string
	Query         string
	CreatedFrom   *time.Time
	CreatedBefore *time.Time
	Sort          string
	Direction     string
}

type adminCDKsSummaryDTO struct {
	Total     int64 `json:"total"`
	Active    int64 `json:"active"`
	Void      int64 `json:"void"`
	Exhausted int64 `json:"exhausted"`
	Expired   int64 `json:"expired"`
}

// GET /api/admin/cdks/plan-options — 受限发码套餐选项（仅 codes 权限，不含价格/配额/配置版本/历史）。
func (h *Handler) listAdminCDKPlanOptions(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	var options []adminCDKPlanOptionDTO
	if err := withReadView(h.DB, func(tx *gorm.DB) error {
		var plans []models.Plan
		if err := tx.Session(&gorm.Session{NewDB: true}).
			Select("id", "code", "name", "current_benefit_id").
			Where("is_active = ? AND code <> ? AND current_benefit_id IS NOT NULL AND current_benefit_id > 0", true, models.PlanCodeFree).
			Order("sort_order ASC, id ASC").
			Find(&plans).Error; err != nil {
			return err
		}
		benefitIDs := make([]uint, 0, len(plans))
		for _, p := range plans {
			if p.CurrentBenefitID != nil && *p.CurrentBenefitID > 0 {
				benefitIDs = append(benefitIDs, *p.CurrentBenefitID)
			}
		}
		verByID, err := batchBenefitVersionNosByIDsTx(tx, benefitIDs)
		if err != nil {
			return err
		}
		options = make([]adminCDKPlanOptionDTO, 0, len(plans))
		for _, p := range plans {
			if p.CurrentBenefitID == nil || *p.CurrentBenefitID == 0 {
				continue
			}
			verNo := verByID[*p.CurrentBenefitID]
			if verNo <= 0 {
				continue
			}
			name := strings.TrimSpace(p.Name)
			if name == "" {
				name = p.Code
			}
			options = append(options, adminCDKPlanOptionDTO{
				ID:                      p.ID,
				Code:                    p.Code,
				Name:                    name,
				CurrentBenefitID:        *p.CurrentBenefitID,
				CurrentBenefitVersionNo: verNo,
			})
		}
		return nil
	}); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, gin.H{"plans": options})
}

func (h *Handler) lookupAdminCDKPlanOption(planID uint) *adminCDKPlanOptionDTO {
	if planID == 0 {
		return nil
	}
	var plan models.Plan
	if err := h.DB.Session(&gorm.Session{NewDB: true}).
		Select("id", "code", "name", "is_active", "current_benefit_id").
		Where("id = ? AND is_active = ? AND code <> ? AND current_benefit_id IS NOT NULL AND current_benefit_id > 0", planID, true, models.PlanCodeFree).
		First(&plan).Error; err != nil {
		return nil
	}
	if plan.CurrentBenefitID == nil || *plan.CurrentBenefitID == 0 {
		return nil
	}
	verNo := benefitVersionNoTx(h.DB, plan.CurrentBenefitID)
	if verNo <= 0 {
		return nil
	}
	name := strings.TrimSpace(plan.Name)
	if name == "" {
		name = plan.Code
	}
	return &adminCDKPlanOptionDTO{
		ID:                      plan.ID,
		Code:                    plan.Code,
		Name:                    name,
		CurrentBenefitID:        *plan.CurrentBenefitID,
		CurrentBenefitVersionNo: verNo,
	}
}

func (h *Handler) createAdminCDKs(c *gin.Context) {
	admin, allowed := h.requireAdminSession(c)
	if !allowed {
		return
	}
	var input adminCDKCreateRequest
	if err := c.ShouldBindJSON(&input); err != nil {
		fail(c, http.StatusBadRequest, "invalid json")
		return
	}
	if input.MaxUses == nil || *input.MaxUses < 1 {
		fail(c, http.StatusBadRequest, "max_uses must be at least 1")
		return
	}
	count := 1
	if input.Count != nil {
		count = *input.Count
	}
	if count < 1 || count > cdkBatchMaxItems {
		fail(c, http.StatusBadRequest, "count must be between 1 and 50")
		return
	}
	now := h.now()
	expiresAt, err := parseFutureRFC3339(input.ExpiresAt, now)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	createdBy := admin.ID
	issuedBatch, spec, err := cdk.IssueBatch(h.DB, cdk.BatchIssueSpec{
		Type:              input.Type,
		Payload:           input.Payload,
		MaxUses:           *input.MaxUses,
		Count:             count,
		ExpiresAt:         expiresAt,
		Batch:             input.Batch,
		CreatedBy:         &createdBy,
		IssueID:           input.IssueID,
		ExpectedBenefitID: input.ExpectedBenefitID,
		Now:               now,
	})
	if err != nil {
		if errors.Is(err, cdk.ErrBenefitChanged) {
			var payload struct {
				PlanID uint `json:"plan_id"`
			}
			_ = json.Unmarshal(input.Payload, &payload)
			if latest := h.lookupAdminCDKPlanOption(payload.PlanID); latest != nil {
				failWithCodeData(c, http.StatusConflict, ErrorCodeVersionConflict, err.Error(), gin.H{
					"latest": latest,
				})
				return
			}
			failWithCode(c, http.StatusConflict, ErrorCodeVersionConflict, err.Error())
			return
		}
		if errors.Is(err, cdk.ErrIssueConflict) {
			fail(c, http.StatusConflict, err.Error())
			return
		}
		fail(c, cdkIssueStatus(err), err.Error())
		return
	}

	var planName string
	var benefitVerNo int64
	if spec != nil {
		var p models.Plan
		if err := h.DB.Session(&gorm.Session{NewDB: true}).Select("id", "code", "name").First(&p, spec.PlanID).Error; err == nil {
			planName = strings.TrimSpace(p.Name)
			if planName == "" {
				planName = p.Code
			}
		}
		bid := spec.BenefitID
		benefitVerNo = benefitVersionNoTx(h.DB, &bid)
	}
	asOf := now.UTC()
	items := make([]adminCDKCreatedDTO, 0, len(issuedBatch))
	for _, issued := range issuedBatch {
		h.audit("cdk.create", admin.Email, issued.Row.CodePrefix, "")
		dto := adminCDKToDTO(issued.Row, asOf, spec, planName, benefitVerNo)
		items = append(items, adminCDKCreatedDTO{
			adminCDKDTO: dto,
			Code:        issued.Plain,
		})
	}
	created(c, gin.H{"items": items})
}

func parseAdminCDKsQuery(c *gin.Context) (page, perPage int, filter adminCDKsQueryFilter, err error) {
	page, err = parseConsolePage(c.Query("page"))
	if err != nil {
		return 0, 0, adminCDKsQueryFilter{}, err
	}
	perPage, err = parseConsolePerPage(c.Query("per_page"), adminCDKsDatasetSpec)
	if err != nil {
		return 0, 0, adminCDKsQueryFilter{}, err
	}
	codeType, err := parseConsoleEnumFilter("type", c.Query("type"), adminCDKsDatasetSpec)
	if err != nil {
		return 0, 0, adminCDKsQueryFilter{}, err
	}
	status, err := parseConsoleEnumFilter("status", c.Query("status"), adminCDKsDatasetSpec)
	if err != nil {
		return 0, 0, adminCDKsQueryFilter{}, err
	}
	q, err := parseConsoleSearch(c.Query("q"))
	if err != nil {
		return 0, 0, adminCDKsQueryFilter{}, err
	}
	createdFrom, createdBefore, err := parseConsoleTimeRange(c.Query("created_from"), c.Query("created_before"), adminCDKsDatasetSpec)
	if err != nil {
		return 0, 0, adminCDKsQueryFilter{}, err
	}
	sortKey, direction, err := parseConsoleSort(c.Query("sort"), c.Query("direction"), adminCDKsDatasetSpec)
	if err != nil {
		return 0, 0, adminCDKsQueryFilter{}, err
	}
	return page, perPage, adminCDKsQueryFilter{
		Type:          codeType,
		Status:        status,
		Query:         q,
		CreatedFrom:   createdFrom,
		CreatedBefore: createdBefore,
		Sort:          sortKey,
		Direction:     direction,
	}, nil
}

// buildAdminCDKsQuery 构造管理端兑换码查询：搜索严格限定 code_prefix 与 batch，永不检索 code_hash 或明文。
func buildAdminCDKsQuery(tx *gorm.DB, filter adminCDKsQueryFilter, asOf time.Time) *gorm.DB {
	query := tx.Model(&models.CDK{})
	if filter.Type != "" {
		query = query.Where("cdks.code_type = ?", filter.Type)
	}
	switch filter.Status {
	case models.CDKStatusVoid:
		query = query.Where("cdks.status = ?", models.CDKStatusVoid)
	case "exhausted":
		query = query.Where("cdks.status = ? AND cdks.redeem_count >= cdks.max_uses", models.CDKStatusActive)
	case "expired":
		expCond, expArg := sitecal.TimestampAtOrBeforeExpr(tx, "cdks.expires_at", asOf)
		query = query.Where("cdks.status = ? AND cdks.redeem_count < cdks.max_uses AND cdks.expires_at IS NOT NULL AND "+expCond, models.CDKStatusActive, expArg)
	case models.CDKStatusActive:
		afterCond, afterArg := sitecal.TimestampAfterExpr(tx, "cdks.expires_at", asOf)
		query = query.Where("cdks.status = ? AND cdks.redeem_count < cdks.max_uses AND (cdks.expires_at IS NULL OR "+afterCond+")", models.CDKStatusActive, afterArg)
	}
	query = applyConsoleTimeRange(query, "cdks.created_at", filter.CreatedFrom, filter.CreatedBefore)
	if filter.Query != "" {
		pattern := likeContainsLiteral(strings.ToLower(filter.Query))
		cond := "LOWER(cdks.code_prefix) LIKE ?" + likeEscapeClause +
			" OR LOWER(cdks.batch) LIKE ?" + likeEscapeClause
		query = query.Where("("+cond+")", pattern, pattern)
	}
	return query
}

func applyAdminCDKsOrder(query *gorm.DB, sortKey, direction string) *gorm.DB {
	dirSQL := "DESC"
	if direction == "asc" {
		dirSQL = "ASC"
	}
	switch sortKey {
	case "redeem_count":
		return query.Order("cdks.redeem_count " + dirSQL + ", cdks.id " + dirSQL)
	case "max_uses":
		return query.Order("cdks.max_uses " + dirSQL + ", cdks.id " + dirSQL)
	case "expires_at":
		expExpr := consoleTimestampOrderExpr(query, "cdks.expires_at")
		return query.Order("CASE WHEN cdks.expires_at IS NULL THEN 1 ELSE 0 END ASC, " + expExpr + " " + dirSQL + ", cdks.id " + dirSQL)
	case "id":
		return query.Order("cdks.id " + dirSQL)
	default:
		timeExpr := consoleTimestampOrderExpr(query, "cdks.created_at")
		return query.Order(timeExpr + " " + dirSQL + ", cdks.id " + dirSQL)
	}
}

func effectiveCDKStatus(row models.CDK, asOf time.Time) string {
	if row.Status == models.CDKStatusVoid {
		return models.CDKStatusVoid
	}
	if row.RedeemCount >= row.MaxUses {
		return "exhausted"
	}
	if row.ExpiresAt != nil && !row.ExpiresAt.After(asOf) {
		return "expired"
	}
	return models.CDKStatusActive
}

func batchBenefitVersionNosByIDsTx(tx *gorm.DB, ids []uint) (map[uint]int64, error) {
	unique := dedupPositiveUints(ids)
	out := make(map[uint]int64, len(unique))
	if len(unique) == 0 {
		return out, nil
	}
	var rows []models.PlanBenefitVersion
	if err := tx.Session(&gorm.Session{NewDB: true}).
		Select("id", "version_no").
		Where("id IN ?", unique).
		Find(&rows).Error; err != nil {
		return nil, err
	}
	for _, r := range rows {
		out[r.ID] = r.VersionNo
	}
	return out, nil
}

func batchCDKIssueSpecsByIDsTx(tx *gorm.DB, ids []uint) (map[uint]models.CDKIssueSpec, error) {
	unique := dedupPositiveUints(ids)
	out := make(map[uint]models.CDKIssueSpec, len(unique))
	if len(unique) == 0 {
		return out, nil
	}
	var specs []models.CDKIssueSpec
	if err := tx.Session(&gorm.Session{NewDB: true}).
		Where("id IN ?", unique).
		Find(&specs).Error; err != nil {
		return nil, err
	}
	for _, s := range specs {
		out[s.ID] = s
	}
	return out, nil
}

func batchPlanNamesByIDsTx(tx *gorm.DB, ids []uint) (map[uint]string, error) {
	unique := dedupPositiveUints(ids)
	out := make(map[uint]string, len(unique))
	if len(unique) == 0 {
		return out, nil
	}
	var plans []models.Plan
	if err := tx.Session(&gorm.Session{NewDB: true}).
		Select("id", "code", "name").
		Where("id IN ?", unique).
		Find(&plans).Error; err != nil {
		return nil, err
	}
	for _, p := range plans {
		name := strings.TrimSpace(p.Name)
		if name == "" {
			name = p.Code
		}
		out[p.ID] = name
	}
	return out, nil
}

func (h *Handler) listAdminCDKs(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	page, perPage, filter, err := parseAdminCDKsQuery(c)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	asOf := h.now().UTC()

	var (
		total      int64
		totalPages int
		summary    adminCDKsSummaryDTO
		items      []adminCDKDTO
	)
	if err := withReadView(h.DB, func(tx *gorm.DB) error {
		base := buildAdminCDKsQuery(tx, filter, asOf)

		expCond, expArg := sitecal.TimestampAtOrBeforeExpr(tx, "cdks.expires_at", asOf)
		afterCond, afterArg := sitecal.TimestampAfterExpr(tx, "cdks.expires_at", asOf)
		if err := base.Session(&gorm.Session{}).
			Select(
				"COUNT(*) AS total, "+
					"COALESCE(SUM(CASE WHEN cdks.status = ? THEN 1 ELSE 0 END), 0) AS void, "+
					"COALESCE(SUM(CASE WHEN cdks.status = ? AND cdks.redeem_count >= cdks.max_uses THEN 1 ELSE 0 END), 0) AS exhausted, "+
					"COALESCE(SUM(CASE WHEN cdks.status = ? AND cdks.redeem_count < cdks.max_uses AND cdks.expires_at IS NOT NULL AND "+expCond+" THEN 1 ELSE 0 END), 0) AS expired, "+
					"COALESCE(SUM(CASE WHEN cdks.status = ? AND cdks.redeem_count < cdks.max_uses AND (cdks.expires_at IS NULL OR "+afterCond+") THEN 1 ELSE 0 END), 0) AS active",
				models.CDKStatusVoid,
				models.CDKStatusActive,
				models.CDKStatusActive, expArg,
				models.CDKStatusActive, afterArg,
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
			items = []adminCDKDTO{}
			return nil
		}

		var rows []models.CDK
		if err := applyAdminCDKsOrder(base.Session(&gorm.Session{}), filter.Sort, filter.Direction).
			Offset((page - 1) * perPage).
			Limit(perPage).
			Find(&rows).Error; err != nil {
			return err
		}

		specIDs := make([]uint, 0, len(rows))
		benefitIDs := make([]uint, 0, len(rows))
		for _, r := range rows {
			if r.IssueSpecID != nil && *r.IssueSpecID > 0 {
				specIDs = append(specIDs, *r.IssueSpecID)
			}
			if r.BenefitID != nil && *r.BenefitID > 0 {
				benefitIDs = append(benefitIDs, *r.BenefitID)
			}
		}
		specByID, err := batchCDKIssueSpecsByIDsTx(tx, specIDs)
		if err != nil {
			return err
		}
		planIDs := make([]uint, 0, len(specByID))
		for _, s := range specByID {
			if s.PlanID > 0 {
				planIDs = append(planIDs, s.PlanID)
			}
			if s.BenefitID > 0 {
				benefitIDs = append(benefitIDs, s.BenefitID)
			}
		}
		planNameByID, err := batchPlanNamesByIDsTx(tx, planIDs)
		if err != nil {
			return err
		}
		benefitVerByID, err := batchBenefitVersionNosByIDsTx(tx, benefitIDs)
		if err != nil {
			return err
		}

		items = make([]adminCDKDTO, 0, len(rows))
		for _, row := range rows {
			var specPtr *models.CDKIssueSpec
			var planName string
			var verNo int64
			if row.IssueSpecID != nil {
				if s, ok := specByID[*row.IssueSpecID]; ok {
					sc := s
					specPtr = &sc
					planName = planNameByID[s.PlanID]
					verNo = benefitVerByID[s.BenefitID]
				}
			}
			if verNo == 0 && row.BenefitID != nil {
				verNo = benefitVerByID[*row.BenefitID]
			}
			items = append(items, adminCDKToDTO(row, asOf, specPtr, planName, verNo))
		}
		return nil
	}); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	ok(c, gin.H{
		"items":       items,
		"page":        page,
		"per_page":    perPage,
		"total":       total,
		"total_pages": totalPages,
		"summary":     summary,
	})
}

func (h *Handler) voidAdminCDK(c *gin.Context) {
	admin, allowed := h.requireAdminSession(c)
	if !allowed {
		return
	}
	id, err := auth.ParseUintID(c.Param("id"))
	if err != nil || id == 0 {
		fail(c, http.StatusNotFound, "not_found")
		return
	}
	row, err := cdk.Void(h.DB, id)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusNotFound, "not_found")
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.audit("cdk.void", admin.Email, row.CodePrefix, "")
	asOf := h.now().UTC()
	var specPtr *models.CDKIssueSpec
	var planName string
	var verNo int64
	if row.IssueSpecID != nil && *row.IssueSpecID > 0 {
		var s models.CDKIssueSpec
		if err := h.DB.Session(&gorm.Session{NewDB: true}).First(&s, *row.IssueSpecID).Error; err == nil {
			specPtr = &s
			names, _ := batchPlanNamesByIDsTx(h.DB, []uint{s.PlanID})
			planName = names[s.PlanID]
			bid := s.BenefitID
			verNo = benefitVersionNoTx(h.DB, &bid)
		}
	}
	if verNo == 0 && row.BenefitID != nil {
		verNo = benefitVersionNoTx(h.DB, row.BenefitID)
	}
	ok(c, adminCDKToDTO(*row, asOf, specPtr, planName, verNo))
}

func adminCDKToDTO(row models.CDK, asOf time.Time, spec *models.CDKIssueSpec, planName string, benefitVerNo int64) adminCDKDTO {
	dto := adminCDKDTO{
		ID:               row.ID,
		Prefix:           row.CodePrefix,
		Type:             row.CodeType,
		Status:           row.Status,
		EffectiveStatus:  effectiveCDKStatus(row, asOf),
		RedeemCount:      row.RedeemCount,
		MaxUses:          row.MaxUses,
		ExpiresAt:        row.ExpiresAt,
		Batch:            row.Batch,
		IssueSpecID:      row.IssueSpecID,
		BenefitID:        row.BenefitID,
		BenefitVersionNo: benefitVerNo,
		CreatedAt:        row.CreatedAt,
	}
	if spec != nil {
		pid := spec.PlanID
		dto.PlanID = &pid
		dto.PlanName = planName
		dto.DurationDays = spec.DurationDays
		dto.TermKind = spec.TermKind
	}
	if row.CodeType == models.CDKTypeBalance && strings.TrimSpace(row.PayloadJSON) != "" {
		var bp struct {
			Cents int64 `json:"cents"`
		}
		if err := json.Unmarshal([]byte(row.PayloadJSON), &bp); err == nil && bp.Cents > 0 {
			cVal := bp.Cents
			dto.AmountCents = &cVal
		}
	}
	return dto
}

func parseFutureRFC3339(value string, now time.Time) (*time.Time, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return nil, nil
	}
	parsed, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		return nil, errors.New("expires_at must be an RFC3339 time")
	}
	if !parsed.After(now) {
		return nil, errors.New("expires_at must be in the future")
	}
	return &parsed, nil
}

func cdkIssueStatus(err error) int {
	if err == nil {
		return http.StatusCreated
	}
	if errors.Is(err, cdk.ErrBenefitChanged) || errors.Is(err, cdk.ErrIssueConflict) {
		return http.StatusConflict
	}
	if errors.Is(err, cdk.ErrFreePlanNotAllowed) {
		return http.StatusBadRequest
	}
	msg := strings.ToLower(err.Error())
	switch {
	case strings.Contains(msg, "must"),
		strings.Contains(msg, "required"),
		strings.Contains(msg, "invalid"),
		strings.Contains(msg, "inactive"),
		strings.Contains(msg, "unknown"),
		strings.Contains(msg, "not found"):
		return http.StatusBadRequest
	default:
		return http.StatusInternalServerError
	}
}
