package cdk

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/billing"
	"jovemail/internal/models"
	"jovemail/internal/quota"

	"gorm.io/gorm"
)

// Redeem 按 design §6 顺序兑入：先流水、再条件 +1、最后落账。禁止改 users.plan_id。
func Redeem(db *gorm.DB, userID uint, plain string) (*models.CDKRedemption, error) {
	if db == nil || userID == 0 {
		return nil, ErrInvalid
	}
	plain = strings.TrimSpace(plain)
	if plain == "" || !strings.HasPrefix(plain, CodePrefix) {
		return nil, ErrInvalid
	}
	row, err := lookupByPlain(db, plain)
	if err != nil {
		return nil, err
	}
	var redemption models.CDKRedemption
	err = db.Transaction(func(tx *gorm.DB) error {
		redemption = models.CDKRedemption{
			CDKID:      row.ID,
			UserID:     userID,
			CodePrefix: row.CodePrefix,
			CodeType:   row.CodeType,
		}
		if err := tx.Create(&redemption).Error; err != nil {
			if isUniqueConflict(err) {
				return ErrAlreadyRedeemed
			}
			return err
		}
		now := time.Now()
		result := tx.Model(&models.CDK{}).
			Where("id = ? AND status = ?", row.ID, models.CDKStatusActive).
			Where("expires_at IS NULL OR expires_at > ?", now).
			Where("redeem_count < max_uses").
			Update("redeem_count", gorm.Expr("redeem_count + 1"))
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return classifyFailedIncrement(tx, row.ID, now)
		}
		return applyGrant(tx, userID, row, now)
	})
	if err != nil {
		return nil, err
	}
	return &redemption, nil
}

func lookupByPlain(db *gorm.DB, plain string) (models.CDK, error) {
	prefix := codePrefixOf(plain)
	var row models.CDK
	err := db.Where("code_prefix = ?", prefix).First(&row).Error
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return models.CDK{}, ErrInvalid
		}
		return models.CDK{}, err
	}
	if !auth.VerifySecret(row.CodeHash, plain) {
		return models.CDK{}, ErrInvalid
	}
	return row, nil
}

func classifyFailedIncrement(tx *gorm.DB, cdkID uint, now time.Time) error {
	var fresh models.CDK
	if err := tx.First(&fresh, "id = ?", cdkID).Error; err != nil {
		return ErrInvalid
	}
	if fresh.Status != models.CDKStatusActive {
		return ErrInvalid
	}
	if fresh.ExpiresAt != nil && !fresh.ExpiresAt.After(now) {
		return ErrInvalid
	}
	if fresh.RedeemCount >= fresh.MaxUses {
		return ErrFullyRedeemed
	}
	return ErrInvalid
}

func applyGrant(tx *gorm.DB, userID uint, row models.CDK, now time.Time) error {
	switch row.CodeType {
	case models.CDKTypeBalance:
		return applyBalance(tx, userID, row, now)
	case models.CDKTypePlan:
		return applyPlanGrant(tx, userID, row, now)
	case models.CDKTypeAddon:
		return applyAddonGrant(tx, userID, row, now)
	default:
		return fmt.Errorf("cdk: unknown type")
	}
}

func applyBalance(tx *gorm.DB, userID uint, row models.CDK, now time.Time) error {
	var payload balancePayload
	if err := json.Unmarshal([]byte(row.PayloadJSON), &payload); err != nil || payload.Cents < 1 {
		return fmt.Errorf("cdk: invalid stored balance payload")
	}
	return billing.CreditCDK(tx, userID, row.ID, payload.Cents, now)
}

func applyPlanGrant(tx *gorm.DB, userID uint, row models.CDK, now time.Time) error {
	var payload planPayload
	if err := json.Unmarshal([]byte(row.PayloadJSON), &payload); err != nil || payload.PlanID == 0 || payload.DurationDays < 0 {
		return fmt.Errorf("cdk: invalid stored plan payload")
	}
	_, err := quota.ExtendMembership(tx, userID, payload.PlanID, payload.DurationDays, &row.ID, now)
	return err
}

func applyAddonGrant(tx *gorm.DB, userID uint, row models.CDK, now time.Time) error {
	var payload addonPayload
	if err := json.Unmarshal([]byte(row.PayloadJSON), &payload); err != nil {
		return fmt.Errorf("cdk: invalid stored addon payload")
	}
	if !quota.IsValid(quota.Dimension(payload.Dimension)) || payload.Extra < 1 || payload.DeadlineHours < 1 {
		return fmt.Errorf("cdk: invalid stored addon payload")
	}
	expiresAt := now.Add(time.Duration(payload.DeadlineHours) * time.Hour)
	return tx.Create(&models.UserAddonGrant{
		UserID:    userID,
		Dimension: payload.Dimension,
		Extra:     payload.Extra,
		ExpiresAt: expiresAt,
		CDKID:     &row.ID,
	}).Error
}

func isUniqueConflict(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, gorm.ErrDuplicatedKey) {
		return true
	}
	text := strings.ToLower(err.Error())
	return strings.Contains(text, "unique") || strings.Contains(text, "duplicate")
}
