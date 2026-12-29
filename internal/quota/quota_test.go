package quota

import (
	"errors"
	"path/filepath"
	"testing"
	"time"

	"jovemail/internal/models"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func openQuotaTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "quota.db")), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		// Windows 下必须显式断开连接，否则 TempDir 清理会撞文件锁。
		if err := sqlDB.Close(); err != nil {
			t.Fatal(err)
		}
	})
	if err := db.AutoMigrate(
		&models.User{},
		&models.Plan{},
		&models.PlanBenefitVersion{},
		&models.UserQuotaOverride{},
		&models.SystemQuotaSettings{},
		&models.Mailbox{},
		&models.Domain{},
		&models.APIKey{},
		&models.ShareLink{},
		&models.WebhookEndpoint{},
		&models.WebhookDelivery{},
		&models.RemoteConnection{},
		&models.Message{},
		&models.UserPlanGrant{},
		&models.UserAddonGrant{},
		&models.DonateRewardGrant{},
		&models.RemotePoolAssignment{},
		&models.RootAssignment{},
		&models.MembershipGrant{},
		&models.MembershipSchedule{},
		&models.MembershipRevocation{},
	); err != nil {
		t.Fatal(err)
	}
	return db
}

func quotaUser(t *testing.T, db *gorm.DB, mutate func(*models.User)) models.User {
	t.Helper()
	user := models.User{Email: "quota-user@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if mutate != nil {
		mutate(&user)
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	return user
}

func seedPlan(t *testing.T, db *gorm.DB, code string, quotaJSON string) models.Plan {
	t.Helper()
	return seedPlanWithTier(t, db, code, 0, quotaJSON)
}

func seedPlanWithTier(t *testing.T, db *gorm.DB, code string, tier int, quotaJSON string) models.Plan {
	t.Helper()
	plan := models.Plan{Code: code, Name: code, Tier: tier, IsActive: true, QuotaJSON: quotaJSON}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := CreateInitialPlanBenefitVersion(db, &plan, 0, time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	return plan
}

func grantTestEntitlement(
	t *testing.T,
	db *gorm.DB,
	userID uint,
	plan models.Plan,
	sourceKind, sourceID string,
	termKind string,
	days *int64,
	seconds *int64,
	at time.Time,
) GrantResult {
	t.Helper()
	if plan.CurrentBenefitID == nil || *plan.CurrentBenefitID == 0 {
		t.Fatalf("plan %s missing current_benefit_id", plan.Code)
	}
	policy := models.DurationPolicyPermanent
	if termKind == models.EntitlementTermFinite {
		if days != nil {
			policy = models.DurationPolicyCalendarDays
		} else {
			policy = models.DurationPolicyAbsoluteSeconds
		}
	}
	res, err := GrantEntitlement(db, nil, GrantRequest{
		UserID:          userID,
		PlanID:          plan.ID,
		BenefitID:       *plan.CurrentBenefitID,
		SourceKind:      sourceKind,
		SourceID:        sourceID,
		TermKind:        termKind,
		DurationDays:    days,
		DurationSeconds: seconds,
		DurationPolicy:  policy,
		GrantedAt:       at,
	})
	if err != nil {
		t.Fatalf("grant entitlement (%s/%s): %v", sourceKind, sourceID, err)
	}
	return res
}

func int64Ptr(v int64) *int64 { return &v }

func effectiveOf(t *testing.T, items []Effective, dim Dimension) Effective {
	t.Helper()
	for _, item := range items {
		if item.Dimension == dim {
			return item
		}
	}
	t.Fatalf("dimension %s missing from resolve result", dim)
	return Effective{}
}

func requireExhausted(t *testing.T, err error, dim Dimension) *ErrQuotaExhausted {
	t.Helper()
	if err == nil {
		t.Fatalf("expected quota exhausted for %s, got nil", dim)
	}
	var exhausted *ErrQuotaExhausted
	if !errors.As(err, &exhausted) {
		t.Fatalf("expected ErrQuotaExhausted for %s, got %v", dim, err)
	}
	if exhausted.Dimension != dim {
		t.Fatalf("exhausted dimension = %s, want %s", exhausted.Dimension, dim)
	}
	return exhausted
}

func TestResolveUsesFreePlanFallback(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"api_call_daily":200,"api_call_monthly":3000,"domain_mailbox_daily":15}`)
	user := quotaUser(t, db, nil)

	items, err := Resolve(db, user.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != len(AllDimensions()) {
		t.Fatalf("resolve returned %d dimensions, want %d", len(items), len(AllDimensions()))
	}
	daily := effectiveOf(t, items, DimAPICallDaily)
	if daily.Limit != 200 || daily.Used != 0 || daily.Remaining != 200 {
		t.Fatalf("api_call_daily = %+v, want limit 200 used 0 remaining 200", daily)
	}
	if daily.ResetAt.IsZero() || !daily.ResetAt.After(time.Now()) {
		t.Fatalf("api_call_daily reset_at = %v, want future local midnight", daily.ResetAt)
	}
	// QuotaJSON 未覆盖的维度为 0=无限，remaining=-1。
	webhooks := effectiveOf(t, items, DimWebhooks)
	if webhooks.Limit != 0 || webhooks.Remaining != -1 || !webhooks.ResetAt.IsZero() {
		t.Fatalf("webhooks = %+v, want unlimited with zero reset", webhooks)
	}
}

func TestResolveUsesAssignedPlanAndOverrideWins(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"api_call_daily":200}`)
	plus := seedPlan(t, db, "plus", `{"api_call_daily":5000,"domain_mailbox_daily":100}`)
	user := quotaUser(t, db, nil)
	grantTestEntitlement(t, db, user.ID, plus, models.EntitlementSourceRootAssignment, "ra-1", models.EntitlementTermFinite, int64Ptr(1), nil, time.Now().UTC())
	if err := db.Create(&models.UserQuotaOverride{UserID: user.ID, Dimension: string(DimAPICallDaily), Limit: 1234}).Error; err != nil {
		t.Fatal(err)
	}

	daily, err := ResolveDimension(db, user.ID, DimAPICallDaily)
	if err != nil {
		t.Fatal(err)
	}
	if daily.Limit != 1234 {
		t.Fatalf("override limit = %d, want 1234 (override wins)", daily.Limit)
	}
	public, err := ResolveDimension(db, user.ID, DimDomainMailboxDaily)
	if err != nil {
		t.Fatal(err)
	}
	if public.Limit != 100 {
		t.Fatalf("domain_mailbox_daily = %d, want 100 from plus plan", public.Limit)
	}
}

