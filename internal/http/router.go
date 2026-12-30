package httpapi

import (
	"context"
	"io/fs"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"jovemail/internal/auth"
	"jovemail/internal/billing"
	"jovemail/internal/config"
	"jovemail/internal/domain"
	"jovemail/internal/emaildelivery"
	"jovemail/internal/events"
	"jovemail/internal/exportstore"
	"jovemail/internal/frontend"
	"jovemail/internal/jobs"
	"jovemail/internal/localday"
	"jovemail/internal/mailer"
	"jovemail/internal/ratelimit"
	"jovemail/internal/remotesync"

	"github.com/prometheus/client_golang/prometheus/promhttp"
)

type noDirFS struct {
	fs http.FileSystem
}

func (nfs noDirFS) Open(name string) (http.File, error) {
	f, err := nfs.fs.Open(name)
	if err != nil {
		return nil, err
	}
	stat, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	if stat.IsDir() {
		_ = f.Close()
		return nil, os.ErrNotExist
	}
	return f, nil
}

type Handler struct {
	Config     config.Config
	DB         *gorm.DB
	Resolver   domain.Resolver
	DNSChecker domain.DNSChecker
	APIKeys    auth.APIKeyService
	Sessions   auth.SessionService
	// ExportTokens issues one-time session export tokens after password re-verify.
	ExportTokens *auth.ExportTokenStore
	Hub          *events.Hub
	DomainHealth *jobs.DomainHealthJob
	RateLimiter  *ratelimit.Limiter
	AuditLogger  *AuditLogger
	Mailer       mailer.Sender
	EmailWorker  *emaildelivery.Worker
	MailStore    interface {
		StoreEML(messageID string, raw []byte) (string, error)
		Read(key string) ([]byte, error)
		Delete(key string) error
	}
	ExportStore *exportstore.Store
	Secrets     interface {
		Seal(plain string) (string, error)
		Open(payload string) (string, error)
	}
	BillingOpener      *billing.RuntimeOpener
	RemoteRefreshLocks *remotesync.RefreshCoordinator
	// RefreshNotify 在持久刷新作业入队后唤醒后台 RefreshWorker（未注入时由句柄内联执行器兜底）。
	RefreshNotify func()
	// ExportNotify 在持久快照导出任务入队后唤醒后台 ExportWorker（未注入时依赖外部节点或测试驱动）。
	ExportNotify func()
	// 以下三个可选字段供测试覆盖同步/异步分流阈值与单表行数上限，默认零值时使用生产常量。
	ExportSyncMaxRows         int
	ExportMaxRows             int
	ExportXLSXMaxRowsPerSheet int
	Clock                     localday.Clock
	OnCalendarConfirmed       func(*localday.Calendar) error

	siteCalendar         atomic.Pointer[cachedSiteCalendar]
	calendarActivatingMu sync.Mutex
	rateLimiterOnce      sync.Once
	importStartMu        sync.Mutex
	importCancelMu       sync.Mutex
	importCancels        map[uint]context.CancelFunc
	// remoteSyncRunnerHook is an optional same-package test hook to inject
	// provider/runner failures without real network I/O.
	remoteSyncRunnerHook func(*remotesync.Runner)
	// remoteImportSyncFunc 为同包测试钩子，用于覆盖后台导入验活拉信调用。
	remoteImportSyncFunc func(ctx context.Context, connID, ownerID uint) (remotesync.Result, error)

	publicStatsMu       sync.Mutex
	publicStatsCached   gin.H
	publicStatsCachedAt time.Time

	donateUnblockKeyMu   sync.Mutex
	donateUnblockRandKey []byte
	donateUnblockUsedMu  sync.Mutex
	donateUnblockUsed    map[string]time.Time
}

func NewRouter(h *Handler) *gin.Engine {
	if h.RemoteRefreshLocks == nil {
		h.RemoteRefreshLocks = remotesync.NewRefreshCoordinator()
	}
	if h.Config.DevMode {
		gin.SetMode(gin.DebugMode)
	} else {
		gin.SetMode(gin.ReleaseMode)
	}
	router := gin.New()
	router.Use(
		h.requestID(),
		h.httpMetrics(),
		gin.Recovery(),
		h.securityHeaders(),
		h.cors(),
		h.loadSession(),
		h.requireConfirmedSiteCalendar(),
		h.optionalAPIKey(),
		h.requireSameOriginSessionWrite(),
		h.requireConsoleContract(),
	)

	if h.Config.MetricsEnabled {
		router.GET("/metrics", h.perIPRateLimit(0.5, 2), gin.WrapH(promhttp.Handler()))
	}

	router.GET("/robots.txt", h.perIPRateLimit(1, 10), h.robotsTXT)
	router.GET("/sitemap.xml", h.perIPRateLimit(1, 10), h.sitemapXML)

	api := router.Group("/api")
	h.registerPublicRoutes(api)
	h.registerAuthUserRoutes(api)
	h.registerFirstPartyMailRoutes(api)
	h.registerRemoteMailRoutes(api)
	h.registerDomainRoutes(api)
	h.registerIntegrationRoutes(api)
	h.registerCommunicationRoutes(api)
	h.registerTaskCenterRoutes(api)
	billingGroup := h.registerBillingRoutes(api)
	h.registerDNSProviderRoutes(api)

	adminGroup := api.Group("", h.perAPIRateLimit(0.5, 5), h.requireAdminSessionMiddleware())
	h.registerWalletRoutes(billingGroup, adminGroup)
	h.registerAdminDomainRoutes(adminGroup)
	h.registerAdminCommercialRoutes(adminGroup)
	h.registerAdminGovernanceRoutes(adminGroup)
	h.registerExportRoutes(api, adminGroup)

	embeddedFrontend, hasEmbeddedFrontend := frontend.Embedded()
	mountFrontend(router, h.Config.FrontendDist, embeddedFrontend, hasEmbeddedFrontend)
	return router
}

