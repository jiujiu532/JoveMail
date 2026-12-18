package billing

import (
	"errors"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/quota"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	sourcePlan   = "plan"
	sourceWallet = "wallet"
	sourceAuto   = "auto_exchange"
	sourceRoot   = "root"
)

var ErrCallPending = errors.New("call allowance reserved by an unfinished request")

// ReserveCall 先锁账号和 Key。未结算请求也占额度，但不能单因其他请求在途就提前花钱。
func ReserveCall(db *gorm.DB, userID, keyID uint, path, method string) (models.APICallHold, error) {
	return ReserveCallWithCheck(db, userID, keyID, path, method, nil)
}

// ReserveCallWithCheck 在账号和 Key 锁内复核授权，失败时不创建预占。
// check 只检查并接收本次请求的授权快照，不在锁内执行业务。
func ReserveCallWithCheck(db *gorm.DB, userID, keyID uint, path, method string, check func(models.APIKey) error) (models.APICallHold, error) {
	hold := models.APICallHold{ID: uuid.NewString(), UserID: userID, APIKeyID: keyID, Path: path, Method: method}
	err := db.Transaction(func(tx *gorm.DB) error {
		user, err := quota.BilledUser(tx, userID)
		if err != nil {
			return err
		}
		if !user.Enabled {
			return &quota.ErrUserDisabled{UserID: userID}
		}
		var key models.APIKey
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&key, "id = ? AND owner_id = ?", keyID, userID).Error; err != nil {
			return err
		}
		now := time.Now()
		hold.CreatedAt = now
		if !key.Enabled {
			return auth.ErrAPIKeyDisabled
		}
		if key.ExpiresAt != nil && !key.ExpiresAt.After(now) {
			return auth.ErrAPIKeyExpired
		}
		if check != nil {
			if err := check(key); err != nil {
				return err
			}
		}
		var open []models.APICallHold
		if err := tx.Where("user_id = ?", userID).Find(&open).Error; err != nil {
			return err
		}
		var dayKey, totalKey, dayPlan, monthPlan int64
		for _, p := range open {
			if p.APIKeyID == keyID {
				totalKey++
				if localday.Same(now, p.CreatedAt) {
					dayKey++
				}
			}
			if p.Source == sourcePlan {
				if localday.Same(now, p.CreatedAt) {
					dayPlan++
				}
				if quota.MonthKey(p.CreatedAt) == quota.MonthKey(now) {
					monthPlan++
				}
			}
		}
		if key.LastUsedAt != nil && localday.Same(*key.LastUsedAt, now) {
			dayKey += key.UsedToday
		}
		if key.TotalLimit > 0 && totalKey >= key.TotalLimit-key.TotalUsed {
			return auth.ErrAPITotalQuota
		}
		if key.DailyLimit > 0 && dayKey >= key.DailyLimit {
			return auth.ErrAPIDailyQuota
		}
		hold.Source = sourcePlan
		if quota.IsRoot(user) {
			hold.Source = sourceRoot
		} else {
			if user.TotalLimit > 0 && int64(len(open)) >= user.TotalLimit-user.TotalUsed {
				return &quota.ErrQuotaExhausted{Dimension: quota.DimAPICallTotal, Limit: user.TotalLimit, Used: user.TotalUsed}
			}
			exhausted, err := quota.CallAllowance(tx, user, now, dayPlan, monthPlan)
			if err != nil {
				return err
			}
			if exhausted != nil {
				if exhausted.Used < exhausted.Limit {
					return exhausted
				}
				if !key.AllowAPIWallet {
					return exhausted
				}
				_, b, err := WalletBalances(tx, userID)
				if err != nil {
					return err
				}
				if b.Calls > 0 {
					hold.Source = sourceWallet
				} else {
					if !key.AutoExchange {
						return exhausted
					}
					for _, p := range open {
						if p.Source == sourceWallet || p.Source == sourceAuto {
							return ErrCallPending
						}
					}
					price, err := Pricing(tx)
					if err != nil {
						return err
					}
					if price.APIPackCents <= 0 || price.APIPackCalls <= 0 || price.APIPackCents > b.Cents {
						return exhausted
					}
					day, month, err := ExchangeSpend(tx, userID, keyID, now)
					if err != nil {
						return err
					}
					if price.APIPackCents > key.ExchangeDailyCents-day || price.APIPackCents > key.ExchangeMonthlyCents-month {
						return exhausted
					}
					hold.Source, hold.Cents, hold.Calls = sourceAuto, price.APIPackCents, price.APIPackCalls
				}
			}
		}
		return tx.Create(&hold).Error
	})
	return hold, err
}

