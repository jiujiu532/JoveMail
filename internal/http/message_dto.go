package httpapi

import (
	"strings"
	"time"

	"jovemail/internal/localday"
	"jovemail/internal/mailhtml"
	"jovemail/internal/messagekit"
	"jovemail/internal/models"
	"jovemail/internal/quota"
)

type AttachmentMetadata = messagekit.AttachmentMetadata

type MessageSummaryDTO struct {
	ID               string    `json:"id"`
	Recipient        string    `json:"recipient"`
	FromAddress      string    `json:"from_address"`
	FromName         string    `json:"from_name,omitempty"`
	Subject          string    `json:"subject"`
	VerificationCode string    `json:"verification_code,omitempty"`
	Seen             bool      `json:"seen"`
	Preview          string    `json:"preview"`
	AttachmentCount  int64     `json:"attachment_count"`
	CreatedAt        time.Time `json:"created_at"`
	ExpiresAt        time.Time `json:"expires_at"`
}

type MessageAutomationDetailDTO struct {
	ID               string               `json:"id"`
	Recipient        string               `json:"recipient"`
	FromAddress      string               `json:"from_address"`
	FromName         string               `json:"from_name,omitempty"`
	Subject          string               `json:"subject"`
	VerificationCode string               `json:"verification_code,omitempty"`
	Seen             bool                 `json:"seen"`
	TextContent      string               `json:"text_content,omitempty"`
	HeadersJSON      string               `json:"headers_json,omitempty"`
	AttachmentCount  int64                `json:"attachment_count"`
	Attachments      []AttachmentMetadata `json:"attachments"`
	CreatedAt        time.Time            `json:"created_at"`
	ExpiresAt        time.Time            `json:"expires_at"`
}

type MessageDetailDTO struct {
	MessageAutomationDetailDTO
	HTMLContent string `json:"html_content,omitempty"`
}

type PublicSharedMailboxMessageDTO struct {
	ID               string               `json:"id"`
	Recipient        string               `json:"recipient"`
	FromAddress      string               `json:"from_address"`
	FromName         string               `json:"from_name,omitempty"`
	Subject          string               `json:"subject"`
	VerificationCode string               `json:"verification_code,omitempty"`
	TextContent      string               `json:"text_content,omitempty"`
	HTMLContent      string               `json:"html_content,omitempty"`
	Attachments      []AttachmentMetadata `json:"attachments"`
	CreatedAt        time.Time            `json:"created_at"`
	ExpiresAt        time.Time            `json:"expires_at"`
}

type WebhookMessagePayloadDTO = messagekit.WebhookMessagePayloadDTO

type ShareLinkDTO struct {
	ID                   uint       `json:"id"`
	ResourceType         string     `json:"resource_type"`
	MailboxID            *uint      `json:"mailbox_id,omitempty"`
	MailboxEmail         string     `json:"mailbox_email,omitempty"`
	RemoteConnectionID   *uint      `json:"remote_connection_id,omitempty"`
	RemoteConnectionAddr string     `json:"remote_connection_address,omitempty"`
	Token                string     `json:"token,omitempty"`
	AccessKey            string     `json:"access_key,omitempty"`
	TokenPrefix          string     `json:"token_prefix"`
	ShareURL             string     `json:"share_url,omitempty"`
	AccessURL            string     `json:"access_url,omitempty"`
	KeySet               bool       `json:"key_set"`
	Note                 string     `json:"note,omitempty"`
	CanCopy              bool       `json:"can_copy"`
	ExpiresAt            *time.Time `json:"expires_at,omitempty"`
	RevokedAt            *time.Time `json:"revoked_at,omitempty"`
	AccessCount          int64      `json:"access_count"`
	LastAccessedAt       *time.Time `json:"last_accessed_at,omitempty"`
	CreatedAt            time.Time  `json:"created_at"`
	UpdatedAt            time.Time  `json:"updated_at"`
}

type AdminShareLinkDTO struct {
	ID             uint       `json:"id"`
	ResourceType   string     `json:"resource_type"`
	MailboxID      *uint      `json:"mailbox_id,omitempty"`
	TokenPrefix    string     `json:"token_prefix"`
	KeySet         bool       `json:"key_set"`
	Note           string     `json:"note,omitempty"`
	ExpiresAt      *time.Time `json:"expires_at,omitempty"`
	RevokedAt      *time.Time `json:"revoked_at,omitempty"`
	AccessCount    int64      `json:"access_count"`
	LastAccessedAt *time.Time `json:"last_accessed_at,omitempty"`
	CreatedAt      time.Time  `json:"created_at"`
	UpdatedAt      time.Time  `json:"updated_at"`
	OwnerID        uint       `json:"owner_id"`
	OwnerEmail     string     `json:"owner_email,omitempty"`
	OwnerRole      string     `json:"owner_role,omitempty"`
	MailboxEmail   string     `json:"mailbox_email,omitempty"`
	MailboxOwnerID uint       `json:"mailbox_owner_id,omitempty"`
}

