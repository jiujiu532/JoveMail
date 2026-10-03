package domainpool

import (
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"jovemail/internal/models"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var (
	ErrAlreadyInPool  = errors.New("domain is already in the site pool")
	ErrDonateBlocked  = errors.New("donate blocked")
	ErrDomainUnready  = errors.New("domain is not verified")
	ErrActiveLedger   = errors.New("an active donate ledger already exists")
	ErrLedgerNotFound = errors.New("ledger not found")
	ErrLedgerNotOwned = errors.New("ledger not found")
)

// DonateDomain 把属主域名捐入站点池。private 会改成 public。封禁 409。
func DonateDomain(tx *gorm.DB, user models.User, domain models.Domain) (models.DonateDomainLedger, error) {
	var ledger models.DonateDomainLedger
	if tx == nil {
		return ledger, fmt.Errorf("donate: nil tx")
	}
	if user.DonateBlocked {
		return ledger, ErrDonateBlocked
	}
	var d models.Domain
	if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&d, domain.ID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return ledger, ErrDomainGone
		}
		return ledger, err
	}
	if d.PoolMembership == models.PoolMembershipIn {
		return ledger, ErrAlreadyInPool
	}
	if !d.HasMailboxCapability() {
		return ledger, ErrDomainUnready
	}
	settings, err := LoadSettings(tx)
	if err != nil {
		return ledger, err
	}
	now := time.Now()
	stay := settings.MinStayDays
	if stay <= 0 {
		stay = 7
	}
	eligible := now.AddDate(0, 0, stay)
	d.Mode = models.DomainModePublic
	d.PoolMembership = models.PoolMembershipIn
	d.PoolOrigin = models.PoolOriginUser
	d.DonatedAt = &now
	d.PoolEnteredBy = &user.ID
	if err := tx.Save(&d).Error; err != nil {
		return ledger, err
	}
	var existing int64
	if err := tx.Model(&models.DonateDomainLedger{}).
		Where("user_id = ? AND domain = ? AND status = ?", user.ID, d.Domain, models.DonateLedgerActive).
		Count(&existing).Error; err != nil {
		return ledger, err
	}
	if existing > 0 {
		return ledger, ErrActiveLedger
	}
	ledger = models.DonateDomainLedger{
		UserID:           user.ID,
		Domain:           d.Domain,
		DomainID:         &d.ID,
		Stage:            models.DonateStageJunior,
		GrowthDays:       0,
		LastAccountedDay: "",
		EligibleFrom:     eligible,
		DrawsAvailable:   0,
		Status:           models.DonateLedgerActive,
	}
	if err := tx.Create(&ledger).Error; err != nil {
		return ledger, err
	}
	return ledger, nil
}

type DrawResult struct {
	Draw    models.DonateDomainDraw
	Prize   PrizeSpec
	Ledger  models.DonateDomainLedger
	Granted bool
}