func TestResolveFallsBackToFreeWhenPlanExpired(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"api_call_daily":200}`)
	plus := seedPlan(t, db, "plus", `{"api_call_daily":5000}`)
	user := quotaUser(t, db, nil)
	grantTestEntitlement(t, db, user.ID, plus, models.EntitlementSourceOrder, "ord-exp-1", models.EntitlementTermFinite, nil, int64Ptr(3600), time.Now().Add(-2*time.Hour).UTC())

	daily, err := ResolveDimension(db, user.ID, DimAPICallDaily)
	if err != nil {
		t.Fatal(err)
	}
	if daily.Limit != 200 {
		t.Fatalf("expired plan limit = %d, want free plan 200", daily.Limit)
	}
}

func TestResolveIgnoresRetiredPublicCapAndKeepsAPIDailyLimit(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"api_call_daily":5000,"domain_mailbox_daily":50}`)
	if err := db.Create(&models.SystemQuotaSettings{ID: 1, UserDailyPublicMailboxLimit: 3}).Error; err != nil {
		t.Fatal(err)
	}
	user := quotaUser(t, db, func(u *models.User) {
		u.DailyLimit = 300
	})

	public, err := ResolveDimension(db, user.ID, DimDomainMailboxDaily)
	if err != nil {
		t.Fatal(err)
	}
	if public.Limit != 50 {
		t.Fatalf("domain_mailbox_daily = %d, want 50 regardless of old source cap", public.Limit)
	}
	daily, err := ResolveDimension(db, user.ID, DimAPICallDaily)
	if err != nil {
		t.Fatal(err)
	}
	if daily.Limit != 300 {
		t.Fatalf("api_call_daily = %d, want min(plan 5000, legacy 300) = 300", daily.Limit)
	}
}

