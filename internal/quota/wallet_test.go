package quota

import (
	"slices"
	"testing"
	"time"

	"jovemail/internal/models"
)

func TestMailboxQuotaDimensions(t *testing.T) {
	dims := AllDimensions()
	for _, dim := range []Dimension{"public_box_total", "public_box_daily", "public_rps", "public_mailbox_daily"} {
		if IsValid(dim) || slices.Contains(dims, dim) {
			t.Errorf("removed quota dimension %q is still available", dim)
		}
	}
	for _, dim := range []Dimension{DimDomainMailboxDaily, DimAdvancedLeaseDaily} {
		if !IsValid(dim) || !slices.Contains(dims, dim) {
			t.Errorf("missing quota dimension %q", dim)
		}
	}
}

func TestPurchaseBatchLimitsArePerOrderAndRespectOverrides(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"domain_mailbox_batch":2,"advanced_lease_batch":3}`)
	seedPlan(t, db, models.PlanCodePlus, `{"domain_mailbox_batch":5,"advanced_lease_batch":6}`)
	user := quotaUser(t, db, nil)
	for _, tc := range []struct {
		plane string
		dim   Dimension
		limit int64
	}{{PlaneDomain, "domain_mailbox_batch", 2}, {PlaneAdvancedSite, "advanced_lease_batch", 3}} {
		for range 2 {
			if err := CanBuy(db, user.ID, tc.plane, tc.limit); err != nil {
				t.Fatal(err)
			}
		}
		err := requireExhausted(t, CanBuy(db, user.ID, tc.plane, tc.limit+1), tc.dim)
		if err.Used != 0 || err.Limit != tc.limit || !err.ResetAt.IsZero() {
			t.Fatalf("batch was treated as consumable: %+v", err)
		}
	}
	if err := db.Model(&user).Select("Role", "AdminPermissions").Updates(models.User{
		Role:             models.UserRoleAdmin,
		AdminPermissions: models.AdminPermissions{models.AdminOrders},
	}).Error; err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		plane string
		dim   Dimension
		floor int64
	}{{PlaneDomain, "domain_mailbox_batch", 5}, {PlaneAdvancedSite, "advanced_lease_batch", 6}} {
		if err := CanBuy(db, user.ID, tc.plane, tc.floor); err != nil {
			t.Fatal(err)
		}
		requireExhausted(t, CanBuy(db, user.ID, tc.plane, tc.floor+1), tc.dim)
		if err := db.Create(&models.UserQuotaOverride{UserID: user.ID, Dimension: string(tc.dim), Limit: 1}).Error; err != nil {
			t.Fatal(err)
		}
		requireExhausted(t, CanBuy(db, user.ID, tc.plane, 2), tc.dim)
	}
	items, err := Resolve(db, user.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, dim := range []Dimension{"domain_mailbox_batch", "advanced_lease_batch"} {
		eff := effectiveOf(t, items, dim)
		if eff.Limit != 1 || eff.Remaining != 1 || eff.Used != 0 || !eff.ResetAt.IsZero() {
			t.Fatalf("batch snapshot: %+v", eff)
		}
	}
	root := quotaUser(t, db, func(u *models.User) {
		u.Email, u.Role, u.IsRoot = "batch-root@example.test", models.UserRoleAdmin, true
	})
	for _, plane := range []string{PlaneDomain, PlaneAdvancedSite} {
		if err := CanBuy(db, root.ID, plane, 7); err != nil {
			t.Fatalf("root account cap on %s: %v", plane, err)
		}
	}
}

func TestConsumeNamedDailyAtomicAndIsolatedFromPublicMailboxDaily(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"domain_mailbox_daily":3,"advanced_lease_daily":2,"public_mailbox_daily":9}`)
	user := quotaUser(t, db, func(u *models.User) {
		u.PublicMailboxToday = 4
		u.PublicMailboxDate = time.Now().Local().Format("2006-01-02")
	})

	if err := Consume(db, user.ID, DimDomainMailboxDaily, 3); err != nil {
		t.Fatalf("consume domain daily n=3: %v", err)
	}
	requireExhausted(t, Consume(db, user.ID, DimDomainMailboxDaily, 1), DimDomainMailboxDaily)

	if err := Consume(db, user.ID, DimAdvancedLeaseDaily, 2); err != nil {
		t.Fatalf("consume advanced lease daily: %v", err)
	}
	requireExhausted(t, Consume(db, user.ID, DimAdvancedLeaseDaily, 1), DimAdvancedLeaseDaily)

	var fresh models.User
	if err := db.First(&fresh, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if fresh.DomainMailboxToday != 3 {
		t.Fatalf("DomainMailboxToday = %d, want 3", fresh.DomainMailboxToday)
	}
	if fresh.AdvancedLeaseToday != 2 {
		t.Fatalf("AdvancedLeaseToday = %d, want 2", fresh.AdvancedLeaseToday)
	}
	if fresh.PublicMailboxToday != 4 {
		t.Fatalf("PublicMailboxToday = %d, want 4 (isolated)", fresh.PublicMailboxToday)
	}
}

