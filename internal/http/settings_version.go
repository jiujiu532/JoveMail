package httpapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/billing"
	appdb "jovemail/internal/db"
	"jovemail/internal/domainpool"
	"jovemail/internal/emaildelivery"
	"jovemail/internal/models"
	"jovemail/internal/sitecal"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// settingsVersionConflictError 携带安全最新基线快照，供 409 VERSION_CONFLICT 响应统一输出。
type settingsVersionConflictError struct {
	CurrentVersion int64
	Latest         any
	Message        string
}

func (e *settingsVersionConflictError) Error() string {
	if strings.TrimSpace(e.Message) != "" {
		return e.Message
	}
	return "settings version conflict, reload before saving"
}

type settingsCodeError struct {
	Status  int
	Code    string
	Message string
	Data    any
}

func (e *settingsCodeError) Error() string {
	return e.Message
}

func failVersionConflict(c *gin.Context, currentVersion int64, latest any, message string) {
	if strings.TrimSpace(message) == "" {
		message = "settings version conflict, reload before saving"
	}
	failWithCodeData(c, http.StatusConflict, ErrorCodeVersionConflict, message, gin.H{
		"current_version": currentVersion,
		"latest":          latest,
	})
}

func requirePositiveExpectedVersion(raw *int64) (int64, error) {
	if raw == nil || *raw < 1 {
		return 0, errors.New("expected_version must be a positive integer")
	}
	return *raw, nil
}

func requireNonNegativeExpectedVersion(raw *int64) (int64, error) {
	if raw == nil || *raw < 0 {
		return 0, errors.New("expected_version must be zero or a positive integer")
	}
	return *raw, nil
}

func validateRestoredFromVersion(raw *int64, expectedVersion int64) (*int64, error) {
	if raw == nil {
		return nil, nil
	}
	if *raw < 1 || *raw > expectedVersion {
		return nil, errors.New("restored_from_version must reference an existing version")
	}
	v := *raw
	return &v, nil
}

func parseVersionParam(raw string) (int64, error) {
	v, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
	if err != nil || v < 1 {
		return 0, errors.New("invalid version")
	}
	return v, nil
}

func normalizedPositiveVersion(v int64) int64 {
	if v < 1 {
		return 1
	}
	return v
}

// lockForUpdate 在 PostgreSQL 事务中加行级排他锁；SQLite 为单写连接，直接透传事务句柄。
func lockForUpdate(tx *gorm.DB) *gorm.DB {
	if tx.Name() == "postgres" {
		return tx.Clauses(clause.Locking{Strength: "UPDATE"})
	}
	return tx
}

// decodeStrictJSON 严格解析单对象 JSON 并拒绝未知/跨页字段，防止新拆分的独立保存范围接受跨范围属性。
func decodeStrictJSON(c *gin.Context, dst any) error {
	if c.Request == nil || c.Request.Body == nil {
		return errors.New("invalid json")
	}
	dec := json.NewDecoder(c.Request.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return errors.New("invalid json or unsupported field")
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		return errors.New("invalid json")
	}
	return nil
}

// resolveSecretField 实现统一的敏感凭据写策略：
// - clearFlag=true：显式清空（禁止同时传明文替换值）；
// - input=nil / 空串 / "***"：保持原值，绝不隐式清空；
// - input 为非空新明文：通过 AES-GCM 密封后返回。
func (h *Handler) resolveSecretField(existingSealed string, input *string, clearFlag *bool, fieldName string) (nextSealed string, changed bool, status int, err error) {
	hasClear := clearFlag != nil && *clearFlag
	plain := ""
	hasNewPlain := false
	if input != nil {
		trimmed := strings.TrimSpace(*input)
		if trimmed != "" && trimmed != "***" {
			plain = trimmed
			hasNewPlain = true
		}
	}
	if hasClear && hasNewPlain {
		return existingSealed, false, http.StatusBadRequest, fmt.Errorf("%s cannot be set and cleared simultaneously", fieldName)
	}
	if hasClear {
		return "", true, 0, nil
	}
	if !hasNewPlain {
		return existingSealed, false, 0, nil
	}
	sealed, sealErr := h.sealSecret(plain)
	if sealErr != nil {
		return existingSealed, false, http.StatusServiceUnavailable, errors.New("secret encryption is unavailable")
	}
	return sealed, true, 0, nil
}

// ===== 白名单三类配置历史：脱敏安全快照与字段差异计算 =====

type configFieldDiff struct {
	Field  string `json:"field"`
	Before any    `json:"before"`
	After  any    `json:"after"`
}

type configHistorySummaryDTO struct {
	Version             int64             `json:"version"`
	SchemaVersion       int               `json:"schema_version"`
	BenefitID           *uint             `json:"benefit_id,omitempty"`
	BenefitVersionNo    int64             `json:"benefit_version_no,omitempty"`
	ActorID             uint              `json:"actor_id"`
	ActorEmail          string            `json:"actor_email"`
	SavedAt             time.Time         `json:"saved_at"`
	RestoredFromVersion *int64            `json:"restored_from_version,omitempty"`
	ChangeCount         int               `json:"change_count"`
	Changes             []configFieldDiff `json:"changes"`
}

type configHistoryDetailDTO struct {
	Version             int64             `json:"version"`
	SchemaVersion       int               `json:"schema_version"`
	BenefitID           *uint             `json:"benefit_id,omitempty"`
	BenefitVersionNo    int64             `json:"benefit_version_no,omitempty"`
	ActorID             uint              `json:"actor_id"`
	ActorEmail          string            `json:"actor_email"`
	SavedAt             time.Time         `json:"saved_at"`
	RestoredFromVersion *int64            `json:"restored_from_version,omitempty"`
	PreviousVersion     *int64            `json:"previous_version,omitempty"`
	Snapshot            any               `json:"snapshot"`
	Changes             []configFieldDiff `json:"changes"`
}

type donateRewardSafeSnapshot struct {
	MinStayDays    int    `json:"min_stay_days"`
	CommitmentDays int    `json:"commitment_days"`
	RepairDays     int    `json:"repair_days"`
	ViolationDays  int    `json:"violation_days"`
	ExitLimit      int    `json:"exit_limit"`
	MachineJSON    string `json:"machine_json"`
}

type mailPlanesSafeSnapshot struct {
	DomainEnabled     bool                 `json:"domain_enabled"`
	AdvancedEnabled   bool                 `json:"advanced_enabled"`
	AdvancedBuyMin    int                  `json:"advanced_buy_min"`
	AdvancedBuyMax    int                  `json:"advanced_buy_max"`
	DomainBuyMin      int                  `json:"domain_buy_min"`
	DomainBuyMax      int                  `json:"domain_buy_max"`
	DomainTTLMinHours int                  `json:"domain_ttl_min_hours"`
	DomainTTLMaxHours int                  `json:"domain_ttl_max_hours"`
	Families          []mailPlaneFamilyDTO `json:"families"`
}

