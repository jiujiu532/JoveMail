package billing

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/quota"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

// sealedTestOpener 是测试用 SecretOpener：无论密文是什么都返回固定明文 key。
type sealedTestOpener struct{}

func (sealedTestOpener) Open(string) (string, error) { return "test-epay-key", nil }

func openTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	database, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "billing-core.db")), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := database.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() {
		_ = sqlDB.Close()
	})
	if err := database.AutoMigrate(
		&models.User{}, &models.Plan{}, &models.Order{}, &models.CreditLedger{}, &models.SystemBillingSettings{},
		&models.UserPlanGrant{}, &models.WalletOperation{}, &models.WalletDeliverySettlement{}, &models.APICallHold{},
		&models.PlanBenefitVersion{}, &models.CDKIssueSpec{}, &models.RootAssignment{},
		&models.MembershipGrant{}, &models.MembershipSchedule{}, &models.MembershipRevocation{},
		&models.SiteCalendar{},
	); err != nil {
		t.Fatal(err)
	}
	return database
}

func seedUser(t *testing.T, database *gorm.DB, email string) models.User {
	t.Helper()
	user := models.User{
		Email:        email,
		PasswordHash: "hash",
		Role:         models.UserRoleUser,
		Enabled:      true,
	}
	if err := database.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	return user
}

