package cdk

import (
	"time"

	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/sitecal"

	"gorm.io/gorm"
)

// SumUnexpiredStorageExtra 汇总未到期 storage_bytes 加油包。负值当 0。
func SumUnexpiredStorageExtra(db *gorm.DB, userID uint) int64 {
	if db == nil || userID == 0 {
		return 0
	}
	afterCond, afterArg := sitecal.TimestampAfterExpr(db, "expires_at", time.Now())
	var extra int64
	err := db.Model(&models.UserAddonGrant{}).
		Where("user_id = ? AND dimension = ? AND "+afterCond, userID, string(quota.DimStorageBytes), afterArg).
		Select("COALESCE(SUM(extra), 0)").
		Scan(&extra).Error
	if err != nil || extra < 0 {
		return 0
	}
	return extra
}

// LoadUnexpiredPlanGrants 给 quota.effectiveQuotaMap 堆叠用。
func LoadUnexpiredPlanGrants(db *gorm.DB, userID uint, now time.Time) ([]models.UserPlanGrant, error) {
	if db == nil || userID == 0 {
		return nil, nil
	}
	afterCond, afterArg := sitecal.TimestampAfterExpr(db, "expires_at", now)
	var grants []models.UserPlanGrant
	err := db.Where("user_id = ? AND (expires_at IS NULL OR "+afterCond+")", userID, afterArg).
		Find(&grants).Error
	return grants, err
}

// LoadUnexpiredAddonGrants 给 quota.effectiveQuotaMap 堆叠用。
func LoadUnexpiredAddonGrants(db *gorm.DB, userID uint, now time.Time) ([]models.UserAddonGrant, error) {
	if db == nil || userID == 0 {
		return nil, nil
	}
	afterCond, afterArg := sitecal.TimestampAfterExpr(db, "expires_at", now)
	var grants []models.UserAddonGrant
	err := db.Where("user_id = ? AND "+afterCond, userID, afterArg).
		Find(&grants).Error
	return grants, err
}

// Void 把码标为作废。已 void 仍成功（幂等）。不收回已兑权益。
func Void(db *gorm.DB, id uint) (*models.CDK, error) {
	if db == nil || id == 0 {
		return nil, gorm.ErrRecordNotFound
	}
	var row models.CDK
	if err := db.First(&row, "id = ?", id).Error; err != nil {
		return nil, err
	}
	if row.Status != models.CDKStatusVoid {
		if err := db.Model(&row).Update("status", models.CDKStatusVoid).Error; err != nil {
			return nil, err
		}
		row.Status = models.CDKStatusVoid
	}
	return &row, nil
}