type planSafeSnapshot struct {
	Code                string `json:"code"`
	Name                string `json:"name"`
	Tagline             string `json:"tagline"`
	SortOrder           int    `json:"sort_order"`
	IsActive            bool   `json:"is_active"`
	Featured            bool   `json:"featured"`
	Listed              bool   `json:"listed"`
	PriceMonthlyCents   int64  `json:"price_monthly_cents"`
	PriceQuarterlyCents int64  `json:"price_quarterly_cents"`
	PriceYearlyCents    int64  `json:"price_yearly_cents"`
	DurationDays        int64  `json:"duration_days"`
	Tier                int    `json:"tier"`
	DomainFreeMonthly   int64  `json:"domain_free_monthly"`
	RentalDiscountBPS   int64  `json:"rental_discount_bps"`
	QuotaJSON           string `json:"quota_json"`
}

func buildDonateRewardSafeSnapshot(s models.DonateRewardSettings) donateRewardSafeSnapshot {
	machineJSON := s.MachineJSON
	if m, err := domainpool.ParseMachine(machineJSON); err == nil {
		machineJSON = m.JSON()
	}
	return donateRewardSafeSnapshot{
		MinStayDays:    s.MinStayDays,
		CommitmentDays: s.CommitmentDays,
		RepairDays:     s.RepairDays,
		ViolationDays:  s.ViolationDays,
		ExitLimit:      s.ExitLimit,
		MachineJSON:    machineJSON,
	}
}

func buildMailPlanesSafeSnapshot(s *models.SystemMailPlaneSettings, families []models.MailPlaneFamilySetting) mailPlanesSafeSnapshot {
	domainBuyMin, domainBuyMax := domainBuyRange(s)
	domainTTLMin, domainTTLMax := domainTTLRange(s)
	dtoFamilies := make([]mailPlaneFamilyDTO, 0, len(families))
	for _, row := range families {
		bindEnabled := appdb.MailPlaneFamilyBindEnabled(families, row.Family)
		dtoFamilies = append(dtoFamilies, mailPlaneFamilyDTO{
			Family:       row.Family,
			SellEnabled:  row.SellEnabled,
			BindEnabled:  &bindEnabled,
			ReclaimHours: row.ReclaimHours,
		})
	}
	return mailPlanesSafeSnapshot{
		DomainEnabled:     s.DomainEnabled,
		AdvancedEnabled:   s.AdvancedEnabled,
		AdvancedBuyMin:    s.AdvancedBuyMin,
		AdvancedBuyMax:    s.AdvancedBuyMax,
		DomainBuyMin:      domainBuyMin,
		DomainBuyMax:      domainBuyMax,
		DomainTTLMinHours: domainTTLMin,
		DomainTTLMaxHours: domainTTLMax,
		Families:          dtoFamilies,
	}
}

func buildPlanSafeSnapshot(plan models.Plan) planSafeSnapshot {
	return planSafeSnapshot{
		Code:                plan.Code,
		Name:                plan.Name,
		Tagline:             plan.Tagline,
		SortOrder:           plan.SortOrder,
		IsActive:            plan.IsActive,
		Featured:            plan.Featured,
		Listed:              plan.Listed,
		PriceMonthlyCents:   plan.PriceMonthlyCents,
		PriceQuarterlyCents: plan.PriceQuarterlyCents,
		PriceYearlyCents:    plan.PriceYearlyCents,
		DurationDays:        plan.DurationDays,
		Tier:                plan.Tier,
		DomainFreeMonthly:   plan.DomainFreeMonthly,
		RentalDiscountBPS:   plan.RentalDiscountBPS,
		QuotaJSON:           plan.QuotaJSON,
	}
}

