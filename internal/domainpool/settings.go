package domainpool

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"strings"

	"jovemail/internal/models"
	"jovemail/internal/quota"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const defaultDonateSettingsID = 1

var (
	ErrEmptyPrizePool   = errors.New("prize pool is empty after dropping invalid items")
	ErrIllegalPrizeKind = errors.New("prize kind is not allowed")
	ErrIllegalPrize     = errors.New("prize payload is not allowed")
	ErrDrawUnavailable  = errors.New("no draws available")
	ErrLedgerInactive   = errors.New("ledger is not active")
)

// StageConfig 是老虎机一个阶段。
type StageConfig struct {
	Style            StageStyle  `json:"style"`
	PromoteAfterDays int         `json:"promote_after_days"`
	DrawEveryDays    int         `json:"draw_every_days"`
	Prizes           []PrizeSpec `json:"prizes"`
}

type StageStyle struct {
	Theme string `json:"theme"`
	Label string `json:"label"`
}

type PrizeSpec struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"`
	Weight    int    `json:"weight"`
	Cents     int64  `json:"cents,omitempty"`
	Dimension string `json:"dimension,omitempty"`
	Delta     int64  `json:"delta,omitempty"`
	TTLDays   int    `json:"ttl_days,omitempty"`
	Days      int    `json:"days,omitempty"`
	PlanID    uint   `json:"plan_id,omitempty"`
	PlanDays  int    `json:"plan_days,omitempty"`
	Label     string `json:"label,omitempty"`
}

type MachineConfig struct {
	Junior StageConfig `json:"junior"`
	Middle StageConfig `json:"middle"`
	Senior StageConfig `json:"senior"`
}

func DefaultMachineJSON() string {
	raw, _ := json.Marshal(DefaultMachine())
	return string(raw)
}

func DefaultMachine() MachineConfig {
	return MachineConfig{
		Junior: StageConfig{
			Style:            StageStyle{Theme: "bronze", Label: "初级"},
			PromoteAfterDays: 14,
			DrawEveryDays:    7,
			Prizes:           defaultPrizes(),
		},
		Middle: StageConfig{
			Style:            StageStyle{Theme: "silver", Label: "中级"},
			PromoteAfterDays: 30,
			DrawEveryDays:    7,
			Prizes:           defaultPrizes(),
		},
		Senior: StageConfig{
			Style:            StageStyle{Theme: "gold", Label: "高级"},
			PromoteAfterDays: 0,
			DrawEveryDays:    7,
			Prizes:           defaultPrizes(),
		},
	}
}

func defaultPrizes() []PrizeSpec {
	return []PrizeSpec{
		{ID: "empty", Kind: models.DonatePrizeEmpty, Weight: 50, Label: "空奖"},
		{ID: "credit_100", Kind: models.DonatePrizeBalance, Cents: 100, Weight: 20, Label: "余额 1.00"},
		{ID: "api_daily_100", Kind: models.DonatePrizeQuotaDelta, Dimension: string(quota.DimAPICallDaily), Delta: 100, TTLDays: 30, Weight: 15, Label: "日调用 +100"},
		{ID: "redraw", Kind: models.DonatePrizeRedraw, Weight: 10, Label: "再抽一次"},
		{ID: "boost_3", Kind: models.DonatePrizeGrowthBoost, Days: 3, Weight: 5, Label: "成长 +3 天"},
	}
}

func LoadSettings(tx *gorm.DB) (models.DonateRewardSettings, error) {
	var settings models.DonateRewardSettings
	if tx == nil {
		return settings, fmt.Errorf("donate settings: nil db")
	}
	err := tx.First(&settings, "id = ?", defaultDonateSettingsID).Error
	if err == nil {
		if settings.MinStayDays <= 0 {
			settings.MinStayDays = 7
		}
		if settings.ExitLimit <= 0 {
			settings.ExitLimit = 3
		}
		if strings.TrimSpace(settings.MachineJSON) == "" {
			settings.MachineJSON = DefaultMachineJSON()
		}
		return settings, nil
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return settings, err
	}
	settings = models.DonateRewardSettings{
		ID:          defaultDonateSettingsID,
		MinStayDays: 7,
		ExitLimit:   3,
		MachineJSON: DefaultMachineJSON(),
	}
	if err := tx.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "id"}},
		DoNothing: true,
	}).Create(&settings).Error; err != nil {
		return settings, err
	}
	if err := tx.First(&settings, "id = ?", defaultDonateSettingsID).Error; err != nil {
		return settings, err
	}
	return settings, nil
}

