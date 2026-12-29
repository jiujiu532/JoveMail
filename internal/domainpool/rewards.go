package domainpool

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"jovemail/internal/billing"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/sitecal"
)

var validDrawRequestID = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$`)

// 只认完整、同时生效的奖池。任何外部权益写入失败都回滚抽数和结果。
type DrawResult struct {
	DrawID  uint      `json:"draw_id"`
	Prize   PrizeSpec `json:"prize"`
	Granted bool      `json:"granted"`
	Summary
}

func DrawOnce(tx *gorm.DB, userID uint, now time.Time) (DrawResult, error) {
	return DrawOnceWithRequest(tx, userID, "", now)
}

// DrawOnceWithRequest 支持可选 requestID 的幂等抽奖，并在单事务内按当时生效奖池与套餐权益版本锁定落库。
func DrawOnceWithRequest(tx *gorm.DB, userID uint, requestID string, now time.Time) (DrawResult, error) {
	return drawOnce(tx, userID, requestID, now, PickWeightedPrize)
}

func drawOnce(tx *gorm.DB, userID uint, requestID string, now time.Time, pick func([]PrizeSpec) (PrizeSpec, error)) (DrawResult, error) {
	var result DrawResult
	var reqPtr *string
	if requestID != "" {
		if !validDrawRequestID.MatchString(requestID) {
			return result, ErrInvalidRequestID
		}
		r := requestID
		reqPtr = &r
	}
	if now.IsZero() {
		now = time.Now()
	}
	nowUTC := now.UTC()

	// 第一步必须先锁 users（quota.BilledUser），再锁 donate_accounts，杜绝反向锁序死锁。
	if _, err := quota.BilledUser(tx, userID); err != nil {
		return result, err
	}
	a, err := lockAccount(tx, userID)
	if err != nil {
		return result, err
	}

	// 同用户同 request_id 严格幂等回放：不扣抽数、不重抽、不受后续奖池变更影响。
	if reqPtr != nil {
		var existing models.DonateDomainDraw
		res := tx.Session(&gorm.Session{NewDB: true}).
			Where("user_id = ? AND request_id = ?", userID, *reqPtr).
			Limit(1).
			Find(&existing)
		if res.Error != nil {
			return result, res.Error
		}
		if res.RowsAffected > 0 {
			var prize PrizeSpec
			if err := json.Unmarshal([]byte(existing.PayloadJSON), &prize); err != nil {
				return result, err
			}
			s, err := LoadSettings(tx)
			if err != nil {
				return result, err
			}
			m, err := ParseMachine(s.MachineJSON)
			if err != nil {
				return result, err
			}
			return DrawResult{
				DrawID:  existing.ID,
				Prize:   prize,
				Granted: existing.Granted,
				Summary: accountSummary(a, m, now),
			}, nil
		}
	}

	if a.DrawsAvailable < 1 {
		return result, ErrDrawUnavailable
	}
	s, err := LoadSettings(tx)
	if err != nil {
		return result, err
	}
	m, err := ParseMachine(s.MachineJSON)
	if err != nil {
		return result, err
	}
	if err := validatePool(m.Prizes, tx); err != nil {
		return result, err
	}
	p, err := pick(m.Prizes)
	if err != nil {
		return result, err
	}

	var (
		lockedPlanID    *uint
		lockedBenefitID *uint
		durationDays    int64
	)
	if p.Kind == models.DonatePrizePlan {
		var plan models.Plan
		qPlan := tx.Session(&gorm.Session{NewDB: true})
		if sitecal.IsPostgres(qPlan) {
			qPlan = qPlan.Clauses(clause.Locking{Strength: "SHARE"})
		}
		if err := qPlan.First(&plan, "id = ?", p.PlanID).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return result, ErrIllegalPrize
			}
			return result, err
		}
		if !plan.IsActive || plan.Code == models.PlanCodeFree || plan.CurrentBenefitID == nil || *plan.CurrentBenefitID == 0 {
			return result, ErrIllegalPrize
		}
		benefit, err := quota.LoadPlanBenefitVersion(tx, plan.ID, *plan.CurrentBenefitID)
		if err != nil {
			return result, err
		}
		pid := plan.ID
		bid := benefit.ID
		lockedPlanID = &pid
		lockedBenefitID = &bid
		durationDays = p.PlanDays
	}

	payload, err := json.Marshal(p)
	if err != nil {
		return result, err
	}
	draw := models.DonateDomainDraw{
		UserID:       userID,
		RequestID:    reqPtr,
		PoolRevision: s.Revision,
		Stage:        m.LevelAt(growth(a, now)).Name,
		PrizeID:      p.ID,
		PrizeKind:    p.Kind,
		PlanID:       lockedPlanID,
		BenefitID:    lockedBenefitID,
		DurationDays: durationDays,
		Granted:      p.Kind != models.DonatePrizeEmpty,
		PayloadJSON:  string(payload),
		CreatedAt:    nowUTC,
	}
	res := tx.Session(&gorm.Session{NewDB: true}).Model(&a).Where("draws_available > 0").UpdateColumn("draws_available", gorm.Expr("draws_available - 1"))
	if res.Error != nil {
		return result, res.Error
	}
	if res.RowsAffected != 1 {
		return result, ErrDrawUnavailable
	}
	a.DrawsAvailable--
	if err := tx.Session(&gorm.Session{NewDB: true}).Create(&draw).Error; err != nil {
		return result, err
	}
	switch p.Kind {
	case models.DonatePrizeRedraw:
		if err := addDraws(tx, userID, 1); err != nil {
			return result, err
		}
		a.DrawsAvailable++
	case models.DonatePrizeGrowthBoost:
		if growth(a, now) > math.MaxInt64-p.Days {
			return result, ErrIllegalPrize
		}
		a.BonusDays += p.Days
		if err := tx.Session(&gorm.Session{NewDB: true}).Model(&a).UpdateColumn("bonus_days", a.BonusDays).Error; err != nil {
			return result, err
		}
	case models.DonatePrizeBalance, models.DonatePrizeAPICalls:
		fresh, err := billing.GrantRewardWithBenefit(tx, userID, fmt.Sprintf("donate-draw-%d", draw.ID), p.Cents, p.APICalls, 0, 0, 0, "", "", nowUTC)
		if !fresh && err == nil {
			return result, errors.New("donation draw already posted without settlement")
		}
		if err != nil {
			return result, err
		}
	case models.DonatePrizePlan:
		fresh, err := billing.GrantRewardWithBenefit(
			tx,
			userID,
			fmt.Sprintf("donate-draw-%d", draw.ID),
			0,
			0,
			*lockedPlanID,
			*lockedBenefitID,
			p.PlanDays,
			models.EntitlementSourceDonationDraw,
			strconv.FormatUint(uint64(draw.ID), 10),
			nowUTC,
		)
		if !fresh && err == nil {
			return result, errors.New("donation draw already posted without settlement")
		}
		if err != nil {
			return result, err
		}
	}
	return DrawResult{DrawID: draw.ID, Prize: p, Granted: draw.Granted, Summary: accountSummary(a, m, now)}, nil
}

// 单独提交满期资格，入账异常时仍能据此判定提前撤回、阻止重复发奖。
func settle(tx *gorm.DB, id uint, now time.Time, issue bool) error {
	var l models.DonateDomainLedger
	q := tx.Session(&gorm.Session{NewDB: true})
	if sitecal.IsPostgres(q) {
		q = q.Clauses(clause.Locking{Strength: "UPDATE"})
	}
	if err := q.First(&l, id).Error; err != nil {
		return err
	}
	if l.GrantedAt != nil {
		return nil
	}
	if !issue {
		if l.QualifiedAt != nil {
			return nil
		}
		qualify(&l, now)
		if l.QualifiedAt == nil {
			return nil
		}
		return tx.Session(&gorm.Session{NewDB: true}).Model(&l).Update("qualified_at", *l.QualifiedAt).Error
	}
	// 任务取时后，退出或巡检可能已提交了较晚才取得的资格。锁内也要复核本轮截止时间。
	if l.QualifiedAt == nil || l.QualifiedAt.After(now) || !l.RewardEligible || (l.Status == models.DonateLedgerActive && l.SuspendedAt != nil && !l.QualifiedAt.Before(*l.SuspendedAt)) {
		return nil
	}
	if l.RewardCents != 0 || l.RewardAPICalls != 0 {
		fresh, err := billing.GrantRewardWithBenefit(tx, l.UserID, fmt.Sprintf("donate-base-%d", l.ID), l.RewardCents, l.RewardAPICalls, 0, 0, 0, "", "", now)
		if err != nil {
			return err
		}
		if !fresh {
			return errors.New("donation award already posted without settlement")
		}
	}
	if err := addDraws(tx, l.UserID, l.RewardDraws); err != nil {
		return err
	}
	return tx.Session(&gorm.Session{NewDB: true}).Model(&l).Update("granted_at", now).Error
}

// 按主键向后读取到期项，失败项留到下一轮，不能让后续合格记录饥饿。
func ProcessDue(db *gorm.DB, now time.Time) error {
	var cursor uint
	var firstErr error
	for {
		var rows []models.DonateDomainLedger
		err := db.Session(&gorm.Session{NewDB: true}).Select("id,user_id,reward_cents,reward_api_calls").Where("id > ? AND granted_at IS NULL", cursor).
			Where("(status = ? AND paused_at IS NULL AND qualified_at IS NULL AND eligible_from <= ?) OR (qualified_at <= ? AND reward_eligible = ? AND (status <> ? OR suspended_at IS NULL OR qualified_at < suspended_at))", models.DonateLedgerActive, now, now, true, models.DonateLedgerActive).
			Order("id").Limit(100).Find(&rows).Error
		if err != nil {
			return err
		}
		if len(rows) == 0 {
			return firstErr
		}
		for _, row := range rows {
			cursor = row.ID
			err := db.Transaction(func(tx *gorm.DB) error {
				a, err := lockAccount(tx, row.UserID)
				if err != nil {
					return err
				}
				if err := settle(tx, row.ID, now, false); err != nil {
					return err
				}
				// 入池或恢复时已安排起点。作业取时可能早于最近的供给变更，不能回拨时钟。
				if a.GrowingSince != nil {
					return nil
				}
				return refreshSupply(tx, a, now)
			})
			if err == nil {
				err = db.Transaction(func(tx *gorm.DB) error {
					// 阶段 2 若涉及余额/次包入账，必须先锁 users 再锁 donate_accounts，避免反向死锁。
					if row.RewardCents != 0 || row.RewardAPICalls != 0 {
						if _, err := quota.BilledUser(tx, row.UserID); err != nil {
							return err
						}
					}
					if _, err := lockAccount(tx, row.UserID); err != nil {
						return err
					}
					return settle(tx, row.ID, now, true)
				})
			}
			if err != nil && firstErr == nil {
				firstErr = fmt.Errorf("donation ledger %d: %w", row.ID, err)
			}
		}
	}
}