func marshalSafeSnapshot(v any) (string, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

func flattenDonateRewardSnapshot(raw string) map[string]any {
	var snap donateRewardSafeSnapshot
	if err := json.Unmarshal([]byte(raw), &snap); err != nil {
		return map[string]any{}
	}
	out := map[string]any{
		"min_stay_days":   snap.MinStayDays,
		"commitment_days": snap.CommitmentDays,
		"repair_days":     snap.RepairDays,
		"violation_days":  snap.ViolationDays,
		"exit_limit":      snap.ExitLimit,
	}
	if m, err := domainpool.ParseMachine(snap.MachineJSON); err == nil {
		out["machine.base_cents"] = m.BaseCents
		out["machine.base_api_calls"] = m.BaseAPICalls
		out["machine.base_draws"] = m.BaseDraws
		out["machine.levels"] = m.Levels
		out["machine.prizes"] = m.Prizes
	} else {
		out["machine_json"] = snap.MachineJSON
	}
	return out
}

func flattenMailPlanesSnapshot(raw string) map[string]any {
	var snap mailPlanesSafeSnapshot
	if err := json.Unmarshal([]byte(raw), &snap); err != nil {
		return map[string]any{}
	}
	out := map[string]any{
		"domain_enabled":       snap.DomainEnabled,
		"advanced_enabled":     snap.AdvancedEnabled,
		"advanced_buy_min":     snap.AdvancedBuyMin,
		"advanced_buy_max":     snap.AdvancedBuyMax,
		"domain_buy_min":       snap.DomainBuyMin,
		"domain_buy_max":       snap.DomainBuyMax,
		"domain_ttl_min_hours": snap.DomainTTLMinHours,
		"domain_ttl_max_hours": snap.DomainTTLMaxHours,
	}
	for _, fam := range snap.Families {
		prefix := "families." + fam.Family + "."
		out[prefix+"sell_enabled"] = fam.SellEnabled
		out[prefix+"reclaim_hours"] = fam.ReclaimHours
		if fam.BindEnabled != nil {
			out[prefix+"bind_enabled"] = *fam.BindEnabled
		}
	}
	return out
}

func flattenPlanSnapshot(raw string) map[string]any {
	var snap planSafeSnapshot
	if err := json.Unmarshal([]byte(raw), &snap); err != nil {
		return map[string]any{}
	}
	out := map[string]any{
		"code":                  snap.Code,
		"name":                  snap.Name,
		"tagline":               snap.Tagline,
		"sort_order":            snap.SortOrder,
		"is_active":             snap.IsActive,
		"featured":              snap.Featured,
		"listed":                snap.Listed,
		"price_monthly_cents":   snap.PriceMonthlyCents,
		"price_quarterly_cents": snap.PriceQuarterlyCents,
		"price_yearly_cents":    snap.PriceYearlyCents,
		"duration_days":         snap.DurationDays,
		"tier":                  snap.Tier,
		"domain_free_monthly":   snap.DomainFreeMonthly,
		"rental_discount_bps":   snap.RentalDiscountBPS,
	}
	var quotaMap map[string]int64
	if err := json.Unmarshal([]byte(snap.QuotaJSON), &quotaMap); err == nil {
		for k, v := range quotaMap {
			out["quota."+k] = v
		}
	} else {
		out["quota_json"] = snap.QuotaJSON
	}
	return out
}

func diffFlatMaps(beforeMap, afterMap map[string]any) []configFieldDiff {
	keys := make([]string, 0, len(beforeMap)+len(afterMap))
	seen := make(map[string]struct{}, len(beforeMap)+len(afterMap))
	for k := range beforeMap {
		seen[k] = struct{}{}
		keys = append(keys, k)
	}
	for k := range afterMap {
		if _, ok := seen[k]; !ok {
			seen[k] = struct{}{}
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)

	changes := make([]configFieldDiff, 0)
	for _, k := range keys {
		bVal, bOK := beforeMap[k]
		aVal, aOK := afterMap[k]
		if bOK && aOK && canonicalJSONEqual(bVal, aVal) {
			continue
		}
		changes = append(changes, configFieldDiff{
			Field:  k,
			Before: bVal,
			After:  aVal,
		})
	}
	return changes
}

func canonicalJSONEqual(a, b any) bool {
	if reflect.DeepEqual(a, b) {
		return true
	}
	ra, errA := json.Marshal(a)
	rb, errB := json.Marshal(b)
	if errA != nil || errB != nil {
		return false
	}
	return string(ra) == string(rb)
}

func baselineSavedAt(updatedAt, createdAt, fallback time.Time) time.Time {
	if !updatedAt.IsZero() {
		return updatedAt.UTC()
	}
	if !createdAt.IsZero() {
		return createdAt.UTC()
	}
	return fallback.UTC()
}

// ===== 1. 奖励配置历史接口（donations 权限） =====

func (h *Handler) listAdminDonateRewardSettingsHistory(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	limit := parseLimit(c.Query("limit"), 50, 200)
	rows, err := appdb.ListSettingsHistory(h.DB, models.SettingsHistoryScopeDonateRewards, 1, limit)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	var tailPrev *models.SettingsConfigHistory
	if len(rows) > 0 {
		tailPrev, err = appdb.GetPreviousSettingsHistory(h.DB, models.SettingsHistoryScopeDonateRewards, 1, rows[len(rows)-1].Version)
		if err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
	}
	items := buildSettingsHistorySummaries(rows, tailPrev, flattenDonateRewardSnapshot)
	ok(c, gin.H{"items": items})
}

func (h *Handler) getAdminDonateRewardSettingsHistoryVersion(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	version, err := parseVersionParam(c.Param("version"))
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	row, err := appdb.GetSettingsHistoryVersion(h.DB, models.SettingsHistoryScopeDonateRewards, 1, version)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusNotFound, "settings history version not found")
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	prev, err := appdb.GetPreviousSettingsHistory(h.DB, models.SettingsHistoryScopeDonateRewards, 1, version)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	var snap donateRewardSafeSnapshot
	if err := json.Unmarshal([]byte(row.SafeSnapshot), &snap); err != nil {
		fail(c, http.StatusInternalServerError, "corrupted settings history snapshot")
		return
	}
	changes := []configFieldDiff{}
	var prevVersion *int64
	if prev != nil {
		pv := prev.Version
		prevVersion = &pv
		changes = diffFlatMaps(flattenDonateRewardSnapshot(prev.SafeSnapshot), flattenDonateRewardSnapshot(row.SafeSnapshot))
	}
	ok(c, configHistoryDetailDTO{
		Version:             row.Version,
		SchemaVersion:       row.SchemaVersion,
		ActorID:             row.ActorID,
		ActorEmail:          row.ActorEmail,
		SavedAt:             row.SavedAt,
		RestoredFromVersion: row.RestoredFromVersion,
		PreviousVersion:     prevVersion,
		Snapshot:            snap,
		Changes:             changes,
	})
}

// ===== 2. 邮箱渠道配置历史接口（supply 权限） =====

func (h *Handler) listAdminMailPlanesHistory(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	limit := parseLimit(c.Query("limit"), 50, 200)
	rows, err := appdb.ListSettingsHistory(h.DB, models.SettingsHistoryScopeMailPlanes, 1, limit)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	var tailPrev *models.SettingsConfigHistory
	if len(rows) > 0 {
		tailPrev, err = appdb.GetPreviousSettingsHistory(h.DB, models.SettingsHistoryScopeMailPlanes, 1, rows[len(rows)-1].Version)
		if err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
	}
	items := buildSettingsHistorySummaries(rows, tailPrev, flattenMailPlanesSnapshot)
	ok(c, gin.H{"items": items})
}

func (h *Handler) getAdminMailPlanesHistoryVersion(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	version, err := parseVersionParam(c.Param("version"))
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	row, err := appdb.GetSettingsHistoryVersion(h.DB, models.SettingsHistoryScopeMailPlanes, 1, version)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusNotFound, "settings history version not found")
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	prev, err := appdb.GetPreviousSettingsHistory(h.DB, models.SettingsHistoryScopeMailPlanes, 1, version)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	var snap mailPlanesSafeSnapshot
	if err := json.Unmarshal([]byte(row.SafeSnapshot), &snap); err != nil {
		fail(c, http.StatusInternalServerError, "corrupted settings history snapshot")
		return
	}
	changes := []configFieldDiff{}
	var prevVersion *int64
	if prev != nil {
		pv := prev.Version
		prevVersion = &pv
		changes = diffFlatMaps(flattenMailPlanesSnapshot(prev.SafeSnapshot), flattenMailPlanesSnapshot(row.SafeSnapshot))
	}
	ok(c, configHistoryDetailDTO{
		Version:             row.Version,
		SchemaVersion:       row.SchemaVersion,
		ActorID:             row.ActorID,
		ActorEmail:          row.ActorEmail,
		SavedAt:             row.SavedAt,
		RestoredFromVersion: row.RestoredFromVersion,
		PreviousVersion:     prevVersion,
		Snapshot:            snap,
		Changes:             changes,
	})
}

// ===== 3. 单套餐配置历史接口（plans 权限） =====

