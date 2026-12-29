package db

import (
	"encoding/json"
	"path/filepath"
	"testing"
	"time"

	"jovemail/internal/billing"
	"jovemail/internal/config"
	"jovemail/internal/models"
	"jovemail/internal/quota"

	"gorm.io/gorm"
)

func openBillingTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	database, err := Open(config.Config{
		DatabaseDriver: "sqlite",
		DatabaseURL:    filepath.Join(t.TempDir(), "billing.db"),
	})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := database.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := sqlDB.Close(); err != nil {
			t.Fatal(err)
		}
	})
	return database
}

func TestBillingMigrationsCreateTables(t *testing.T) {
	database := openBillingTestDB(t)
	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}
	for _, table := range []string{"plans", "user_quota_overrides", "orders", "credit_ledgers"} {
		if !database.Migrator().HasTable(table) {
			t.Fatalf("table %s not found after AutoMigrate", table)
		}
	}
	assertIndex(t, database, "plans", "idx_plans_code")
	assertIndex(t, database, "user_quota_overrides", "idx_uqo_user_dim")
	assertIndex(t, database, "orders", "idx_orders_order_no")
	assertIndex(t, database, "credit_ledgers", "idx_credit_user_reason_ref")
}

func TestEnsureBillingSchemaSeedsFreePlanIdempotently(t *testing.T) {
	database := openBillingTestDB(t)
	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}

	if err := EnsureBillingSchema(database); err != nil {
		t.Fatal(err)
	}
	if err := EnsureBillingSchema(database); err != nil {
		t.Fatal(err)
	}

	var plans []models.Plan
	if err := database.Where("code = ?", models.PlanCodeFree).Find(&plans).Error; err != nil {
		t.Fatal(err)
	}
	if len(plans) != 1 {
		t.Fatalf("free plan rows = %d, want 1 (seed must be idempotent)", len(plans))
	}
	free := plans[0]
	if !free.IsActive {
		t.Fatal("free plan should be active")
	}
	if free.PriceMonthlyCents != 0 || free.PriceQuarterlyCents != 0 || free.PriceYearlyCents != 0 {
		t.Fatalf("free plan prices = %d/%d/%d, want all 0", free.PriceMonthlyCents, free.PriceQuarterlyCents, free.PriceYearlyCents)
	}
	if free.DurationDays != 0 {
		t.Fatalf("free plan duration_days = %d, want 0 (permanent)", free.DurationDays)
	}
	var quota map[string]int64
	if err := json.Unmarshal([]byte(free.QuotaJSON), &quota); err != nil {
		t.Fatalf("free plan quota_json invalid: %v", err)
	}
	want := map[string]int64{
		"mailboxes_total":          10,
		"domain_mailbox_daily":     15,
		"domains":                  1,
		"api_keys":                 2,
		"api_call_daily":           200,
		"api_call_monthly":         3000,
		"webhooks":                 1,
		"share_links":              3,
		"remote_connections":       1,
		"mailbox_retention_days":   7,
		"message_size_mb":          5,
		"webhook_deliveries_daily": 100,
		"storage_bytes":            0,
		"domain_mailbox_batch":     0,
		"domain_rps":               0,
		"advanced_lease_total":     0,
		"advanced_lease_daily":     0,
		"advanced_lease_batch":     0,
		"advanced_rps":             0,
	}
	if len(quota) != len(want) {
		t.Fatalf("free plan quota dimensions = %d (%v), want %d", len(quota), quota, len(want))
	}
	for dimension, limit := range want {
		if got, ok := quota[dimension]; !ok || got != limit {
			t.Fatalf("free plan quota[%s] = %d (present=%v), want %d", dimension, got, ok, limit)
		}
	}
}