func TestResolveCountsOwnerRowsAndResetsStaleDayCounters(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"mailboxes_total":10,"domains":1}`)
	yesterday := time.Now().Add(-24 * time.Hour)
	user := quotaUser(t, db, func(u *models.User) {
		u.DomainMailboxToday = 9
		u.DomainMailboxDate = yesterday.Format("2006-01-02")
	})
	domain := models.Domain{Domain: "count.test", Mode: models.DomainModePrivate, OwnerID: &user.ID, Active: true}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.Mailbox{OwnerID: user.ID, Email: "a@count.test", LocalPart: "a", Host: "count.test", DomainID: domain.ID}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.Mailbox{OwnerID: user.ID, Email: "b@count.test", LocalPart: "b", Host: "count.test", DomainID: domain.ID}).Error; err != nil {
		t.Fatal(err)
	}

	items, err := Resolve(db, user.ID)
	if err != nil {
		t.Fatal(err)
	}
	mailboxes := effectiveOf(t, items, DimMailboxesTotal)
	if mailboxes.Used != 2 || mailboxes.Remaining != 8 {
		t.Fatalf("mailboxes_total = %+v, want used 2 remaining 8", mailboxes)
	}
	domains := effectiveOf(t, items, DimDomains)
	if domains.Used != 1 || domains.Remaining != 0 {
		t.Fatalf("domains = %+v, want used 1 remaining 0 (limit 1)", domains)
	}
	public := effectiveOf(t, items, DimDomainMailboxDaily)
	if public.Used != 0 {
		t.Fatalf("domain_mailbox_daily used = %d, want 0 (stale date resets)", public.Used)
	}
}

func TestConsumeAPICallDailyExhaustsAndRejectsAtomically(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"api_call_daily":2,"api_call_monthly":0}`)
	user := quotaUser(t, db, nil)

	for i := 0; i < 2; i++ {
		if err := Consume(db, user.ID, DimAPICallDaily, 1); err != nil {
			t.Fatalf("consume %d: %v", i+1, err)
		}
	}
	err := Consume(db, user.ID, DimAPICallDaily, 1)
	exhausted := requireExhausted(t, err, DimAPICallDaily)
	if exhausted.Used != 2 || exhausted.Limit != 2 {
		t.Fatalf("exhausted = used %d / limit %d, want 2/2", exhausted.Used, exhausted.Limit)
	}
	if exhausted.ResetAt.IsZero() || !exhausted.ResetAt.After(time.Now()) {
		t.Fatalf("reset_at = %v, want future local midnight", exhausted.ResetAt)
	}

	var fresh models.User
	if err := db.First(&fresh, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	// 拒绝路径不得再记账：used_today/total_used/month_used 停在 2。
	if fresh.UsedToday != 2 || fresh.TotalUsed != 2 || fresh.MonthUsed != 2 {
		t.Fatalf("counters = today %d total %d month %d, want all 2", fresh.UsedToday, fresh.TotalUsed, fresh.MonthUsed)
	}
	if fresh.MonthKey != MonthKey(time.Now()) {
		t.Fatalf("month_key = %q, want current month", fresh.MonthKey)
	}
}

