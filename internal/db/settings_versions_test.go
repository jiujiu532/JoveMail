package db

import (
	"errors"
	"io/fs"
	"strings"
	"testing"
	"time"

	migrationFiles "jovemail/internal/db/migrations"
	"jovemail/internal/models"
)

func TestAutoMigrateSettingsVersionsAndHistory(t *testing.T) {
	// 1. 全新空库幂等迁移两次，校验 26 号迁移、历史表、白名单约束与全部版本列。
	database := openSQLiteTestDB(t)
	for pass := 1; pass <= 2; pass++ {
		if err := AutoMigrate(database); err != nil {
			t.Fatalf("pass %d AutoMigrate failed: %v", pass, err)
		}
		var row struct {
			Version uint64
			Name    string
			Count   int64
		}
		if err := database.Raw(
			"SELECT version, name, COUNT(*) AS count FROM schema_migrations WHERE version = 26 GROUP BY version, name",
		).Scan(&row).Error; err != nil {
			t.Fatal(err)
		}
		if row.Version != 26 || row.Name != "settings_versions_and_history" || row.Count != 1 {
			t.Fatalf("pass %d schema_migrations 26 = %+v, want version=26 name=settings_versions_and_history count=1", pass, row)
		}
		assertNotNullColumns(t, database, "system_mail_plane_settings", "revision")
		assertNotNullColumns(t, database, "plans", "config_rev")
		assertNotNullColumns(t, database, "system_billing_settings", "pricing_rev", "payment_rev")
		assertNotNullColumns(t, database, "login_settings", "registration_rev", "security_rev")
		assertNotNullColumns(t, database, "oauth_provider_settings", "revision")
		assertNotNullColumns(t, database, "system_quota_settings", "revision")
		assertNotNullColumns(t, database, "domain_check_settings", "revision")
		assertNotNullColumns(t, database, "donate_reward_settings", "revision")
		if !database.Migrator().HasTable(&models.PlanConfigHistory{}) {
			t.Fatalf("pass %d missing plan_config_history table", pass)
		}
		if !database.Migrator().HasTable(&models.SettingsConfigHistory{}) {
			t.Fatalf("pass %d missing settings_config_histories table", pass)
		}
	}

	// 2. 白名单之外的 scope 在 Go 辅助函数与数据库 CHECK 约束两层均必须被硬拒绝。
	for _, disallowed := range []string{"billing_rules", "payment_settings", "quota_settings", "domain_check_settings", "login_security", "plan"} {
		err := RecordSettingsHistory(database, models.SettingsConfigHistory{
			Scope:        disallowed,
			ObjectID:     1,
			Version:      1,
			SafeSnapshot: `{}`,
			SavedAt:      time.Now().UTC(),
		})
		if !errors.Is(err, ErrUnsupportedSettingsHistoryScope) {
			t.Fatalf("RecordSettingsHistory(%q) err = %v, want ErrUnsupportedSettingsHistoryScope", disallowed, err)
		}
		rawErr := database.Exec(
			"INSERT INTO settings_config_histories (scope, object_id, version, schema_version, safe_snapshot, actor_id, actor_email, saved_at) VALUES (?, 1, 1, 1, '{}', 1, 'root@test', ?)",
			disallowed, time.Now().UTC(),
		).Error
		if rawErr == nil {
			t.Fatalf("SQLite CHECK constraint failed to reject disallowed scope %q", disallowed)
		}
	}

	// 3. 模拟存量老库升级：预先写入全部设置表数据，随后移除新增版本列、历史表与 26 号迁移记录再重跑 AutoMigrate。
	legacy := openSQLiteTestDB(t)
	if err := AutoMigrate(legacy); err != nil {
		t.Fatalf("seed legacy schema failed: %v", err)
	}
	if _, err := EnsureLoginSettings(legacy); err != nil {
		t.Fatal(err)
	}
	if _, err := EnsureSystemQuotaSettings(legacy); err != nil {
		t.Fatal(err)
	}
	if _, err := EnsureSystemMailPlaneSettings(legacy); err != nil {
		t.Fatal(err)
	}
	if _, err := EnsureBillingSettings(legacy); err != nil {
		t.Fatal(err)
	}
	if err := legacy.Create(&models.OAuthProviderSetting{Provider: "github", ClientID: "cid", Enabled: false}).Error; err != nil {
		t.Fatal(err)
	}
	if err := legacy.Create(&models.DomainCheckSettings{
		ID: 1, Enabled: true, IntervalMinutes: 30, TimeoutMS: 3500, MaxConcurrency: 5,
		ResolverListJSON: `["1.1.1.1:53"]`, FailureThreshold: 2, RecoveryThreshold: 1,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := legacy.FirstOrCreate(&models.DonateRewardSettings{ID: 1, MinStayDays: 7, CommitmentDays: 30, RepairDays: 7, ViolationDays: 90, ExitLimit: 3, MachineJSON: `{}`}, models.DonateRewardSettings{ID: 1}).Error; err != nil {
		t.Fatal(err)
	}

	drops := []string{
		"ALTER TABLE system_mail_plane_settings DROP COLUMN revision",
		"ALTER TABLE plans DROP COLUMN config_rev",
		"ALTER TABLE system_billing_settings DROP COLUMN pricing_rev",
		"ALTER TABLE system_billing_settings DROP COLUMN payment_rev",
		"ALTER TABLE login_settings DROP COLUMN registration_rev",
		"ALTER TABLE login_settings DROP COLUMN security_rev",
		"ALTER TABLE oauth_provider_settings DROP COLUMN revision",
		"ALTER TABLE system_quota_settings DROP COLUMN revision",
		"ALTER TABLE domain_check_settings DROP COLUMN revision",
		"DROP TABLE plan_config_history",
		"DROP TABLE settings_config_histories",
		"DELETE FROM schema_migrations WHERE version = 26",
	}
	for _, stmt := range drops {
		if err := legacy.Exec(stmt).Error; err != nil {
			t.Fatalf("upgrade sim exec %q failed: %v", stmt, err)
		}
	}
	if err := AutoMigrate(legacy); err != nil {
		t.Fatalf("legacy upgrade AutoMigrate failed: %v", err)
	}

	checkColOne := func(table, col string) {
		t.Helper()
		var minVal int64
		if err := legacy.Raw("SELECT MIN(" + col + ") FROM " + table).Scan(&minVal).Error; err != nil {
			t.Fatalf("read %s.%s failed: %v", table, col, err)
		}
		if minVal != 1 {
			t.Fatalf("%s.%s = %d after upgrade, want 1", table, col, minVal)
		}
	}
	checkColOne("system_mail_plane_settings", "revision")
	checkColOne("plans", "config_rev")
	checkColOne("system_billing_settings", "pricing_rev")
	checkColOne("system_billing_settings", "payment_rev")
	checkColOne("login_settings", "registration_rev")
	checkColOne("login_settings", "security_rev")
	checkColOne("oauth_provider_settings", "revision")
	checkColOne("system_quota_settings", "revision")
	checkColOne("domain_check_settings", "revision")
	checkColOne("donate_reward_settings", "revision")

	// 4. 异常 0 值经 BackfillSettingsVersions 恢复为 1。
	if err := legacy.Exec("UPDATE system_billing_settings SET pricing_rev = 0, payment_rev = 0").Error; err != nil {
		t.Fatal(err)
	}
	if err := legacy.Exec("UPDATE donate_reward_settings SET revision = 0").Error; err != nil {
		t.Fatal(err)
	}
	if err := BackfillSettingsVersions(legacy); err != nil {
		t.Fatalf("BackfillSettingsVersions failed: %v", err)
	}
	checkColOne("system_billing_settings", "pricing_rev")
	checkColOne("system_billing_settings", "payment_rev")
	checkColOne("donate_reward_settings", "revision")

	// 5. 校验 PostgreSQL 双轨迁移 000026 SQL 使用 to_regclass('<table>') 且绝不硬编码 public.。
	pgSQLBytes, err := fs.ReadFile(migrationFiles.FS, "postgres/000026_settings_versions_and_history.up.sql")
	if err != nil {
		t.Fatalf("missing postgres migration 26: %v", err)
	}
	pgSQL := string(pgSQLBytes)
	if strings.Contains(pgSQL, "public.") {
		t.Fatalf("postgres migration 26 must follow current search_path, not hardcode public.: %s", pgSQL)
	}
	for _, want := range []string{
		"CREATE TABLE IF NOT EXISTS plan_config_history",
		"CREATE TABLE IF NOT EXISTS settings_config_histories",
		"scope IN ('donate_rewards', 'mail_planes')",
		"to_regclass('system_mail_plane_settings')",
		"to_regclass('plans')",
		"to_regclass('system_billing_settings')",
		"to_regclass('login_settings')",
		"to_regclass('oauth_provider_settings')",
		"to_regclass('system_quota_settings')",
		"to_regclass('domain_check_settings')",
		"to_regclass('donate_reward_settings')",
	} {
		if !strings.Contains(pgSQL, want) {
			t.Fatalf("postgres migration 26 missing %q", want)
		}
	}
}

func TestSettingsNormalizersUseColumnScopedUpdates(t *testing.T) {
	database := openSQLiteTestDB(t)
	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}

	// 验证 normalizeLoginSettings 仅补写缺失默认值，不覆盖同行的并发版本列或其他已保存字段。
	login := models.LoginSettings{
		ID:                    1,
		RegistrationOpen:      true,
		TurnstileEnabled:      true,
		TurnstileSiteKey:      "site-key-1",
		EmailVerificationMode: "",
		RegistrationRev:       5,
		SecurityRev:           7,
	}
	if err := database.Create(&login).Error; err != nil {
		t.Fatal(err)
	}
	staleCopy := login
	staleCopy.TurnstileSiteKey = "stale-site-key"
	staleCopy.SecurityRev = 3
	if _, err := normalizeLoginSettings(database, &staleCopy); err != nil {
		t.Fatal(err)
	}
	var reloadedLogin models.LoginSettings
	if err := database.First(&reloadedLogin, 1).Error; err != nil {
		t.Fatal(err)
	}
	if reloadedLogin.TurnstileSiteKey != "site-key-1" || reloadedLogin.SecurityRev != 7 || reloadedLogin.RegistrationRev != 5 {
		t.Fatalf("normalizeLoginSettings clobbered concurrent columns: %+v", reloadedLogin)
	}
	if reloadedLogin.EmailVerificationMode != models.EmailVerificationModeInternal {
		t.Fatalf("expected normalized mode internal, got %q", reloadedLogin.EmailVerificationMode)
	}

	// 验证 normalizeMailPlaneSettings 不覆盖并发写入的版本列或未归一化字段。
	plane := models.SystemMailPlaneSettings{
		ID:                 1,
		DomainEnabled:      false,
		AdvancedEnabled:    true,
		AdvancedBuyMin:     1,
		AdvancedBuyMax:     20,
		DomainBuyMin:       1,
		DomainBuyMax:       20,
		DomainTTLMinHours:  0,
		DomainTTLMaxHours:  72,
		FamilySettingsJSON: "",
		Revision:           9,
	}
	if err := database.Create(&plane).Error; err != nil {
		t.Fatal(err)
	}
	if err := database.Model(&plane).Update("domain_enabled", false).Error; err != nil {
		t.Fatal(err)
	}
	stalePlane := plane
	stalePlane.DomainEnabled = true
	stalePlane.Revision = 2
	if _, err := normalizeMailPlaneSettings(database, &stalePlane); err != nil {
		t.Fatal(err)
	}
	var reloadedPlane models.SystemMailPlaneSettings
	if err := database.First(&reloadedPlane, 1).Error; err != nil {
		t.Fatal(err)
	}
	if reloadedPlane.DomainEnabled || reloadedPlane.Revision != 9 {
		t.Fatalf("normalizeMailPlaneSettings clobbered concurrent columns: %+v", reloadedPlane)
	}
}
