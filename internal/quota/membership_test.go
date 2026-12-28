package quota

import (
	"testing"
	"time"

	"jovemail/internal/models"
)

func TestAdminFloorAndPersonalOverrideNeverGrantPermissions(t *testing.T) {
	db := openQuotaTestDB(t)
	free := seedPlan(t, db, models.PlanCodeFree, `{"mailboxes_total":10,"domain_mailbox_daily":5,"api_keys":2,"api_call_daily":200,"api_call_monthly":3000,"message_size_mb":5,"storage_bytes":100,"webhooks":1}`)
	plus := seedPlan(t, db, models.PlanCodePlus, `{"mailboxes_total":100,"domain_mailbox_daily":50,"api_keys":10,"api_call_daily":5000,"api_call_monthly":100000,"message_size_mb":25,"storage_bytes":1000,"webhooks":0}`)
	seedPlan(t, db, models.PlanCodePro, `{"mailboxes_total":500,"domain_mailbox_daily":30,"api_keys":30,"api_call_daily":30000,"api_call_monthly":800000}`)
	maxPlan := seedPlan(t, db, models.PlanCodeMax, `{"mailboxes_total":0,"domain_mailbox_daily":0,"api_keys":0,"api_call_daily":0,"api_call_monthly":0}`)
	custom := seedPlan(t, db, "custom", `{"mailboxes_total":800,"domain_mailbox_daily":3,"api_keys":7,"api_call_daily":30000,"api_call_monthly":900000}`)
	if err := db.Model(&custom).Update("tier", 4).Error; err != nil {
		t.Fatal(err)
	}
	admin := func(email string) models.User {
		return quotaUser(t, db, func(u *models.User) {
			u.Email = email
			u.Role = models.UserRoleAdmin
			u.AdminPermissions = models.AdminPermissions{models.AdminOrders}
		})
	}
	a, b := admin("one@example.test"), admin("two@example.test")
	ordinary := quotaUser(t, db, func(u *models.User) { u.PlanID = &custom.ID })
	check := func(u models.User, dim Dimension, want int64) {
		t.Helper()
		eff, err := ResolveDimension(db, u.ID, dim)
		if err != nil || eff.Limit != want {
			t.Fatalf("user %d %s = %d, want %d err %v", u.ID, dim, eff.Limit, want, err)
		}
	}
	for _, u := range []models.User{a, b} {
		if IsRoot(&u) || !u.HasAdminPermission(models.AdminOrders) || u.HasAdminPermission(models.AdminUsers) {
			t.Fatal("unexpected administrator permissions")
		}
		p, _, err := MembershipAt(db, &u, time.Now())
		if err != nil || p == nil || p.ID != free.ID {
			t.Fatalf("floor changed actual membership: %v", err)
		}
		check(u, DimDomainMailboxDaily, 50)
		check(u, DimMailboxesTotal, 100)
		check(u, DimAPIKeys, 10)
		check(u, DimAPICallDaily, 5000)
		check(u, DimAPICallMonthly, 100000)
		check(u, DimMessageSizeMB, 5)
		check(u, DimStorageBytes, 100)
		check(u, DimWebhooks, 1)
	}
	if ordinary.HasAdminPermission(models.AdminOrders) || IsRoot(&ordinary) {
		t.Fatal("large membership granted management access")
	}
	check(ordinary, DimMailboxesTotal, 800)
	check(ordinary, DimDomainMailboxDaily, 3)
	if err := db.Model(&b).Update("plan_id", custom.ID).Error; err != nil {
		t.Fatal(err)
	}
	check(b, DimMailboxesTotal, 800)
	check(b, DimDomainMailboxDaily, 50)
	check(b, DimAPICallDaily, 30000)
	expired := time.Now().Add(-time.Minute)
	for _, override := range []models.UserQuotaOverride{
		{UserID: a.ID, Dimension: string(DimAPICallDaily), Limit: 300},
		{UserID: b.ID, Dimension: string(DimAPICallDaily), Limit: 60000},
		{UserID: b.ID, Dimension: string(DimAPIKeys), Limit: 0},
		{UserID: b.ID, Dimension: string(DimDomainMailboxDaily), Limit: 1, ExpiresAt: &expired},
	} {
		if err := db.Create(&override).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Create(&models.UserAddonGrant{UserID: a.ID, Dimension: string(DimAPIKeys), Extra: 5, ExpiresAt: time.Now().Add(time.Hour)}).Error; err != nil {
		t.Fatal(err)
	}
	check(a, DimAPIKeys, 15)
	if err := db.Model(&plus).Update("is_active", false).Error; err != nil {
		t.Fatal(err)
	}
	check(a, DimAPIKeys, 7)
	check(b, DimDomainMailboxDaily, 3)
	if err := db.Model(&plus).Update("is_active", true).Error; err != nil {
		t.Fatal(err)
	}
	check(a, DimAPICallDaily, 300)
	check(b, DimAPICallDaily, 60000)
	check(b, DimAPIKeys, 0)
	check(b, DimDomainMailboxDaily, 50)
	if err := Consume(db, a.ID, DimDomainMailboxDaily, 50); err != nil {
		t.Fatal(err)
	}
	requireExhausted(t, Consume(db, a.ID, DimDomainMailboxDaily, 1), DimDomainMailboxDaily)
	if err := db.Model(&a).Select("AdminPermissions").Updates(models.User{AdminPermissions: models.AdminPermissions{models.AdminOrders, models.AdminDomains}}).Error; err != nil {
		t.Fatal(err)
	}
	check(a, DimMailboxesTotal, 100)
	if err := db.Model(&a).Update("role", models.UserRoleUser).Error; err != nil {
		t.Fatal(err)
	}
	check(a, DimMailboxesTotal, 10)
	check(a, DimDomainMailboxDaily, 5)
	check(a, DimAPICallDaily, 300)
	if err := db.Model(&b).Update("plan_id", maxPlan.ID).Error; err != nil {
		t.Fatal(err)
	}
	check(b, DimMailboxesTotal, 0)
}

func TestAdminFloorRequiresBusinessAdminPermission(t *testing.T) {
	db := openQuotaTestDB(t)
	seedPlan(t, db, models.PlanCodeFree, `{"mailboxes_total":10,"domain_mailbox_daily":5,"api_call_daily":200}`)
	seedPlan(t, db, models.PlanCodePlus, `{"mailboxes_total":100,"domain_mailbox_daily":50,"api_call_daily":5000}`)

	emptyPermAdmin := quotaUser(t, db, func(u *models.User) {
		u.Email = "empty-perm-admin@example.test"
		u.Role = models.UserRoleAdmin
		u.AdminPermissions = models.AdminPermissions{}
	})
	exportsOnlyAdmin := quotaUser(t, db, func(u *models.User) {
		u.Email = "exports-only-admin@example.test"
		u.Role = models.UserRoleAdmin
		u.AdminPermissions = models.AdminPermissions{models.AdminExports}
	})
	businessAdmin := quotaUser(t, db, func(u *models.User) {
		u.Email = "business-admin@example.test"
		u.Role = models.UserRoleAdmin
		u.AdminPermissions = models.AdminPermissions{models.AdminTransactions, models.AdminExports}
	})

	assertLimits := func(label string, userID uint, wantBoxes, wantDaily, wantAPIDaily int64) {
		t.Helper()
		for _, tc := range []struct {
			dim  Dimension
			want int64
		}{
			{DimMailboxesTotal, wantBoxes},
			{DimDomainMailboxDaily, wantDaily},
			{DimAPICallDaily, wantAPIDaily},
		} {
			eff, err := ResolveDimension(db, userID, tc.dim)
			if err != nil {
				t.Fatalf("%s resolve %s: %v", label, tc.dim, err)
			}
			if eff.Limit != tc.want {
				t.Fatalf("%s %s = %d, want %d", label, tc.dim, eff.Limit, tc.want)
			}
		}
	}

	// 空权限与仅 exports 的脏管理员账号不得享有 Plus 保底，维持 Free 档上限。
	assertLimits("empty-perm-admin", emptyPermAdmin.ID, 10, 5, 200)
	assertLimits("exports-only-admin", exportsOnlyAdmin.ID, 10, 5, 200)
	// 拥有业务管理权限的管理员照常享有 Plus 保底。
	assertLimits("business-admin", businessAdmin.ID, 100, 50, 5000)
}

func TestPaidTierPriorityAndFreeFallback(t *testing.T) {
	db := openQuotaTestDB(t)
	now := time.Date(2026, 12, 31, 20, 0, 0, 0, time.Local)
	u := quotaUser(t, db, nil)
	for i, code := range []string{models.PlanCodeFree, models.PlanCodePlus, models.PlanCodePro, models.PlanCodeMax, "custom"} {
		plan := seedPlan(t, db, code, `{}`)
		if i == 0 {
			continue
		}
		if i == 4 {
			if err := db.Model(&plan).Updates(map[string]any{"tier": 4, "is_active": false}).Error; err != nil {
				t.Fatal(err)
			}
		}
		expires := now.AddDate(0, 0, 5-i)
		if err := db.Create(&models.UserPlanGrant{UserID: u.ID, PlanID: plan.ID, ExpiresAt: &expires}).Error; err != nil {
			t.Fatal(err)
		}
	}
	for day, code := range []string{"custom", models.PlanCodeMax, models.PlanCodePro, models.PlanCodePlus, models.PlanCodeFree} {
		chosen, expiry, err := MembershipAt(db, &u, now.AddDate(0, 0, day))
		if err != nil || chosen == nil || chosen.Code != code || (expiry == nil) != (day == 4) {
			t.Fatalf("day=%d want=%s expiry=%v err=%v", day, code, expiry, err)
		}
	}
}

func TestMembershipFilterMatchesGrantAndAssignmentAtSameInstant(t *testing.T) {
	db := openQuotaTestDB(t)
	now := time.Date(2026, 12, 10, 10, 0, 0, 0, time.FixedZone("site", 8*3600))
	until := now.Add(time.Hour).UTC()
	free := seedPlan(t, db, models.PlanCodeFree, `{}`)
	first := seedPlan(t, db, "custom", `{}`)
	second := seedPlan(t, db, models.PlanCodePlus, `{}`)
	user := quotaUser(t, db, func(u *models.User) { u.PlanID = &first.ID; u.PlanExpiresAt = &until })
	if err := db.Create(&models.UserPlanGrant{UserID: user.ID, PlanID: second.ID}).Error; err != nil {
		t.Fatal(err)
	}
	plans, err := LoadMembershipCatalog(db)
	if err != nil {
		t.Fatal(err)
	}
	for _, at := range []time.Time{now, until} {
		plan, _, err := MembershipAt(db, &user, at)
		if err != nil || plan == nil {
			t.Fatal(err)
		}
		for _, id := range []uint{first.ID, second.ID, free.ID} {
			var count int64
			if err := plans.FilterUsersAt(db.Model(&models.User{}).Where("id=?", user.ID), id, at).Count(&count).Error; err != nil || (count == 1) != (id == plan.ID) {
				t.Fatalf("at=%s plan=%d filter=%d count=%d err=%v", at, plan.ID, id, count, err)
			}
		}
	}
}