// registerPublicRoutes 注册公开元数据、安装向导、匿名认证、文档、公开分享与外部回调路由。
func (h *Handler) registerPublicRoutes(api *gin.RouterGroup) {
	api.GET("/health", h.perIPRateLimit(2, 5), h.health)
	api.GET("/version", h.perIPRateLimit(0.5, 5), h.versionInfo)
	api.GET("/version/check", h.perIPRateLimit(1.0/12, 2), h.versionCheck)
	api.GET("/auth/login-settings", h.perIPRateLimit(1, 10), h.loginSettings)
	api.GET("/install/status", h.perIPRateLimit(1.0/3, 3), h.installStatus)
	api.POST("/install/dns-check", h.perIPRateLimit(1.0/6, 3), h.installDNSCheck)
	api.POST("/install", h.perIPRateLimit(1.0/3, 3), h.install)
	api.POST("/auth/login", h.perIPRateLimit(1.0/3, 5), h.login)
	api.POST("/auth/passkeys/login/start", h.perIPRateLimit(1.0/3, 5), h.beginPasskeyLogin)
	api.POST("/auth/passkeys/login/finish", h.perIPRateLimit(1.0/3, 5), h.finishPasskeyLogin)
	api.POST("/auth/register/captcha", h.perIPRateLimit(1.0/3, 5), h.registrationCaptcha)
	api.POST("/auth/register", h.perIPRateLimit(1.0/3, 5), h.register)
	api.POST("/auth/register/verify", h.perIPRateLimit(1.0/3, 5), h.verifyRegistration)
	api.GET("/email-deliveries/:id", h.perIPRateLimit(2, 10), h.getEmailDelivery)
	api.GET("/oauth/providers", h.perIPRateLimit(1, 10), h.listOAuthProviders)
	api.GET("/oauth/:provider/login", h.perIPRateLimit(1.0/3, 5), h.oauthRedirect)
	api.GET("/oauth/:provider/callback", h.perIPRateLimit(1, 10), h.oauthCallback)
	api.GET("/brand-icon", h.perIPRateLimit(2, 30), h.brandIcon)
	api.GET("/docs.md", h.perIPRateLimit(0.5, 2), h.apiDocsMarkdown)
	api.GET("/skill.md", h.perIPRateLimit(0.5, 2), h.apiSkillMarkdown)
	api.GET("/openapi.json", h.perIPRateLimit(0.5, 2), h.openAPIJSON)
	api.GET("/openapi.yaml", h.perIPRateLimit(0.5, 2), h.openAPIYAML)
	api.GET("/shared/:token", h.perIPRateLimit(2, 10), h.getSharedLink)
	api.GET("/shared/:token/messages", h.perIPRateLimit(2, 10), h.listSharedMailboxMessages)
	api.GET("/shared/:token/messages/:message_id", h.perIPRateLimit(2, 10), h.getSharedMailboxMessage)
	api.GET("/plans", h.perIPRateLimit(1, 10), h.listPublicPlans)
	api.GET("/public-stats", h.perIPRateLimit(1.0/3, 3), h.publicStats)
	// 支付网关回调：匿名可达（网关无会话/API Key），鉴权靠 epay 协议验签。
	// 全局中间件链对无 cookie、无 X-API-Key 的请求全部直通，requireSameOriginSessionWrite
	// 与 requireConsoleContract 均不约束外部协议回调，因此可直接服务服务器间回调。
	api.GET("/callbacks/payments/epay", h.perIPRateLimit(2, 10), h.epayPaymentCallback)
}

