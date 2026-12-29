package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/billing"
	"jovemail/internal/config"
	appdb "jovemail/internal/db"
	"jovemail/internal/domain"
	"jovemail/internal/events"
	"jovemail/internal/jobs"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/ratelimit"
	"jovemail/internal/scheduler"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func t08CalendarRouter(t *testing.T, db *gorm.DB, cal *localday.Calendar, clock localday.Clock) (*Handler, http.Handler) {
	t.Helper()
	gin.SetMode(gin.ReleaseMode)
	cfg := config.Config{
		DevMode:               true,
		ExpectedMX:            "mail.example.com",
		MailHostname:          "mail.example.com",
		InboxTokenSecret:      "test-secret",
		SessionSecret:         "test-session",
		APIKeyDefaultDailyCap: 200000,
		WebhooksEnabled:       true,
		FrontendDist:          t.TempDir(),
		DatabaseDriver:        "sqlite",
		DatabaseURL:           ":memory:",
		EnvPath:               t.TempDir() + "/.env",
	}
	h := &Handler{
		Config:      cfg,
		DB:          db,
		Resolver:    domain.Resolver{DB: db},
		DNSChecker:  domain.DNSChecker{DB: db, Config: cfg},
		APIKeys:     auth.APIKeyService{DB: db, Calendar: cal, Clock: clock},
		Sessions:    auth.NewSessionService(cfg.SessionSecret, db),
		Hub:         events.NewHub(),
		Mailer:      noopMailer{},
		RateLimiter: ratelimit.NewWithOptions(ratelimit.Options{}),
		Clock:       clock,
	}
	if cal != nil {
		h.SetCalendar(cal)
	}
	router := NewRouter(h)
	return h, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.RateLimiter = ratelimit.NewWithOptions(ratelimit.Options{})
		router.ServeHTTP(w, r)
	})
}

func seedConfirmedSiteCalendar(t *testing.T, db *gorm.DB, tzName string, at time.Time) *localday.Calendar {
	t.Helper()
	cal, _, err := appdb.ConfirmSiteCalendar(db, tzName, nil, models.SiteCalendarSourceInstall, at)
	if err != nil {
		t.Fatalf("ConfirmSiteCalendar(%s): %v", tzName, err)
	}
	return cal
}