func (h *Handler) listAdminPlanHistory(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	id, err := strconv.ParseUint(strings.TrimSpace(c.Param("id")), 10, 64)
	if err != nil || id == 0 {
		fail(c, http.StatusBadRequest, "invalid id")
		return
	}
	var plan models.Plan
	if err := h.DB.Select("id").First(&plan, id).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusNotFound, "plan not found")
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	limit := parseLimit(c.Query("limit"), 50, 200)
	rows, err := appdb.ListPlanConfigHistory(h.DB, plan.ID, limit)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	var tailPrev *models.PlanConfigHistory
	if len(rows) > 0 {
		tailPrev, err = appdb.GetPreviousPlanConfigHistory(h.DB, plan.ID, rows[len(rows)-1].ConfigRev)
		if err != nil {
			fail(c, http.StatusInternalServerError, err.Error())
			return
		}
	}
	benefitIDs := make([]uint, 0, len(rows))
	for _, row := range rows {
		if row.BenefitID != nil && *row.BenefitID > 0 {
			benefitIDs = append(benefitIDs, *row.BenefitID)
		}
	}
	benefitVerByID, err := batchBenefitVersionNosByIDsTx(h.DB, benefitIDs)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	items := make([]configHistorySummaryDTO, 0, len(rows))
	for i, row := range rows {
		changes := []configFieldDiff{}
		if i+1 < len(rows) {
			changes = diffFlatMaps(flattenPlanSnapshot(rows[i+1].SafeSnapshot), flattenPlanSnapshot(row.SafeSnapshot))
		} else if tailPrev != nil {
			changes = diffFlatMaps(flattenPlanSnapshot(tailPrev.SafeSnapshot), flattenPlanSnapshot(row.SafeSnapshot))
		}
		var benefitVerNo int64
		if row.BenefitID != nil {
			benefitVerNo = benefitVerByID[*row.BenefitID]
		}
		items = append(items, configHistorySummaryDTO{
			Version:             row.ConfigRev,
			SchemaVersion:       row.SchemaVersion,
			BenefitID:           row.BenefitID,
			BenefitVersionNo:    benefitVerNo,
			ActorID:             row.ActorID,
			ActorEmail:          row.ActorEmail,
			SavedAt:             row.SavedAt,
			RestoredFromVersion: row.RestoredFromRev,
			ChangeCount:         len(changes),
			Changes:             changes,
		})
	}
	ok(c, gin.H{"items": items})
}

func (h *Handler) getAdminPlanHistoryVersion(c *gin.Context) {
	if _, allowed := h.requireAdminSession(c); !allowed {
		return
	}
	id, err := strconv.ParseUint(strings.TrimSpace(c.Param("id")), 10, 64)
	if err != nil || id == 0 {
		fail(c, http.StatusBadRequest, "invalid id")
		return
	}
	version, err := parseVersionParam(c.Param("version"))
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	var plan models.Plan
	if err := h.DB.Select("id").First(&plan, id).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusNotFound, "plan not found")
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	row, err := appdb.GetPlanConfigHistoryVersion(h.DB, plan.ID, version)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			fail(c, http.StatusNotFound, "plan history version not found")
			return
		}
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	prev, err := appdb.GetPreviousPlanConfigHistory(h.DB, plan.ID, version)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	var snap planSafeSnapshot
	if err := json.Unmarshal([]byte(row.SafeSnapshot), &snap); err != nil {
		fail(c, http.StatusInternalServerError, "corrupted plan history snapshot")
		return
	}
	changes := []configFieldDiff{}
	var prevVersion *int64
	if prev != nil {
		pv := prev.ConfigRev
		prevVersion = &pv
		changes = diffFlatMaps(flattenPlanSnapshot(prev.SafeSnapshot), flattenPlanSnapshot(row.SafeSnapshot))
	}
	ok(c, configHistoryDetailDTO{
		Version:             row.ConfigRev,
		SchemaVersion:       row.SchemaVersion,
		BenefitID:           row.BenefitID,
		BenefitVersionNo:    benefitVersionNoTx(h.DB, row.BenefitID),
		ActorID:             row.ActorID,
		ActorEmail:          row.ActorEmail,
		SavedAt:             row.SavedAt,
		RestoredFromVersion: row.RestoredFromRev,
		PreviousVersion:     prevVersion,
		Snapshot:            snap,
		Changes:             changes,
	})
}

func buildSettingsHistorySummaries(
	rows []models.SettingsConfigHistory,
	tailPrev *models.SettingsConfigHistory,
	flatten func(string) map[string]any,
) []configHistorySummaryDTO {
	items := make([]configHistorySummaryDTO, 0, len(rows))
	for i, row := range rows {
		changes := []configFieldDiff{}
		if i+1 < len(rows) {
			changes = diffFlatMaps(flatten(rows[i+1].SafeSnapshot), flatten(row.SafeSnapshot))
		} else if tailPrev != nil {
			changes = diffFlatMaps(flatten(tailPrev.SafeSnapshot), flatten(row.SafeSnapshot))
		}
		items = append(items, configHistorySummaryDTO{
			Version:             row.Version,
			SchemaVersion:       row.SchemaVersion,
			ActorID:             row.ActorID,
			ActorEmail:          row.ActorEmail,
			SavedAt:             row.SavedAt,
			RestoredFromVersion: row.RestoredFromVersion,
			ChangeCount:         len(changes),
			Changes:             changes,
		})
	}
	return items
}

// ===== 独立保存范围拆分：计费规则 / 支付配置 / 注册与验证 / 登录安全（Root，无配置历史） =====

type adminBillingRulesDTO struct {
	Version          int64     `json:"version"`
	DomainUnitCents  int64     `json:"domain_unit_cents"`
	OutlookUnitCents int64     `json:"outlook_unit_cents"`
	APIPackCents     int64     `json:"api_pack_cents"`
	APIPackCalls     int64     `json:"api_pack_calls"`
	TopupCents       int64     `json:"topup_cents"`
	UpdatedAt        time.Time `json:"updated_at"`
}

func billingRulesDTO(settings *models.SystemBillingSettings) adminBillingRulesDTO {
	return adminBillingRulesDTO{
		Version:          normalizedPositiveVersion(settings.PricingRev),
		DomainUnitCents:  settings.DomainUnitCents,
		OutlookUnitCents: settings.OutlookUnitCents,
		APIPackCents:     settings.APIPackCents,
		APIPackCalls:     settings.APIPackCalls,
		TopupCents:       settings.TopupCents,
		UpdatedAt:        settings.UpdatedAt,
	}
}

func (h *Handler) adminBillingRules(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	settings, err := appdb.EnsureBillingSettings(h.DB)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, billingRulesDTO(settings))
}

