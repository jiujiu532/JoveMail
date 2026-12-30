package models

import (
	"encoding/json"
	"net/url"
	"strings"
	"time"

	"gorm.io/gorm"
)

const (
	DomainModePublic  = "public"
	DomainModePrivate = "private"

	UserRoleUser  = "user"
	UserRoleAdmin = "admin"

	EmailVerificationModeInternal = "internal"
	EmailVerificationModeSMTP     = "smtp"

	SMTPSecurityNone     = "none"
	SMTPSecuritySTARTTLS = "starttls"
	SMTPSecurityTLS      = "tls"

	PendingDomainTTL = 2 * time.Hour

	ShareResourceTypeMessage          = "message"
	ShareResourceTypeMailbox          = "mailbox"
	ShareResourceTypeRemoteConnection = "remote_connection"

	WebhookEventMessageReceived = "message.received"
	WebhookEventEndpointTest    = "endpoint.test"

	WebhookScopeAll     = "all"
	WebhookScopeDomain  = "domain"
	WebhookScopeMailbox = "mailbox"

	WebhookDeliveryStatusPending    = "pending"
	WebhookDeliveryStatusDelivering = "delivering"
	WebhookDeliveryStatusRetry      = "retry"
	WebhookDeliveryStatusSucceeded  = "succeeded"
	WebhookDeliveryStatusFailed     = "failed"

	EmailDeliveryPurposeRegistrationVerification = "registration_verification"
	EmailDeliveryPurposeLoginSettingsTest        = "login_settings_test"

	EmailDeliveryStatusPending    = "pending"
	EmailDeliveryStatusDelivering = "delivering"
	EmailDeliveryStatusRetry      = "retry"
	EmailDeliveryStatusSucceeded  = "succeeded"
	EmailDeliveryStatusFailed     = "failed"
)