func TestConsumeAPICallLegacyTotalLimitStillApplies(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"api_call_daily":0}`)
	user := quotaUser(t, db, func(u *models.User) {
		u.TotalLimit = 3
	})

	for i := 0; i < 3; i++ {
		if err := Consume(db, user.ID, DimAPICallDaily, 1); err != nil {
			t.Fatalf("consume %d: %v", i+1, err)
		}
	}
	requireExhausted(t, Consume(db, user.ID, DimAPICallDaily, 1), DimAPICallTotal)
}

func TestConsumeAPICallMonthlyBucketResetsAcrossMonths(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"api_call_daily":0,"api_call_monthly":2}`)
	user := quotaUser(t, db, nil)

	for i := 0; i < 2; i++ {
		if err := Consume(db, user.ID, DimAPICallDaily, 1); err != nil {
			t.Fatalf("consume %d: %v", i+1, err)
		}
	}
	exhausted := requireExhausted(t, Consume(db, user.ID, DimAPICallDaily, 1), DimAPICallMonthly)
	if !exhausted.ResetAt.After(time.Now()) {
		t.Fatalf("monthly reset_at = %v, want next local month start", exhausted.ResetAt)
	}

	// 模拟跨月：把桶留在上月，下一次消费应重置为 1 而非拒绝。
	lastMonth := time.Now().AddDate(0, -1, 0).Format("2006-01")
	if err := db.Model(&models.User{}).Where("id = ?", user.ID).Updates(map[string]interface{}{
		"month_used": 5,
		"month_key":  lastMonth,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := Consume(db, user.ID, DimAPICallDaily, 1); err != nil {
		t.Fatalf("consume after month roll: %v", err)
	}
	var fresh models.User
	if err := db.First(&fresh, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if fresh.MonthUsed != 1 || fresh.MonthKey != MonthKey(time.Now()) {
		t.Fatalf("month bucket = %d/%s, want 1/%s", fresh.MonthUsed, fresh.MonthKey, MonthKey(time.Now()))
	}
}

func TestConsumeAPICallResetsAcrossLocalMidnight(t *testing.T) {
	orig := time.Local
	defer func() { time.Local = orig }()
	time.Local = time.FixedZone("quota-test-local", 8*3600)

	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"api_call_daily":1}`)
	yesterday := time.Now().Add(-24 * time.Hour)
	user := quotaUser(t, db, func(u *models.User) {
		u.UsedToday = 1
		u.TotalUsed = 1
		u.LastUsedAt = &yesterday
	})

	if err := Consume(db, user.ID, DimAPICallDaily, 1); err != nil {
		t.Fatalf("consume after local midnight should reset: %v", err)
	}
	var fresh models.User
	if err := db.First(&fresh, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if fresh.UsedToday != 1 {
		t.Fatalf("used_today after reset = %d, want 1", fresh.UsedToday)
	}
	if fresh.TotalUsed != 2 {
		t.Fatalf("total_used after reset = %d, want 2 (cumulative)", fresh.TotalUsed)
	}
}

func TestConsumeDomainDailyFirstBatchAndRetiredSourceCap(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"domain_mailbox_daily":2}`)
	if err := db.Create(&models.SystemQuotaSettings{ID: 1, UserDailyPublicMailboxLimit: 1}).Error; err != nil {
		t.Fatal(err)
	}
	user := quotaUser(t, db, func(u *models.User) {
		u.DomainMailboxDate = time.Now().AddDate(0, 0, -1).Format("2006-01-02")
		u.DomainMailboxToday = 1
	})
	if err := Consume(db, user.ID, "public_mailbox_daily", 1); err == nil {
		t.Fatal("retired source quota should reject new charges")
	}
	first := requireExhausted(t, Consume(db, user.ID, DimDomainMailboxDaily, 3), DimDomainMailboxDaily)
	if first.Used != 0 || first.Limit != 2 {
		t.Fatalf("first order after rollover: %+v", first)
	}
	if err := Consume(db, user.ID, DimDomainMailboxDaily, 2); err != nil {
		t.Fatal(err)
	}
	exhausted := requireExhausted(t, Consume(db, user.ID, DimDomainMailboxDaily, 1), DimDomainMailboxDaily)
	if exhausted.Used != 2 || exhausted.Limit != 2 {
		t.Fatalf("exhausted = used %d / limit %d, want 2/2", exhausted.Used, exhausted.Limit)
	}
	var fresh models.User
	if err := db.First(&fresh, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if fresh.DomainMailboxToday != 2 || fresh.PublicMailboxToday != 0 {
		t.Fatalf("daily counters = %d/%d, want 2/0", fresh.DomainMailboxToday, fresh.PublicMailboxToday)
	}
}

func TestConsumeRejectsDisabledUserAndUnknownDimension(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"api_call_daily":10}`)
	user := quotaUser(t, db, func(u *models.User) { u.Enabled = false })

	err := Consume(db, user.ID, DimAPICallDaily, 1)
	var disabled *ErrUserDisabled
	if !errors.As(err, &disabled) {
		t.Fatalf("expected ErrUserDisabled, got %v", err)
	}
	if err := Consume(db, user.ID, DimMailboxesTotal, 1); err == nil {
		t.Fatal("expected non-consumable dimension to be rejected")
	}
}

func TestUsageSnapshotShapeAndUnlimitedSemantics(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"api_call_daily":10,"share_links":0}`)
	user := quotaUser(t, db, nil)

	items, err := UsageSnapshot(db, user.ID)
	if err != nil {
		t.Fatal(err)
	}
	byName := map[string]UsageItem{}
	for _, item := range items {
		byName[item.Name] = item
	}
	daily := byName[string(DimAPICallDaily)]
	if daily.Limit != 10 || daily.Remaining != 10 || daily.ResetAt == nil {
		t.Fatalf("api_call_daily snapshot = %+v, want limit 10 remaining 10 with reset_at", daily)
	}
	share := byName[string(DimShareLinks)]
	if share.Limit != 0 || share.Remaining != -1 || share.ResetAt != nil {
		t.Fatalf("share_links snapshot = %+v, want unlimited with no reset_at", share)
	}
}

