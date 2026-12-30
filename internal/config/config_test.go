package config

import (
	"os"
	"strings"
	"testing"
	"time"
)

func TestLoadDoesNotFallbackSessionSecretToInboxSecret(t *testing.T) {
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	if err := os.Chdir(temp); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(wd); err != nil {
			t.Fatalf("restore working directory: %v", err)
		}
	})
	t.Setenv("INBOX_TOKEN_SECRET", "inbox-secret")
	t.Setenv("SESSION_SECRET", "")

	cfg := Load()
	if cfg.SessionSecret != "" {
		t.Fatalf("session secret = %q, want empty when SESSION_SECRET is unset", cfg.SessionSecret)
	}
}

func TestLoadReadsConfiguredEnvPath(t *testing.T) {
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	if err := os.Chdir(temp); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(wd); err != nil {
			t.Fatalf("restore working directory: %v", err)
		}
	})

	envPath := temp + "/generated.env"
	if err := os.WriteFile(envPath, []byte("SESSION_SECRET=generated-session\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CONFIG_ENV_PATH", envPath)
	t.Setenv("SESSION_SECRET", "")

	cfg := Load()
	if cfg.SessionSecret != "generated-session" {
		t.Fatalf("session secret = %q, want generated-session", cfg.SessionSecret)
	}
}

func TestLoadDisablesAPIKeyQueryParamByDefault(t *testing.T) {
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	if err := os.Chdir(temp); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(wd); err != nil {
			t.Fatalf("restore working directory: %v", err)
		}
	})
	t.Setenv("ALLOW_API_KEY_QUERY_PARAM", "")

	cfg := Load()
	if cfg.AllowAPIKeyQueryParam {
		t.Fatal("expected API key query parameter support to be disabled by default")
	}
}

func TestLoadDefaultsSQLiteDatabaseURLToJoveMail(t *testing.T) {
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	if err := os.Chdir(temp); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(wd); err != nil {
			t.Fatalf("restore working directory: %v", err)
		}
	})
	t.Setenv("DATABASE_URL", "")

	cfg := Load()
	if cfg.DatabaseURL != DefaultSQLiteDatabaseURL {
		t.Fatalf("database url = %q, want %q", cfg.DatabaseURL, DefaultSQLiteDatabaseURL)
	}
}

func TestLoadReadsDatabasePoolLimits(t *testing.T) {
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	if err := os.Chdir(temp); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(wd); err != nil {
			t.Fatalf("restore working directory: %v", err)
		}
	})
	t.Setenv("DB_MAX_OPEN_CONNS", "31")
	t.Setenv("DB_MAX_IDLE_CONNS", "7")

	cfg := Load()
	if cfg.DBMaxOpenConns != 31 {
		t.Fatalf("DBMaxOpenConns = %d, want 31", cfg.DBMaxOpenConns)
	}
	if cfg.DBMaxIdleConns != 7 {
		t.Fatalf("DBMaxIdleConns = %d, want 7", cfg.DBMaxIdleConns)
	}
}

func TestLoadCanEnableAPIKeyQueryParam(t *testing.T) {
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	if err := os.Chdir(temp); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(wd); err != nil {
			t.Fatalf("restore working directory: %v", err)
		}
	})
	t.Setenv("ALLOW_API_KEY_QUERY_PARAM", "true")

	cfg := Load()
	if !cfg.AllowAPIKeyQueryParam {
		t.Fatal("expected ALLOW_API_KEY_QUERY_PARAM=true to enable query parameter support")
	}
}

func TestLoadDefaultsInboundSpoolRetentionDaysTo30(t *testing.T) {
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	if err := os.Chdir(temp); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(wd); err != nil {
			t.Fatalf("restore working directory: %v", err)
		}
	})
	t.Setenv("INBOUND_SPOOL_RETENTION_DAYS", "")

	cfg := Load()
	if cfg.InboundSpoolRetentionDays != 30 {
		t.Fatalf("InboundSpoolRetentionDays = %d, want 30", cfg.InboundSpoolRetentionDays)
	}
}

