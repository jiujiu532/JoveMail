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
	session := db.Session(&gorm.Session{NewDB: true})
	afterCond, afterArg := sitecal.TimestampAfterExpr(session, "expires_at", time.Now())
	var extra int64
	err := session.Model(&models.UserAddonGrant{}).
		Where("user_id = ? AND dimension = ? AND "+afterCond, userID, string(quota.DimStorageBytes), afterArg).
		Select("COALESCE(SUM(extra), 0)").
		Scan(&extra).Error
	if err != nil || extra < 0 {
		return 0
	}
	return extra
}

// Void 把码标为作废。已 void 仍成功（幂等）。不收回已兑权益。
func Void(db *gorm.DB, id uint) (*models.CDK, error) {
	if db == nil || id == 0 {
		return nil, gorm.ErrRecordNotFound
	}
	session := db.Session(&gorm.Session{NewDB: true})
	var row models.CDK
	if err := session.First(&row, "id = ?", id).Error; err != nil {
		return nil, err
	}
	if row.Status != models.CDKStatusVoid {
		if err := db.Session(&gorm.Session{NewDB: true}).Model(&row).Update("status", models.CDKStatusVoid).Error; err != nil {
			return nil, err
		}
		row.Status = models.CDKStatusVoid
	}
	return &row, nil
}