func TestEnsureBillingSchemaInsertsPaidPlansWithoutTouchingFree(t *testing.T) {
	database := openBillingTestDB(t)
	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}
	if err := database.Where("code <> ?", models.PlanCodeFree).Delete(&models.Plan{}).Error; err != nil {
		t.Fatal(err)
	}
	customFreeQuota := `{"mailboxes_total":11,"domain_mailbox_daily":15,"domains":1,"api_keys":2,"api_call_daily":200,"api_call_monthly":3000,"webhooks":1,"share_links":3,"remote_connections":1,"mailbox_retention_days":7,"message_size_mb":5,"webhook_deliveries_daily":100,"storage_bytes":0}`
	if err := database.Model(&models.Plan{}).Where("code = ?", models.PlanCodeFree).Update("quota_json", customFreeQuota).Error; err != nil {
		t.Fatal(err)
	}

	if err := EnsureBillingSchema(database); err != nil {
		t.Fatal(err)
	}

	var plans []models.Plan
	if err := database.Order("sort_order ASC, id ASC").Find(&plans).Error; err != nil {
		t.Fatal(err)
	}
	if len(plans) != 4 {
		t.Fatalf("plans = %d, want 4 (free + plus/pro/max)", len(plans))
	}

	var free models.Plan
	if err := database.Where("code = ?", models.PlanCodeFree).First(&free).Error; err != nil {
		t.Fatal(err)
	}
	if free.QuotaJSON != customFreeQuota {
		t.Fatalf("free QuotaJSON overwritten: %s", free.QuotaJSON)
	}

	assertSeededPaidPlan(t, database, models.PlanCodePlus, "Plus", 10, 990, PlusPlanQuotaJSON)
	assertSeededPaidPlan(t, database, models.PlanCodePro, "Pro", 20, 2990, ProPlanQuotaJSON)
	assertSeededPaidPlan(t, database, models.PlanCodeMax, "Max", 30, 9990, MaxPlanQuotaJSON)
}

func TestEnsureBillingSchemaDoesNotOverwriteExistingPlus(t *testing.T) {
	database := openBillingTestDB(t)
	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}
	if err := database.Where("code <> ?", models.PlanCodeFree).Delete(&models.Plan{}).Error; err != nil {
		t.Fatal(err)
	}
	customPlus := models.Plan{
		Code:                models.PlanCodePlus,
		Name:                "Plus Custom",
		SortOrder:           99,
		IsActive:            true,
		PriceMonthlyCents:   1234,
		PriceQuarterlyCents: 3000,
		PriceYearlyCents:    9000,
		QuotaJSON:           `{"mailboxes_total":42}`,
		DurationDays:        15,
	}
	if err := database.Create(&customPlus).Error; err != nil {
		t.Fatal(err)
	}

	if err := EnsureBillingSchema(database); err != nil {
		t.Fatal(err)
	}

	var plus models.Plan
	if err := database.Where("code = ?", models.PlanCodePlus).First(&plus).Error; err != nil {
		t.Fatal(err)
	}
	if plus.Name != "Plus Custom" || plus.SortOrder != 99 || plus.PriceMonthlyCents != 1234 || plus.PriceQuarterlyCents != 3000 || plus.PriceYearlyCents != 9000 || plus.QuotaJSON != `{"mailboxes_total":42}` || plus.DurationDays != 15 {
		t.Fatalf("existing plus overwritten: %+v", plus)
	}
	var plusCount int64
	if err := database.Model(&models.Plan{}).Where("code = ?", models.PlanCodePlus).Count(&plusCount).Error; err != nil {
		t.Fatal(err)
	}
	if plusCount != 1 {
		t.Fatalf("plus rows = %d, want 1", plusCount)
	}
	assertSeededPaidPlan(t, database, models.PlanCodePro, "Pro", 20, 2990, ProPlanQuotaJSON)
	assertSeededPaidPlan(t, database, models.PlanCodeMax, "Max", 30, 9990, MaxPlanQuotaJSON)
}