func TestLoadReadsInboundSpoolRetentionDays(t *testing.T) {
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	if err := os.Chdir(temp); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(wd); err != nil {
			t.Fatalf("restore working directory: %v", err)
		}
	})
	t.Setenv("INBOUND_SPOOL_RETENTION_DAYS", "14")

	cfg := Load()
	if cfg.InboundSpoolRetentionDays != 14 {
		t.Fatalf("InboundSpoolRetentionDays = %d, want 14", cfg.InboundSpoolRetentionDays)
	}
}

func TestLoadCanDisableWebhooks(t *testing.T) {
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	if err := os.Chdir(temp); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(wd); err != nil {
			t.Fatalf("restore working directory: %v", err)
		}
	})
	t.Setenv("WEBHOOKS_ENABLED", "false")

	cfg := Load()
	if cfg.WebhooksEnabled {
		t.Fatal("expected WEBHOOKS_ENABLED=false to disable webhook delivery")
	}
}

func TestLoadDefaultsPublicIndexingToLanding(t *testing.T) {
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	if err := os.Chdir(temp); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(wd); err != nil {
			t.Fatalf("restore working directory: %v", err)
		}
	})
	t.Setenv("PUBLIC_INDEXING", "")

	cfg := Load()
	if cfg.PublicIndexing != PublicIndexingLanding {
		t.Fatalf("public indexing = %q, want %q", cfg.PublicIndexing, PublicIndexingLanding)
	}
}

func TestLoadNormalizesPublicIndexingEnv(t *testing.T) {
	for _, tc := range []struct {
		name  string
		value string
		want  string
	}{
		{name: "none", value: "none", want: PublicIndexingNone},
		{name: "docs", value: " docs ", want: PublicIndexingDocs},
		{name: "landing", value: "landing", want: PublicIndexingLanding},
		{name: "invalid", value: "true", want: PublicIndexingLanding},
	} {
		t.Run(tc.name, func(t *testing.T) {
			wd, err := os.Getwd()
			if err != nil {
				t.Fatal(err)
			}
			temp := t.TempDir()
			if err := os.Chdir(temp); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() {
				if err := os.Chdir(wd); err != nil {
					t.Fatalf("restore working directory: %v", err)
				}
			})
			t.Setenv("PUBLIC_INDEXING", tc.value)

			cfg := Load()
			if cfg.PublicIndexing != tc.want {
				t.Fatalf("public indexing = %q, want %q", cfg.PublicIndexing, tc.want)
			}
		})
	}
}

func TestLoadEnablesWebhooksByDefault(t *testing.T) {
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	if err := os.Chdir(temp); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(wd); err != nil {
			t.Fatalf("restore working directory: %v", err)
		}
	})
	t.Setenv("WEBHOOKS_ENABLED", "")

	cfg := Load()
	if !cfg.WebhooksEnabled {
		t.Fatal("expected webhook delivery to be enabled by default")
	}
}

func TestLoadDisablesMetricsByDefaultAndCanEnable(t *testing.T) {
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	if err := os.Chdir(temp); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(wd); err != nil {
			t.Fatalf("restore working directory: %v", err)
		}
	})

	t.Setenv("METRICS_ENABLED", "")
	cfg := Load()
	if cfg.MetricsEnabled {
		t.Fatal("expected metrics endpoint to be disabled by default")
	}

	t.Setenv("METRICS_ENABLED", "true")
	cfg = Load()
	if !cfg.MetricsEnabled {
		t.Fatal("expected METRICS_ENABLED=true to enable metrics endpoint")
	}
}

