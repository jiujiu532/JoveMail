package cdk

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/models"
	"jovemail/internal/quota"

	"gorm.io/gorm"
)

const (
	// CodePrefix 是明文码固定前缀，与 API Key 的 key-jovemail- 刻意分开。
	CodePrefix = "cdk-jovemail-"
	// PrefixLength 与 apiKeyPrefixLength 同宽，列表只展示此前缀。
	PrefixLength = 24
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

// Issued 是生成当下一次性返回给管理员的码（含明文）。
type Issued struct {
	Row   models.CDK
	Plain string
}

// Issue 校验 payload、写入 hash 行，明文只返回给调用方一次。
func Issue(db *gorm.DB, spec IssueSpec) (Issued, error) {
	if db == nil {
		return Issued{}, fmt.Errorf("cdk: database required")
	}
	now := time.Now()
	codeType := strings.ToLower(strings.TrimSpace(spec.Type))
	if err := validatePayload(db, codeType, spec.Payload); err != nil {
		return Issued{}, err
	}
	if spec.MaxUses < 1 {
		return Issued{}, fmt.Errorf("max_uses must be at least 1")
	}
	if spec.ExpiresAt != nil && !spec.ExpiresAt.After(now) {
		return Issued{}, fmt.Errorf("expires_at must be in the future")
	}
	payload := strings.TrimSpace(string(spec.Payload))
	var lastErr error
	for attempt := 0; attempt < 8; attempt++ {
		plain, prefix, err := Generate()
		if err != nil {
			return Issued{}, err
		}
		hash, err := auth.HashSecret(plain)
		if err != nil {
			return Issued{}, err
		}
		row := models.CDK{
			CodeHash:    hash,
			CodePrefix:  prefix,
			CodeType:    codeType,
			PayloadJSON: payload,
			Status:      models.CDKStatusActive,
			MaxUses:     spec.MaxUses,
			ExpiresAt:   spec.ExpiresAt,
			Batch:       strings.TrimSpace(spec.Batch),
			CreatedBy:   spec.CreatedBy,
		}
		if err := db.Create(&row).Error; err != nil {
			if isUniqueConflict(err) {
				lastErr = err
				continue
			}
			return Issued{}, err
		}
		return Issued{Row: row, Plain: plain}, nil
	}
	if lastErr != nil {
		return Issued{}, lastErr
	}
	return Issued{}, fmt.Errorf("cdk: failed to allocate a unique prefix")
}

func validatePayload(db *gorm.DB, codeType string, raw json.RawMessage) error {
	if len(strings.TrimSpace(string(raw))) == 0 {
		return fmt.Errorf("payload is required")
	}
	switch codeType {
	case models.CDKTypeBalance:
		var payload balancePayload
		if err := json.Unmarshal(raw, &payload); err != nil {
			return fmt.Errorf("invalid balance payload")
		}
		if payload.Cents < 1 {
			return fmt.Errorf("cents must be at least 1")
		}
		return nil
	case models.CDKTypePlan:
		var payload planPayload
		if err := json.Unmarshal(raw, &payload); err != nil {
			return fmt.Errorf("invalid plan payload")
		}
		if payload.PlanID == 0 {
			return fmt.Errorf("plan_id is required")
		}
		if payload.DurationDays < 0 {
			return fmt.Errorf("duration_days must be zero or greater")
		}
		var plan models.Plan
		if err := db.First(&plan, "id = ?", payload.PlanID).Error; err != nil {
			if err == gorm.ErrRecordNotFound {
				return fmt.Errorf("plan not found")
			}
			return err
		}
		return nil
	case models.CDKTypeAddon:
		var payload addonPayload
		if err := json.Unmarshal(raw, &payload); err != nil {
			return fmt.Errorf("invalid addon payload")
		}
		if !quota.IsValid(quota.Dimension(payload.Dimension)) {
			return fmt.Errorf("unknown quota dimension")
		}
		if payload.Extra < 1 {
			return fmt.Errorf("extra must be at least 1")
		}
		if payload.DeadlineHours < 1 {
			return fmt.Errorf("deadline_hours must be at least 1")
		}
		return nil
	default:
		return fmt.Errorf("type must be balance, plan, or addon")
	}
}

type balancePayload struct {
	Cents int64 `json:"cents"`
}

type planPayload struct {
	PlanID       uint  `json:"plan_id"`
	DurationDays int64 `json:"duration_days"`
}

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