func TestResolveShareLinksExcludesRevoked(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"share_links":2}`)
	user := quotaUser(t, db, nil)

	now := time.Now()
	active := models.ShareLink{OwnerID: user.ID, TokenHash: "h1", TokenPrefix: "p1", ResourceType: models.ShareResourceTypeMailbox}
	revoked := models.ShareLink{OwnerID: user.ID, TokenHash: "h2", TokenPrefix: "p2", ResourceType: models.ShareResourceTypeMailbox, RevokedAt: &now}
	for i := range []models.ShareLink{active, revoked} {
		_ = i
	}
	if err := db.Create(&active).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&revoked).Error; err != nil {
		t.Fatal(err)
	}

	share, err := ResolveDimension(db, user.ID, DimShareLinks)
	if err != nil {
		t.Fatal(err)
	}
	if share.Used != 1 || share.Remaining != 1 {
		t.Fatalf("share_links = used %d remaining %d, want 1/1 (revoked excluded)", share.Used, share.Remaining)
	}

	// 吊销后额度释放：active 行现在超限计数不再增长（仅剩 1 行 active）。
	if err := db.Delete(&active).Error; err != nil {
		t.Fatal(err)
	}
	share, err = ResolveDimension(db, user.ID, DimShareLinks)
	if err != nil {
		t.Fatal(err)
	}
	if share.Used != 0 {
		t.Fatalf("share_links used after delete = %d, want 0", share.Used)
	}
}

func TestMonthKeyFormat(t *testing.T) {
	got := MonthKey(time.Date(2026, 9, 20, 23, 59, 0, 0, time.UTC))
	if got != "2026-09" {
		t.Fatalf("MonthKey = %q, want 2026-09", got)
	}
}

// 下架（is_active=false）语义是「停售不停权」：付费指派未过期的用户配额
// 继续按原套餐解析，不静默回落 Free（qa P0 回归）。
func TestResolveHonorsDeactivatedAssignedPlan(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"api_call_daily":200}`)
	plus := seedPlan(t, db, "plus", `{"api_call_daily":5000}`)
	user := quotaUser(t, db, nil)
	grantTestEntitlement(t, db, user.ID, plus, models.EntitlementSourceOrder, "ord-deact-1", models.EntitlementTermFinite, int64Ptr(1), nil, time.Now().UTC())
	if err := db.Model(&models.Plan{}).Where("id = ?", plus.ID).Update("is_active", false).Error; err != nil {
		t.Fatal(err)
	}

	daily, err := ResolveDimension(db, user.ID, DimAPICallDaily)
	if err != nil {
		t.Fatal(err)
	}
	if daily.Limit != 5000 {
		t.Fatalf("deactivated plan limit = %d, want 5000 (deactivation must not strip paying users)", daily.Limit)
	}
}

