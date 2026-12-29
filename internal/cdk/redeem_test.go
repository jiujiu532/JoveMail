package cdk

import (
	"encoding/json"
	"errors"
	"math"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/billing"
	"jovemail/internal/models"
	"jovemail/internal/quota"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func openCDKTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	restore := auth.SetHashCostForTesting(4)
	t.Cleanup(restore)
	dsn := filepath.Join(t.TempDir(), "cdk.db") + "?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=foreign_keys(1)"
	db, err := gorm.Open(sqlite.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	sqlDB.SetMaxIdleConns(1)
	t.Cleanup(func() {
		_ = sqlDB.Close()
	})
	if err := db.AutoMigrate(
		&models.User{},
		&models.Plan{},
		&models.PlanBenefitVersion{},
		&models.CDKIssueSpec{},
		&models.RootAssignment{},
		&models.MembershipGrant{},
		&models.MembershipSchedule{},
		&models.MembershipRevocation{},
		&models.SiteCalendar{},
		&models.UserQuotaOverride{},
		&models.SystemQuotaSettings{},
		&models.Message{},
		&models.CDK{},
		&models.CDKRedemption{},
		&models.UserPlanGrant{},
		&models.UserAddonGrant{},
		&models.CreditLedger{},
	); err != nil {
		t.Fatal(err)
	}
	return db
}

func createVersionedPlan(t *testing.T, db *gorm.DB, plan models.Plan) models.Plan {
	t.Helper()
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := quota.CreateInitialPlanBenefitVersion(db, &plan, 0, time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	return plan
}

func createUser(t *testing.T, db *gorm.DB, email string) models.User {
	t.Helper()
	user := models.User{Email: email, PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	return user
}

func issueBalance(t *testing.T, db *gorm.DB, cents int64, maxUses int) Issued {
	t.Helper()
	payload, _ := json.Marshal(balancePayload{Cents: cents})
	issued, err := Issue(db, IssueSpec{Type: models.CDKTypeBalance, Payload: payload, MaxUses: maxUses})
	if err != nil {
		t.Fatal(err)
	}
	return issued
}

// seedLegacyAddonCDK 直接写入历史 addon CDK 记录，验证历史加油包兼容兑入与到期语义而不走已下线的发码入口。
func seedLegacyAddonCDK(t *testing.T, db *gorm.DB, payload json.RawMessage, maxUses int) Issued {
	t.Helper()
	plain, prefix, err := Generate()
	if err != nil {
		t.Fatal(err)
	}
	hash, err := auth.HashSecret(plain)
	if err != nil {
		t.Fatal(err)
	}
	row := models.CDK{
		CodeHash:    hash,
		CodePrefix:  prefix,
		CodeType:    models.CDKTypeAddon,
		PayloadJSON: strings.TrimSpace(string(payload)),
		Status:      models.CDKStatusActive,
		MaxUses:     maxUses,
	}
	if err := db.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	return Issued{Row: row, Plain: plain}
}

func TestRedeemBalanceTwoUsersThenFull(t *testing.T) {
	db := openCDKTestDB(t)
	a := createUser(t, db, "a@example.test")
	b := createUser(t, db, "b@example.test")
	c := createUser(t, db, "c@example.test")
	issued := issueBalance(t, db, 1000, 2)

	if _, err := Redeem(db, a.ID, issued.Plain); err != nil {
		t.Fatal(err)
	}
	if _, err := Redeem(db, b.ID, issued.Plain); err != nil {
		t.Fatal(err)
	}
	if _, err := Redeem(db, a.ID, issued.Plain); !errors.Is(err, ErrAlreadyRedeemed) {
		t.Fatalf("second redeem by A = %v, want already", err)
	}
	if _, err := Redeem(db, c.ID, issued.Plain); !errors.Is(err, ErrFullyRedeemed) {
		t.Fatalf("third user = %v, want fully redeemed", err)
	}

	var ledgers []models.CreditLedger
	if err := db.Find(&ledgers).Error; err != nil {
		t.Fatal(err)
	}
	if len(ledgers) != 2 {
		t.Fatalf("ledgers = %d, want 2", len(ledgers))
	}
	for _, row := range ledgers {
		if row.DeltaCents != 1000 || row.Reason != models.CreditReasonCdkRedeem {
			t.Fatalf("ledger = %+v", row)
		}
	}
	var aCount int64
	if err := db.Model(&models.CreditLedger{}).Where("user_id = ?", a.ID).Count(&aCount).Error; err != nil {
		t.Fatal(err)
	}
	if aCount != 1 {
		t.Fatalf("user A ledgers = %d, want 1", aCount)
	}
}

func TestRedeemConcurrentLastSlot(t *testing.T) {
	db := openCDKTestDB(t)
	u1 := createUser(t, db, "one@example.test")
	u2 := createUser(t, db, "two@example.test")
	issued := issueBalance(t, db, 500, 1)

	var wg sync.WaitGroup
	errs := make(chan error, 2)
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, err := Redeem(db, u1.ID, issued.Plain)
		errs <- err
	}()
	go func() {
		defer wg.Done()
		_, err := Redeem(db, u2.ID, issued.Plain)
		errs <- err
	}()
	wg.Wait()
	close(errs)
	ok := 0
	for err := range errs {
		if err == nil {
			ok++
			continue
		}
		if !errors.Is(err, ErrFullyRedeemed) && !errors.Is(err, ErrAlreadyRedeemed) && !errors.Is(err, ErrInvalid) {
			t.Fatalf("unexpected concurrent error: %v", err)
		}
	}
	if ok != 1 {
		t.Fatalf("successful redeems = %d, want 1", ok)
	}
	var n int64
	if err := db.Model(&models.CreditLedger{}).Count(&n).Error; err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Fatalf("ledgers = %d, want 1", n)
	}
}

func TestRedeemSamePlanDoesNotTouchUserPlanSlot(t *testing.T) {
	db := openCDKTestDB(t)
	plan := createVersionedPlan(t, db, models.Plan{Code: models.PlanCodePlus, Name: "Plus", IsActive: true, QuotaJSON: `{"mailboxes_total":10}`})
	now := time.Now().UTC()
	user := createUser(t, db, "plus@example.test")
	tenDays := int64(10)
	if err := db.Transaction(func(tx *gorm.DB) error {
		_, err := quota.GrantEntitlement(tx, nil, quota.GrantRequest{
			UserID: user.ID, PlanID: plan.ID, BenefitID: *plan.CurrentBenefitID,
			SourceKind: models.EntitlementSourceOrder, SourceID: "seed-order-1",
			TermKind: models.EntitlementTermFinite, DurationDays: &tenDays,
			DurationPolicy: models.DurationPolicyCalendarDays, GrantedAt: now,
		})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	_, initialExp, err := quota.MembershipAt(db, &user, now)
	if err != nil || initialExp == nil {
		t.Fatalf("initial membership = %v err=%v", initialExp, err)
	}
	payload, _ := json.Marshal(planPayload{PlanID: plan.ID, DurationDays: 30})
	issued, err := Issue(db, IssueSpec{Type: models.CDKTypePlan, Payload: payload, MaxUses: 5})
	if err != nil {
		t.Fatal(err)
	}
	redemption, err := RedeemAt(db, user.ID, issued.Plain, now)
	if err != nil {
		t.Fatal(err)
	}
	var fresh models.User
	if err := db.First(&fresh, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if fresh.PlanID != nil || fresh.PlanExpiresAt != nil {
		t.Fatalf("legacy users.plan_id/plan_expires_at must remain nil, got %v / %v", fresh.PlanID, fresh.PlanExpiresAt)
	}
	activePlan, expiresAt, err := quota.MembershipAt(db, &fresh, now)
	if err != nil || activePlan == nil || activePlan.ID != plan.ID || expiresAt == nil {
		t.Fatalf("membership = plan:%v exp:%v err=%v", activePlan, expiresAt, err)
	}
	want := initialExp.AddDate(0, 0, 30)
	if expiresAt.Before(want.Add(-2*time.Hour)) || expiresAt.After(want.Add(2*time.Hour)) {
		t.Fatalf("membership expires_at = %s, want around %s", expiresAt, want)
	}
	var mg models.MembershipGrant
	if err := db.Where("source_kind = ? AND source_id = ?", models.EntitlementSourceCDKRedemption, strconv.FormatUint(uint64(redemption.ID), 10)).First(&mg).Error; err != nil {
		t.Fatalf("missing cdk membership_grant: %v", err)
	}
	if mg.BenefitID != *plan.CurrentBenefitID || mg.Effect != models.EntitlementEffectScheduled {
		t.Fatalf("membership_grant = %+v", mg)
	}
}

func TestRedeemOtherPlanStacksWithoutWritingPaymentSlot(t *testing.T) {
	db := openCDKTestDB(t)
	plus := createVersionedPlan(t, db, models.Plan{Code: models.PlanCodePlus, Name: "Plus", IsActive: true, QuotaJSON: `{"mailboxes_total":10,"api_call_daily":1000}`})
	pro := createVersionedPlan(t, db, models.Plan{Code: models.PlanCodePro, Name: "Pro", IsActive: true, QuotaJSON: `{"mailboxes_total":40,"api_call_daily":5000}`})
	now := time.Now().UTC()
	user := createUser(t, db, "stack@example.test")
	tenDays := int64(10)
	if err := db.Transaction(func(tx *gorm.DB) error {
		_, err := quota.GrantEntitlement(tx, nil, quota.GrantRequest{
			UserID: user.ID, PlanID: plus.ID, BenefitID: *plus.CurrentBenefitID,
			SourceKind: models.EntitlementSourceOrder, SourceID: "seed-order-stack",
			TermKind: models.EntitlementTermFinite, DurationDays: &tenDays,
			DurationPolicy: models.DurationPolicyCalendarDays, GrantedAt: now,
		})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(planPayload{PlanID: pro.ID, DurationDays: 1})
	issued, err := Issue(db, IssueSpec{Type: models.CDKTypePlan, Payload: payload, MaxUses: 5})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := RedeemAt(db, user.ID, issued.Plain, now); err != nil {
		t.Fatal(err)
	}

	var fresh models.User
	if err := db.First(&fresh, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if fresh.PlanID != nil || fresh.PlanExpiresAt != nil {
		t.Fatalf("legacy plan slot must stay nil, got %v / %v", fresh.PlanID, fresh.PlanExpiresAt)
	}

	boxes, err := quota.ResolveDimension(db, user.ID, quota.DimMailboxesTotal)
	if err != nil {
		t.Fatal(err)
	}
	if boxes.Limit != 40 {
		t.Fatalf("mailboxes_total = %d, want pro 40", boxes.Limit)
	}

	past := time.Now().UTC().Add(-time.Minute)
	if err := db.Model(&models.MembershipSchedule{}).Where("user_id = ? AND plan_id = ?", user.ID, pro.ID).Updates(map[string]any{
		"start_at": past.Add(-24 * time.Hour),
		"end_at":   past,
	}).Error; err != nil {
		t.Fatal(err)
	}
	boxes, err = quota.ResolveDimension(db, user.ID, quota.DimMailboxesTotal)
	if err != nil {
		t.Fatal(err)
	}
	if boxes.Limit != 10 {
		t.Fatalf("after pro grant expiry mailboxes_total = %d, want plus 10", boxes.Limit)
	}
}

func TestRedeemPermanentSamePlanDoesNotExtend(t *testing.T) {
	db := openCDKTestDB(t)
	plan := createVersionedPlan(t, db, models.Plan{Code: models.PlanCodePlus, Name: "Plus", IsActive: true, QuotaJSON: `{"mailboxes_total":10}`})
	now := time.Now().UTC()
	user := createUser(t, db, "forever@example.test")
	if err := db.Transaction(func(tx *gorm.DB) error {
		_, err := quota.GrantEntitlement(tx, nil, quota.GrantRequest{
			UserID: user.ID, PlanID: plan.ID, BenefitID: *plan.CurrentBenefitID,
			SourceKind: models.EntitlementSourceRootAssignment, SourceID: "forever-plus",
			TermKind: models.EntitlementTermPermanent, DurationPolicy: models.DurationPolicyPermanent, GrantedAt: now,
		})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(planPayload{PlanID: plan.ID, DurationDays: 30})
	issued, err := Issue(db, IssueSpec{Type: models.CDKTypePlan, Payload: payload, MaxUses: 5})
	if err != nil {
		t.Fatal(err)
	}
	redemption, err := RedeemAt(db, user.ID, issued.Plain, now)
	if err != nil {
		t.Fatal(err)
	}
	activePlan, exp, err := quota.MembershipAt(db, &user, now)
	if err != nil || activePlan == nil || activePlan.ID != plan.ID || exp != nil {
		t.Fatalf("permanent base must keep expiry nil, got plan=%v exp=%v err=%v", activePlan, exp, err)
	}
	var mg models.MembershipGrant
	if err := db.Where("source_kind = ? AND source_id = ?", models.EntitlementSourceCDKRedemption, strconv.FormatUint(uint64(redemption.ID), 10)).First(&mg).Error; err != nil {
		t.Fatal(err)
	}
	if mg.Effect != models.EntitlementEffectNoopCoveredByPermanent {
		t.Fatalf("effect = %q, want %q", mg.Effect, models.EntitlementEffectNoopCoveredByPermanent)
	}
	var timedCount int64
	if err := db.Model(&models.MembershipSchedule{}).Where("user_id = ? AND lane = ?", user.ID, models.EntitlementLaneTimed).Count(&timedCount).Error; err != nil || timedCount != 0 {
		t.Fatalf("timed schedules = %d err=%v, want 0", timedCount, err)
	}
	var n int64
	if err := db.Model(&models.CDKRedemption{}).Where("user_id = ?", user.ID).Count(&n).Error; err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Fatalf("redemptions = %d, want 1", n)
	}
	if _, err := RedeemAt(db, user.ID, issued.Plain, now); !errors.Is(err, ErrAlreadyRedeemed) {
		t.Fatalf("same user re-redeem = %v, want ErrAlreadyRedeemed", err)
	}
}

func TestRedeemVoidAndExpiredAreInvalid(t *testing.T) {
	db := openCDKTestDB(t)
	user := createUser(t, db, "void@example.test")
	other := createUser(t, db, "other@example.test")
	issued := issueBalance(t, db, 100, 10)
	if _, err := Redeem(db, user.ID, issued.Plain); err != nil {
		t.Fatal(err)
	}
	if _, err := Void(db, issued.Row.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := Redeem(db, other.ID, issued.Plain); !errors.Is(err, ErrInvalid) {
		t.Fatalf("voided code = %v, want invalid", err)
	}
	var still int64
	if err := db.Model(&models.CreditLedger{}).Where("user_id = ?", user.ID).Count(&still).Error; err != nil {
		t.Fatal(err)
	}
	if still != 1 {
		t.Fatalf("voided code must keep prior credit, got %d", still)
	}

	past := time.Now().Add(-time.Hour)
	expired := issueBalance(t, db, 100, 10)
	if err := db.Model(&models.CDK{}).Where("id = ?", expired.Row.ID).Update("expires_at", past).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := Redeem(db, other.ID, expired.Plain); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expired code = %v, want invalid", err)
	}
	if _, err := Redeem(db, other.ID, "cdk-jovemail-not-a-real-code"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("unknown code = %v, want invalid", err)
	}
}

func TestAddonInsertsMultipleRowsAndStorageSum(t *testing.T) {
	db := openCDKTestDB(t)
	user := createUser(t, db, "addon@example.test")
	payload, _ := json.Marshal(addonPayload{
		Dimension:     string(quota.DimStorageBytes),
		Extra:         100,
		DeadlineHours: 24,
	})
	first := seedLegacyAddonCDK(t, db, payload, 5)
	second := seedLegacyAddonCDK(t, db, payload, 5)
	if _, err := Redeem(db, user.ID, first.Plain); err != nil {
		t.Fatal(err)
	}
	if _, err := Redeem(db, user.ID, second.Plain); err != nil {
		t.Fatal(err)
	}
	if got := SumUnexpiredStorageExtra(db, user.ID); got != 200 {
		t.Fatalf("storage extra = %d, want 200", got)
	}
	if err := db.Model(&models.UserAddonGrant{}).Where("user_id = ?", user.ID).Update("expires_at", time.Now().Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	if got := SumUnexpiredStorageExtra(db, user.ID); got != 0 {
		t.Fatalf("expired extra = %d, want 0", got)
	}
}

func TestStorageAddonSurvivesPaidPlanExpiry(t *testing.T) {
	db := openCDKTestDB(t)
	_ = createVersionedPlan(t, db, models.Plan{Code: models.PlanCodeFree, Name: "Free", IsActive: true, QuotaJSON: `{"storage_bytes":50,"mailboxes_total":2}`})
	plus := createVersionedPlan(t, db, models.Plan{Code: models.PlanCodePlus, Name: "Plus", IsActive: true, QuotaJSON: `{"storage_bytes":80,"mailboxes_total":10}`})
	now := time.Now().UTC()
	user := createUser(t, db, "addon-after-plan@example.test")
	oneDay := int64(1)
	if err := db.Transaction(func(tx *gorm.DB) error {
		_, err := quota.GrantEntitlement(tx, nil, quota.GrantRequest{
			UserID: user.ID, PlanID: plus.ID, BenefitID: *plus.CurrentBenefitID,
			SourceKind: models.EntitlementSourceOrder, SourceID: "addon-plan-1",
			TermKind: models.EntitlementTermFinite, DurationDays: &oneDay,
			DurationPolicy: models.DurationPolicyCalendarDays, GrantedAt: now,
		})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(addonPayload{
		Dimension:     string(quota.DimStorageBytes),
		Extra:         100,
		DeadlineHours: 24,
	})
	issued := seedLegacyAddonCDK(t, db, payload, 5)
	if _, err := Redeem(db, user.ID, issued.Plain); err != nil {
		t.Fatal(err)
	}
	quota.SetStorageAddOn(SumUnexpiredStorageExtra)
	t.Cleanup(func() { quota.SetStorageAddOn(nil) })

	storage, err := quota.ResolveDimension(db, user.ID, quota.DimStorageBytes)
	if err != nil {
		t.Fatal(err)
	}
	if storage.Limit != 180 {
		t.Fatalf("storage_bytes = %d, want plus 80 + extra 100", storage.Limit)
	}

	past := time.Now().UTC().Add(-time.Minute)
	if err := db.Model(&models.MembershipSchedule{}).Where("user_id = ? AND plan_id = ?", user.ID, plus.ID).Updates(map[string]any{
		"start_at": past.Add(-24 * time.Hour),
		"end_at":   past,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if got := SumUnexpiredStorageExtra(db, user.ID); got != 100 {
		t.Fatalf("storage extra after plan expiry = %d, want 100", got)
	}
	storage, err = quota.ResolveDimension(db, user.ID, quota.DimStorageBytes)
	if err != nil {
		t.Fatal(err)
	}
	if storage.Limit != 150 {
		t.Fatalf("storage_bytes after plan expiry = %d, want free 50 + extra 100", storage.Limit)
	}
}

func TestIssueRejectsUnknownType(t *testing.T) {
	db := openCDKTestDB(t)
	_, err := Issue(db, IssueSpec{Type: "gift", Payload: []byte(`{"cents":1}`), MaxUses: 1})
	if err == nil {
		t.Fatal("expected unknown type error")
	}
}

func TestIssueRejectsAddonType(t *testing.T) {
	db := openCDKTestDB(t)
	payload, _ := json.Marshal(addonPayload{
		Dimension:     string(quota.DimStorageBytes),
		Extra:         100,
		DeadlineHours: 24,
	})
	_, err := Issue(db, IssueSpec{Type: models.CDKTypeAddon, Payload: payload, MaxUses: 1})
	if err == nil {
		t.Fatal("expected addon type error")
	}
	if !strings.Contains(err.Error(), "type must be balance or plan") {
		t.Fatalf("err = %q, want containing %q", err.Error(), "type must be balance or plan")
	}
	var count int64
	if err := db.Model(&models.CDK{}).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("cdk rows = %d, want 0", count)
	}
}

func TestRedeemStorageAddonDropStopsWriteImmediately(t *testing.T) {
	db := openCDKTestDB(t)
	_ = createVersionedPlan(t, db, models.Plan{Code: models.PlanCodeFree, Name: "Free", IsActive: true, QuotaJSON: `{"storage_bytes":50}`})
	user := createUser(t, db, "storage-addon@example.test")
	msg := models.Message{
		ID:                 "cdk-addon-used",
		Recipient:          "cdk-addon-used@example.test",
		RecipientLocal:     "cdk-addon-used",
		RecipientDomain:    "example.test",
		RootDomain:         "example.test",
		OwnerID:            &user.ID,
		FromAddress:        "from@example.test",
		Subject:            "cdk-addon-used",
		OccupiedBytes:      120,
		OccupiedBytesReady: true,
		ExpiresAt:          time.Now().Add(time.Hour),
	}
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	quota.SetStorageAddOn(SumUnexpiredStorageExtra)
	t.Cleanup(func() { quota.SetStorageAddOn(nil) })

	grant := models.UserAddonGrant{
		UserID:    user.ID,
		Dimension: string(quota.DimStorageBytes),
		Extra:     100,
		ExpiresAt: time.Now().Add(time.Hour),
	}
	if err := db.Create(&grant).Error; err != nil {
		t.Fatal(err)
	}
	if err := quota.AllowWrite(db, user.ID, 1); err != nil {
		t.Fatalf("plan 50 + extra 100 with used 120 should allow, got %v", err)
	}

	past := time.Now().Add(-time.Minute)
	if err := db.Model(&grant).Update("expires_at", past).Error; err != nil {
		t.Fatal(err)
	}
	if err := quota.AllowWrite(db, user.ID, 1); err == nil {
		t.Fatal("expired storage addon should exhaust immediately")
	} else if !quota.IsQuotaExhausted(err) {
		t.Fatalf("want quota exhausted, got %v", err)
	}

	var still int64
	if err := db.Model(&models.Message{}).Where("id = ?", msg.ID).Count(&still).Error; err != nil {
		t.Fatal(err)
	}
	if still != 1 {
		t.Fatalf("expired addon must not delete mail, messages = %d", still)
	}
}

func TestRedeemOverflowRollsBackCodeAndLedger(t *testing.T) {
	db := openCDKTestDB(t)
	user := createUser(t, db, "balance-limit@example.test")
	other := createUser(t, db, "balance-next@example.test")
	issued := issueBalance(t, db, 1, 1)
	if err := db.Create(&models.CreditLedger{UserID: user.ID, Reason: models.CreditReasonManualAdjust, RefID: "maximum", DeltaCents: math.MaxInt64}).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := Redeem(db, user.ID, issued.Plain); !errors.Is(err, billing.ErrInvalidAmount) {
		t.Fatalf("overflow %v", err)
	}
	if b, err := billing.WalletBalance(db, user.ID); err != nil || b.Cents != math.MaxInt64 {
		t.Fatalf("balance %+v err %v", b, err)
	}
	if _, err := Redeem(db, other.ID, issued.Plain); err != nil {
		t.Fatalf("rolled-back code unavailable: %v", err)
	}
}
