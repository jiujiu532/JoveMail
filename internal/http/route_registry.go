package httpapi

import (
	"net/http"
	"strings"

	"jovemail/internal/models"
)

// RouteSurface 表示每条 /api/* 路由的契约归属平面。
type RouteSurface string

const (
	SurfacePublicMeta          RouteSurface = "public_meta"
	SurfacePublicShare         RouteSurface = "public_share"
	SurfaceExternalCallback    RouteSurface = "external_callback"
	SurfacePublicAutomation    RouteSurface = "public_automation"
	SurfaceSharedConsolePublic RouteSurface = "shared_console_public"
	SurfaceConsoleSession      RouteSurface = "console_session"
	SurfaceConsoleAdmin        RouteSurface = "console_admin"
)

// RouteAuthMode 表示路由接受的认证主体形态。
type RouteAuthMode string

const (
	AuthModeAnonymous         RouteAuthMode = "anonymous"
	AuthModeExternalSignature RouteAuthMode = "external_signature"
	AuthModeSession           RouteAuthMode = "session"
	AuthModeSessionOrAPIKey   RouteAuthMode = "session_or_api_key" //nolint:gosec // G101: 路由认证模式枚举常量，非凭据
	AuthModeBatchTaskKey      RouteAuthMode = "batch_task_key"
	AuthModeAdminSession      RouteAuthMode = "admin_session"
)

// RouteContract 是单一声明式路由与授权注册表条目，主键为 Method + 规范化 Path（:id 规范为 {id}）。
type RouteContract struct {
	Method                 string
	Path                   string
	Domain                 string
	Surface                RouteSurface
	Auth                   RouteAuthMode
	AdminRootOnly          bool
	AdminAnyBusinessPerm   bool
	AdminPermission        string
	RequireConsoleContract bool
	DelegatedOperation     string
	TaskKeyOnly            bool
	Notes                  string
}

type routeContractKey struct {
	method string
	path   string
}

// normalizeRoutePath 将 Gin 风格参数路径（:id / *path）规范化为 OpenAPI 模板路径（{id} / {path}）。
func normalizeRoutePath(routePath string) string {
	parts := strings.Split(routePath, "/")
	for i, part := range parts {
		switch {
		case strings.HasPrefix(part, ":"):
			parts[i] = "{" + strings.TrimPrefix(part, ":") + "}"
		case strings.HasPrefix(part, "*"):
			parts[i] = "{" + strings.TrimPrefix(part, "*") + "}"
		}
	}
	return strings.Join(parts, "/")
}

func publicMetaRoute(method, routePath, domain string) RouteContract {
	return RouteContract{
		Method:  method,
		Path:    routePath,
		Domain:  domain,
		Surface: SurfacePublicMeta,
		Auth:    AuthModeAnonymous,
	}
}

func publicShareRoute(method, routePath, domain string) RouteContract {
	return RouteContract{
		Method:  method,
		Path:    routePath,
		Domain:  domain,
		Surface: SurfacePublicShare,
		Auth:    AuthModeAnonymous,
	}
}

func externalCallbackRoute(method, routePath, domain string) RouteContract {
	return RouteContract{
		Method:  method,
		Path:    routePath,
		Domain:  domain,
		Surface: SurfaceExternalCallback,
		Auth:    AuthModeExternalSignature,
	}
}

func anonymousConsoleRoute(method, routePath, domain, notes string) RouteContract {
	return RouteContract{
		Method:  method,
		Path:    routePath,
		Domain:  domain,
		Surface: SurfaceConsoleSession,
		Auth:    AuthModeAnonymous,
		Notes:   notes,
	}
}

func sessionRoute(method, routePath, domain string) RouteContract {
	return RouteContract{
		Method:                 method,
		Path:                   routePath,
		Domain:                 domain,
		Surface:                SurfaceConsoleSession,
		Auth:                   AuthModeSession,
		RequireConsoleContract: isUnsafeMethod(method),
	}
}

func sharedRoute(method, routePath, domain, delegatedOp, notes string) RouteContract {
	return RouteContract{
		Method:                 method,
		Path:                   routePath,
		Domain:                 domain,
		Surface:                SurfaceSharedConsolePublic,
		Auth:                   AuthModeSessionOrAPIKey,
		RequireConsoleContract: isUnsafeMethod(method),
		DelegatedOperation:     delegatedOp,
		Notes:                  notes,
	}
}

func adminPermRoute(method, routePath, domain, permission string) RouteContract {
	return RouteContract{
		Method:                 method,
		Path:                   routePath,
		Domain:                 domain,
		Surface:                SurfaceConsoleAdmin,
		Auth:                   AuthModeAdminSession,
		AdminPermission:        permission,
		RequireConsoleContract: isUnsafeMethod(method),
	}
}

func adminRootRoute(method, routePath, domain string) RouteContract {
	return RouteContract{
		Method:                 method,
		Path:                   routePath,
		Domain:                 domain,
		Surface:                SurfaceConsoleAdmin,
		Auth:                   AuthModeAdminSession,
		AdminRootOnly:          true,
		RequireConsoleContract: isUnsafeMethod(method),
	}
}

func adminAnyBusinessRoute(method, routePath, domain string) RouteContract {
	return RouteContract{
		Method:                 method,
		Path:                   routePath,
		Domain:                 domain,
		Surface:                SurfaceConsoleAdmin,
		Auth:                   AuthModeAdminSession,
		AdminAnyBusinessPerm:   true,
		RequireConsoleContract: isUnsafeMethod(method),
	}
}

