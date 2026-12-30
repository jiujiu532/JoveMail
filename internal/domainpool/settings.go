package domainpool

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"math"
	"math/big"
	"strings"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"jovemail/internal/models"
	"jovemail/internal/quota"
)

var (
	ErrEmptyPrizePool     = errors.New("at least one non-redraw prize must be enabled")
	ErrIllegalPrizeKind   = errors.New("prize kind is not allowed")
	ErrIllegalPrize       = errors.New("invalid donation award settings")
	ErrDrawUnavailable    = errors.New("no draws available")
	ErrUnconfigured       = errors.New("donation rewards are not configured")
	ErrDrawReplayConflict = errors.New("draw request id already used")
	ErrInvalidRequestID   = errors.New("invalid draw request id")
)

type Level struct {
	Name      string `json:"name"`
	Days      int64  `json:"days"`
	FactorBPS int64  `json:"factor_bps"`
}

type PrizeSpec struct {
	ID       string `json:"id"`
	Kind     string `json:"kind"`
	Weight   int64  `json:"weight"`
	Disabled bool   `json:"disabled,omitempty"`
	Cents    int64  `json:"cents,omitempty"`
	APICalls int64  `json:"api_calls,omitempty"`
	Days     int64  `json:"days,omitempty"`
	PlanID   uint   `json:"plan_id,omitempty"`
	PlanDays int64  `json:"plan_days,omitempty"`
}

// 档位只调整新捐基础奖励，抽奖始终使用同一份实时配置。
type MachineConfig struct {
	BaseCents    int64       `json:"base_cents"`
	BaseAPICalls int64       `json:"base_api_calls"`
	BaseDraws    int64       `json:"base_draws"`
	Levels       []Level     `json:"levels"`
	Prizes       []PrizeSpec `json:"prizes"`
}

func (m MachineConfig) LevelAt(days int64) Level {
	var level Level
	for _, l := range m.Levels {
		if l.Days > days {
			break
		}
		level = l
	}
	return level
}

// 均衡模板只确定治理参数，站长明确配置奖值后才接受捐赠。
func DefaultMachineJSON() string {
	return MachineConfig{Levels: []Level{{Name: models.DonateStageJunior, FactorBPS: 10000}}, Prizes: []PrizeSpec{}}.JSON()
}

// 存储与公示共用同一份配置，显式写出缺省的零值，保留奖项权重和停用状态。
func (m MachineConfig) JSON() string {
	raw, _ := json.Marshal(m)
	return string(raw)
}

func defaultDonateRewardSettings() models.DonateRewardSettings {
	return models.DonateRewardSettings{
		ID:             1,
		Revision:       1,
		MinStayDays:    7,
		CommitmentDays: 30,
		RepairDays:     7,
		ViolationDays:  90,
		ExitLimit:      3,
		MachineJSON:    DefaultMachineJSON(),
	}
}

// LoadSettingsReadOnly 在只读事务或快照视图下安全读取奖励配置；
// 若 id=1 尚未初始化则直接返回内存默认值，不执行 INSERT，避免 PostgreSQL READ ONLY 事务报错。
func LoadSettingsReadOnly(tx *gorm.DB) (models.DonateRewardSettings, error) {
	session := tx.Session(&gorm.Session{NewDB: true})
	var s models.DonateRewardSettings
	err := session.First(&s, 1).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return defaultDonateRewardSettings(), nil
	}
	if err == nil && s.Revision < 1 {
		s.Revision = 1
	}
	return s, err
}

func LoadSettings(tx *gorm.DB) (models.DonateRewardSettings, error) {
	session := tx.Session(&gorm.Session{NewDB: true})
	var s models.DonateRewardSettings
	err := session.First(&s, 1).Error
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		if err == nil && s.Revision < 1 {
			s.Revision = 1
		}
		return s, err
	}
	s = defaultDonateRewardSettings()
	if err := tx.Session(&gorm.Session{NewDB: true}).Clauses(clause.OnConflict{DoNothing: true}).Create(&s).Error; err != nil {
		return s, err
	}
	err = tx.Session(&gorm.Session{NewDB: true}).First(&s, 1).Error
	if err == nil && s.Revision < 1 {
		s.Revision = 1
	}
	return s, err
}