// registerAuthUserRoutes 注册个人会话、身份设置、工作台统计、CDK、工单与捐域个人路由。
func (h *Handler) registerAuthUserRoutes(api *gin.RouterGroup) {
	h.registerIdentityRoutes(api)
	authAPI := api.Group("", h.perAPIRateLimit(2, 10))
	authAPI.POST("/auth/logout", h.logout)
	authAPI.GET("/auth/me", h.me)
	authAPI.PATCH("/user/profile", h.patchUserProfile)
	authAPI.GET("/user/onboarding", h.getUserOnboarding)
	authAPI.PATCH("/user/onboarding", h.patchUserOnboarding)
	authAPI.GET("/user/oauth-identities", h.listUserOAuthIdentities)
	authAPI.DELETE("/user/oauth-identities/:provider", h.unbindUserOAuthIdentity)
	authAPI.GET("/user/passkeys", h.listUserPasskeys)
	authAPI.POST("/user/passkeys/register/start", h.beginPasskeyRegistration)
	authAPI.POST("/user/passkeys/register/finish", h.finishPasskeyRegistration)
	authAPI.DELETE("/user/passkeys/:id", h.deleteUserPasskey)
	authAPI.GET("/stats", h.stats)
	authAPI.GET("/stats/timeseries", h.statsTimeseries)
	authAPI.GET("/emails/recent", h.listRecentEmails)
	authAPI.GET("/quota/usage", h.quotaUsage)
	authAPI.GET("/mail-planes", h.getMailPlanes)
	authAPI.GET("/advanced-catalog", h.getAdvancedCatalog)
	authAPI.POST("/advanced-catalog/purchase", h.purchaseAdvancedCatalog)
	authAPI.POST("/cdk/redeem", h.redeemCDK)
	authAPI.GET("/cdk/redemptions", h.listCDKRedemptions)
	authAPI.GET("/feedback/tickets", h.listFeedbackTickets)
	authAPI.POST("/feedback/tickets", h.createFeedbackTicket)
	authAPI.GET("/feedback/tickets/:id", h.getFeedbackTicket)
	authAPI.POST("/feedback/tickets/:id/replies", h.replyFeedbackTicket)
	authAPI.GET("/donate-rewards/me", h.donateRewardsMe)
	authAPI.POST("/donate-rewards/draws", h.donateRewardDraw)
	authAPI.GET("/app/donations", h.listMyDonations)
}

// registerFirstPartyMailRoutes 注册第一方本地域名邮箱、收件箱、事件流与批量核对路由。
func (h *Handler) registerFirstPartyMailRoutes(api *gin.RouterGroup) {
	h.registerBatchRoutes(api)
	mailGroup := api.Group("", h.perAPIRateLimit(2, 20))
	mailGroup.GET("/emails", h.listEmails)
	mailGroup.GET("/emails/next", h.nextEmail)
	mailGroup.GET("/email/:id", h.getEmail)
	mailGroup.GET("/email/:id/raw", h.downloadEmailRaw)
	mailGroup.GET("/email/:id/attachments/:attachment_id", h.downloadEmailAttachment)
	mailGroup.PATCH("/email/:id/read", h.markEmailRead)
	mailGroup.DELETE("/email/:id", h.deleteEmail)
	mailGroup.DELETE("/emails/clear", h.clearEmails)
	mailGroup.POST("/domain-catalog/purchase", h.purchaseDomainCatalog)
	mailGroup.GET("/mailboxes", h.listMailboxes)
	mailGroup.GET("/mailboxes/stats", h.mailboxStats)
	mailGroup.DELETE("/mailboxes/:id", h.deleteMailbox)
	api.GET("/inbox-stream", h.perAPIRateLimit(1.0/6, 3), h.inboxStream)
	api.POST("/generate-email", h.perAPIRateLimit(1, 10), h.generateEmail)
}

