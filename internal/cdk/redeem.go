package cdk

import (
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/billing"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/sitecal"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// Redeem 按当前时刻兑入兑换码。
func Redeem(db *gorm.DB, userID uint, plain string) (*models.CDKRedemption, error) {
	return RedeemAt(db, userID, plain, time.Now())
}

// RedeemAt 在统一采样时刻与固定锁序下原子兑入兑换码：
// 1. 先锁账号 users（quota.BilledUser）；
// 2. 写入唯一兑换流水 cdk_redemptions；
// 3. 条件递增 cdks.redeem_count（跨方言精确比较 expires_at）；
// 4. 发放权益（套餐码严格按冻结 CDKIssueSpec 经 quota.GrantEntitlement 落库）。
func RedeemAt(db *gorm.DB, userID uint, plain string, now time.Time) (*models.CDKRedemption, error) {
	if db == nil || userID == 0 {
		return nil, ErrInvalid
	}
	if now.IsZero() {
		now = time.Now()
	}
	nowUTC := now.UTC()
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
		// 第一步：统一按 users 优先加锁，避免与 billing/quota/domainpool 产生反向锁序死锁。
		if _, err := quota.BilledUser(tx, userID); err != nil {
			return err
		}
		redemption = models.CDKRedemption{
			CDKID:      row.ID,
			UserID:     userID,
			CodePrefix: row.CodePrefix,
			CodeType:   row.CodeType,
			CreatedAt:  nowUTC,
		}
		createRes := tx.Session(&gorm.Session{NewDB: true}).Clauses(clause.OnConflict{
			Columns:   []clause.Column{{Name: "cdk_id"}, {Name: "user_id"}},
			DoNothing: true,
		}).Create(&redemption)
		if createRes.Error != nil {
			if isUniqueConflict(createRes.Error) {
				return ErrAlreadyRedeemed
			}
			return createRes.Error
		}
		if createRes.RowsAffected == 0 {
			return ErrAlreadyRedeemed
		}
		session := tx.Session(&gorm.Session{NewDB: true})
		afterCond, afterArg := sitecal.TimestampAfterExpr(session, "expires_at", nowUTC)
		result := session.Model(&models.CDK{}).
			Where("id = ? AND status = ?", row.ID, models.CDKStatusActive).
			Where("expires_at IS NULL OR "+afterCond, afterArg).
			Where("redeem_count < max_uses").
			Update("redeem_count", gorm.Expr("redeem_count + 1"))
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return classifyFailedIncrement(tx, row.ID, nowUTC)
		}
		return applyGrant(tx, userID, row, redemption.ID, nowUTC)
	})
	if err != nil {
		return nil, err
	}
	return &redemption, nil
}

func lookupByPlain(db *gorm.DB, plain string) (models.CDK, error) {
	prefix := codePrefixOf(plain)
	var row models.CDK
	err := db.Session(&gorm.Session{NewDB: true}).Where("code_prefix = ?", prefix).First(&row).Error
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
	if err := tx.Session(&gorm.Session{NewDB: true}).First(&fresh, "id = ?", cdkID).Error; err != nil {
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

func applyGrant(tx *gorm.DB, userID uint, row models.CDK, redemptionID uint, now time.Time) error {
	switch row.CodeType {
	case models.CDKTypeBalance:
		return applyBalance(tx, userID, row, now)
	case models.CDKTypePlan:
		return applyPlanGrant(tx, userID, row, redemptionID, now)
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

func applyPlanGrant(tx *gorm.DB, userID uint, row models.CDK, redemptionID uint, now time.Time) error {
	if redemptionID == 0 || row.IssueSpecID == nil || *row.IssueSpecID == 0 || row.BenefitID == nil || *row.BenefitID == 0 {
		return fmt.Errorf("%w: cdk %d missing frozen issue_spec_id or benefit_id", quota.ErrEntitlementIntegrity, row.ID)
	}
	var spec models.CDKIssueSpec
	if err := tx.Session(&gorm.Session{NewDB: true}).First(&spec, "id = ?", *row.IssueSpecID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return fmt.Errorf("%w: cdk issue spec %d not found", quota.ErrEntitlementIntegrity, *row.IssueSpecID)
		}
		return err
	}
	if spec.BenefitID != *row.BenefitID {
		return fmt.Errorf("%w: cdk %d benefit_id %d mismatches issue spec %d benefit_id %d", quota.ErrEntitlementIntegrity, row.ID, *row.BenefitID, spec.ID, spec.BenefitID)
	}
	_, err := quota.GrantEntitlement(tx, nil, quota.GrantRequest{
		UserID:         userID,
		PlanID:         spec.PlanID,
		BenefitID:      spec.BenefitID,
		SourceKind:     models.EntitlementSourceCDKRedemption,
		SourceID:       strconv.FormatUint(uint64(redemptionID), 10),
		TermKind:       spec.TermKind,
		DurationDays:   spec.DurationDays,
		DurationPolicy: spec.DurationPolicy,
		GrantedAt:      now,
	})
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
	return tx.Session(&gorm.Session{NewDB: true}).Create(&models.UserAddonGrant{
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