func (h *Handler) adminPatchBillingRules(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	var input struct {
		ExpectedVersion  *int64 `json:"expected_version"`
		OutlookUnitCents *int64 `json:"outlook_unit_cents"`
		DomainUnitCents  *int64 `json:"domain_unit_cents"`
		APIPackCents     *int64 `json:"api_pack_cents"`
		APIPackCalls     *int64 `json:"api_pack_calls"`
		TopupCents       *int64 `json:"topup_cents"`
	}
	if err := decodeStrictJSON(c, &input); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	expectedVersion, err := requirePositiveExpectedVersion(input.ExpectedVersion)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	if _, err := appdb.EnsureBillingSettings(h.DB); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	var updated models.SystemBillingSettings
	err = h.DB.Transaction(func(tx *gorm.DB) error {
		var current models.SystemBillingSettings
		if err := lockForUpdate(tx).First(&current, "id = ?", 1).Error; err != nil {
			return err
		}
		currentRev := normalizedPositiveVersion(current.PricingRev)
		if currentRev != expectedVersion {
			return &settingsVersionConflictError{
				CurrentVersion: currentRev,
				Latest:         billingRulesDTO(&current),
				Message:        "billing rules changed, reload before saving",
			}
		}
		next := current
		if input.OutlookUnitCents != nil {
			next.OutlookUnitCents = *input.OutlookUnitCents
		}
		if input.DomainUnitCents != nil {
			next.DomainUnitCents = *input.DomainUnitCents
		}
		if input.APIPackCents != nil {
			next.APIPackCents = *input.APIPackCents
		}
		if input.APIPackCalls != nil {
			next.APIPackCalls = *input.APIPackCalls
		}
		if input.TopupCents != nil {
			next.TopupCents = *input.TopupCents
		}
		if next.OutlookUnitCents < 0 || next.DomainUnitCents < 0 || next.TopupCents < 0 ||
			next.APIPackCents < 0 || next.APIPackCalls < 0 ||
			(next.APIPackCents == 0) != (next.APIPackCalls == 0) {
			return httpStatusError{Status: http.StatusBadRequest, Message: "invalid price or exchange pack"}
		}
		res := tx.Model(&models.SystemBillingSettings{}).
			Where("id = ? AND pricing_rev = ?", current.ID, current.PricingRev).
			Updates(map[string]any{
				"outlook_unit_cents": next.OutlookUnitCents,
				"domain_unit_cents":  next.DomainUnitCents,
				"api_pack_cents":     next.APIPackCents,
				"api_pack_calls":     next.APIPackCalls,
				"topup_cents":        next.TopupCents,
				"pricing_rev":        currentRev + 1,
			})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected != 1 {
			var latest models.SystemBillingSettings
			if reloadErr := tx.First(&latest, "id = ?", 1).Error; reloadErr != nil {
				return reloadErr
			}
			return &settingsVersionConflictError{
				CurrentVersion: normalizedPositiveVersion(latest.PricingRev),
				Latest:         billingRulesDTO(&latest),
				Message:        "billing rules changed, reload before saving",
			}
		}
		return tx.First(&updated, "id = ?", 1).Error
	})
	if err != nil {
		handleSettingsWriteError(c, err)
		return
	}
	h.audit("billing_rules.patch", actor(c), "system-billing-rules", fmt.Sprintf("version=%d", updated.PricingRev))
	ok(c, billingRulesDTO(&updated))
}

type adminPaymentSettingsDTO struct {
	Version         int64     `json:"version"`
	EpayGatewayURL  string    `json:"epay_gateway_url"`
	EpayPID         string    `json:"epay_pid"`
	EpayKeySet      bool      `json:"epay_key_set"`
	EpayChannel     string    `json:"epay_channel"`
	ManualClaimNote string    `json:"manual_claim_note"`
	UpdatedAt       time.Time `json:"updated_at"`
}

func paymentSettingsDTO(settings *models.SystemBillingSettings) adminPaymentSettingsDTO {
	return adminPaymentSettingsDTO{
		Version:         normalizedPositiveVersion(settings.PaymentRev),
		EpayGatewayURL:  settings.EpayGatewayURL,
		EpayPID:         settings.EpayPID,
		EpayKeySet:      strings.TrimSpace(settings.EpayKey) != "",
		EpayChannel:     settings.EpayChannel,
		ManualClaimNote: settings.ManualClaimNote,
		UpdatedAt:       settings.UpdatedAt,
	}
}

func (h *Handler) adminPaymentSettings(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	settings, err := appdb.EnsureBillingSettings(h.DB)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, paymentSettingsDTO(settings))
}

func (h *Handler) adminPatchPaymentSettings(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	var input struct {
		ExpectedVersion *int64  `json:"expected_version"`
		EpayGatewayURL  *string `json:"epay_gateway_url"`
		EpayPID         *string `json:"epay_pid"`
		EpayKey         *string `json:"epay_key"`
		ClearEpayKey    *bool   `json:"clear_epay_key"`
		EpayChannel     *string `json:"epay_channel"`
		ManualClaimNote *string `json:"manual_claim_note"`
	}
	if err := decodeStrictJSON(c, &input); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	expectedVersion, err := requirePositiveExpectedVersion(input.ExpectedVersion)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	if _, err := appdb.EnsureBillingSettings(h.DB); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	var updated models.SystemBillingSettings
	err = h.DB.Transaction(func(tx *gorm.DB) error {
		var current models.SystemBillingSettings
		if err := lockForUpdate(tx).First(&current, "id = ?", 1).Error; err != nil {
			return err
		}
		currentRev := normalizedPositiveVersion(current.PaymentRev)
		if currentRev != expectedVersion {
			return &settingsVersionConflictError{
				CurrentVersion: currentRev,
				Latest:         paymentSettingsDTO(&current),
				Message:        "payment settings changed, reload before saving",
			}
		}
		next := current
		if input.EpayGatewayURL != nil {
			raw := strings.TrimSpace(*input.EpayGatewayURL)
			if raw != "" {
				parsed, parseErr := url.Parse(raw)
				if parseErr != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
					return httpStatusError{Status: http.StatusBadRequest, Message: "epay_gateway_url must be an http(s) URL"}
				}
			}
			next.EpayGatewayURL = raw
		}
		if input.EpayPID != nil {
			next.EpayPID = strings.TrimSpace(*input.EpayPID)
		}
		nextKey, secretChanged, secretStatus, secretErr := h.resolveSecretField(current.EpayKey, input.EpayKey, input.ClearEpayKey, "epay_key")
		if secretErr != nil {
			return httpStatusError{Status: secretStatus, Message: secretErr.Error()}
		}
		next.EpayKey = nextKey
		if input.EpayChannel != nil {
			channel := strings.ToLower(strings.TrimSpace(*input.EpayChannel))
			if channel == "" {
				channel = models.EpayChannelAlipay
			}
			if channel != models.EpayChannelAlipay && channel != models.EpayChannelWepay {
				return httpStatusError{Status: http.StatusBadRequest, Message: "unsupported payment channel"}
			}
			next.EpayChannel = channel
		}
		if input.ManualClaimNote != nil {
			next.ManualClaimNote = strings.TrimSpace(*input.ManualClaimNote)
		}

		// 若实际修改了易支付路由/商户/密钥字段，必须确认不存在待支付或 30h 迟到回调补偿窗口内的易支付订单，
		// 避免切换商户或密钥导致在途回调验签与对账失效；仅修改人工转账说明不受此限制。
		epayKeyMutated := secretChanged && (next.EpayKey != "" || current.EpayKey != "")
		epayModified := next.EpayGatewayURL != current.EpayGatewayURL ||
			next.EpayPID != current.EpayPID ||
			next.EpayChannel != current.EpayChannel ||
			epayKeyMutated
		if epayModified {
			graceCutoff := h.now().UTC().Add(-billing.LateCallbackGrace)
			afterCond, afterArg := sitecal.TimestampAfterExpr(tx, "expire_at", graceCutoff)
			var inFlightCount int64
			if err := tx.Session(&gorm.Session{NewDB: true}).
				Model(&models.Order{}).
				Where("provider = ? AND (status = ? OR (status = ? AND "+afterCond+"))",
					models.PaymentProviderEpay,
					models.OrderStatusPending,
					models.OrderStatusExpired,
					afterArg,
				).
				Count(&inFlightCount).Error; err != nil {
				return err
			}
			if inFlightCount > 0 {
				return &settingsCodeError{
					Status:  http.StatusConflict,
					Code:    ErrorCodeEpayInFlightOrders,
					Message: fmt.Sprintf("cannot modify epay settings while %d epay order(s) are pending or within the 30h reconciliation window", inFlightCount),
					Data:    gin.H{"in_flight_orders": inFlightCount},
				}
			}
		}
		res := tx.Model(&models.SystemBillingSettings{}).
			Where("id = ? AND payment_rev = ?", current.ID, current.PaymentRev).
			Updates(map[string]any{
				"epay_gateway_url": next.EpayGatewayURL,
				// GORM 默认将 EpayPID 映射为 epay_p_id 列。
				"epay_p_id":         next.EpayPID,
				"epay_key":          next.EpayKey,
				"epay_channel":      next.EpayChannel,
				"manual_claim_note": next.ManualClaimNote,
				"payment_rev":       currentRev + 1,
			})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected != 1 {
			var latest models.SystemBillingSettings
			if reloadErr := tx.First(&latest, "id = ?", 1).Error; reloadErr != nil {
				return reloadErr
			}
			return &settingsVersionConflictError{
				CurrentVersion: normalizedPositiveVersion(latest.PaymentRev),
				Latest:         paymentSettingsDTO(&latest),
				Message:        "payment settings changed, reload before saving",
			}
		}
		return tx.First(&updated, "id = ?", 1).Error
	})
	if err != nil {
		handleSettingsWriteError(c, err)
		return
	}
	h.audit("payment_settings.patch", actor(c), "system-payment-settings", fmt.Sprintf("version=%d", updated.PaymentRev))
	ok(c, paymentSettingsDTO(&updated))
}