// registerRemoteMailRoutes 注册远程外部邮箱平面（自动化取信与控制台连接管理，与第一方彻底隔离）。
func (h *Handler) registerRemoteMailRoutes(api *gin.RouterGroup) {
	// 远程取信自动化面（API Key 或会话）；仅按地址/本地别名解析，严禁走第一方 authorizeInbox。
	remoteFetchGroup := api.Group("", h.perAPIRateLimit(2, 20))
	remoteFetchGroup.GET("/remote-mail", h.listRemoteMail)
	remoteFetchGroup.GET("/remote-mail/next", h.nextRemoteMail)
	remoteFetchGroup.GET("/remote-mail/accounts", h.listRemoteMailAccounts)
	remoteFetchGroup.GET("/remote-mail/messages/:message_id", h.getRemoteMailMessage)

	// 远程连接控制台管理面（仅本人会话，管理调用须携带 family=gmail|outlook）。
	remoteMgmtGroup := api.Group("", h.perAPIRateLimit(0.5, 5))
	remoteMgmtGroup.GET("/remote-connections", h.listRemoteConnections)
	remoteMgmtGroup.POST("/remote-connections", h.createRemoteConnection)
	remoteMgmtGroup.POST("/remote-connections/batch", h.batchImportRemoteConnections)
	remoteMgmtGroup.POST("/remote-connections/bulk-sync", h.bulkSyncRemoteConnections)
	remoteMgmtGroup.POST("/remote-connections/bulk-delete", h.bulkDeleteRemoteConnections)
	remoteMgmtGroup.POST("/remote-connections/bulk-meta", h.bulkPatchRemoteConnectionMeta)
	remoteMgmtGroup.POST("/remote-connections/export/verify", h.verifyRemoteExportPassword)
	remoteMgmtGroup.POST("/remote-connections/export-selected", h.exportSelectedRemoteConnections)
	remoteMgmtGroup.POST("/remote-connections/import-jobs", h.createRemoteImportJob)
	remoteMgmtGroup.GET("/remote-connections/import-jobs", h.listRemoteImportJobs)
	remoteMgmtGroup.GET("/remote-connections/import-jobs/:id", h.getRemoteImportJob)
	remoteMgmtGroup.POST("/remote-connections/import-jobs/:id/stop", h.stopRemoteImportJob)
	remoteMgmtGroup.GET("/remote-connections/import-jobs/:id/stream", h.streamRemoteImportJob)
	remoteMgmtGroup.GET("/remote-connections/import-logs", h.listRemoteImportLogs)
	remoteMgmtGroup.POST("/remote-connections/refresh-jobs", h.createRemoteRefreshJob)
	remoteMgmtGroup.GET("/remote-connections/refresh-jobs", h.listRemoteRefreshJobs)
	remoteMgmtGroup.GET("/remote-connections/refresh-jobs/:id", h.getRemoteRefreshJob)
	remoteMgmtGroup.POST("/remote-connections/refresh-jobs/:id/stop", h.stopRemoteRefreshJob)
	remoteMgmtGroup.GET("/remote-connections/refresh-jobs/:id/stream", h.streamRemoteRefreshJob)
	remoteMgmtGroup.GET("/remote-connections/refresh-logs", h.listRemoteRefreshLogs)
	remoteMgmtGroup.POST("/app/external-accounts/refresh-preview", h.previewExternalAccountsRefresh)
	remoteMgmtGroup.PATCH("/remote-connections/:id", h.patchRemoteConnectionMeta)
	remoteMgmtGroup.DELETE("/remote-connections/:id", h.deleteRemoteConnection)
	remoteMgmtGroup.POST("/remote-connections/:id/sync", h.syncRemoteConnection)
	remoteMgmtGroup.POST("/remote-connections/:id/pull-all", h.pullAllRemoteMessages)
	remoteMgmtGroup.GET("/remote-connections/:id/messages", h.listRemoteMessages)
	remoteMgmtGroup.POST("/remote-connections/:id/messages/bulk-read", h.bulkMarkRemoteMessagesRead)
	remoteMgmtGroup.GET("/remote-connections/:id/live-messages", h.listRemoteLiveMessages)
	remoteMgmtGroup.GET("/remote-connections/:id/live-messages/:provider_message_id/attachments", h.listRemoteLiveAttachments)
	remoteMgmtGroup.GET("/remote-connections/:id/live-messages/:provider_message_id/attachments/:attachment_id", h.downloadRemoteLiveAttachment)
	remoteMgmtGroup.GET("/remote-connections/:id/live-messages/:provider_message_id/raw", h.downloadRemoteLiveMIME)
	remoteMgmtGroup.POST("/remote-connections/:id/live-messages/:provider_message_id/read", h.markRemoteLiveMessageRead)
	remoteMgmtGroup.GET("/remote-connections/:id/messages/:message_id", h.getRemoteMessage)
	remoteMgmtGroup.POST("/remote-connections/:id/messages/:message_id/read", h.markRemoteMessageRead)
	remoteMgmtGroup.DELETE("/remote-connections/:id/messages/:message_id", h.deleteRemoteMessage)
	remoteMgmtGroup.GET("/remote-connections/:id/messages/:message_id/raw", h.downloadRemoteMessageRaw)
	remoteMgmtGroup.GET("/remote-connections/:id/messages/:message_id/attachments/:attachment_id", h.downloadRemoteMessageAttachment)
	remoteMgmtGroup.GET("/remote-connections/:id/messages/:message_id/attachments/download-all", h.downloadRemoteMessageAttachmentsZip)
	remoteMgmtGroup.GET("/remote-connections/:id/aliases", h.listRemoteAliases)
	remoteMgmtGroup.PUT("/remote-connections/:id/aliases", h.replaceRemoteAliases)
	remoteMgmtGroup.POST("/remote-connections/:id/credentials", h.updateRemoteCredentials)
	remoteMgmtGroup.GET("/remote-connection-groups", h.listRemoteGroups)
	remoteMgmtGroup.POST("/remote-connection-groups", h.createRemoteGroup)
	remoteMgmtGroup.PATCH("/remote-connection-groups/:id", h.patchRemoteGroup)
	remoteMgmtGroup.DELETE("/remote-connection-groups/:id", h.deleteRemoteGroup)
	remoteMgmtGroup.GET("/remote-connection-tags", h.listRemoteTags)
	remoteMgmtGroup.POST("/remote-connection-tags", h.createRemoteTag)
	remoteMgmtGroup.DELETE("/remote-connection-tags/:id", h.deleteRemoteTag)
}

// registerDomainRoutes 注册个人域名申请、MX 检查与捐域路由。
func (h *Handler) registerDomainRoutes(api *gin.RouterGroup) {
	domainGroup := api.Group("", h.perAPIRateLimit(0.5, 5))
	domainGroup.POST("/domains/request", h.requestDomain)
	domainGroup.POST("/domains/batch-request", h.batchRequestDomain)
	domainGroup.POST("/domains/check-mx", h.perAPIRateLimit(1.0/6, 2), h.checkMX)
	domainGroup.GET("/domains", h.listDomains)
	domainGroup.GET("/domains/available", h.availableDomains)
	domainGroup.GET("/domains/:id", h.getDomain)
	domainGroup.PATCH("/domains/:id", h.patchDomain)
	domainGroup.POST("/domains/:id/mx-auto-retry", h.setDomainMXAutoRetry)
	domainGroup.POST("/domains/:id/donate", h.donateDomain)
	domainGroup.POST("/domains/:id/leave-pool", h.leavePoolDomain)
	domainGroup.DELETE("/domains/:id", h.deleteDomain)
}

