package cdk

import (
	"encoding/json"
	"errors"
	"math"
	"path/filepath"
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
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "cdk.db")), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = sqlDB.Close()
	})
	if err := db.AutoMigrate(
		&models.User{},
		&models.Plan{},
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
	plan := models.Plan{Code: models.PlanCodePlus, Name: "Plus", IsActive: true, QuotaJSON: `{"mailboxes_total":10}`}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	expires := time.Now().Add(10 * 24 * time.Hour)
	user := models.User{
		Email:         "plus@example.test",
		PasswordHash:  "x",
		Role:          models.UserRoleUser,
		Enabled:       true,
		PlanID:        &plan.ID,
		PlanExpiresAt: &expires,
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(planPayload{PlanID: plan.ID, DurationDays: 30})
	issued, err := Issue(db, IssueSpec{Type: models.CDKTypePlan, Payload: payload, MaxUses: 5})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Redeem(db, user.ID, issued.Plain); err != nil {
		t.Fatal(err)
	}
	var fresh models.User
	if err := db.First(&fresh, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if fresh.PlanID == nil || *fresh.PlanID != plan.ID {
		t.Fatalf("plan_id changed")
	}
	if fresh.PlanExpiresAt == nil || !fresh.PlanExpiresAt.Equal(expires) {
		t.Fatalf("plan_expires_at changed")
	}
	var grant models.UserPlanGrant
	if err := db.Where("user_id = ? AND plan_id = ?", user.ID, plan.ID).First(&grant).Error; err != nil {
		t.Fatal(err)
	}
	if grant.ExpiresAt == nil {
		t.Fatal("grant expires_at is nil")
	}
	want := expires.AddDate(0, 0, 30)
	if grant.ExpiresAt.Before(want.Add(-time.Minute)) || grant.ExpiresAt.After(want.Add(time.Minute)) {
		t.Fatalf("grant expires_at = %s, want around %s", grant.ExpiresAt, want)
	}
}

func TestRedeemOtherPlanStacksWithoutWritingPaymentSlot(t *testing.T) {
	db := openCDKTestDB(t)
	plus := models.Plan{Code: models.PlanCodePlus, Name: "Plus", IsActive: true, QuotaJSON: `{"mailboxes_total":10,"api_call_daily":1000}`}
	if err := db.Create(&plus).Error; err != nil {
		t.Fatal(err)
	}
	pro := models.Plan{Code: models.PlanCodePro, Name: "Pro", IsActive: true, QuotaJSON: `{"mailboxes_total":40,"api_call_daily":5000}`}
	if err := db.Create(&pro).Error; err != nil {
		t.Fatal(err)
	}
	expires := time.Now().Add(10 * 24 * time.Hour)
	user := models.User{
		Email:         "stack@example.test",
		PasswordHash:  "x",
		Role:          models.UserRoleUser,
		Enabled:       true,
		PlanID:        &plus.ID,
		PlanExpiresAt: &expires,
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(planPayload{PlanID: pro.ID, DurationDays: 1})
	issued, err := Issue(db, IssueSpec{Type: models.CDKTypePlan, Payload: payload, MaxUses: 5})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Redeem(db, user.ID, issued.Plain); err != nil {
		t.Fatal(err)
	}

	var fresh models.User
	if err := db.First(&fresh, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if fresh.PlanID == nil || *fresh.PlanID != plus.ID {
		t.Fatalf("plan_id changed to %v", fresh.PlanID)
	}
	if fresh.PlanExpiresAt == nil || !fresh.PlanExpiresAt.Equal(expires) {
		t.Fatalf("plan_expires_at changed")
	}

	boxes, err := quota.ResolveDimension(db, user.ID, quota.DimMailboxesTotal)
	if err != nil {
		t.Fatal(err)
	}
	if boxes.Limit != 40 {
		t.Fatalf("mailboxes_total = %d, want max(plus 10, pro grant 40)", boxes.Limit)
	}

	past := time.Now().Add(-time.Minute)
	if err := db.Model(&models.UserPlanGrant{}).Where("user_id = ? AND plan_id = ?", user.ID, pro.ID).Update("expires_at", past).Error; err != nil {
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
	plan := models.Plan{Code: models.PlanCodePlus, Name: "Plus", IsActive: true, QuotaJSON: `{"mailboxes_total":10}`}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	user := models.User{
		Email:        "forever@example.test",
		PasswordHash: "x",
		Role:         models.UserRoleUser,
		Enabled:      true,
		PlanID:       &plan.ID,
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(planPayload{PlanID: plan.ID, DurationDays: 30})
	issued, err := Issue(db, IssueSpec{Type: models.CDKTypePlan, Payload: payload, MaxUses: 5})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Redeem(db, user.ID, issued.Plain); err != nil {
		t.Fatal(err)
	}
	var grant models.UserPlanGrant
	if err := db.Where("user_id = ? AND plan_id = ?", user.ID, plan.ID).First(&grant).Error; err != nil {
		t.Fatal(err)
	}
	if grant.ExpiresAt != nil {
		t.Fatalf("permanent source must keep grant expiry nil, got %v", grant.ExpiresAt)
	}
	var n int64
	if err := db.Model(&models.CDKRedemption{}).Where("user_id = ?", user.ID).Count(&n).Error; err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Fatalf("redemptions = %d, want 1", n)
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
	free := models.Plan{Code: models.PlanCodeFree, Name: "Free", IsActive: true, QuotaJSON: `{"storage_bytes":50,"mailboxes_total":2}`}
	if err := db.Create(&free).Error; err != nil {
		t.Fatal(err)
	}
	plus := models.Plan{Code: models.PlanCodePlus, Name: "Plus", IsActive: true, QuotaJSON: `{"storage_bytes":80,"mailboxes_total":10}`}
	if err := db.Create(&plus).Error; err != nil {
		t.Fatal(err)
	}
	expires := time.Now().Add(24 * time.Hour)
	user := models.User{
		Email:         "addon-after-plan@example.test",
		PasswordHash:  "x",
		Role:          models.UserRoleUser,
		Enabled:       true,
		PlanID:        &plus.ID,
		PlanExpiresAt: &expires,
	}
	if err := db.Create(&user).Error; err != nil {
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

	past := time.Now().Add(-time.Minute)
	if err := db.Model(&models.User{}).Where("id = ?", user.ID).Update("plan_expires_at", past).Error; err != nil {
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
	plan := models.Plan{Code: models.PlanCodeFree, Name: "Free", IsActive: true, QuotaJSON: `{"storage_bytes":50}`}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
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