func TestLoadReadsOAuthProviderEnv(t *testing.T) {
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	if err := os.Chdir(temp); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(wd); err != nil {
			t.Fatalf("restore working directory: %v", err)
		}
	})
	t.Setenv("GITHUB_OAUTH_CLIENT_ID", "github-client")
	t.Setenv("GITHUB_OAUTH_CLIENT_SECRET", "github-secret")
	t.Setenv("GITHUB_OAUTH_REDIRECT_URL", "https://example.com/api/oauth/github/callback")
	t.Setenv("LINUXDO_OAUTH_CLIENT_ID", "linuxdo-client")
	t.Setenv("LINUXDO_OAUTH_CLIENT_SECRET", "linuxdo-secret")
	t.Setenv("LINUXDO_OAUTH_ENABLED", "false")

	cfg := Load()
	if cfg.GitHubOAuth.ClientID != "github-client" || cfg.GitHubOAuth.ClientSecret != "github-secret" || !cfg.GitHubOAuth.Enabled {
		t.Fatalf("unexpected github oauth config: %+v", cfg.GitHubOAuth)
	}
	if cfg.GitHubOAuth.RedirectURL != "https://example.com/api/oauth/github/callback" {
		t.Fatalf("github redirect = %q", cfg.GitHubOAuth.RedirectURL)
	}
	if cfg.LinuxDoOAuth.ClientID != "linuxdo-client" || cfg.LinuxDoOAuth.ClientSecret != "linuxdo-secret" || cfg.LinuxDoOAuth.Enabled {
		t.Fatalf("unexpected linux.do oauth config: %+v", cfg.LinuxDoOAuth)
	}
}

func TestValidateSessionSecretRejectsWeakProductionSecretAfterInstall(t *testing.T) {
	for _, secret := range []string{"", InsecureDefaultSecret, "change-this-too", "replace-with-another-long-random-secret"} {
		cfg := Config{DevMode: false, SessionSecret: secret, InboxTokenSecret: "random-inbox-secret"}
		if err := cfg.ValidateSessionSecret(true); err == nil {
			t.Fatalf("expected production validation to reject %q", secret)
		}
	}

	cfg := Config{DevMode: false, SessionSecret: "random-production-secret", InboxTokenSecret: "random-inbox-secret"}
	if err := cfg.ValidateSessionSecret(true); err != nil {
		t.Fatalf("expected production validation to accept configured secret: %v", err)
	}
}

func TestValidateSessionSecretRejectsWeakInboxTokenSecretAfterInstall(t *testing.T) {
	for _, secret := range []string{"", InsecureDefaultSecret, "short"} {
		cfg := Config{DevMode: false, SessionSecret: "random-production-secret", InboxTokenSecret: secret}
		if err := cfg.ValidateSessionSecret(true); err == nil {
			t.Fatalf("expected production validation to reject inbox token secret %q", secret)
		}
	}

	cfg := Config{DevMode: false, SessionSecret: "same-production-secret", InboxTokenSecret: "same-production-secret"}
	if err := cfg.ValidateSessionSecret(true); err == nil {
		t.Fatal("expected production validation to reject shared session and inbox token secrets")
	}
}

func TestIsInsecureSecretRejectsShortSecrets(t *testing.T) {
	if !IsInsecureSecret("a") {
		t.Fatal("expected a one-character secret to be insecure")
	}
	if IsInsecureSecret("long-enough-secret") {
		t.Fatal("expected a long custom secret to be accepted")
	}
}

func TestValidateSessionSecretAllowsInstallAndDevMode(t *testing.T) {
	productionBeforeInstall := Config{DevMode: false, SessionSecret: ""}
	if err := productionBeforeInstall.ValidateSessionSecret(false); err != nil {
		t.Fatalf("expected pre-install production to be allowed: %v", err)
	}

	devInstalled := Config{DevMode: true, SessionSecret: InsecureDefaultSecret}
	if err := devInstalled.ValidateSessionSecret(true); err != nil {
		t.Fatalf("expected dev mode to be allowed: %v", err)
	}
}

