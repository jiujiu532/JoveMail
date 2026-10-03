package quota

import (
	"testing"
	"time"

	"jovemail/internal/models"
)

func TestConsumeNamedDailyAtomicAndIsolatedFromPublicMailboxDaily(t *testing.T) {
	db := openQuotaTestDB(t)
	if err := db.AutoMigrate(&models.RemotePoolAssignment{}, &models.PublicMailbox{}); err != nil {
		t.Fatal(err)
	}
	seedPlan(t, db, models.PlanCodeFree, `{"domain_mailbox_daily":3,"advanced_lease_daily":2,"public_box_daily":2,"public_mailbox_daily":9}`)
	user := quotaUser(t, db, func(u *models.User) {
		u.PublicMailboxToday = 4
		u.PublicMailboxDate = time.Now().Local().Format("2006-01-02")
	})

	if err := Consume(db, user.ID, DimDomainMailboxDaily, 3); err != nil {
		t.Fatalf("consume domain daily n=3: %v", err)
	}
	requireExhausted(t, Consume(db, user.ID, DimDomainMailboxDaily, 1), DimDomainMailboxDaily)

	if err := Consume(db, user.ID, DimPublicBoxDaily, 2); err != nil {
		t.Fatalf("consume public box daily: %v", err)
	}
	requireExhausted(t, Consume(db, user.ID, DimPublicBoxDaily, 1), DimPublicBoxDaily)

	var fresh models.User
	if err := db.First(&fresh, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if fresh.DomainMailboxToday != 3 {
		t.Fatalf("DomainMailboxToday = %d, want 3", fresh.DomainMailboxToday)
	}
	if fresh.PublicBoxToday != 2 {
		t.Fatalf("PublicBoxToday = %d, want 2", fresh.PublicBoxToday)
	}
	if fresh.PublicMailboxToday != 4 {
		t.Fatalf("PublicMailboxToday = %d, want 4 (isolated)", fresh.PublicMailboxToday)
	}
}

func TestCanBuyRejectsOverRemainingWithoutConsume(t *testing.T) {
	db := openQuotaTestDB(t)
	if err := db.AutoMigrate(&models.RemotePoolAssignment{}, &models.PublicMailbox{}); err != nil {
		t.Fatal(err)
	}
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
	if err := db.AutoMigrate(&models.RemotePoolAssignment{}, &models.PublicMailbox{}); err != nil {
		t.Fatal(err)
	}
	seedPlan(t, db, models.PlanCodeFree, `{"mailboxes_total":2,"domain_mailbox_daily":10}`)
	user := quotaUser(t, db, func(u *models.User) {
		u.QuotaForfeitMailboxes = 2
	})
	requireExhausted(t, CanBuy(db, user.ID, PlaneDomain, 1), DimMailboxesTotal)
}

func TestCountUnexpiredMailboxesSkipsExpired(t *testing.T) {
	db := openQuotaTestDB(t)
	user := quotaUser(t, db, nil)
	now := time.Now()
	expired := now.Add(-time.Minute)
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
