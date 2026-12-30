package config

import (
	"bufio"
	"fmt"
	"log/slog"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const InsecureDefaultSecret = "change-this-in-production"
const minProductionSecretLength = 16

const (
	// Default host/container SQLite paths for JoveMail.
	DefaultSQLiteDatabaseURL       = "storage/jovemail.db"
	DefaultDockerSQLiteDatabaseURL = "/app/storage/jovemail.db"

	// Previous default product DB (auto-renamed only when using the new default URL).
	PreviousDefaultSQLiteDatabaseURL       = "storage/hlool-mail.db"
	PreviousDefaultDockerSQLiteDatabaseURL = "/app/storage/hlool-mail.db"
)

const (
	PublicIndexingNone    = "none"
	PublicIndexingLanding = "landing"
	PublicIndexingDocs    = "docs"
)

type Config struct {
	HTTPAddr                           string
	SMTPAddr                           string
	PublicBaseURL                      string
	PublicIndexing                     string
	MailHostname                       string
	ExpectedMX                         string
	MXStrict                           bool
	DatabaseDriver                     string
	DatabaseURL                        string
	DBMaxOpenConns                     int
	DBMaxIdleConns                     int
	MaxMessageBytes                    int64
	MaxAttachmentBytes                 int64
	MessageRetention                   time.Duration
	DevMode                            bool
	AllowedOrigin                      string
	InboxTokenSecret                   string
	SessionSecret                      string
	FrontendDist                       string
	EnvPath                            string
	APIKeyDefaultDailyCap              int64
	AllowAPIKeyQueryParam              bool
	AuditLogRetentionDays              int
	AuditActivityRetentionDays         int
	InboundSpoolRetentionDays          int
	BatchReviewGrace                   time.Duration
	WebhooksEnabled                    bool
	MetricsEnabled                     bool
	DisablePendingDomainDataProtection bool
	MailStorageRoot                    string
	ExportStorageRoot                  string
	InboundWorkerMode                  string
	RefreshWorkerMode                  string
	ReviewWorkerMode                   string
	ExportWorkerMode                   string
	WorkerRoles                        string
	WorkerID                           string
	AllowSQLiteExternalWorker          bool
	SecretEncryptionKey                string
	// MicrosoftOAuthClientID is filled when Outlook connection creation omits client_id.
	// Existing RemoteConnection.ClientID is never rewritten by this default.
	MicrosoftOAuthClientID string
	GitHubOAuth            OAuthProviderConfig
	LinuxDoOAuth           OAuthProviderConfig
}

// Default Microsoft public client used when Outlook connection creation omits client_id.
const (
	DefaultMicrosoftOAuthClientID = "9e5f94bc-e8a4-4e73-b8be-63364c29d753"
)

type OAuthProviderConfig struct {
	ClientID     string
	ClientSecret string
	RedirectURL  string
	Enabled      bool
}

func Load() Config {
	loadEnvFiles(".env", "config.env")
	if envPath := strings.TrimSpace(os.Getenv("CONFIG_ENV_PATH")); envPath != "" && envPath != ".env" && envPath != "config.env" {
		loadEnvFiles(envPath)
	}
	retentionHours := getInt("MESSAGE_RETENTION_HOURS", 24)
	maxMessageBytes := getInt64("MAX_MESSAGE_BYTES", 10*1024*1024)
	gitHubOAuth := loadOAuthProviderConfig("GITHUB")
	linuxDoOAuth := loadOAuthProviderConfig("LINUXDO")
	return Config{
		HTTPAddr:                           getEnv("HTTP_ADDR", ":3000"),
		SMTPAddr:                           getEnv("SMTP_ADDR", ":2525"),
		PublicBaseURL:                      getEnv("PUBLIC_BASE_URL", "http://localhost:3000"),
		PublicIndexing:                     NormalizePublicIndexing(getEnv("PUBLIC_INDEXING", PublicIndexingLanding)),
		MailHostname:                       getEnv("MAIL_HOSTNAME", "mail.example.com"),
		ExpectedMX:                         strings.TrimSuffix(strings.ToLower(getEnv("EXPECTED_MX", "mail.example.com")), "."),
		MXStrict:                           getBool("MX_STRICT", false),
		DatabaseDriver:                     strings.ToLower(getEnv("DATABASE_DRIVER", "sqlite")),
		DatabaseURL:                        getEnv("DATABASE_URL", DefaultSQLiteDatabaseURL),
		DBMaxOpenConns:                     getInt("DB_MAX_OPEN_CONNS", 25),
		DBMaxIdleConns:                     getInt("DB_MAX_IDLE_CONNS", 5),
		MaxMessageBytes:                    maxMessageBytes,
		MaxAttachmentBytes:                 getInt64("MAX_ATTACHMENT_BYTES", maxMessageBytes),
		MessageRetention:                   time.Duration(retentionHours) * time.Hour,
		DevMode:                            getBool("DEV_MODE", false),
		AllowedOrigin:                      getEnv("ALLOWED_ORIGIN", ""),
		InboxTokenSecret:                   getEnv("INBOX_TOKEN_SECRET", InsecureDefaultSecret),
		SessionSecret:                      getEnv("SESSION_SECRET", ""),
		FrontendDist:                       getEnv("FRONTEND_DIST", "web/dist"),
		EnvPath:                            getEnv("CONFIG_ENV_PATH", ".env"),
		APIKeyDefaultDailyCap:              getInt64("API_KEY_DEFAULT_DAILY_LIMIT", 200000),
		AllowAPIKeyQueryParam:              getBool("ALLOW_API_KEY_QUERY_PARAM", false),
		AuditLogRetentionDays:              getInt("AUDIT_LOG_RETENTION_DAYS", 180),
		AuditActivityRetentionDays:         getInt("AUDIT_ACTIVITY_RETENTION_DAYS", 30),
		InboundSpoolRetentionDays:          getInt("INBOUND_SPOOL_RETENTION_DAYS", 30),
		BatchReviewGrace:                   time.Duration(getInt("BATCH_REVIEW_GRACE_SECONDS", 120)) * time.Second,
		WebhooksEnabled:                    getBool("WEBHOOKS_ENABLED", true),
		MetricsEnabled:                     getBool("METRICS_ENABLED", false),
		DisablePendingDomainDataProtection: getBool("DISABLE_PENDING_DOMAIN_DATA_PROTECTION", false),
		MailStorageRoot:                    getEnv("MAIL_STORAGE_ROOT", "storage/mail"),
		ExportStorageRoot:                  getEnv("EXPORT_STORAGE_ROOT", "storage/exports"),
		InboundWorkerMode:                  strings.ToLower(strings.TrimSpace(getEnv("INBOUND_WORKER_MODE", "local"))),
		RefreshWorkerMode:                  strings.ToLower(strings.TrimSpace(getEnv("REFRESH_WORKER_MODE", "local"))),
		ReviewWorkerMode:                   strings.ToLower(strings.TrimSpace(getEnv("REVIEW_WORKER_MODE", "local"))),
		ExportWorkerMode:                   strings.ToLower(strings.TrimSpace(getEnv("EXPORT_WORKER_MODE", "local"))),
		WorkerRoles:                        getEnv("WORKER_ROLES", "inbound"),
		WorkerID:                           strings.TrimSpace(getEnv("WORKER_ID", "")),
		AllowSQLiteExternalWorker:          getBool("ALLOW_SQLITE_EXTERNAL_WORKER", false),
		SecretEncryptionKey:                getEnv("SECRET_ENCRYPTION_KEY", ""),
		MicrosoftOAuthClientID:             getEnv("MICROSOFT_OAUTH_CLIENT_ID", DefaultMicrosoftOAuthClientID),
		GitHubOAuth:                        gitHubOAuth,
		LinuxDoOAuth:                       linuxDoOAuth,
	}
}

func (c Config) Validate() []error {
	var errs []error
	if err := validateListenAddr("HTTP_ADDR", c.HTTPAddr); err != nil {
		errs = append(errs, err)
	}
	if err := validateListenAddr("SMTP_ADDR", c.SMTPAddr); err != nil {
		errs = append(errs, err)
	}
	if err := validateAbsoluteURL("PUBLIC_BASE_URL", c.PublicBaseURL); err != nil {
		errs = append(errs, err)
	}
	if strings.TrimSpace(c.AllowedOrigin) != "" {
		if err := validateAbsoluteURL("ALLOWED_ORIGIN", c.AllowedOrigin); err != nil {
			errs = append(errs, err)
		}
	}
	driver := strings.ToLower(strings.TrimSpace(c.DatabaseDriver))
	if strings.HasPrefix(strings.TrimSpace(c.DatabaseURL), "postgres://") || strings.HasPrefix(strings.TrimSpace(c.DatabaseURL), "postgresql://") {
		driver = "postgres"
	}
	switch driver {
	case "sqlite", "sqlite3", "postgres", "postgresql", "":
	default:
		errs = append(errs, fmt.Errorf("DATABASE_DRIVER unsupported: %q", c.DatabaseDriver))
	}
	if strings.TrimSpace(c.DatabaseURL) == "" {
		errs = append(errs, fmt.Errorf("DATABASE_URL must not be empty"))
	}
	if c.DBMaxOpenConns < 1 {
		errs = append(errs, fmt.Errorf("DB_MAX_OPEN_CONNS must be at least 1"))
	}
	if c.DBMaxIdleConns < 0 {
		errs = append(errs, fmt.Errorf("DB_MAX_IDLE_CONNS must not be negative"))
	}
	if isPostgresDriver(driver) && c.DBMaxIdleConns > c.DBMaxOpenConns {
		errs = append(errs, fmt.Errorf("DB_MAX_IDLE_CONNS must be less than or equal to DB_MAX_OPEN_CONNS"))
	}
	if c.MaxMessageBytes <= 0 {
		errs = append(errs, fmt.Errorf("MAX_MESSAGE_BYTES must be greater than 0"))
	}
	if c.MaxAttachmentBytes < 0 {
		errs = append(errs, fmt.Errorf("MAX_ATTACHMENT_BYTES must not be negative"))
	}
	if c.MaxAttachmentBytes > c.MaxMessageBytes {
		errs = append(errs, fmt.Errorf("MAX_ATTACHMENT_BYTES must be less than or equal to MAX_MESSAGE_BYTES"))
	}
	if c.MessageRetention <= 0 {
		errs = append(errs, fmt.Errorf("MESSAGE_RETENTION_HOURS must be greater than 0"))
	}
	if c.APIKeyDefaultDailyCap < 0 {
		errs = append(errs, fmt.Errorf("API_KEY_DEFAULT_DAILY_LIMIT must not be negative"))
	}
	if c.AuditLogRetentionDays <= 0 {
		errs = append(errs, fmt.Errorf("AUDIT_LOG_RETENTION_DAYS must be greater than 0"))
	}
	if c.AuditActivityRetentionDays <= 0 {
		errs = append(errs, fmt.Errorf("AUDIT_ACTIVITY_RETENTION_DAYS must be greater than 0"))
	}
	if c.InboundSpoolRetentionDays <= 0 {
		errs = append(errs, fmt.Errorf("INBOUND_SPOOL_RETENTION_DAYS must be greater than 0"))
	}
	for _, item := range []struct {
		name string
		val  string
	}{
		{"INBOUND_WORKER_MODE", c.InboundWorkerMode},
		{"REFRESH_WORKER_MODE", c.RefreshWorkerMode},
		{"REVIEW_WORKER_MODE", c.ReviewWorkerMode},
		{"EXPORT_WORKER_MODE", c.ExportWorkerMode},
	} {
		if mode := strings.ToLower(strings.TrimSpace(item.val)); mode != "" && mode != "local" && mode != "external" {
			errs = append(errs, fmt.Errorf("%s unsupported: %q", item.name, item.val))
		}
	}
	if strings.TrimSpace(c.ExportStorageRoot) != "" {
		if strings.TrimSpace(c.MailStorageRoot) != "" && pathsOverlap(c.ExportStorageRoot, c.MailStorageRoot) {
			errs = append(errs, fmt.Errorf("EXPORT_STORAGE_ROOT must not overlap MAIL_STORAGE_ROOT"))
		}
		if strings.TrimSpace(c.FrontendDist) != "" && pathsOverlap(c.ExportStorageRoot, c.FrontendDist) {
			errs = append(errs, fmt.Errorf("EXPORT_STORAGE_ROOT must not overlap FRONTEND_DIST"))
		}
	}
	return errs
}

// RoleMode 返回指定可拆职责的规范化运行模式（local | external，缺省为 local）。
func (c Config) RoleMode(role string) string {
	var raw string
	switch strings.ToLower(strings.TrimSpace(role)) {
	case "inbound":
		raw = c.InboundWorkerMode
	case "refresh":
		raw = c.RefreshWorkerMode
	case "review":
		raw = c.ReviewWorkerMode
	case "export":
		raw = c.ExportWorkerMode
	default:
		return "local"
	}
	if strings.EqualFold(strings.TrimSpace(raw), "external") {
		return "external"
	}
	return "local"
}

// IsRoleExternal 判断指定职责是否已显式拆出给独立 Worker 消费。
func (c Config) IsRoleExternal(role string) bool {
	return c.RoleMode(role) == "external"
}

// HasAnyExternalWorker 判断当前站点是否至少拆出了一个独立 Worker 职责。
func (c Config) HasAnyExternalWorker() bool {
	return c.IsRoleExternal("inbound") ||
		c.IsRoleExternal("refresh") ||
		c.IsRoleExternal("review") ||
		c.IsRoleExternal("export")
}

// IsPostgresDatabase 判断配置是否指向 PostgreSQL 数据库。
func (c Config) IsPostgresDatabase() bool {
	driver := strings.ToLower(strings.TrimSpace(c.DatabaseDriver))
	if strings.HasPrefix(strings.TrimSpace(c.DatabaseURL), "postgres://") || strings.HasPrefix(strings.TrimSpace(c.DatabaseURL), "postgresql://") {
		driver = "postgres"
	}
	return isPostgresDriver(driver)
}

// ParseWorkerRoles 解析并去重 WORKER_ROLES（逗号分隔，仅允许 inbound/refresh/review/export）。
func (c Config) ParseWorkerRoles() ([]string, error) {
	raw := strings.TrimSpace(c.WorkerRoles)
	if raw == "" {
		return nil, fmt.Errorf("WORKER_ROLES must specify at least one role (inbound, refresh, review, export)")
	}
	parts := strings.Split(raw, ",")
	seen := make(map[string]struct{}, len(parts))
	roles := make([]string, 0, len(parts))
	for _, part := range parts {
		role := strings.ToLower(strings.TrimSpace(part))
		if role == "" {
			continue
		}
		switch role {
		case "inbound", "refresh", "review", "export":
		default:
			return nil, fmt.Errorf("WORKER_ROLES contains unsupported role %q", role)
		}
		if _, dup := seen[role]; dup {
			continue
		}
		seen[role] = struct{}{}
		roles = append(roles, role)
	}
	if len(roles) == 0 {
		return nil, fmt.Errorf("WORKER_ROLES must specify at least one role (inbound, refresh, review, export)")
	}
	return roles, nil
}

// ValidateWorker 面向独立 cmd/worker 进程执行最小依赖校验：
// 绝不要求 HTTP_ADDR、SMTP_ADDR、PUBLIC_BASE_URL、SESSION_SECRET、INBOX_TOKEN_SECRET；
// 仅在启用 refresh 时要求 SECRET_ENCRYPTION_KEY，避免向无关职责泄露凭据。
func (c Config) ValidateWorker() []error {
	var errs []error
	roles, roleErr := c.ParseWorkerRoles()
	if roleErr != nil {
		errs = append(errs, roleErr)
	}
	roleSet := make(map[string]bool, len(roles))
	for _, r := range roles {
		roleSet[r] = true
	}

	driver := strings.ToLower(strings.TrimSpace(c.DatabaseDriver))
	if strings.HasPrefix(strings.TrimSpace(c.DatabaseURL), "postgres://") || strings.HasPrefix(strings.TrimSpace(c.DatabaseURL), "postgresql://") {
		driver = "postgres"
	}
	switch driver {
	case "sqlite", "sqlite3", "postgres", "postgresql", "":
	default:
		errs = append(errs, fmt.Errorf("DATABASE_DRIVER unsupported: %q", c.DatabaseDriver))
	}
	if strings.TrimSpace(c.DatabaseURL) == "" {
		errs = append(errs, fmt.Errorf("DATABASE_URL must not be empty"))
	}
	if !isPostgresDriver(driver) && !c.AllowSQLiteExternalWorker && !c.DevMode {
		errs = append(errs, fmt.Errorf("standalone worker requires PostgreSQL in production (set ALLOW_SQLITE_EXTERNAL_WORKER=true only for single-host local SQLite)"))
	}
	if c.DBMaxOpenConns < 1 {
		errs = append(errs, fmt.Errorf("DB_MAX_OPEN_CONNS must be at least 1"))
	}
	if c.DBMaxIdleConns < 0 {
		errs = append(errs, fmt.Errorf("DB_MAX_IDLE_CONNS must not be negative"))
	}
	if isPostgresDriver(driver) && c.DBMaxIdleConns > c.DBMaxOpenConns {
		errs = append(errs, fmt.Errorf("DB_MAX_IDLE_CONNS must be less than or equal to DB_MAX_OPEN_CONNS"))
	}

	if roleSet["inbound"] {
		if strings.TrimSpace(c.MailStorageRoot) == "" {
			errs = append(errs, fmt.Errorf("MAIL_STORAGE_ROOT is required for inbound worker"))
		}
		if c.MaxMessageBytes <= 0 {
			errs = append(errs, fmt.Errorf("MAX_MESSAGE_BYTES must be greater than 0"))
		}
		if c.MaxAttachmentBytes < 0 || c.MaxAttachmentBytes > c.MaxMessageBytes {
			errs = append(errs, fmt.Errorf("MAX_ATTACHMENT_BYTES must be between 0 and MAX_MESSAGE_BYTES"))
		}
		if c.MessageRetention <= 0 {
			errs = append(errs, fmt.Errorf("MESSAGE_RETENTION_HOURS must be greater than 0"))
		}
	}
	if roleSet["export"] {
		if strings.TrimSpace(c.ExportStorageRoot) == "" {
			errs = append(errs, fmt.Errorf("EXPORT_STORAGE_ROOT is required for export worker"))
		}
	}
	if roleSet["inbound"] && roleSet["export"] && strings.TrimSpace(c.MailStorageRoot) != "" && strings.TrimSpace(c.ExportStorageRoot) != "" {
		if pathsOverlap(c.ExportStorageRoot, c.MailStorageRoot) {
			errs = append(errs, fmt.Errorf("EXPORT_STORAGE_ROOT must not overlap MAIL_STORAGE_ROOT"))
		}
	}
	if roleSet["refresh"] && !c.DevMode && strings.TrimSpace(c.SecretEncryptionKey) == "" {
		errs = append(errs, fmt.Errorf("SECRET_ENCRYPTION_KEY is required for refresh worker in production"))
	}
	return errs
}

func pathsOverlap(a, b string) bool {
	absA, errA := filepath.Abs(strings.TrimSpace(a))
	absB, errB := filepath.Abs(strings.TrimSpace(b))
	if errA != nil || errB != nil {
		return filepath.Clean(strings.TrimSpace(a)) == filepath.Clean(strings.TrimSpace(b))
	}
	parentPrefix := ".." + string(os.PathSeparator)
	relAB, errAB := filepath.Rel(absA, absB)
	if errAB == nil && relAB != ".." && !strings.HasPrefix(relAB, parentPrefix) {
		return true
	}
	relBA, errBA := filepath.Rel(absB, absA)
	if errBA == nil && relBA != ".." && !strings.HasPrefix(relBA, parentPrefix) {
		return true
	}
	return false
}

func isPostgresDriver(driver string) bool {
	switch strings.ToLower(strings.TrimSpace(driver)) {
	case "postgres", "postgresql":
		return true
	default:
		return false
	}
}

func validateListenAddr(name, value string) error {
	value = strings.TrimSpace(value)
	if value == "" {
		return fmt.Errorf("%s must not be empty", name)
	}
	if _, port, err := net.SplitHostPort(value); err == nil {
		if _, err := strconv.Atoi(port); err != nil {
			return fmt.Errorf("%s has invalid port %q", name, port)
		}
		return nil
	}
	if _, err := strconv.Atoi(value); err == nil {
		return fmt.Errorf("%s must include a host separator, for example :%s", name, value)
	}
	return fmt.Errorf("%s must be a valid host:port listen address", name)
}

func validateAbsoluteURL(name, value string) error {
	value = strings.TrimSpace(value)
	if value == "" {
		return nil
	}
	parsed, err := url.Parse(value)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return fmt.Errorf("%s must be an absolute URL", name)
	}
	switch strings.ToLower(parsed.Scheme) {
	case "http", "https":
		return nil
	default:
		return fmt.Errorf("%s must use http or https scheme", name)
	}
}

