package quota

import (
	"time"

	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/sitecal"

	"gorm.io/gorm"
)

// CallAllowance 用同一时点计算套餐日月两项。预占不进入已用量和钱包结算。
func CallAllowance(tx *gorm.DB, user *models.User, now time.Time, pendingDay, pendingMonth int64) (*ErrQuotaExhausted, error) {
	return CallAllowanceWithCalendar(tx, nil, user, now, pendingDay, pendingMonth)
}

// CallAllowanceWithCalendar 使用显式站点业务日历计算套餐日月两项余量。
func CallAllowanceWithCalendar(tx *gorm.DB, cal *localday.Calendar, user *models.User, now time.Time, pendingDay, pendingMonth int64) (*ErrQuotaExhausted, error) {
	resolved, err := resolveCalendar(tx, cal)
	if err != nil {
		return nil, err
	}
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
		used, err := usedFor(tx, resolved, ctx, q.dim, now)
		if err != nil {
			return nil, err
		}
		if q.pending >= limit-used {
			return &ErrQuotaExhausted{Dimension: q.dim, Used: used, Limit: limit, ResetAt: resetAtFor(resolved, q.dim, now)}, nil
		}
	}
	return nil, nil
}

// CommitCall 仅结算已领取的预占。入场时点决定所在日月，晚完成的旧请求不能倒拨新桶。
// 钱包支付的请求只增加账号实际总调用量和 Key 用量，不再增加套餐计数。
func CommitCall(tx *gorm.DB, userID, keyID uint, plan bool, at time.Time) error {
	return CommitCallWithCalendar(tx, nil, userID, keyID, plan, at)
}

// CommitCallWithCalendar 使用显式站点业务日历和跨方言精确 UTC 时间比较单调结算预占：
//   - 在 SQLite 混存 +08:00/+00:00/-05:00 等不同偏移时间戳时，严防跨日/跨月保护被字典序击穿；
//   - 修复 month_key IS NULL / ” 缺口，同时保证上月迟到结算绝不冲掉或污染新月/新日桶。
func CommitCallWithCalendar(tx *gorm.DB, cal *localday.Calendar, userID, keyID uint, plan bool, at time.Time) error {
	resolved, err := resolveCalendar(tx, cal)
	if err != nil {
		return err
	}
	start, end := resolved.DayBounds(at)
	atUTC := at.UTC()
	tsCol := sitecal.TimestampColumnExpr(tx, "last_used_at")
	startArg := sitecal.TimestampArg(tx, start)
	endArg := sitecal.TimestampArg(tx, end)
	atArg := sitecal.TimestampArg(tx, atUTC)

	increments := func() map[string]any {
		return map[string]any{
			"used_today":   gorm.Expr("CASE WHEN last_used_at IS NULL OR "+tsCol+" < ? THEN 1 WHEN "+tsCol+" < ? THEN used_today + 1 ELSE used_today END", startArg, endArg),
			"total_used":   gorm.Expr("total_used + 1"),
			"last_used_at": gorm.Expr("CASE WHEN last_used_at IS NULL OR "+tsCol+" < ? THEN ? ELSE last_used_at END", atArg, atUTC),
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
		month := resolved.MonthKey(at)
		account["month_used"] = gorm.Expr("CASE WHEN month_key IS NULL OR month_key = '' OR month_key < ? THEN 1 WHEN month_key = ? THEN month_used + 1 ELSE month_used END", month, month)
		account["month_key"] = gorm.Expr("CASE WHEN month_key IS NULL OR month_key = '' OR month_key < ? THEN ? ELSE month_key END", month, month)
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