// registerIntegrationRoutes 注册 API Key、分享链接、Webhook 与抽取规则路由。
func (h *Handler) registerIntegrationRoutes(api *gin.RouterGroup) {
	apiKeyGroup := api.Group("", h.perAPIRateLimit(0.5, 5))
	apiKeyGroup.GET("/api-keys", h.listAPIKeys)
	apiKeyGroup.GET("/api-keys/resources", h.listAPIKeyResources)
	apiKeyGroup.POST("/api-keys", h.createAPIKey)
	apiKeyGroup.PATCH("/api-keys/:id", h.patchAPIKey)
	apiKeyGroup.DELETE("/api-keys/:id", h.deleteAPIKey)
	apiKeyGroup.POST("/api-keys/:id/reveal", h.revealAPIKey)

	shareLinkGroup := api.Group("", h.perAPIRateLimit(0.5, 5))
	shareLinkGroup.POST("/share-links", h.createShareLink)
	shareLinkGroup.GET("/share-links", h.listShareLinks)
	shareLinkGroup.POST("/share-links/bulk-create", h.bulkCreateShareLinks)
	shareLinkGroup.POST("/share-links/bulk-delete", h.bulkDeleteShareLinks)
	shareLinkGroup.POST("/share-links/reveal", h.revealShareLinks)
	shareLinkGroup.GET("/share-links/:id", h.getShareLink)
	shareLinkGroup.PATCH("/share-links/:id", h.patchShareLink)
	shareLinkGroup.DELETE("/share-links/:id", h.deleteShareLink)
	shareLinkGroup.POST("/share-links/:id/revoke", h.revokeShareLink)
	shareLinkGroup.POST("/share-links/:id/rotate-token", h.rotateShareLinkToken)
	shareLinkGroup.POST("/share-links/:id/rotate-key", h.rotateShareLinkKey)
	shareLinkGroup.GET("/share-links/:id/access-logs", h.listShareLinkAccessLogs)

	webhookGroup := api.Group("", h.perAPIRateLimit(0.5, 5))
	webhookGroup.GET("/webhooks", h.listWebhooks)
	webhookGroup.POST("/webhooks", h.createWebhook)
	webhookGroup.PATCH("/webhooks/:id", h.patchWebhook)
	webhookGroup.DELETE("/webhooks/:id", h.deleteWebhook)
	webhookGroup.POST("/webhooks/:id/rotate-secret", h.rotateWebhookSecret)
	webhookGroup.POST("/webhooks/:id/test", h.testWebhook)
	webhookGroup.GET("/webhooks/:id/deliveries", h.listWebhookDeliveries)

	extGroup := api.Group("", h.perAPIRateLimit(0.5, 5))
	extGroup.GET("/extractor-rules", h.listExtractorRules)
	extGroup.POST("/extractor-rules", h.createExtractorRule)
	extGroup.POST("/extractor-rules/preview", h.previewExtractorRule)
	extGroup.PATCH("/extractor-rules/:id", h.patchExtractorRule)
	extGroup.DELETE("/extractor-rules/:id", h.deleteExtractorRule)
	extGroup.GET("/messages/:id/extractions", h.listMessageExtractions)
}

// registerCommunicationRoutes 注册个人通知、公告及实时事件流路由。
func (h *Handler) registerCommunicationRoutes(api *gin.RouterGroup) {
	notificationGroup := api.Group("", h.perAPIRateLimit(0.5, 5))
	notificationGroup.GET("/notifications", h.listNotifications)
	notificationGroup.GET("/notifications/unread-count", h.unreadNotificationCount)
	notificationGroup.PATCH("/notifications/:id/read", h.markNotificationRead)
	notificationGroup.POST("/notifications/read-all", h.markAllNotificationsRead)
	api.GET("/notification-stream", h.perAPIRateLimit(1.0/6, 3), h.notificationStream)

	announcementGroup := api.Group("", h.perAPIRateLimit(0.5, 5))
	announcementGroup.GET("/announcements", h.listAnnouncements)
	announcementGroup.GET("/announcements/unread-count", h.unreadAnnouncementCount)
	announcementGroup.PATCH("/announcements/:id/read", h.markAnnouncementRead)
	api.GET("/announcement-stream", h.perAPIRateLimit(1.0/6, 3), h.announcementStream)
}

// registerTaskCenterRoutes 注册个人任务中心（W02）与管理端多业务任务中心（A02）路由，两端严格隔离。
func (h *Handler) registerTaskCenterRoutes(api *gin.RouterGroup) {
	appTasksGroup := api.Group("", h.perAPIRateLimit(2, 10))
	appTasksGroup.GET("/app/tasks", h.listAppTasks)
	appTasksGroup.GET("/app/tasks/:ref", h.getAppTask)
	api.GET("/app/tasks/stream", h.perAPIRateLimit(1.0/6, 3), h.streamAppTasks)

	adminAnyBusinessGroup := api.Group("", h.perAPIRateLimit(0.5, 5), h.requireAdminAnyBusinessPermMiddleware())
	adminAnyBusinessGroup.GET("/admin/tasks", h.listAdminTasks)
	adminAnyBusinessGroup.GET("/admin/tasks/:ref", h.getAdminTask)

	adminAnyBusinessStreamGroup := api.Group("", h.perAPIRateLimit(1.0/6, 3), h.requireAdminAnyBusinessPermMiddleware())
	adminAnyBusinessStreamGroup.GET("/admin/tasks/stream", h.streamAdminTasks)
}