type User struct {
	ID                    uint             `gorm:"primaryKey" json:"id"`
	Email                 string           `gorm:"uniqueIndex;size:255;not null" json:"email"`
	PasswordHash          string           `gorm:"not null" json:"-"`
	Nickname              string           `gorm:"size:120;not null;default:''" json:"nickname"`
	AvatarURL             string           `gorm:"type:text" json:"avatar_url,omitempty"`
	EmailVerified         bool             `gorm:"not null;default:false" json:"email_verified"`
	Role                  string           `gorm:"size:20;index;not null" json:"role"`
	IsRoot                bool             `gorm:"not null;default:false;<-:create;uniqueIndex:idx_users_single_root,where:is_root = true;check:chk_users_root_admin,NOT is_root OR (role = 'admin' AND enabled)" json:"is_root"`
	AdminPermissions      AdminPermissions `gorm:"type:text;serializer:json" json:"-"`
	AuthzRevision         int64            `gorm:"not null;default:1" json:"authz_revision"`
	EntitlementRev        int64            `gorm:"not null;default:1" json:"-"`
	Enabled               bool             `gorm:"index;not null" json:"enabled"`
	DailyLimit            int64            `gorm:"not null" json:"daily_limit"`
	TotalLimit            int64            `gorm:"not null" json:"total_limit"`
	UsedToday             int64            `gorm:"not null" json:"used_today"`
	TotalUsed             int64            `gorm:"not null" json:"total_used"`
	LastUsedAt            *time.Time       `json:"last_used_at,omitempty"`
	PublicMailboxCreated  int64            `gorm:"not null;default:0" json:"public_mailbox_created"`
	PublicMailboxToday    int64            `gorm:"not null;default:0" json:"public_mailbox_today"`
	PublicMailboxDate     string           `gorm:"size:10;not null;default:''" json:"public_mailbox_date"`
	PrivateMailboxCreated int64            `gorm:"not null;default:0" json:"private_mailbox_created"`
	// 域名邮箱新建和高级邮箱租用分别按日计数。
	DomainMailboxToday int64  `gorm:"not null;default:0" json:"domain_mailbox_today"`
	DomainMailboxDate  string `gorm:"size:10;not null;default:''" json:"domain_mailbox_date"`
	AdvancedLeaseToday int64  `gorm:"not null;default:0" json:"advanced_lease_today"`
	AdvancedLeaseDate  string `gorm:"size:10;not null;default:''" json:"advanced_lease_date"`
	// 捐域：仅 MX 自动出池 +1；解封清零。罚没加在 used，不退配额。
	DonateExitCount       int   `gorm:"not null;default:0" json:"donate_exit_count"`
	DonateBlocked         bool  `gorm:"not null;default:false" json:"donate_blocked"`
	QuotaForfeitMailboxes int64 `gorm:"not null;default:0" json:"quota_forfeit_mailboxes"`
	QuotaForfeitDomains   int64 `gorm:"not null;default:0" json:"quota_forfeit_domains"`
	// 月度配额桶：month_key 为 "2006-01" 本地月键，跨月首用即重置（不等月首日）。
	MonthUsed             int64      `gorm:"not null;default:0" json:"month_used"`
	MonthKey              string     `gorm:"size:7;not null;default:''" json:"month_key"`
	OnboardingRequired    bool       `gorm:"not null;default:false" json:"onboarding_required"`
	OnboardingCompletedAt *time.Time `json:"onboarding_completed_at,omitempty"`
	OnboardingSkippedAt   *time.Time `json:"onboarding_skipped_at,omitempty"`
	PlanID                *uint      `json:"plan_id,omitempty"`
	PlanExpiresAt         *time.Time `json:"plan_expires_at,omitempty"`
	// PlanName 由查询侧填充（不入库），随 DTO 透出套餐显示名。
	PlanName  string    `gorm:"-" json:"-"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

func (u User) MarshalJSON() ([]byte, error) {
	type userJSON User
	out := userJSON(u)
	out.AvatarURL = SanitizeAvatarURL(out.AvatarURL)
	return json.Marshal(out)
}

func SanitizeAvatarURL(value string) string {
	value = strings.TrimSpace(value)
	if value == "" {
		return ""
	}
	parsed, err := url.Parse(value)
	if err != nil {
		return ""
	}
	if !strings.EqualFold(parsed.Scheme, "https") {
		return ""
	}
	if parsed.Host == "" {
		return ""
	}
	return parsed.String()
}

type PendingRegistration struct {
	VerificationID string    `gorm:"primaryKey;size:96;not null" json:"verification_id"`
	TokenHash      string    `gorm:"type:text;not null" json:"-"`
	Email          string    `gorm:"uniqueIndex;size:255;not null" json:"email"`
	Nickname       string    `gorm:"size:120;not null;default:''" json:"nickname,omitempty"`
	PasswordHash   string    `gorm:"not null" json:"-"`
	CodeHash       string    `gorm:"not null" json:"-"`
	ExpiresAt      time.Time `gorm:"index;not null" json:"expires_at"`
	AttemptCount   int       `gorm:"not null;default:0" json:"attempt_count"`
	SentCount      int       `gorm:"not null;default:0" json:"sent_count"`
	LastSentAt     time.Time `json:"last_sent_at"`
	IP             string    `gorm:"size:120;not null" json:"ip"`
	UserAgent      string    `gorm:"size:500;not null" json:"user_agent"`
	CreatedAt      time.Time `json:"created_at"`
	UpdatedAt      time.Time `json:"updated_at"`
}

type RegistrationCaptcha struct {
	CaptchaID    string    `gorm:"primaryKey;size:96;not null" json:"captcha_id"`
	AnswerHash   string    `gorm:"type:text;not null" json:"-"`
	Challenge    string    `gorm:"type:text;not null" json:"challenge"`
	ExpiresAt    time.Time `gorm:"index;not null" json:"expires_at"`
	AttemptCount int       `gorm:"not null;default:0" json:"attempt_count"`
	IP           string    `gorm:"size:120;not null" json:"ip"`
	UserAgent    string    `gorm:"size:500;not null" json:"user_agent"`
	CreatedAt    time.Time `json:"created_at"`
	UpdatedAt    time.Time `json:"updated_at"`
}

type OAuthIdentity struct {
	ID           uint       `gorm:"primaryKey" json:"id"`
	UserID       uint       `gorm:"index;not null" json:"user_id"`
	User         User       `gorm:"foreignKey:UserID;constraint:OnUpdate:CASCADE,OnDelete:CASCADE;" json:"-"`
	Provider     string     `gorm:"size:32;uniqueIndex:idx_oauth_provider_uid;not null" json:"provider"`
	ProviderUID  string     `gorm:"size:255;uniqueIndex:idx_oauth_provider_uid;not null" json:"provider_uid"`
	AccessToken  string     `gorm:"type:text" json:"-"`
	RefreshToken string     `gorm:"type:text" json:"-"`
	TokenExpiry  *time.Time `json:"token_expiry,omitempty"`
	CreatedAt    time.Time  `json:"created_at"`
	UpdatedAt    time.Time  `json:"updated_at"`
}

func (OAuthIdentity) TableName() string {
	return "oauth_identities"
}

type PasskeyCredential struct {
	ID           uint       `gorm:"primaryKey" json:"id"`
	UserID       uint       `gorm:"index;not null" json:"user_id"`
	User         User       `gorm:"foreignKey:UserID;constraint:OnUpdate:CASCADE,OnDelete:CASCADE;" json:"-"`
	CredentialID string     `gorm:"uniqueIndex;size:512;not null" json:"credential_id"`
	Name         string     `gorm:"size:120;not null" json:"name"`
	Credential   string     `gorm:"type:text;not null" json:"-"`
	LastUsedAt   *time.Time `json:"last_used_at,omitempty"`
	CreatedAt    time.Time  `json:"created_at"`
	UpdatedAt    time.Time  `json:"updated_at"`
}

type WebAuthnSession struct {
	ID        string    `gorm:"primaryKey;size:64;not null" json:"id"`
	UserID    uint      `gorm:"index;not null" json:"user_id"`
	Kind      string    `gorm:"size:20;index;not null" json:"kind"`
	Data      string    `gorm:"type:text;not null" json:"-"`
	ExpiresAt time.Time `gorm:"index;not null" json:"expires_at"`
	CreatedAt time.Time `json:"created_at"`
}

type OAuthProviderSetting struct {
	Provider     string    `gorm:"primaryKey;size:32;not null" json:"provider"`
	ClientID     string    `gorm:"type:text" json:"client_id"`
	ClientSecret string    `gorm:"type:text" json:"-"`
	RedirectURL  string    `gorm:"type:text" json:"redirect_url"`
	Enabled      bool      `gorm:"index;not null" json:"enabled"`
	Revision     int64     `gorm:"not null;default:1" json:"-"`
	CreatedAt    time.Time `json:"created_at"`
	UpdatedAt    time.Time `json:"updated_at"`
}

func (OAuthProviderSetting) TableName() string {
	return "oauth_provider_settings"
}

type Domain struct {
	ID                   uint            `gorm:"primaryKey" json:"id"`
	Domain               string          `gorm:"uniqueIndex;size:255;not null" json:"domain"`
	Mode                 string          `gorm:"size:20;index;not null" json:"mode"`
	OwnerID              *uint           `gorm:"index" json:"owner_id,omitempty"`
	Owner                *User           `gorm:"foreignKey:OwnerID;constraint:OnUpdate:CASCADE,OnDelete:SET NULL;" json:"-"`
	Active               bool            `gorm:"index;not null" json:"active"`
	MXVerified           bool            `gorm:"index;not null" json:"mx_verified"`
	WildcardEnabled      bool            `gorm:"index;not null" json:"wildcard_enabled"`
	WildcardRequested    bool            `gorm:"index;not null" json:"wildcard_requested"`
	PrivatePasswordHash  string          `json:"-"`
	VerificationToken    string          `gorm:"size:128;not null" json:"-"`
	LastMXCheckAt        *time.Time      `json:"last_mx_check_at,omitempty"`
	LastMXRecords        string          `gorm:"type:text" json:"last_mx_records,omitempty"`
	LastCheckMessage     string          `gorm:"type:text" json:"last_check_message,omitempty"`
	MXAutoRetryEnabled   bool            `gorm:"index;not null" json:"mx_auto_retry_enabled"`
	MXAutoRetryStartedAt *time.Time      `json:"mx_auto_retry_started_at,omitempty"`
	MXAutoRetryUntil     *time.Time      `gorm:"index" json:"mx_auto_retry_until,omitempty"`
	MXAutoRetryNextAt    *time.Time      `gorm:"index" json:"mx_auto_retry_next_at,omitempty"`
	MXAutoRetryLastAt    *time.Time      `json:"mx_auto_retry_last_at,omitempty"`
	MXAutoRetryCount     int             `gorm:"not null" json:"mx_auto_retry_count"`
	FirstVerifiedAt      *time.Time      `gorm:"index" json:"first_verified_at,omitempty"`
	PendingDeleteAt      *time.Time      `gorm:"index" json:"pending_delete_at,omitempty"`
	DomainExpiresAt      *time.Time      `json:"domain_expires_at,omitempty"`
	MailboxCreatedCount  int64           `gorm:"not null;default:0" json:"mailbox_created_count"`
	HealthFailureCount   int             `gorm:"not null" json:"health_failure_count"`
	HealthRecoveryCount  int             `gorm:"not null" json:"health_recovery_count"`
	LastHealthStatus     string          `gorm:"size:40;index" json:"last_health_status,omitempty"`
	LastHealthRunID      *uint           `gorm:"index" json:"last_health_run_id,omitempty"`
	LastHealthRun        *DomainCheckRun `gorm:"foreignKey:LastHealthRunID;constraint:OnUpdate:CASCADE,OnDelete:SET NULL;" json:"-"`
	LastHealthyAt        *time.Time      `json:"last_healthy_at,omitempty"`
	LastUnhealthyAt      *time.Time      `json:"last_unhealthy_at,omitempty"`
	// 站点域名池与 SMTP mode 分列：none|in。origin 仅 in 有意义。
	PoolMembership string     `gorm:"size:16;index;not null;default:none" json:"pool_membership"`
	PoolOrigin     string     `gorm:"size:16;not null;default:''" json:"pool_origin"`
	DonatedAt      *time.Time `json:"donated_at,omitempty"`
	PoolEnteredBy  *uint      `json:"pool_entered_by,omitempty"`
	CreatedAt      time.Time  `json:"created_at"`
	UpdatedAt      time.Time  `json:"updated_at"`
}

func (d Domain) HasCompleteVerification() bool {
	return d.MXVerified && (!d.WildcardRequested || d.WildcardEnabled)
}

func (d Domain) IsRootMailboxReady() bool {
	return d.Active && d.MXVerified
}

func (d Domain) IsWildcardReady() bool {
	return d.Active && d.WildcardEnabled
}

func (d Domain) HasMailboxCapability() bool {
	return d.Active && (d.MXVerified || d.WildcardEnabled)
}

func (d Domain) IsReady() bool {
	return d.Active && d.HasCompleteVerification()
}

func (d Domain) IsWaitingVerification() bool {
	return d.Active && !d.HasMailboxCapability()
}

type APIKey struct {
	APIKeyBilling `gorm:"embedded"`
	Scope         APIKeyScope `gorm:"type:text;serializer:json" json:"scope"`
	// 专属委托随创建写入，撤权销毁整把 Key，不允许变成通用 Key。
	BatchTaskID *uint      `gorm:"index;<-:create" json:"batch_task_id,omitempty"`
	ID          uint       `gorm:"primaryKey" json:"id"`
	OwnerID     *uint      `gorm:"index" json:"owner_id,omitempty"`
	Owner       *User      `gorm:"foreignKey:OwnerID;constraint:OnUpdate:CASCADE,OnDelete:CASCADE;" json:"-"`
	Name        string     `gorm:"size:120;not null" json:"name"`
	KeyPrefix   string     `gorm:"index;size:32;not null" json:"key_prefix"`
	KeyHash     string     `gorm:"not null" json:"-"`
	KeyValue    string     `gorm:"column:key_value;index;size:128;not null" json:"-"`
	Enabled     bool       `gorm:"index;not null" json:"enabled"`
	DailyLimit  int64      `gorm:"not null" json:"daily_limit"`
	TotalLimit  int64      `gorm:"not null" json:"total_limit"`
	UsedToday   int64      `gorm:"not null" json:"used_today"`
	TotalUsed   int64      `gorm:"not null" json:"total_used"`
	LastUsedAt  *time.Time `json:"last_used_at,omitempty"`
	ExpiresAt   *time.Time `json:"expires_at,omitempty"`
	CreatedAt   time.Time  `json:"created_at"`
	UpdatedAt   time.Time  `json:"updated_at"`
}

type SessionToken struct {
	JTI        string     `gorm:"primaryKey;size:64;not null" json:"-"`
	UserID     uint       `gorm:"index;not null" json:"user_id"`
	User       User       `gorm:"foreignKey:UserID;constraint:OnUpdate:CASCADE,OnDelete:CASCADE;" json:"-"`
	ExpiresAt  time.Time  `gorm:"index;not null" json:"expires_at"`
	LastSeenAt *time.Time `json:"last_seen_at,omitempty"`
	RevokedAt  *time.Time `gorm:"index" json:"revoked_at,omitempty"`
	CreatedAt  time.Time  `json:"created_at"`
	UpdatedAt  time.Time  `json:"updated_at"`
}

type Message struct {
	ID              string   `gorm:"primaryKey;size:36;not null" json:"id"`
	Recipient       string   `gorm:"index:idx_messages_recipient_created,priority:1;size:320;not null" json:"recipient"`
	RecipientLocal  string   `gorm:"size:160;not null" json:"recipient_local"`
	RecipientDomain string   `gorm:"index;size:255;not null" json:"recipient_domain"`
	RootDomain      string   `gorm:"index;size:255;not null" json:"root_domain"`
	DomainID        *uint    `gorm:"index" json:"domain_id,omitempty"`
	DomainRef       *Domain  `gorm:"foreignKey:DomainID;constraint:OnUpdate:CASCADE,OnDelete:SET NULL;" json:"-"`
	OwnerID         *uint    `gorm:"index" json:"owner_id,omitempty"`
	Owner           *User    `gorm:"foreignKey:OwnerID;constraint:OnUpdate:CASCADE,OnDelete:SET NULL;" json:"-"`
	MailboxID       *uint    `gorm:"index;index:idx_messages_mailbox_created,priority:1" json:"mailbox_id,omitempty"`
	Mailbox         *Mailbox `gorm:"foreignKey:MailboxID;constraint:OnUpdate:CASCADE,OnDelete:SET NULL;" json:"-"`
	// Provider-key uniqueness is a partial index from EnsureRemoteSafetySchema.
	RemoteConnectionID *uint             `gorm:"index" json:"remote_connection_id,omitempty"`
	RemoteConnection   *RemoteConnection `gorm:"foreignKey:RemoteConnectionID;constraint:OnUpdate:CASCADE,OnDelete:CASCADE;" json:"-"`
	ProviderMessageKey string            `gorm:"size:500;index" json:"provider_message_key,omitempty"`
	// 号池消息按 assignment/generation 隔离；自绑行保持 NULL/0。
	RemoteAssignmentID *uint                 `gorm:"index" json:"remote_assignment_id,omitempty"`
	RemoteAssignment   *RemotePoolAssignment `gorm:"foreignKey:RemoteAssignmentID;constraint:OnUpdate:CASCADE,OnDelete:SET NULL;" json:"-"`
	AccessGeneration   uint                  `gorm:"not null;default:0" json:"access_generation,omitempty"`
	FromAddress        string                `gorm:"size:320;not null" json:"from_address"`
	FromName           string                `gorm:"size:255" json:"from_name,omitempty"`
	Subject            string                `gorm:"size:500;not null" json:"subject"`
	Seen               bool                  `gorm:"index;not null;default:false" json:"seen"`
	TextContent        string                `gorm:"type:text" json:"text_content,omitempty"`
	HTMLContent        string                `gorm:"type:text" json:"html_content,omitempty"`
	HeadersJSON        string                `gorm:"type:text" json:"headers_json,omitempty"`
	RawStorageKey      string                `gorm:"size:500" json:"raw_storage_key,omitempty"`
	OccupiedBytes      int64                 `gorm:"not null;default:0" json:"occupied_bytes"`
	OccupiedBytesReady bool                  `gorm:"not null;default:false" json:"occupied_bytes_ready"`
	AcceptedAt         *time.Time            `json:"-"` // 本站 SMTP 接收时间，缺少可信依据时留空。
	CreatedAt          time.Time             `gorm:"index:idx_messages_recipient_created,priority:2;index:idx_messages_mailbox_created,priority:2" json:"created_at"`
	ExpiresAt          time.Time             `gorm:"index;not null" json:"expires_at"`
	DeletedAt          gorm.DeletedAt        `gorm:"index" json:"-"`
}

type MessageAttachment struct {
	ID               string    `gorm:"primaryKey;size:36;not null" json:"id"`
	MessageID        string    `gorm:"size:36;not null;index;uniqueIndex:idx_message_attachment_sequence,priority:1" json:"message_id"`
	Message          Message   `gorm:"foreignKey:MessageID;references:ID;constraint:OnUpdate:CASCADE,OnDelete:CASCADE;" json:"-"`
	Sequence         int       `gorm:"not null;uniqueIndex:idx_message_attachment_sequence,priority:2" json:"sequence"`
	Filename         string    `gorm:"size:500" json:"filename,omitempty"`
	ContentType      string    `gorm:"size:255" json:"content_type,omitempty"`
	Disposition      string    `gorm:"size:40" json:"disposition,omitempty"`
	ContentID        string    `gorm:"size:255" json:"content_id,omitempty"`
	TransferEncoding string    `gorm:"size:40" json:"transfer_encoding,omitempty"`
	SizeBytes        int64     `gorm:"not null" json:"size_bytes"`
	SHA256           string    `gorm:"size:64;not null" json:"sha256,omitempty"`
	Inline           bool      `gorm:"not null;default:false" json:"inline"`
	StorageKey       string    `gorm:"size:500" json:"storage_key,omitempty"`
	CreatedAt        time.Time `json:"created_at"`
}

// InboundSpoolItem is a durable SMTP acceptance record (Shiro-style).
type InboundSpoolItem struct {
	// 未物化期间按每个投递副本预占原信字节，终态不再计入。
	ReservedBytes int64 `gorm:"not null;default:0" json:"-"`
	// 固定接收时可用的保留期及邮箱到期上界，重试时不重新读取套餐。
	Retention        time.Duration `json:"-"`
	MailboxExpiresAt *time.Time    `json:"-"`
	ID               uint          `gorm:"primaryKey" json:"id"`
	MessageID        string        `gorm:"size:36;index" json:"message_id,omitempty"`
	Recipient        string        `gorm:"size:320;index;not null" json:"recipient"`
	OwnerID          *uint         `gorm:"index" json:"owner_id,omitempty"`
	MailboxID        *uint         `gorm:"index" json:"mailbox_id,omitempty"`
	DomainID         *uint         `gorm:"index" json:"domain_id,omitempty"`
	RawStorageKey    string        `gorm:"size:500;not null" json:"raw_storage_key"`
	Status           string        `gorm:"size:40;index;not null" json:"status"`
	AttemptCount     int           `gorm:"not null;default:0" json:"attempt_count"`
	MaxAttempts      int           `gorm:"not null;default:8" json:"max_attempts"`
	NextAttemptAt    *time.Time    `gorm:"index" json:"next_attempt_at,omitempty"`
	LockedAt         *time.Time    `gorm:"index" json:"locked_at,omitempty"`
	LockedBy         string        `gorm:"size:120" json:"locked_by,omitempty"`
	LastError        string        `gorm:"type:text" json:"last_error,omitempty"`
	CreatedAt        time.Time     `json:"created_at"`
	UpdatedAt        time.Time     `json:"updated_at"`
}

const (
	SpoolStatusPending    = "pending"
	SpoolStatusProcessing = "processing"
	SpoolStatusCompleted  = "completed"
	SpoolStatusFailed     = "failed"
)

// ExtractorRule stores user/admin regex extraction rules (Shiro-style).
type ExtractorRule struct {
	ID                uint      `gorm:"primaryKey" json:"id"`
	OwnerID           *uint     `gorm:"index" json:"owner_id,omitempty"`
	Name              string    `gorm:"size:120;not null" json:"name"`
	Label             string    `gorm:"size:120" json:"label"`
	Enabled           bool      `gorm:"index;not null;default:true" json:"enabled"`
	Pattern           string    `gorm:"size:512;not null" json:"pattern"`
	Flags             string    `gorm:"size:16" json:"flags"`
	ResultMode        string    `gorm:"size:40;not null;default:first_match" json:"result_mode"`
	CaptureGroupIndex int       `gorm:"not null;default:0" json:"capture_group_index"`
	TargetFieldsJSON  string    `gorm:"type:text" json:"-"`
	SenderContains    string    `gorm:"size:255" json:"sender_contains,omitempty"`
	SubjectContains   string    `gorm:"size:255" json:"subject_contains,omitempty"`
	SortOrder         int       `gorm:"not null;default:100" json:"sort_order"`
	CreatedAt         time.Time `json:"created_at"`
	UpdatedAt         time.Time `json:"updated_at"`
}

// ExtractionResult stores one matched extraction for a message.
type ExtractionResult struct {
	ID          uint      `gorm:"primaryKey" json:"id"`
	MessageID   string    `gorm:"size:36;index;not null" json:"message_id"`
	RuleID      uint      `gorm:"index;not null" json:"rule_id"`
	RuleName    string    `gorm:"size:120" json:"rule_name"`
	Label       string    `gorm:"size:120" json:"label"`
	SourceField string    `gorm:"size:40" json:"source_field"`
	Value       string    `gorm:"type:text" json:"value"`
	CreatedAt   time.Time `json:"created_at"`
}

// RemoteConnection stores Outlook/Gmail/IMAP connection metadata.
// owner+address 唯一约束由 EnsureRemoteSafetySchema 在去重后创建（与 provider_message_key 同模式）。
type RemoteConnection struct {
	ID           uint                   `gorm:"primaryKey" json:"id"`
	OwnerID      uint                   `gorm:"index:idx_remote_connection_owner_address,priority:1;index;not null" json:"owner_id"`
	ProviderKind string                 `gorm:"size:40;index;not null" json:"provider_kind"`
	Address      string                 `gorm:"index:idx_remote_connection_owner_address,priority:2;size:320;index;not null" json:"address"`
	DisplayName  string                 `gorm:"size:120" json:"display_name"`
	Note         string                 `gorm:"size:1000" json:"note,omitempty"`
	GroupID      *uint                  `gorm:"index" json:"group_id,omitempty"`
	Group        *RemoteConnectionGroup `gorm:"foreignKey:GroupID;constraint:OnUpdate:CASCADE,OnDelete:SET NULL;" json:"-"`
	Status       string                 `gorm:"size:40;index;not null;default:initial" json:"status"`
	SecretCipher string                 `gorm:"type:text" json:"-"`
	SecretKind   string                 `gorm:"size:40" json:"secret_kind"` // oauth_refresh | app_password | imap_password
	ScopesJSON   string                 `gorm:"type:text" json:"scopes_json,omitempty"`
	ClientID     string                 `gorm:"type:text" json:"client_id,omitempty"`
	Resource     string                 `gorm:"type:text" json:"resource,omitempty"`
	// ProxyURLCipher stores a sealed outbound proxy URL template (may contain {mail}).
	// Empty means direct egress. Never expose the sealed or full password-bearing URL in JSON.
	ProxyURLCipher string                `gorm:"type:text" json:"-"`
	LastSyncAt     *time.Time            `json:"last_sync_at,omitempty"`
	LastError      string                `gorm:"type:text" json:"last_error,omitempty"`
	Cursor         string                `gorm:"type:text" json:"-"`
	Tags           []RemoteConnectionTag `gorm:"many2many:remote_connection_tag_joins;" json:"tags,omitempty"`
	// AccessMode 区分自绑与号池。空值/旧行由 BackfillRemoteAccessMode 写成 self_bound。
	AccessMode       string      `gorm:"size:20;index;not null;default:self_bound" json:"access_mode"`
	PoolID           *uint       `gorm:"index" json:"pool_id,omitempty"`
	Pool             *RemotePool `gorm:"foreignKey:PoolID;constraint:OnUpdate:CASCADE,OnDelete:SET NULL;" json:"-"`
	InventoryStatus  string      `gorm:"size:20;index;not null;default:''" json:"inventory_status,omitempty"`
	AccessGeneration uint        `gorm:"not null;default:0" json:"access_generation"`
	CreatedAt        time.Time   `json:"created_at"`
	UpdatedAt        time.Time   `json:"updated_at"`
}

// RemotePool 是站点级高级邮箱库存容器，不等于管理员私人 mailbox。
type RemotePool struct {
	ID        uint      `gorm:"primaryKey" json:"id"`
	Family    string    `gorm:"size:20;index;not null" json:"family"`
	Name      string    `gorm:"size:120;not null" json:"name"`
	Enabled   bool      `gorm:"index;not null;default:true" json:"enabled"`
	Note      string    `gorm:"size:1000" json:"note,omitempty"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

// RemotePoolAssignment 记录号池连接的领用/回收历史；当前 assignee 只来自唯一 active 行。
type RemotePoolAssignment struct {
	ID                 uint             `gorm:"primaryKey" json:"id"`
	PoolID             uint             `gorm:"index;not null" json:"pool_id"`
	Pool               RemotePool       `gorm:"foreignKey:PoolID;constraint:OnUpdate:CASCADE,OnDelete:RESTRICT;" json:"-"`
	RemoteConnectionID uint             `gorm:"index;not null" json:"remote_connection_id"`
	RemoteConnection   RemoteConnection `gorm:"foreignKey:RemoteConnectionID;constraint:OnUpdate:CASCADE,OnDelete:RESTRICT;" json:"-"`
	UserID             uint             `gorm:"index;not null" json:"user_id"`
	Status             string           `gorm:"size:20;index;not null" json:"status"`
	Generation         uint             `gorm:"not null;default:1" json:"generation"`
	AssignedAt         time.Time        `gorm:"not null" json:"assigned_at"`
	ExpiresAt          *time.Time       `json:"expires_at,omitempty"`
	ReturnedAt         *time.Time       `json:"returned_at,omitempty"`
	RevokeReason       string           `gorm:"size:120" json:"revoke_reason,omitempty"`
	CreatedAt          time.Time        `json:"created_at"`
	UpdatedAt          time.Time        `json:"updated_at"`
}

// RemoteConnectionGroup organizes connections within one owner + provider family.
type RemoteConnectionGroup struct {
	ID        uint      `gorm:"primaryKey" json:"id"`
	OwnerID   uint      `gorm:"uniqueIndex:idx_remote_group_owner_family_name,priority:1;index;not null" json:"owner_id"`
	Family    string    `gorm:"uniqueIndex:idx_remote_group_owner_family_name,priority:2;size:20;not null" json:"family"`
	Name      string    `gorm:"uniqueIndex:idx_remote_group_owner_family_name,priority:3;size:120;not null" json:"name"`
	SortOrder int       `gorm:"not null;default:0" json:"sort_order"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

// RemoteConnectionTag is an owner-scoped label attachable to connections.
type RemoteConnectionTag struct {
	ID        uint      `gorm:"primaryKey" json:"id"`
	OwnerID   uint      `gorm:"uniqueIndex:idx_remote_tag_owner_name,priority:1;index;not null" json:"owner_id"`
	Name      string    `gorm:"uniqueIndex:idx_remote_tag_owner_name,priority:2;size:80;not null" json:"name"`
	Color     string    `gorm:"size:20" json:"color,omitempty"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

// RemoteConnectionTagJoin is the many-to-many join between connections and tags.
type RemoteConnectionTagJoin struct {
	RemoteConnectionID    uint `gorm:"primaryKey;not null" json:"remote_connection_id"`
	RemoteConnectionTagID uint `gorm:"primaryKey;not null" json:"remote_connection_tag_id"`
}

// RemoteAlias is a JoveMail-local lookup alias. It never creates a provider alias.
// 唯一性按 owner 复合约束（跨 owner 允许同别名）；旧全局 idx_remote_alias_normalized 由 versioned SQL DROP。
type RemoteAlias struct {
	ID                 uint             `gorm:"primaryKey" json:"id"`
	RemoteConnectionID uint             `gorm:"uniqueIndex:idx_remote_alias_connection_normalized,priority:1;index;not null" json:"remote_connection_id"`
	RemoteConnection   RemoteConnection `gorm:"foreignKey:RemoteConnectionID;constraint:OnUpdate:CASCADE,OnDelete:CASCADE;" json:"-"`
	OwnerID            uint             `gorm:"uniqueIndex:idx_remote_alias_owner_normalized,priority:1;index;not null" json:"owner_id"`
	NormalizedAddress  string           `gorm:"uniqueIndex:idx_remote_alias_owner_normalized,priority:2;uniqueIndex:idx_remote_alias_connection_normalized,priority:2;size:320;not null" json:"normalized_address"`
	CreatedAt          time.Time        `json:"created_at"`
	UpdatedAt          time.Time        `json:"updated_at"`
}

// DNSProviderAccount stores Cloudflare/Spaceship credentials for DNS automation.
type DNSProviderAccount struct {
	ID           uint      `gorm:"primaryKey" json:"id"`
	OwnerID      *uint     `gorm:"index" json:"owner_id,omitempty"`
	Provider     string    `gorm:"size:40;index;not null" json:"provider"` // cloudflare | spaceship
	DisplayName  string    `gorm:"size:120;not null" json:"display_name"`
	SecretCipher string    `gorm:"type:text" json:"-"`
	ExtraJSON    string    `gorm:"type:text" json:"extra_json,omitempty"`
	Enabled      bool      `gorm:"not null;default:true" json:"enabled"`
	CreatedAt    time.Time `json:"created_at"`
	UpdatedAt    time.Time `json:"updated_at"`
}

// DNSChangeSet is a preview/apply unit for DNS mutations.
type DNSChangeSet struct {
	ID                uint       `gorm:"primaryKey" json:"id"`
	ProviderAccountID uint       `gorm:"index;not null" json:"provider_account_id"`
	ZoneID            string     `gorm:"size:128;not null;default:'';index" json:"zone_id"`
	ZoneName          string     `gorm:"size:255;not null" json:"zone_name"`
	Status            string     `gorm:"size:40;index;not null" json:"status"` // draft|previewed|applying|applied|failed|superseded
	Summary           string     `gorm:"type:text" json:"summary"`
	RequestedByUserID uint       `gorm:"index" json:"requested_by_user_id"`
	PreviewExpiresAt  *time.Time `json:"preview_expires_at,omitempty"`
	ConfirmTokenHash  string     `gorm:"size:64;not null;default:''" json:"-"`
	ErrorMessage      string     `gorm:"type:text;not null;default:''" json:"error_message,omitempty"`
	AppliedAt         *time.Time `json:"applied_at,omitempty"`
	CreatedAt         time.Time  `json:"created_at"`
}

// DNSChangeOperation is one record mutation inside a change set.
type DNSChangeOperation struct {
	ID          uint   `gorm:"primaryKey" json:"id"`
	ChangeSetID uint   `gorm:"index;not null" json:"change_set_id"`
	Operation   string `gorm:"size:20;not null" json:"operation"` // create|update|delete
	RecordType  string `gorm:"size:20;not null" json:"record_type"`
	RecordName  string `gorm:"size:255;not null" json:"record_name"`
	BeforeJSON  string `gorm:"type:text" json:"before_json,omitempty"`
	AfterJSON   string `gorm:"type:text" json:"after_json,omitempty"`
	Status      string `gorm:"size:40;not null" json:"status"`
}

type MessageDailyStat struct {
	Day          string    `gorm:"primaryKey;size:10;not null" json:"day"`
	MessageCount int64     `gorm:"not null;default:0" json:"message_count"`
	CreatedAt    time.Time `json:"created_at"`
	UpdatedAt    time.Time `json:"updated_at"`
}

type ShareLink struct {
	ID                 uint              `gorm:"primaryKey" json:"id"`
	OwnerID            uint              `gorm:"index;not null" json:"owner_id"`
	Owner              User              `gorm:"foreignKey:OwnerID;constraint:OnUpdate:CASCADE,OnDelete:CASCADE;" json:"-"`
	TokenHash          string            `gorm:"type:text;not null" json:"-"`
	TokenPrefix        string            `gorm:"index;size:32;not null" json:"token_prefix"`
	ResourceType       string            `gorm:"size:40;index;not null;default:mailbox" json:"resource_type"`
	MessageID          *string           `gorm:"size:36;index" json:"message_id,omitempty"`
	Message            *Message          `gorm:"foreignKey:MessageID;references:ID;constraint:OnUpdate:CASCADE,OnDelete:CASCADE;" json:"-"`
	MailboxID          *uint             `gorm:"index" json:"mailbox_id,omitempty"`
	Mailbox            *Mailbox          `gorm:"foreignKey:MailboxID;constraint:OnUpdate:CASCADE,OnDelete:CASCADE;" json:"-"`
	RemoteConnectionID *uint             `gorm:"index" json:"remote_connection_id,omitempty"`
	RemoteConnection   *RemoteConnection `gorm:"foreignKey:RemoteConnectionID;constraint:OnUpdate:CASCADE,OnDelete:CASCADE;" json:"-"`
	AccessKeyHash      string            `gorm:"type:text" json:"-"`
	PasswordHash       string            `gorm:"type:text" json:"-"`
	Note               string            `gorm:"size:200;not null;default:''" json:"note,omitempty"`
	TokenCipher        string            `gorm:"type:text" json:"-"`
	AccessKeyCipher    string            `gorm:"type:text" json:"-"`
	ExpiresAt          *time.Time        `gorm:"index" json:"expires_at,omitempty"`
	RevokedAt          *time.Time        `gorm:"index" json:"revoked_at,omitempty"`
	AccessCount        int64             `gorm:"not null;default:0" json:"access_count"`
	LastAccessedAt     *time.Time        `json:"last_accessed_at,omitempty"`
	CreatedAt          time.Time         `json:"created_at"`
	UpdatedAt          time.Time         `json:"updated_at"`
	DeletedAt          gorm.DeletedAt    `gorm:"index" json:"-"`
}

// RemoteRefreshJobItem 项级状态枚举（七态严格互斥，用于持久名单续跑与未明隔离）。
const (
	RemoteRefreshItemNotStarted = "not_started"
	RemoteRefreshItemRunning    = "running"
	RemoteRefreshItemSucceeded  = "succeeded"
	RemoteRefreshItemFailed     = "failed"
	RemoteRefreshItemSkipped    = "skipped"
	RemoteRefreshItemUnknown    = "unknown"
	RemoteRefreshItemCanceled   = "canceled"

	RemoteSyncLeaseActive          = "active"
	RemoteSyncLeaseUnknownIsolated = "unknown_isolated"
)

// RemoteRefreshJob tracks a bulk sync/refresh run for production fleets.
type RemoteRefreshJob struct {
	ID                 uint       `gorm:"primaryKey" json:"id"`
	OwnerID            uint       `gorm:"index;not null" json:"owner_id"`
	Family             string     `gorm:"size:20;index" json:"family,omitempty"`
	RequestID          string     `gorm:"size:128;not null;default:''" json:"request_id,omitempty"`
	RequestFingerprint string     `gorm:"size:64;not null;default:''" json:"-"`
	Status             string     `gorm:"size:40;index;not null;default:pending" json:"status"` // pending|queued|running|completed|stopped|failed
	Total              int        `gorm:"not null;default:0" json:"total"`
	Succeeded          int        `gorm:"not null;default:0" json:"succeeded"`
	Failed             int        `gorm:"not null;default:0" json:"failed"`
	Skipped            int        `gorm:"not null;default:0" json:"skipped"`
	Unknown            int        `gorm:"not null;default:0" json:"unknown"`
	HasPersistedItems  bool       `gorm:"not null;default:false" json:"has_persisted_items"`
	LeaseOwner         string     `gorm:"size:128;not null;default:''" json:"-"`
	LeaseFence         int64      `gorm:"not null;default:0" json:"-"`
	LeaseExpiresAt     *time.Time `gorm:"index" json:"-"`
	AvailableAt        *time.Time `gorm:"index" json:"-"`
	Revision           int64      `gorm:"not null;default:1" json:"revision"`
	ReasonCode         string     `gorm:"size:80;not null;default:''" json:"reason_code,omitempty"`
	Concurrency        int        `gorm:"not null;default:20" json:"concurrency"`
	StopRequested      bool       `gorm:"not null;default:false" json:"stop_requested"`
	StartedAt          *time.Time `json:"started_at,omitempty"`
	FinishedAt         *time.Time `json:"finished_at,omitempty"`
	CreatedAt          time.Time  `json:"created_at"`
	UpdatedAt          time.Time  `json:"updated_at"`
}

// RemoteRefreshJobItem 持久化刷新目标清单，仅保存连接引用与展示地址，严禁保存任何凭据。
type RemoteRefreshJobItem struct {
	ID           uint       `gorm:"primaryKey" json:"id"`
	JobID        uint       `gorm:"index;not null" json:"job_id"`
	OwnerID      uint       `gorm:"index;not null" json:"owner_id"`
	Family       string     `gorm:"size:20;not null" json:"family"`
	ConnectionID uint       `gorm:"index;not null" json:"connection_id"`
	Address      string     `gorm:"size:320;not null;default:''" json:"address"`
	Ordinal      int        `gorm:"not null" json:"ordinal"`
	State        string     `gorm:"size:32;index;not null;default:not_started" json:"state"`
	AttemptToken string     `gorm:"size:64;not null;default:''" json:"-"`
	AttemptFence int64      `gorm:"not null;default:0" json:"-"`
	LogID        *uint      `gorm:"index" json:"log_id,omitempty"`
	PublicError  string     `gorm:"type:text;not null;default:''" json:"public_error,omitempty"`
	StartedAt    *time.Time `json:"started_at,omitempty"`
	FinishedAt   *time.Time `json:"finished_at,omitempty"`
	CreatedAt    time.Time  `json:"created_at"`
	UpdatedAt    time.Time  `json:"updated_at"`
}

// RemoteConnectionSyncLease 跨进程/多作业连接级同步互斥与在途未知态隔离租约。
type RemoteConnectionSyncLease struct {
	ConnectionID   uint      `gorm:"primaryKey;autoIncrement:false" json:"connection_id"`
	Holder         string    `gorm:"size:128;not null" json:"holder"`
	JobID          *uint     `gorm:"index" json:"job_id,omitempty"`
	AttemptToken   string    `gorm:"size:64;not null" json:"-"`
	Fence          int64     `gorm:"not null;default:1" json:"-"`
	State          string    `gorm:"size:24;index;not null;default:active" json:"state"`
	LeaseExpiresAt time.Time `gorm:"index;not null" json:"lease_expires_at"`
	UpdatedAt      time.Time `json:"updated_at"`
}

// RemoteRefreshLog is one connection attempt inside a bulk refresh job.
type RemoteRefreshLog struct {
	ID           uint      `gorm:"primaryKey" json:"id"`
	JobID        uint      `gorm:"index;not null" json:"job_id"`
	OwnerID      uint      `gorm:"index;not null" json:"owner_id"`
	ConnectionID uint      `gorm:"index;not null" json:"connection_id"`
	Address      string    `gorm:"size:320" json:"address"`
	Status       string    `gorm:"size:40;index;not null" json:"status"` // success|error|skipped
	Imported     int       `gorm:"not null;default:0" json:"imported"`
	Error        string    `gorm:"type:text" json:"error,omitempty"`
	Source       string    `gorm:"size:40" json:"source,omitempty"` // graph|imap|fallback_imap
	CreatedAt    time.Time `json:"created_at"`
}

// RemoteImportJob 记录大批量外部邮箱后台导入任务，零凭据落盘。
type RemoteImportJob struct {
	ID             uint       `gorm:"primaryKey" json:"id"`
	OwnerID        uint       `gorm:"index;not null" json:"owner_id"`
	Family         string     `gorm:"size:20;index;not null" json:"family"`
	Status         string     `gorm:"size:40;index;not null;default:running" json:"status"` // running|completed|stopped|failed
	VerifyLive     bool       `gorm:"not null;default:false" json:"verify_live"`
	Total          int        `gorm:"not null;default:0" json:"total"`
	Processed      int        `gorm:"not null;default:0" json:"processed"`
	Created        int        `gorm:"not null;default:0" json:"created"`
	Skipped        int        `gorm:"not null;default:0" json:"skipped"`
	Rejected       int        `gorm:"not null;default:0" json:"rejected"`
	Degraded       int        `gorm:"not null;default:0" json:"degraded"`
	Failed         int        `gorm:"not null;default:0" json:"failed"`
	StorageStopped int        `gorm:"not null;default:0" json:"storage_stopped"`
	Concurrency    int        `gorm:"not null;default:10" json:"concurrency"`
	StopRequested  bool       `gorm:"not null;default:false" json:"stop_requested"`
	Revision       int64      `gorm:"not null;default:1" json:"revision"`
	ReasonCode     string     `gorm:"size:80;not null;default:''" json:"reason_code,omitempty"`
	StartedAt      *time.Time `json:"started_at,omitempty"`
	FinishedAt     *time.Time `json:"finished_at,omitempty"`
	CreatedAt      time.Time  `json:"created_at"`
	UpdatedAt      time.Time  `json:"updated_at"`
}

// RemoteImportLog 记录后台导入任务的单条处理结果，不含明文凭据。
type RemoteImportLog struct {
	ID               uint      `gorm:"primaryKey" json:"id"`
	JobID            uint      `gorm:"index;not null" json:"job_id"`
	OwnerID          uint      `gorm:"index;not null" json:"owner_id"`
	Line             int       `gorm:"not null;default:0" json:"line"`
	Address          string    `gorm:"size:320" json:"address"`
	Status           string    `gorm:"size:40;index;not null" json:"status"` // created|skipped|rejected_invalid|degraded|storage_exhausted|quota_exceeded|error
	ConnectionID     *uint     `gorm:"index" json:"connection_id,omitempty"`
	ImportedMessages int       `gorm:"not null;default:0" json:"imported_messages"`
	Error            string    `gorm:"type:text" json:"error,omitempty"`
	CreatedAt        time.Time `json:"created_at"`
}

// RemoteLiveMailClaim 本地 live 取信 claim。
// 自绑：unique (connection_id, provider_message_id) 其中 access_generation=0。
// 号池：unique (connection_id, provider_message_id, access_generation) 隔离换人后的 claim。
// 键用 live.provider_message_id 原值，不复用 import 的 provider_message_key 格式。
// 过期后可重新交付；TTL GC 由 jobs cleanup 删除过期行。
type RemoteLiveMailClaim struct {
	ID                 uint      `gorm:"primaryKey" json:"id"`
	RemoteConnectionID uint      `gorm:"index;uniqueIndex:idx_remote_live_claim_conn_pid_gen,priority:1;not null" json:"remote_connection_id"`
	ProviderMessageID  string    `gorm:"size:512;uniqueIndex:idx_remote_live_claim_conn_pid_gen,priority:2;not null" json:"provider_message_id"`
	OwnerID            uint      `gorm:"index;not null" json:"owner_id"`
	AccessGeneration   uint      `gorm:"uniqueIndex:idx_remote_live_claim_conn_pid_gen,priority:3;not null;default:0" json:"access_generation"`
	ClaimedAt          time.Time `gorm:"not null" json:"claimed_at"`
	ExpiresAt          time.Time `gorm:"index;not null" json:"expires_at"`
}

type ShareLinkAccessLog struct {
	ID            uint      `gorm:"primaryKey" json:"id"`
	ShareLinkID   uint      `gorm:"index;not null" json:"share_link_id"`
	ShareLink     ShareLink `gorm:"foreignKey:ShareLinkID;constraint:OnUpdate:CASCADE,OnDelete:CASCADE;" json:"-"`
	OwnerID       uint      `gorm:"index;not null" json:"owner_id"`
	Owner         User      `gorm:"foreignKey:OwnerID;constraint:OnUpdate:CASCADE,OnDelete:CASCADE;" json:"-"`
	ResourceType  string    `gorm:"size:40;index;not null" json:"resource_type"`
	MessageID     *string   `gorm:"size:36;index" json:"message_id,omitempty"`
	MailboxID     *uint     `gorm:"index" json:"mailbox_id,omitempty"`
	Success       bool      `gorm:"index;not null" json:"success"`
	FailureReason string    `gorm:"size:120" json:"failure_reason,omitempty"`
	IP            string    `gorm:"size:120;not null" json:"ip"`
	UserAgent     string    `gorm:"size:500;not null" json:"user_agent"`
	CreatedAt     time.Time `json:"created_at"`
}

type WebhookEndpoint struct {
	ID            uint           `gorm:"primaryKey" json:"id"`
	OwnerID       uint           `gorm:"index;not null" json:"owner_id"`
	Owner         User           `gorm:"foreignKey:OwnerID;constraint:OnUpdate:CASCADE,OnDelete:CASCADE;" json:"-"`
	Name          string         `gorm:"size:120;not null" json:"name"`
	URL           string         `gorm:"type:text;not null" json:"url"`
	Secret        string         `gorm:"type:text;not null" json:"-"`
	SecretPreview string         `gorm:"size:80;not null" json:"secret_preview"`
	Enabled       bool           `gorm:"index;not null;default:true" json:"enabled"`
	EventsJSON    string         `gorm:"type:text;not null" json:"-"`
	Scope         string         `gorm:"size:40;index;not null;default:all" json:"scope"`
	DomainID      *uint          `gorm:"index" json:"domain_id,omitempty"`
	Domain        *Domain        `gorm:"foreignKey:DomainID;constraint:OnUpdate:CASCADE,OnDelete:SET NULL;" json:"-"`
	MailboxID     *uint          `gorm:"index" json:"mailbox_id,omitempty"`
	Mailbox       *Mailbox       `gorm:"foreignKey:MailboxID;constraint:OnUpdate:CASCADE,OnDelete:SET NULL;" json:"-"`
	LastSuccessAt *time.Time     `json:"last_success_at,omitempty"`
	LastFailureAt *time.Time     `json:"last_failure_at,omitempty"`
	FailureCount  int            `gorm:"not null;default:0" json:"failure_count"`
	DisabledAt    *time.Time     `gorm:"index" json:"disabled_at,omitempty"`
	CreatedAt     time.Time      `json:"created_at"`
	UpdatedAt     time.Time      `json:"updated_at"`
	DeletedAt     gorm.DeletedAt `gorm:"index" json:"-"`
}

type WebhookDelivery struct {
	ID             string          `gorm:"primaryKey;size:36;not null" json:"id"`
	EndpointID     uint            `gorm:"index;not null" json:"endpoint_id"`
	Endpoint       WebhookEndpoint `gorm:"foreignKey:EndpointID;constraint:OnUpdate:CASCADE,OnDelete:CASCADE;" json:"-"`
	OwnerID        uint            `gorm:"index;not null" json:"owner_id"`
	Owner          User            `gorm:"foreignKey:OwnerID;constraint:OnUpdate:CASCADE,OnDelete:CASCADE;" json:"-"`
	EventType      string          `gorm:"size:80;index;not null" json:"event_type"`
	MessageID      string          `gorm:"size:36;index" json:"message_id,omitempty"`
	PayloadJSON    string          `gorm:"type:text;not null" json:"payload_json"`
	DedupKey       string          `gorm:"uniqueIndex;size:180;not null" json:"dedup_key"`
	Status         string          `gorm:"size:40;index;not null" json:"status"`
	AttemptCount   int             `gorm:"not null;default:0" json:"attempt_count"`
	MaxAttempts    int             `gorm:"not null;default:8" json:"max_attempts"`
	NextAttemptAt  *time.Time      `gorm:"index" json:"next_attempt_at,omitempty"`
	LockedAt       *time.Time      `gorm:"index" json:"locked_at,omitempty"`
	LockedBy       string          `gorm:"size:120" json:"locked_by,omitempty"`
	LastAttemptAt  *time.Time      `json:"last_attempt_at,omitempty"`
	SucceededAt    *time.Time      `json:"succeeded_at,omitempty"`
	ResponseStatus *int            `json:"response_status,omitempty"`
	ResponseBody   string          `gorm:"type:text" json:"response_body,omitempty"`
	Error          string          `gorm:"type:text" json:"error,omitempty"`
	CreatedAt      time.Time       `json:"created_at"`
	UpdatedAt      time.Time       `json:"updated_at"`
}

type EmailDelivery struct {
	ID            string     `gorm:"primaryKey;size:36;not null" json:"id"`
	Purpose       string     `gorm:"size:80;index;not null" json:"purpose"`
	ReferenceID   string     `gorm:"size:120;index" json:"reference_id,omitempty"`
	Recipient     string     `gorm:"size:320;index;not null" json:"recipient"`
	Subject       string     `gorm:"size:500;not null" json:"subject"`
	MessageJSON   string     `gorm:"type:text;not null" json:"-"`
	SettingsJSON  string     `gorm:"type:text;not null" json:"-"`
	SettingsHash  string     `gorm:"size:64;index" json:"settings_hash,omitempty"`
	Status        string     `gorm:"size:40;index;not null" json:"status"`
	Stage         string     `gorm:"size:80;index;not null" json:"stage"`
	AttemptCount  int        `gorm:"not null;default:0" json:"attempt_count"`
	MaxAttempts   int        `gorm:"not null;default:3" json:"max_attempts"`
	NextAttemptAt *time.Time `gorm:"index" json:"next_attempt_at,omitempty"`
	LockedAt      *time.Time `gorm:"index" json:"locked_at,omitempty"`
	LockedBy      string     `gorm:"size:120" json:"locked_by,omitempty"`
	LastAttemptAt *time.Time `json:"last_attempt_at,omitempty"`
	SucceededAt   *time.Time `json:"succeeded_at,omitempty"`
	Error         string     `gorm:"type:text" json:"error,omitempty"`
	StageLog      string     `gorm:"type:text" json:"stage_log,omitempty"`
	CreatedAt     time.Time  `json:"created_at"`
	UpdatedAt     time.Time  `json:"updated_at"`
}

type Mailbox struct {
	ID        uint       `gorm:"primaryKey" json:"id"`
	OwnerID   uint       `gorm:"index;not null" json:"owner_id"`
	Owner     User       `gorm:"foreignKey:OwnerID;constraint:OnUpdate:CASCADE,OnDelete:CASCADE;" json:"-"`
	Email     string     `gorm:"uniqueIndex;size:320;not null" json:"email"`
	LocalPart string     `gorm:"size:160;not null" json:"local_part"`
	Host      string     `gorm:"index;size:255;not null" json:"host"`
	DomainID  uint       `gorm:"index;not null" json:"domain_id"`
	DomainRef Domain     `gorm:"foreignKey:DomainID;constraint:OnUpdate:CASCADE,OnDelete:CASCADE;" json:"-"`
	ExpiresAt *time.Time `json:"expires_at,omitempty"`
	CreatedAt time.Time  `json:"created_at"`
	UpdatedAt time.Time  `json:"updated_at"`
}

type APIUsageLog struct {
	ChargeSource string    `gorm:"size:20" json:"charge_source,omitempty"`
	ID           uint      `gorm:"primaryKey" json:"id"`
	APIKeyID     *uint     `gorm:"index" json:"api_key_id,omitempty"`
	UserID       *uint     `gorm:"index" json:"user_id,omitempty"`
	APIKey       *APIKey   `gorm:"foreignKey:APIKeyID;constraint:OnUpdate:CASCADE,OnDelete:SET NULL;" json:"-"`
	User         *User     `gorm:"foreignKey:UserID;constraint:OnUpdate:CASCADE,OnDelete:SET NULL;" json:"-"`
	Path         string    `gorm:"size:500;not null" json:"path"`
	Method       string    `gorm:"size:20;not null" json:"method"`
	IP           string    `gorm:"size:120;not null" json:"ip"`
	UserAgent    string    `gorm:"size:500;not null" json:"user_agent"`
	CreatedAt    time.Time `json:"created_at"`
}

type Notification struct {
	ID        uint      `gorm:"primaryKey" json:"id"`
	UserID    *uint     `gorm:"index" json:"user_id,omitempty"`
	DomainID  *uint     `gorm:"index" json:"domain_id,omitempty"`
	User      *User     `gorm:"foreignKey:UserID;constraint:OnUpdate:CASCADE,OnDelete:SET NULL;" json:"-"`
	DomainRef *Domain   `gorm:"foreignKey:DomainID;constraint:OnUpdate:CASCADE,OnDelete:SET NULL;" json:"-"`
	Type      string    `gorm:"size:50;index;not null" json:"type"`
	Message   string    `gorm:"type:text;not null" json:"message"`
	Read      bool      `gorm:"index;not null" json:"read"`
	CreatedAt time.Time `json:"created_at"`
}

type Announcement struct {
	ID        uint           `gorm:"primaryKey" json:"id"`
	Title     string         `gorm:"size:500;not null" json:"title"`
	Content   string         `gorm:"type:text;not null" json:"content"`
	AdminID   uint           `gorm:"index;not null" json:"admin_id"`
	Admin     *User          `gorm:"foreignKey:AdminID;constraint:OnUpdate:CASCADE,OnDelete:CASCADE;" json:"-"`
	CreatedAt time.Time      `json:"created_at"`
	UpdatedAt time.Time      `json:"updated_at"`
	DeletedAt gorm.DeletedAt `gorm:"index" json:"deleted_at,omitempty"`
}

type AnnouncementRead struct {
	ID             uint      `gorm:"primaryKey" json:"id"`
	UserID         uint      `gorm:"uniqueIndex:idx_user_announcement;not null" json:"user_id"`
	AnnouncementID uint      `gorm:"uniqueIndex:idx_user_announcement;not null" json:"announcement_id"`
	ReadAt         time.Time `gorm:"not null" json:"read_at"`
}

type DomainCheckSettings struct {
	ID                 uint       `gorm:"primaryKey" json:"id"`
	Enabled            bool       `gorm:"index;not null" json:"enabled"`
	IntervalMinutes    int        `gorm:"not null" json:"interval_minutes"`
	TimeoutMS          int        `gorm:"not null" json:"timeout_ms"`
	MaxConcurrency     int        `gorm:"not null" json:"max_concurrency"`
	ResolverListJSON   string     `gorm:"type:text;not null" json:"resolver_list_json"`
	CheckInactive      bool       `gorm:"not null" json:"check_inactive"`
	FailureThreshold   int        `gorm:"not null" json:"failure_threshold"`
	RecoveryThreshold  int        `gorm:"not null" json:"recovery_threshold"`
	GlobalProbeEnabled bool       `gorm:"not null" json:"-"` // 已停用，保留存储列，不参与巡检。
	Revision           int64      `gorm:"not null;default:1" json:"-"`
	LastRunAt          *time.Time `json:"last_run_at,omitempty"`
	NextRunAt          *time.Time `gorm:"index" json:"next_run_at,omitempty"`
	CreatedAt          time.Time  `json:"created_at"`
	UpdatedAt          time.Time  `json:"updated_at"`
}

type DomainCheckRun struct {
	ID              uint       `gorm:"primaryKey" json:"id"`
	Trigger         string     `gorm:"size:40;index;not null" json:"trigger"`
	Status          string     `gorm:"size:40;index;not null" json:"status"`
	Total           int        `gorm:"not null" json:"total"`
	Checked         int        `gorm:"not null" json:"checked"`
	Passed          int        `gorm:"not null" json:"passed"`
	Failed          int        `gorm:"not null" json:"failed"`
	StartedAt       time.Time  `gorm:"not null" json:"started_at"`
	FinishedAt      *time.Time `json:"finished_at,omitempty"`
	ErrorMessage    string     `gorm:"type:text" json:"error_message,omitempty"`
	Revision        int64      `gorm:"not null;default:1" json:"revision"`
	InitiatorUserID *uint      `gorm:"index" json:"-"`
}

type DomainCheckResultRecord struct {
	ID            uint           `gorm:"primaryKey" json:"id"`
	RunID         uint           `gorm:"index;not null" json:"run_id"`
	DomainID      uint           `gorm:"index;not null" json:"domain_id"`
	Run           DomainCheckRun `gorm:"foreignKey:RunID;constraint:OnUpdate:CASCADE,OnDelete:CASCADE;" json:"-"`
	DomainRef     Domain         `gorm:"foreignKey:DomainID;constraint:OnUpdate:CASCADE,OnDelete:CASCADE;" json:"-"`
	Domain        string         `gorm:"size:255;index;not null" json:"domain"`
	ExpectedMX    string         `gorm:"size:255;not null" json:"expected_mx"`
	MXVerified    bool           `gorm:"index;not null" json:"mx_verified"`
	WildcardOK    bool           `gorm:"index;not null" json:"wildcard_ok"`
	Status        string         `gorm:"size:40;index;not null" json:"status"`
	MXRecordsJSON string         `gorm:"type:text;not null" json:"mx_records_json"`
	ProbesJSON    string         `gorm:"type:text;not null" json:"probes_json"`
	ErrorMessage  string         `gorm:"type:text" json:"error_message,omitempty"`
	DurationMS    int64          `gorm:"not null" json:"duration_ms"`
	CreatedAt     time.Time      `gorm:"index" json:"created_at"`
}

type AuditLog struct {
	ID         uint      `gorm:"primaryKey;index:idx_audit_created_id,priority:2;index:idx_audit_category_created_id,priority:3;index:idx_audit_action_created_id,priority:3;index:idx_audit_actor_created_id,priority:3;index:idx_audit_target_created_id,priority:4" json:"id"`
	Category   string    `gorm:"size:40;index:idx_audit_category_created_id,priority:1;not null;default:security" json:"category"`
	Severity   string    `gorm:"size:20;index;not null;default:info" json:"severity"`
	Action     string    `gorm:"size:120;index:idx_audit_action_created_id,priority:1;not null" json:"action"`
	Actor      string    `gorm:"size:120;index:idx_audit_actor_created_id,priority:1;not null" json:"actor"`
	TargetType string    `gorm:"size:60;index:idx_audit_target_created_id,priority:1;not null;default:''" json:"target_type"`
	TargetID   string    `gorm:"size:120;index:idx_audit_target_created_id,priority:2;not null;default:''" json:"target_id"`
	Target     string    `gorm:"size:255;not null" json:"target"`
	Metadata   string    `gorm:"type:text" json:"metadata,omitempty"`
	CreatedAt  time.Time `gorm:"index:idx_audit_created_id,priority:1;index:idx_audit_category_created_id,priority:2;index:idx_audit_action_created_id,priority:2;index:idx_audit_actor_created_id,priority:2;index:idx_audit_target_created_id,priority:3" json:"created_at"`
}

type SystemQuotaSettings struct {
	ID                          uint      `gorm:"primaryKey" json:"id"`
	PublicDomainMailboxLimit    int64     `gorm:"not null;default:0" json:"public_domain_mailbox_limit"`
	UserDailyPublicMailboxLimit int64     `gorm:"not null;default:0" json:"user_daily_public_mailbox_limit"`
	RequirePublicDomainForQuota bool      `gorm:"not null;default:false" json:"require_public_domain_for_quota"`
	EnableUserOnboarding        bool      `gorm:"not null;default:false" json:"enable_user_onboarding"`
	StorageWarnPercent          int       `gorm:"not null;default:80" json:"storage_warn_percent"`
	StorageWarnMessage          string    `gorm:"type:text" json:"storage_warn_message,omitempty"`
	ExportRetentionHours        int       `gorm:"not null;default:24" json:"export_retention_hours"`
	Revision                    int64     `gorm:"not null;default:1" json:"-"`
	CreatedAt                   time.Time `json:"created_at"`
	UpdatedAt                   time.Time `json:"updated_at"`
}

type MailPlaneFamilySetting struct {
	Family       string `json:"family"`
	SellEnabled  bool   `json:"sell_enabled"`
	BindEnabled  *bool  `json:"bind_enabled,omitempty"`
	ReclaimHours int    `json:"reclaim_hours"`
}

type SystemMailPlaneSettings struct {
	ID                 uint      `gorm:"primaryKey" json:"id"`
	DomainEnabled      bool      `gorm:"not null;default:true" json:"domain_enabled"`
	AdvancedEnabled    bool      `gorm:"not null;default:true" json:"advanced_enabled"`
	AdvancedBuyMin     int       `gorm:"not null;default:1" json:"advanced_buy_min"`
	AdvancedBuyMax     int       `gorm:"not null;default:20" json:"advanced_buy_max"`
	DomainBuyMin       int       `gorm:"not null;default:1" json:"domain_buy_min"`
	DomainBuyMax       int       `gorm:"not null;default:20" json:"domain_buy_max"`
	DomainTTLMinHours  int       `gorm:"not null;default:0" json:"domain_ttl_min_hours"`
	DomainTTLMaxHours  int       `gorm:"not null;default:72" json:"domain_ttl_max_hours"`
	FamilySettingsJSON string    `gorm:"type:text" json:"-"`
	Revision           int64     `gorm:"not null;default:1" json:"-"`
	CreatedAt          time.Time `json:"created_at"`
	UpdatedAt          time.Time `json:"updated_at"`
}

type LoginSettings struct {
	ID                         uint       `gorm:"primaryKey" json:"id"`
	TurnstileEnabled           bool       `gorm:"not null;default:false" json:"turnstile_enabled"`
	TurnstileSiteKey           string     `gorm:"type:text" json:"turnstile_site_key"`
	TurnstileSecretKey         string     `gorm:"type:text" json:"-"`
	PasskeyEnabled             bool       `gorm:"not null;default:false" json:"passkey_enabled"`
	RegistrationOpen           bool       `gorm:"not null;default:false" json:"registration_open"`
	EmailRegistrationEnabled   bool       `gorm:"not null;default:false" json:"email_registration_enabled"`
	EmailVerificationMode      string     `gorm:"size:20;not null;default:internal" json:"email_verification_mode"`
	InternalSenderPrefix       string     `gorm:"size:120;not null;default:no-reply" json:"internal_sender_prefix"`
	SMTPHost                   string     `gorm:"type:text" json:"smtp_host"`
	SMTPPort                   int        `gorm:"not null;default:0" json:"smtp_port"`
	SMTPSecurity               string     `gorm:"size:20;not null;default:starttls" json:"smtp_security"`
	SMTPUsername               string     `gorm:"type:text" json:"smtp_username"`
	SMTPPassword               string     `gorm:"type:text" json:"-"`
	SMTPFromName               string     `gorm:"type:text" json:"smtp_from_name"`
	SMTPFromEmail              string     `gorm:"type:text" json:"smtp_from_email"`
	EmailDeliveryTestedAt      *time.Time `json:"email_delivery_tested_at,omitempty"`
	EmailDeliveryTestHash      string     `gorm:"size:64" json:"-"`
	EmailDeliveryTestRecipient string     `gorm:"type:text" json:"email_delivery_test_recipient,omitempty"`
	RegistrationRev            int64      `gorm:"not null;default:1" json:"-"`
	SecurityRev                int64      `gorm:"not null;default:1" json:"-"`
	CreatedAt                  time.Time  `json:"created_at"`
	UpdatedAt                  time.Time  `json:"updated_at"`
}
