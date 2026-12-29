package pgtest

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"jovemail/internal/billing"
	appdb "jovemail/internal/db"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/remotepool"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// 先锁住目标行，再确认两条业务连接都进入阻塞链。释放行锁后等待事务结束。
func raceOnRow(t *testing.T, db *gorm.DB, row any, run func(*gorm.DB, int) error) [2]error {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	db = db.WithContext(ctx)
	var errs [2]error
	requirePG(t, db.Connection(func(first *gorm.DB) error {
		return db.Connection(func(second *gorm.DB) error {
			conns := [2]*gorm.DB{first, second}
			var pids [2]int
			for i, conn := range conns {
				if err := conn.Session(&gorm.Session{}).Raw("SELECT pg_backend_pid()").Row().Scan(&pids[i]); err != nil {
					return err
				}
			}
			var done sync.WaitGroup
			defer done.Wait()
			return db.Transaction(func(lock *gorm.DB) error {
				var blocker int
				if err := lock.Model(row).Where(row).Select("pg_backend_pid()").Clauses(clause.Locking{Strength: "UPDATE"}).Row().Scan(&blocker); err != nil {
					return err
				}
				for i, conn := range conns {
					done.Go(func() { errs[i] = run(conn, i) })
				}
				waitCtx, stop := context.WithTimeout(ctx, 10*time.Second)
				defer stop()
				return waitForBoth(waitCtx, db, blocker, pids)
			})
		})
	}))
	return errs
}

func TestPostgresWalletCallAndRefund(t *testing.T) {
	db := openPostgres(t)
	u := models.User{Email: "wallet@example.test", Role: models.UserRoleUser, Enabled: true, DailyLimit: 1}
	requirePG(t, db.Create(&u).Error)
	keys := []models.APIKey{{OwnerID: &u.ID, Enabled: true}, {OwnerID: &u.ID, Enabled: true}}
	for i := range keys {
		keys[i].AllowAPIWallet = true
	}
	requirePG(t, db.Create(&keys).Error)
	requirePG(t, db.Transaction(func(tx *gorm.DB) error {
		_, err := billing.GrantReward(tx, u.ID, "award", 1000, 1, 0, 0)
		return err
	}))
	check := func(cents, calls, available int64) {
		t.Helper()
		book, spendable, err := billing.WalletBalances(db, u.ID)
		requirePG(t, err)
		if book.Cents != cents || spendable.Cents != cents || book.Calls != calls || spendable.Calls != available {
			t.Fatalf("book=%+v spendable=%+v want cents=%d calls=%d available=%d", book, spendable, cents, calls, available)
		}
	}
	reserve := func() models.APICallHold {
		t.Helper()
		h, err := billing.ReserveCall(db, u.ID, keys[0].ID, "/api/emails", "GET")
		requirePG(t, err)
		return h
	}
	// 预占使用真实时钟。临近日切时从下一天开始，避免争用期间套餐额度重置。
	if until := time.Until(localday.StartOf(time.Now()).AddDate(0, 0, 1)); until < 30*time.Second {
		time.Sleep(until)
	}
	// 先消耗套餐，再验证未受理释放，以及两把 Key 争用最后一次钱包余额。
	requirePG(t, billing.FinishCall(db, reserve(), true))
	hold := reserve()
	check(1000, 1, 0)
	requirePG(t, billing.FinishCall(db, hold, false))
	check(1000, 1, 1)
	var holds [2]models.APICallHold
	errs := raceOnRow(t, db, &models.User{ID: u.ID}, func(conn *gorm.DB, i int) error {
		h, err := billing.ReserveCall(conn, u.ID, keys[i].ID, "/api/emails", "GET")
		holds[i] = h
		return err
	})
	winner := 0
	if errs[0] != nil {
		winner = 1
	}
	requirePG(t, errs[winner])
	if !quota.IsQuotaExhausted(errs[1-winner]) {
		t.Fatalf("last wallet call: %v", errs)
	}
	for range 2 {
		requirePG(t, billing.FinishCall(db, holds[winner], true))
	}
	check(1000, 0, 0)
	requirePG(t, db.First(&u, u.ID).Error)
	var logs int64
	requirePG(t, db.Model(&models.APIUsageLog{}).Where("user_id = ?", u.ID).Count(&logs).Error)
	if u.TotalUsed != 2 || u.UsedToday != 1 || u.MonthUsed != 1 || logs != 2 {
		t.Fatalf("total=%d plan day/month=%d/%d logs=%d", u.TotalUsed, u.UsedToday, u.MonthUsed, logs)
	}

	var original uint
	for i := range 2 {
		requirePG(t, db.Transaction(func(tx *gorm.DB) error {
			op, fresh, err := billing.PendingDelivery(tx, u.ID, "delivery-1", 500, true)
			if err != nil {
				return err
			}
			if fresh != (i == 0) || op.ID == 0 || (i == 1 && op.ID != original) {
				t.Errorf("delivery attempt %d: fresh=%v id=%d original=%d", i, fresh, op.ID, original)
			}
			original = op.ID
			return nil
		}))
	}
	if err := billing.SettleDelivery(db, u.ID, original, nil, 0, "unknown"); !errors.Is(err, billing.ErrUnconfirmed) {
		t.Fatalf("unconfirmed: %v", err)
	}
	check(500, 0, 0)
	due := int64(300)
	for range 2 {
		requirePG(t, billing.SettleDelivery(db, u.ID, original, &due, 0, "partial"))
	}
	due = 0
	if err := billing.SettleDelivery(db, u.ID, original, &due, 0, "conflict"); !errors.Is(err, billing.ErrReplayConflict) {
		t.Fatalf("conflicting refund: %v", err)
	}
	check(700, 0, 0)
	var entries []models.CreditLedger
	requirePG(t, db.Where("operation_id = ?", original).Order("id").Find(&entries).Error)
	if len(entries) != 2 || entries[0].DeltaCents != -500 || entries[1].Reason != "refund" || entries[1].DeltaCents != 200 {
		t.Fatalf("expected one debit and one partial refund for operation %d", original)
	}
}