type exchangeUsage struct {
	APIKeyID       uint
	Daily, Monthly int64
}

// 自动兑换按请求受理日入账，查询和准入使用相同的本地日、月边界。
func exchangeUsageQuery(db *gorm.DB, userID uint, now time.Time) *gorm.DB {
	day := localday.StartOf(now)
	month := day.AddDate(0, 0, 1-day.Day())
	return db.Model(&models.CreditLedger{}).
		Where("user_id = ? AND reason = ? AND created_at >= ? AND created_at < ?", userID, sourceAuto, month, month.AddDate(0, 1, 0)).
		Select("api_key_id, SUM(CASE WHEN created_at >= ? AND created_at < ? THEN -delta_cents ELSE 0 END) AS daily, SUM(-delta_cents) AS monthly", day, day.AddDate(0, 0, 1)).
		Group("api_key_id")
}

// ExchangeSpend 只统计触发兑换的 Key，手动兑换和余额购箱均不占预算。
func ExchangeSpend(db *gorm.DB, userID, keyID uint, now time.Time) (int64, int64, error) {
	var spend exchangeUsage
	err := exchangeUsageQuery(db, userID, now).Where("api_key_id = ?", keyID).Scan(&spend).Error
	return spend.Daily, spend.Monthly, err
}

// PopulateExchangeUsage 批量填充只读字段，关闭授权不抹去当期已用预算。
func PopulateExchangeUsage(db *gorm.DB, userID uint, keys []models.APIKey, now time.Time) error {
	if len(keys) == 0 {
		return nil
	}
	price, err := Pricing(db)
	if err != nil {
		return err
	}
	var usage []exchangeUsage
	query := exchangeUsageQuery(db, userID, now)
	if len(keys) == 1 {
		query = query.Where("api_key_id = ?", keys[0].ID)
	}
	if err := query.Scan(&usage).Error; err != nil {
		return err
	}
	byKey := make(map[uint]exchangeUsage, len(usage))
	for _, u := range usage {
		byKey[u.APIKeyID] = u
	}
	for i := range keys {
		key := &keys[i]
		u := byKey[key.ID]
		key.ExchangeUsedTodayCents, key.ExchangeUsedMonthCents = u.Daily, u.Monthly
		key.ExchangeBudgetLow = key.AutoExchange && price.APIPackCalls > 0 && price.APIPackCents > 0 &&
			(price.APIPackCents > key.ExchangeDailyCents-u.Daily || price.APIPackCents > key.ExchangeMonthlyCents-u.Monthly)
	}
	return nil
}

// FinishCall 幂等领取预占。未受理时仅释放；已完成时所有计数与实扣在同一事务提交。
func FinishCall(db *gorm.DB, hold models.APICallHold, success bool) error {
	return db.Transaction(func(tx *gorm.DB) error {
		if _, err := quota.BilledUser(tx, hold.UserID); err != nil {
			return err
		}
		var row models.APICallHold
		res := tx.Where("id = ? AND user_id = ? AND api_key_id = ?", hold.ID, hold.UserID, hold.APIKeyID).Limit(1).Find(&row)
		if res.Error != nil || res.RowsAffected == 0 {
			return res.Error
		}
		res = tx.Where("id = ? AND user_id = ? AND api_key_id = ?", row.ID, row.UserID, row.APIKeyID).Delete(&models.APICallHold{})
		if res.Error != nil {
			return res.Error
		}
		// 已经查到的预占必须成功领取。只有上面查无此行才算幂等完成。
		if res.RowsAffected != 1 {
			return ErrCallPending
		}
		if !success {
			return nil
		}
		if row.Source == sourceAuto {
			if err := post(tx, models.CreditLedger{UserID: row.UserID, APIKeyID: row.APIKeyID, Reason: sourceAuto, RefID: row.ID, DeltaCents: -row.Cents, DeltaCalls: row.Calls, CreatedAt: row.CreatedAt}); err != nil {
				return err
			}
		}
		if row.Source == sourceAuto || row.Source == sourceWallet {
			if err := post(tx, models.CreditLedger{UserID: row.UserID, APIKeyID: row.APIKeyID, Reason: "api_call", RefID: row.ID, DeltaCalls: -1, CreatedAt: row.CreatedAt}); err != nil {
				return err
			}
		}
		if err := quota.CommitCall(tx, row.UserID, row.APIKeyID, row.Source == sourcePlan, row.CreatedAt); err != nil {
			return err
		}
		return tx.Create(&models.APIUsageLog{APIKeyID: &row.APIKeyID, UserID: &row.UserID, ChargeSource: row.Source, Path: row.Path, Method: row.Method, CreatedAt: row.CreatedAt}).Error
	})
}
