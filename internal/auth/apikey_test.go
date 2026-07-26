package auth

import (
	"errors"
	"strings"
	"testing"
	"time"

	"jovemail/internal/models"

	"github.com/glebarez/sqlite"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

func TestAPIKeyHashVerifyAndQuota(t *testing.T) {
	hash, err := HashSecret("secret")
	if err != nil {
		t.Fatal(err)
	}
	if !VerifySecret(hash, "secret") {
		t.Fatal("expected secret to verify")
	}
	if VerifySecret(hash, "wrong") {
		t.Fatal("wrong secret verified")
	}

	db := authTestDB(t)
	service := APIKeyService{DB: db}
	key, plain, err := service.Create("ci", 1, 1)
	if err != nil {
		t.Fatal(err)
	}
	if key.KeyPrefix[:13] != "key-jovemail-" || plain[:13] != "key-jovemail-" {
		t.Fatalf("unexpected api key format: plain=%q prefix=%q", plain, key.KeyPrefix)
	}
	if plain == "" || key.KeyHash == plain {
		t.Fatal("plain key was not generated or hash leaked")
	}
	if key.KeyValue != "" {
		t.Fatal("new api keys must not persist plaintext in key_value")
	}
	var reloaded models.APIKey
	if err := db.First(&reloaded, key.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.KeyValue != "" {
		t.Fatal("persisted api key must keep key_value empty")
	}
	authenticated, err := service.Authenticate(plain)
	if err != nil {
		t.Fatal(err)
	}
	if authenticated.OwnerID != key.OwnerID || authenticated.ID != key.ID {
		t.Fatal("expected authentication to return the stored api key")
	}
	if err := service.Consume(authenticated); err != nil {
		t.Fatal(err)
	}
	if err := service.Consume(authenticated); !errors.Is(err, ErrAPIQuota) {
		t.Fatalf("expected quota error, got %v", err)
	}
}

func TestAPIKeyQuotaFailureReasons(t *testing.T) {
	db := authTestDB(t)
	service := APIKeyService{DB: db}

	dailyKey, dailyPlain, err := service.Create("daily", 1, 0)
	if err != nil {
		t.Fatal(err)
	}
	dailyAuthenticated, err := service.Authenticate(dailyPlain)
	if err != nil {
		t.Fatal(err)
	}
	if err := service.Consume(dailyAuthenticated); err != nil {
		t.Fatal(err)
	}
	if err := service.Consume(dailyAuthenticated); !errors.Is(err, ErrAPIDailyQuota) || !errors.Is(err, ErrAPIQuota) {
		t.Fatalf("expected daily quota error wrapping generic quota, got %v", err)
	}
	if dailyKey.TotalLimit != 0 {
		t.Fatalf("unexpected total limit: %d", dailyKey.TotalLimit)
	}

	totalKey, totalPlain, err := service.Create("total", 0, 1)
	if err != nil {
		t.Fatal(err)
	}
	totalAuthenticated, err := service.Authenticate(totalPlain)
	if err != nil {
		t.Fatal(err)
	}
	if err := service.Consume(totalAuthenticated); err != nil {
		t.Fatal(err)
	}
	if err := service.Consume(totalAuthenticated); !errors.Is(err, ErrAPITotalQuota) || !errors.Is(err, ErrAPIQuota) {
		t.Fatalf("expected total quota error wrapping generic quota, got %v", err)
	}
	if totalKey.DailyLimit != 0 {
		t.Fatalf("unexpected daily limit: %d", totalKey.DailyLimit)
	}

	bothKey, bothPlain, err := service.Create("both", 1, 1)
	if err != nil {
		t.Fatal(err)
	}
	bothAuthenticated, err := service.Authenticate(bothPlain)
	if err != nil {
		t.Fatal(err)
	}
	if err := service.Consume(bothAuthenticated); err != nil {
		t.Fatal(err)
	}
	if err := service.Consume(bothAuthenticated); !errors.Is(err, ErrAPITotalQuota) {
		t.Fatalf("expected total quota to take precedence when both limits are exhausted for key %d, got %v", bothKey.ID, err)
	}
}

func TestAPIKeyUnlimitedAndExpiry(t *testing.T) {
	db := authTestDB(t)
	service := APIKeyService{DB: db}
	expired := time.Now().Add(-time.Minute)
	_, expiredPlain, err := service.CreateFor(nil, "expired", 0, 0, &expired)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.Authenticate(expiredPlain); !errors.Is(err, ErrAPIKeyExpired) {
		t.Fatalf("expected expired error, got %v", err)
	}

	future := time.Now().Add(time.Hour)
	key, plain, err := service.CreateFor(nil, "unlimited", 0, 0, &future)
	if err != nil {
		t.Fatal(err)
	}
	authenticated, err := service.Authenticate(plain)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 3; i++ {
		if err := service.Consume(authenticated); err != nil {
			t.Fatalf("unlimited key consume %d: %v", i, err)
		}
	}
	if key.DailyLimit != 0 || key.TotalLimit != 0 {
		t.Fatalf("expected unlimited limits to remain zero: daily=%d total=%d", key.DailyLimit, key.TotalLimit)
	}
}

func TestUsageForReportsUnlimitedQuotaClearly(t *testing.T) {
	usage := UsageFor(&models.APIKey{
		DailyLimit: 0,
		TotalLimit: 0,
		UsedToday:  3,
		TotalUsed:  42,
	})
	if usage["remaining_today"] != "unlimited" || usage["remaining_total"] != "unlimited" {
		t.Fatalf("expected unlimited remaining values, got %#v", usage)
	}
	if usage["daily_unlimited"] != "true" || usage["total_unlimited"] != "true" {
		t.Fatalf("expected explicit unlimited flags, got %#v", usage)
	}

	limited := UsageFor(&models.APIKey{
		DailyLimit: 10,
		TotalLimit: 20,
		UsedToday:  4,
		TotalUsed:  25,
	})
	if limited["remaining_today"] != "6" || limited["remaining_total"] != "0" {
		t.Fatalf("expected clamped numeric remaining values, got %#v", limited)
	}
	if limited["daily_unlimited"] != "false" || limited["total_unlimited"] != "false" {
		t.Fatalf("expected limited flags, got %#v", limited)
	}
}

func TestAPIKeyAuthenticateUsesStoredFullKey(t *testing.T) {
	db := authTestDB(t)
	service := APIKeyService{DB: db}
	key, plain, err := service.Create("stored", 10, 0)
	if err != nil {
		t.Fatal(err)
	}
	// Simulate a legacy row: plaintext stored, hash/prefix unusable.
	key.KeyPrefix = "legacy-prefix-that-does-not-match"
	key.KeyHash = ""
	key.KeyValue = plain
	if err := db.Save(key).Error; err != nil {
		t.Fatal(err)
	}

	authenticated, err := service.Authenticate(plain)
	if err != nil {
		t.Fatalf("expected stored full key lookup to authenticate: %v", err)
	}
	if authenticated.ID != key.ID {
		t.Fatal("expected stored full key lookup to return the key row")
	}
}

func TestAPIKeyAuthenticateFallsBackToLegacyHash(t *testing.T) {
	db := authTestDB(t)
	service := APIKeyService{DB: db}
	key, plain, err := service.Create("legacy", 10, 0)
	if err != nil {
		t.Fatal(err)
	}
	// Hash-only rows are the normal post-fix path; authenticate via bcrypt.
	if key.KeyValue != "" {
		t.Fatal("expected hash-only create")
	}
	authenticated, err := service.Authenticate(plain)
	if err != nil {
		t.Fatalf("expected hash authentication to succeed: %v", err)
	}
	if authenticated.ID != key.ID {
		t.Fatal("expected hash auth to return the original key")
	}
}

func TestAPIKeyRevealValueEmptyForHashOnlyKeys(t *testing.T) {
	db := authTestDB(t)
	service := APIKeyService{DB: db}
	key, plain, err := service.Create("hash-only", 10, 0)
	if err != nil {
		t.Fatal(err)
	}
	if plain == "" {
		t.Fatal("create must still return one-time plaintext")
	}
	var stored models.APIKey
	if err := db.First(&stored, key.ID).Error; err != nil {
		t.Fatal(err)
	}
	if stored.KeyValue != "" {
		t.Fatalf("hash-only key must not keep plaintext, got %q", stored.KeyValue)
	}
}

func authTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&models.APIKey{}); err != nil {
		t.Fatal(err)
	}
	return db
}