func DrawOnce(tx *gorm.DB, userID, ledgerID uint) (DrawResult, error) {
	var out DrawResult
	if tx == nil {
		return out, fmt.Errorf("draw: nil tx")
	}
	var ledger models.DonateDomainLedger
	if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&ledger, ledgerID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return out, ErrLedgerNotFound
		}
		return out, err
	}
	if ledger.UserID != userID {
		return out, ErrLedgerNotOwned
	}
	if ledger.Status != models.DonateLedgerActive {
		return out, ErrLedgerInactive
	}
	if ledger.DrawsAvailable < 1 {
		return out, ErrDrawUnavailable
	}
	settings, err := LoadSettings(tx)
	if err != nil {
		return out, err
	}
	machine, err := ParseMachine(settings.MachineJSON)
	if err != nil {
		return out, err
	}
	stage := StageOf(machine, ledger.Stage)
	prizes := filterLegalPrizes(stage.Prizes, tx)
	prize, err := PickWeightedPrize(prizes)
	if err != nil {
		return out, err
	}

	ledger.DrawsAvailable--
	payload, _ := json.Marshal(map[string]any{
		"id":        prize.ID,
		"kind":      prize.Kind,
		"label":     prize.Label,
		"cents":     prize.Cents,
		"dimension": prize.Dimension,
		"delta":     prize.Delta,
		"ttl_days":  prize.TTLDays,
		"days":      prize.Days,
		"plan_id":   prize.PlanID,
		"plan_days": prize.PlanDays,
	})
	draw := models.DonateDomainDraw{
		LedgerID:    ledger.ID,
		UserID:      userID,
		Stage:       ledger.Stage,
		PrizeID:     prize.ID,
		PrizeKind:   prize.Kind,
		PayloadJSON: string(payload),
		Granted:     prize.Kind != models.DonatePrizeEmpty,
	}
	if err := tx.Create(&draw).Error; err != nil {
		return out, err
	}
	if err := grantPrize(tx, &ledger, draw, prize); err != nil {
		return out, err
	}
	if err := tx.Save(&ledger).Error; err != nil {
		return out, err
	}
	out.Draw = draw
	out.Prize = prize
	out.Ledger = ledger
	out.Granted = draw.Granted
	return out, nil
}

func grantPrize(tx *gorm.DB, ledger *models.DonateDomainLedger, draw models.DonateDomainDraw, prize PrizeSpec) error {
	now := time.Now()
	switch prize.Kind {
	case models.DonatePrizeEmpty:
		return nil
	case models.DonatePrizeBalance:
		ref := fmt.Sprintf("donate-draw-%d", draw.ID)
		if len(ref) > 64 {
			ref = ref[:64]
		}
		return tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&models.CreditLedger{
			UserID:     ledger.UserID,
			DeltaCents: prize.Cents,
			Reason:     models.CreditReasonDonateReward,
			RefID:      ref,
		}).Error
	case models.DonatePrizeQuotaDelta:
		var expires *time.Time
		if prize.TTLDays > 0 {
			at := now.AddDate(0, 0, prize.TTLDays)
			expires = &at
		}
		return tx.Create(&models.DonateRewardGrant{
			UserID:    ledger.UserID,
			DrawID:    draw.ID,
			Kind:      models.DonateRewardKindQuotaDelta,
			Dimension: prize.Dimension,
			Delta:     prize.Delta,
			ExpiresAt: expires,
		}).Error
	case models.DonatePrizePlan:
		planID := prize.PlanID
		var expires *time.Time
		if prize.PlanDays > 0 {
			at := now.AddDate(0, 0, prize.PlanDays)
			expires = &at
		}
		return tx.Create(&models.DonateRewardGrant{
			UserID:    ledger.UserID,
			DrawID:    draw.ID,
			Kind:      models.DonateRewardKindPlan,
			PlanID:    &planID,
			PlanDays:  prize.PlanDays,
			ExpiresAt: expires,
		}).Error
	case models.DonatePrizeRedraw:
		ledger.DrawsAvailable++
		return tx.Create(&models.DonateRewardGrant{
			UserID: ledger.UserID,
			DrawID: draw.ID,
			Kind:   models.DonateRewardKindMeta,
			Delta:  1,
		}).Error
	case models.DonatePrizeGrowthBoost:
		days := prize.Days
		if days < 0 {
			days = 0
		}
		ledger.GrowthDays += days
		settings, err := LoadSettings(tx)
		if err == nil {
			if machine, merr := ParseMachine(settings.MachineJSON); merr == nil {
				ledger.Stage = PromoteStage(ledger.Stage, ledger.GrowthDays, machine)
			}
		}
		return tx.Create(&models.DonateRewardGrant{
			UserID: ledger.UserID,
			DrawID: draw.ID,
			Kind:   models.DonateRewardKindMeta,
			Delta:  int64(days),
		}).Error
	default:
		return ErrIllegalPrizeKind
	}
}
