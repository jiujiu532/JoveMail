package quota

import (
	"time"

	"jovemail/internal/localday"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

// CallAllowance 用同一时点计算套餐日月两项。预占不进入已用量和钱包结算。
func CallAllowance(tx *gorm.DB, user *models.User, now time.Time, pendingDay, pendingMonth int64) (*ErrQuotaExhausted, error) {
	limits, err := effectiveQuotaMap(tx, user, now)
	if err != nil {
		return nil, err
	}
	ctx := &resolutionContext{user: user, quotaMap: limits}
	for _, q := range []struct {
		dim     Dimension
		pending int64
	}{{DimAPICallDaily, pendingDay}, {DimAPICallMonthly, pendingMonth}} {
		limit := dimensionLimit(ctx, q.dim)
		if limit <= 0 {
			continue
		}
		used, err := usedFor(tx, ctx, q.dim, now)
		if err != nil {
			return nil, err
		}
		if q.pending >= limit-used {
			return &ErrQuotaExhausted{Dimension: q.dim, Used: used, Limit: limit, ResetAt: resetAtFor(q.dim, now)}, nil
		}
	}
	return nil, nil
}

// CommitCall 仅结算已领取的预占。入场时点决定所在日月，晚完成的旧请求不能倒拨新桶。
// 钱包支付的请求只增加账号实际总调用量和 Key 用量，不再增加套餐计数。
func CommitCall(tx *gorm.DB, userID, keyID uint, plan bool, at time.Time) error {
	start := localday.StartOf(at)
	end := start.AddDate(0, 0, 1)
	increments := func() map[string]any {
		return map[string]any{
			"used_today":   gorm.Expr("CASE WHEN last_used_at IS NULL OR last_used_at < ? THEN 1 WHEN last_used_at < ? THEN used_today + 1 ELSE used_today END", start, end),
			"total_used":   gorm.Expr("total_used + 1"),
			"last_used_at": gorm.Expr("CASE WHEN last_used_at IS NULL OR last_used_at < ? THEN ? ELSE last_used_at END", at, at),
		}
	}
	res := tx.Model(&models.APIKey{}).Where("id = ? AND owner_id = ?", keyID, userID).UpdateColumns(increments())
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected != 1 {
		return gorm.ErrRecordNotFound
	}
	account := map[string]any{"total_used": gorm.Expr("total_used + 1")}
	if plan {
		account = increments()
		month := MonthKey(at)
		account["month_used"] = gorm.Expr("CASE WHEN month_key < ? THEN 1 WHEN month_key = ? THEN month_used + 1 ELSE month_used END", month, month)
		account["month_key"] = gorm.Expr("CASE WHEN month_key < ? THEN ? ELSE month_key END", month, month)
	}
	res = tx.Model(&models.User{}).Where("id = ?", userID).UpdateColumns(account)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected != 1 {
		return gorm.ErrRecordNotFound
	}
	return nil
}