type WebhookEndpointDTO struct {
	ID            uint       `json:"id"`
	Name          string     `json:"name"`
	URL           string     `json:"url"`
	Secret        string     `json:"secret,omitempty"`
	SecretPreview string     `json:"secret_preview,omitempty"`
	Enabled       bool       `json:"enabled"`
	Events        []string   `json:"events"`
	Scope         string     `json:"scope"`
	DomainID      *uint      `json:"domain_id,omitempty"`
	MailboxID     *uint      `json:"mailbox_id,omitempty"`
	LastSuccessAt *time.Time `json:"last_success_at,omitempty"`
	LastFailureAt *time.Time `json:"last_failure_at,omitempty"`
	FailureCount  int        `json:"failure_count"`
	DisabledAt    *time.Time `json:"disabled_at,omitempty"`
	CreatedAt     time.Time  `json:"created_at"`
	UpdatedAt     time.Time  `json:"updated_at"`
}

type AdminWebhookEndpointDTO struct {
	ID            uint       `json:"id"`
	OwnerID       uint       `json:"owner_id"`
	OwnerEmail    string     `json:"owner_email,omitempty"`
	OwnerRole     string     `json:"owner_role,omitempty"`
	Name          string     `json:"name"`
	URL           string     `json:"url"`
	Enabled       bool       `json:"enabled"`
	Events        []string   `json:"events"`
	Scope         string     `json:"scope"`
	DomainID      *uint      `json:"domain_id,omitempty"`
	DomainName    string     `json:"domain_name,omitempty"`
	MailboxID     *uint      `json:"mailbox_id,omitempty"`
	MailboxEmail  string     `json:"mailbox_email,omitempty"`
	LastSuccessAt *time.Time `json:"last_success_at,omitempty"`
	LastFailureAt *time.Time `json:"last_failure_at,omitempty"`
	FailureCount  int        `json:"failure_count"`
	DisabledAt    *time.Time `json:"disabled_at,omitempty"`
	CreatedAt     time.Time  `json:"created_at"`
	UpdatedAt     time.Time  `json:"updated_at"`
}

type WebhookDeliveryDTO struct {
	ID             string     `json:"id"`
	EndpointID     uint       `json:"endpoint_id"`
	EventType      string     `json:"event_type"`
	MessageID      string     `json:"message_id,omitempty"`
	Status         string     `json:"status"`
	AttemptCount   int        `json:"attempt_count"`
	MaxAttempts    int        `json:"max_attempts"`
	NextAttemptAt  *time.Time `json:"next_attempt_at,omitempty"`
	LastAttemptAt  *time.Time `json:"last_attempt_at,omitempty"`
	SucceededAt    *time.Time `json:"succeeded_at,omitempty"`
	ResponseStatus *int       `json:"response_status,omitempty"`
	Error          string     `json:"error,omitempty"`
	CreatedAt      time.Time  `json:"created_at"`
	UpdatedAt      time.Time  `json:"updated_at"`
}

type QuotaOverrideDTO struct {
	Dimension string `json:"dimension"`
	// Limit 为 0 表示无上限（全库哨兵，与 plan 维度一致）。
	Limit     int64      `json:"limit"`
	ExpiresAt *time.Time `json:"expires_at,omitempty"`
	Note      string     `json:"note,omitempty"`
}

