package pgtest

import (
	"errors"
	"sync"
	"testing"
	"time"

	"jovemail/internal/billing"
	"jovemail/internal/db"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/quota"

	"gorm.io/gorm"
)

func TestPostgresSiteCalendarConstraintsAndIdempotency(t *testing.T) {
	name := createTestDatabase(t)
	conn := connectPostgres(t, name)
	// 双次启动 AutoMigrate（含跨连接重启）必须幂等保留 site_calendar 与 calendar_job_runs 约束。
	requirePG(t, db.AutoMigrate(conn))
	reconnected := connectPostgres(t, name)
	requirePG(t, db.AutoMigrate(reconnected))

	// 1. id=1 / 空白时区名 / 非法 source 的数据库级 CHECK 约束全部生效。
	if err := reconnected.Exec(
		`INSERT INTO site_calendar (id, timezone_name, confirmed_at, source, rules_build) VALUES (2, 'UTC', NOW(), 'install', 'test')`,
	).Error; err == nil {
		t.Fatal("expected CHECK (id = 1) violation when inserting id=2 into site_calendar")
	}
	if err := reconnected.Exec(
		`INSERT INTO site_calendar (id, timezone_name, confirmed_at, source, rules_build) VALUES (1, '   ', NOW(), 'install', 'test')`,
	).Error; err == nil {
		t.Fatal("expected CHECK (length(btrim(timezone_name)) > 0) violation for blank timezone")
	}
	if err := reconnected.Exec(
		`INSERT INTO site_calendar (id, timezone_name, confirmed_at, source, rules_build) VALUES (1, 'UTC', NOW(), 'online_patch', 'test')`,
	).Error; err == nil {
		t.Fatal("expected source CHECK violation for online_patch")
	}

	// 2. 并发双确认：仅允许 1 个成功、另 1 个收到 ErrSiteCalendarAlreadyConfirmed。
	confirmedAt := time.Date(2026, 3, 31, 15, 0, 0, 0, time.UTC)
	var confirmWG sync.WaitGroup
	confirmErrs := make([]error, 2)
	tzChoices := []string{"Asia/Shanghai", "UTC"}
	for i := 0; i < 2; i++ {
		idx := i
		confirmWG.Add(1)
		go func() {
			defer confirmWG.Done()
			_, _, confirmErrs[idx] = db.ConfirmSiteCalendar(reconnected, tzChoices[idx], nil, models.SiteCalendarSourceInstall, confirmedAt)
		}()
	}
	confirmWG.Wait()
	var okCount, conflictCount int
	for _, cErr := range confirmErrs {
		switch {
		case cErr == nil:
			okCount++
		case errors.Is(cErr, db.ErrSiteCalendarAlreadyConfirmed):
			conflictCount++
		default:
			t.Fatalf("unexpected concurrent confirm error: %v", cErr)
		}
	}
	if okCount != 1 || conflictCount != 1 {
		t.Fatalf("concurrent double confirm results: ok=%d conflict=%d, want 1/1 (errs=%v)", okCount, conflictCount, confirmErrs)
	}
	winnerCal, _, err := db.LoadSiteCalendar(reconnected)
	requirePG(t, err)

	// 3. 已确认后在事务内再次确认返回 ErrSiteCalendarAlreadyConfirmed 且不中止外层事务。
	err = reconnected.Transaction(func(tx *gorm.DB) error {
		_, _, secondErr := db.ConfirmSiteCalendar(tx, "America/New_York", nil, models.SiteCalendarSourceUpgradeConfirm, confirmedAt.Add(time.Hour))
		if !errors.Is(secondErr, db.ErrSiteCalendarAlreadyConfirmed) {
			t.Fatalf("second confirm err = %v, want ErrSiteCalendarAlreadyConfirmed", secondErr)
		}
		// 事务仍可正常执行查询（ON CONFLICT DO NOTHING 不触发 PG 25P02 aborted transaction）。
		var tz string
		if qErr := tx.Raw("SELECT timezone_name FROM site_calendar WHERE id = 1").Scan(&tz).Error; qErr != nil {
			return qErr
		}
		if tz != winnerCal.Name() {
			t.Fatalf("timezone_name mutated to %q, want %q", tz, winnerCal.Name())
		}
		return nil
	})
	requirePG(t, err)

	// 4. 并发 ClaimCalendarJobRun 仅允许 1 路领取，且支持 failed / 失联租约超时原子接管，但不重跑 succeeded。
	var claimWG sync.WaitGroup
	claimedFlags := make([]bool, 4)
	claimedRuns := make([]*models.CalendarJobRun, 4)
	claimErrs := make([]error, 4)
	for i := 0; i < 4; i++ {
		idx := i
		claimWG.Add(1)
		go func() {
			defer claimWG.Done()
			claimedRuns[idx], claimedFlags[idx], claimErrs[idx] = db.ClaimCalendarJobRunWithLease(
				reconnected, "mx-check-daily", "site", "2024-11-03", confirmedAt, time.Hour,
			)
		}()
	}
	claimWG.Wait()
	var claimedCount int
	var firstRun *models.CalendarJobRun
	for i := 0; i < 4; i++ {
		requirePG(t, claimErrs[i])
		if claimedFlags[i] {
			claimedCount++
			firstRun = claimedRuns[i]
		}
	}
	if claimedCount != 1 || firstRun == nil || firstRun.ID == 0 {
		t.Fatalf("concurrent ClaimCalendarJobRun claimed=%d, want exactly 1", claimedCount)
	}
	// 租约未过期时不可重复领取；超过 1h 失联阈值后允许原子接管。
	if _, again, err := db.ClaimCalendarJobRunWithLease(reconnected, "mx-check-daily", "site", "2024-11-03", confirmedAt.Add(30*time.Minute), time.Hour); err != nil || again {
		t.Fatalf("active lease claim = (%v, %v), want false", again, err)
	}
	staleRun, staleClaimed, err := db.ClaimCalendarJobRunWithLease(reconnected, "mx-check-daily", "site", "2024-11-03", confirmedAt.Add(2*time.Hour), time.Hour)
	requirePG(t, err)
	if !staleClaimed || staleRun == nil || staleRun.ID != firstRun.ID {
		t.Fatalf("stale takeover = (%+v, %v), want takeover on id=%d", staleRun, staleClaimed, firstRun.ID)
	}
	// 标记 failed 后立即允许重试；标记 succeeded 后绝不允许重领。
	requirePG(t, db.FinishCalendarJobRun(reconnected, staleRun.ID, models.CalendarJobStatusFailed, confirmedAt.Add(2*time.Hour+time.Minute)))
	retryRun, retryClaimed, err := db.ClaimCalendarJobRunWithLease(reconnected, "mx-check-daily", "site", "2024-11-03", confirmedAt.Add(2*time.Hour+2*time.Minute), time.Hour)
	requirePG(t, err)
	if !retryClaimed || retryRun == nil {
		t.Fatalf("failed retry claim = (%+v, %v), want claimed", retryRun, retryClaimed)
	}
	requirePG(t, db.FinishCalendarJobRun(reconnected, retryRun.ID, models.CalendarJobStatusSucceeded, confirmedAt.Add(2*time.Hour+3*time.Minute)))
	if _, afterOK, err := db.ClaimCalendarJobRunWithLease(reconnected, "mx-check-daily", "site", "2024-11-03", confirmedAt.Add(10*time.Hour), time.Hour); err != nil || afterOK {
		t.Fatalf("post-success claim = (%v, %v), want false", afterOK, err)
	}
}