type adminRegistrationSettingsDTO struct {
	Version                    int64      `json:"version"`
	RegistrationOpen           bool       `json:"registration_open"`
	EmailRegistrationEnabled   bool       `json:"email_registration_enabled"`
	EmailVerificationMode      string     `json:"email_verification_mode"`
	InternalSenderPrefix       string     `json:"internal_sender_prefix"`
	SMTPHost                   string     `json:"smtp_host"`
	SMTPPort                   int        `json:"smtp_port"`
	SMTPSecurity               string     `json:"smtp_security"`
	SMTPUsername               string     `json:"smtp_username"`
	SMTPPasswordSet            bool       `json:"smtp_password_set"`
	SMTPFromName               string     `json:"smtp_from_name"`
	SMTPFromEmail              string     `json:"smtp_from_email"`
	EmailDeliveryReady         bool       `json:"email_delivery_ready"`
	EmailDeliveryTestedAt      *time.Time `json:"email_delivery_tested_at,omitempty"`
	EmailDeliveryTestRecipient string     `json:"email_delivery_test_recipient,omitempty"`
	UpdatedAt                  time.Time  `json:"updated_at"`
}

func (h *Handler) registrationSettingsDTO(plainSettings *models.LoginSettings) adminRegistrationSettingsDTO {
	return adminRegistrationSettingsDTO{
		Version:                    normalizedPositiveVersion(plainSettings.RegistrationRev),
		RegistrationOpen:           plainSettings.RegistrationOpen,
		EmailRegistrationEnabled:   plainSettings.EmailRegistrationEnabled,
		EmailVerificationMode:      plainSettings.EmailVerificationMode,
		InternalSenderPrefix:       plainSettings.InternalSenderPrefix,
		SMTPHost:                   plainSettings.SMTPHost,
		SMTPPort:                   plainSettings.SMTPPort,
		SMTPSecurity:               plainSettings.SMTPSecurity,
		SMTPUsername:               plainSettings.SMTPUsername,
		SMTPPasswordSet:            strings.TrimSpace(plainSettings.SMTPPassword) != "",
		SMTPFromName:               plainSettings.SMTPFromName,
		SMTPFromEmail:              plainSettings.SMTPFromEmail,
		EmailDeliveryReady:         loginEmailDeliveryReady(h.Config, plainSettings),
		EmailDeliveryTestedAt:      plainSettings.EmailDeliveryTestedAt,
		EmailDeliveryTestRecipient: plainSettings.EmailDeliveryTestRecipient,
		UpdatedAt:                  plainSettings.UpdatedAt,
	}
}

type adminRegistrationSettingsPatchInput struct {
	ExpectedVersion          *int64  `json:"expected_version"`
	RegistrationOpen         *bool   `json:"registration_open"`
	EmailRegistrationEnabled *bool   `json:"email_registration_enabled"`
	EmailVerificationMode    *string `json:"email_verification_mode"`
	InternalSenderPrefix     *string `json:"internal_sender_prefix"`
	SMTPHost                 *string `json:"smtp_host"`
	SMTPPort                 *int    `json:"smtp_port"`
	SMTPSecurity             *string `json:"smtp_security"`
	SMTPUsername             *string `json:"smtp_username"`
	SMTPPassword             *string `json:"smtp_password"`
	ClearSMTPPassword        *bool   `json:"clear_smtp_password"`
	SMTPFromName             *string `json:"smtp_from_name"`
	SMTPFromEmail            *string `json:"smtp_from_email"`
}

func (h *Handler) adminRegistrationSettings(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	settings, err := appdb.EnsureLoginSettings(h.DB)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, h.registrationSettingsDTO(h.decryptLoginSettings(settings)))
}