func assertSeededPaidPlan(t *testing.T, database *gorm.DB, code, name string, sortOrder int, monthly int64, quotaJSON string) {
	t.Helper()
	var plan models.Plan
	if err := database.Where("code = ?", code).First(&plan).Error; err != nil {
		t.Fatalf("plan %s: %v", code, err)
	}
	if plan.Name != name {
		t.Fatalf("%s name = %q, want %q", code, plan.Name, name)
	}
	if plan.SortOrder != sortOrder {
		t.Fatalf("%s sort_order = %d, want %d", code, plan.SortOrder, sortOrder)
	}
	if !plan.IsActive {
		t.Fatalf("%s should be active", code)
	}
	if plan.PriceMonthlyCents != monthly || plan.PriceQuarterlyCents != 0 || plan.PriceYearlyCents != 0 {
		t.Fatalf("%s prices = %d/%d/%d, want %d/0/0", code, plan.PriceMonthlyCents, plan.PriceQuarterlyCents, plan.PriceYearlyCents, monthly)
	}
	if plan.DurationDays != 0 {
		t.Fatalf("%s duration_days = %d, want 0", code, plan.DurationDays)
	}
	if plan.QuotaJSON != quotaJSON {
		t.Fatalf("%s QuotaJSON = %s, want %s", code, plan.QuotaJSON, quotaJSON)
	}
}