// registerExportRoutes 注册个人端与管理端统一快照导出路由（两面严格独立，不接自绑外部邮箱导出）。
func (h *Handler) registerExportRoutes(api, adminGroup *gin.RouterGroup) {
	appExportsGroup := api.Group("", h.perAPIRateLimit(2, 10))
	appExportsGroup.POST("/app/exports", h.createAppExport)
	appExportsGroup.GET("/app/exports", h.listAppExports)
	appExportsGroup.GET("/app/exports/:exportId", h.getAppExport)
	appExportsGroup.GET("/app/exports/:exportId/download", h.downloadAppExport)

	adminGroup.POST("/admin/exports", h.createAdminExport)
	adminGroup.GET("/admin/exports", h.listAdminExports)
	adminGroup.GET("/admin/exports/:exportId", h.getAdminExport)
	adminGroup.GET("/admin/exports/:exportId/download", h.downloadAdminExport)
}

// registerBillingRoutes 注册个人订单、余额、人工认领与账单时间线路由。
func (h *Handler) registerBillingRoutes(api *gin.RouterGroup) *gin.RouterGroup {
	billingGroup := api.Group("", h.perAPIRateLimit(0.5, 5))
	billingGroup.POST("/billing/checkout", h.createBillingCheckout)
	billingGroup.GET("/billing/orders", h.listBillingOrders)
	billingGroup.GET("/billing/balance", h.getBillingBalance)
	billingGroup.POST("/billing/manual-claim", h.createManualClaim)
	// 统一账单流水支持搜索、筛选与分页交互，采用与 authAPI 列表读接口一致的限流额度避免正常操作触发 429。
	api.GET("/billing/timeline", h.perAPIRateLimit(2, 10), h.getBillingTimeline)
	return billingGroup
}

// registerDNSProviderRoutes 注册需 dns 管理权限且按本人隔离的 DNS 服务商管理路由。
func (h *Handler) registerDNSProviderRoutes(api *gin.RouterGroup) {
	dnsGroup := api.Group("", h.perAPIRateLimit(0.5, 5), h.requireAdminSessionMiddleware())
	dnsGroup.GET("/dns-providers", h.listDNSProviders)
	dnsGroup.GET("/dns-providers/:id", h.getDNSProvider)
	dnsGroup.POST("/dns-providers", h.createDNSProvider)
	dnsGroup.POST("/dns-providers/:id/validate", h.validateDNSProvider)
	dnsGroup.GET("/dns-providers/:id/zones", h.listDNSProviderZones)
	dnsGroup.GET("/dns-providers/:id/records", h.listDNSProviderRecords)
	dnsGroup.POST("/dns-providers/:id/change-sets", h.createDNSChangeSet)
	dnsGroup.POST("/dns-change-sets/:id/apply", h.applyDNSChangeSet)
	dnsGroup.GET("/dns-change-sets", h.listDNSChangeSets)
}

// registerAdminDomainRoutes 注册后台运营概览、域池与巡检、供给开关、号池库存及捐域管理路由。
func (h *Handler) registerAdminDomainRoutes(adminGroup *gin.RouterGroup) {
	adminGroup.GET("/admin/stats", h.adminStats)
	adminGroup.GET("/admin/stats/timeseries", h.adminStatsTimeseries)
	adminGroup.GET("/admin/quota-alerts", h.adminQuotaAlerts)
	adminGroup.GET("/admin/domain-health", h.adminDomainHealth)
	adminGroup.POST("/admin/domains/:id/check-mx", h.adminCheckDomainMX)
	adminGroup.PATCH("/admin/domains/:id", h.patchAdminDomain)
	adminGroup.DELETE("/admin/domains/:id", h.deleteAdminDomain)
	adminGroup.GET("/admin/domain-check-settings", h.adminDomainCheckSettings)
	adminGroup.PATCH("/admin/domain-check-settings", h.patchAdminDomainCheckSettings)
	adminGroup.POST("/admin/domain-check-runs", h.createAdminDomainCheckRun)
	adminGroup.GET("/admin/domain-check-runs", h.listAdminDomainCheckRuns)
	adminGroup.GET("/admin/domain-check-runs/:id", h.getAdminDomainCheckRun)
	adminGroup.GET("/admin/site-domains", h.listAdminSiteDomains)
	adminGroup.POST("/admin/site-domains/:id/kick", h.kickAdminSiteDomain)
	adminGroup.GET("/admin/mail-planes", h.getAdminMailPlanes)
	adminGroup.PATCH("/admin/mail-planes", h.patchAdminMailPlanes)
	adminGroup.GET("/admin/mail-planes/history", h.listAdminMailPlanesHistory)
	adminGroup.GET("/admin/mail-planes/history/:version", h.getAdminMailPlanesHistoryVersion)
	adminGroup.GET("/admin/remote-pools", h.listAdminRemotePools)
	adminGroup.POST("/admin/remote-pools", h.createAdminRemotePool)
	adminGroup.GET("/admin/remote-inventory", h.listAdminRemoteInventory)
	adminGroup.POST("/admin/remote-inventory", h.importAdminRemoteInventory)
	adminGroup.POST("/admin/remote-inventory/:id/assign", h.assignAdminRemoteInventory)
	adminGroup.POST("/admin/remote-inventory/:id/return", h.returnAdminRemoteInventory)
	adminGroup.POST("/admin/remote-inventory/:id/revoke", h.revokeAdminRemoteInventory)
	adminGroup.POST("/admin/remote-inventory/:id/release", h.releaseAdminRemoteInventory)
	adminGroup.GET("/admin/remote-inventory/:id/messages", h.listAdminRemoteInventoryMessages)
	adminGroup.DELETE("/admin/remote-inventory/:id/messages/:message_id", h.deleteAdminRemoteInventoryMessage)
	adminGroup.GET("/admin/donate-rewards/settings", h.getAdminDonateRewardSettings)
	adminGroup.PUT("/admin/donate-rewards/settings", h.putAdminDonateRewardSettings)
	adminGroup.GET("/admin/donate-rewards/settings/history", h.listAdminDonateRewardSettingsHistory)
	adminGroup.GET("/admin/donate-rewards/settings/history/:version", h.getAdminDonateRewardSettingsHistoryVersion)
	adminGroup.GET("/admin/donate-rewards/ledgers", h.listAdminDonateLedgers)
	adminGroup.POST("/admin/donate-rewards/users/:id/unblock", h.unblockDonateUser)
	adminGroup.POST("/admin/donate-rewards/unblock-preview", h.previewAdminDonateUnblock)
	adminGroup.POST("/admin/donate-rewards/unblock", h.executeAdminDonateUnblock)
}

