package jobs

import (
	"time"

	"gorm.io/gorm"
	"jovemail/internal/domainpool"
	"jovemail/internal/models"
)

// 只处理到期的资格和待发奖励。自然成长由供给时间区间决定，重跑不增发。
func RunDonateGrowth(db *gorm.DB, now time.Time) error {
	if db == nil || !db.Migrator().HasTable(&models.DonateDomainLedger{}) {
		return nil
	}
	return domainpool.ProcessDue(db, now)
}
