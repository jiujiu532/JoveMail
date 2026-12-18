package billing

import (
	"errors"
	"testing"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/quota"

	"gorm.io/gorm"
)

func TestDomainThreePaymentModesShareLimitsAndFreeBucket(t *testing.T) {
	db, user := walletDB(t)
	plan := models.Plan{Code: "free", DomainFreeMonthly: 2, QuotaJSON: `{"mailboxes_total":5,"domain_mailbox_daily":5,"public_mailbox_daily":1}`}
	domain := models.Domain{Domain: "public.test", Active: true, MXVerified: true, Mode: models.DomainModePublic, PoolMembership: models.PoolMembershipIn}
	owned := models.Domain{Domain: "personal.test", Active: true, MXVerified: true, Mode: models.DomainModePublic, OwnerID: &user.ID, PoolMembership: models.PoolMembershipNone}
	for _, row := range []any{&plan, &domain, &owned, &models.SystemBillingSettings{ID: 1, DomainUnitCents: 10}} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	seedBalance(t, db, user.ID, 100, 0)
	now := time.Now()
	calls := 0
	buy := func(o DomainOrder, fail bool) error {
		return db.Transaction(func(tx *gorm.DB) error {
			_, err := BuyDomain(tx, o, func() ([]uint, error) {
				calls++
				var ids []uint
				for i := int64(0); i < o.Count; i++ {
					m := models.Mailbox{OwnerID: user.ID, DomainID: o.DomainID, Email: o.RequestID + string(rune('a'+i)) + "@public.test"}
					if err := tx.Create(&m).Error; err != nil {
						return nil, err
					}
					ids = append(ids, m.ID)
					if fail {
						return nil, ErrUnconfirmed
					}
				}
				return ids, nil
			})
			return err
		})
	}
	private := DomainOrder{UserID: user.ID, DomainID: owned.ID, Count: 1, Mode: PaymentBalance, RequestID: "personal", Target: owned.Domain}
	if err := buy(private, false); err != nil {
		t.Fatal(err)
	}
	checkBalance(t, db, user.ID, 100, 0)
	o := DomainOrder{UserID: user.ID, DomainID: domain.ID, Count: 3, Mode: PaymentPlan, RequestID: "purchase", Target: domain.Domain}
	if err := buy(o, false); !errors.Is(err, ErrCoverage) {
		t.Fatalf("plan-only overage %v", err)
	}
	o.Mode = PaymentCombined
	q, err := QuoteDomain(db, o, now)
	if err != nil || q.Covered != 2 || q.PaidUnits != 1 || q.AmountCents != 10 || q.HoldingRemaining != 4 {
		t.Fatalf("quote %+v %v", q, err)
	}
	if err := buy(o, false); !errors.Is(err, ErrInvalidAmount) {
		t.Fatalf("unconfirmed amount %v", err)
	}
	amount := int64(20)
	o.ExpectedCents = &amount
	if err := buy(o, false); !errors.Is(err, ErrPriceChanged) {
		t.Fatalf("stale quote %v", err)
	}
	amount = 10
	if err := buy(o, false); !errors.Is(err, ErrInvalidAmount) {
		t.Fatalf("missing combined breakdown %v", err)
	}
	o.ExpectedCovered, o.ExpectedUnitCents = &q.Covered, &q.UnitCents
	if err := buy(o, true); !errors.Is(err, ErrUnconfirmed) {
		t.Fatalf("rollback %v", err)
	}
	checkBalance(t, db, user.ID, 100, 0)
	if left, _, err := DomainAllowance(db, &user, now); err != nil || left != 2 {
		t.Fatalf("rolled back allowance %d %v", left, err)
	}
	for range 2 {
		if err := buy(o, false); err != nil {
			t.Fatal(err)
		}
	}
	if calls != 3 {
		t.Fatalf("deliver calls %d, want 3 including rollback and private", calls)
	}
	checkBalance(t, db, user.ID, 90, 0)
	if err := db.Model(&plan).Update("domain_free_monthly", 500).Error; err != nil {
		t.Fatal(err)
	}
	if left, _, err := DomainAllowance(db, &user, now); err != nil || left != 498 {
		t.Fatalf("upgrade left %d err %v", left, err)
	}
	if err := db.Model(&plan).Update("domain_free_monthly", 1).Error; err != nil {
		t.Fatal(err)
	}
	left, reset, err := DomainAllowance(db, &user, now)
	if err != nil || left != 0 {
		t.Fatalf("downgrade %d %v", left, err)
	}
	if left, _, err := DomainAllowance(db, &user, reset); err != nil || left != 1 {
		t.Fatalf("reset %d %v", left, err)
	}
	o.RequestID = "new"
	o.Mode = PaymentBalance
	o.ExpectedCovered, o.ExpectedUnitCents = nil, nil
	o.Count = 1
	if err := buy(o, false); err != nil {
		t.Fatal(err)
	}
	checkBalance(t, db, user.ID, 80, 0)
	for _, mode := range []string{PaymentCombined, PaymentPlan, PaymentBalance} {
		o.RequestID = "extra"
		o.Mode = mode
		if err := buy(o, false); !quota.IsQuotaExhausted(err) {
			t.Fatalf("over limit %s %v", mode, err)
		}
	}
	if err := db.First(&user, user.ID).Error; err != nil || user.DomainMailboxToday != 5 {
		t.Fatalf("daily %d err %v", user.DomainMailboxToday, err)
	}
	checkBalance(t, db, user.ID, 80, 0)
}