// 第二个事务可能排在第一个事务后面，直接和间接阻塞都计入。
func waitForBoth(ctx context.Context, db *gorm.DB, blocker int, pids [2]int) error {
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for {
		var waiting int
		err := db.WithContext(ctx).Raw(`WITH RECURSIVE blocked(pid) AS (
			SELECT CAST(? AS integer)
			UNION
			SELECT a.pid FROM pg_stat_activity a JOIN blocked b ON b.pid = ANY(pg_blocking_pids(a.pid))
			WHERE a.datname = current_database()
		) SELECT count(*) FROM blocked WHERE pid IN (?, ?)`, blocker, pids[0], pids[1]).Scan(&waiting).Error
		if err != nil || waiting == 2 {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
}

func TestPostgresConcurrentPlanRenewals(t *testing.T) {
	db := openPostgres(t)
	// 显式写入 UTC site_calendar，确保会员自然日历天续期在任何 DST 宿主环境上与 base.AddDate(0, 0, 60) 精确对齐。
	now := time.Now().UTC().Truncate(time.Second)
	cal, _, calErr := appdb.ConfirmSiteCalendar(db, "UTC", nil, models.SiteCalendarSourceInstall, now)
	requirePG(t, calErr)
	var plan models.Plan
	requirePG(t, db.First(&plan, "code = ?", models.PlanCodePlus).Error)
	if plan.CurrentBenefitID == nil || *plan.CurrentBenefitID == 0 {
		t.Fatal("plus plan missing current_benefit_id")
	}
	u := models.User{Email: "renew@example.test", Role: models.UserRoleUser, Enabled: true}
	requirePG(t, db.Create(&u).Error)
	initDays := int64(10)
	initGrant, err := quota.GrantEntitlement(db, cal, quota.GrantRequest{
		UserID: u.ID, PlanID: plan.ID, BenefitID: *plan.CurrentBenefitID,
		SourceKind: models.EntitlementSourceRootAssignment, SourceID: "pg-init-10d",
		TermKind: models.EntitlementTermFinite, DurationDays: &initDays, DurationPolicy: models.DurationPolicyCalendarDays,
		GrantedAt: now,
	})
	requirePG(t, err)
	base := initGrant.Schedule.EndAt.UTC()

	orders := []models.Order{{OrderNo: "renew-a"}, {OrderNo: "renew-b"}}
	for i := range orders {
		o := &orders[i]
		o.Kind = "plan"
		o.UserID, o.PlanID, o.AmountCents = u.ID, plan.ID, plan.PriceMonthlyCents
		o.BenefitID = plan.CurrentBenefitID
		o.ConfirmedDurationDays = 30
		o.DurationPolicy = models.DurationPolicyCalendarDays
		o.SaleConfigRev = plan.ConfigRev
		o.Duration, o.Provider, o.Status = models.OrderDurationMonthly, models.PaymentProviderEpay, models.OrderStatusPending
		o.ExpireAt = now.Add(time.Hour)
	}
	requirePG(t, db.Create(&orders).Error)
	var results [2]billing.FulfillResult
	errs := raceOnRow(t, db, &models.User{ID: u.ID}, func(conn *gorm.DB, i int) error {
		no := orders[i].OrderNo
		_, result, err := billing.FulfillOrder(conn, no, "trade-"+no)
		results[i] = result
		return err
	})
	for i, o := range orders {
		requirePG(t, errs[i])
		if results[i] != billing.FulfillNew {
			t.Fatalf("%s fulfillment=%v", o.OrderNo, results[i])
		}
		_, result, err := billing.FulfillOrder(db, o.OrderNo, "trade-"+o.OrderNo)
		requirePG(t, err)
		if result != billing.FulfillAlready {
			t.Fatalf("%s replay=%v", o.OrderNo, result)
		}
	}
	var scheds []models.MembershipSchedule
	requirePG(t, db.Where("user_id = ? AND plan_id = ? AND lane = ?", u.ID, plan.ID, models.EntitlementLaneTimed).Order("sequence ASC").Find(&scheds).Error)
	if len(scheds) != 3 {
		t.Fatalf("timed schedules = %d, want 3", len(scheds))
	}
	want := base.AddDate(0, 0, 60)
	proj, err := quota.ResolveMembershipAt(db, &u, now.Add(time.Second))
	requirePG(t, err)
	if proj.TimedQueueEnd == nil || !proj.TimedQueueEnd.Equal(want) {
		t.Fatalf("timed_queue_end=%v want=%v", proj.TimedQueueEnd, want)
	}
	var current models.User
	requirePG(t, db.First(&current, u.ID).Error)
	if current.PlanID != nil || current.PlanExpiresAt != nil {
		t.Fatalf("legacy users.plan_id/plan_expires_at must stay nil, got %v / %v", current.PlanID, current.PlanExpiresAt)
	}
}

func TestPostgresLastInventoryHandover(t *testing.T) {
	db := openPostgres(t)
	users := []models.User{{Email: "owner@example.test"}, {Email: "a@example.test"}, {Email: "b@example.test"}}
	for i := range users {
		users[i].Role, users[i].Enabled = models.UserRoleUser, true
	}
	requirePG(t, db.Create(&users).Error)
	pool := models.RemotePool{Family: models.RemoteFamilyOutlook, Name: "outlook", Enabled: true}
	requirePG(t, db.Create(&pool).Error)
	box := models.RemoteConnection{
		OwnerID: users[0].ID, PoolID: &pool.ID, AccessMode: models.RemoteAccessModePool,
		Address: "only@example.test", ProviderKind: "microsoft_graph", Status: "ready",
		InventoryStatus: models.RemotePoolInventoryAvailable,
	}
	requirePG(t, db.Create(&box).Error)
	errs := raceOnRow(t, db, &models.RemoteConnection{ID: box.ID}, func(conn *gorm.DB, i int) error {
		_, err := remotepool.NewService(conn).AssignManyFor(users[i+1].ID, pool.Family, 1, time.Hour)
		return err
	})
	winner := 0
	if errs[0] != nil {
		winner = 1
	}
	requirePG(t, errs[winner])
	if !errors.Is(errs[1-winner], remotepool.ErrInsufficientInventory) {
		t.Fatalf("last inventory: %v", errs)
	}
	var leases []models.RemotePoolAssignment
	requirePG(t, db.Where("remote_connection_id = ?", box.ID).Find(&leases).Error)
	if len(leases) != 1 || leases[0].UserID != users[winner+1].ID || leases[0].ExpiresAt == nil || leases[0].ExpiresAt.Sub(leases[0].AssignedAt) != time.Hour {
		t.Fatal("expected one fixed-term lease for the winner")
	}
	old := leases[0]
	access, err := models.LookupAccessibleRemoteConnection(db, old.UserID, box.ID, pool.Family)
	requirePG(t, err)
	requirePG(t, remotepool.BeginRead(db, access))
	svc := remotepool.NewService(db)
	requirePG(t, svc.Return(old.ID))
	if _, err := svc.AssignManyFor(old.UserID, pool.Family, 1, time.Hour); !errors.Is(err, remotepool.ErrInsufficientInventory) {
		t.Fatalf("rented during handover: %v", err)
	}
	if err := remotepool.FinishRead(db, access, true); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("stale read: %v", err)
	}
	next, err := svc.AssignManyFor(old.UserID, pool.Family, 1, time.Hour)
	requirePG(t, err)
	if len(next) != 1 || next[0].RemoteConnectionID != box.ID || next[0].ID == old.ID || next[0].Generation != old.Generation+1 {
		t.Fatal("same-user rerental must start a new lease and generation")
	}
}