func TestPurchaseOverridesExpireAtSameInstantAcrossTimeZones(t *testing.T) {
	db := openBillingTestDB(t)
	if err := AutoMigrate(db); err != nil {
		t.Fatal(err)
	}
	user := models.User{Email: "override-expiry@example.test", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	var free models.Plan
	if err := db.Where("code = ?", models.PlanCodeFree).First(&free).Error; err != nil {
		t.Fatal(err)
	}
	free.QuotaJSON = `{"domain_mailbox_batch":5,"advanced_lease_batch":5}`
	free.DomainFreeMonthly = 10
	if err := db.Model(&free).Updates(map[string]any{
		"quota_json":          free.QuotaJSON,
		"domain_free_monthly": free.DomainFreeMonthly,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if _, _, err := quota.PublishPlanBenefitVersionIfChanged(db, &free, 0, time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	expires := time.Date(2026, 7, 1, 12, 0, 0, 0, time.UTC)
	for _, dim := range []string{"domain_mailbox_batch", "advanced_lease_batch", "domain_free_monthly"} {
		if err := db.Create(&models.UserQuotaOverride{UserID: user.ID, Dimension: dim, Limit: 1, ExpiresAt: &expires}).Error; err != nil {
			t.Fatal(err)
		}
	}
	before := expires.Add(-time.Second).In(time.FixedZone("east", 8*3600))
	at := expires.In(time.FixedZone("west", -5*3600))
	for _, plane := range []string{quota.PlaneDomain, quota.PlaneAdvancedSite} {
		if _, err := quota.CheckPurchase(db, &user, plane, 2, before); !quota.IsQuotaExhausted(err) {
			t.Errorf("%s: expected override before expiry, got %v", plane, err)
		}
		if _, err := quota.CheckPurchase(db, &user, plane, 2, at); err != nil {
			t.Errorf("%s: expected plan at expiry, got %v", plane, err)
		}
	}
	for instant, want := range map[time.Time]int64{before: 1, at: 10} {
		if got, _, err := billing.DomainAllowance(db, &user, instant); err != nil || got != want {
			t.Errorf("monthly allowance at %v = %d, want %d: %v", instant, got, want, err)
		}
	}
}

func TestSeededPlansLeaveBatchCapsToSiteByDefault(t *testing.T) {
	for code, raw := range map[string]string{
		models.PlanCodeFree: FreePlanQuotaJSON, models.PlanCodePlus: PlusPlanQuotaJSON,
		models.PlanCodePro: ProPlanQuotaJSON, models.PlanCodeMax: MaxPlanQuotaJSON,
	} {
		var values map[string]int64
		if err := json.Unmarshal([]byte(raw), &values); err != nil {
			t.Fatal(err)
		}
		for _, dim := range []string{"domain_mailbox_batch", "advanced_lease_batch"} {
			if limit, ok := values[dim]; !ok || limit != 0 {
				t.Errorf("%s: expected explicit zero for %s", code, dim)
			}
		}
		if _, ok := values["public_mailbox_daily"]; ok {
			t.Errorf("%s: retired public daily cap", code)
		}
	}
}

// TestFreePlanQuotaFloorsCoverLegacyUsage 断言 Free 档各维度不低于存量基线
// （design §9）：任何低于该下限的调整都会让存量用户在套餐生效后立即超限，
// 属于 Batch 3 迁移序明令禁止的回退。
func TestFreePlanQuotaFloorsCoverLegacyUsage(t *testing.T) {
	var quotaMap map[string]int64
	if err := json.Unmarshal([]byte(FreePlanQuotaJSON), &quotaMap); err != nil {
		t.Fatalf("FreePlanQuotaJSON invalid: %v", err)
	}
	// 钱包新维缺键=无限；EnsureBillingSchema 不 UPDATE 已有套餐行。
	// Free JSON 只保证存量基线维，不要求覆盖 AllDimensions。
	floors := map[string]int64{
		"mailboxes_total":          10,
		"domain_mailbox_daily":     15,
		"domains":                  1,
		"api_keys":                 2,
		"api_call_daily":           200,
		"api_call_monthly":         3000,
		"webhooks":                 1,
		"share_links":              3,
		"remote_connections":       1,
		"mailbox_retention_days":   7,
		"message_size_mb":          5,
		"webhook_deliveries_daily": 100,
		"storage_bytes":            0,
		"domain_mailbox_batch":     0,
		"domain_rps":               0,
		"advanced_lease_total":     0,
		"advanced_lease_daily":     0,
		"advanced_lease_batch":     0,
		"advanced_rps":             0,
	}
	if len(quotaMap) != len(floors) {
		t.Fatalf("FreePlanQuotaJSON has %d dimensions (%v), want %d", len(quotaMap), quotaMap, len(floors))
	}
	for dimension, floor := range floors {
		if got := quotaMap[dimension]; got < floor {
			t.Fatalf("free plan %s = %d, want >= %d (legacy usage floor)", dimension, got, floor)
		}
	}
}

func TestBillingModelsRoundTrip(t *testing.T) {
	database := openBillingTestDB(t)
	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}
	user := models.User{
		Email:        "billing-owner@example.test",
		PasswordHash: "hash",
		Role:         models.UserRoleUser,
		Enabled:      true,
	}
	if err := database.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	plan := models.Plan{
		Code:                "custom",
		Name:                "Custom",
		SortOrder:           1,
		IsActive:            true,
		PriceMonthlyCents:   990,
		PriceQuarterlyCents: 2673,
		PriceYearlyCents:    8316,
		QuotaJSON:           `{"mailboxes_total":100}`,
		DurationDays:        30,
	}
	if err := database.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	expires := time.Now().Add(24 * time.Hour).UTC()
	order := models.Order{
		OrderNo:         "JM20260920000001",
		UserID:          user.ID,
		PlanID:          plan.ID,
		Duration:        models.OrderDurationMonthly,
		AmountCents:     990,
		Status:          models.OrderStatusPending,
		Provider:        models.PaymentProviderManual,
		ProviderTradeNo: "MANUAL-1",
		ExpireAt:        expires,
		MetaJSON:        `{"note":"manual claim"}`,
	}
	if err := database.Create(&order).Error; err != nil {
		t.Fatal(err)
	}
	ledger := models.CreditLedger{
		UserID:     user.ID,
		DeltaCents: 990,
		Reason:     models.CreditReasonOrderPaid,
		RefID:      order.OrderNo,
	}
	if err := database.Create(&ledger).Error; err != nil {
		t.Fatal(err)
	}
	override := models.UserQuotaOverride{
		UserID:    user.ID,
		Dimension: "api_call_daily",
		Limit:     5000,
		ExpiresAt: &expires,
		Note:      "临时提额",
	}
	if err := database.Create(&override).Error; err != nil {
		t.Fatal(err)
	}

	var reloadedOrder models.Order
	if err := database.First(&reloadedOrder, "order_no = ?", order.OrderNo).Error; err != nil {
		t.Fatal(err)
	}
	if reloadedOrder.Status != models.OrderStatusPending || reloadedOrder.AmountCents != 990 {
		t.Fatalf("order = %+v, want pending/990", reloadedOrder)
	}
	if reloadedOrder.PaidAt != nil {
		t.Fatalf("paid_at = %v, want nil for pending order", reloadedOrder.PaidAt)
	}

	var reloadedLedger models.CreditLedger
	if err := database.First(&reloadedLedger, "user_id = ? AND reason = ? AND ref_id = ?", user.ID, models.CreditReasonOrderPaid, order.OrderNo).Error; err != nil {
		t.Fatal(err)
	}
	if reloadedLedger.DeltaCents != 990 {
		t.Fatalf("ledger delta = %d, want 990", reloadedLedger.DeltaCents)
	}

	var reloadedOverride models.UserQuotaOverride
	if err := database.First(&reloadedOverride, "user_id = ? AND dimension = ?", user.ID, "api_call_daily").Error; err != nil {
		t.Fatal(err)
	}
	if reloadedOverride.Limit != 5000 || reloadedOverride.ExpiresAt == nil {
		t.Fatalf("override = %+v, want limit 5000 with expiry", reloadedOverride)
	}
}

func TestCreditLedgerUniqueIndexRejectsDuplicatePosting(t *testing.T) {
	database := openBillingTestDB(t)
	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}
	user := models.User{
		Email:        "ledger-dup@example.test",
		PasswordHash: "hash",
		Role:         models.UserRoleUser,
		Enabled:      true,
	}
	if err := database.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	entry := models.CreditLedger{
		UserID:     user.ID,
		DeltaCents: 100,
		Reason:     models.CreditReasonOrderPaid,
		RefID:      "JM-DUP-1",
	}
	if err := database.Create(&entry).Error; err != nil {
		t.Fatal(err)
	}
	if err := database.Create(&entry).Error; err == nil {
		t.Fatal("expected (user_id, reason, ref_id) unique index to reject duplicate posting")
	}
}

func TestUserPlanColumnsNullable(t *testing.T) {
	database := openBillingTestDB(t)
	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}
	user := models.User{
		Email:        "plan-columns@example.test",
		PasswordHash: "hash",
		Role:         models.UserRoleUser,
		Enabled:      true,
	}
	if err := database.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	var reloaded models.User
	if err := database.First(&reloaded, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.PlanID != nil {
		t.Fatalf("plan_id = %d, want nil (legacy user defaults to free by fallback)", *reloaded.PlanID)
	}
	if reloaded.PlanExpiresAt != nil {
		t.Fatalf("plan_expires_at = %v, want nil", reloaded.PlanExpiresAt)
	}

	planID := uint(1)
	reloaded.PlanID = &planID
	expires := time.Now().Add(24 * time.Hour).UTC()
	reloaded.PlanExpiresAt = &expires
	if err := database.Save(&reloaded).Error; err != nil {
		t.Fatal(err)
	}
	var updated models.User
	if err := database.First(&updated, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if updated.PlanID == nil || *updated.PlanID != planID {
		t.Fatalf("plan_id = %v, want %d", updated.PlanID, planID)
	}
	if updated.PlanExpiresAt == nil {
		t.Fatal("plan_expires_at was not persisted")
	}
}