// registerAdminCommercialRoutes 注册后台套餐目录、订单审核、资金流水、计费与支付配置及兑换码路由。
func (h *Handler) registerAdminCommercialRoutes(adminGroup *gin.RouterGroup) {
	adminGroup.GET("/admin/plans", h.adminListPlans)
	adminGroup.POST("/admin/plans", h.adminCreatePlan)
	adminGroup.GET("/admin/plans/:id", h.adminGetPlan)
	adminGroup.PATCH("/admin/plans/:id", h.adminPatchPlan)
	adminGroup.GET("/admin/plans/:id/history", h.listAdminPlanHistory)
	adminGroup.GET("/admin/plans/:id/history/:version", h.getAdminPlanHistoryVersion)
	adminGroup.GET("/admin/orders", h.adminListOrders)
	adminGroup.GET("/admin/orders/:id", h.adminGetOrder)
	adminGroup.POST("/admin/orders/:id/manual-approve", h.adminApproveOrderManually)
	adminGroup.GET("/admin/transactions", h.adminListTransactions)
	adminGroup.GET("/admin/transactions/:id", h.adminGetTransaction)
	adminGroup.GET("/admin/billing-rules", h.adminBillingRules)
	adminGroup.PATCH("/admin/billing-rules", h.adminPatchBillingRules)
	adminGroup.GET("/admin/payment-settings", h.adminPaymentSettings)
	adminGroup.PATCH("/admin/payment-settings", h.adminPatchPaymentSettings)
	adminGroup.GET("/admin/cdks/plan-options", h.listAdminCDKPlanOptions)
	adminGroup.POST("/admin/cdks", h.createAdminCDKs)
	adminGroup.GET("/admin/cdks", h.listAdminCDKs)
	adminGroup.POST("/admin/cdks/:id/void", h.voidAdminCDK)
}

// registerAdminGovernanceRoutes 注册后台账号管理与授权任免、站点设置、治理与工单路由。
func (h *Handler) registerAdminGovernanceRoutes(adminGroup *gin.RouterGroup) {
	adminGroup.GET("/admin/users", h.listUsers)
	adminGroup.POST("/admin/users", h.createUser)
	adminGroup.GET("/admin/users/:id/api-keys", h.listUserAPIKeys)
	adminGroup.POST("/admin/users/:id/api-keys/:key_id/reveal", h.revealUserAPIKey)
	adminGroup.PATCH("/admin/users/:id", h.patchUser)
	adminGroup.PUT("/admin/users/:id/authorization", h.putUserAuthorization)
	adminGroup.GET("/admin/users/:id/entitlements", h.getAdminUserEntitlements)
	adminGroup.POST("/admin/users/:id/manual-grants/preview", h.previewAdminUserManualGrant)
	adminGroup.POST("/admin/users/:id/manual-grants", h.createAdminUserManualGrant)
	adminGroup.POST("/admin/users/:id/manual-grants/:grant_id/revoke-preview", h.previewAdminUserManualGrantRevoke)
	adminGroup.POST("/admin/users/:id/manual-grants/:grant_id/revoke", h.revokeAdminUserManualGrant)
	adminGroup.DELETE("/admin/users/:id", h.deleteUser)
	adminGroup.GET("/admin/oauth/providers", h.adminListOAuthProviders)
	adminGroup.PATCH("/admin/oauth/providers/:provider", h.adminUpdateOAuthProvider)
	adminGroup.GET("/admin/registration-settings", h.adminRegistrationSettings)
	adminGroup.PATCH("/admin/registration-settings", h.adminPatchRegistrationSettings)
	adminGroup.POST("/admin/registration-settings/test-email", h.adminTestRegistrationSettingsEmail)
	adminGroup.GET("/admin/login-security", h.adminLoginSecurity)
	adminGroup.PATCH("/admin/login-security", h.adminPatchLoginSecurity)
	adminGroup.POST("/admin/site-calendar/confirm", h.confirmAdminSiteCalendar)
	adminGroup.GET("/admin/quota-settings", h.adminQuotaSettings)
	adminGroup.PATCH("/admin/quota-settings", h.patchAdminQuotaSettings)
	adminGroup.GET("/admin/workers/status", h.getAdminWorkerStatus)
	adminGroup.GET("/admin/share-links", h.listAdminShareLinks)
	adminGroup.POST("/admin/share-links/:id/revoke", h.revokeAdminShareLink)
	adminGroup.DELETE("/admin/share-links/:id", h.deleteAdminShareLink)
	adminGroup.GET("/admin/share-links/:id/access-logs", h.listAdminShareLinkAccessLogs)
	adminGroup.GET("/admin/webhooks", h.listAdminWebhooks)
	adminGroup.POST("/admin/webhooks/:id/disable", h.disableAdminWebhook)
	adminGroup.DELETE("/admin/webhooks/:id", h.deleteAdminWebhook)
	adminGroup.GET("/admin/webhooks/:id/deliveries", h.listAdminWebhookDeliveries)
	adminGroup.GET("/admin/audit-logs", h.adminAuditLogs)
	adminGroup.GET("/admin/announcements", h.adminListAnnouncements)
	adminGroup.POST("/admin/announcements", h.adminCreateAnnouncement)
	adminGroup.DELETE("/admin/announcements/:id", h.adminDeleteAnnouncement)
	adminGroup.GET("/admin/feedback/tickets", h.listAdminFeedbackTickets)
	adminGroup.GET("/admin/feedback/tickets/:id", h.getAdminFeedbackTicket)
	adminGroup.POST("/admin/feedback/tickets/:id/replies", h.replyAdminFeedbackTicket)
	adminGroup.POST("/admin/feedback/tickets/:id/close", h.closeAdminFeedbackTicket)
}

