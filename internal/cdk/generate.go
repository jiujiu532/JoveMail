package cdk

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"jovemail/internal/auth"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/sitecal"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	// CodePrefix 是明文码固定前缀，与 API Key 的 key-jovemail- 刻意分开。
	CodePrefix = "cdk-jovemail-"
	// PrefixLength 与 apiKeyPrefixLength 同宽，列表只展示此前缀。
	PrefixLength = 24
	// maxBatchIssueCount 限制单批原子签发上限，与管理端请求校验保持一致。
	maxBatchIssueCount = 50
	// maxPlanDurationDays 与统一权益引擎最大自然日历天数对齐。
	maxPlanDurationDays int64 = 365000
)

// Generate 生成一张明文码及其 24 字前缀。禁止调用 auth.GenerateAPIKey。
func Generate() (plain string, prefix string, err error) {
	random := make([]byte, 32)
	if _, err := rand.Read(random); err != nil {
		return "", "", err
	}
	plain = CodePrefix + base64.RawURLEncoding.EncodeToString(random)
	prefix = plain
	if len(prefix) > PrefixLength {
		prefix = prefix[:PrefixLength]
	}
	return plain, prefix, nil
}

// IssueSpec 是管理员生成一张码的校验后载荷。
type IssueSpec struct {
	Type      string
	Payload   json.RawMessage
	MaxUses   int
	ExpiresAt *time.Time
	Batch     string
	CreatedBy *uint
}

// BatchIssueSpec 是管理员单事务原子批量签发兑换码的校验后载荷。
type BatchIssueSpec struct {
	Type              string
	Payload           json.RawMessage
	MaxUses           int
	Count             int
	ExpiresAt         *time.Time
	Batch             string
	CreatedBy         *uint
	IssueID           string
	ExpectedBenefitID *uint
	Now               time.Time
}

// Issued 是生成当下一次性返回给管理员的码（含明文）。
type Issued struct {
	Row   models.CDK
	Plain string
}

// Issue 校验 payload、写入 hash 行，明文只返回给调用方一次。
func Issue(db *gorm.DB, spec IssueSpec) (Issued, error) {
	items, _, err := IssueBatch(db, BatchIssueSpec{
		Type:      spec.Type,
		Payload:   spec.Payload,
		MaxUses:   spec.MaxUses,
		Count:     1,
		ExpiresAt: spec.ExpiresAt,
		Batch:     spec.Batch,
		CreatedBy: spec.CreatedBy,
	})
	if err != nil {
		return Issued{}, err
	}
	return items[0], nil
}