func ParseMachine(raw string) (MachineConfig, error) {
	// 缺省字段保留零值，显式 null 会清空指针，不能和省略混为一谈。
	input := struct {
		BaseCents    *int64      `json:"base_cents"`
		BaseAPICalls *int64      `json:"base_api_calls"`
		BaseDraws    *int64      `json:"base_draws"`
		Levels       []Level     `json:"levels"`
		Prizes       []PrizeSpec `json:"prizes"`
	}{BaseCents: new(int64), BaseAPICalls: new(int64), BaseDraws: new(int64)}
	decoder := json.NewDecoder(strings.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&input); err != nil || decoder.Decode(&struct{}{}) != io.EOF ||
		input.BaseCents == nil || input.BaseAPICalls == nil || input.BaseDraws == nil {
		return MachineConfig{}, ErrIllegalPrize
	}
	return MachineConfig{
		BaseCents: *input.BaseCents, BaseAPICalls: *input.BaseAPICalls, BaseDraws: *input.BaseDraws,
		Levels: input.Levels, Prizes: input.Prizes,
	}, nil
}

func ValidateSettings(s models.DonateRewardSettings, db *gorm.DB) error {
	_, err := ValidatedMachine(s, db)
	return err
}

func ValidatedMachine(s models.DonateRewardSettings, db *gorm.DB) (MachineConfig, error) {
	if s.MinStayDays < 1 || s.CommitmentDays < s.MinStayDays || s.RepairDays < 1 || s.ViolationDays < 1 || s.ExitLimit < 1 || max(s.CommitmentDays, s.RepairDays, s.ViolationDays) > maxDays {
		return MachineConfig{}, errors.New("invalid donation periods or violation threshold")
	}
	m, err := ParseMachine(s.MachineJSON)
	if err != nil {
		return MachineConfig{}, err
	}
	return m, m.validate(db)
}

const maxDays = math.MaxInt64 / (24 * 60 * 60 * 1_000_000_000)

func ValidateMachineJSON(raw string, db *gorm.DB) error {
	m, err := ParseMachine(raw)
	if err != nil {
		return err
	}
	return m.validate(db)
}

func (m MachineConfig) validate(db *gorm.DB) error {
	if len(m.Levels) == 0 || m.Levels[0].Days != 0 || m.BaseCents < 0 || m.BaseAPICalls < 0 || m.BaseDraws < 0 || (m.BaseCents == 0 && m.BaseAPICalls == 0 && m.BaseDraws == 0) {
		return ErrIllegalPrize
	}
	names := map[string]bool{}
	for i, l := range m.Levels {
		if strings.TrimSpace(l.Name) == "" || len(l.Name) > 40 || names[l.Name] || l.FactorBPS <= 0 || (i > 0 && (l.Days <= m.Levels[i-1].Days || l.FactorBPS <= m.Levels[i-1].FactorBPS)) {
			return ErrIllegalPrize
		}
		names[l.Name] = true
		if _, _, _, err := m.award(l); err != nil {
			return err
		}
	}
	return validatePool(m.Prizes, db)
}

// 每域分别以基点计价。整数乘积即使超过 int64，除后也必须先检查范围。
func (m MachineConfig) award(l Level) (int64, int64, int64, error) {
	var amounts [3]int64
	for i, v := range []int64{m.BaseCents, m.BaseAPICalls, m.BaseDraws} {
		n := new(big.Int).Mul(big.NewInt(v), big.NewInt(l.FactorBPS))
		if i == 0 {
			n.Add(n, big.NewInt(5000))
		}
		n.Quo(n, big.NewInt(10000))
		if !n.IsInt64() || n.Sign() < 0 {
			return 0, 0, 0, ErrIllegalPrize
		}
		amounts[i] = n.Int64()
	}
	if amounts == [3]int64{} {
		return 0, 0, 0, ErrIllegalPrize
	}
	return amounts[0], amounts[1], amounts[2], nil
}