func seedPlan(t *testing.T, database *gorm.DB, code string, monthly int64, active bool) models.Plan {
	t.Helper()
	plan := models.Plan{
		Code:              code,
		Name:              strings.ToUpper(code[:1]) + code[1:],
		IsActive:          active,
		PriceMonthlyCents: monthly,
		QuotaJSON:         `{"mailboxes_total":10}`,
	}
	if err := database.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := quota.CreateInitialPlanBenefitVersion(database, &plan, 0, time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	return plan
}

func seedOrder(t *testing.T, database *gorm.DB, userID, planID uint, status string) models.Order {
	t.Helper()
	var plan models.Plan
	if err := database.First(&plan, "id = ?", planID).Error; err != nil {
		t.Fatal(err)
	}
	order := models.Order{
		Kind:                  "plan",
		OrderNo:               fmt.Sprintf("JMTEST%d%d", planID, time.Now().UnixNano()),
		UserID:                userID,
		PlanID:                planID,
		BenefitID:             plan.CurrentBenefitID,
		ConfirmedDurationDays: DurationDays(models.OrderDurationMonthly),
		DurationPolicy:        models.DurationPolicyCalendarDays,
		SaleConfigRev:         plan.ConfigRev,
		DisplayLabelAtSale:    OrderSubject(plan, models.OrderDurationMonthly),
		Duration:              models.OrderDurationMonthly,
		AmountCents:           990,
		Status:                status,
		Provider:              models.PaymentProviderEpay,
		ExpireAt:              time.Now().Add(30 * time.Minute),
	}
	if status == models.OrderStatusManualReview {
		order.Provider = models.PaymentProviderManual
	}
	if err := database.Create(&order).Error; err != nil {
		t.Fatal(err)
	}
	return order
}

func TestQuoteAppliesDurationDiscounts(t *testing.T) {
	plan := models.Plan{PriceMonthlyCents: 990}
	cases := []struct {
		duration string
		want     int64
	}{
		{models.OrderDurationMonthly, 990},
		{models.OrderDurationQuarterly, 2673}, // 990*3*0.9 = 2673 整
		{models.OrderDurationYearly, 8316},    // 990*12*0.7 = 8316 整
	}
	for _, tc := range cases {
		got, err := Quote(plan, tc.duration)
		if err != nil {
			t.Fatalf("Quote %s: %v", tc.duration, err)
		}
		if got != tc.want {
			t.Fatalf("Quote(%s) = %d, want %d", tc.duration, got, tc.want)
		}
	}

	// 四舍五入：333*3*0.9 = 899.1 -> 899；333*12*0.7 = 2797.2 -> 2797。
	rounding := models.Plan{PriceMonthlyCents: 333}
	if got, _ := Quote(rounding, models.OrderDurationQuarterly); got != 899 {
		t.Fatalf("quarterly rounding = %d, want 899", got)
	}
	if got, _ := Quote(rounding, models.OrderDurationYearly); got != 2797 {
		t.Fatalf("yearly rounding = %d, want 2797", got)
	}

	// 管理端单独设置的季/年价列优先于折扣推导（与定价页展示口径一致）。
	custom := models.Plan{PriceMonthlyCents: 990, PriceQuarterlyCents: 2500, PriceYearlyCents: 7900}
	if got, _ := Quote(custom, models.OrderDurationQuarterly); got != 2500 {
		t.Fatalf("custom quarterly = %d, want 2500", got)
	}
	if got, _ := Quote(custom, models.OrderDurationYearly); got != 7900 {
		t.Fatalf("custom yearly = %d, want 7900", got)
	}
	// 月价不可购买（0）时季/年价不单独生效，保持 0。
	if got, _ := Quote(models.Plan{PriceQuarterlyCents: 2500}, models.OrderDurationQuarterly); got != 0 {
		t.Fatalf("unpurchasable monthly with custom quarterly = %d, want 0", got)
	}

	if _, err := Quote(plan, "weekly"); err == nil {
		t.Fatal("expected error for unknown duration")
	}
	free := models.Plan{PriceMonthlyCents: 0}
	if got, err := Quote(free, models.OrderDurationMonthly); err != nil || got != 0 {
		t.Fatalf("free plan quote = %d err=%v, want 0/nil", got, err)
	}
}

func TestFulfillOrderIsIdempotentAndAssignsPlan(t *testing.T) {
	database := openTestDB(t)
	user := seedUser(t, database, "fulfill@example.test")
	plan := seedPlan(t, database, "plus", 990, true)
	order := seedOrder(t, database, user.ID, plan.ID, models.OrderStatusPending)

	fulfilled, status, err := FulfillOrder(database, order.OrderNo, "EXT-1")
	if err != nil || status != FulfillNew {
		t.Fatalf("first fulfill status=%v err=%v", status, err)
	}
	if fulfilled.Status != models.OrderStatusPaid || fulfilled.ProviderTradeNo != "EXT-1" {
		t.Fatalf("order = %+v", fulfilled)
	}
	if fulfilled.PaidAt == nil {
		t.Fatal("paid_at should be set")
	}

	var fresh models.User
	if err := database.First(&fresh, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if fresh.PlanID != nil || fresh.PlanExpiresAt != nil {
		t.Fatalf("legacy users.plan_id/plan_expires_at must not be written: %v / %v", fresh.PlanID, fresh.PlanExpiresAt)
	}
	activePlan, expiresAt, err := quota.MembershipAt(database, &fresh, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if activePlan == nil || activePlan.ID != plan.ID {
		t.Fatalf("membership plan = %v, want %d", activePlan, plan.ID)
	}
	if expiresAt == nil || time.Until(*expiresAt) < 29*24*time.Hour {
		t.Fatalf("membership expires_at = %v, want ~+30d", expiresAt)
	}
	var grantCount int64
	if err := database.Model(&models.MembershipGrant{}).Where("user_id = ? AND source_kind = ?", user.ID, models.EntitlementSourceOrder).Count(&grantCount).Error; err != nil || grantCount != 1 {
		t.Fatalf("membership_grants = %d err=%v, want 1", grantCount, err)
	}

	var ledgerCount int64
	if err := database.Model(&models.CreditLedger{}).
		Where("user_id = ? AND reason = ? AND ref_id = ?", user.ID, models.CreditReasonOrderPaid, order.OrderNo).
		Count(&ledgerCount).Error; err != nil {
		t.Fatal(err)
	}
	if ledgerCount != 1 {
		t.Fatalf("ledger rows = %d, want 1", ledgerCount)
	}

	// 回调重放：幂等命中，不再入账也不重复写权益。
	_, status, err = FulfillOrder(database, order.OrderNo, "EXT-1")
	if err != nil || status != FulfillAlready {
		t.Fatalf("replay status=%v err=%v, want FulfillAlready/nil", status, err)
	}
	if err := database.Model(&models.CreditLedger{}).
		Where("user_id = ?", user.ID).Count(&ledgerCount).Error; err != nil {
		t.Fatal(err)
	}
	if ledgerCount != 1 {
		t.Fatalf("ledger rows after replay = %d, want 1", ledgerCount)
	}
	if err := database.Model(&models.MembershipGrant{}).Where("user_id = ?", user.ID).Count(&grantCount).Error; err != nil || grantCount != 1 {
		t.Fatalf("membership_grants after replay = %d err=%v, want 1", grantCount, err)
	}
}

func TestFulfillOrderSkipsExpiredOrder(t *testing.T) {
	database := openTestDB(t)
	user := seedUser(t, database, "expired@example.test")
	plan := seedPlan(t, database, "plus", 990, true)
	order := seedOrder(t, database, user.ID, plan.ID, models.OrderStatusExpired)
	// 迟到回调宽限窗口（24h）之外：拒绝履约。
	if err := database.Model(&models.Order{}).Where("id = ?", order.ID).
		Update("expire_at", time.Now().Add(-30*time.Hour)).Error; err != nil {
		t.Fatal(err)
	}

	_, status, err := FulfillOrder(database, order.OrderNo, "EXT-2")
	if err != nil {
		t.Fatal(err)
	}
	if status != FulfillSkipped {
		t.Fatalf("status = %v, want FulfillSkipped", status)
	}
	var fresh models.User
	if err := database.First(&fresh, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	activePlan, _, err := quota.MembershipAt(database, &fresh, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if activePlan != nil {
		t.Fatalf("expired order must not assign plan, got plan %d", activePlan.ID)
	}
	var grantCount int64
	if err := database.Model(&models.MembershipGrant{}).Where("user_id = ?", user.ID).Count(&grantCount).Error; err != nil || grantCount != 0 {
		t.Fatalf("expired order created grants = %d err=%v", grantCount, err)
	}
	var reloaded models.Order
	if err := database.First(&reloaded, "order_no = ?", order.OrderNo).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.Status != models.OrderStatusExpired {
		t.Fatalf("order status = %s, want untouched expired", reloaded.Status)
	}
}

func TestFulfillOrderRevivesExpiredWithinGrace(t *testing.T) {
	database := openTestDB(t)
	user := seedUser(t, database, "late@example.test")
	plan := seedPlan(t, database, "plus", 990, true)

	// 29h 前过期：仍在 24h 宽限窗口内，验签+金额一致的回调照常履约。
	order := seedOrder(t, database, user.ID, plan.ID, models.OrderStatusExpired)
	if err := database.Model(&models.Order{}).Where("id = ?", order.ID).
		Update("expire_at", time.Now().Add(-29*time.Hour)).Error; err != nil {
		t.Fatal(err)
	}
	fulfilled, status, err := FulfillOrder(database, order.OrderNo, "EXT-LATE")
	if err != nil || status != FulfillNew {
		t.Fatalf("grace fulfill status=%v err=%v, want FulfillNew", status, err)
	}
	if fulfilled.Status != models.OrderStatusPaid || fulfilled.PaidAt == nil {
		t.Fatalf("order = %+v, want paid", fulfilled)
	}
	var buyer models.User
	if err := database.First(&buyer, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	activePlan, _, err := quota.MembershipAt(database, &buyer, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if activePlan == nil || activePlan.ID != plan.ID {
		t.Fatalf("buyer membership plan = %v, want %d", activePlan, plan.ID)
	}
	var ledgerCount int64
	if err := database.Model(&models.CreditLedger{}).
		Where("user_id = ? AND ref_id = ?", user.ID, order.OrderNo).
		Count(&ledgerCount).Error; err != nil {
		t.Fatal(err)
	}
	if ledgerCount != 1 {
		t.Fatalf("ledger rows = %d, want 1", ledgerCount)
	}

	// 复活后重放回调：幂等命中，不再入账。
	_, status, err = FulfillOrder(database, order.OrderNo, "EXT-LATE")
	if err != nil || status != FulfillAlready {
		t.Fatalf("replay status=%v err=%v, want FulfillAlready", status, err)
	}
}

func TestAssignUserPlanClearsLegacyDailyLimit(t *testing.T) {
	database := openTestDB(t)
	user := seedUser(t, database, "legacy-limit@example.test")
	if err := database.Model(&models.User{}).Where("id = ?", user.ID).
		Update("daily_limit", 1000).Error; err != nil {
		t.Fatal(err)
	}
	plan := seedPlan(t, database, "plus", 990, true)
	order := seedOrder(t, database, user.ID, plan.ID, models.OrderStatusPending)

	if _, status, err := FulfillOrder(database, order.OrderNo, "EXT-DL"); err != nil || status != FulfillNew {
		t.Fatalf("fulfill status=%v err=%v", status, err)
	}
	var buyer models.User
	if err := database.First(&buyer, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if buyer.DailyLimit != 0 {
		t.Fatalf("daily_limit = %d, want 0 after plan activation", buyer.DailyLimit)
	}

	// TotalLimit 不受开通影响。
	if err := database.Model(&models.User{}).Where("id = ?", user.ID).
		Update("total_limit", 5000).Error; err != nil {
		t.Fatal(err)
	}
	order2 := seedOrder(t, database, user.ID, plan.ID, models.OrderStatusPending)
	if _, status, err := FulfillOrder(database, order2.OrderNo, "EXT-DL2"); err != nil || status != FulfillNew {
		t.Fatalf("second fulfill status=%v err=%v", status, err)
	}
	var again models.User
	if err := database.First(&again, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if again.TotalLimit != 5000 {
		t.Fatalf("total_limit = %d, want untouched 5000", again.TotalLimit)
	}
	if again.DailyLimit != 0 {
		t.Fatalf("daily_limit = %d, want still 0", again.DailyLimit)
	}
}

func TestAssignUserPlanKeepsPermanentOnSamePlanRenewal(t *testing.T) {
	database := openTestDB(t)
	user := seedUser(t, database, "permanent@example.test")
	plan := seedPlan(t, database, "pro", 2990, true)
	now := time.Now().UTC()
	// 永久底座：经统一权益引擎写入 base 通道。
	if err := database.Transaction(func(tx *gorm.DB) error {
		_, err := quota.GrantEntitlement(tx, nil, quota.GrantRequest{
			UserID:         user.ID,
			PlanID:         plan.ID,
			BenefitID:      *plan.CurrentBenefitID,
			SourceKind:     models.EntitlementSourceRootAssignment,
			SourceID:       "perm-pro-1",
			TermKind:       models.EntitlementTermPermanent,
			DurationPolicy: models.DurationPolicyPermanent,
			GrantedAt:      now,
		})
		return err
	}); err != nil {
		t.Fatal(err)
	}

	order := seedOrder(t, database, user.ID, plan.ID, models.OrderStatusPending)
	if _, status, err := FulfillOrderAt(database, order.OrderNo, "EXT-PERM", now); err != nil || status != FulfillNew {
		t.Fatalf("fulfill status=%v err=%v", status, err)
	}
	activePlan, expiresAt, err := quota.MembershipAt(database, &user, now)
	if err != nil {
		t.Fatal(err)
	}
	if expiresAt != nil {
		t.Fatalf("membership expires_at = %v, want nil (permanent preserved)", expiresAt)
	}
	if activePlan == nil || activePlan.ID != plan.ID {
		t.Fatalf("membership plan = %v, want %d", activePlan, plan.ID)
	}

	// 跨档购买高档仍立即生效并在高档到期后回落原永久底座。
	other := seedPlan(t, database, "max", 9990, true)
	orderUpgrade := seedOrder(t, database, user.ID, other.ID, models.OrderStatusPending)
	if _, status, err := FulfillOrderAt(database, orderUpgrade.OrderNo, "EXT-UP", now); err != nil || status != FulfillNew {
		t.Fatalf("upgrade fulfill status=%v err=%v", status, err)
	}
	upgradedPlan, upgradedExp, err := quota.MembershipAt(database, &user, now)
	if err != nil {
		t.Fatal(err)
	}
	if upgradedPlan == nil || upgradedPlan.ID != other.ID {
		t.Fatalf("upgrade plan = %v, want %d", upgradedPlan, other.ID)
	}
	if upgradedExp == nil || upgradedExp.Sub(now) < 29*24*time.Hour {
		t.Fatalf("upgrade expires_at = %v, want ~+30d", upgradedExp)
	}
	fallbackPlan, fallbackExp, err := quota.MembershipAt(database, &user, upgradedExp.Add(time.Second))
	if err != nil {
		t.Fatal(err)
	}
	if fallbackPlan == nil || fallbackPlan.ID != plan.ID || fallbackExp != nil {
		t.Fatalf("fallback after max expiry = plan:%v exp:%v, want permanent pro", fallbackPlan, fallbackExp)
	}
}

func TestCancelPendingOrdersForUserSupersedesOldOnes(t *testing.T) {
	database := openTestDB(t)
	user := seedUser(t, database, "supersede@example.test")
	plan := seedPlan(t, database, "plus", 990, true)

	first := seedOrder(t, database, user.ID, plan.ID, models.OrderStatusPending)
	second := seedOrder(t, database, user.ID, plan.ID, models.OrderStatusPending)
	otherUser := seedUser(t, database, "other@example.test")
	unrelated := seedOrder(t, database, otherUser.ID, plan.ID, models.OrderStatusPending)

	cancelled, err := CancelPendingOrdersForUser(database, user.ID, models.PaymentProviderEpay, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if len(cancelled) != 2 {
		t.Fatalf("cancelled = %v, want 2 order numbers", cancelled)
	}
	var statuses []models.Order
	if err := database.Where("id IN ?", []uint{first.ID, second.ID}).Find(&statuses).Error; err != nil {
		t.Fatal(err)
	}
	for _, order := range statuses {
		if order.Status != models.OrderStatusCancelled {
			t.Fatalf("order %s status = %s, want cancelled", order.OrderNo, order.Status)
		}
	}
	var kept models.Order
	if err := database.First(&kept, "id = ?", unrelated.ID).Error; err != nil {
		t.Fatal(err)
	}
	if kept.Status != models.OrderStatusPending {
		t.Fatalf("other user's order = %s, want untouched pending", kept.Status)
	}
}

func TestDescribeQueryErrorRedactsURL(t *testing.T) {
	inner := errors.New(`dial tcp 1.2.3.4:443: connect: connection refused`)
	wrapped := &url.Error{Op: "Get", URL: "http://pay.example.com/api.php?key=SECRET-KEY&pid=1000", Err: inner}
	if got := DescribeQueryError(wrapped); got != "connect_refused" {
		t.Fatalf("DescribeQueryError = %q, want connect_refused", got)
	}
	timeoutErr := &url.Error{Op: "Get", URL: "http://pay.example.com/api.php?key=SECRET-KEY", Err: os.ErrDeadlineExceeded}
	if got := DescribeQueryError(timeoutErr); got != "timeout" {
		t.Fatalf("DescribeQueryError = %q, want timeout", got)
	}
	plain := errors.New("billing: epay query order http 502")
	if got := DescribeQueryError(plain); got != "error" {
		t.Fatalf("DescribeQueryError = %q, want error", got)
	}
}

func TestFulfillOrderRenewalExtendsUpgradeResets(t *testing.T) {
	database := openTestDB(t)
	user := seedUser(t, database, "renew@example.test")
	plus := seedPlan(t, database, "plus", 990, true)
	pro := seedPlan(t, database, "pro", 2990, true)

	// 同档续期：从现有有效有限段尾部顺延排队。
	now := time.Now().UTC()
	tenDays := int64(10)
	if err := database.Transaction(func(tx *gorm.DB) error {
		_, err := quota.GrantEntitlement(tx, nil, quota.GrantRequest{
			UserID:         user.ID,
			PlanID:         plus.ID,
			BenefitID:      *plus.CurrentBenefitID,
			SourceKind:     models.EntitlementSourceRootAssignment,
			SourceID:       "seed-plus-10d",
			TermKind:       models.EntitlementTermFinite,
			DurationDays:   &tenDays,
			DurationPolicy: models.DurationPolicyCalendarDays,
			GrantedAt:      now,
		})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	_, renewBase, err := quota.MembershipAt(database, &user, now)
	if err != nil || renewBase == nil {
		t.Fatalf("seed membership = %v err=%v", renewBase, err)
	}
	order := seedOrder(t, database, user.ID, plus.ID, models.OrderStatusPending)
	if _, status, err := FulfillOrderAt(database, order.OrderNo, "EXT-3", now); err != nil || status != FulfillNew {
		t.Fatalf("renewal fulfill status=%v err=%v", status, err)
	}
	renewedPlan, renewedExp, err := quota.MembershipAt(database, &user, now)
	if err != nil {
		t.Fatal(err)
	}
	if renewedPlan == nil || renewedPlan.ID != plus.ID {
		t.Fatalf("renewal plan = %v, want %d", renewedPlan, plus.ID)
	}
	wantRenew := renewBase.Add(30 * 24 * time.Hour)
	if renewedExp == nil || renewedExp.Sub(wantRenew).Abs() > 2*time.Hour {
		t.Fatalf("renewal expiry = %v, want ~%v", renewedExp, wantRenew)
	}

	// 升级：从现在起算独立高档周期，不吞并旧档排队时长。
	orderUpgrade := seedOrder(t, database, user.ID, pro.ID, models.OrderStatusPending)
	if _, status, err := FulfillOrderAt(database, orderUpgrade.OrderNo, "EXT-4", now); err != nil || status != FulfillNew {
		t.Fatalf("upgrade fulfill status=%v err=%v", status, err)
	}
	upgradedPlan, upgradedExp, err := quota.MembershipAt(database, &user, now)
	if err != nil {
		t.Fatal(err)
	}
	if upgradedPlan == nil || upgradedPlan.ID != pro.ID {
		t.Fatalf("upgrade plan = %v, want %d", upgradedPlan, pro.ID)
	}
	elapsed := upgradedExp.Sub(now)
	if elapsed < 29*24*time.Hour || elapsed > 31*24*time.Hour {
		t.Fatalf("upgrade expiry delta = %v, want ~30d from now", elapsed)
	}
}

func TestApproveManualOrderFlow(t *testing.T) {
	database := openTestDB(t)
	user := seedUser(t, database, "manual@example.test")
	plan := seedPlan(t, database, "plus", 990, true)
	order := seedOrder(t, database, user.ID, plan.ID, models.OrderStatusManualReview)

	if _, status, err := ApproveManualOrder(database, order.ID, "MANUAL-1"); err != nil || status != FulfillNew {
		t.Fatalf("approve status=%v err=%v", status, err)
	}
	// 重放审批：幂等命中。
	if _, status, err := ApproveManualOrder(database, order.ID, "MANUAL-1"); err != nil || status != FulfillAlready {
		t.Fatalf("replay approve status=%v err=%v", status, err)
	}

	pending := seedOrder(t, database, user.ID, plan.ID, models.OrderStatusPending)
	if _, status, err := ApproveManualOrder(database, pending.ID, "MANUAL-2"); err != nil || status != FulfillSkipped {
		t.Fatalf("approve pending status=%v err=%v, want Skipped/nil", status, err)
	}
	var fresh models.Order
	if err := database.First(&fresh, pending.ID).Error; err != nil {
		t.Fatal(err)
	}
	if fresh.Status != models.OrderStatusPending {
		t.Fatalf("pending order status = %s, want untouched pending", fresh.Status)
	}
}

func TestExpireStalePendingOrders(t *testing.T) {
	database := openTestDB(t)
	user := seedUser(t, database, "expire@example.test")
	plan := seedPlan(t, database, "plus", 990, true)

	stale := seedOrder(t, database, user.ID, plan.ID, models.OrderStatusPending)
	if err := database.Model(&models.Order{}).Where("id = ?", stale.ID).
		Update("expire_at", time.Now().Add(-time.Hour)).Error; err != nil {
		t.Fatal(err)
	}
	fresh := seedOrder(t, database, user.ID, plan.ID, models.OrderStatusPending)
	review := seedOrder(t, database, user.ID, plan.ID, models.OrderStatusManualReview)
	paid := seedOrder(t, database, user.ID, plan.ID, models.OrderStatusPaid)

	expired, err := ExpireStalePendingOrders(database, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if expired != 1 {
		t.Fatalf("expired count = %d, want 1", expired)
	}
	var statuses []string
	if err := database.Model(&models.Order{}).Where("id IN ?", []uint{fresh.ID, review.ID, paid.ID}).
		Order("id ASC").Pluck("status", &statuses).Error; err != nil {
		t.Fatal(err)
	}
	want := []string{models.OrderStatusPending, models.OrderStatusManualReview, models.OrderStatusPaid}
	for i, status := range want {
		if statuses[i] != status {
			t.Fatalf("order %d status = %s, want %s", i, statuses[i], status)
		}
	}
}

func TestEpaySignParamsIsSortedAndStable(t *testing.T) {
	key := "testkey"
	a := SignParams(map[string]string{
		"money": "9.90", "pid": "1000", "out_trade_no": "JM1", "type": "alipay",
		"sign": "ignored", "sign_type": "MD5", "empty": "",
	}, key)
	b := SignParams(map[string]string{
		"type": "alipay", "out_trade_no": "JM1", "pid": "1000", "money": "9.90",
	}, key)
	if a == "" || a != b {
		t.Fatalf("sign mismatch across param order: %q vs %q", a, b)
	}
	if SignParams(map[string]string{"money": "0.01"}, key) == a {
		t.Fatal("different payload produced the same signature")
	}
}

func TestEpayVerifyCallback(t *testing.T) {
	provider := NewEpayProvider("http://pay.example.com", "1000", "testkey", "alipay")
	params := map[string]string{
		"pid":          "1000",
		"type":         "alipay",
		"out_trade_no": "JM1",
		"trade_no":     "EXT-9",
		"trade_status": "TRADE_SUCCESS",
		"money":        "9.90",
	}
	params["sign"] = SignParams(params, "testkey")
	params["sign_type"] = "MD5"

	result, err := provider.VerifyCallback(params)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Paid || result.OrderNo != "JM1" || result.ProviderTradeNo != "EXT-9" || result.AmountCents != 990 {
		t.Fatalf("callback result = %+v", result)
	}

	other := cloneParams(params)
	other["pid"] = "other"
	other["sign"] = SignParams(other, provider.Key)
	if _, err := provider.VerifyCallback(other); err == nil {
		t.Fatal("accepted callback for another merchant")
	}

	// 篡改金额（未重签）→ 验签失败。
	tampered := cloneParams(params)
	tampered["money"] = "0.01"
	if _, err := provider.VerifyCallback(tampered); err == nil {
		t.Fatal("expected signature failure for tampered money")
	}

	// 正确签名但金额与订单不符 → 金额可解析，交由调用方比对。
	retampered := cloneParams(tampered)
	retampered["sign"] = SignParams(retampered, "testkey")
	result, err = provider.VerifyCallback(retampered)
	if err != nil || result.AmountCents != 1 {
		t.Fatalf("retampered result = %+v err=%v, want amount 1", result, err)
	}

	// 非成功态（合法重签后）→ Paid=false。
	closed := cloneParams(params)
	closed["trade_status"] = "TRADE_CLOSED"
	closed["sign"] = SignParams(closed, "testkey")
	if result, err := provider.VerifyCallback(closed); err != nil || result.Paid {
		t.Fatalf("closed trade result = %+v err=%v, want Paid=false", result, err)
	}

	// 篡改 trade_status（未重签）→ 验签失败。
	forgedStatus := cloneParams(closed)
	forgedStatus["trade_status"] = "TRADE_SUCCESS"
	if _, err := provider.VerifyCallback(forgedStatus); err == nil {
		t.Fatal("expected rejection for tampered trade_status")
	}

	// 伪造签名 → 拒绝。
	forged := cloneParams(params)
	forged["sign"] = strings.Repeat("0", 32)
	if _, err := provider.VerifyCallback(forged); err == nil {
		t.Fatal("expected rejection for forged signature")
	}
}

func cloneParams(params map[string]string) map[string]string {
	out := make(map[string]string, len(params))
	for key, value := range params {
		out[key] = value
	}
	return out
}

func TestEpayCreatePaymentURL(t *testing.T) {
	provider := NewEpayProvider("http://pay.example.com/", "1000", "testkey", "alipay")
	order := models.Order{OrderNo: "JMABC", AmountCents: 990}
	initiation, err := provider.CreatePayment(order, PaymentRequest{
		NotifyURL: "http://app.example.com/api/callbacks/payments/epay",
		ReturnURL: "http://app.example.com/#/billing",
		Subject:   "JoveMail Plus (monthly)",
	})
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := url.Parse(initiation.PayURL)
	if err != nil {
		t.Fatal(err)
	}
	if parsed.Scheme+"://"+parsed.Host+parsed.Path != "http://pay.example.com/submit.php" {
		t.Fatalf("pay url = %q", initiation.PayURL)
	}
	query := parsed.Query()
	if query.Get("out_trade_no") != "JMABC" || query.Get("money") != "9.90" ||
		query.Get("sign_type") != "MD5" || query.Get("sign") == "" || query.Get("type") != "alipay" {
		t.Fatalf("pay url query = %v", query)
	}

	unconfigured := NewEpayProvider("", "", "", "")
	if _, err := unconfigured.CreatePayment(order, PaymentRequest{}); err == nil {
		t.Fatal("expected error for unconfigured provider")
	}
}

func TestParseMoneyToCents(t *testing.T) {
	cases := []struct {
		input string
		want  int64
		err   bool
	}{
		{"9.90", 990, false},
		{"0.5", 50, false},
		{"12", 1200, false},
		{"0", 0, false},
		{"92233720368547758.07", 9223372036854775807, false},
		{"92233720368547758.08", 0, true},
		{"9.999", 0, true},
		{"-1.00", 0, true},
		{"", 0, true},
		{"abc", 0, true},
		{"1.2.3", 0, true},
	}
	for _, tc := range cases {
		got, err := ParseMoneyToCents(tc.input)
		if tc.err && err == nil {
			t.Fatalf("ParseMoneyToCents(%q) expected error", tc.input)
		}
		if !tc.err && (err != nil || got != tc.want) {
			t.Fatalf("ParseMoneyToCents(%q) = %d err=%v, want %d", tc.input, got, err, tc.want)
		}
	}
}

func TestReconcileSkipsWhenUnconfigured(t *testing.T) {
	database := openTestDB(t)
	if count, err := ReconcilePendingEpayOrders(database, time.Now(), nil); err != nil || count != 0 {
		t.Fatalf("no-settings reconcile = %d err=%v", count, err)
	}
	if err := database.Create(&models.SystemBillingSettings{ID: 1, EpayGatewayURL: "http://pay.example.com", EpayPID: "1000"}).Error; err != nil {
		t.Fatal(err)
	}
	if count, err := ReconcilePendingEpayOrders(database, time.Now(), nil); err != nil || count != 0 {
		t.Fatalf("unconfigured reconcile = %d err=%v", count, err)
	}
}

// TestReconcileMissingMoneySkipsFulfillment 断言 F8：网关报 TRADE_SUCCESS 但
// 未回传金额（money 空串）时，对账不履约——订单保持 pending 转人工。
func TestReconcileMissingMoneySkipsFulfillment(t *testing.T) {
	var gatewayURL string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.RawQuery, "act=order") {
			_, _ = w.Write([]byte(`{"code":0,"status":"TRADE_SUCCESS","trade_no":"EXT-MONEY-1","money":""}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer server.Close()
	gatewayURL = server.URL

	database := openTestDB(t)
	user := seedUser(t, database, "money-missing@example.test")
	plan := seedPlan(t, database, "plus", 990, true)
	order := seedOrder(t, database, user.ID, plan.ID, models.OrderStatusPending)
	if err := database.Model(&models.Order{}).Where("id = ?", order.ID).
		Updates(map[string]interface{}{
			"created_at": time.Now().Add(-10 * time.Minute),
			"expire_at":  time.Now().Add(20 * time.Minute),
		}).Error; err != nil {
		t.Fatal(err)
	}
	if err := database.Create(&models.SystemBillingSettings{
		ID:             1,
		EpayGatewayURL: gatewayURL,
		EpayPID:        "1000",
		EpayKey:        "sealed-test-key",
		EpayChannel:    models.EpayChannelAlipay,
	}).Error; err != nil {
		t.Fatal(err)
	}

	reconciled, err := ReconcilePendingEpayOrders(database, time.Now(), sealedTestOpener{})
	if err != nil {
		t.Fatal(err)
	}
	if reconciled != 0 {
		t.Fatalf("reconciled = %d, want 0 when gateway money is missing", reconciled)
	}
	var fresh models.Order
	if err := database.First(&fresh, "order_no = ?", order.OrderNo).Error; err != nil {
		t.Fatal(err)
	}
	if fresh.Status != models.OrderStatusPending {
		t.Fatalf("order status = %s, want untouched pending", fresh.Status)
	}
	var ledgerCount int64
	if err := database.Model(&models.CreditLedger{}).Where("user_id = ?", user.ID).
		Count(&ledgerCount).Error; err != nil {
		t.Fatal(err)
	}
	if ledgerCount != 0 {
		t.Fatalf("ledger rows = %d, want 0 (no fulfillment without money)", ledgerCount)
	}
}

func TestNewOrderNoIsUniqueAndPrefixed(t *testing.T) {
	database := openTestDB(t)
	first, err := NewOrderNo(database)
	if err != nil {
		t.Fatal(err)
	}
	second, err := NewOrderNo(database)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(first, "JM") || !strings.HasPrefix(second, "JM") {
		t.Fatalf("order numbers missing prefix: %q %q", first, second)
	}
	if first == second {
		t.Fatalf("duplicate order numbers: %q", first)
	}
}