func (h *Handler) adminPatchRegistrationSettings(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	var input adminRegistrationSettingsPatchInput
	if err := decodeStrictJSON(c, &input); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	expectedVersion, err := requirePositiveExpectedVersion(input.ExpectedVersion)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	if _, err := appdb.EnsureLoginSettings(h.DB); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	var updated models.LoginSettings
	err = h.DB.Transaction(func(tx *gorm.DB) error {
		var current models.LoginSettings
		if err := lockForUpdate(tx).First(&current, "id = ?", 1).Error; err != nil {
			return err
		}
		currentRev := normalizedPositiveVersion(current.RegistrationRev)
		if currentRev != expectedVersion {
			return &settingsVersionConflictError{
				CurrentVersion: currentRev,
				Latest:         h.registrationSettingsDTO(h.decryptLoginSettings(&current)),
				Message:        "registration settings changed, reload before saving",
			}
		}
		plainCandidate := h.decryptLoginSettings(&current)
		applyRegistrationSettingsFields(plainCandidate, input)
		nextSealedSMTP, _, secretStatus, secretErr := h.resolveSecretField(current.SMTPPassword, input.SMTPPassword, input.ClearSMTPPassword, "smtp_password")
		if secretErr != nil {
			return httpStatusError{Status: secretStatus, Message: secretErr.Error()}
		}
		if nextSealedSMTP == "" {
			plainCandidate.SMTPPassword = ""
		} else {
			plainCandidate.SMTPPassword = h.openLegacyOrSealedSecret(nextSealedSMTP)
		}
		if err := validateLoginEmailSettings(plainCandidate); err != nil {
			return httpStatusError{Status: http.StatusBadRequest, Message: err.Error()}
		}
		if plainCandidate.EmailRegistrationEnabled && !loginEmailDeliveryReady(h.Config, plainCandidate) {
			return httpStatusError{Status: http.StatusBadRequest, Message: "send a test email successfully before enabling email registration"}
		}
		res := tx.Model(&models.LoginSettings{}).
			Where("id = ? AND registration_rev = ?", current.ID, current.RegistrationRev).
			Updates(map[string]any{
				"registration_open":          plainCandidate.RegistrationOpen,
				"email_registration_enabled": plainCandidate.EmailRegistrationEnabled,
				"email_verification_mode":    plainCandidate.EmailVerificationMode,
				"internal_sender_prefix":     plainCandidate.InternalSenderPrefix,
				"smtp_host":                  plainCandidate.SMTPHost,
				"smtp_port":                  plainCandidate.SMTPPort,
				"smtp_security":              plainCandidate.SMTPSecurity,
				"smtp_username":              plainCandidate.SMTPUsername,
				"smtp_password":              nextSealedSMTP,
				"smtp_from_name":             plainCandidate.SMTPFromName,
				"smtp_from_email":            plainCandidate.SMTPFromEmail,
				"registration_rev":           currentRev + 1,
			})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected != 1 {
			var latest models.LoginSettings
			if reloadErr := tx.First(&latest, "id = ?", 1).Error; reloadErr != nil {
				return reloadErr
			}
			return &settingsVersionConflictError{
				CurrentVersion: normalizedPositiveVersion(latest.RegistrationRev),
				Latest:         h.registrationSettingsDTO(h.decryptLoginSettings(&latest)),
				Message:        "registration settings changed, reload before saving",
			}
		}
		return tx.First(&updated, "id = ?", 1).Error
	})
	if err != nil {
		handleSettingsWriteError(c, err)
		return
	}
	h.audit("registration_settings.patch", actor(c), "registration-settings", fmt.Sprintf("version=%d", updated.RegistrationRev))
	ok(c, h.registrationSettingsDTO(h.decryptLoginSettings(&updated)))
}

func applyRegistrationSettingsFields(target *models.LoginSettings, input adminRegistrationSettingsPatchInput) {
	if input.RegistrationOpen != nil {
		target.RegistrationOpen = *input.RegistrationOpen
	}
	if input.EmailRegistrationEnabled != nil {
		target.EmailRegistrationEnabled = *input.EmailRegistrationEnabled
	}
	if input.EmailVerificationMode != nil {
		target.EmailVerificationMode = strings.ToLower(strings.TrimSpace(*input.EmailVerificationMode))
	}
	if input.InternalSenderPrefix != nil {
		target.InternalSenderPrefix = strings.TrimSpace(*input.InternalSenderPrefix)
	}
	if input.SMTPHost != nil {
		target.SMTPHost = strings.TrimSpace(*input.SMTPHost)
	}
	if input.SMTPPort != nil {
		target.SMTPPort = *input.SMTPPort
	}
	if input.SMTPSecurity != nil {
		target.SMTPSecurity = strings.ToLower(strings.TrimSpace(*input.SMTPSecurity))
	}
	if input.SMTPUsername != nil {
		target.SMTPUsername = strings.TrimSpace(*input.SMTPUsername)
	}
	if input.SMTPFromName != nil {
		target.SMTPFromName = strings.TrimSpace(*input.SMTPFromName)
	}
	if input.SMTPFromEmail != nil {
		target.SMTPFromEmail = strings.TrimSpace(*input.SMTPFromEmail)
	}
}

func (h *Handler) adminTestRegistrationSettingsEmail(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	var input struct {
		Recipient string                               `json:"recipient"`
		Settings  *adminRegistrationSettingsPatchInput `json:"settings"`
	}
	if err := decodeStrictJSON(c, &input); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	recipient := strings.ToLower(strings.TrimSpace(input.Recipient))
	if !strings.Contains(recipient, "@") {
		fail(c, http.StatusBadRequest, "valid recipient is required")
		return
	}
	settings, err := appdb.EnsureLoginSettings(h.DB)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	candidate := *h.decryptLoginSettings(settings)
	if input.Settings != nil {
		applyRegistrationSettingsFields(&candidate, *input.Settings)
		if input.Settings.ClearSMTPPassword != nil && *input.Settings.ClearSMTPPassword {
			if input.Settings.SMTPPassword != nil && strings.TrimSpace(*input.Settings.SMTPPassword) != "" && strings.TrimSpace(*input.Settings.SMTPPassword) != "***" {
				fail(c, http.StatusBadRequest, "smtp_password cannot be set and cleared simultaneously")
				return
			}
			candidate.SMTPPassword = ""
		} else if input.Settings.SMTPPassword != nil {
			trimmed := strings.TrimSpace(*input.Settings.SMTPPassword)
			if trimmed != "" && trimmed != "***" {
				candidate.SMTPPassword = trimmed
			}
		}
	}
	if err := validateLoginEmailSendSettings(&candidate); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	delivery, err := h.enqueueEmailDelivery(emaildelivery.EnqueueInput{
		Purpose:      models.EmailDeliveryPurposeLoginSettingsTest,
		Recipient:    recipient,
		SettingsHash: loginEmailSettingsFingerprint(h.Config, &candidate),
		Settings:     mailerSettingsFromLoginSettings(h.Config, &candidate),
		Message:      loginSettingsTestMessage(recipient),
		MaxAttempts:  emaildelivery.DefaultMaxAttempts,
	})
	if err != nil {
		fail(c, http.StatusBadGateway, err.Error())
		return
	}
	if err := h.DB.First(settings, "id = ?", settings.ID).Error; err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	h.audit("registration_settings.test_email", actor(c), "registration-settings", recipient)
	dto := h.registrationSettingsDTO(h.decryptLoginSettings(settings))
	response := gin.H{
		"version":                       dto.Version,
		"registration_open":             dto.RegistrationOpen,
		"email_registration_enabled":    dto.EmailRegistrationEnabled,
		"email_verification_mode":       dto.EmailVerificationMode,
		"internal_sender_prefix":        dto.InternalSenderPrefix,
		"smtp_host":                     dto.SMTPHost,
		"smtp_port":                     dto.SMTPPort,
		"smtp_security":                 dto.SMTPSecurity,
		"smtp_username":                 dto.SMTPUsername,
		"smtp_password_set":             dto.SMTPPasswordSet,
		"smtp_from_name":                dto.SMTPFromName,
		"smtp_from_email":               dto.SMTPFromEmail,
		"email_delivery_ready":          dto.EmailDeliveryReady,
		"email_delivery_tested_at":      dto.EmailDeliveryTestedAt,
		"email_delivery_test_recipient": dto.EmailDeliveryTestRecipient,
		"updated_at":                    dto.UpdatedAt,
		"tested_mode":                   strings.ToLower(strings.TrimSpace(candidate.EmailVerificationMode)),
	}
	for key, value := range emailDeliveryStatusFields(delivery) {
		response[key] = value
	}
	ok(c, response)
}