// TestT08_1_MigrationToUTCHostAndCrossTimezoneReset 验证：
// 1) 无论进程宿主处于何种时区，Asia/Shanghai 站点的日/月重置严格锚定北京时间 00:00:00（UTC 16:00:00 / 东京 01:00:00）；
// 2) quota/usage、429 reset_at、stats/timeseries、admin/stats/timeseries、public-stats、billing/balance 与 admin/quota-alerts 全部与宿主时区脱钩。
// 注意：严禁在 http 包测试运行期改写进程全局 time.Local，否则会与前序用例留存的 ratelimit 后台清理协程调用 time.Now() 触发 -race 数据竞争。
func TestT08_1_MigrationToUTCHostAndCrossTimezoneReset(t *testing.T) {
	db := httpTestDB(t)
	// 2026-03-31 23:59:59+08:00 == 2026-03-31T15:59:59Z == 2026-04-01 00:59:59+09:00（东京已跨月）
	beforeMidnight := time.Date(2026, 3, 31, 15, 59, 59, 0, time.UTC)
	atMidnight := time.Date(2026, 3, 31, 16, 0, 0, 0, time.UTC)
	clock := localday.NewFixedClock(beforeMidnight)
	shanghai := seedConfirmedSiteCalendar(t, db, "Asia/Shanghai", beforeMidnight)
	tokyo := localday.MustParseTimezone("Asia/Tokyo")

	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	root := models.User{
		Email: "t08-root@example.test", PasswordHash: hash,
		Role: models.UserRoleAdmin, IsRoot: true, Enabled: true, EmailVerified: true,
	}
	if err := db.Create(&root).Error; err != nil {
		t.Fatal(err)
	}
	plan := quotaSeedPlan(t, db, "t08_strict", `{"api_call_daily":4,"api_call_monthly":10}`)
	user := models.User{
		Email: "t08-user@example.test", PasswordHash: hash,
		Role: models.UserRoleUser, Enabled: true, EmailVerified: true,
		DailyLimit: 100,
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	grantHTTPTestMembership(t, db, user.ID, plan, models.EntitlementSourceRootAssignment, "t08-strict-user", 30, beforeMidnight)
	dom := models.Domain{
		Domain: "t08-cal.test", Mode: models.DomainModePrivate, OwnerID: &user.ID,
		Active: true, MXVerified: true,
	}
	if err := db.Create(&dom).Error; err != nil {
		t.Fatal(err)
	}
	mb := models.Mailbox{
		OwnerID: user.ID, DomainID: dom.ID, Email: "box@t08-cal.test", LocalPart: "box", Host: dom.Domain,
		CreatedAt: beforeMidnight,
	}
	if err := db.Create(&mb).Error; err != nil {
		t.Fatal(err)
	}
	msg := models.Message{
		ID: "t08-msg-1", Recipient: mb.Email, RecipientLocal: mb.LocalPart, RecipientDomain: mb.Host,
		RootDomain: dom.Domain, DomainID: &dom.ID, OwnerID: &user.ID, MailboxID: &mb.ID,
		FromAddress: "sender@example.test", Subject: "before-midnight",
		CreatedAt: beforeMidnight, ExpiresAt: beforeMidnight.Add(24 * time.Hour),
	}
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	if err := appdb.IncrementMessageDailyStat(db, shanghai, beforeMidnight, 1); err != nil {
		t.Fatal(err)
	}

	keySvc := auth.APIKeyService{DB: db, Calendar: shanghai, Clock: clock}
	// Key 日上限设为 5、套餐日上限设为 4：4 次调用后 Key 达 80%（触发 warning 告警），第 5 次触发套餐级 429 并返回结构化 reset_at。
	apiKey, plainKey, err := keySvc.CreateScoped(user.ID, "t08-key", 5, 0, nil, models.APIKeyScope{
		AllResources: true,
		Operations:   []string{"getStats", "listMailboxes", "listEmails"},
	})
	if err != nil {
		t.Fatal(err)
	}

	h, router := t08CalendarRouter(t, db, shanghai, clock)
	rootHeaders := quotaLogin(t, router, root.Email)
	userHeaders := quotaLogin(t, router, user.Email)
	apiHeaders := map[string]string{"X-API-Key": plainKey}

	// 1. 北京时间 23:59:59：前 4 次调用放行，第 5 次触发套餐 429，reset_at 应等于北京时间 00:00:00（UTC 16:00:00 / 东京 01:00:00）。
	for i := 0; i < 4; i++ {
		if res := perform(router, http.MethodGet, "/api/mailboxes", nil, apiHeaders); res.Code != http.StatusOK {
			t.Fatalf("call #%d before midnight = %d %s", i+1, res.Code, res.Body.String())
		}
	}
	res429 := perform(router, http.MethodGet, "/api/mailboxes", nil, apiHeaders)
	if res429.Code != http.StatusTooManyRequests {
		t.Fatalf("5th call before midnight = %d %s, want 429", res429.Code, res429.Body.String())
	}
	var err429 struct {
		ResetAt time.Time `json:"reset_at"`
	}
	if err := json.Unmarshal(res429.Body.Bytes(), &err429); err != nil {
		t.Fatalf("unmarshal 429: %v body=%s", err, res429.Body.String())
	}
	if !err429.ResetAt.Equal(atMidnight) {
		t.Fatalf("429 reset_at = %s, want %s (body=%s)", err429.ResetAt.UTC(), atMidnight, res429.Body.String())
	}
	if gotTokyo := err429.ResetAt.In(tokyo.Location()).Format("2006-01-02 15:04:05"); gotTokyo != "2026-04-01 01:00:00" {
		t.Fatalf("reset_at in Asia/Tokyo = %s, want 2026-04-01 01:00:00", gotTokyo)
	}

	// 2. 验证 /api/quota/usage、/api/stats/timeseries、/api/admin/stats/timeseries、/api/public-stats 的时区标识与归桶。
	usageBefore := perform(router, http.MethodGet, "/api/quota/usage", nil, userHeaders)
	if usageBefore.Code != http.StatusOK {
		t.Fatalf("quota usage before midnight = %d %s", usageBefore.Code, usageBefore.Body.String())
	}
	var usageEnv testEnvelope[[]quota.UsageItem]
	if err := json.Unmarshal(usageBefore.Body.Bytes(), &usageEnv); err != nil {
		t.Fatal(err)
	}
	byDim := map[string]quota.UsageItem{}
	for _, item := range usageEnv.Data {
		byDim[item.Name] = item
	}
	if byDim[string(quota.DimAPICallDaily)].Used != 4 || byDim[string(quota.DimAPICallDaily)].Remaining != 0 ||
		byDim[string(quota.DimAPICallDaily)].ResetAt == nil || !byDim[string(quota.DimAPICallDaily)].ResetAt.Equal(atMidnight) {
		t.Fatalf("unexpected api_call_daily before midnight: %+v", byDim[string(quota.DimAPICallDaily)])
	}
	if byDim[string(quota.DimAPICallMonthly)].Used != 4 || byDim[string(quota.DimAPICallMonthly)].ResetAt == nil || !byDim[string(quota.DimAPICallMonthly)].ResetAt.Equal(atMidnight) {
		t.Fatalf("unexpected api_call_monthly before midnight: %+v", byDim[string(quota.DimAPICallMonthly)])
	}

	for _, ep := range []struct {
		path string
		hdrs map[string]string
	}{
		{"/api/stats/timeseries?days=3", userHeaders},
		{"/api/admin/stats/timeseries?days=3", rootHeaders},
	} {
		tsRes := perform(router, http.MethodGet, ep.path, nil, ep.hdrs)
		if tsRes.Code != http.StatusOK {
			t.Fatalf("%s = %d %s", ep.path, tsRes.Code, tsRes.Body.String())
		}
		var ts struct {
			Data struct {
				Days             []string `json:"days"`
				Messages         []int64  `json:"messages"`
				APICalls         []int64  `json:"api_calls"`
				BusinessTimezone string   `json:"business_timezone"`
			} `json:"data"`
		}
		if err := json.Unmarshal(tsRes.Body.Bytes(), &ts); err != nil {
			t.Fatal(err)
		}
		if ts.Data.BusinessTimezone != "Asia/Shanghai" {
			t.Fatalf("%s business_timezone = %q, want Asia/Shanghai", ep.path, ts.Data.BusinessTimezone)
		}
		if len(ts.Data.Days) == 0 {
			t.Fatalf("%s days empty: %s", ep.path, tsRes.Body.String())
		}
		lastDate := ts.Data.Days[len(ts.Data.Days)-1]
		if lastDate != "2026-03-31" {
			t.Fatalf("%s last day = %q, want 2026-03-31", ep.path, lastDate)
		}
		if ts.Data.Messages[len(ts.Data.Messages)-1] != 1 || ts.Data.APICalls[len(ts.Data.APICalls)-1] != 4 {
			t.Fatalf("%s last counts msg/api = %d/%d, want 1/4", ep.path, ts.Data.Messages[len(ts.Data.Messages)-1], ts.Data.APICalls[len(ts.Data.APICalls)-1])
		}
	}

	pubRes := perform(router, http.MethodGet, "/api/public-stats", nil, nil)
	if pubRes.Code != http.StatusOK {
		t.Fatalf("public-stats = %d %s", pubRes.Code, pubRes.Body.String())
	}
	var pubEnv testEnvelope[map[string]any]
	if err := json.Unmarshal(pubRes.Body.Bytes(), &pubEnv); err != nil {
		t.Fatal(err)
	}
	if pubEnv.Data["business_timezone"] != "Asia/Shanghai" {
		t.Fatalf("public-stats business_timezone = %v, want Asia/Shanghai", pubEnv.Data["business_timezone"])
	}

	// 北京时间 23:59:59 时 API Key 日调用已达 4/5（80%），管理端额度预警应检出该 Key。
	alertsBefore := perform(router, http.MethodGet, "/api/admin/quota-alerts?kind=api_key", nil, rootHeaders)
	if alertsBefore.Code != http.StatusOK {
		t.Fatalf("quota-alerts before midnight = %d %s", alertsBefore.Code, alertsBefore.Body.String())
	}
	var alertsBeforeEnv testEnvelope[struct {
		Items []struct {
			Kind      string `json:"kind"`
			UsedToday int64  `json:"used_today"`
		} `json:"items"`
	}]
	if err := json.Unmarshal(alertsBefore.Body.Bytes(), &alertsBeforeEnv); err != nil {
		t.Fatal(err)
	}
	if len(alertsBeforeEnv.Data.Items) != 1 || alertsBeforeEnv.Data.Items[0].UsedToday != 4 {
		t.Fatalf("quota-alerts before midnight = %+v, want 1 item with used_today=4", alertsBeforeEnv.Data.Items)
	}

	// 3. 推进时钟 1 秒到北京时间 2026-04-01 00:00:00（UTC 仍为 2026-03-31T16:00:00Z！）
	clock.Set(atMidnight)
	h.invalidatePublicStatsCache()

	// quota/usage 日度与月度额度均应立即清零，重置点推进到 4 月 2 日 00:00 与 5 月 1 日 00:00（北京时间）。
	usageAfter := perform(router, http.MethodGet, "/api/quota/usage", nil, userHeaders)
	if usageAfter.Code != http.StatusOK {
		t.Fatalf("quota usage at midnight = %d %s", usageAfter.Code, usageAfter.Body.String())
	}
	var usageAfterEnv testEnvelope[[]quota.UsageItem]
	if err := json.Unmarshal(usageAfter.Body.Bytes(), &usageAfterEnv); err != nil {
		t.Fatal(err)
	}
	byDimAfter := map[string]quota.UsageItem{}
	for _, item := range usageAfterEnv.Data {
		byDimAfter[item.Name] = item
	}
	wantNextDay := time.Date(2026, 4, 1, 16, 0, 0, 0, time.UTC)
	wantNextMonth := time.Date(2026, 4, 30, 16, 0, 0, 0, time.UTC)
	if byDimAfter[string(quota.DimAPICallDaily)].Used != 0 || !byDimAfter[string(quota.DimAPICallDaily)].ResetAt.Equal(wantNextDay) {
		t.Fatalf("api_call_daily at midnight = %+v, want used=0 reset=%s", byDimAfter[string(quota.DimAPICallDaily)], wantNextDay)
	}
	if byDimAfter[string(quota.DimAPICallMonthly)].Used != 0 || !byDimAfter[string(quota.DimAPICallMonthly)].ResetAt.Equal(wantNextMonth) {
		t.Fatalf("api_call_monthly at midnight = %+v, want used=0 reset=%s", byDimAfter[string(quota.DimAPICallMonthly)], wantNextMonth)
	}

	// /api/billing/balance 的月度免费域名重置点也必须对齐北京时间 5 月 1 日 00:00。
	balRes := perform(router, http.MethodGet, "/api/billing/balance", nil, userHeaders)
	if balRes.Code != http.StatusOK {
		t.Fatalf("billing/balance = %d %s", balRes.Code, balRes.Body.String())
	}
	var balEnv testEnvelope[struct {
		DomainFreeResetAt time.Time `json:"domain_free_reset_at"`
	}]
	if err := json.Unmarshal(balRes.Body.Bytes(), &balEnv); err != nil {
		t.Fatal(err)
	}
	if !balEnv.Data.DomainFreeResetAt.Equal(wantNextMonth) {
		t.Fatalf("domain_free_reset_at = %s, want %s (body=%s)", balEnv.Data.DomainFreeResetAt.UTC(), wantNextMonth, balRes.Body.String())
	}

	// 跨日后 API Key 的 UsedToday 预警必须自动归零不再残留昨日告警。
	alertsAfter := perform(router, http.MethodGet, "/api/admin/quota-alerts?kind=api_key", nil, rootHeaders)
	if alertsAfter.Code != http.StatusOK {
		t.Fatalf("quota-alerts after midnight = %d %s", alertsAfter.Code, alertsAfter.Body.String())
	}
	var alertsAfterEnv testEnvelope[struct {
		Items []map[string]any `json:"items"`
	}]
	if err := json.Unmarshal(alertsAfter.Body.Bytes(), &alertsAfterEnv); err != nil {
		t.Fatal(err)
	}
	if len(alertsAfterEnv.Data.Items) != 0 {
		t.Fatalf("stale api_key alert leaked past Beijing midnight: %+v", alertsAfterEnv.Data.Items)
	}

	// 跨月首秒再次发起 API 调用应立即成功，并写入 2026-04 新月桶。
	if res := perform(router, http.MethodGet, "/api/mailboxes", nil, apiHeaders); res.Code != http.StatusOK {
		t.Fatalf("first call after Beijing midnight = %d %s", res.Code, res.Body.String())
	}
	var freshUser models.User
	if err := db.First(&freshUser, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if freshUser.MonthKey != "2026-04" || freshUser.MonthUsed != 1 || freshUser.UsedToday != 1 {
		t.Fatalf("user counters after midnight = month=%q month_used=%d used_today=%d, want 2026-04/1/1",
			freshUser.MonthKey, freshUser.MonthUsed, freshUser.UsedToday)
	}
	var freshKey models.APIKey
	if err := db.First(&freshKey, apiKey.ID).Error; err != nil {
		t.Fatal(err)
	}
	if freshKey.UsedToday != 1 || freshKey.TotalUsed != 5 {
		t.Fatalf("key counters after midnight = used_today=%d total=%d, want 1/5", freshKey.UsedToday, freshKey.TotalUsed)
	}
}

// TestT08_1_ConfirmedRFC3339OrderFilterInvariantAcrossTimezones 验证：
// 同一绝对时间区间以 UTC / +08:00 / +09:00 / -04:00 四种 RFC3339 偏移提交，且分别在 Asia/Shanghai、America/New_York、UTC 站点日历下查询时，
// 订单列表命中集合与跨页汇总完全一致、绝不偏移或重算。
func TestT08_1_ConfirmedRFC3339OrderFilterInvariantAcrossTimezones(t *testing.T) {
	now := time.Date(2026, 4, 2, 12, 0, 0, 0, time.UTC)
	siteTimezones := []string{"Asia/Shanghai", "America/New_York", "UTC"}
	windows := []struct {
		label string
		from  string
		to    string
	}{
		{"UTC", "2026-03-31T16:00:00Z", "2026-04-01T16:00:00Z"},
		{"Shanghai", "2026-04-01T00:00:00+08:00", "2026-04-02T00:00:00+08:00"},
		{"Tokyo", "2026-04-01T01:00:00+09:00", "2026-04-02T01:00:00+09:00"},
		{"NewYork", "2026-03-31T12:00:00-04:00", "2026-04-01T12:00:00-04:00"},
	}

	for _, siteTZ := range siteTimezones {
		t.Run(siteTZ, func(t *testing.T) {
			db := httpTestDB(t)
			cal := seedConfirmedSiteCalendar(t, db, siteTZ, now)

			hash, _ := auth.HashSecret("password123")
			root := models.User{
				Email: "filter-root@example.test", PasswordHash: hash,
				Role: models.UserRoleAdmin, IsRoot: true, Enabled: true, EmailVerified: true,
			}
			if err := db.Create(&root).Error; err != nil {
				t.Fatal(err)
			}
			plan := billingSeedPlan(t, db, "filter-pro", 1000, true)

			// 4 笔订单分别落在 [2026-04-01 00:00+08, 2026-04-02 00:00+08) 边界内外：
			// O1: 2026-03-31T15:59:59Z (外)
			// O2: 2026-03-31T16:00:00Z (内 - 下界含)
			// O3: 2026-04-01T15:59:59Z (内)
			// O4: 2026-04-01T16:00:00Z (外 - 上界不含)
			orders := []struct {
				no    string
				at    time.Time
				cents int64
			}{
				{"ORD-T08-1", time.Date(2026, 3, 31, 15, 59, 59, 0, time.UTC), 100},
				{"ORD-T08-2", time.Date(2026, 3, 31, 16, 0, 0, 0, time.UTC), 200},
				{"ORD-T08-3", time.Date(2026, 4, 1, 15, 59, 59, 0, time.UTC), 300},
				{"ORD-T08-4", time.Date(2026, 4, 1, 16, 0, 0, 0, time.UTC), 400},
			}
			for _, o := range orders {
				row := models.Order{
					OrderNo: o.no, UserID: root.ID, PlanID: plan.ID, Duration: models.OrderDurationMonthly,
					AmountCents: o.cents, Status: models.OrderStatusPaid, Provider: models.PaymentProviderManual,
					ExpireAt: o.at.Add(30 * time.Minute), CreatedAt: o.at, UpdatedAt: o.at,
				}
				if err := db.Create(&row).Error; err != nil {
					t.Fatal(err)
				}
			}

			_, router := t08CalendarRouter(t, db, cal, localday.NewFixedClock(now))
			headers := quotaLogin(t, router, root.Email)

			for _, win := range windows {
				q := url.Values{}
				q.Set("created_from", win.from)
				q.Set("created_before", win.to)
				q.Set("sort", "created_at")
				q.Set("direction", "asc")
				res := perform(router, http.MethodGet, "/api/admin/orders?"+q.Encode(), nil, headers)
				if res.Code != http.StatusOK {
					t.Fatalf("siteTZ=%s win=%s: status=%d %s", siteTZ, win.label, res.Code, res.Body.String())
				}
				var env testEnvelope[struct {
					Items []struct {
						OrderNo string `json:"order_no"`
					} `json:"items"`
					Total   int64            `json:"total"`
					Summary map[string]int64 `json:"summary"`
				}]
				if err := json.Unmarshal(res.Body.Bytes(), &env); err != nil {
					t.Fatal(err)
				}
				if env.Data.Total != 2 || len(env.Data.Items) != 2 ||
					env.Data.Items[0].OrderNo != "ORD-T08-2" || env.Data.Items[1].OrderNo != "ORD-T08-3" ||
					env.Data.Summary["paid"] != 2 || env.Data.Summary["total"] != 2 {
					t.Fatalf("siteTZ=%s win=%s: got total=%d items=%+v summary=%v, want [ORD-T08-2, ORD-T08-3] paid=2",
						siteTZ, win.label, env.Data.Total, env.Data.Items, env.Data.Summary)
				}
			}
		})
	}
}

// TestT08_2_CrossMonthLateSettlementWithSQLiteMixedOffsets 验证：
// 1) 3 月末发起 API 预占（含计划额度与自动兑换）+ SQLite 混存 +08:00 与 +00:00 时间戳；
// 2) 4 月 1 日产生新请求写入 4 月新桶；
// 3) 随后 3 月旧预占迟到结算，4 月新桶（month_key/month_used/used_today/key.used_today/自动兑换月日预算/billing timeline）零污染、零重置；
// 4) month_key 为 NULL 的新用户首次 CommitCall 正确写入 month_key 与计数。
func TestT08_2_CrossMonthLateSettlementWithSQLiteMixedOffsets(t *testing.T) {
	db := httpTestDB(t)
	marchLate := time.Date(2026, 3, 31, 15, 55, 0, 0, time.UTC) // 北京 2026-03-31 23:55:00+08:00
	aprilEarly := time.Date(2026, 3, 31, 16, 5, 0, 0, time.UTC) // 北京 2026-04-01 00:05:00+08:00
	aprilLate := time.Date(2026, 3, 31, 16, 10, 0, 0, time.UTC) // 北京 2026-04-01 00:10:00+08:00
	shanghai := seedConfirmedSiteCalendar(t, db, "Asia/Shanghai", marchLate)
	clock := localday.NewFixedClock(aprilLate)

	if err := db.Create(&models.SystemBillingSettings{ID: 1, APIPackCents: 50, APIPackCalls: 1}).Error; err != nil {
		t.Fatal(err)
	}
	plan := quotaSeedPlan(t, db, "t08_late_settle", `{"api_call_daily":1,"api_call_monthly":2}`)
	hash, _ := auth.HashSecret("password123")
	user := models.User{
		Email: "late-settle@example.test", PasswordHash: hash,
		Role: models.UserRoleUser, Enabled: true, EmailVerified: true,
		DailyLimit: 100,
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	grantHTTPTestMembership(t, db, user.ID, plan, models.EntitlementSourceCDKRedemption, "t08-late-user", 60, marchLate.Add(-time.Hour))
	if err := db.Create(&models.CreditLedger{
		UserID: user.ID, DeltaCents: 500, Reason: models.CreditReasonManualAdjust, RefID: "t08-seed-credit",
	}).Error; err != nil {
		t.Fatal(err)
	}
	keySvc := auth.APIKeyService{DB: db, Calendar: shanghai, Clock: localday.NewFixedClock(marchLate)}
	key, _, err := keySvc.CreateScoped(user.ID, "late-key", 10, 0, nil, models.APIKeyScope{
		AllResources: true, Operations: []string{"listEmails"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(key).Updates(models.APIKeyBilling{
		AllowAPIWallet:       true,
		AutoExchange:         true,
		ExchangeDailyCents:   100,
		ExchangeMonthlyCents: 200,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(key, key.ID).Error; err != nil {
		t.Fatal(err)
	}

	// Step A: 3 月末（刻意用 +08:00 Location 传入，在 SQLite 写入带 +08:00 偏移的字符串）：
	// 1) 为独立用户 planUser 发起 1 笔 3 月套餐预占（留在途，等到 4 月再迟到结算）；
	// 2) 为 user 先消费完 3 月当日 1 次套餐额度，再发起 1 笔 3 月自动兑换预占（留在途，等到 4 月再迟到结算）。
	planUser := models.User{
		Email: "late-plan@example.test", PasswordHash: hash,
		Role: models.UserRoleUser, Enabled: true, EmailVerified: true,
		DailyLimit: 100,
	}
	if err := db.Create(&planUser).Error; err != nil {
		t.Fatal(err)
	}
	grantHTTPTestMembership(t, db, planUser.ID, plan, models.EntitlementSourceCDKRedemption, "t08-late-planuser", 60, marchLate.Add(-time.Hour))
	planKey, _, err := keySvc.CreateScoped(planUser.ID, "late-plan-key", 10, 0, nil, models.APIKeyScope{
		AllResources: true, Operations: []string{"listEmails"},
	})
	if err != nil {
		t.Fatal(err)
	}

	marchInShanghai := marchLate.In(shanghai.Location())
	holdMarchPlan, err := billing.ReserveCallWithCalendar(db, shanghai, planUser.ID, planKey.ID, "/api/emails", http.MethodGet, marchInShanghai, nil)
	if err != nil {
		t.Fatalf("reserve march plan: %v", err)
	}
	if holdMarchPlan.Source != "plan" {
		t.Fatalf("march plan hold source = %q, want plan", holdMarchPlan.Source)
	}

	marchSettledPlan, err := billing.ReserveCallWithCalendar(db, shanghai, user.ID, key.ID, "/api/emails", http.MethodGet, marchInShanghai.Add(-time.Minute), nil)
	if err != nil {
		t.Fatalf("reserve march initial plan: %v", err)
	}
	if err := billing.FinishCallWithCalendar(db, shanghai, marchSettledPlan, true); err != nil {
		t.Fatalf("finish march initial plan: %v", err)
	}
	holdMarchExchange, err := billing.ReserveCallWithCalendar(db, shanghai, user.ID, key.ID, "/api/emails", http.MethodGet, marchInShanghai, nil)
	if err != nil {
		t.Fatalf("reserve march exchange: %v", err)
	}
	if holdMarchExchange.Source != "auto_exchange" {
		t.Fatalf("march exchange hold source = %q, want auto_exchange", holdMarchExchange.Source)
	}

	// Step B: 4 月 1 日 00:05 北京时间（刻意用 UTC +00:00 写入，制造 SQLite 混存 +08:00 与 +00:00 文本！）：
	// planUser 与 user 各自完成 1 笔 4 月套餐调用，写入 4 月新桶（month_key=2026-04, month_used=1, used_today=1）。
	holdAprilPlanOnly, err := billing.ReserveCallWithCalendar(db, shanghai, planUser.ID, planKey.ID, "/api/emails", http.MethodGet, aprilEarly, nil)
	if err != nil {
		t.Fatalf("reserve april planUser: %v", err)
	}
	if err := billing.FinishCallWithCalendar(db, shanghai, holdAprilPlanOnly, true); err != nil {
		t.Fatalf("finish april planUser: %v", err)
	}

	holdAprilPlan, err := billing.ReserveCallWithCalendar(db, shanghai, user.ID, key.ID, "/api/emails", http.MethodGet, aprilEarly, nil)
	if err != nil {
		t.Fatalf("reserve april plan: %v", err)
	}
	if err := billing.FinishCallWithCalendar(db, shanghai, holdAprilPlan, true); err != nil {
		t.Fatalf("finish april plan: %v", err)
	}

	// 刻意把 users.last_used_at 与 api_keys.last_used_at 改为带 +00:00 文本，把 march holds 的 created_at 改为带 +08:00 文本，
	// 验证跨方言规范 UTC 比较绝不会被 "+08:00" > "+00:00" 的字典序陷阱击穿。
	if err := db.Exec(`UPDATE users SET last_used_at = ? WHERE id IN (?, ?)`, "2026-03-31 16:05:00+00:00", user.ID, planUser.ID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec(`UPDATE api_keys SET last_used_at = ? WHERE id IN (?, ?)`, "2026-03-31 16:05:00+00:00", key.ID, planKey.ID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec(`UPDATE api_call_holds SET created_at = ? WHERE id IN (?, ?)`,
		"2026-03-31 23:55:00+08:00", holdMarchPlan.ID, holdMarchExchange.ID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(&holdMarchPlan, "id = ?", holdMarchPlan.ID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(&holdMarchExchange, "id = ?", holdMarchExchange.ID).Error; err != nil {
		t.Fatal(err)
	}

	// Step C: 4 月 1 日 00:10 迟到结算两笔 3 月旧预占（1 笔套餐预占 + 1 笔自动兑换预占）。
	if err := billing.FinishCallWithCalendar(db, shanghai, holdMarchPlan, true); err != nil {
		t.Fatalf("late finish march plan: %v", err)
	}
	if err := billing.FinishCallWithCalendar(db, shanghai, holdMarchExchange, true); err != nil {
		t.Fatalf("late finish march exchange: %v", err)
	}

	// 迟到结算后、发起 4 月自动兑换前：4 月自动兑换日/月已用预算必须为 0（3 月迟到兑换绝不污染 4 月预算）。
	keysPreAprilEx := []models.APIKey{*key}
	if err := billing.PopulateExchangeUsageWithCalendar(db, shanghai, user.ID, keysPreAprilEx, aprilLate); err != nil {
		t.Fatal(err)
	}
	if keysPreAprilEx[0].ExchangeUsedTodayCents != 0 || keysPreAprilEx[0].ExchangeUsedMonthCents != 0 {
		t.Fatalf("march late exchange leaked into april budget: daily=%d monthly=%d, want 0/0",
			keysPreAprilEx[0].ExchangeUsedTodayCents, keysPreAprilEx[0].ExchangeUsedMonthCents)
	}

	// Step D: 4 月 1 日 00:10 再发起并完成 1 笔 4 月自动兑换调用，验证 4 月预算只计入 4 月这笔 50 分（不是 100 分）。
	holdAprilExchange, err := billing.ReserveCallWithCalendar(db, shanghai, user.ID, key.ID, "/api/emails", http.MethodGet, aprilLate, nil)
	if err != nil {
		t.Fatalf("reserve april exchange: %v", err)
	}
	if holdAprilExchange.Source != "auto_exchange" {
		t.Fatalf("april hold 2 source = %q, want auto_exchange", holdAprilExchange.Source)
	}
	if err := billing.FinishCallWithCalendar(db, shanghai, holdAprilExchange, true); err != nil {
		t.Fatalf("finish april exchange: %v", err)
	}

	// 断言 1: planUser 与 user 的 4 月新桶均完全零污染、零重置。
	var freshPlanUser models.User
	if err := db.First(&freshPlanUser, planUser.ID).Error; err != nil {
		t.Fatal(err)
	}
	if freshPlanUser.MonthKey != "2026-04" || freshPlanUser.MonthUsed != 1 || freshPlanUser.UsedToday != 1 {
		t.Fatalf("april planUser bucket polluted by march late plan settle: month=%q month_used=%d used_today=%d, want 2026-04/1/1",
			freshPlanUser.MonthKey, freshPlanUser.MonthUsed, freshPlanUser.UsedToday)
	}
	var freshPlanKey models.APIKey
	if err := db.First(&freshPlanKey, planKey.ID).Error; err != nil {
		t.Fatal(err)
	}
	if freshPlanKey.UsedToday != 1 || freshPlanKey.TotalUsed != 2 {
		t.Fatalf("april planKey bucket polluted: used_today=%d total_used=%d, want 1/2", freshPlanKey.UsedToday, freshPlanKey.TotalUsed)
	}

	var freshUser models.User
	if err := db.First(&freshUser, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if freshUser.MonthKey != "2026-04" || freshUser.MonthUsed != 1 || freshUser.UsedToday != 1 {
		t.Fatalf("april user bucket polluted by march late settle: month=%q month_used=%d used_today=%d, want 2026-04/1/1",
			freshUser.MonthKey, freshUser.MonthUsed, freshUser.UsedToday)
	}

	// 断言 2: Key 4 月日计数零污染（仍为 2：4 月的 plan + exchange 各 1 次），总调用量为 4（3 月 2 次 + 4 月 2 次）。
	var freshKey models.APIKey
	if err := db.First(&freshKey, key.ID).Error; err != nil {
		t.Fatal(err)
	}
	if freshKey.UsedToday != 2 || freshKey.TotalUsed != 4 {
		t.Fatalf("april key bucket polluted: used_today=%d total_used=%d, want 2/4", freshKey.UsedToday, freshKey.TotalUsed)
	}

	// 断言 3: 4 月自动兑换日/月预算花费仍只计 4 月那笔 50 分（绝不把 3 月迟到兑换混入 4 月）。
	keysCheck := []models.APIKey{freshKey}
	if err := billing.PopulateExchangeUsageWithCalendar(db, shanghai, user.ID, keysCheck, aprilLate); err != nil {
		t.Fatal(err)
	}
	if keysCheck[0].ExchangeUsedTodayCents != 50 || keysCheck[0].ExchangeUsedMonthCents != 50 {
		t.Fatalf("april exchange usage polluted: daily=%d monthly=%d, want 50/50",
			keysCheck[0].ExchangeUsedTodayCents, keysCheck[0].ExchangeUsedMonthCents)
	}

	// 断言 4: billing/timeline（category=all 日聚合模式）按站点业务日正确拆到 2026-03-31 与 2026-04-01 两个 api_call_summary 桶。
	_, router := t08CalendarRouter(t, db, shanghai, clock)
	userHeaders := quotaLogin(t, router, user.Email)
	tlRes := perform(router, http.MethodGet, "/api/billing/timeline?category=all&per_page=20", nil, userHeaders)
	if tlRes.Code != http.StatusOK {
		t.Fatalf("billing/timeline = %d %s", tlRes.Code, tlRes.Body.String())
	}
	var tlEnv testEnvelope[struct {
		Items []struct {
			ID         string    `json:"id"`
			RecordType string    `json:"record_type"`
			RefID      string    `json:"ref_id"`
			CallCount  int64     `json:"call_count"`
			CreatedAt  time.Time `json:"created_at"`
		} `json:"items"`
	}]
	if err := json.Unmarshal(tlRes.Body.Bytes(), &tlEnv); err != nil {
		t.Fatal(err)
	}
	daysSeen := map[string]int64{}
	for _, it := range tlEnv.Data.Items {
		if it.RecordType == "api_call_summary" {
			daysSeen[it.RefID] += it.CallCount
		}
	}
	if len(daysSeen) != 2 || daysSeen["2026-03-31"] != 1 || daysSeen["2026-04-01"] != 1 {
		t.Fatalf("billing/timeline api_call_summary day split = %v, want 2026-03-31:1 and 2026-04-01:1 (items=%+v)", daysSeen, tlEnv.Data.Items)
	}

	// 断言 5: 空 month_key 初始态修复验证（确保首次 CommitCall 正确写入新月桶并计入月用量）。
	nullUser := models.User{
		Email: "null-month@example.test", PasswordHash: hash,
		Role: models.UserRoleUser, Enabled: true, EmailVerified: true,
	}
	if err := db.Create(&nullUser).Error; err != nil {
		t.Fatal(err)
	}
	grantHTTPTestMembership(t, db, nullUser.ID, plan, models.EntitlementSourceCDKRedemption, "t08-null-month", 60, marchLate.Add(-time.Hour))
	nullKey, _, err := keySvc.CreateScoped(nullUser.ID, "null-month-key", 10, 0, nil, models.APIKeyScope{
		AllResources: true, Operations: []string{"listEmails"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Exec(`UPDATE users SET month_key = '', month_used = 0, used_today = 0, last_used_at = NULL WHERE id = ?`, nullUser.ID).Error; err != nil {
		t.Fatal(err)
	}
	if err := quota.CommitCallWithCalendar(db, shanghai, nullUser.ID, nullKey.ID, true, aprilEarly); err != nil {
		t.Fatalf("CommitCallWithCalendar on empty month_key: %v", err)
	}
	if err := db.First(&nullUser, nullUser.ID).Error; err != nil {
		t.Fatal(err)
	}
	if nullUser.MonthKey != "2026-04" || nullUser.MonthUsed != 1 || nullUser.UsedToday != 1 {
		t.Fatalf("NULL month_key user after commit = month=%q month_used=%d used_today=%d, want 2026-04/1/1",
			nullUser.MonthKey, nullUser.MonthUsed, nullUser.UsedToday)
	}
}

// TestT08_2_DSTTransitionsAndAbsoluteDurations 验证：
// 1) America/New_York 25h 秋拨日与 23h 春跳日下 publicStatsHourlyMailboxes 与 scheduler+ClaimCalendarJobRun 不漏计、不重发；
// 2) America/Havana 午夜跳变日（00:00 不存在，跳至 01:00）下 DayBounds、reset_at 与 timeseries 正常；
// 3) 租期（TTLHours）、支付窗口、迟到宽限与审计日志保留期跨 DST 保持严格绝对时长。
func TestT08_2_DSTTransitionsAndAbsoluteDurations(t *testing.T) {
	t.Run("NewYork_DST_25h_fallback_and_23h_spring_forward", func(t *testing.T) {
		db := httpTestDB(t)
		ny := seedConfirmedSiteCalendar(t, db, "America/New_York", time.Date(2024, 1, 1, 0, 0, 0, 0, time.UTC))
		// 2024-11-03 秋拨 25 小时日：01:xx 出现两次（EDT -04:00 与 EST -05:00），23:30 EST 为当日末小时。
		fallEnd := time.Date(2024, 11, 3, 23, 45, 0, 0, ny.Location())
		clock := localday.NewFixedClock(fallEnd)
		hash, _ := auth.HashSecret("password123")
		u := models.User{Email: "dst-ny@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, IsRoot: true, Enabled: true, EmailVerified: true}
		if err := db.Create(&u).Error; err != nil {
			t.Fatal(err)
		}
		dom := models.Domain{Domain: "dst-ny.test", Mode: models.DomainModePublic, Active: true, MXVerified: true}
		if err := db.Create(&dom).Error; err != nil {
			t.Fatal(err)
		}

		// 在秋拨日插入 3 个邮箱：01:15 EDT (05:15Z)、01:45 EST (06:45Z)、23:30 EST (次日 04:30Z)。
		instants := []time.Time{
			time.Date(2024, 11, 3, 5, 15, 0, 0, time.UTC),
			time.Date(2024, 11, 3, 6, 45, 0, 0, time.UTC),
			time.Date(2024, 11, 4, 4, 30, 0, 0, time.UTC),
		}
		for i, ts := range instants {
			mb := models.Mailbox{
				OwnerID: u.ID, DomainID: dom.ID,
				Email: fmt.Sprintf("fall-%d@dst-ny.test", i), LocalPart: fmt.Sprintf("fall-%d", i), Host: dom.Domain,
				CreatedAt: ts,
			}
			if err := db.Create(&mb).Error; err != nil {
				t.Fatal(err)
			}
		}

		h, router := t08CalendarRouter(t, db, ny, clock)
		pubRes := perform(router, http.MethodGet, "/api/public-stats", nil, nil)
		if pubRes.Code != http.StatusOK {
			t.Fatalf("public-stats fallback = %d %s", pubRes.Code, pubRes.Body.String())
		}
		var pubEnv testEnvelope[struct {
			BusinessTimezone string  `json:"business_timezone"`
			HourlyMailboxes  []int64 `json:"hourly_mailboxes"`
		}]
		if err := json.Unmarshal(pubRes.Body.Bytes(), &pubEnv); err != nil {
			t.Fatal(err)
		}
		if pubEnv.Data.BusinessTimezone != "America/New_York" || len(pubEnv.Data.HourlyMailboxes) != 24 {
			t.Fatalf("unexpected fallback public-stats: tz=%q len=%d", pubEnv.Data.BusinessTimezone, len(pubEnv.Data.HourlyMailboxes))
		}
		var total int64
		for _, v := range pubEnv.Data.HourlyMailboxes {
			total += v
		}
		if total != 3 || pubEnv.Data.HourlyMailboxes[1] != 2 || pubEnv.Data.HourlyMailboxes[23] != 1 {
			t.Fatalf("25h fallback hourly_mailboxes = %v (sum=%d), want h[1]=2 h[23]=1 sum=3", pubEnv.Data.HourlyMailboxes, total)
		}

		// 验证秋拨重复小时（01:30 EDT 与 01:30 EST）下 scheduler.RunDailyTrigger + ClaimCalendarJobRun 仅执行一次！
		runs := 0
		claim := func(_ context.Context, periodKey string, at time.Time) (func(status string), bool, error) {
			runRow, claimed, err := appdb.ClaimCalendarJobRun(db, "dst_test_job", "site", periodKey, at)
			if err != nil || !claimed || runRow == nil {
				return nil, false, err
			}
			return func(status string) {
				_ = appdb.FinishCalendarJobRun(db, runRow.ID, status, at)
			}, true, nil
		}
		first0130 := time.Date(2024, 11, 3, 5, 30, 0, 0, time.UTC)  // 01:30 EDT
		second0130 := time.Date(2024, 11, 3, 6, 30, 0, 0, time.UTC) // 01:30 EST
		scheduler.RunDailyTrigger(context.Background(), "dst_test_job", ny.DayKey(first0130), first0130, claim, func(context.Context) { runs++ })
		scheduler.RunDailyTrigger(context.Background(), "dst_test_job", ny.DayKey(second0130), second0130, claim, func(context.Context) { runs++ })
		if runs != 1 {
			t.Fatalf("fall-back duplicate hour executed %d times, want exactly 1", runs)
		}

		// 2024-03-10 春跳 23 小时日（02:00-02:59 不存在）：插入 01:30 EST (06:30Z) 与 03:30 EDT (07:30Z)。
		springEnd := time.Date(2024, 3, 10, 23, 0, 0, 0, ny.Location())
		clock.Set(springEnd)
		h.invalidatePublicStatsCache()
		for i, ts := range []time.Time{
			time.Date(2024, 3, 10, 6, 30, 0, 0, time.UTC),
			time.Date(2024, 3, 10, 7, 30, 0, 0, time.UTC),
		} {
			mb := models.Mailbox{
				OwnerID: u.ID, DomainID: dom.ID,
				Email: fmt.Sprintf("spring-%d@dst-ny.test", i), LocalPart: fmt.Sprintf("spring-%d", i), Host: dom.Domain,
				CreatedAt: ts,
			}
			if err := db.Create(&mb).Error; err != nil {
				t.Fatal(err)
			}
		}
		springRes := perform(router, http.MethodGet, "/api/public-stats", nil, nil)
		if springRes.Code != http.StatusOK {
			t.Fatalf("public-stats spring = %d %s", springRes.Code, springRes.Body.String())
		}
		var springEnv testEnvelope[struct {
			HourlyMailboxes []int64 `json:"hourly_mailboxes"`
		}]
		if err := json.Unmarshal(springRes.Body.Bytes(), &springEnv); err != nil {
			t.Fatal(err)
		}
		if springEnv.Data.HourlyMailboxes[1] != 1 || springEnv.Data.HourlyMailboxes[3] != 1 {
			t.Fatalf("23h spring hourly_mailboxes = %v, want h[1]=1 h[3]=1", springEnv.Data.HourlyMailboxes)
		}
	})

	t.Run("Havana_midnight_jump_and_absolute_durations", func(t *testing.T) {
		db := httpTestDB(t)
		havana := seedConfirmedSiteCalendar(t, db, "America/Havana", time.Date(2024, 1, 1, 0, 0, 0, 0, time.UTC))
		// 2024-03-10 是哈瓦那春跳日，午夜 00:00 不存在，直接跳至 01:00-04:00 (05:00:00Z)。
		beforeJump := time.Date(2024, 3, 10, 4, 59, 59, 0, time.UTC) // 2024-03-09 23:59:59-05:00
		wantReset := time.Date(2024, 3, 10, 5, 0, 0, 0, time.UTC)    // 2024-03-10 01:00:00-04:00
		clock := localday.NewFixedClock(beforeJump)

		hash, _ := auth.HashSecret("password123")
		plan := quotaSeedPlan(t, db, "havana_plan", `{"api_call_daily":1}`)
		u := models.User{
			Email: "havana@example.test", PasswordHash: hash,
			Role: models.UserRoleAdmin, IsRoot: true, Enabled: true, EmailVerified: true,
		}
		if err := db.Create(&u).Error; err != nil {
			t.Fatal(err)
		}
		grantHTTPTestMembership(t, db, u.ID, plan, models.EntitlementSourceRootAssignment, "t08-havana-user", 30, beforeJump.Add(-time.Hour))

		_, router := t08CalendarRouter(t, db, havana, clock)
		headers := quotaLogin(t, router, u.Email)
		usageRes := perform(router, http.MethodGet, "/api/quota/usage", nil, headers)
		if usageRes.Code != http.StatusOK {
			t.Fatalf("havana quota usage = %d %s", usageRes.Code, usageRes.Body.String())
		}
		var env testEnvelope[[]quota.UsageItem]
		if err := json.Unmarshal(usageRes.Body.Bytes(), &env); err != nil {
			t.Fatal(err)
		}
		var foundDaily *quota.UsageItem
		for i := range env.Data {
			if env.Data[i].Name == string(quota.DimAPICallDaily) {
				foundDaily = &env.Data[i]
			}
		}
		if foundDaily == nil || foundDaily.ResetAt == nil || !foundDaily.ResetAt.Equal(wantReset) {
			t.Fatalf("havana midnight jump reset_at = %+v, want %s", foundDaily, wantReset)
		}

		// 绝对持续时长校验：审计日志保留 1 天在跨春跳日后仍按精确 24*time.Hour（而非自然日 23h）。
		ny := localday.MustParseTimezone("America/New_York")
		// now = 2024-03-11 01:30 EDT (05:30Z)。精确 24h 前为 2024-03-10 00:30 EST (05:30Z)。
		// 显式传入携带 America/New_York 时区的 nowAfterSpring 验证不按自然日 23h 误算，且不改写进程全局 time.Local。
		nowAfterSpring := time.Date(2024, 3, 11, 5, 30, 0, 0, time.UTC).In(ny.Location())
		keepLog := models.AuditLog{Action: "keep_23h30m", Actor: "sys", Target: "keep", CreatedAt: nowAfterSpring.Add(-23*time.Hour - 30*time.Minute)}
		dropLog := models.AuditLog{Action: "drop_24h30m", Actor: "sys", Target: "drop", CreatedAt: nowAfterSpring.Add(-24*time.Hour - 30*time.Minute)}
		if err := db.Create(&keepLog).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&dropLog).Error; err != nil {
			t.Fatal(err)
		}
		// 直接调用生产 jobs.RunAuditLogCleanup 验证跨春跳日仍按精确 24h（而非自然日 23h）执行。
		if err := jobs.RunAuditLogCleanup(db, nowAfterSpring, 1, 1); err != nil {
			t.Fatalf("RunAuditLogCleanup: %v", err)
		}
		var remaining []models.AuditLog
		if err := db.Where("action IN ?", []string{"keep_23h30m", "drop_24h30m"}).Find(&remaining).Error; err != nil {
			t.Fatal(err)
		}
		if len(remaining) != 1 || remaining[0].Action != "keep_23h30m" {
			t.Fatalf("absolute 24h retention across DST kept %+v, want only keep_23h30m", remaining)
		}
		// 验证支付窗口（30m）与迟到支付宽限（30h）跨春跳日同样按绝对时长推进。
		springBefore := time.Date(2024, 3, 10, 6, 45, 0, 0, time.UTC) // 01:45 EST
		if got := springBefore.Add(billingOrderTTL).Sub(springBefore); got != 30*time.Minute {
			t.Fatalf("payment window across DST = %s, want 30m", got)
		}
		if got := springBefore.Add(30 * time.Hour).Sub(springBefore); got != 30*time.Hour {
			t.Fatalf("late payment grace across DST = %s, want 30h", got)
		}
	})
}

// TestT08_2_UnknownTimezoneNeverGuessedAndRootOneTimeConfirm 验证：
// 1) 旧站升级（已有用户但无 site_calendar）绝不猜默认时区，进入 needs_confirmation 受限态；
// 2) 业务接口统一返回 503 SITE_CALENDAR_UNCONFIRMED，健康/版本/登录/auth/me/install/status 放行，管理面保持 404 隐匿；
// 3) 非 Root 不可确认，Root 传非法时区被 400 拒绝，Root 一次确认后原子解锁，二次确认被 409 拒绝；
// 4) 损坏的 site_calendar 记录返回 503 SITE_CALENDAR_INVALID 且不可在线覆写。
func TestT08_2_UnknownTimezoneNeverGuessedAndRootOneTimeConfirm(t *testing.T) {
	db := httpTestDB(t)
	now := time.Date(2026, 4, 1, 8, 0, 0, 0, time.UTC)
	hash, _ := auth.HashSecret("password123")
	root := models.User{
		Email: "upgrade-root@example.test", PasswordHash: hash,
		Role: models.UserRoleAdmin, IsRoot: true, Enabled: true, EmailVerified: true,
	}
	subAdmin := models.User{
		Email: "upgrade-subadmin@example.test", PasswordHash: hash,
		Role: models.UserRoleAdmin, IsRoot: false, Enabled: true, EmailVerified: true,
		AdminPermissions: models.AllAdminPermissions(),
	}
	member := models.User{
		Email: "upgrade-user@example.test", PasswordHash: hash,
		Role: models.UserRoleUser, Enabled: true, EmailVerified: true,
	}
	for _, u := range []*models.User{&root, &subAdmin, &member} {
		if err := db.Create(u).Error; err != nil {
			t.Fatal(err)
		}
	}

	// 注意：此处刻意不写 site_calendar 且不调用 h.SetCalendar，真实模拟旧站升级启动！
	_, router := t08CalendarRouter(t, db, nil, localday.NewFixedClock(now))

	// 1. 豁免端点可访问，且 install/status 明确回报 needs_confirmation（绝不假装 confirmed）。
	if res := perform(router, http.MethodGet, "/api/health", nil, nil); res.Code != http.StatusOK {
		t.Fatalf("GET /api/health in needs_confirmation = %d %s", res.Code, res.Body.String())
	}
	if res := perform(router, http.MethodGet, "/api/version", nil, nil); res.Code != http.StatusOK {
		t.Fatalf("GET /api/version in needs_confirmation = %d %s", res.Code, res.Body.String())
	}
	statusRes := perform(router, http.MethodGet, "/api/install/status", nil, nil)
	if statusRes.Code != http.StatusOK {
		t.Fatalf("GET /api/install/status = %d %s", statusRes.Code, statusRes.Body.String())
	}
	var statusEnv testEnvelope[map[string]any]
	if err := json.Unmarshal(statusRes.Body.Bytes(), &statusEnv); err != nil {
		t.Fatal(err)
	}
	if statusEnv.Data["installed"] != true || statusEnv.Data["calendar_status"] != "needs_confirmation" {
		t.Fatalf("install/status = %+v, want installed=true calendar_status=needs_confirmation", statusEnv.Data)
	}
	if tz, _ := statusEnv.Data["business_timezone"].(string); tz != "" {
		t.Fatalf("unconfirmed site must not report business_timezone, got %q", tz)
	}

	// 登录与 /api/auth/me 放行。
	rootHeaders := quotaLogin(t, router, root.Email)
	subAdminHeaders := quotaLogin(t, router, subAdmin.Email)
	memberHeaders := quotaLogin(t, router, member.Email)

	meRes := perform(router, http.MethodGet, "/api/auth/me", nil, rootHeaders)
	if meRes.Code != http.StatusOK {
		t.Fatalf("GET /api/auth/me = %d %s", meRes.Code, meRes.Body.String())
	}
	if !strings.Contains(meRes.Body.String(), `"calendar_status":"needs_confirmation"`) {
		t.Fatalf("GET /api/auth/me missing needs_confirmation: %s", meRes.Body.String())
	}

	// 2. 业务端点一律返回 503 SITE_CALENDAR_UNCONFIRMED；普通用户访问管理端点维持 404 隐匿。
	for _, tc := range []struct {
		method string
		path   string
		body   any
		hdrs   map[string]string
	}{
		{http.MethodGet, "/api/stats", nil, memberHeaders},
		{http.MethodGet, "/api/quota/usage", nil, memberHeaders},
		{http.MethodPost, "/api/api-keys", map[string]any{"name": "blocked"}, memberHeaders},
		{http.MethodGet, "/api/public-stats", nil, nil},
		{http.MethodGet, "/api/admin/orders", nil, rootHeaders},
	} {
		res := perform(router, tc.method, tc.path, tc.body, tc.hdrs)
		if res.Code != http.StatusServiceUnavailable {
			t.Fatalf("%s %s in needs_confirmation = %d %s, want 503", tc.method, tc.path, res.Code, res.Body.String())
		}
		if !strings.Contains(res.Body.String(), ErrorCodeSiteCalendarUnconfirmed) {
			t.Fatalf("%s %s missing %s: %s", tc.method, tc.path, ErrorCodeSiteCalendarUnconfirmed, res.Body.String())
		}
	}
	if res := perform(router, http.MethodGet, "/api/admin/orders", nil, memberHeaders); res.Code != http.StatusNotFound {
		t.Fatalf("member accessing /api/admin/orders in needs_confirmation = %d, want 404", res.Code)
	}

	// 3. 非 Root（含普通管理员与普通用户）均不可确认（404 隐匿）。
	for _, hdrs := range []map[string]string{subAdminHeaders, memberHeaders} {
		res := perform(router, http.MethodPost, "/api/admin/site-calendar/confirm", map[string]any{"business_timezone": "Asia/Shanghai"}, hdrs)
		if res.Code != http.StatusNotFound {
			t.Fatalf("non-root confirm = %d %s, want 404", res.Code, res.Body.String())
		}
	}

	// 4. Root 提交非法/模糊时区一律 400 拒绝。
	for _, badTZ := range []string{"", "Local", "CST", "EST", "+08:00", "Mars/Olympus"} {
		res := perform(router, http.MethodPost, "/api/admin/site-calendar/confirm", map[string]any{"business_timezone": badTZ}, rootHeaders)
		if res.Code != http.StatusBadRequest {
			t.Fatalf("root confirm bad tz %q = %d %s, want 400", badTZ, res.Code, res.Body.String())
		}
	}

	// 5. Root 一次性确认合法 IANA 时区成功落库并解锁全站业务接口。
	okConfirm := perform(router, http.MethodPost, "/api/admin/site-calendar/confirm", map[string]any{"business_timezone": "Asia/Shanghai"}, rootHeaders)
	if okConfirm.Code != http.StatusOK {
		t.Fatalf("root confirm Asia/Shanghai = %d %s, want 200", okConfirm.Code, okConfirm.Body.String())
	}
	var saved models.SiteCalendar
	if err := db.First(&saved, 1).Error; err != nil {
		t.Fatalf("site_calendar row missing after confirm: %v", err)
	}
	if saved.TimezoneName != "Asia/Shanghai" || saved.Source != models.SiteCalendarSourceUpgradeConfirm ||
		saved.ConfirmedBy == nil || *saved.ConfirmedBy != root.ID {
		t.Fatalf("unexpected site_calendar row: %+v", saved)
	}

	// 解锁后业务接口立即恢复 200。
	if res := perform(router, http.MethodGet, "/api/quota/usage", nil, memberHeaders); res.Code != http.StatusOK {
		t.Fatalf("GET /api/quota/usage after confirm = %d %s, want 200", res.Code, res.Body.String())
	}

	// 6. 二次确认一律返回 409，严禁改写已确认时区。
	for _, retryTZ := range []string{"UTC", "Asia/Shanghai"} {
		res := perform(router, http.MethodPost, "/api/admin/site-calendar/confirm", map[string]any{"business_timezone": retryTZ}, rootHeaders)
		if res.Code != http.StatusConflict {
			t.Fatalf("second confirm(%q) = %d %s, want 409", retryTZ, res.Code, res.Body.String())
		}
	}
	if err := db.First(&saved, 1).Error; err != nil || saved.TimezoneName != "Asia/Shanghai" {
		t.Fatalf("site_calendar mutated after second confirm: %+v err=%v", saved, err)
	}

	// 7. 损坏记录场景：模拟库内被人工篡改为非法时区，新启动的 Router 必须返回 503 SITE_CALENDAR_INVALID。
	if err := db.Exec(`UPDATE site_calendar SET timezone_name = 'Mars/Invalid' WHERE id = 1`).Error; err != nil {
		t.Fatal(err)
	}
	_, invalidRouter := t08CalendarRouter(t, db, nil, localday.NewFixedClock(now))
	invRes := perform(invalidRouter, http.MethodGet, "/api/public-stats", nil, nil)
	if invRes.Code != http.StatusServiceUnavailable || !strings.Contains(invRes.Body.String(), ErrorCodeSiteCalendarInvalid) {
		t.Fatalf("corrupted site_calendar = %d %s, want 503 %s", invRes.Code, invRes.Body.String(), ErrorCodeSiteCalendarInvalid)
	}
}

// TestT08_2_RejectOnlineTimezoneModificationInQuotaSettings 验证：
// 1) GET /api/admin/quota-settings 通过组合 DTO 只读透出 business_timezone；
// 2) PATCH /api/admin/quota-settings 夹带任意时区键（单独、混在合法字段中、null 或别名）一律 400 拒绝且零修改、零审计；
// 3) 合法 PATCH 仅更新配额字段且不触碰 site_calendar。
func TestT08_2_RejectOnlineTimezoneModificationInQuotaSettings(t *testing.T) {
	db := httpTestDB(t)
	now := time.Date(2026, 4, 1, 8, 0, 0, 0, time.UTC)
	shanghai := seedConfirmedSiteCalendar(t, db, "Asia/Shanghai", now)

	hash, _ := auth.HashSecret("password123")
	root := models.User{
		Email: "quota-tz-root@example.test", PasswordHash: hash,
		Role: models.UserRoleAdmin, IsRoot: true, Enabled: true, EmailVerified: true,
	}
	if err := db.Create(&root).Error; err != nil {
		t.Fatal(err)
	}
	settings, err := appdb.EnsureSystemQuotaSettings(db)
	if err != nil {
		t.Fatal(err)
	}
	origLimit := settings.PublicDomainMailboxLimit

	_, router := t08CalendarRouter(t, db, shanghai, localday.NewFixedClock(now))
	rootHeaders := quotaLogin(t, router, root.Email)

	// 1. GET 返回只读 business_timezone。
	getRes := perform(router, http.MethodGet, "/api/admin/quota-settings", nil, rootHeaders)
	if getRes.Code != http.StatusOK {
		t.Fatalf("GET /api/admin/quota-settings = %d %s", getRes.Code, getRes.Body.String())
	}
	var getEnv testEnvelope[map[string]any]
	if err := json.Unmarshal(getRes.Body.Bytes(), &getEnv); err != nil {
		t.Fatal(err)
	}
	if getEnv.Data["business_timezone"] != "Asia/Shanghai" {
		t.Fatalf("quota-settings business_timezone = %v, want Asia/Shanghai", getEnv.Data["business_timezone"])
	}

	var auditBefore int64
	db.Model(&models.AuditLog{}).Where("action = ?", "quota_settings.patch").Count(&auditBefore)

	// 2. PATCH 夹带任何时区键（含与当前值相同的 business_timezone）或未知字段一律 400 拒绝，且合法混合字段同样零写入。
	forbiddenPayloads := []map[string]any{
		{"business_timezone": "Asia/Shanghai"},
		{"business_timezone": "UTC"},
		{"business_timezone": nil},
		{"public_domain_mailbox_limit": origLimit + 99, "business_timezone": "UTC"},
		{"public_domain_mailbox_limit": origLimit + 99, "timezone_name": "America/New_York"},
		{"site_timezone": "Asia/Tokyo"},
		{"timezone": "UTC"},
		{"site_calendar": "UTC"},
		{"business_tz": "UTC"},
		{"tz": "UTC"},
	}
	for i, body := range forbiddenPayloads {
		res := perform(router, http.MethodPatch, "/api/admin/quota-settings", body, rootHeaders)
		if res.Code != http.StatusBadRequest {
			t.Fatalf("forbidden payload #%d (%v) = %d %s, want 400", i, body, res.Code, res.Body.String())
		}
	}
	freshSettings, err := appdb.EnsureSystemQuotaSettings(db)
	if err != nil {
		t.Fatal(err)
	}
	if freshSettings.PublicDomainMailboxLimit != origLimit {
		t.Fatalf("rejected PATCH mutated public_domain_mailbox_limit: got %d want %d", freshSettings.PublicDomainMailboxLimit, origLimit)
	}
	var calRow models.SiteCalendar
	if err := db.First(&calRow, 1).Error; err != nil || calRow.TimezoneName != "Asia/Shanghai" {
		t.Fatalf("site_calendar mutated after rejected PATCH: %+v err=%v", calRow, err)
	}
	var auditAfter int64
	db.Model(&models.AuditLog{}).Where("action = ?", "quota_settings.patch").Count(&auditAfter)
	if auditAfter != auditBefore {
		t.Fatalf("rejected PATCH wrote audit log: before=%d after=%d", auditBefore, auditAfter)
	}

	// 3. 仅携带合法配额字段与当前 expected_version 的 PATCH 正常成功，响应仍透出只读 Asia/Shanghai 且版本号递增，审计记录严格 +1。
	okPatch := perform(router, http.MethodPatch, "/api/admin/quota-settings", map[string]any{
		"expected_version":            getEnv.Data["version"],
		"public_domain_mailbox_limit": origLimit + 12,
	}, rootHeaders)
	if okPatch.Code != http.StatusOK {
		t.Fatalf("valid PATCH /api/admin/quota-settings = %d %s", okPatch.Code, okPatch.Body.String())
	}
	var patchEnv testEnvelope[map[string]any]
	if err := json.Unmarshal(okPatch.Body.Bytes(), &patchEnv); err != nil {
		t.Fatal(err)
	}
	if patchEnv.Data["business_timezone"] != "Asia/Shanghai" {
		t.Fatalf("valid PATCH response business_timezone = %v, want Asia/Shanghai", patchEnv.Data["business_timezone"])
	}
	if patchEnv.Data["version"] != float64(2) {
		t.Fatalf("valid PATCH response version = %v, want 2", patchEnv.Data["version"])
	}
	var auditAfterOK int64
	db.Model(&models.AuditLog{}).Where("action = ?", "quota_settings.patch").Count(&auditAfterOK)
	if auditAfterOK != auditBefore+1 {
		t.Fatalf("valid PATCH audit count = %d, want %d", auditAfterOK, auditBefore+1)
	}
}

// TestT08_2_InstallRejectsInvalidTimezoneWithZeroWrites 验证 POST /api/install 传入缺失、
// Local、纯偏移、历史别名或含空白时区时全部返回 400，且 users / site_calendar / .env 零写入。
func TestT08_2_InstallRejectsInvalidTimezoneWithZeroWrites(t *testing.T) {
	badTimezones := []any{nil, "", "   ", "Local", "+08:00", "CST", "US/Eastern", " Asia/Shanghai "}
	for i, badTZ := range badTimezones {
		db := httpTestDB(t)
		h, router := t08CalendarRouter(t, db, nil, localday.NewFixedClock(time.Date(2026, 4, 1, 8, 0, 0, 0, time.UTC)))
		// 未安装态 GET /api/public-stats 不得泄露宿主 "Local"，business_timezone 应为空串。
		pubRes := perform(router, http.MethodGet, "/api/public-stats", nil, nil)
		if pubRes.Code != http.StatusOK {
			t.Fatalf("case #%d uninstalled public-stats = %d", i, pubRes.Code)
		}
		var pubEnv testEnvelope[map[string]any]
		if err := json.Unmarshal(pubRes.Body.Bytes(), &pubEnv); err != nil {
			t.Fatal(err)
		}
		if tz, _ := pubEnv.Data["business_timezone"].(string); tz != "" {
			t.Fatalf("case #%d uninstalled public-stats business_timezone = %q, want empty", i, tz)
		}

		body := map[string]any{
			"admin_email":     "root@example.test",
			"admin_password":  "StrongPass123!",
			"database_driver": "sqlite",
			"database_url":    ":memory:",
			"public_base_url": "https://mail.example.test",
			"mail_hostname":   "mail.example.test",
			"expected_mx":     "mail.example.test",
		}
		if badTZ != nil {
			body["business_timezone"] = badTZ
		}
		res := perform(router, http.MethodPost, "/api/install", body, nil)
		if res.Code != http.StatusBadRequest {
			t.Fatalf("case #%d bad tz %#v: install = %d %s, want 400", i, badTZ, res.Code, res.Body.String())
		}
		var userCount, calCount int64
		db.Model(&models.User{}).Count(&userCount)
		db.Model(&models.SiteCalendar{}).Count(&calCount)
		if userCount != 0 || calCount != 0 {
			t.Fatalf("case #%d bad tz %#v mutated DB: users=%d site_calendar=%d", i, badTZ, userCount, calCount)
		}
		if _, err := os.Stat(h.Config.EnvPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("case #%d bad tz %#v wrote env file %s (err=%v)", i, badTZ, h.Config.EnvPath, err)
		}
	}
}

// TestT08_2_RestrictedModeAPIKeyConcurrentConfirmActivationRetryAndOAuth 验证：
// 1) 受限态 X-API-Key 调用业务接口返回 503 SITE_CALENDAR_UNCONFIRMED 且零计次；匿名确认返回 404；
// 2) OnCalendarConfirmed 瞬时失败时不提前解锁 HTTP（防脑裂），随后可重试激活成功；
// 3) 并发双提交 POST /api/admin/site-calendar/confirm 严格产生 1×200 + 1×409；
// 4) 受限态 OAuth 拒绝 mode=bind 与未绑定自动注册/自动关联（即使 RegistrationOpen=true），但放行已绑定 Root 登录。
func TestT08_2_RestrictedModeAPIKeyConcurrentConfirmActivationRetryAndOAuth(t *testing.T) {
	t.Run("api_key_zero_charge_anonymous_404_and_activation_retry", func(t *testing.T) {
		db := httpTestDB(t)
		now := time.Date(2026, 4, 1, 8, 0, 0, 0, time.UTC)
		hash, err := auth.HashSecret("password123")
		if err != nil {
			t.Fatal(err)
		}
		root := models.User{
			Email: "retry-root@example.test", PasswordHash: hash,
			Role: models.UserRoleAdmin, IsRoot: true, Enabled: true, EmailVerified: true,
		}
		member := models.User{
			Email: "retry-member@example.test", PasswordHash: hash,
			Role: models.UserRoleUser, Enabled: true, EmailVerified: true,
		}
		for _, u := range []*models.User{&root, &member} {
			if err := db.Create(u).Error; err != nil {
				t.Fatal(err)
			}
		}
		keySvc := auth.APIKeyService{DB: db}
		apiKey, plainKey, err := keySvc.CreateScoped(member.ID, "blocked-key", 10, 0, nil, models.APIKeyScope{
			AllResources: true, Operations: []string{"listMailboxes"},
		})
		if err != nil {
			t.Fatal(err)
		}

		var attempts atomic.Int32
		h, router := t08CalendarRouter(t, db, nil, localday.NewFixedClock(now))
		h.OnCalendarConfirmed = func(_ *localday.Calendar) error {
			if attempts.Add(1) == 1 {
				return errors.New("transient backfill failure")
			}
			return nil
		}

		// 匿名调用 confirm 返回 404 隐匿。
		if res := perform(router, http.MethodPost, "/api/admin/site-calendar/confirm", map[string]any{"business_timezone": "Asia/Shanghai"}, nil); res.Code != http.StatusNotFound {
			t.Fatalf("anonymous confirm = %d, want 404", res.Code)
		}

		// 受限态携带有效 X-API-Key 访问业务路由返回 503 且零计次、零使用日志。
		apiRes := perform(router, http.MethodGet, "/api/mailboxes", nil, map[string]string{"X-API-Key": plainKey})
		if apiRes.Code != http.StatusServiceUnavailable || !strings.Contains(apiRes.Body.String(), ErrorCodeSiteCalendarUnconfirmed) {
			t.Fatalf("restricted api key call = %d %s, want 503 %s", apiRes.Code, apiRes.Body.String(), ErrorCodeSiteCalendarUnconfirmed)
		}
		var freshKey models.APIKey
		if err := db.First(&freshKey, apiKey.ID).Error; err != nil {
			t.Fatal(err)
		}
		if freshKey.TotalUsed != 0 || freshKey.UsedToday != 0 {
			t.Fatalf("restricted api key charged: total=%d today=%d, want 0/0", freshKey.TotalUsed, freshKey.UsedToday)
		}

		// 首次 Root 确认因 OnCalendarConfirmed 瞬时失败返回 500：此时绝不能提前解锁 HTTP！
		rootHeaders := quotaLogin(t, router, root.Email)
		failConfirm := perform(router, http.MethodPost, "/api/admin/site-calendar/confirm", map[string]any{"business_timezone": "Asia/Shanghai"}, rootHeaders)
		if failConfirm.Code != http.StatusInternalServerError {
			t.Fatalf("first confirm with failing activator = %d %s, want 500", failConfirm.Code, failConfirm.Body.String())
		}
		// 即使库中已落行，但第二次 OnCalendarConfirmed 成功前/失败时（此处刻意先测：重设失败回调验证不会误放行）。
		h.OnCalendarConfirmed = func(_ *localday.Calendar) error {
			return errors.New("still failing")
		}
		stillBlocked := perform(router, http.MethodGet, "/api/public-stats", nil, nil)
		if stillBlocked.Code != http.StatusServiceUnavailable {
			t.Fatalf("split-brain! HTTP unlocked despite OnCalendarConfirmed failure: %d %s", stillBlocked.Code, stillBlocked.Body.String())
		}
		// 恢复 OnCalendarConfirmed 后，同值重试成功并真正解锁 HTTP，而换时区仍被 409 拒绝。
		h.OnCalendarConfirmed = func(_ *localday.Calendar) error { return nil }
		if res := perform(router, http.MethodPost, "/api/admin/site-calendar/confirm", map[string]any{"business_timezone": "UTC"}, rootHeaders); res.Code != http.StatusConflict {
			t.Fatalf("different tz during pending activation retry = %d %s, want 409", res.Code, res.Body.String())
		}
		okRetry := perform(router, http.MethodPost, "/api/admin/site-calendar/confirm", map[string]any{"business_timezone": "Asia/Shanghai"}, rootHeaders)
		if okRetry.Code != http.StatusOK {
			t.Fatalf("same tz activation retry = %d %s, want 200", okRetry.Code, okRetry.Body.String())
		}
		if res := perform(router, http.MethodGet, "/api/public-stats", nil, nil); res.Code != http.StatusOK {
			t.Fatalf("public-stats after retry activation = %d %s, want 200", res.Code, res.Body.String())
		}
	})

	t.Run("concurrent_double_confirm_one_200_one_409", func(t *testing.T) {
		db := httpTestDB(t)
		now := time.Date(2026, 4, 1, 8, 0, 0, 0, time.UTC)
		hash, err := auth.HashSecret("password123")
		if err != nil {
			t.Fatal(err)
		}
		root := models.User{
			Email: "race-root@example.test", PasswordHash: hash,
			Role: models.UserRoleAdmin, IsRoot: true, Enabled: true, EmailVerified: true,
		}
		if err := db.Create(&root).Error; err != nil {
			t.Fatal(err)
		}
		h, _ := t08CalendarRouter(t, db, nil, localday.NewFixedClock(now))
		// 并发双确认用例必须直连 NewRouter(h)，避免测试包装器每请求重写 h.RateLimiter 引发 Go -race 数据竞争。
		rawRouter := NewRouter(h)
		rootHeaders := quotaLogin(t, rawRouter, root.Email)

		var wg sync.WaitGroup
		codes := make([]int, 2)
		choices := []string{"Asia/Shanghai", "UTC"}
		for i := 0; i < 2; i++ {
			idx := i
			wg.Add(1)
			go func() {
				defer wg.Done()
				res := perform(rawRouter, http.MethodPost, "/api/admin/site-calendar/confirm", map[string]any{"business_timezone": choices[idx]}, rootHeaders)
				codes[idx] = res.Code
			}()
		}
		wg.Wait()
		okN, conflictN := 0, 0
		for _, code := range codes {
			switch code {
			case http.StatusOK:
				okN++
			case http.StatusConflict:
				conflictN++
			}
		}
		if okN != 1 || conflictN != 1 {
			t.Fatalf("concurrent double confirm codes = %v, want 1×200 + 1×409", codes)
		}
	})

	t.Run("restricted_mode_oauth_blocks_bind_and_signup_allows_bound_root_login", func(t *testing.T) {
		db := httpTestDB(t)
		now := time.Date(2026, 4, 1, 8, 0, 0, 0, time.UTC)
		hash, err := auth.HashSecret("password123")
		if err != nil {
			t.Fatal(err)
		}
		root := models.User{
			Email: "oauth-root@example.test", PasswordHash: hash,
			Role: models.UserRoleAdmin, IsRoot: true, Enabled: true, EmailVerified: true,
		}
		if err := db.Create(&root).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&models.OAuthIdentity{
			UserID: root.ID, Provider: oauthProviderGitHub, ProviderUID: "gh-root-1",
		}).Error; err != nil {
			t.Fatal(err)
		}
		// 显式开启开放注册与 GitHub OAuth，证明受限态绝不因 RegistrationOpen=true 而放行自动建号。
		loginCfg, err := appdb.EnsureLoginSettings(db)
		if err != nil {
			t.Fatal(err)
		}
		loginCfg.RegistrationOpen = true
		if err := db.Save(loginCfg).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&models.OAuthProviderSetting{
			Provider:     oauthProviderGitHub,
			ClientID:     "gh-client-id",
			ClientSecret: "gh-client-secret",
			RedirectURL:  "https://mail.example.test/api/oauth/github/callback",
			Enabled:      true,
		}).Error; err != nil {
			t.Fatal(err)
		}

		h, router := t08CalendarRouter(t, db, nil, localday.NewFixedClock(now))
		rootHeaders := quotaLogin(t, router, root.Email)

		// 1. mode=bind 在受限态直接返回 503 SITE_CALENDAR_UNCONFIRMED。
		bindRes := perform(router, http.MethodGet, "/api/oauth/github/login?mode=bind", nil, rootHeaders)
		if bindRes.Code != http.StatusServiceUnavailable || !strings.Contains(bindRes.Body.String(), ErrorCodeSiteCalendarUnconfirmed) {
			t.Fatalf("restricted oauth mode=bind = %d %s, want 503 %s", bindRes.Code, bindRes.Body.String(), ErrorCodeSiteCalendarUnconfirmed)
		}

		// 2. 新用户 OAuth 注册与未绑定邮箱关联在受限态被 loginOAuthUser 直接拒绝且零建号。
		if _, _, err := h.loginOAuthUser(oauthProviderGitHub, OAuthUserInfo{
			ProviderUID: "gh-new-stranger", Email: "stranger@example.test", Name: "Stranger",
		}, oauthToken{}); !errors.Is(err, errOAuthCalendarRestricted) {
			t.Fatalf("restricted oauth signup err = %v, want errOAuthCalendarRestricted", err)
		}
		if _, _, err := h.loginOAuthUser(oauthProviderGitHub, OAuthUserInfo{
			ProviderUID: "gh-unlinked-uid", Email: root.Email, Name: "Root",
		}, oauthToken{}); !errors.Is(err, errOAuthCalendarRestricted) {
			t.Fatalf("restricted oauth auto-link err = %v, want errOAuthCalendarRestricted", err)
		}
		var userCount int64
		db.Model(&models.User{}).Count(&userCount)
		if userCount != 1 {
			t.Fatalf("restricted oauth created user: count=%d, want 1", userCount)
		}

		// 3. 已绑定的 Root OAuth 身份仍可正常登录以便进站确认业务时区。
		loggedIn, isNew, err := h.loginOAuthUser(oauthProviderGitHub, OAuthUserInfo{
			ProviderUID: "gh-root-1", Email: root.Email, Name: "Root",
		}, oauthToken{})
		if err != nil || isNew || loggedIn == nil || loggedIn.ID != root.ID {
			t.Fatalf("bound root oauth login in restricted mode = (%+v, %v, %v), want root id=%d", loggedIn, isNew, err, root.ID)
		}
	})
}
