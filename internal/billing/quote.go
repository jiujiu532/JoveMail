package billing

import (
	"errors"
	"fmt"
	"math"

	"jovemail/internal/models"

	"gorm.io/gorm"
)

const (
	// 时长折扣（design §9）合并为单一分数系数（int64 分四舍五入，避免浮点误差）：
	// 季 = 月价 ×3 ×0.9 = 月价 ×27/10；年 = 月价 ×12 ×0.7 = 月价 ×84/10。
	quarterlyTenths = 27
	yearlyTenths    = 84
)

// Quote 服务端算价：checkout 请求只带 plan_id + duration，金额一律由服务端推导。
// 月价是可购买锚点（0 = 不可购买）；季/年价未单独设置（0）时按月价 × 折扣推导，
// 与管理端/定价页对季年价列的展示口径一致。
func Quote(plan models.Plan, duration string) (int64, error) {
	if plan.PriceMonthlyCents < 0 || plan.PriceMonthlyCents > (math.MaxInt64-5)/yearlyTenths {
		return 0, ErrInvalidAmount
	}
	switch duration {
	case models.OrderDurationMonthly:
		return plan.PriceMonthlyCents, nil
	case models.OrderDurationQuarterly:
		if plan.PriceQuarterlyCents > 0 && plan.PriceMonthlyCents > 0 {
			return plan.PriceQuarterlyCents, nil
		}
		return roundHalfUpTenths(plan.PriceMonthlyCents, quarterlyTenths), nil
	case models.OrderDurationYearly:
		if plan.PriceYearlyCents > 0 && plan.PriceMonthlyCents > 0 {
			return plan.PriceYearlyCents, nil
		}
		return roundHalfUpTenths(plan.PriceMonthlyCents, yearlyTenths), nil
	default:
		return 0, ErrUnknownDuration
	}
}

// roundHalfUpTenths 计算 base × tenths/10 并四舍五入到整分。
func roundHalfUpTenths(base int64, tenths int64) int64 {
	if base <= 0 {
		return 0
	}
	return (base*tenths + 5) / 10
}

// DurationDays 返回购买周期对应的有效天数；0 表示永久。
func DurationDays(duration string) int64 {
	switch duration {
	case models.OrderDurationMonthly:
		return 30
	case models.OrderDurationQuarterly:
		return 90
	case models.OrderDurationYearly:
		return 365
	default:
		return 0
	}
}

func IsValidDuration(duration string) bool {
	switch duration {
	case models.OrderDurationMonthly, models.OrderDurationQuarterly, models.OrderDurationYearly:
		return true
	default:
		return false
	}
}

// OrderSubject 生成支付商品标题。
func OrderSubject(plan models.Plan, duration string) string {
	return fmt.Sprintf("JoveMail %s (%s)", plan.Name, duration)
}

// NewOrderNo 生成并通过订单表唯一索引校验的订单号。
func NewOrderNo(database *gorm.DB) (string, error) {
	if database == nil {
		return "", errors.New("billing: database handle is nil")
	}
	for attempt := 0; attempt < 5; attempt++ {
		candidate, err := generateOrderNo()
		if err != nil {
			return "", err
		}
		var count int64
		if err := database.Session(&gorm.Session{NewDB: true}).Model(&models.Order{}).Where("order_no = ?", candidate).Count(&count).Error; err != nil {
			return "", err
		}
		if count == 0 {
			return candidate, nil
		}
	}
	return "", errors.New("billing: could not generate a unique order number")
}

// OrderNoPrefix 常量导出供测试与前端文案对齐。
const OrderNoPrefix = "JM"