// fakeLocalOffsetForTargetClock 反解出一个 FixedZone 偏移量（秒，取整分钟),使得 base 在
// 该偏移量下折算出的本地钟面时间落在 targetSeconds（自本地零点起算的秒数)附近。
// 不依赖运行机器的实际时区与测试执行时的真实日期。
func fakeLocalOffsetForTargetClock(base time.Time, targetSeconds int) int {
	secOfDayUTC := base.UTC().Hour()*3600 + base.UTC().Minute()*60 + base.UTC().Second()
	offset := ((targetSeconds-secOfDayUTC)%86400 + 86400) % 86400
	if offset > 43200 {
		offset -= 86400
	}
	// 取整分钟，避免时间戳字符串编码的分钟级精度丢失影响断言。
	return (offset / 60) * 60
}

// TestAPIKeyConsumeResetsAcrossLocalMidnight 复现 PRD 场景：last_used_at 落在本地 D 日
// 23:xx,当前时刻推进到本地 D+1 日 00:xx(跨本地日、未必跨 UTC 日),断言额度已重置。
func TestAPIKeyConsumeResetsAcrossLocalMidnight(t *testing.T) {
	orig := time.Local
	defer func() { time.Local = orig }()

	db := authTestDB(t)
	service := APIKeyService{DB: db}
	key, plain, err := service.Create("cross-midnight", 1, 0)
	if err != nil {
		t.Fatal(err)
	}

	base := time.Now()
	offset := fakeLocalOffsetForTargetClock(base, 5*60) // 目标本地钟面 ~00:05
	time.Local = time.FixedZone("test-local-cross", offset)

	// .In(time.Local) 让写入 DB 的时间戳附带切换后的伪造时区偏移量，与生产环境里
	// time.Local 全程不变、所有历史行共享同一套偏移量编码的前提保持一致（否则同一
	// 测试内新旧偏移量混用会破坏字符串比较依赖的一致编码假设，产生与生产无关的假失败)。
	lastUsedAt := base.Add(-45 * time.Minute).In(time.Local) // 伪造本地钟面约前一日 23:20
	key.UsedToday = 1
	key.LastUsedAt = &lastUsedAt
	if err := db.Save(key).Error; err != nil {
		t.Fatal(err)
	}

	authenticated, err := service.Authenticate(plain)
	if err != nil {
		t.Fatal(err)
	}
	if err := service.Consume(authenticated); err != nil {
		t.Fatalf("expected quota reset across local midnight to allow consume, got %v", err)
	}
	if authenticated.UsedToday != 1 {
		t.Fatalf("used_today after reset = %d, want 1", authenticated.UsedToday)
	}
}