type UserDTO struct {
	ID                    uint       `json:"id"`
	Email                 string     `json:"email"`
	Nickname              string     `json:"nickname"`
	EmailVerified         bool       `json:"email_verified"`
	Role                  string     `json:"role"`
	IsRoot                bool       `json:"is_root"`
	AdminPermissions      []string   `json:"admin_permissions"`
	AuthzRevision         int64      `json:"authz_revision"`
	Enabled               bool       `json:"enabled"`
	DailyLimit            int64      `json:"daily_limit"`
	TotalLimit            int64      `json:"total_limit"`
	UsedToday             int64      `json:"used_today"`
	TotalUsed             int64      `json:"total_used"`
	LastUsedAt            *time.Time `json:"last_used_at,omitempty"`
	PublicMailboxCreated  int64      `json:"public_mailbox_created"`
	PublicMailboxToday    int64      `json:"public_mailbox_today"`
	DomainMailboxToday    int64      `json:"domain_mailbox_today"`
	PublicMailboxDate     string     `json:"public_mailbox_date,omitempty"`
	PrivateMailboxCreated int64      `json:"private_mailbox_created"`
	OnboardingRequired    bool       `json:"onboarding_required"`
	OnboardingCompletedAt *time.Time `json:"onboarding_completed_at,omitempty"`
	OnboardingSkippedAt   *time.Time `json:"onboarding_skipped_at,omitempty"`
	PlanID                *uint      `json:"plan_id,omitempty"`
	PlanName              string     `json:"plan_name,omitempty"`
	PlanExpiresAt         *time.Time `json:"plan_expires_at,omitempty"`
	// plan_* 仅表示当前生效的 Root 人工授予只读摘要，effective_plan_* 涵盖全来源选档。
	EffectivePlanID        *uint              `json:"effective_plan_id,omitempty"`
	EffectivePlanName      string             `json:"effective_plan_name,omitempty"`
	EffectivePlanExpiresAt *time.Time         `json:"effective_plan_expires_at,omitempty"`
	EffectiveBenefitID     *uint              `json:"effective_benefit_id,omitempty"`
	EffectiveSegmentEnd    *time.Time         `json:"effective_segment_end,omitempty"`
	EffectiveTimedQueueEnd *time.Time         `json:"effective_timed_queue_end,omitempty"`
	HasPermanentBase       bool               `json:"has_permanent_base"`
	NextChangeAt           *time.Time         `json:"next_change_at,omitempty"`
	QuotaOverrides         []QuotaOverrideDTO `json:"quota_overrides,omitempty"`
	CreatedAt              time.Time          `json:"created_at"`
	UpdatedAt              time.Time          `json:"updated_at"`
}

type messageSummary = MessageSummaryDTO
type publicMessageDetailDTO = MessageAutomationDetailDTO
type webMessageDetailDTO = MessageDetailDTO

func messageSummaries(messages []models.Message) []messageSummary {
	out := make([]messageSummary, 0, len(messages))
	for _, msg := range messages {
		out = append(out, messageSummaryDTO(msg))
	}
	return out
}

func messageSummaryDTO(msg models.Message, attachmentCount ...int64) MessageSummaryDTO {
	preview := strings.TrimSpace(msg.TextContent)
	if preview == "" {
		preview = strings.TrimSpace(stripTags(msg.HTMLContent))
	}
	if len(preview) > 180 {
		preview = preview[:180]
	}
	count := int64(0)
	if len(attachmentCount) > 0 {
		count = attachmentCount[0]
	}
	return MessageSummaryDTO{
		ID:               msg.ID,
		Recipient:        msg.Recipient,
		FromAddress:      msg.FromAddress,
		FromName:         msg.FromName,
		Subject:          msg.Subject,
		VerificationCode: extractVerificationCode(msg),
		Seen:             msg.Seen,
		Preview:          preview,
		AttachmentCount:  count,
		CreatedAt:        msg.CreatedAt,
		ExpiresAt:        msg.ExpiresAt,
	}
}

func publicMessageDetail(msg models.Message, attachments ...[]AttachmentMetadata) publicMessageDetailDTO {
	metadata := optionalAttachments(attachments)
	return MessageAutomationDetailDTO{
		ID:               msg.ID,
		Recipient:        msg.Recipient,
		FromAddress:      msg.FromAddress,
		FromName:         msg.FromName,
		Subject:          msg.Subject,
		VerificationCode: extractVerificationCode(msg),
		Seen:             msg.Seen,
		TextContent:      msg.TextContent,
		HeadersJSON:      msg.HeadersJSON,
		AttachmentCount:  int64(len(metadata)),
		Attachments:      metadata,
		CreatedAt:        msg.CreatedAt,
		ExpiresAt:        msg.ExpiresAt,
	}
}

func webMessageDetail(msg models.Message, attachments ...[]AttachmentMetadata) webMessageDetailDTO {
	return MessageDetailDTO{
		MessageAutomationDetailDTO: publicMessageDetail(msg, optionalAttachments(attachments)),
		HTMLContent:                msg.HTMLContent,
	}
}

func publicSharedMailboxMessageDTO(msg models.Message, attachments []AttachmentMetadata) PublicSharedMailboxMessageDTO {
	return PublicSharedMailboxMessageDTO{
		ID:               msg.ID,
		Recipient:        msg.Recipient,
		FromAddress:      msg.FromAddress,
		FromName:         msg.FromName,
		Subject:          msg.Subject,
		VerificationCode: extractVerificationCode(msg),
		TextContent:      msg.TextContent,
		HTMLContent:      mailhtml.Sanitize(msg.HTMLContent),
		Attachments:      attachmentsOrEmpty(attachments),
		CreatedAt:        msg.CreatedAt,
		ExpiresAt:        msg.ExpiresAt,
	}
}

func webhookMessagePayloadDTO(msg models.Message, attachments []AttachmentMetadata) WebhookMessagePayloadDTO {
	return messagekit.WebhookMessagePayload(msg, attachments)
}

func userDTO(user models.User) UserDTO {
	return userDTOWithCalendar(user, localday.SystemLocal(), time.Now())
}