func ParseMachine(raw string) (MachineConfig, error) {
	if strings.TrimSpace(raw) == "" {
		return DefaultMachine(), nil
	}
	var machine MachineConfig
	if err := json.Unmarshal([]byte(raw), &machine); err != nil {
		return MachineConfig{}, fmt.Errorf("machine_json: %w", err)
	}
	return machine, nil
}

func StageOf(machine MachineConfig, stage string) StageConfig {
	switch stage {
	case models.DonateStageMiddle:
		return machine.Middle
	case models.DonateStageSenior:
		return machine.Senior
	default:
		return machine.Junior
	}
}

func PromoteStage(current string, growthDays int, machine MachineConfig) string {
	stage := current
	if stage == "" {
		stage = models.DonateStageJunior
	}
	if stage == models.DonateStageJunior && machine.Junior.PromoteAfterDays > 0 && growthDays >= machine.Junior.PromoteAfterDays {
		stage = models.DonateStageMiddle
	}
	if stage == models.DonateStageMiddle && machine.Middle.PromoteAfterDays > 0 && growthDays >= machine.Middle.PromoteAfterDays {
		stage = models.DonateStageSenior
	}
	return stage
}

func ValidateMachineJSON(raw string, db *gorm.DB) error {
	machine, err := ParseMachine(raw)
	if err != nil {
		return err
	}
	for _, stage := range []StageConfig{machine.Junior, machine.Middle, machine.Senior} {
		if err := validateStage(stage, db); err != nil {
			return err
		}
	}
	return nil
}

func validateStage(stage StageConfig, db *gorm.DB) error {
	kept := filterLegalPrizes(stage.Prizes, db)
	if len(kept) == 0 {
		return ErrEmptyPrizePool
	}
	return nil
}

func filterLegalPrizes(prizes []PrizeSpec, db *gorm.DB) []PrizeSpec {
	out := make([]PrizeSpec, 0, len(prizes))
	for _, prize := range prizes {
		if prize.Weight <= 0 {
			continue
		}
		if err := validatePrize(prize, db); err != nil {
			continue
		}
		out = append(out, prize)
	}
	return out
}

func validatePrize(prize PrizeSpec, db *gorm.DB) error {
	kind := strings.TrimSpace(prize.Kind)
	if !allowedPrizeKind(kind) {
		return ErrIllegalPrizeKind
	}
	if containsForbiddenField(prize) {
		return ErrIllegalPrize
	}
	switch kind {
	case models.DonatePrizeQuotaDelta:
		if !quota.IsValid(quota.Dimension(prize.Dimension)) {
			return ErrIllegalPrize
		}
	case models.DonatePrizePlan:
		if prize.PlanID == 0 || db == nil {
			return ErrIllegalPrize
		}
		var count int64
		if err := db.Model(&models.Plan{}).Where("id = ?", prize.PlanID).Count(&count).Error; err != nil || count == 0 {
			return ErrIllegalPrize
		}
	case models.DonatePrizeBalance:
		if prize.Cents <= 0 {
			return ErrIllegalPrize
		}
	}
	return nil
}

func allowedPrizeKind(kind string) bool {
	switch kind {
	case models.DonatePrizeEmpty, models.DonatePrizeBalance, models.DonatePrizeQuotaDelta,
		models.DonatePrizePlan, models.DonatePrizeRedraw, models.DonatePrizeGrowthBoost:
		return true
	default:
		return false
	}
}

func containsForbiddenField(prize PrizeSpec) bool {
	raw, err := json.Marshal(prize)
	if err != nil {
		return true
	}
	text := strings.ToLower(string(raw))
	forbidden := []string{
		`"role":"admin"`, `"role": "admin"`, "pool_id", "site_secret", "dns_token",
		"secret_cipher", "refresh_token", "client_secret", "turnstile",
	}
	for _, item := range forbidden {
		if strings.Contains(text, item) {
			return true
		}
	}
	return false
}

func PickWeightedPrize(prizes []PrizeSpec) (PrizeSpec, error) {
	total := 0
	for _, prize := range prizes {
		if prize.Weight > 0 {
			total += prize.Weight
		}
	}
	if total <= 0 {
		return PrizeSpec{}, ErrEmptyPrizePool
	}
	n, err := rand.Int(rand.Reader, big.NewInt(int64(total)))
	if err != nil {
		return PrizeSpec{}, err
	}
	cursor := n.Int64()
	for _, prize := range prizes {
		if prize.Weight <= 0 {
			continue
		}
		cursor -= int64(prize.Weight)
		if cursor < 0 {
			return prize, nil
		}
	}
	return prizes[len(prizes)-1], nil
}