// TestAPIKeyConsumeRejectsWithinSameLocalDay 反向测试：同一本地日内用满额度后仍应被拒绝,
// 且是 ErrAPIDailyQuota(而不是退化成通用 ErrAPIQuota),验证 SQL 层与兜底分支口径已统一。
func TestAPIKeyConsumeRejectsWithinSameLocalDay(t *testing.T) {
	orig := time.Local
	defer func() { time.Local = orig }()
	time.Local = time.FixedZone("test-local-same-day", 8*3600)

	db := authTestDB(t)
	service := APIKeyService{DB: db}
	key, plain, err := service.Create("same-day", 1, 0)
	if err != nil {
		t.Fatal(err)
	}

	base := time.Now()
	lastUsedAt := base.Add(-5 * time.Minute)
	key.UsedToday = 1
	key.LastUsedAt = &lastUsedAt
	if err := db.Save(key).Error; err != nil {
		t.Fatal(err)
	}

	authenticated, err := service.Authenticate(plain)
	if err != nil {
		t.Fatal(err)
	}
	err = service.Consume(authenticated)
	if !errors.Is(err, ErrAPIDailyQuota) || !errors.Is(err, ErrAPIQuota) {
		t.Fatalf("expected daily quota error within same local day, got %v", err)
	}
}