func TestPostgresLateCrossMonthSettlementDoesNotPolluteNewMonth(t *testing.T) {
	conn := openPostgres(t)
	shanghai := localday.MustParseTimezone("Asia/Shanghai")
	_, _, err := db.ConfirmSiteCalendar(conn, "Asia/Shanghai", nil, models.SiteCalendarSourceInstall, time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC))
	requirePG(t, err)

	user := models.User{
		Email:         "pg-late-settle@example.test",
		PasswordHash:  "hash",
		EmailVerified: true,
		Role:          models.UserRoleUser,
		Enabled:       true,
	}
	requirePG(t, conn.Create(&user).Error)
	key := models.APIKey{
		OwnerID:   &user.ID,
		Name:      "pg-meter-key",
		KeyPrefix: "key-jovemail-pg-late",
		KeyHash:   "hash",
		Enabled:   true,
	}
	requirePG(t, conn.Create(&key).Error)

	// 3 月末（北京时间 2026-03-31 23:59:50 == UTC 15:59:50）发起预占。
	marEnd := time.Date(2026, 3, 31, 15, 59, 50, 0, time.UTC)
	holdMar, err := billing.ReserveCallWithCalendar(conn, shanghai, user.ID, key.ID, "/api/emails", "GET", marEnd, nil)
	requirePG(t, err)

	// 4 月 1 日（北京时间 2026-04-01 00:00:10 == UTC 16:00:10）发起新请求并先结算，写入 4 月新桶。
	aprStart := time.Date(2026, 3, 31, 16, 0, 10, 0, time.UTC)
	holdApr, err := billing.ReserveCallWithCalendar(conn, shanghai, user.ID, key.ID, "/api/emails", "GET", aprStart, nil)
	requirePG(t, err)
	requirePG(t, billing.FinishCallWithCalendar(conn, shanghai, holdApr, true))

	// 3 月旧预占在 4 月迟到结算：不得冲掉或污染 4 月新桶。
	requirePG(t, billing.FinishCallWithCalendar(conn, shanghai, holdMar, true))

	var refreshedUser models.User
	requirePG(t, conn.First(&refreshedUser, user.ID).Error)
	if refreshedUser.MonthKey != "2026-04" || refreshedUser.MonthUsed != 1 {
		t.Fatalf("user month bucket polluted: key=%q used=%d, want 2026-04 / 1", refreshedUser.MonthKey, refreshedUser.MonthUsed)
	}
	if refreshedUser.UsedToday != 1 || refreshedUser.TotalUsed != 2 {
		t.Fatalf("user day/total counters = %d/%d, want 1/2", refreshedUser.UsedToday, refreshedUser.TotalUsed)
	}
	if refreshedUser.LastUsedAt == nil || !refreshedUser.LastUsedAt.Equal(aprStart) {
		t.Fatalf("user last_used_at rolled back: %v, want %v", refreshedUser.LastUsedAt, aprStart)
	}

	var refreshedKey models.APIKey
	requirePG(t, conn.First(&refreshedKey, key.ID).Error)
	if refreshedKey.UsedToday != 1 || refreshedKey.TotalUsed != 2 {
		t.Fatalf("key day/total counters = %d/%d, want 1/2", refreshedKey.UsedToday, refreshedKey.TotalUsed)
	}

	// 验证 ResolveDimensionWithCalendar 在 4 月 1 日读取到的月用量严格为 1。
	eff, err := quota.ResolveDimensionWithCalendar(conn, shanghai, user.ID, quota.DimAPICallMonthly, aprStart.Add(time.Minute))
	requirePG(t, err)
	if eff.Used != 1 {
		t.Fatalf("resolved April monthly used = %d, want 1", eff.Used)
	}
}