func TestPaidPlanGrantDoesNotMaxWithFree(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"api_call_daily":200,"mailboxes_total":2,"webhooks":0}`)
	pro := seedPlan(t, db, models.PlanCodePro, `{"api_call_daily":5000,"mailboxes_total":10,"webhooks":5}`)
	user := quotaUser(t, db, nil)
	grantTestEntitlement(t, db, user.ID, pro, models.EntitlementSourceCDKRedemption, "cdk-1", models.EntitlementTermFinite, int64Ptr(1), nil, time.Now().UTC())

	daily, err := ResolveDimension(db, user.ID, DimAPICallDaily)
	if err != nil {
		t.Fatal(err)
	}
	if daily.Limit != 5000 {
		t.Fatalf("api_call_daily = %d, want 5000 from pro grant (free must not join max)", daily.Limit)
	}
	boxes, err := ResolveDimension(db, user.ID, DimMailboxesTotal)
	if err != nil {
		t.Fatal(err)
	}
	if boxes.Limit != 10 {
		t.Fatalf("mailboxes_total = %d, want 10 from pro grant", boxes.Limit)
	}
}

func TestAddonSkippedOnUnlimitedDimension(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"webhooks":0,"mailboxes_total":4}`)
	user := quotaUser(t, db, nil)
	if err := db.Create(&models.UserAddonGrant{
		UserID:    user.ID,
		Dimension: string(DimWebhooks),
		Extra:     3,
		ExpiresAt: time.Now().Add(time.Hour),
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.UserAddonGrant{
		UserID:    user.ID,
		Dimension: string(DimMailboxesTotal),
		Extra:     2,
		ExpiresAt: time.Now().Add(time.Hour),
	}).Error; err != nil {
		t.Fatal(err)
	}

	webhooks, err := ResolveDimension(db, user.ID, DimWebhooks)
	if err != nil {
		t.Fatal(err)
	}
	if webhooks.Limit != 0 || webhooks.Remaining != -1 {
		t.Fatalf("webhooks = %+v, want unlimited (addon must not apply on 0)", webhooks)
	}
	boxes, err := ResolveDimension(db, user.ID, DimMailboxesTotal)
	if err != nil {
		t.Fatal(err)
	}
	if boxes.Limit != 6 {
		t.Fatalf("mailboxes_total = %d, want 4+2 addon", boxes.Limit)
	}
}

func TestOverrideCoversPlanAndAddon(t *testing.T) {
	db := openQuotaTestDB(t)
	plus := seedPlan(t, db, models.PlanCodePlus, `{"mailboxes_total":10}`)
	seedPlan(t, db, models.PlanCodeFree, `{"mailboxes_total":2}`)
	user := quotaUser(t, db, nil)
	grantTestEntitlement(t, db, user.ID, plus, models.EntitlementSourceOrder, "ord-ov-1", models.EntitlementTermFinite, int64Ptr(1), nil, time.Now().UTC())
	if err := db.Create(&models.UserAddonGrant{
		UserID:    user.ID,
		Dimension: string(DimMailboxesTotal),
		Extra:     5,
		ExpiresAt: time.Now().Add(time.Hour),
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.UserQuotaOverride{UserID: user.ID, Dimension: string(DimMailboxesTotal), Limit: 3}).Error; err != nil {
		t.Fatal(err)
	}

	boxes, err := ResolveDimension(db, user.ID, DimMailboxesTotal)
	if err != nil {
		t.Fatal(err)
	}
	if boxes.Limit != 3 {
		t.Fatalf("mailboxes_total = %d, want override 3 covering plan+addon", boxes.Limit)
	}
}

func TestStorageExtraAppliesAfterCap(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"storage_bytes":50}`)
	user := quotaUser(t, db, nil)
	SetStorageAddOn(func(_ *gorm.DB, _ uint) int64 { return 100 })
	t.Cleanup(func() { SetStorageAddOn(nil) })

	storage, err := ResolveDimension(db, user.ID, DimStorageBytes)
	if err != nil {
		t.Fatal(err)
	}
	if storage.Limit != 150 {
		t.Fatalf("storage_bytes = %d, want 50+100 extra after cap", storage.Limit)
	}
}

func TestStorageOverrideDoesNotCoverExtra(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"storage_bytes":50}`)
	user := quotaUser(t, db, nil)
	if err := db.Create(&models.UserQuotaOverride{UserID: user.ID, Dimension: string(DimStorageBytes), Limit: 50}).Error; err != nil {
		t.Fatal(err)
	}
	SetStorageAddOn(func(_ *gorm.DB, _ uint) int64 { return 100 })
	t.Cleanup(func() { SetStorageAddOn(nil) })

	storage, err := ResolveDimension(db, user.ID, DimStorageBytes)
	if err != nil {
		t.Fatal(err)
	}
	if storage.Limit != 150 {
		t.Fatalf("storage_bytes = %d, want override 50 + extra 100", storage.Limit)
	}
}