func TestValidateSecretEncryptionKeyRequiresInstalledProductionKey(t *testing.T) {
	if err := (Config{DevMode: false}).ValidateSecretEncryptionKey(true); err == nil {
		t.Fatal("expected installed production to require SECRET_ENCRYPTION_KEY")
	}
	if err := (Config{DevMode: false}).ValidateSecretEncryptionKey(false); err != nil {
		t.Fatalf("expected pre-install production to be allowed: %v", err)
	}
	if err := (Config{DevMode: true}).ValidateSecretEncryptionKey(true); err != nil {
		t.Fatalf("expected development mode to be allowed: %v", err)
	}
	if err := (Config{SecretEncryptionKey: "test-key"}).ValidateSecretEncryptionKey(true); err != nil {
		t.Fatalf("expected configured production key to be accepted: %v", err)
	}
}

func TestValidateAcceptsLoadedDefaults(t *testing.T) {
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	if err := os.Chdir(temp); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(wd); err != nil {
			t.Fatalf("restore working directory: %v", err)
		}
	})

	cfg := Load()
	if errs := cfg.Validate(); len(errs) != 0 {
		t.Fatalf("Validate() returned errors for defaults: %v", errs)
	}
}

func TestValidateReportsConfigurationErrors(t *testing.T) {
	cfg := Config{
		HTTPAddr:                   "3000",
		SMTPAddr:                   ":smtp",
		PublicBaseURL:              "localhost:3000",
		AllowedOrigin:              "ftp://example.com",
		DatabaseDriver:             "oracle",
		DatabaseURL:                "",
		DBMaxOpenConns:             0,
		DBMaxIdleConns:             -1,
		MaxMessageBytes:            0,
		MaxAttachmentBytes:         1,
		MessageRetention:           -time.Hour,
		APIKeyDefaultDailyCap:      -1,
		AuditLogRetentionDays:      0,
		AuditActivityRetentionDays: -1,
		InboundSpoolRetentionDays:  0,
	}

	errs := cfg.Validate()
	joined := make([]string, 0, len(errs))
	for _, err := range errs {
		joined = append(joined, err.Error())
	}
	got := strings.Join(joined, "\n")
	for _, want := range []string{
		"HTTP_ADDR",
		"SMTP_ADDR",
		"PUBLIC_BASE_URL",
		"ALLOWED_ORIGIN",
		"DATABASE_DRIVER",
		"DATABASE_URL",
		"DB_MAX_OPEN_CONNS",
		"DB_MAX_IDLE_CONNS",
		"MAX_MESSAGE_BYTES",
		"MAX_ATTACHMENT_BYTES",
		"MESSAGE_RETENTION_HOURS",
		"API_KEY_DEFAULT_DAILY_LIMIT",
		"AUDIT_LOG_RETENTION_DAYS",
		"AUDIT_ACTIVITY_RETENTION_DAYS",
		"INBOUND_SPOOL_RETENTION_DAYS",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("Validate() errors missing %s in:\n%s", want, got)
		}
	}
}

func TestValidatePostgresPoolRejectsIdleAboveOpen(t *testing.T) {
	cfg := Config{
		HTTPAddr:                   ":3000",
		SMTPAddr:                   ":2525",
		PublicBaseURL:              "http://localhost:3000",
		DatabaseDriver:             "postgres",
		DatabaseURL:                "postgres://user:pass@localhost:5432/jovemail?sslmode=disable",
		DBMaxOpenConns:             2,
		DBMaxIdleConns:             3,
		MaxMessageBytes:            1024,
		MaxAttachmentBytes:         1024,
		MessageRetention:           time.Hour,
		APIKeyDefaultDailyCap:      1,
		AuditLogRetentionDays:      1,
		AuditActivityRetentionDays: 1,
		InboundSpoolRetentionDays:  1,
	}
	errs := cfg.Validate()
	if len(errs) != 1 || !strings.Contains(errs[0].Error(), "DB_MAX_IDLE_CONNS") {
		t.Fatalf("Validate() errors = %v, want DB_MAX_IDLE_CONNS error", errs)
	}
}