func NormalizePublicIndexing(value string) string {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case PublicIndexingNone:
		return PublicIndexingNone
	case PublicIndexingDocs:
		return PublicIndexingDocs
	default:
		return PublicIndexingLanding
	}
}

func loadOAuthProviderConfig(prefix string) OAuthProviderConfig {
	clientID := getEnv(prefix+"_OAUTH_CLIENT_ID", "")
	clientSecret := getEnv(prefix+"_OAUTH_CLIENT_SECRET", "")
	return OAuthProviderConfig{
		ClientID:     clientID,
		ClientSecret: clientSecret,
		RedirectURL:  getEnv(prefix+"_OAUTH_REDIRECT_URL", ""),
		Enabled:      getBool(prefix+"_OAUTH_ENABLED", clientID != "" && clientSecret != ""),
	}
}

func (c Config) ValidateSessionSecret(installed bool) error {
	if c.DevMode || !installed {
		return nil
	}
	if IsInsecureSecret(c.SessionSecret) {
		return fmt.Errorf("SESSION_SECRET must be set to a unique random value before starting production; run install or set SESSION_SECRET")
	}
	if IsInsecureSecret(c.InboxTokenSecret) {
		return fmt.Errorf("INBOX_TOKEN_SECRET must be set to a unique random value before starting production; run install or set INBOX_TOKEN_SECRET")
	}
	if c.SessionSecret == c.InboxTokenSecret {
		return fmt.Errorf("SESSION_SECRET must differ from INBOX_TOKEN_SECRET; each service needs its own secret")
	}
	return nil
}