// IssueBatch 在单一事务内原子完成批量发码；套餐码共享同一冻结 CDKIssueSpec 与锁定权益版本。
func IssueBatch(db *gorm.DB, spec BatchIssueSpec) ([]Issued, *models.CDKIssueSpec, error) {
	if db == nil {
		return nil, nil, fmt.Errorf("cdk: database required")
	}
	if spec.Count < 1 || spec.Count > maxBatchIssueCount {
		return nil, nil, fmt.Errorf("count must be between 1 and %d", maxBatchIssueCount)
	}
	if spec.MaxUses < 1 {
		return nil, nil, fmt.Errorf("max_uses must be at least 1")
	}
	now := spec.Now
	if now.IsZero() {
		now = time.Now()
	}
	nowUTC := now.UTC()
	var expiresAt *time.Time
	if spec.ExpiresAt != nil {
		if !spec.ExpiresAt.After(nowUTC) {
			return nil, nil, fmt.Errorf("expires_at must be in the future")
		}
		t := spec.ExpiresAt.UTC()
		expiresAt = &t
	}
	codeType := strings.ToLower(strings.TrimSpace(spec.Type))
	planSpec, err := parsePayload(codeType, spec.Payload)
	if err != nil {
		return nil, nil, err
	}
	issueID := strings.TrimSpace(spec.IssueID)
	if len(issueID) > 64 {
		return nil, nil, fmt.Errorf("issue_id must be 64 characters or fewer")
	}
	if issueID == "" {
		issueID = uuid.NewString()
	}
	payloadText := strings.TrimSpace(string(spec.Payload))
	batchLabel := strings.TrimSpace(spec.Batch)
	if utf8.RuneCountInString(batchLabel) > 80 {
		return nil, nil, fmt.Errorf("batch must be 80 characters or fewer")
	}
	var createdByVal uint
	if spec.CreatedBy != nil {
		createdByVal = *spec.CreatedBy
	}

	items := make([]Issued, 0, spec.Count)
	var createdSpec *models.CDKIssueSpec

	err = db.Transaction(func(tx *gorm.DB) error {
		var (
			issueSpecID *uint
			benefitID   *uint
		)
		if codeType == models.CDKTypePlan {
			var plan models.Plan
			qPlan := tx.Session(&gorm.Session{NewDB: true})
			if sitecal.IsPostgres(qPlan) {
				qPlan = qPlan.Clauses(clause.Locking{Strength: "SHARE"})
			}
			if err := qPlan.First(&plan, "id = ?", planSpec.PlanID).Error; err != nil {
				if errors.Is(err, gorm.ErrRecordNotFound) {
					return fmt.Errorf("plan not found")
				}
				return err
			}
			if plan.Code == models.PlanCodeFree {
				return ErrFreePlanNotAllowed
			}
			if !plan.IsActive {
				return fmt.Errorf("plan is inactive")
			}
			if plan.CurrentBenefitID == nil || *plan.CurrentBenefitID == 0 {
				return fmt.Errorf("%w: plan %d missing current_benefit_id", quota.ErrEntitlementIntegrity, plan.ID)
			}
			benefit, err := quota.LoadPlanBenefitVersion(tx, plan.ID, *plan.CurrentBenefitID)
			if err != nil {
				return err
			}
			if spec.ExpectedBenefitID != nil && *spec.ExpectedBenefitID > 0 && *spec.ExpectedBenefitID != *plan.CurrentBenefitID {
				return ErrBenefitChanged
			}

			freeze := models.CDKIssueSpec{
				IssueID:   issueID,
				SpecNo:    1,
				PlanID:    plan.ID,
				BenefitID: benefit.ID,
				CreatedBy: createdByVal,
				CreatedAt: nowUTC,
			}
			if planSpec.DurationDays == 0 {
				freeze.TermKind = models.EntitlementTermPermanent
				freeze.DurationPolicy = models.DurationPolicyPermanent
			} else {
				days := planSpec.DurationDays
				freeze.TermKind = models.EntitlementTermFinite
				freeze.DurationDays = &days
				freeze.DurationPolicy = models.DurationPolicyCalendarDays
			}
			if err := tx.Session(&gorm.Session{NewDB: true}).Create(&freeze).Error; err != nil {
				if isUniqueConflict(err) {
					return ErrIssueConflict
				}
				return err
			}
			specID := freeze.ID
			bid := benefit.ID
			issueSpecID = &specID
			benefitID = &bid
			createdSpec = &freeze
		}

		for i := 0; i < spec.Count; i++ {
			var created bool
			for attempt := 0; attempt < 8; attempt++ {
				plain, prefix, err := Generate()
				if err != nil {
					return err
				}
				hash, err := auth.HashSecret(plain)
				if err != nil {
					return err
				}
				row := models.CDK{
					CodeHash:    hash,
					CodePrefix:  prefix,
					CodeType:    codeType,
					PayloadJSON: payloadText,
					IssueSpecID: issueSpecID,
					BenefitID:   benefitID,
					Status:      models.CDKStatusActive,
					MaxUses:     spec.MaxUses,
					ExpiresAt:   expiresAt,
					Batch:       batchLabel,
					CreatedBy:   spec.CreatedBy,
					CreatedAt:   nowUTC,
					UpdatedAt:   nowUTC,
				}
				// 使用 ON CONFLICT DO NOTHING 避免 PostgreSQL 事务内前缀碰撞触发 25P02 中止。
				res := tx.Session(&gorm.Session{NewDB: true}).Clauses(clause.OnConflict{
					Columns:   []clause.Column{{Name: "code_prefix"}},
					DoNothing: true,
				}).Create(&row)
				if res.Error != nil {
					return res.Error
				}
				if res.RowsAffected == 0 {
					continue
				}
				items = append(items, Issued{Row: row, Plain: plain})
				created = true
				break
			}
			if !created {
				return fmt.Errorf("cdk: failed to allocate a unique prefix")
			}
		}
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	return items, createdSpec, nil
}

func parsePayload(codeType string, raw json.RawMessage) (planPayload, error) {
	if len(strings.TrimSpace(string(raw))) == 0 {
		return planPayload{}, fmt.Errorf("payload is required")
	}
	switch codeType {
	case models.CDKTypeBalance:
		var payload balancePayload
		if err := json.Unmarshal(raw, &payload); err != nil {
			return planPayload{}, fmt.Errorf("invalid balance payload")
		}
		if payload.Cents < 1 {
			return planPayload{}, fmt.Errorf("cents must be at least 1")
		}
		return planPayload{}, nil
	case models.CDKTypePlan:
		var payload planPayload
		if err := json.Unmarshal(raw, &payload); err != nil {
			return planPayload{}, fmt.Errorf("invalid plan payload")
		}
		if payload.PlanID == 0 {
			return planPayload{}, fmt.Errorf("plan_id is required")
		}
		if payload.DurationDays < 0 {
			return planPayload{}, fmt.Errorf("duration_days must be zero or greater")
		}
		if payload.DurationDays > maxPlanDurationDays {
			return planPayload{}, fmt.Errorf("duration_days exceeds maximum allowed")
		}
		return payload, nil
	default:
		// addon（加油包）CDK 已下线禁止继续发码，历史已兑入的记录在读取与到期路径继续兼容。
		return planPayload{}, fmt.Errorf("type must be balance or plan")
	}
}

type balancePayload struct {
	Cents int64 `json:"cents"`
}

type planPayload struct {
	PlanID       uint  `json:"plan_id"`
	DurationDays int64 `json:"duration_days"`
}

// addonPayload 保留供历史 addon CDK 兑入兼容解析使用。
type addonPayload struct {
	Dimension     string `json:"dimension"`
	Extra         int64  `json:"extra"`
	DeadlineHours int64  `json:"deadline_hours"`
}

func codePrefixOf(plain string) string {
	plain = strings.TrimSpace(plain)
	if len(plain) > PrefixLength {
		return plain[:PrefixLength]
	}
	return plain
}