func TestCombinedPurchaseRechecksCoverageAtSameTotal(t *testing.T) {
	db, user := walletDB(t)
	domain := models.Domain{Domain: "quote.test", Active: true, MXVerified: true, Mode: models.DomainModePublic, PoolMembership: models.PoolMembershipIn}
	plan := models.Plan{Code: models.PlanCodeFree, DomainFreeMonthly: 1, QuotaJSON: `{}`}
	pricing := models.SystemBillingSettings{ID: 1, DomainUnitCents: 50}
	for _, row := range []any{&domain, &plan, &pricing} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	seedBalance(t, db, user.ID, 100, 0)
	order := DomainOrder{UserID: user.ID, DomainID: domain.ID, Count: 2, Mode: PaymentCombined, RequestID: "same-total"}
	q, err := QuoteDomain(db, order, time.Now())
	if err != nil || q.AmountCents != 50 || q.Covered != 1 {
		t.Fatalf("initial quote: %+v, %v", q, err)
	}
	order.ExpectedCents, order.ExpectedCovered, order.ExpectedUnitCents = &q.AmountCents, &q.Covered, &q.UnitCents
	if err := db.Model(&plan).Update("domain_free_monthly", 0).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&pricing).Update("domain_unit_cents", 25).Error; err != nil {
		t.Fatal(err)
	}
	fresh, err := QuoteDomain(db, order, time.Now())
	if err != nil || fresh.AmountCents != q.AmountCents || fresh.Covered != 0 || fresh.PaidUnits != 2 {
		t.Fatalf("replacement quote: %+v, %v", fresh, err)
	}
	err = db.Transaction(func(tx *gorm.DB) error {
		_, err := BuyDomain(tx, order, func() ([]uint, error) { t.Fatal("delivered despite changed quote"); return nil, nil })
		return err
	})
	if !errors.Is(err, ErrPriceChanged) {
		t.Fatalf("changed breakdown: %v", err)
	}
	checkBalance(t, db, user.ID, 100, 0)
}

func TestKeyNeedsIndependentMailboxSpendingPermission(t *testing.T) {
	db, user := walletDB(t)
	d := models.Domain{Domain: "public.test", Active: true, MXVerified: true, Mode: models.DomainModePublic, PoolMembership: models.PoolMembershipIn}
	k := models.APIKey{OwnerID: &user.ID, Enabled: true, APIKeyBilling: models.APIKeyBilling{AllowAPIWallet: true}}
	for _, row := range []any{&d, &k, &models.SystemBillingSettings{ID: 1, DomainUnitCents: 10}} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	seedBalance(t, db, user.ID, 100, 20)
	price := int64(10)
	o := DomainOrder{UserID: user.ID, KeyID: k.ID, DomainID: d.ID, Count: 1, Mode: PaymentBalance, RequestID: "key-request", ExpectedCents: &price}
	if err := db.Transaction(func(tx *gorm.DB) error {
		_, err := BuyDomain(tx, o, func() ([]uint, error) { t.Fatal("unauthorized delivery"); return nil, nil })
		return err
	}); !errors.Is(err, ErrMailboxSpend) {
		t.Fatal(err)
	}
	checkBalance(t, db, user.ID, 100, 20)
}

func TestDomainAllowanceUpgradeDowngradeAndMonthReset(t *testing.T) {
	db, user := walletDB(t)
	now := time.Date(2030, 12, 31, 23, 59, 59, 0, time.Local)
	free := models.Plan{Code: models.PlanCodeFree, DomainFreeMonthly: 10, QuotaJSON: `{}`}
	plus := models.Plan{Code: models.PlanCodePlus, DomainFreeMonthly: 100, QuotaJSON: `{}`}
	pro := models.Plan{Code: models.PlanCodePro, DomainFreeMonthly: 500, QuotaJSON: `{}`}
	for _, row := range []any{&free, &plus, &pro, &models.WalletOperation{UserID: user.ID, Kind: kindDomain, Ref: "used-in-december", Covered: 26, MonthKey: quota.MonthKey(now), Status: statusDelivered}} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		plan *uint
		left int64
	}{{&pro.ID, 474}, {&plus.ID, 74}, {nil, 0}, {&plus.ID, 74}} {
		user.PlanID = tc.plan
		left, reset, err := DomainAllowance(db, &user, now.UTC())
		if err != nil || left != tc.left || !reset.Equal(now.Add(time.Second)) {
			t.Fatalf("left=%d expected=%d reset=%v err=%v", left, tc.left, reset, err)
		}
	}
	if left, _, err := DomainAllowance(db, &user, now.Add(time.Second)); err != nil || left != 100 {
		t.Fatalf("new month left=%d err=%v", left, err)
	}
}