func (c Config) ValidateSecretEncryptionKey(installed bool) error {
	if c.DevMode || !installed || strings.TrimSpace(c.SecretEncryptionKey) != "" {
		return nil
	}
	return fmt.Errorf("SECRET_ENCRYPTION_KEY must be set before starting production")
}

func IsInsecureSecret(secret string) bool {
	trimmed := strings.TrimSpace(secret)
	if len(trimmed) < minProductionSecretLength {
		return true
	}
	switch trimmed {
	case "", InsecureDefaultSecret, "change-this-too", "replace-with-a-long-random-secret", "replace-with-another-long-random-secret":
		return true
	default:
		return false
	}
}

func loadEnvFiles(paths ...string) {
	for _, path := range paths {
		if strings.TrimSpace(path) == "" {
			continue
		}
		file, err := os.Open(filepath.Clean(path)) //nolint:gosec // G304: 加载启动期指定的本地 .env 配置文件
		if err != nil {
			continue
		}
		scanner := bufio.NewScanner(file)
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "" || strings.HasPrefix(line, "#") || !strings.Contains(line, "=") {
				continue
			}
			key, value, _ := strings.Cut(line, "=")
			key = strings.TrimSpace(key)
			value = strings.Trim(strings.TrimSpace(value), `"'`)
			if key != "" && os.Getenv(key) == "" {
				_ = os.Setenv(key, value)
			}
		}
		_ = file.Close()
	}
}

func getEnv(key, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(key)); value != "" {
		return value
	}
	return fallback
}

func getBool(key string, fallback bool) bool {
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return fallback
	}
	parsed, err := strconv.ParseBool(value)
	if err != nil {
		return fallback
	}
	return parsed
}

func getInt(key string, fallback int) int {
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return fallback
	}
	parsed, err := strconv.Atoi(value)
	if err != nil {
		slog.Warn("invalid integer configuration, using fallback", "key", key, "value", value, "fallback", fallback, "error", err)
		return fallback
	}
	return parsed
}

func getInt64(key string, fallback int64) int64 {
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return fallback
	}
	parsed, err := strconv.ParseInt(value, 10, 64)
	if err != nil {
		slog.Warn("invalid integer configuration, using fallback", "key", key, "value", value, "fallback", fallback, "error", err)
		return fallback
	}
	return parsed
}
