package jobs

import (
	"fmt"
	"time"

	"jovemail/internal/domainpool"
	"jovemail/internal/localday"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

const donateGrowthMaxCatchUpDays = 7

// RunDonateGrowth 按本地日历日记成长天、升阶并发抽奖次数。
// 封禁用户不停止已在池域的计天；单次最多补 7 天。
func RunDonateGrowth(db *gorm.DB, now time.Time) error {
	if db == nil {
		return nil
	}
	if !db.Migrator().HasTable(&models.DonateDomainLedger{}) {
		return nil
	}
	settings, err := domainpool.LoadSettings(db)
	if err != nil {
		return err
	}
	machine, err := domainpool.ParseMachine(settings.MachineJSON)
	if err != nil {
		return err
	}
	today := localday.StartOf(now)

	var ledgers []models.DonateDomainLedger
	if err := db.Where("status = ?", models.DonateLedgerActive).Find(&ledgers).Error; err != nil {
		return err
	}
	for _, ledger := range ledgers {
		if err := accountLedgerGrowth(db, ledger, machine, today); err != nil {
			return fmt.Errorf("donate growth ledger %d: %w", ledger.ID, err)
		}
	}
	return nil
}

func accountLedgerGrowth(db *gorm.DB, ledger models.DonateDomainLedger, machine domainpool.MachineConfig, today time.Time) error {
	eligibleDay := localday.StartOf(ledger.EligibleFrom)
	if today.Before(eligibleDay) {
		return nil
	}
	start := eligibleDay
	if ledger.LastAccountedDay != "" {
		if parsed, err := time.ParseInLocation("2006-01-02", ledger.LastAccountedDay, time.Local); err == nil {
			next := localday.StartOf(parsed).AddDate(0, 0, 1)
			if next.After(start) {
				start = next
			}
		}
	}
	if !start.Before(today) && start.After(today) {
		return nil
	}
	added := 0
	cursor := start
	lastKey := ledger.LastAccountedDay
	draws := ledger.DrawsAvailable
	growth := ledger.GrowthDays
	stage := ledger.Stage
	for !cursor.After(today) && added < donateGrowthMaxCatchUpDays {
		key := cursor.Format("2006-01-02")
		if key <= lastKey {
			cursor = cursor.AddDate(0, 0, 1)
			continue
		}
		growth++
		added++
		lastKey = key
		stageCfg := domainpool.StageOf(machine, stage)
		if stageCfg.DrawEveryDays > 0 && growth%stageCfg.DrawEveryDays == 0 {
			draws++
		}
		stage = domainpool.PromoteStage(stage, growth, machine)
		cursor = cursor.AddDate(0, 0, 1)
	}
	if added == 0 {
		return nil
	}
	return db.Model(&models.DonateDomainLedger{}).Where("id = ? AND status = ?", ledger.ID, models.DonateLedgerActive).
		Updates(map[string]interface{}{
			"growth_days":        growth,
			"last_accounted_day": lastKey,
			"draws_available":    draws,
			"stage":              stage,
		}).Error
}