type adminLoginSecurityDTO struct {
	Version               int64     `json:"version"`
	TurnstileEnabled      bool      `json:"turnstile_enabled"`
	TurnstileSiteKey      string    `json:"turnstile_site_key"`
	TurnstileSecretKeySet bool      `json:"turnstile_secret_key_set"`
	PasskeyEnabled        bool      `json:"passkey_enabled"`
	UpdatedAt             time.Time `json:"updated_at"`
}

func loginSecurityDTO(settings *models.LoginSettings) adminLoginSecurityDTO {
	return adminLoginSecurityDTO{
		Version:               normalizedPositiveVersion(settings.SecurityRev),
		TurnstileEnabled:      settings.TurnstileEnabled,
		TurnstileSiteKey:      settings.TurnstileSiteKey,
		TurnstileSecretKeySet: strings.TrimSpace(settings.TurnstileSecretKey) != "",
		PasskeyEnabled:        settings.PasskeyEnabled,
		UpdatedAt:             settings.UpdatedAt,
	}
}

func (h *Handler) adminLoginSecurity(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	settings, err := appdb.EnsureLoginSettings(h.DB)
	if err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}
	ok(c, loginSecurityDTO(settings))
}

func (h *Handler) adminPatchLoginSecurity(c *gin.Context) {
	if !h.requireAdmin(c) {
		return
	}
	var input struct {
		ExpectedVersion         *int64  `json:"expected_version"`
		TurnstileEnabled        *bool   `json:"turnstile_enabled"`
		TurnstileSiteKey        *string `json:"turnstile_site_key"`
		TurnstileSecretKey      *string `json:"turnstile_secret_key"`
		ClearTurnstileSecretKey *bool   `json:"clear_turnstile_secret_key"`
		PasskeyEnabled          *bool   `json:"passkey_enabled"`
	}
	if err := decodeStrictJSON(c, &input); err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	expectedVersion, err := requirePositiveExpectedVersion(input.ExpectedVersion)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	if _, err := appdb.EnsureLoginSettings(h.DB); err != nil {
		fail(c, http.StatusInternalServerError, err.Error())
		return
	}

	var updated models.LoginSettings
	err = h.DB.Transaction(func(tx *gorm.DB) error {
		var current models.LoginSettings
		if err := lockForUpdate(tx).First(&current, "id = ?", 1).Error; err != nil {
			return err
		}
		currentRev := normalizedPositiveVersion(current.SecurityRev)
		if currentRev != expectedVersion {
			return &settingsVersionConflictError{
				CurrentVersion: currentRev,
				Latest:         loginSecurityDTO(&current),
				Message:        "login security settings changed, reload before saving",
			}
		}
		nextEnabled := current.TurnstileEnabled
		if input.TurnstileEnabled != nil {
			nextEnabled = *input.TurnstileEnabled
		}
		nextSiteKey := current.TurnstileSiteKey
		if input.TurnstileSiteKey != nil {
			nextSiteKey = strings.TrimSpace(*input.TurnstileSiteKey)
		}
		nextPasskey := current.PasskeyEnabled
		if input.PasskeyEnabled != nil {
			nextPasskey = *input.PasskeyEnabled
		}
		nextSealedSecret, _, secretStatus, secretErr := h.resolveSecretField(
			current.TurnstileSecretKey,
			input.TurnstileSecretKey,
			input.ClearTurnstileSecretKey,
			"turnstile_secret_key",
		)
		if secretErr != nil {
			return httpStatusError{Status: secretStatus, Message: secretErr.Error()}
		}
		// 启用 Turnstile 前解密校验密钥非空，防止损坏密文被误判为已配置。
		if nextEnabled && (strings.TrimSpace(nextSiteKey) == "" || strings.TrimSpace(h.openLegacyOrSealedSecret(nextSealedSecret)) == "") {
			return httpStatusError{Status: http.StatusBadRequest, Message: "turnstile site key and secret key are required when turnstile is enabled"}
		}
		res := tx.Model(&models.LoginSettings{}).
			Where("id = ? AND security_rev = ?", current.ID, current.SecurityRev).
			Updates(map[string]any{
				"turnstile_enabled":    nextEnabled,
				"turnstile_site_key":   nextSiteKey,
				"turnstile_secret_key": nextSealedSecret,
				"passkey_enabled":      nextPasskey,
				"security_rev":         currentRev + 1,
			})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected != 1 {
			var latest models.LoginSettings
			if reloadErr := tx.First(&latest, "id = ?", 1).Error; reloadErr != nil {
				return reloadErr
			}
			return &settingsVersionConflictError{
				CurrentVersion: normalizedPositiveVersion(latest.SecurityRev),
				Latest:         loginSecurityDTO(&latest),
				Message:        "login security settings changed, reload before saving",
			}
		}
		return tx.First(&updated, "id = ?", 1).Error
	})
	if err != nil {
		handleSettingsWriteError(c, err)
		return
	}
	h.audit("login_security.patch", actor(c), "login-security", fmt.Sprintf("version=%d", updated.SecurityRev))
	ok(c, loginSecurityDTO(&updated))
}

func handleSettingsWriteError(c *gin.Context, err error) {
	var conflict *settingsVersionConflictError
	if errors.As(err, &conflict) {
		failVersionConflict(c, conflict.CurrentVersion, conflict.Latest, conflict.Message)
		return
	}
	var codeErr *settingsCodeError
	if errors.As(err, &codeErr) {
		failWithCodeData(c, codeErr.Status, codeErr.Code, codeErr.Message, codeErr.Data)
		return
	}
	var httpErr httpStatusError
	if errors.As(err, &httpErr) {
		fail(c, httpErr.Status, httpErr.Message)
		return
	}
	fail(c, http.StatusInternalServerError, err.Error())
}