func userDTOWithCalendar(user models.User, cal *localday.Calendar, now time.Time) UserDTO {
	authzRevision := user.AuthzRevision
	if authzRevision < 1 {
		authzRevision = 1
	}
	return UserDTO{
		ID:                    user.ID,
		Email:                 user.Email,
		Nickname:              user.Nickname,
		EmailVerified:         user.EmailVerified,
		Role:                  user.Role,
		IsRoot:                user.IsRoot,
		AdminPermissions:      append([]string{}, user.AdminPermissions...),
		AuthzRevision:         authzRevision,
		Enabled:               user.Enabled,
		DailyLimit:            user.DailyLimit,
		TotalLimit:            user.TotalLimit,
		UsedToday:             user.UsedToday,
		TotalUsed:             user.TotalUsed,
		LastUsedAt:            user.LastUsedAt,
		PublicMailboxCreated:  user.PublicMailboxCreated,
		PublicMailboxToday:    user.PublicMailboxToday,
		DomainMailboxToday:    quota.UsedDomainMailboxDailyWithCalendar(cal, &user, now),
		PublicMailboxDate:     user.PublicMailboxDate,
		PrivateMailboxCreated: user.PrivateMailboxCreated,
		OnboardingRequired:    user.OnboardingRequired,
		OnboardingCompletedAt: user.OnboardingCompletedAt,
		OnboardingSkippedAt:   user.OnboardingSkippedAt,
		CreatedAt:             user.CreatedAt,
		UpdatedAt:             user.UpdatedAt,
	}
}

func userDTOsWithCalendar(users []models.User, cal *localday.Calendar, now time.Time) []UserDTO {
	out := make([]UserDTO, 0, len(users))
	for _, user := range users {
		out = append(out, userDTOWithCalendar(user, cal, now))
	}
	return out
}

// WithQuotaOverrides 把 override 列表挂到 DTO 上；仅在 admin 视图调用，
// 普通用户响应保持精简。
func (u UserDTO) WithQuotaOverrides(overrides []models.UserQuotaOverride) UserDTO {
	if len(overrides) == 0 {
		u.QuotaOverrides = []QuotaOverrideDTO{}
		return u
	}
	items := make([]QuotaOverrideDTO, 0, len(overrides))
	for _, override := range overrides {
		items = append(items, QuotaOverrideDTO{
			Dimension: override.Dimension,
			Limit:     override.Limit,
			ExpiresAt: override.ExpiresAt,
			Note:      override.Note,
		})
	}
	u.QuotaOverrides = items
	return u
}

func attachmentsOrEmpty(attachments []AttachmentMetadata) []AttachmentMetadata {
	if attachments == nil {
		return []AttachmentMetadata{}
	}
	return attachments
}

func optionalAttachments(values [][]AttachmentMetadata) []AttachmentMetadata {
	if len(values) == 0 {
		return []AttachmentMetadata{}
	}
	return attachmentsOrEmpty(values[0])
}

func attachmentMetadataDTO(attachment models.MessageAttachment) AttachmentMetadata {
	return messagekit.AttachmentMetadataDTO(attachment)
}

func attachmentMetadataDTOs(attachments []models.MessageAttachment) []AttachmentMetadata {
	return messagekit.AttachmentMetadataDTOs(attachments)
}

func (dto *UserDTO) applyMembership(view quota.MembershipView) {
	dto.PlanID = view.AssignedPlanID
	dto.PlanName = view.AssignedName
	dto.PlanExpiresAt = view.AssignedExpires
	dto.EffectiveBenefitID = view.BenefitID
	dto.EffectiveSegmentEnd = view.SegmentEnd
	dto.EffectiveTimedQueueEnd = view.TimedQueueEnd
	dto.HasPermanentBase = view.HasPermanentBase
	dto.NextChangeAt = view.NextChangeAt
	if view.Plan == nil {
		dto.EffectivePlanName = "Free"
		return
	}
	dto.EffectivePlanID = &view.Plan.ID
	dto.EffectivePlanName = view.Plan.Name
	if dto.EffectivePlanName == "" {
		dto.EffectivePlanName = view.Plan.Code
	}
	dto.EffectivePlanExpiresAt = view.ExpiresAt
}

// 单用户响应同样按有效期选档，不在会话或持久化模型上改写指派。
func (h *Handler) userWithMembership(user models.User) UserDTO {
	cal := h.calendar()
	now := h.now()
	dto := userDTOWithCalendar(user, cal, now)
	plans, err := quota.LoadMembershipCatalog(h.DB)
	if err != nil {
		return dto
	}
	views, err := plans.ViewsAt(h.DB, []models.User{user}, now)
	if err == nil {
		dto.applyMembership(views[user.ID])
	}
	return dto
}