func mountFrontend(router *gin.Engine, dist string, embedded fs.FS, hasEmbedded bool) {
	if mountFrontendDir(router, dist) {
		return
	}
	if hasEmbedded && mountFrontendFS(router, embedded) {
		return
	}
	router.NoRoute(func(c *gin.Context) {
		c.JSON(http.StatusNotFound, envelope{Success: false, Data: nil, Error: "not found", Usage: usage(c)})
	})
}

func mountFrontendDir(router *gin.Engine, dist string) bool {
	index := filepath.Join(dist, "index.html")
	if _, err := os.Stat(index); err != nil {
		return false
	}
	assets := filepath.Join(dist, "assets")
	if _, err := os.Stat(assets); err == nil {
		router.StaticFS("/assets", noDirFS{http.Dir(assets)})
	}
	router.NoRoute(func(c *gin.Context) {
		if strings.HasPrefix(c.Request.URL.Path, "/api/") {
			apiRouteNotFound(c)
			return
		}
		if strings.HasPrefix(c.Request.URL.Path, "/assets/") {
			c.Status(http.StatusNotFound)
			return
		}
		requestPath := strings.TrimPrefix(c.Request.URL.Path, "/")
		if requestPath != "" {
			relativePath := filepath.Clean(requestPath)
			if filepath.IsLocal(relativePath) {
				staticFile := filepath.Join(dist, relativePath)
				if info, err := os.Stat(staticFile); err == nil && !info.IsDir() {
					c.File(staticFile)
					return
				}
			}
		}
		c.File(index)
	})
	return true
}

func mountFrontendFS(router *gin.Engine, embedded fs.FS) bool {
	if _, err := fs.Stat(embedded, "index.html"); err != nil {
		return false
	}
	if _, err := fs.Stat(embedded, "assets"); err == nil {
		if assets, subErr := fs.Sub(embedded, "assets"); subErr == nil {
			router.StaticFS("/assets", noDirFS{http.FS(assets)})
		}
	}
	frontendFiles := noDirFS{http.FS(embedded)}
	router.NoRoute(func(c *gin.Context) {
		if strings.HasPrefix(c.Request.URL.Path, "/api/") {
			apiRouteNotFound(c)
			return
		}
		if strings.HasPrefix(c.Request.URL.Path, "/assets/") {
			c.Status(http.StatusNotFound)
			return
		}
		requestPath := strings.TrimPrefix(c.Request.URL.Path, "/")
		if requestPath != "" {
			relativePath := path.Clean(requestPath)
			if fs.ValidPath(relativePath) {
				if info, err := fs.Stat(embedded, relativePath); err == nil && !info.IsDir() {
					serveFrontendFSFile(c, frontendFiles, relativePath)
					return
				}
			}
		}
		serveFrontendFSFile(c, frontendFiles, "index.html")
	})
	return true
}

func apiRouteNotFound(c *gin.Context) {
	c.JSON(http.StatusNotFound, envelope{Success: false, Data: nil, Error: "api route not found", Usage: usage(c)})
}

func serveFrontendFSFile(c *gin.Context, fileSystem http.FileSystem, name string) {
	file, err := fileSystem.Open(name)
	if err != nil {
		c.Status(http.StatusNotFound)
		return
	}
	defer func() { _ = file.Close() }()

	info, err := file.Stat()
	if err != nil || info.IsDir() {
		c.Status(http.StatusNotFound)
		return
	}
	http.ServeContent(c.Writer, c.Request, path.Base(name), info.ModTime(), file)
}