func TestWorkerRoleModeHelpersAndValidate(t *testing.T) {
	cfg := Config{}
	for _, role := range []string{"inbound", "refresh", "review", "export", "unknown"} {
		if got := cfg.RoleMode(role); got != "local" {
			t.Fatalf("default RoleMode(%q) = %q, want local", role, got)
		}
		if cfg.IsRoleExternal(role) {
			t.Fatalf("default IsRoleExternal(%q) should be false", role)
		}
	}
	if cfg.HasAnyExternalWorker() {
		t.Fatal("default HasAnyExternalWorker() should be false")
	}

	cfg.ExportWorkerMode = " EXTERNAL "
	if got := cfg.RoleMode("EXPORT"); got != "external" {
		t.Fatalf("RoleMode(EXPORT) = %q, want external", got)
	}
	if !cfg.IsRoleExternal("export") || cfg.IsRoleExternal("inbound") {
		t.Fatal("expected only export role to be external")
	}
	if !cfg.HasAnyExternalWorker() {
		t.Fatal("expected HasAnyExternalWorker() true when export is external")
	}

	// Validate 应拒绝非法职责模式值。
	badCfg := Config{
		HTTPAddr:                   ":3000",
		SMTPAddr:                   ":2525",
		PublicBaseURL:              "http://localhost:3000",
		DatabaseDriver:             "sqlite",
		DatabaseURL:                DefaultSQLiteDatabaseURL,
		DBMaxOpenConns:             1,
		DBMaxIdleConns:             1,
		MaxMessageBytes:            1024,
		MaxAttachmentBytes:         1024,
		MessageRetention:           time.Hour,
		AuditLogRetentionDays:      1,
		AuditActivityRetentionDays: 1,
		InboundSpoolRetentionDays:  1,
		RefreshWorkerMode:          "remote",
	}
	errs := badCfg.Validate()
	if len(errs) != 1 || !strings.Contains(errs[0].Error(), "REFRESH_WORKER_MODE") {
		t.Fatalf("Validate() errors = %v, want REFRESH_WORKER_MODE error", errs)
	}
}

func TestParseWorkerRoles(t *testing.T) {
	// 去重、大小写归一与空白忽略。
	roles, err := (Config{WorkerRoles: " Inbound , EXPORT, inbound , Review , , export "}).ParseWorkerRoles()
	if err != nil {
		t.Fatalf("ParseWorkerRoles valid failed: %v", err)
	}
	want := []string{"inbound", "export", "review"}
	if len(roles) != len(want) {
		t.Fatalf("roles = %v, want %v", roles, want)
	}
	for i := range want {
		if roles[i] != want[i] {
			t.Fatalf("roles[%d] = %q, want %q (all=%v)", i, roles[i], want[i], roles)
		}
	}

	// 空值或仅分隔符必须拒绝。
	for _, empty := range []string{"", "   ", ",,, ,"} {
		if _, err := (Config{WorkerRoles: empty}).ParseWorkerRoles(); err == nil {
			t.Fatalf("ParseWorkerRoles(%q) should fail", empty)
		}
	}

	// 非法角色必须拒绝。
	for _, invalid := range []string{"scheduler", "inbound,unknown", "admin"} {
		if _, err := (Config{WorkerRoles: invalid}).ParseWorkerRoles(); err == nil {
			t.Fatalf("ParseWorkerRoles(%q) should fail", invalid)
		}
	}
}

