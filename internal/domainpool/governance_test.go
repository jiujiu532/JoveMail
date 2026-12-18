package domainpool

import (
	"testing"
	"time"

	"gorm.io/gorm"
	"jovemail/internal/models"
)

func newDonor(t *testing.T, db *gorm.DB, address string) models.User {
	t.Helper()
	u := models.User{Email: address, Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&u).Error; err != nil {
		t.Fatal(err)
	}
	return u
}
func newDonationDomain(t *testing.T, db *gorm.DB, id uint, name string) models.Domain {
	t.Helper()
	d := models.Domain{Domain: name, OwnerID: &id, Mode: models.DomainModePrivate, Active: true, MXVerified: true, WildcardEnabled: true, WildcardRequested: true}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	return d
}

func TestDonationRequiresBothMXAndRegisteredTwoLabels(t *testing.T) {
	db := donateTestDB(t)
	user := newDonor(t, db, "donor@example.test")
	for _, name := range []string{"mail.example.com", "example.co.uk", "example.com.cn", "co.uk", "github.io", "unknown.invalid", "-bad.com", "bad_name.com", "example.com", "example.cn"} {
		d := newDonationDomain(t, db, user.ID, name)
		if name == "example.com" || name == "example.cn" {
			if err := db.Model(&d).Update("wildcard_enabled", false).Error; err != nil {
				t.Fatal(err)
			}
		}
		err := db.Transaction(func(tx *gorm.DB) error { _, err := DonateDomain(tx, user, d); return err })
		if err == nil {
			t.Errorf("unexpected admission for %s", name)
		}
	}
}

func TestFirstQualifiedDomainStartsGrowthImmediately(t *testing.T) {
	db := donateTestDB(t)
	u := newDonor(t, db, "growth@example.test")
	d := newDonationDomain(t, db, u.ID, "growth-example.com")
	l := admit(t, db, u, d, start)
	if got := summary(t, db, u.ID, l.EligibleFrom.Add(-time.Second)); got.Growing || got.GrowthDays != 0 {
		t.Fatal(got)
	}
	if got := summary(t, db, u.ID, l.EligibleFrom); !got.Growing || got.GrowthDays != 0 || got.DrawsAvailable != 0 {
		t.Fatalf("growth must start independently of the grant job: %+v", got)
	}
	if err := ProcessDue(db, l.EligibleFrom); err != nil {
		t.Fatal(err)
	}
	if got := summary(t, db, u.ID, l.EligibleFrom); !got.Growing || got.GrowthDays != 0 || got.DrawsAvailable != 3 {
		t.Fatal(got)
	}
	if got := summary(t, db, u.ID, l.EligibleFrom.Add(day)); !got.Growing || got.GrowthDays != 1 {
		t.Fatal(got)
	}
}

func TestLateSettlementCannotRewindGrowthAfterRecovery(t *testing.T) {
	db := donateTestDB(t)
	u := newDonor(t, db, "delayed@example.test")
	d := newDonationDomain(t, db, u.ID, "delayed-example.com")
	l := admit(t, db, u, d, start)
	paused := l.EligibleFrom.Add(12 * time.Hour)
	resumed := paused.Add(2 * day)
	health(t, db, d, false, true, paused)
	health(t, db, d, true, true, resumed)
	// 维护任务在暂停前取时，等到恢复之后才获得账号锁。
	if err := ProcessDue(db, l.EligibleFrom.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if got := summary(t, db, u.ID, resumed.Add(12*time.Hour-time.Second)); got.GrowthDays != 0 || got.DrawsAvailable != 3 {
		t.Fatalf("growth counted the pause: %+v", got)
	}
	if got := summary(t, db, u.ID, resumed.Add(12*time.Hour)); got.GrowthDays != 1 || !got.Growing {
		t.Fatalf("lost the first half day: %+v", got)
	}
}

func TestAdminExitPreservesRecipientMailbox(t *testing.T) {
	db := donateTestDB(t)
	u := newDonor(t, db, "donor@example.test")
	other := newDonor(t, db, "recipient@example.test")
	d := newDonationDomain(t, db, u.ID, "example.com")
	if err := db.Transaction(func(tx *gorm.DB) error { _, err := DonateDomain(tx, u, d); return err }); err != nil {
		t.Fatal(err)
	}
	box := models.Mailbox{OwnerID: other.ID, DomainID: d.ID, Email: "other@example.com", Host: d.Domain, LocalPart: "other"}
	if err := db.Create(&box).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Transaction(func(tx *gorm.DB) error { return ExitAt(tx, d, models.DonateWipeReasonAdmin, tx.NowFunc()) }); err != nil {
		t.Fatal(err)
	}
	if err := db.First(&box, box.ID).Error; err != nil {
		t.Fatalf("recipient mailbox lost: %v", err)
	}
}