func TestMailboxesUsedExcludesExpiredAndAddsForfeit(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"mailboxes_total":10,"domains":5}`)
	user := quotaUser(t, db, func(u *models.User) {
		u.QuotaForfeitMailboxes = 3
		u.QuotaForfeitDomains = 2
	})
	domain := models.Domain{Domain: "stack.test", Mode: models.DomainModePrivate, OwnerID: &user.ID, Active: true}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	alive := time.Now().Add(time.Hour)
	dead := time.Now().Add(-time.Hour)
	if err := db.Create(&models.Mailbox{OwnerID: user.ID, Email: "a@stack.test", LocalPart: "a", Host: "stack.test", DomainID: domain.ID}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.Mailbox{OwnerID: user.ID, Email: "b@stack.test", LocalPart: "b", Host: "stack.test", DomainID: domain.ID, ExpiresAt: &alive}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.Mailbox{OwnerID: user.ID, Email: "c@stack.test", LocalPart: "c", Host: "stack.test", DomainID: domain.ID, ExpiresAt: &dead}).Error; err != nil {
		t.Fatal(err)
	}

	boxes, err := ResolveDimension(db, user.ID, DimMailboxesTotal)
	if err != nil {
		t.Fatal(err)
	}
	if boxes.Used != 5 {
		t.Fatalf("mailboxes_total used = %d, want 2 live + 3 forfeit", boxes.Used)
	}
	domains, err := ResolveDimension(db, user.ID, DimDomains)
	if err != nil {
		t.Fatal(err)
	}
	if domains.Used != 3 {
		t.Fatalf("domains used = %d, want 1 live + 2 forfeit", domains.Used)
	}
}

func TestDonatePlanWholeTierAndQuotaDeltaAdd(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"api_call_daily":200,"mailboxes_total":2}`)
	plus := seedPlan(t, db, models.PlanCodePlus, `{"api_call_daily":1000,"mailboxes_total":10}`)
	pro := seedPlan(t, db, models.PlanCodePro, `{"api_call_daily":5000,"mailboxes_total":8}`)
	now := time.Now().UTC()
	expires := now.Add(24 * time.Hour)
	user := quotaUser(t, db, nil)
	grantTestEntitlement(t, db, user.ID, plus, models.EntitlementSourceOrder, "ord-don-1", models.EntitlementTermFinite, int64Ptr(1), nil, now)
	grantTestEntitlement(t, db, user.ID, pro, models.EntitlementSourceDonationDraw, "draw-1", models.EntitlementTermFinite, int64Ptr(1), nil, now)
	if err := db.Create(&models.DonateRewardGrant{
		UserID:    user.ID,
		DrawID:    2,
		Kind:      models.DonateRewardKindQuotaDelta,
		Dimension: string(DimMailboxesTotal),
		Delta:     4,
		ExpiresAt: &expires,
	}).Error; err != nil {
		t.Fatal(err)
	}

	daily, err := ResolveDimension(db, user.ID, DimAPICallDaily)
	if err != nil {
		t.Fatal(err)
	}
	if daily.Limit != 5000 {
		t.Fatalf("api_call_daily = %d, want max(plus 1000, donate pro 5000)", daily.Limit)
	}
	boxes, err := ResolveDimension(db, user.ID, DimMailboxesTotal)
	if err != nil {
		t.Fatal(err)
	}
	if boxes.Limit != 12 {
		t.Fatalf("mailboxes_total = %d, want pro 8 + delta 4 = 12", boxes.Limit)
	}
}