func TestValidateWorkerMinimalDependenciesAndSafetyGates(t *testing.T) {
	basePG := Config{
		DevMode:            false,
		DatabaseDriver:     "postgres",
		DatabaseURL:        "postgres://user:pass@localhost:5432/jovemail?sslmode=disable",
		DBMaxOpenConns:     10,
		DBMaxIdleConns:     2,
		MaxMessageBytes:    10 * 1024 * 1024,
		MaxAttachmentBytes: 5 * 1024 * 1024,
		MessageRetention:   24 * time.Hour,
		MailStorageRoot:    "storage/mail",
		ExportStorageRoot:  "storage/exports",
		// 刻意留空 HTTP_ADDR / SMTP_ADDR / PUBLIC_BASE_URL / SESSION_SECRET / INBOX_TOKEN_SECRET / SECRET_ENCRYPTION_KEY
	}

	// 1. 生产模式下 export / inbound / review 无需 Web/SMTP/Session/Encryption 凭据即可通过。
	for _, roles := range []string{"export", "inbound", "review", "inbound,review,export"} {
		cfg := basePG
		cfg.WorkerRoles = roles
		if errs := cfg.ValidateWorker(); len(errs) != 0 {
			t.Fatalf("ValidateWorker(roles=%q) unexpected errors: %v", roles, errs)
		}
	}

	// 2. refresh 在生产模式缺 SECRET_ENCRYPTION_KEY 必须拒绝，配置后或 DEV_MODE=true 通过。
	refreshMissingKey := basePG
	refreshMissingKey.WorkerRoles = "refresh"
	if errs := refreshMissingKey.ValidateWorker(); len(errs) == 0 || !strings.Contains(errs[0].Error(), "SECRET_ENCRYPTION_KEY") {
		t.Fatalf("refresh without SECRET_ENCRYPTION_KEY errs = %v, want SECRET_ENCRYPTION_KEY error", errs)
	}

	refreshWithKey := refreshMissingKey
	refreshWithKey.SecretEncryptionKey = "worker-refresh-secret-key"
	if errs := refreshWithKey.ValidateWorker(); len(errs) != 0 {
		t.Fatalf("refresh with SECRET_ENCRYPTION_KEY unexpected errors: %v", errs)
	}

	refreshDev := refreshMissingKey
	refreshDev.DevMode = true
	if errs := refreshDev.ValidateWorker(); len(errs) != 0 {
		t.Fatalf("refresh in DEV_MODE without key unexpected errors: %v", errs)
	}

	// 3. SQLite 生产模式未设 ALLOW_SQLITE_EXTERNAL_WORKER=true 必须拒绝；设 true 或 DEV_MODE=true 通过。
	sqliteProd := basePG
	sqliteProd.DatabaseDriver = "sqlite"
	sqliteProd.DatabaseURL = DefaultSQLiteDatabaseURL
	sqliteProd.WorkerRoles = "review"
	if errs := sqliteProd.ValidateWorker(); len(errs) == 0 || !strings.Contains(errs[0].Error(), "ALLOW_SQLITE_EXTERNAL_WORKER") {
		t.Fatalf("sqlite production worker errs = %v, want ALLOW_SQLITE_EXTERNAL_WORKER error", errs)
	}

	sqliteAllowed := sqliteProd
	sqliteAllowed.AllowSQLiteExternalWorker = true
	if errs := sqliteAllowed.ValidateWorker(); len(errs) != 0 {
		t.Fatalf("sqlite worker with ALLOW_SQLITE_EXTERNAL_WORKER=true unexpected errors: %v", errs)
	}

	sqliteDev := sqliteProd
	sqliteDev.DevMode = true
	if errs := sqliteDev.ValidateWorker(); len(errs) != 0 {
		t.Fatalf("sqlite worker with DEV_MODE=true unexpected errors: %v", errs)
	}

	// 4. inbound + export 重叠存储根目录必须拒绝。
	for _, tc := range []struct {
		name       string
		mailRoot   string
		exportRoot string
	}{
		{name: "same", mailRoot: "storage/shared", exportRoot: "storage/shared"},
		{name: "export-inside-mail", mailRoot: "storage/mail", exportRoot: "storage/mail/exports"},
		{name: "mail-inside-export", mailRoot: "storage/exports/mail", exportRoot: "storage/exports"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := basePG
			cfg.WorkerRoles = "inbound,export"
			cfg.MailStorageRoot = tc.mailRoot
			cfg.ExportStorageRoot = tc.exportRoot
			errs := cfg.ValidateWorker()
			if len(errs) == 0 || !strings.Contains(errs[0].Error(), "EXPORT_STORAGE_ROOT must not overlap MAIL_STORAGE_ROOT") {
				t.Fatalf("overlapping roots errs = %v, want overlap error", errs)
			}
		})
	}
}