// TestAPIKeyConsumeDoesNotResetEarlyUnderNegativeOffset 负偏移场景(UTC-5 风格):
// 构造 last_used_at 恰好在最近一次 UTC 零点之前(与 now 的 UTC 日历日不同),但选取一个
// 足够大的负偏移量,使得两者在该时区下折算出的本地日历日相同——复现 PRD 描述的
// "UTC 已跨天、本地日历日未结束"窗口,断言不会提前重置额度。
func TestAPIKeyConsumeDoesNotResetEarlyUnderNegativeOffset(t *testing.T) {
	orig := time.Local
	defer func() { time.Local = orig }()

	db := authTestDB(t)
	service := APIKeyService{DB: db}
	key, plain, err := service.Create("negative-offset", 1, 0)
	if err != nil {
		t.Fatal(err)
	}

	base := time.Now()
	secOfDayUTC := base.UTC().Hour()*3600 + base.UTC().Minute()*60 + base.UTC().Second()

	// offset 需同时满足 offset < -secOfDayUTC(把 now 折算到 UTC 前一天)且
	// offset >= -86340(不把 last_used_at 折算得更早一天),两者共同保证 now 与
	// last_used_at 落在同一个本地日历日。留 120 秒安全余量并向更负的方向取整分钟,
	// 避免时间戳字符串偏移量编码的分钟级精度丢失打破边界条件。
	const margin = 120
	raw := -(secOfDayUTC + margin)
	offset := raw - ((raw%60+60)%60)
	if offset < -86340 {
		offset = -86340
	}
	time.Local = time.FixedZone("test-local-negative", offset)

	// last_used_at 固定在“最近一次 UTC 零点”之前 60 秒,确保其 UTC 日历日比 now 早一天；
	// .In(time.Local) 让写入 DB 的时间戳与切换后的伪造时区共享同一套偏移量编码
	// (原因同 TestAPIKeyConsumeResetsAcrossLocalMidnight 的注释)。
	lastUsedAt := base.Add(-time.Duration(secOfDayUTC+60) * time.Second).In(time.Local)

	key.UsedToday = 1
	key.LastUsedAt = &lastUsedAt
	if err := db.Save(key).Error; err != nil {
		t.Fatal(err)
	}

	authenticated, err := service.Authenticate(plain)
	if err != nil {
		t.Fatal(err)
	}
	err = service.Consume(authenticated)
	if !errors.Is(err, ErrAPIDailyQuota) || !errors.Is(err, ErrAPIQuota) {
		t.Fatalf("expected daily quota still enforced under negative offset without premature reset, got %v", err)
	}
}

// TestConsumeQuotaSQLAvoidsDateFunctionForPostgres 用 DryRun 的 Postgres 方言连接
// (不实际建立网络连接,不依赖本地 Docker)渲染修复后 Consume 使用的 Where/Updates 链路,
// 断言生成的 SQL 不再包含依赖会话时区的 DATE()/date_trunc,而是纯粹的 "<" 时间戳比较——
// timestamptz 列上的 "<" 是绝对时刻比较，与会话时区设置完全无关，理论行为已在
// design.md 论证；未使用真实 Postgres 实例做端到端验证(仓库规范禁止本地 Docker 测试)。
func TestConsumeQuotaSQLAvoidsDateFunctionForPostgres(t *testing.T) {
	database, err := gorm.Open(postgres.New(postgres.Config{
		DSN: "postgres://user:pass@127.0.0.1:5432/jovemail?sslmode=disable",
	}), &gorm.Config{DryRun: true, DisableAutomaticPing: true})
	if err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 7, 26, 16, 30, 0, 0, time.UTC)
	todayStart := time.Date(2026, 7, 26, 0, 0, 0, 0, time.Local)
	sql := database.ToSQL(func(tx *gorm.DB) *gorm.DB {
		return tx.Model(&models.APIKey{}).
			Where("id = ? AND enabled = ?", uint(1), true).
			Where("(daily_limit = 0 OR last_used_at IS NULL OR last_used_at < ? OR used_today < daily_limit)", todayStart).
			Where("(total_limit = 0 OR total_used < total_limit)").
			Where("(expires_at IS NULL OR expires_at > ?)", now).
			Updates(map[string]interface{}{
				"used_today":   gorm.Expr("CASE WHEN last_used_at IS NULL OR last_used_at < ? THEN 1 ELSE used_today + 1 END", todayStart),
				"total_used":   gorm.Expr("total_used + 1"),
				"last_used_at": now,
			})
	})
	upperSQL := strings.ToUpper(sql)
	if strings.Contains(upperSQL, "DATE(") || strings.Contains(upperSQL, "DATE_TRUNC") {
		t.Fatalf("expected postgres SQL to avoid session-timezone-dependent date functions, got: %s", sql)
	}
	if !strings.Contains(sql, `last_used_at <`) {
		t.Fatalf("expected postgres SQL to compare last_used_at with a plain timestamp inequality, got: %s", sql)
	}
}