// routeContracts 声明系统全部 /api/* 路由的契约归属、认证主体、管理权限与版本握手要求。
// 任何未在此表声明的路由在权限检查中一律 fail-closed（即使对 Root 也拒绝）。
var routeContracts = []RouteContract{
	// ===== 公开元数据、文档、分享、匿名安装/认证与外部回调 (registerPublicRoutes) =====
	publicMetaRoute(http.MethodGet, "/api/health", "public"),
	publicMetaRoute(http.MethodGet, "/api/version", "public"),
	adminRootRoute(http.MethodGet, "/api/version/check", "public"),
	publicMetaRoute(http.MethodGet, "/api/auth/login-settings", "public"),
	publicMetaRoute(http.MethodGet, "/api/install/status", "public"),
	anonymousConsoleRoute(http.MethodPost, "/api/install/dns-check", "public", "匿名安装向导探测，不套控制台版本头"),
	anonymousConsoleRoute(http.MethodPost, "/api/install", "public", "匿名初始化站点，不套控制台版本头"),
	anonymousConsoleRoute(http.MethodPost, "/api/auth/login", "public", "匿名登录入口，不套控制台版本头"),
	anonymousConsoleRoute(http.MethodPost, "/api/auth/passkeys/login/start", "public", "匿名通行密钥挑战，不套控制台版本头"),
	anonymousConsoleRoute(http.MethodPost, "/api/auth/passkeys/login/finish", "public", "匿名通行密钥验证，不套控制台版本头"),
	anonymousConsoleRoute(http.MethodPost, "/api/auth/register/captcha", "public", "匿名注册验证码，不套控制台版本头"),
	anonymousConsoleRoute(http.MethodPost, "/api/auth/register", "public", "匿名注册提交，不套控制台版本头"),
	anonymousConsoleRoute(http.MethodPost, "/api/auth/register/verify", "public", "匿名注册验证，不套控制台版本头"),
	anonymousConsoleRoute(http.MethodGet, "/api/email-deliveries/{id}", "public", "注册与测试发信状态查询"),
	publicMetaRoute(http.MethodGet, "/api/oauth/providers", "public"),
	anonymousConsoleRoute(http.MethodGet, "/api/oauth/{provider}/login", "public", "OAuth 跳转入口"),
	externalCallbackRoute(http.MethodGet, "/api/oauth/{provider}/callback", "public"),
	publicMetaRoute(http.MethodGet, "/api/brand-icon", "public"),
	publicMetaRoute(http.MethodGet, "/api/docs.md", "public"),
	publicMetaRoute(http.MethodGet, "/api/skill.md", "public"),
	publicMetaRoute(http.MethodGet, "/api/openapi.json", "public"),
	publicMetaRoute(http.MethodGet, "/api/openapi.yaml", "public"),
	publicShareRoute(http.MethodGet, "/api/shared/{token}", "public"),
	publicShareRoute(http.MethodGet, "/api/shared/{token}/messages", "public"),
	publicShareRoute(http.MethodGet, "/api/shared/{token}/messages/{message_id}", "public"),
	publicMetaRoute(http.MethodGet, "/api/plans", "public"),
	publicMetaRoute(http.MethodGet, "/api/public-stats", "public"),
	externalCallbackRoute(http.MethodGet, "/api/callbacks/payments/epay", "public"),

	// ===== 批量核对 (registerBatchRoutes) =====
	{
		Method:      http.MethodGet,
		Path:        "/api/batch-tasks/{id}/results",
		Domain:      "first_party_mail",
		Surface:     SurfacePublicAutomation,
		Auth:        AuthModeBatchTaskKey,
		TaskKeyOnly: true,
		Notes:       "仅接受绑定该批量任务的只读任务 API Key，不接受普通 Key 或仅会话",
	},
	sessionRoute(http.MethodGet, "/api/batch-tasks", "first_party_mail"),
	sessionRoute(http.MethodPost, "/api/batch-tasks", "first_party_mail"),
	sessionRoute(http.MethodGet, "/api/batch-tasks/{id}", "first_party_mail"),
	sessionRoute(http.MethodPost, "/api/batch-tasks/{id}/start", "first_party_mail"),
	sessionRoute(http.MethodPost, "/api/batch-tasks/{id}/stop", "first_party_mail"),
	sessionRoute(http.MethodPost, "/api/batch-tasks/{id}/correct", "first_party_mail"),
	sessionRoute(http.MethodGet, "/api/batch-tasks/{id}/candidates", "first_party_mail"),
	sessionRoute(http.MethodPost, "/api/batch-tasks/{id}/key", "first_party_mail"),
	sessionRoute(http.MethodDelete, "/api/batch-tasks/{id}/key/{keyID}", "first_party_mail"),
	sessionRoute(http.MethodDelete, "/api/batch-tasks/{id}", "first_party_mail"),
	sessionRoute(http.MethodGet, "/api/app/batch-tasks", "first_party_mail"),
	sessionRoute(http.MethodGet, "/api/app/batch-tasks/{id}/items", "first_party_mail"),

	// ===== 账号会话、引导、购买确认与工作台个人能力 (registerAuthUserRoutes) =====
	sessionRoute(http.MethodGet, "/api/user/purchase-consents", "auth_user"),
	sessionRoute(http.MethodPut, "/api/user/purchase-consents/{category}", "auth_user"),
	{
		Method:                 http.MethodPost,
		Path:                   "/api/auth/logout",
		Domain:                 "auth_user",
		Surface:                SurfaceConsoleSession,
		Auth:                   AuthModeSession,
		RequireConsoleContract: false,
		Notes:                  "版本失配状态下仍允许用户安全退出登录，不把用户困在旧前端包",
	},
	sessionRoute(http.MethodGet, "/api/auth/me", "auth_user"),
	sessionRoute(http.MethodPatch, "/api/user/profile", "auth_user"),
	sessionRoute(http.MethodGet, "/api/user/onboarding", "auth_user"),
	sessionRoute(http.MethodPatch, "/api/user/onboarding", "auth_user"),
	sessionRoute(http.MethodGet, "/api/user/oauth-identities", "auth_user"),
	sessionRoute(http.MethodDelete, "/api/user/oauth-identities/{provider}", "auth_user"),
	sessionRoute(http.MethodGet, "/api/user/passkeys", "auth_user"),
	sessionRoute(http.MethodPost, "/api/user/passkeys/register/start", "auth_user"),
	sessionRoute(http.MethodPost, "/api/user/passkeys/register/finish", "auth_user"),
	sessionRoute(http.MethodDelete, "/api/user/passkeys/{id}", "auth_user"),
	sharedRoute(http.MethodGet, "/api/stats", "auth_user", "stats", "会话返回个人工作区统计含 held_domain_mailboxes；Key 需 stats+AllResources"),
	sessionRoute(http.MethodGet, "/api/stats/timeseries", "auth_user"),
	sessionRoute(http.MethodGet, "/api/emails/recent", "auth_user"),
	sessionRoute(http.MethodGet, "/api/quota/usage", "auth_user"),
	sessionRoute(http.MethodGet, "/api/mail-planes", "auth_user"),
	sessionRoute(http.MethodGet, "/api/advanced-catalog", "auth_user"),
	sessionRoute(http.MethodPost, "/api/advanced-catalog/purchase", "auth_user"),
	sessionRoute(http.MethodPost, "/api/cdk/redeem", "auth_user"),
	sessionRoute(http.MethodGet, "/api/cdk/redemptions", "auth_user"),
	sessionRoute(http.MethodGet, "/api/feedback/tickets", "auth_user"),
	sessionRoute(http.MethodPost, "/api/feedback/tickets", "auth_user"),
	sessionRoute(http.MethodGet, "/api/feedback/tickets/{id}", "auth_user"),
	sessionRoute(http.MethodPost, "/api/feedback/tickets/{id}/replies", "auth_user"),
	sessionRoute(http.MethodGet, "/api/donate-rewards/me", "auth_user"),
	sessionRoute(http.MethodPost, "/api/donate-rewards/draws", "auth_user"),
	sessionRoute(http.MethodGet, "/api/app/donations", "auth_user"),
	sessionRoute(http.MethodGet, "/api/app/tasks", "tasks"),
	sessionRoute(http.MethodGet, "/api/app/tasks/{ref}", "tasks"),
	sessionRoute(http.MethodGet, "/api/app/tasks/stream", "tasks"),
	sessionRoute(http.MethodPost, "/api/app/exports", "exports"),
	sessionRoute(http.MethodGet, "/api/app/exports", "exports"),
	sessionRoute(http.MethodGet, "/api/app/exports/{exportId}", "exports"),
	sessionRoute(http.MethodGet, "/api/app/exports/{exportId}/download", "exports"),

	// ===== 第一方本地域名邮件平面 (registerFirstPartyMailRoutes) =====
	sharedRoute(http.MethodGet, "/api/emails", "first_party_mail", "listEmails", "第一方收件箱列表"),
	sharedRoute(http.MethodGet, "/api/emails/next", "first_party_mail", "nextEmail", "领取下一封未读邮件并标已读"),
	sharedRoute(http.MethodGet, "/api/email/{id}", "first_party_mail", "getEmail", "读取单封第一方邮件详情"),
	sharedRoute(http.MethodGet, "/api/email/{id}/raw", "first_party_mail", "downloadEmailRaw", "下载第一方原始 EML"),
	sharedRoute(http.MethodGet, "/api/email/{id}/attachments/{attachment_id}", "first_party_mail", "downloadEmailAttachment", "下载第一方邮件附件"),
	sharedRoute(http.MethodPatch, "/api/email/{id}/read", "first_party_mail", "markEmailRead", "标记第一方邮件已读"),
	sharedRoute(http.MethodDelete, "/api/email/{id}", "first_party_mail", "deleteEmail", "删除第一方邮件"),
	sharedRoute(http.MethodDelete, "/api/emails/clear", "first_party_mail", "clearEmails", "清空第一方收件箱"),
	sharedRoute(http.MethodPost, "/api/domain-catalog/purchase", "first_party_mail", "purchaseDomainCatalog", "批量购买本域邮箱"),
	sharedRoute(http.MethodGet, "/api/mailboxes", "first_party_mail", "listMailboxes", "查询本人域名邮箱列表"),
	sharedRoute(http.MethodGet, "/api/mailboxes/stats", "first_party_mail", "stats", "兼容保护盲点：未列公开自动化但 Key 需 stats+AllResources 可调"),
	sharedRoute(http.MethodDelete, "/api/mailboxes/{id}", "first_party_mail", "deleteMailbox", "删除本人域名邮箱"),
	sessionRoute(http.MethodGet, "/api/inbox-stream", "first_party_mail"),
	sharedRoute(http.MethodPost, "/api/generate-email", "first_party_mail", "generateEmail", "快速创建本域邮箱"),

	// ===== 远程外部邮箱平面 (registerRemoteMailRoutes) =====
	sharedRoute(http.MethodGet, "/api/remote-mail", "remote_mail", "listRemoteMail", "远程取信列表（严禁混入第一方 authorizeInbox）"),
	sharedRoute(http.MethodGet, "/api/remote-mail/next", "remote_mail", "nextRemoteMail", "远程取信领取未读"),
	sharedRoute(http.MethodGet, "/api/remote-mail/accounts", "remote_mail", "listRemoteMailAccounts", "远程取信可用账号列表"),
	sharedRoute(http.MethodGet, "/api/remote-mail/messages/{message_id}", "remote_mail", "getRemoteMailMessage", "远程取信单封详情"),
	sessionRoute(http.MethodGet, "/api/remote-connections", "remote_mail"),
	sessionRoute(http.MethodPost, "/api/remote-connections", "remote_mail"),
	sessionRoute(http.MethodPost, "/api/remote-connections/batch", "remote_mail"),
	sessionRoute(http.MethodPost, "/api/remote-connections/bulk-sync", "remote_mail"),
	sessionRoute(http.MethodPost, "/api/remote-connections/bulk-delete", "remote_mail"),
	sessionRoute(http.MethodPost, "/api/remote-connections/bulk-meta", "remote_mail"),
	sessionRoute(http.MethodPost, "/api/remote-connections/export/verify", "remote_mail"),
	sessionRoute(http.MethodPost, "/api/remote-connections/export-selected", "remote_mail"),
	sessionRoute(http.MethodPost, "/api/remote-connections/import-jobs", "remote_mail"),
	sessionRoute(http.MethodGet, "/api/remote-connections/import-jobs", "remote_mail"),
	sessionRoute(http.MethodGet, "/api/remote-connections/import-jobs/{id}", "remote_mail"),
	sessionRoute(http.MethodPost, "/api/remote-connections/import-jobs/{id}/stop", "remote_mail"),
	sessionRoute(http.MethodGet, "/api/remote-connections/import-jobs/{id}/stream", "remote_mail"),
	sessionRoute(http.MethodGet, "/api/remote-connections/import-logs", "remote_mail"),
	sessionRoute(http.MethodPost, "/api/remote-connections/refresh-jobs", "remote_mail"),
	sessionRoute(http.MethodGet, "/api/remote-connections/refresh-jobs", "remote_mail"),
	sessionRoute(http.MethodGet, "/api/remote-connections/refresh-jobs/{id}", "remote_mail"),
	sessionRoute(http.MethodPost, "/api/remote-connections/refresh-jobs/{id}/stop", "remote_mail"),
	sessionRoute(http.MethodGet, "/api/remote-connections/refresh-jobs/{id}/stream", "remote_mail"),
	sessionRoute(http.MethodGet, "/api/remote-connections/refresh-logs", "remote_mail"),
	sessionRoute(http.MethodPost, "/api/app/external-accounts/refresh-preview", "remote_mail"),
	sessionRoute(http.MethodPatch, "/api/remote-connections/{id}", "remote_mail"),
	sessionRoute(http.MethodDelete, "/api/remote-connections/{id}", "remote_mail"),
	sessionRoute(http.MethodPost, "/api/remote-connections/{id}/sync", "remote_mail"),
	sessionRoute(http.MethodPost, "/api/remote-connections/{id}/pull-all", "remote_mail"),
	sessionRoute(http.MethodGet, "/api/remote-connections/{id}/messages", "remote_mail"),
	sessionRoute(http.MethodPost, "/api/remote-connections/{id}/messages/bulk-read", "remote_mail"),
	sessionRoute(http.MethodGet, "/api/remote-connections/{id}/live-messages", "remote_mail"),
	sessionRoute(http.MethodGet, "/api/remote-connections/{id}/live-messages/{provider_message_id}/attachments", "remote_mail"),
	sessionRoute(http.MethodGet, "/api/remote-connections/{id}/live-messages/{provider_message_id}/attachments/{attachment_id}", "remote_mail"),
	sessionRoute(http.MethodGet, "/api/remote-connections/{id}/live-messages/{provider_message_id}/raw", "remote_mail"),
	sessionRoute(http.MethodPost, "/api/remote-connections/{id}/live-messages/{provider_message_id}/read", "remote_mail"),
	sessionRoute(http.MethodGet, "/api/remote-connections/{id}/messages/{message_id}", "remote_mail"),
	sessionRoute(http.MethodPost, "/api/remote-connections/{id}/messages/{message_id}/read", "remote_mail"),
	sessionRoute(http.MethodDelete, "/api/remote-connections/{id}/messages/{message_id}", "remote_mail"),
	sessionRoute(http.MethodGet, "/api/remote-connections/{id}/messages/{message_id}/raw", "remote_mail"),
	sessionRoute(http.MethodGet, "/api/remote-connections/{id}/messages/{message_id}/attachments/{attachment_id}", "remote_mail"),
	sessionRoute(http.MethodGet, "/api/remote-connections/{id}/messages/{message_id}/attachments/download-all", "remote_mail"),
	sessionRoute(http.MethodGet, "/api/remote-connections/{id}/aliases", "remote_mail"),
	sessionRoute(http.MethodPut, "/api/remote-connections/{id}/aliases", "remote_mail"),
	sessionRoute(http.MethodPost, "/api/remote-connections/{id}/credentials", "remote_mail"),
	sessionRoute(http.MethodGet, "/api/remote-connection-groups", "remote_mail"),
	sessionRoute(http.MethodPost, "/api/remote-connection-groups", "remote_mail"),
	sessionRoute(http.MethodPatch, "/api/remote-connection-groups/{id}", "remote_mail"),
	sessionRoute(http.MethodDelete, "/api/remote-connection-groups/{id}", "remote_mail"),
	sessionRoute(http.MethodGet, "/api/remote-connection-tags", "remote_mail"),
	sessionRoute(http.MethodPost, "/api/remote-connection-tags", "remote_mail"),
	sessionRoute(http.MethodDelete, "/api/remote-connection-tags/{id}", "remote_mail"),

	// ===== 域名管理 (registerDomainRoutes) =====
	sessionRoute(http.MethodPost, "/api/domains/request", "domains"),
	sessionRoute(http.MethodPost, "/api/domains/batch-request", "domains"),
	sessionRoute(http.MethodPost, "/api/domains/check-mx", "domains"),
	sessionRoute(http.MethodGet, "/api/domains", "domains"),
	sharedRoute(http.MethodGet, "/api/domains/available", "domains", "availableDomains", "查询当前可用公开与私有域名"),
	sessionRoute(http.MethodGet, "/api/domains/{id}", "domains"),
	sessionRoute(http.MethodPatch, "/api/domains/{id}", "domains"),
	sessionRoute(http.MethodPost, "/api/domains/{id}/mx-auto-retry", "domains"),
	sessionRoute(http.MethodPost, "/api/domains/{id}/donate", "domains"),
	sessionRoute(http.MethodPost, "/api/domains/{id}/leave-pool", "domains"),
	sessionRoute(http.MethodDelete, "/api/domains/{id}", "domains"),

	// ===== 开发集成与分享 (registerIntegrationRoutes) =====
	sessionRoute(http.MethodGet, "/api/api-keys", "integrations"),
	sessionRoute(http.MethodGet, "/api/api-keys/resources", "integrations"),
	sessionRoute(http.MethodPost, "/api/api-keys", "integrations"),
	sessionRoute(http.MethodPatch, "/api/api-keys/{id}", "integrations"),
	sessionRoute(http.MethodDelete, "/api/api-keys/{id}", "integrations"),
	sessionRoute(http.MethodPost, "/api/api-keys/{id}/reveal", "integrations"),
	sessionRoute(http.MethodPost, "/api/share-links", "integrations"),
	sessionRoute(http.MethodGet, "/api/share-links", "integrations"),
	sessionRoute(http.MethodPost, "/api/share-links/bulk-create", "integrations"),
	sessionRoute(http.MethodPost, "/api/share-links/bulk-delete", "integrations"),
	sessionRoute(http.MethodPost, "/api/share-links/reveal", "integrations"),
	sessionRoute(http.MethodGet, "/api/share-links/{id}", "integrations"),
	sessionRoute(http.MethodPatch, "/api/share-links/{id}", "integrations"),
	sessionRoute(http.MethodDelete, "/api/share-links/{id}", "integrations"),
	sessionRoute(http.MethodPost, "/api/share-links/{id}/revoke", "integrations"),
	sessionRoute(http.MethodPost, "/api/share-links/{id}/rotate-token", "integrations"),
	sessionRoute(http.MethodPost, "/api/share-links/{id}/rotate-key", "integrations"),
	sessionRoute(http.MethodGet, "/api/share-links/{id}/access-logs", "integrations"),
	sessionRoute(http.MethodGet, "/api/webhooks", "integrations"),
	sessionRoute(http.MethodPost, "/api/webhooks", "integrations"),
	sessionRoute(http.MethodPatch, "/api/webhooks/{id}", "integrations"),
	sessionRoute(http.MethodDelete, "/api/webhooks/{id}", "integrations"),
	sessionRoute(http.MethodPost, "/api/webhooks/{id}/rotate-secret", "integrations"),
	sessionRoute(http.MethodPost, "/api/webhooks/{id}/test", "integrations"),
	sessionRoute(http.MethodGet, "/api/webhooks/{id}/deliveries", "integrations"),
	sessionRoute(http.MethodGet, "/api/extractor-rules", "integrations"),
	sessionRoute(http.MethodPost, "/api/extractor-rules", "integrations"),
	sessionRoute(http.MethodPost, "/api/extractor-rules/preview", "integrations"),
	sessionRoute(http.MethodPatch, "/api/extractor-rules/{id}", "integrations"),
	sessionRoute(http.MethodDelete, "/api/extractor-rules/{id}", "integrations"),
	sessionRoute(http.MethodGet, "/api/messages/{id}/extractions", "integrations"),

	// ===== 通知与公告 (registerCommunicationRoutes) =====
	sessionRoute(http.MethodGet, "/api/notifications", "communication"),
	sessionRoute(http.MethodGet, "/api/notifications/unread-count", "communication"),
	sessionRoute(http.MethodPatch, "/api/notifications/{id}/read", "communication"),
	sessionRoute(http.MethodPost, "/api/notifications/read-all", "communication"),
	sessionRoute(http.MethodGet, "/api/notification-stream", "communication"),
	sessionRoute(http.MethodGet, "/api/announcements", "communication"),
	sessionRoute(http.MethodGet, "/api/announcements/unread-count", "communication"),
	sessionRoute(http.MethodPatch, "/api/announcements/{id}/read", "communication"),
	sessionRoute(http.MethodGet, "/api/announcement-stream", "communication"),

	// ===== 个人账单与钱包 (registerBillingRoutes) =====
	sessionRoute(http.MethodPost, "/api/billing/checkout", "billing"),
	sessionRoute(http.MethodGet, "/api/billing/orders", "billing"),
	sessionRoute(http.MethodGet, "/api/billing/balance", "billing"),
	sessionRoute(http.MethodPost, "/api/billing/manual-claim", "billing"),
	sessionRoute(http.MethodGet, "/api/billing/timeline", "billing"),
	sessionRoute(http.MethodPost, "/api/billing/exchange", "billing"),
	sessionRoute(http.MethodPost, "/api/billing/domain-quote", "billing"),

	// ===== DNS 服务商管理（9 条，AdminDNS + 本人隔离） (registerDNSProviderRoutes) =====
	adminPermRoute(http.MethodGet, "/api/dns-providers", "dns_providers", models.AdminDNS),
	adminPermRoute(http.MethodGet, "/api/dns-providers/{id}", "dns_providers", models.AdminDNS),
	adminPermRoute(http.MethodPost, "/api/dns-providers", "dns_providers", models.AdminDNS),
	adminPermRoute(http.MethodPost, "/api/dns-providers/{id}/validate", "dns_providers", models.AdminDNS),
	adminPermRoute(http.MethodGet, "/api/dns-providers/{id}/zones", "dns_providers", models.AdminDNS),
	adminPermRoute(http.MethodGet, "/api/dns-providers/{id}/records", "dns_providers", models.AdminDNS),
	adminPermRoute(http.MethodPost, "/api/dns-providers/{id}/change-sets", "dns_providers", models.AdminDNS),
	adminPermRoute(http.MethodPost, "/api/dns-change-sets/{id}/apply", "dns_providers", models.AdminDNS),
	adminPermRoute(http.MethodGet, "/api/dns-change-sets", "dns_providers", models.AdminDNS),

	// ===== 管理端：运营概览、域池、渠道供给、号池库存与捐域 (registerAdminDomainRoutes) =====
	adminPermRoute(http.MethodGet, "/api/admin/stats", "admin_domain", models.AdminOverview),
	adminPermRoute(http.MethodGet, "/api/admin/stats/timeseries", "admin_domain", models.AdminOverview),
	adminPermRoute(http.MethodGet, "/api/admin/quota-alerts", "admin_domain", models.AdminOverview),
	adminPermRoute(http.MethodGet, "/api/admin/domain-health", "admin_domain", models.AdminDomains),
	adminPermRoute(http.MethodPost, "/api/admin/domains/{id}/check-mx", "admin_domain", models.AdminDomains),
	adminPermRoute(http.MethodPatch, "/api/admin/domains/{id}", "admin_domain", models.AdminDomains),
	adminRootRoute(http.MethodDelete, "/api/admin/domains/{id}", "admin_domain"),
	adminPermRoute(http.MethodGet, "/api/admin/domain-check-settings", "admin_domain", models.AdminDomains),
	adminPermRoute(http.MethodPatch, "/api/admin/domain-check-settings", "admin_domain", models.AdminDomains),
	adminPermRoute(http.MethodPost, "/api/admin/domain-check-runs", "admin_domain", models.AdminDomains),
	adminPermRoute(http.MethodGet, "/api/admin/domain-check-runs", "admin_domain", models.AdminDomains),
	adminPermRoute(http.MethodGet, "/api/admin/domain-check-runs/{id}", "admin_domain", models.AdminDomains),
	adminPermRoute(http.MethodGet, "/api/admin/site-domains", "admin_domain", models.AdminDomains),
	adminPermRoute(http.MethodPost, "/api/admin/site-domains/{id}/kick", "admin_domain", models.AdminDomains),
	adminPermRoute(http.MethodGet, "/api/admin/mail-planes", "admin_domain", models.AdminSupply),
	adminPermRoute(http.MethodPatch, "/api/admin/mail-planes", "admin_domain", models.AdminSupply),
	adminPermRoute(http.MethodGet, "/api/admin/mail-planes/history", "admin_domain", models.AdminSupply),
	adminPermRoute(http.MethodGet, "/api/admin/mail-planes/history/{version}", "admin_domain", models.AdminSupply),
	adminPermRoute(http.MethodGet, "/api/admin/remote-pools", "admin_domain", models.AdminInventory),
	adminPermRoute(http.MethodPost, "/api/admin/remote-pools", "admin_domain", models.AdminInventory),
	adminPermRoute(http.MethodGet, "/api/admin/remote-inventory", "admin_domain", models.AdminInventory),
	adminPermRoute(http.MethodPost, "/api/admin/remote-inventory", "admin_domain", models.AdminInventory),
	adminPermRoute(http.MethodPost, "/api/admin/remote-inventory/{id}/assign", "admin_domain", models.AdminInventory),
	adminPermRoute(http.MethodPost, "/api/admin/remote-inventory/{id}/return", "admin_domain", models.AdminInventory),
	adminPermRoute(http.MethodPost, "/api/admin/remote-inventory/{id}/revoke", "admin_domain", models.AdminInventory),
	adminPermRoute(http.MethodPost, "/api/admin/remote-inventory/{id}/release", "admin_domain", models.AdminInventory),
	adminPermRoute(http.MethodGet, "/api/admin/remote-inventory/{id}/messages", "admin_domain", models.AdminInventory),
	adminPermRoute(http.MethodDelete, "/api/admin/remote-inventory/{id}/messages/{message_id}", "admin_domain", models.AdminInventory),
	adminPermRoute(http.MethodGet, "/api/admin/donate-rewards/settings", "admin_domain", models.AdminDonations),
	adminPermRoute(http.MethodPut, "/api/admin/donate-rewards/settings", "admin_domain", models.AdminDonations),
	adminPermRoute(http.MethodGet, "/api/admin/donate-rewards/settings/history", "admin_domain", models.AdminDonations),
	adminPermRoute(http.MethodGet, "/api/admin/donate-rewards/settings/history/{version}", "admin_domain", models.AdminDonations),
	adminPermRoute(http.MethodGet, "/api/admin/donate-rewards/ledgers", "admin_domain", models.AdminDonations),
	adminPermRoute(http.MethodPost, "/api/admin/donate-rewards/users/{id}/unblock", "admin_domain", models.AdminDonations),
	adminPermRoute(http.MethodPost, "/api/admin/donate-rewards/unblock-preview", "admin_domain", models.AdminDonations),
	adminPermRoute(http.MethodPost, "/api/admin/donate-rewards/unblock", "admin_domain", models.AdminDonations),

	// ===== 管理端：商业、套餐、订单、资金流水、钱包补偿与兑换码 (registerAdminCommercialRoutes) =====
	adminPermRoute(http.MethodGet, "/api/admin/plans", "admin_commercial", models.AdminPlans),
	adminPermRoute(http.MethodPost, "/api/admin/plans", "admin_commercial", models.AdminPlans),
	adminPermRoute(http.MethodGet, "/api/admin/plans/{id}", "admin_commercial", models.AdminPlans),
	adminPermRoute(http.MethodPatch, "/api/admin/plans/{id}", "admin_commercial", models.AdminPlans),
	adminPermRoute(http.MethodGet, "/api/admin/plans/{id}/history", "admin_commercial", models.AdminPlans),
	adminPermRoute(http.MethodGet, "/api/admin/plans/{id}/history/{version}", "admin_commercial", models.AdminPlans),
	adminPermRoute(http.MethodGet, "/api/admin/orders", "admin_commercial", models.AdminOrders),
	adminPermRoute(http.MethodGet, "/api/admin/orders/{id}", "admin_commercial", models.AdminOrders),
	adminPermRoute(http.MethodPost, "/api/admin/orders/{id}/manual-approve", "admin_commercial", models.AdminOrders),
	adminPermRoute(http.MethodPost, "/api/admin/orders/{id}/manual-reject", "admin_commercial", models.AdminOrders),
	adminPermRoute(http.MethodGet, "/api/admin/transactions", "admin_commercial", models.AdminTransactions),
	adminPermRoute(http.MethodGet, "/api/admin/transactions/{id}", "admin_commercial", models.AdminTransactions),
	adminRootRoute(http.MethodGet, "/api/admin/billing-rules", "admin_commercial"),
	adminRootRoute(http.MethodPatch, "/api/admin/billing-rules", "admin_commercial"),
	adminRootRoute(http.MethodGet, "/api/admin/payment-settings", "admin_commercial"),
	adminRootRoute(http.MethodPatch, "/api/admin/payment-settings", "admin_commercial"),
	adminRootRoute(http.MethodPost, "/api/admin/orders/{id}/compensate", "admin_commercial"),
	adminRootRoute(http.MethodPost, "/api/admin/wallet-operations/{id}/settle", "admin_commercial"),
	adminPermRoute(http.MethodGet, "/api/admin/cdks/plan-options", "admin_commercial", models.AdminCodes),
	adminPermRoute(http.MethodPost, "/api/admin/cdks", "admin_commercial", models.AdminCodes),
	adminPermRoute(http.MethodGet, "/api/admin/cdks", "admin_commercial", models.AdminCodes),
	adminPermRoute(http.MethodPost, "/api/admin/cdks/{id}/void", "admin_commercial", models.AdminCodes),

	// ===== 管理端：用户任免、站点设置、分享/Webhook/审计/公告/工单治理 (registerAdminGovernanceRoutes) =====
	adminPermRoute(http.MethodGet, "/api/admin/users", "admin_governance", models.AdminUsers),
	adminRootRoute(http.MethodPost, "/api/admin/users", "admin_governance"),
	adminRootRoute(http.MethodGet, "/api/admin/users/{id}/api-keys", "admin_governance"),
	adminRootRoute(http.MethodPost, "/api/admin/users/{id}/api-keys/{key_id}/reveal", "admin_governance"),
	adminPermRoute(http.MethodPatch, "/api/admin/users/{id}", "admin_governance", models.AdminUsers),
	adminRootRoute(http.MethodPut, "/api/admin/users/{id}/authorization", "admin_governance"),
	adminRootRoute(http.MethodGet, "/api/admin/users/{id}/entitlements", "admin_governance"),
	adminRootRoute(http.MethodPost, "/api/admin/users/{id}/manual-grants/preview", "admin_governance"),
	adminRootRoute(http.MethodPost, "/api/admin/users/{id}/manual-grants", "admin_governance"),
	adminRootRoute(http.MethodPost, "/api/admin/users/{id}/manual-grants/{grant_id}/revoke-preview", "admin_governance"),
	adminRootRoute(http.MethodPost, "/api/admin/users/{id}/manual-grants/{grant_id}/revoke", "admin_governance"),
	adminRootRoute(http.MethodDelete, "/api/admin/users/{id}", "admin_governance"),
	adminRootRoute(http.MethodGet, "/api/admin/oauth/providers", "admin_governance"),
	adminRootRoute(http.MethodPatch, "/api/admin/oauth/providers/{provider}", "admin_governance"),
	adminRootRoute(http.MethodGet, "/api/admin/registration-settings", "admin_governance"),
	adminRootRoute(http.MethodPatch, "/api/admin/registration-settings", "admin_governance"),
	adminRootRoute(http.MethodPost, "/api/admin/registration-settings/test-email", "admin_governance"),
	adminRootRoute(http.MethodGet, "/api/admin/login-security", "admin_governance"),
	adminRootRoute(http.MethodPatch, "/api/admin/login-security", "admin_governance"),
	adminRootRoute(http.MethodGet, "/api/admin/quota-settings", "admin_governance"),
	adminRootRoute(http.MethodPatch, "/api/admin/quota-settings", "admin_governance"),
	adminRootRoute(http.MethodPost, "/api/admin/site-calendar/confirm", "admin_governance"),
	adminRootRoute(http.MethodGet, "/api/admin/workers/status", "admin_governance"),
	adminPermRoute(http.MethodGet, "/api/admin/share-links", "admin_governance", models.AdminShares),
	adminPermRoute(http.MethodPost, "/api/admin/share-links/{id}/revoke", "admin_governance", models.AdminShares),
	adminPermRoute(http.MethodDelete, "/api/admin/share-links/{id}", "admin_governance", models.AdminShares),
	adminPermRoute(http.MethodGet, "/api/admin/share-links/{id}/access-logs", "admin_governance", models.AdminShares),
	adminPermRoute(http.MethodGet, "/api/admin/webhooks", "admin_governance", models.AdminWebhooks),
	adminPermRoute(http.MethodPost, "/api/admin/webhooks/{id}/disable", "admin_governance", models.AdminWebhooks),
	adminPermRoute(http.MethodDelete, "/api/admin/webhooks/{id}", "admin_governance", models.AdminWebhooks),
	adminPermRoute(http.MethodGet, "/api/admin/webhooks/{id}/deliveries", "admin_governance", models.AdminWebhooks),
	adminPermRoute(http.MethodGet, "/api/admin/audit-logs", "admin_governance", models.AdminAudit),
	adminPermRoute(http.MethodGet, "/api/admin/announcements", "admin_governance", models.AdminAnnouncements),
	adminPermRoute(http.MethodPost, "/api/admin/announcements", "admin_governance", models.AdminAnnouncements),
	adminPermRoute(http.MethodDelete, "/api/admin/announcements/{id}", "admin_governance", models.AdminAnnouncements),
	adminPermRoute(http.MethodGet, "/api/admin/feedback/tickets", "admin_governance", models.AdminFeedback),
	adminPermRoute(http.MethodGet, "/api/admin/feedback/tickets/{id}", "admin_governance", models.AdminFeedback),
	adminPermRoute(http.MethodPost, "/api/admin/feedback/tickets/{id}/replies", "admin_governance", models.AdminFeedback),
	adminPermRoute(http.MethodPost, "/api/admin/feedback/tickets/{id}/close", "admin_governance", models.AdminFeedback),

	// ===== 管理端多业务入口：管理任务中心 A02 (registerTaskCenterRoutes) =====
	adminAnyBusinessRoute(http.MethodGet, "/api/admin/tasks", "admin_tasks"),
	adminAnyBusinessRoute(http.MethodGet, "/api/admin/tasks/{ref}", "admin_tasks"),
	adminAnyBusinessRoute(http.MethodGet, "/api/admin/tasks/stream", "admin_tasks"),

	// ===== 管理端快照导出 (registerExportRoutes，需 exports 权限及源业务模块权限) =====
	adminPermRoute(http.MethodPost, "/api/admin/exports", "admin_exports", models.AdminExports),
	adminPermRoute(http.MethodGet, "/api/admin/exports", "admin_exports", models.AdminExports),
	adminPermRoute(http.MethodGet, "/api/admin/exports/{exportId}", "admin_exports", models.AdminExports),
	adminPermRoute(http.MethodGet, "/api/admin/exports/{exportId}/download", "admin_exports", models.AdminExports),
}

var routeContractIndex = buildRouteContractIndex(routeContracts)

func buildRouteContractIndex(entries []RouteContract) map[routeContractKey]RouteContract {
	index := make(map[routeContractKey]RouteContract, len(entries))
	for _, entry := range entries {
		key := routeContractKey{
			method: strings.ToUpper(strings.TrimSpace(entry.Method)),
			path:   normalizeRoutePath(entry.Path),
		}
		index[key] = entry
	}
	return index
}

// lookupRouteContract 按 HTTP 方法与路径（支持 Gin :id 或规范化 {id}）检索声明式契约。
func lookupRouteContract(method, routePath string) (RouteContract, bool) {
	key := routeContractKey{
		method: strings.ToUpper(strings.TrimSpace(method)),
		path:   normalizeRoutePath(routePath),
	}
	contract, ok := routeContractIndex[key]
	return contract, ok
}

// allRouteContracts 返回声明式路由注册表的只读副本，供双向一致性测试使用。
func allRouteContracts() []RouteContract {
	return append([]RouteContract(nil), routeContracts...)
}