func validatePool(prizes []PrizeSpec, db *gorm.DB) error {
	ids := map[string]bool{}
	terminal := false
	var total int64
	for _, p := range prizes {
		if p.ID == "" || len(p.ID) > 80 || ids[p.ID] || p.Weight < 1 || p.Weight > math.MaxInt64-total {
			return ErrIllegalPrize
		}
		ids[p.ID] = true
		expected := PrizeSpec{ID: p.ID, Kind: p.Kind, Weight: p.Weight, Disabled: p.Disabled}
		switch p.Kind {
		case models.DonatePrizeBalance:
			if p.Cents <= 0 {
				return ErrIllegalPrize
			}
			expected.Cents = p.Cents
		case models.DonatePrizeAPICalls:
			if p.APICalls <= 0 {
				return ErrIllegalPrize
			}
			expected.APICalls = p.APICalls
		case models.DonatePrizeGrowthBoost:
			if p.Days <= 0 {
				return ErrIllegalPrize
			}
			expected.Days = p.Days
		case models.DonatePrizePlan:
			if p.PlanID == 0 || p.PlanDays <= 0 || p.PlanDays > maxDays {
				return ErrIllegalPrize
			}
			if !p.Disabled {
				if db == nil {
					return ErrIllegalPrize
				}
				session := db.Session(&gorm.Session{NewDB: true})
				var plan models.Plan
				err := session.Where("id = ? AND is_active = ? AND code <> ?", p.PlanID, true, models.PlanCodeFree).First(&plan).Error
				if errors.Is(err, gorm.ErrRecordNotFound) {
					return ErrIllegalPrize
				}
				if err != nil {
					return err
				}
				if plan.CurrentBenefitID == nil || *plan.CurrentBenefitID == 0 {
					return ErrIllegalPrize
				}
				if _, err := quota.LoadPlanBenefitVersion(session, plan.ID, *plan.CurrentBenefitID); err != nil {
					if errors.Is(err, quota.ErrInvalidEntitlement) || errors.Is(err, quota.ErrEntitlementIntegrity) {
						return ErrIllegalPrize
					}
					return err
				}
			}
			expected.PlanID = p.PlanID
			expected.PlanDays = p.PlanDays
		case models.DonatePrizeRedraw, models.DonatePrizeEmpty:
		default:
			return ErrIllegalPrizeKind
		}
		if expected != p {
			return ErrIllegalPrize
		}
		if !p.Disabled {
			total += p.Weight
			terminal = terminal || p.Kind != models.DonatePrizeRedraw
		}
	}
	if !terminal {
		return ErrEmptyPrizePool
	}
	return nil
}

func PickWeightedPrize(prizes []PrizeSpec) (PrizeSpec, error) {
	var total int64
	for _, p := range prizes {
		if p.Disabled {
			continue
		}
		if p.Weight <= 0 || p.Weight > math.MaxInt64-total {
			return PrizeSpec{}, ErrIllegalPrize
		}
		total += p.Weight
	}
	if total == 0 {
		return PrizeSpec{}, ErrEmptyPrizePool
	}
	n, err := rand.Int(rand.Reader, big.NewInt(total))
	if err != nil {
		return PrizeSpec{}, err
	}
	cursor := n.Int64()
	for _, p := range prizes {
		if !p.Disabled {
			cursor -= p.Weight
			if cursor < 0 {
				return p, nil
			}
		}
	}
	return PrizeSpec{}, ErrEmptyPrizePool
}