func TestCanBuyRejectsOverRemainingWithoutConsume(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"mailboxes_total":1,"domain_mailbox_daily":5}`)
	user := quotaUser(t, db, nil)
	now := time.Now()
	expired := now.Add(-time.Hour)
	if err := db.Create(&models.Mailbox{OwnerID: user.ID, Email: "live@count.test", LocalPart: "live", Host: "count.test"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.Mailbox{OwnerID: user.ID, Email: "old@count.test", LocalPart: "old", Host: "count.test", ExpiresAt: &expired}).Error; err != nil {
		t.Fatal(err)
	}
	requireExhausted(t, CanBuy(db, user.ID, PlaneDomain, 1), DimMailboxesTotal)

	if err := Consume(db, user.ID, DimDomainMailboxDaily, 1); err != nil {
		t.Fatal(err)
	}
	var after models.User
	if err := db.First(&after, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if after.DomainMailboxToday != 1 {
		t.Fatalf("DomainMailboxToday = %d after later consume, want 1", after.DomainMailboxToday)
	}
}

func TestCanBuyCountsForfeitMailboxes(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"mailboxes_total":2,"domain_mailbox_daily":10}`)
	user := quotaUser(t, db, func(u *models.User) {
		u.QuotaForfeitMailboxes = 2
	})
	requireExhausted(t, CanBuy(db, user.ID, PlaneDomain, 1), DimMailboxesTotal)
}

func TestPurchaseLeaseCountUsesAbsoluteExpiry(t *testing.T) {
	db := openQuotaTestDB(t)
	user := quotaUser(t, db, nil)
	now := time.Date(2026, 7, 1, 12, 0, 0, 0, time.UTC)
	expires := now.In(time.FixedZone("east", 8*3600))
	lease := models.RemotePoolAssignment{
		UserID: user.ID, Status: models.RemoteAssignmentStatusActive,
		AssignedAt: now.Add(-time.Hour), ExpiresAt: &expires,
	}
	if err := db.Create(&lease).Error; err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		at   time.Time
		want int64
	}{{now.Add(-time.Second), 1}, {now, 0}} {
		if got, err := CountActiveUnexpiredLeases(db, user.ID, tc.at); err != nil || got != tc.want {
			t.Fatalf("active leases at %v = %d, want %d: %v", tc.at, got, tc.want, err)
		}
	}
}

func TestCountUnexpiredMailboxesSkipsExpired(t *testing.T) {
	db := openQuotaTestDB(t)
	user := quotaUser(t, db, nil)
	now := time.Date(2026, 7, 1, 12, 0, 0, 0, time.UTC)
	expired := now.Add(-time.Minute).In(time.FixedZone("east", 8*3600))
	future := now.Add(time.Hour)
	if err := db.Create(&models.Mailbox{OwnerID: user.ID, Email: "a@x.test", LocalPart: "a", Host: "x.test"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.Mailbox{OwnerID: user.ID, Email: "b@x.test", LocalPart: "b", Host: "x.test", ExpiresAt: &future}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.Mailbox{OwnerID: user.ID, Email: "c@x.test", LocalPart: "c", Host: "x.test", ExpiresAt: &expired}).Error; err != nil {
		t.Fatal(err)
	}
	n, err := CountUnexpiredMailboxes(db, user.ID, now)
	if err != nil {
		t.Fatal(err)
	}
	if n != 2 {
		t.Fatalf("unexpired = %d, want 2", n)
	}
}
