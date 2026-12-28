package apispec

import (
	"encoding/json"
	"net/http"
	"sort"
	"strings"

	"jovemail/internal/models"
)

const (
	// ConsoleContractHeader 是控制台内部请求携带的版本握手请求头。
	ConsoleContractHeader = "X-Console-Contract"
	// ConsoleContractVersion 是当前前后端配套控制台契约版本号。
	ConsoleContractVersion = "2026.1"
	// ErrorCodeClientVersionMismatch 表示客户端控制台版本与服务端不匹配。
	ErrorCodeClientVersionMismatch = "CLIENT_VERSION_MISMATCH"
	// ErrorCodeVersionConflict 表示业务配置或授权修订号并发冲突。
	ErrorCodeVersionConflict = "VERSION_CONFLICT"
)

const (
	TagConsoleSession = "控制台本人会话"
	TagConsoleAdmin   = "控制台管理接口"
	TagConsoleDNS     = "控制台 DNS 管理"
)

// AdminPermissionMeta 描述单个管理权限键的前后端共享元数据。
type AdminPermissionMeta struct {
	Key      string `json:"key"`
	Business bool   `json:"business"`
	LabelZH  string `json:"label_zh"`
	LabelEN  string `json:"label_en"`
}

// ConsoleContractMeta 是内部契约快照顶层的扩展元数据。
type ConsoleContractMeta struct {
	Version          string                `json:"version"`
	Header           string                `json:"header"`
	MismatchCode     string                `json:"mismatch_code"`
	AdminPermissions []AdminPermissionMeta `json:"admin_permissions"`
}

// InternalOpenAPI 是独立于公开 openapi-snapshot.json 的控制台内部 OpenAPI 3.0.3 文档。
type InternalOpenAPI struct {
	OpenAPI              string                      `json:"openapi"`
	Info                 Info                        `json:"info"`
	Servers              []Server                    `json:"servers,omitempty"`
	Tags                 []Tag                       `json:"tags,omitempty"`
	Paths                map[string]InternalPathItem `json:"paths"`
	Components           Components                  `json:"components"`
	XJovemailConsoleMeta ConsoleContractMeta         `json:"x-jovemail-console-contract"`
}

type InternalPathItem map[string]InternalOpenAPIOperation

type InternalOpenAPIOperation struct {
	Tags                   []string                   `json:"tags,omitempty"`
	Summary                string                     `json:"summary,omitempty"`
	Description            string                     `json:"description,omitempty"`
	OperationID            string                     `json:"operationId"`
	Security               []map[string][]string      `json:"security,omitempty"`
	Parameters             []OpenAPIParameter         `json:"parameters,omitempty"`
	RequestBody            *OpenAPIRequestBody        `json:"requestBody,omitempty"`
	Responses              map[string]OpenAPIResponse `json:"responses"`
	XJovemailAuth          string                     `json:"x-jovemail-auth,omitempty"`
	XJovemailAdminScope    string                     `json:"x-jovemail-admin-scope,omitempty"`
	XJovemailContractWrite bool                       `json:"x-jovemail-contract-write"`
	XJovemailDomain        string                     `json:"x-jovemail-domain,omitempty"`
}

// InternalRouteSpec 描述控制台内部契约中的一条路由元数据。
type InternalRouteSpec struct {
	ID                     string
	Method                 string
	Path                   string
	Domain                 string
	Tag                    string
	Summary                string
	Description            string
	AdminScope             string // "" 表示非管理会话，"root" 表示仅站长，其余为 models.Admin* 常量
	RequireConsoleContract bool
	Parameters             []Parameter
	RequestSchema          string
	ResponseSchema         string
	SuccessStatus          int
}

// AdminPermissionCatalog 返回前后端统一的管理权限目录。
func AdminPermissionCatalog() []AdminPermissionMeta {
	return []AdminPermissionMeta{
		{Key: models.AdminOverview, Business: true, LabelZH: "站点概览与额度预警", LabelEN: "Overview and quota alerts"},
		{Key: models.AdminUsers, Business: true, LabelZH: "查看和停用普通账号", LabelEN: "View and suspend regular accounts"},
		{Key: models.AdminDomains, Business: true, LabelZH: "域池管理与巡检", LabelEN: "Domain pool and health checks"},
		{Key: models.AdminDNS, Business: true, LabelZH: "管理本人的 DNS 服务商", LabelEN: "Manage own DNS providers"},
		{Key: models.AdminSupply, Business: true, LabelZH: "邮箱供应开关", LabelEN: "Mail availability"},
		{Key: models.AdminInventory, Business: true, LabelZH: "库存分配和跨租期邮件管理", LabelEN: "Inventory and mail across leases"},
		{Key: models.AdminDonations, Business: true, LabelZH: "捐域奖励与信用", LabelEN: "Donation rewards and credit"},
		{Key: models.AdminPlans, Business: true, LabelZH: "会员套餐", LabelEN: "Membership plans"},
		{Key: models.AdminOrders, Business: true, LabelZH: "订单审核", LabelEN: "Order review"},
		{Key: models.AdminTransactions, Business: true, LabelZH: "查看资金流水", LabelEN: "View financial transactions"},
		{Key: models.AdminCodes, Business: true, LabelZH: "兑换码", LabelEN: "Redemption codes"},
		{Key: models.AdminFeedback, Business: true, LabelZH: "反馈工单", LabelEN: "Support tickets"},
		{Key: models.AdminAnnouncements, Business: true, LabelZH: "公告发布", LabelEN: "Announcements"},
		{Key: models.AdminShares, Business: true, LabelZH: "分享链接治理", LabelEN: "Shared link management"},
		{Key: models.AdminWebhooks, Business: true, LabelZH: "Webhook 治理", LabelEN: "Webhook management"},
		{Key: models.AdminAudit, Business: true, LabelZH: "审计日志", LabelEN: "Audit log"},
		{Key: models.AdminExports, Business: false, LabelZH: "数据导出", LabelEN: "Data exports"},
	}
}

func adminRoute(id, method, routePath, domain, scope, summary string) InternalRouteSpec {
	tag := TagConsoleAdmin
	if scope == models.AdminDNS {
		tag = TagConsoleDNS
	}
	isWrite := method == http.MethodPost || method == http.MethodPut || method == http.MethodPatch || method == http.MethodDelete
	return InternalRouteSpec{
		ID:                     id,
		Method:                 method,
		Path:                   routePath,
		Domain:                 domain,
		Tag:                    tag,
		Summary:                summary,
		AdminScope:             scope,
		RequireConsoleContract: isWrite,
		Parameters:             extractPathParams(routePath),
		ResponseSchema:         "EnvelopeConsoleGeneric",
		SuccessStatus:          http.StatusOK,
	}
}

func extractPathParams(routePath string) []Parameter {
	var params []Parameter
	for _, seg := range strings.Split(routePath, "/") {
		if strings.HasPrefix(seg, "{") && strings.HasSuffix(seg, "}") {
			name := strings.TrimSuffix(strings.TrimPrefix(seg, "{"), "}")
			params = append(params, pathParam(name, "路径标识参数。", stringSchema(""), "1"))
		}
	}
	return params
}

// InternalContractRoutes 返回控制台内部核心会话与全部管理/DNS 路由声明，
// 与后端 route_registry.go 保持双向校验一致。
func InternalContractRoutes() []InternalRouteSpec {
	routes := []InternalRouteSpec{
		// 核心本人身份读取（返回有效权限与 authz_revision）
		{
			ID:             "consoleAuthMe",
			Method:         http.MethodGet,
			Path:           "/api/auth/me",
			Domain:         "auth_user",
			Tag:            TagConsoleSession,
			Summary:        "获取当前登录身份与授权修订号",
			Description:    "返回站点安装态及当前用户有效角色、管理权限和 authz_revision。",
			ResponseSchema: "EnvelopeAuthMe",
			SuccessStatus:  http.StatusOK,
		},
		// Root 专属版本更新检查
		{
			ID:             "adminVersionCheck",
			Method:         http.MethodGet,
			Path:           "/api/version/check",
			Domain:         "public_meta_admin_check",
			Tag:            TagConsoleAdmin,
			Summary:        "检查站点新版本（站长专属）",
			AdminScope:     "root",
			ResponseSchema: "EnvelopeVersionCheck",
			SuccessStatus:  http.StatusOK,
		},
		// DNS 服务商管理（8 条，dns 权限 + 本人隔离）
		adminRoute("adminListDNSProviders", http.MethodGet, "/api/dns-providers", "dns_providers", models.AdminDNS, "列出本人 DNS 服务商"),
		adminRoute("adminCreateDNSProvider", http.MethodPost, "/api/dns-providers", "dns_providers", models.AdminDNS, "新增本人 DNS 服务商"),
		adminRoute("adminValidateDNSProvider", http.MethodPost, "/api/dns-providers/{id}/validate", "dns_providers", models.AdminDNS, "校验 DNS 服务商凭据"),
		adminRoute("adminListDNSProviderZones", http.MethodGet, "/api/dns-providers/{id}/zones", "dns_providers", models.AdminDNS, "查询 DNS 托管区域"),
		adminRoute("adminListDNSProviderRecords", http.MethodGet, "/api/dns-providers/{id}/records", "dns_providers", models.AdminDNS, "查询 DNS 解析记录"),
		adminRoute("adminCreateDNSChangeSet", http.MethodPost, "/api/dns-providers/{id}/change-sets", "dns_providers", models.AdminDNS, "创建 DNS 变更预览集"),
		adminRoute("adminApplyDNSChangeSet", http.MethodPost, "/api/dns-change-sets/{id}/apply", "dns_providers", models.AdminDNS, "应用 DNS 变更集"),
		adminRoute("adminListDNSChangeSets", http.MethodGet, "/api/dns-change-sets", "dns_providers", models.AdminDNS, "查询 DNS 变更历史"),

		// Overview（3 条）
		adminRoute("adminStats", http.MethodGet, "/api/admin/stats", "admin_domain", models.AdminOverview, "全站运行概览"),
		adminRoute("adminStatsTimeseries", http.MethodGet, "/api/admin/stats/timeseries", "admin_domain", models.AdminOverview, "全站指标时序"),
		{
			ID:             "adminQuotaAlerts",
			Method:         http.MethodGet,
			Path:           "/api/admin/quota-alerts",
			Domain:         "admin_domain",
			Tag:            TagConsoleAdmin,
			Summary:        "当前额度告警列表",
			Description:    "返回当前全站用户与 API Key 的实时额度告警集合，支持全集筛选、跨页稳定排序、分页（1..500）与全集命中统计；不支持创建时间区间过滤。",
			AdminScope:     models.AdminOverview,
			Parameters:     adminQuotaAlertsQueryParams(),
			ResponseSchema: "EnvelopeAdminQuotaAlertPage",
			SuccessStatus:  http.StatusOK,
		},

		// Users（7 条：2 users + 4 root + 1 新增 authorization root）
		{
			ID:             "adminListUsers",
			Method:         http.MethodGet,
			Path:           "/api/admin/users",
			Domain:         "admin_governance",
			Tag:            TagConsoleAdmin,
			Summary:        "分页查询用户列表",
			AdminScope:     models.AdminUsers,
			ResponseSchema: "EnvelopeAdminUserPage",
			SuccessStatus:  http.StatusOK,
		},
		adminRoute("adminCreateUser", http.MethodPost, "/api/admin/users", "admin_governance", "root", "创建普通用户"),
		adminRoute("adminListUserAPIKeys", http.MethodGet, "/api/admin/users/{id}/api-keys", "admin_governance", "root", "查看用户 API Key 元数据"),
		adminRoute("adminRevealUserAPIKey", http.MethodPost, "/api/admin/users/{id}/api-keys/{key_id}/reveal", "admin_governance", "root", "拒绝代取用户明文 Key（返回 409）"),
		{
			ID:                     "adminPatchUser",
			Method:                 http.MethodPatch,
			Path:                   "/api/admin/users/{id}",
			Domain:                 "admin_governance",
			Tag:                    TagConsoleAdmin,
			Summary:                "编辑用户资料、启用状态或配额（禁止改角色与管理权限）",
			Description:            "普通 users 管理员仅可修改普通账号 enabled；站长可修改资料与配额覆盖。携带 role 或 admin_permissions 字段时返回 400 零副作用，须改用 PUT /api/admin/users/{id}/authorization。",
			AdminScope:             models.AdminUsers,
			RequireConsoleContract: true,
			Parameters:             extractPathParams("/api/admin/users/{id}"),
			ResponseSchema:         "EnvelopeAdminUser",
			SuccessStatus:          http.StatusOK,
		},
		{
			ID:                     "adminPutUserAuthorization",
			Method:                 http.MethodPut,
			Path:                   "/api/admin/users/{id}/authorization",
			Domain:                 "admin_governance",
			Tag:                    TagConsoleAdmin,
			Summary:                "原子更新用户管理员角色与模块权限（站长专属）",
			Description:            "按 expected_authz_revision 原子递增 authz_revision；禁止授予仅 exports 的管理员身份；撤销最后一项业务权限降级为普通用户时须传 confirm_demote=true。",
			AdminScope:             "root",
			RequireConsoleContract: true,
			Parameters:             extractPathParams("/api/admin/users/{id}/authorization"),
			RequestSchema:          "UserAuthorizationRequest",
			ResponseSchema:         "EnvelopeAdminUser",
			SuccessStatus:          http.StatusOK,
		},
		adminRoute("adminDeleteUser", http.MethodDelete, "/api/admin/users/{id}", "admin_governance", "root", "受保护删除空账号"),

		// Domains & Site Domains & Domain Check（11 条：10 domains + 1 root）
		adminRoute("adminDomainHealth", http.MethodGet, "/api/admin/domain-health", "admin_domain", models.AdminDomains, "全站域名健康列表"),
		adminRoute("adminCheckDomainMX", http.MethodPost, "/api/admin/domains/{id}/check-mx", "admin_domain", models.AdminDomains, "单域 MX 巡检"),
		adminRoute("adminPatchDomain", http.MethodPatch, "/api/admin/domains/{id}", "admin_domain", models.AdminDomains, "受限更新域名属性"),
		adminRoute("adminDeleteDomain", http.MethodDelete, "/api/admin/domains/{id}", "admin_domain", "root", "受保护删除域名"),
		adminRoute("adminDomainCheckSettings", http.MethodGet, "/api/admin/domain-check-settings", "admin_domain", models.AdminDomains, "读取域名巡检配置"),
		adminRoute("adminPatchDomainCheckSettings", http.MethodPatch, "/api/admin/domain-check-settings", "admin_domain", models.AdminDomains, "更新域名巡检配置"),
		adminRoute("adminCreateDomainCheckRun", http.MethodPost, "/api/admin/domain-check-runs", "admin_domain", models.AdminDomains, "触发域名巡检任务"),
		adminRoute("adminListDomainCheckRuns", http.MethodGet, "/api/admin/domain-check-runs", "admin_domain", models.AdminDomains, "查询域名巡检任务列表"),
		adminRoute("adminGetDomainCheckRun", http.MethodGet, "/api/admin/domain-check-runs/{id}", "admin_domain", models.AdminDomains, "查看单次域名巡检详情"),
		adminRoute("adminListSiteDomains", http.MethodGet, "/api/admin/site-domains", "admin_domain", models.AdminDomains, "查询站点公开域池成员"),
		adminRoute("adminKickSiteDomain", http.MethodPost, "/api/admin/site-domains/{id}/kick", "admin_domain", models.AdminDomains, "将域名移出站点公开池"),

		// OAuth / Login / Quota Settings（7 条 root）
		adminRoute("adminListOAuthProviders", http.MethodGet, "/api/admin/oauth/providers", "admin_governance", "root", "列出 OAuth 登录提供商"),
		adminRoute("adminUpdateOAuthProvider", http.MethodPatch, "/api/admin/oauth/providers/{provider}", "admin_governance", "root", "更新 OAuth 提供商配置"),
		adminRoute("adminLoginSettings", http.MethodGet, "/api/admin/login-settings", "admin_governance", "root", "读取登录注册与发信配置"),
		adminRoute("adminPatchLoginSettings", http.MethodPatch, "/api/admin/login-settings", "admin_governance", "root", "更新登录注册与发信配置"),
		adminRoute("adminTestLoginSettingsEmail", http.MethodPost, "/api/admin/login-settings/test-email", "admin_governance", "root", "测试验证邮件发送"),
		adminRoute("adminQuotaSettings", http.MethodGet, "/api/admin/quota-settings", "admin_governance", "root", "读取全局配额与引导设置"),
		adminRoute("adminPatchQuotaSettings", http.MethodPatch, "/api/admin/quota-settings", "admin_governance", "root", "更新全局配额与引导设置"),

		// Supply（1 条）
		adminRoute("adminPatchMailPlanes", http.MethodPatch, "/api/admin/mail-planes", "admin_domain", models.AdminSupply, "更新邮件平面供应策略"),

		// Plans（3 条）
		adminRoute("adminListPlans", http.MethodGet, "/api/admin/plans", "admin_commercial", models.AdminPlans, "查询全量套餐目录"),
		adminRoute("adminCreatePlan", http.MethodPost, "/api/admin/plans", "admin_commercial", models.AdminPlans, "创建会员套餐"),
		adminRoute("adminPatchPlan", http.MethodPatch, "/api/admin/plans/{id}", "admin_commercial", models.AdminPlans, "更新会员套餐"),

		// Orders & Billing Settings & Wallet（7 条：3 orders + 4 root）
		{
			ID:             "adminListOrders",
			Method:         http.MethodGet,
			Path:           "/api/admin/orders",
			Domain:         "admin_commercial",
			Tag:            TagConsoleAdmin,
			Summary:        "查询管理订单列表",
			Description:    "支持按状态、类型、通道、关键字以及创建时间半开区间 [created_from, created_before) 做服务端筛选、稳定排序、分页（1..500）与全集统计。",
			AdminScope:     models.AdminOrders,
			Parameters:     adminOrdersQueryParams(),
			ResponseSchema: "EnvelopeAdminOrderPage",
			SuccessStatus:  http.StatusOK,
		},
		adminRoute("adminApproveOrderManually", http.MethodPost, "/api/admin/orders/{id}/manual-approve", "admin_commercial", models.AdminOrders, "人工核准订单"),
		adminRoute("adminRejectOrderManually", http.MethodPost, "/api/admin/orders/{id}/manual-reject", "admin_commercial", models.AdminOrders, "人工拒绝订单"),
		adminRoute("adminBillingSettings", http.MethodGet, "/api/admin/billing-settings", "admin_commercial", "root", "读取计费与支付设置"),
		adminRoute("adminPatchBillingSettings", http.MethodPatch, "/api/admin/billing-settings", "admin_commercial", "root", "更新计费与支付设置"),
		adminRoute("adminCompensateOrder", http.MethodPost, "/api/admin/orders/{id}/compensate", "admin_commercial", "root", "订单余额补偿"),
		adminRoute("adminSettleWalletOperation", http.MethodPost, "/api/admin/wallet-operations/{id}/settle", "admin_commercial", "root", "核实结算待确认钱包扣款"),

		// Shares（4 条）
		adminRoute("adminListShareLinks", http.MethodGet, "/api/admin/share-links", "admin_governance", models.AdminShares, "治理视图列出分享链接"),
		adminRoute("adminRevokeShareLink", http.MethodPost, "/api/admin/share-links/{id}/revoke", "admin_governance", models.AdminShares, "撤销分享链接"),
		adminRoute("adminDeleteShareLink", http.MethodDelete, "/api/admin/share-links/{id}", "admin_governance", models.AdminShares, "删除分享链接"),
		adminRoute("adminListShareLinkAccessLogs", http.MethodGet, "/api/admin/share-links/{id}/access-logs", "admin_governance", models.AdminShares, "查看分享访问日志"),

		// Webhooks（4 条）
		adminRoute("adminListWebhooks", http.MethodGet, "/api/admin/webhooks", "admin_governance", models.AdminWebhooks, "治理视图列出 Webhook"),
		adminRoute("adminDisableWebhook", http.MethodPost, "/api/admin/webhooks/{id}/disable", "admin_governance", models.AdminWebhooks, "禁用 Webhook"),
		adminRoute("adminDeleteWebhook", http.MethodDelete, "/api/admin/webhooks/{id}", "admin_governance", models.AdminWebhooks, "删除 Webhook"),
		adminRoute("adminListWebhookDeliveries", http.MethodGet, "/api/admin/webhooks/{id}/deliveries", "admin_governance", models.AdminWebhooks, "查看 Webhook 投递记录"),

		// Audit（1 条）
		adminRoute("adminAuditLogs", http.MethodGet, "/api/admin/audit-logs", "admin_governance", models.AdminAudit, "查询脱敏审计日志"),

		// Announcements（3 条）
		adminRoute("adminListAnnouncements", http.MethodGet, "/api/admin/announcements", "admin_governance", models.AdminAnnouncements, "查询公告与阅读统计"),
		adminRoute("adminCreateAnnouncement", http.MethodPost, "/api/admin/announcements", "admin_governance", models.AdminAnnouncements, "发布公告"),
		adminRoute("adminDeleteAnnouncement", http.MethodDelete, "/api/admin/announcements/{id}", "admin_governance", models.AdminAnnouncements, "删除公告"),

		// Inventory（10 条）
		adminRoute("adminListRemotePools", http.MethodGet, "/api/admin/remote-pools", "admin_domain", models.AdminInventory, "查询号池列表"),
		adminRoute("adminCreateRemotePool", http.MethodPost, "/api/admin/remote-pools", "admin_domain", models.AdminInventory, "创建远程号池"),
		adminRoute("adminListRemoteInventory", http.MethodGet, "/api/admin/remote-inventory", "admin_domain", models.AdminInventory, "查询号池库存"),
		adminRoute("adminImportRemoteInventory", http.MethodPost, "/api/admin/remote-inventory", "admin_domain", models.AdminInventory, "导入号池库存"),
		adminRoute("adminAssignRemoteInventory", http.MethodPost, "/api/admin/remote-inventory/{id}/assign", "admin_domain", models.AdminInventory, "分配号池库存"),
		adminRoute("adminReturnRemoteInventory", http.MethodPost, "/api/admin/remote-inventory/{id}/return", "admin_domain", models.AdminInventory, "归还号池库存"),
		adminRoute("adminRevokeRemoteInventory", http.MethodPost, "/api/admin/remote-inventory/{id}/revoke", "admin_domain", models.AdminInventory, "收回号池库存"),
		adminRoute("adminReleaseRemoteInventory", http.MethodPost, "/api/admin/remote-inventory/{id}/release", "admin_domain", models.AdminInventory, "释放号池库存"),
		adminRoute("adminListRemoteInventoryMessages", http.MethodGet, "/api/admin/remote-inventory/{id}/messages", "admin_domain", models.AdminInventory, "查看库存跨租期邮件列表"),
		adminRoute("adminDeleteRemoteInventoryMessage", http.MethodDelete, "/api/admin/remote-inventory/{id}/messages/{message_id}", "admin_domain", models.AdminInventory, "删除库存邮件"),

		// Codes（3 条）
		adminRoute("adminCreateCDKs", http.MethodPost, "/api/admin/cdks", "admin_commercial", models.AdminCodes, "批量生成兑换码"),
		adminRoute("adminListCDKs", http.MethodGet, "/api/admin/cdks", "admin_commercial", models.AdminCodes, "查询兑换码列表"),
		adminRoute("adminVoidCDK", http.MethodPost, "/api/admin/cdks/{id}/void", "admin_commercial", models.AdminCodes, "作废兑换码"),

		// Feedback（4 条）
		adminRoute("adminListFeedbackTickets", http.MethodGet, "/api/admin/feedback/tickets", "admin_governance", models.AdminFeedback, "查询站点工单列表"),
		adminRoute("adminGetFeedbackTicket", http.MethodGet, "/api/admin/feedback/tickets/{id}", "admin_governance", models.AdminFeedback, "查看站点工单详情"),
		adminRoute("adminReplyFeedbackTicket", http.MethodPost, "/api/admin/feedback/tickets/{id}/replies", "admin_governance", models.AdminFeedback, "回复站点工单"),
		adminRoute("adminCloseFeedbackTicket", http.MethodPost, "/api/admin/feedback/tickets/{id}/close", "admin_governance", models.AdminFeedback, "关闭站点工单"),

		// Donations（4 条）
		adminRoute("adminGetDonateRewardSettings", http.MethodGet, "/api/admin/donate-rewards/settings", "admin_domain", models.AdminDonations, "读取捐域奖励设置"),
		adminRoute("adminPutDonateRewardSettings", http.MethodPut, "/api/admin/donate-rewards/settings", "admin_domain", models.AdminDonations, "更新捐域奖励设置"),
		adminRoute("adminListDonateLedgers", http.MethodGet, "/api/admin/donate-rewards/ledgers", "admin_domain", models.AdminDonations, "查询捐域奖励账本"),
		adminRoute("adminUnblockDonateUser", http.MethodPost, "/api/admin/donate-rewards/users/{id}/unblock", "admin_domain", models.AdminDonations, "解除用户捐域封禁"),
	}

	sort.SliceStable(routes, func(i, j int) bool {
		if routes[i].Path == routes[j].Path {
			return internalMethodOrder(routes[i].Method) < internalMethodOrder(routes[j].Method)
		}
		return routes[i].Path < routes[j].Path
	})
	return routes
}

func adminOrdersQueryParams() []Parameter {
	return []Parameter{
		queryParam("page", "页码（正整数，默认 1；超出末页时由服务端钳位到 total_pages）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "default": 1}, false, 1),
		queryParam("per_page", "每页条数（1..500，标准档位 50/200/500，默认 50；越界返回 400）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "maximum": 500, "default": 50}, false, 50),
		queryParam("status", "按订单状态筛选（all 或省略表示不限）。", Schema{"type": "string", "enum": []string{"all", models.OrderStatusPending, models.OrderStatusManualReview, models.OrderStatusPaid, models.OrderStatusExpired, models.OrderStatusCancelled}}, false, "all"),
		queryParam("kind", "按订单类型筛选（all 或省略表示不限）。", Schema{"type": "string", "enum": []string{"all", "plan", "topup"}}, false, "all"),
		queryParam("provider", "按支付渠道筛选（all 或省略表示不限）。", Schema{"type": "string", "enum": []string{"all", models.PaymentProviderManual, models.PaymentProviderEpay, models.PaymentProviderEpusdt, models.PaymentProviderWallet}}, false, "all"),
		queryParam("q", "综合搜索关键字（匹配订单号、三方流水号、用户邮箱，正整数时额外精确匹配 user_id；最长 200 字符）。", Schema{"type": "string", "maxLength": 200}, false, "JM2026"),
		queryParam("created_from", "创建时间起始边界（含，严格 RFC 3339 带时区绝对时刻）。", stringSchema("date-time"), false, "2026-05-01T00:00:00Z"),
		queryParam("created_before", "创建时间截止边界（不含，严格 RFC 3339 带时区绝对时刻，须晚于 created_from）。", stringSchema("date-time"), false, "2026-05-02T00:00:00Z"),
		queryParam("sort", "排序字段（默认 created_at，始终附加 id 作为平局决胜键）。", Schema{"type": "string", "enum": []string{"created_at", "amount_cents", "status", "order_no"}, "default": "created_at"}, false, "created_at"),
		queryParam("direction", "排序方向（asc 或 desc，默认 desc）。", Schema{"type": "string", "enum": []string{"asc", "desc"}, "default": "desc"}, false, "desc"),
	}
}

func adminQuotaAlertsQueryParams() []Parameter {
	return []Parameter{
		queryParam("page", "页码（正整数，默认 1；超出末页时由服务端钳位到 total_pages）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "default": 1}, false, 1),
		queryParam("per_page", "每页条数（1..500，标准档位 50/200/500，默认 50；越界返回 400）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "maximum": 500, "default": 50}, false, 50),
		queryParam("severity", "按告警严重度筛选（all 或省略表示不限）。", Schema{"type": "string", "enum": []string{"all", "critical", "warning"}}, false, "all"),
		queryParam("kind", "按告警主体类型筛选（all 或省略表示不限）。", Schema{"type": "string", "enum": []string{"all", "user", "api_key"}}, false, "all"),
		queryParam("q", "综合搜索关键字（匹配 label、owner、reason，正整数时额外精确匹配主体 id；最长 200 字符）。", Schema{"type": "string", "maxLength": 200}, false, "daily_exceeded"),
		queryParam("sort", "排序字段（默认 severity，始终附加 (kind, id) 作为平局决胜键）。", Schema{"type": "string", "enum": []string{"severity", "usage", "last-used", "target"}, "default": "severity"}, false, "severity"),
		queryParam("direction", "排序方向（asc 或 desc；sort=target 省略时默认 asc，其余默认 desc）。", Schema{"type": "string", "enum": []string{"asc", "desc"}}, false, "desc"),
	}
}

func internalMethodOrder(method string) int {
	switch method {
	case http.MethodGet:
		return 0
	case http.MethodPost:
		return 1
	case http.MethodPut:
		return 2
	case http.MethodPatch:
		return 3
	case http.MethodDelete:
		return 4
	default:
		return 10
	}
}

// InternalContractDocument 生成控制台内部契约 OpenAPI 3.0.3 文档，
// 供前端生成独立类型产物 web/src/types/internal.generated.ts，不混入公开快照。
func InternalContractDocument(cfg Config) InternalOpenAPI {
	baseURL := strings.TrimRight(cfg.BaseURL, "/")
	if baseURL == "" {
		baseURL = "http://localhost:3000"
	}
	docVersion := strings.TrimSpace(cfg.Version)
	if docVersion == "" {
		docVersion = ConsoleContractVersion
	}

	doc := InternalOpenAPI{
		OpenAPI: "3.0.3",
		Info: Info{
			Title:       "JoveMail Console Internal Contract",
			Version:     docVersion,
			Description: "仅供 Web Console 内部类型生成与前后端契约校验使用，不属于公开 API Key 自动化表面。",
		},
		Servers: []Server{{URL: baseURL, Description: "控制台同源站点地址"}},
		Tags: []Tag{
			{Name: TagConsoleSession, Description: "需要 jovemail_session 会话的控制台内部接口。"},
			{Name: TagConsoleAdmin, Description: "需要管理员会话与显式模块授权或站长身份的后台治理接口。"},
			{Name: TagConsoleDNS, Description: "需要 dns 权限且按本人隔离的 DNS 服务商管理接口。"},
		},
		Paths: map[string]InternalPathItem{},
		Components: Components{
			Schemas: internalContractSchemas(),
			SecuritySchemes: map[string]SecurityScheme{
				"sessionCookie": {
					Type:        "apiKey",
					In:          "cookie",
					Name:        "jovemail_session",
					Description: "控制台会话 Cookie。",
				},
				"consoleContract": {
					Type:        "apiKey",
					In:          "header",
					Name:        ConsoleContractHeader,
					Description: "控制台前后端同版契约握手请求头，内部写请求必须携带匹配版本。",
				},
			},
		},
		XJovemailConsoleMeta: ConsoleContractMeta{
			Version:          ConsoleContractVersion,
			Header:           ConsoleContractHeader,
			MismatchCode:     ErrorCodeClientVersionMismatch,
			AdminPermissions: AdminPermissionCatalog(),
		},
	}

	for _, route := range InternalContractRoutes() {
		item := doc.Paths[route.Path]
		if item == nil {
			item = InternalPathItem{}
		}
		item[strings.ToLower(route.Method)] = buildInternalOperation(route)
		doc.Paths[route.Path] = item
	}
	return doc
}

// InternalContractJSON 序列化控制台内部契约文档为确定性缩进 JSON。
func InternalContractJSON(cfg Config) ([]byte, error) {
	return json.MarshalIndent(InternalContractDocument(cfg), "", "  ")
}

func buildInternalOperation(route InternalRouteSpec) InternalOpenAPIOperation {
	security := []map[string][]string{{"sessionCookie": []string{}}}
	if route.RequireConsoleContract {
		security = []map[string][]string{{"sessionCookie": []string{}, "consoleContract": []string{}}}
	}
	authTag := "session"
	if route.AdminScope != "" {
		authTag = "admin_session"
	}
	status := route.SuccessStatus
	if status == 0 {
		status = http.StatusOK
	}
	respSchema := route.ResponseSchema
	if respSchema == "" {
		respSchema = "EnvelopeConsoleGeneric"
	}

	responses := map[string]OpenAPIResponse{
		jsonStatusKey(status): {
			Description: "成功",
			Content: map[string]MediaContent{
				"application/json": {Schema: schemaRef(respSchema)},
			},
		},
		"400": {
			Description: "请求参数错误",
			Content: map[string]MediaContent{
				"application/json": {Schema: schemaRef("ConsoleErrorEnvelope")},
			},
		},
		"401": {
			Description: "未认证",
			Content: map[string]MediaContent{
				"application/json": {Schema: schemaRef("ConsoleErrorEnvelope")},
			},
		},
		"403": {
			Description: "同源校验失败或无权操作",
			Content: map[string]MediaContent{
				"application/json": {Schema: schemaRef("ConsoleErrorEnvelope")},
			},
		},
		"404": {
			Description: "资源不存在或管理路由权限不足时隐匿返回",
			Content: map[string]MediaContent{
				"application/json": {Schema: schemaRef("ConsoleErrorEnvelope")},
			},
		},
		"409": {
			Description: "客户端契约版本失配（CLIENT_VERSION_MISMATCH）或并发修订冲突",
			Content: map[string]MediaContent{
				"application/json": {Schema: schemaRef("ConsoleErrorEnvelope")},
			},
		},
	}

	op := InternalOpenAPIOperation{
		Tags:                   []string{route.Tag},
		Summary:                route.Summary,
		Description:            route.Description,
		OperationID:            route.ID,
		Security:               security,
		Parameters:             openAPIParameters(route.Parameters),
		Responses:              responses,
		XJovemailAuth:          authTag,
		XJovemailAdminScope:    route.AdminScope,
		XJovemailContractWrite: route.RequireConsoleContract,
		XJovemailDomain:        route.Domain,
	}
	if route.RequestSchema != "" {
		op.RequestBody = &OpenAPIRequestBody{
			Required: true,
			Content: map[string]MediaContent{
				"application/json": {Schema: schemaRef(route.RequestSchema)},
			},
		}
	}
	return op
}

func jsonStatusKey(code int) string {
	switch code {
	case http.StatusCreated:
		return "201"
	case http.StatusAccepted:
		return "202"
	default:
		return "200"
	}
}

func internalEnvelope(data any) Schema {
	return objectSchema([]string{"success", "data", "error"}, map[string]any{
		"success": boolSchema(),
		"data":    data,
		"error":   nullable(stringSchema("")),
		"code": Schema{
			"type":        "string",
			"description": "机器可读错误码，例如 CLIENT_VERSION_MISMATCH、VERSION_CONFLICT 或 QUOTA_EXHAUSTED。",
		},
	})
}

func internalContractSchemas() map[string]Schema {
	permValues := models.AllAdminPermissions()
	return map[string]Schema{
		"ConsoleErrorEnvelope": internalEnvelope(Schema{"nullable": true}),
		"ConsoleGenericData": Schema{
			"type":                 "object",
			"additionalProperties": true,
		},
		"EnvelopeConsoleGeneric": internalEnvelope(schemaRef("ConsoleGenericData")),
		"ConsoleContractInfo": objectSchema([]string{"console_contract", "header"}, map[string]any{
			"console_contract": stringSchema(""),
			"header":           stringSchema(""),
		}),
		"AdminPermissionKey": {
			"type":        "string",
			"enum":        permValues,
			"description": "管理员模块权限键；exports 不能单独授予，须配合至少一项业务权限。",
		},
		"AdminPermissionMetadata": objectSchema([]string{"key", "business", "label_zh", "label_en"}, map[string]any{
			"key":      schemaRef("AdminPermissionKey"),
			"business": boolSchema(),
			"label_zh": stringSchema(""),
			"label_en": stringSchema(""),
		}),
		"QuotaOverrideItem": objectSchema([]string{"dimension", "limit"}, map[string]any{
			"dimension":  stringSchema(""),
			"limit":      integerSchema("int64"),
			"expires_at": nullable(stringSchema("date-time")),
			"note":       stringSchema(""),
		}),
		"AdminUser": objectSchema(
			[]string{"id", "email", "nickname", "email_verified", "role", "is_root", "admin_permissions", "authz_revision", "enabled", "created_at", "updated_at"},
			map[string]any{
				"id":                        integerSchema("uint64"),
				"email":                     stringSchema("email"),
				"nickname":                  stringSchema(""),
				"email_verified":            boolSchema(),
				"role":                      Schema{"type": "string", "enum": []string{models.UserRoleUser, models.UserRoleAdmin}},
				"is_root":                   boolSchema(),
				"admin_permissions":         arraySchema(schemaRef("AdminPermissionKey")),
				"authz_revision":            Schema{"type": "integer", "format": "int64", "minimum": 1},
				"enabled":                   boolSchema(),
				"daily_limit":               integerSchema("int64"),
				"total_limit":               integerSchema("int64"),
				"used_today":                integerSchema("int64"),
				"total_used":                integerSchema("int64"),
				"last_used_at":              nullable(stringSchema("date-time")),
				"public_mailbox_created":    integerSchema("int64"),
				"public_mailbox_today":      integerSchema("int64"),
				"domain_mailbox_today":      integerSchema("int64"),
				"private_mailbox_created":   integerSchema("int64"),
				"onboarding_required":       boolSchema(),
				"plan_id":                   nullable(integerSchema("uint64")),
				"plan_name":                 stringSchema(""),
				"plan_expires_at":           nullable(stringSchema("date-time")),
				"effective_plan_id":         nullable(integerSchema("uint64")),
				"effective_plan_name":       stringSchema(""),
				"effective_plan_expires_at": nullable(stringSchema("date-time")),
				"quota_overrides":           arraySchema(schemaRef("QuotaOverrideItem")),
				"created_at":                stringSchema("date-time"),
				"updated_at":                stringSchema("date-time"),
			},
		),
		"EnvelopeAdminUser": internalEnvelope(schemaRef("AdminUser")),
		"AdminUserPage": objectSchema([]string{"items", "page", "per_page", "total", "total_pages"}, map[string]any{
			"items":       arraySchema(schemaRef("AdminUser")),
			"page":        integerSchema("int32"),
			"per_page":    integerSchema("int32"),
			"total":       integerSchema("int64"),
			"total_pages": integerSchema("int32"),
		}),
		"EnvelopeAdminUserPage": internalEnvelope(schemaRef("AdminUserPage")),
		"AdminOrderItem": objectSchema(
			[]string{
				"id", "order_no", "user_id", "user_email", "plan_id", "plan_name",
				"duration", "amount_cents", "status", "provider", "provider_trade_no",
				"paid_at", "expire_at", "created_at", "claim_note", "kind", "rejection_reason",
			},
			map[string]any{
				"id":                integerSchema("uint64"),
				"order_no":          stringSchema(""),
				"user_id":           integerSchema("uint64"),
				"user_email":        stringSchema(""),
				"plan_id":           integerSchema("uint64"),
				"plan_name":         stringSchema(""),
				"duration":          stringSchema(""),
				"amount_cents":      integerSchema("int64"),
				"status":            Schema{"type": "string", "enum": []string{models.OrderStatusPending, models.OrderStatusManualReview, models.OrderStatusPaid, models.OrderStatusExpired, models.OrderStatusCancelled}},
				"provider":          stringSchema(""),
				"provider_trade_no": stringSchema(""),
				"paid_at":           nullable(stringSchema("date-time")),
				"expire_at":         stringSchema("date-time"),
				"created_at":        stringSchema("date-time"),
				"claim_note":        stringSchema(""),
				"kind":              Schema{"type": "string", "enum": []string{"plan", "topup"}},
				"rejection_reason":  stringSchema(""),
			},
		),
		"AdminOrderSummary": objectSchema(
			[]string{"total", models.OrderStatusManualReview, models.OrderStatusPaid, models.OrderStatusPending, models.OrderStatusExpired, models.OrderStatusCancelled},
			map[string]any{
				"total":                        integerSchema("int64"),
				models.OrderStatusManualReview: integerSchema("int64"),
				models.OrderStatusPaid:         integerSchema("int64"),
				models.OrderStatusPending:      integerSchema("int64"),
				models.OrderStatusExpired:      integerSchema("int64"),
				models.OrderStatusCancelled:    integerSchema("int64"),
			},
		),
		"AdminOrderEligibleCounts": objectSchema(
			[]string{"manual_review"},
			map[string]any{
				"manual_review": integerSchema("int64"),
				"compensatable": Schema{
					"type":        "integer",
					"format":      "int64",
					"description": "可补偿的已支付正向金额套餐订单候选数（status=paid 且 kind=plan 且 amount_cents>0），仅站长视图返回。",
				},
			},
		),
		"AdminOrderPage": objectSchema(
			[]string{"items", "page", "per_page", "total", "total_pages", "summary", "eligible_counts"},
			map[string]any{
				"items":           arraySchema(schemaRef("AdminOrderItem")),
				"page":            integerSchema("int32"),
				"per_page":        integerSchema("int32"),
				"total":           integerSchema("int64"),
				"total_pages":     integerSchema("int32"),
				"summary":         schemaRef("AdminOrderSummary"),
				"eligible_counts": schemaRef("AdminOrderEligibleCounts"),
			},
		),
		"EnvelopeAdminOrderPage": internalEnvelope(schemaRef("AdminOrderPage")),
		"AdminQuotaAlertItem": objectSchema(
			[]string{"kind", "id", "label", "enabled", "daily_limit", "used_today", "total_limit", "total_used", "severity", "reason"},
			map[string]any{
				"kind":         Schema{"type": "string", "enum": []string{"user", "api_key"}},
				"id":           integerSchema("uint64"),
				"label":        stringSchema(""),
				"owner":        stringSchema(""),
				"enabled":      boolSchema(),
				"daily_limit":  integerSchema("int64"),
				"used_today":   integerSchema("int64"),
				"total_limit":  integerSchema("int64"),
				"total_used":   integerSchema("int64"),
				"last_used_at": nullable(stringSchema("date-time")),
				"severity":     Schema{"type": "string", "enum": []string{"critical", "warning"}},
				"reason":       stringSchema(""),
			},
		),
		"AdminQuotaAlertSummary": objectSchema(
			[]string{"total", "critical", "warning", "user", "api_key"},
			map[string]any{
				"total":    integerSchema("int64"),
				"critical": integerSchema("int64"),
				"warning":  integerSchema("int64"),
				"user":     integerSchema("int64"),
				"api_key":  integerSchema("int64"),
			},
		),
		"AdminQuotaAlertPage": objectSchema(
			[]string{"items", "page", "per_page", "total", "total_pages", "summary", "eligible_counts"},
			map[string]any{
				"items":       arraySchema(schemaRef("AdminQuotaAlertItem")),
				"page":        integerSchema("int32"),
				"per_page":    integerSchema("int32"),
				"total":       integerSchema("int64"),
				"total_pages": integerSchema("int32"),
				"summary":     schemaRef("AdminQuotaAlertSummary"),
				"eligible_counts": Schema{
					"type":                 "object",
					"additionalProperties": integerSchema("int64"),
				},
			},
		),
		"EnvelopeAdminQuotaAlertPage": internalEnvelope(schemaRef("AdminQuotaAlertPage")),
		"AuthMeData": objectSchema([]string{"installed", "user"}, map[string]any{
			"installed": boolSchema(),
			"user":      nullable(schemaRef("AdminUser")),
		}),
		"EnvelopeAuthMe": internalEnvelope(schemaRef("AuthMeData")),
		"VersionCheckData": objectSchema([]string{"currentVersion", "latestVersion", "updateAvailable", "releaseURL"}, map[string]any{
			"currentVersion":  stringSchema(""),
			"latestVersion":   stringSchema(""),
			"updateAvailable": boolSchema(),
			"releaseURL":      stringSchema(""),
		}),
		"EnvelopeVersionCheck": internalEnvelope(schemaRef("VersionCheckData")),
		"UserAuthorizationRequest": objectSchema([]string{"role", "admin_permissions", "expected_authz_revision"}, map[string]any{
			"role": Schema{
				"type":        "string",
				"enum":        []string{models.UserRoleUser, models.UserRoleAdmin},
				"description": "目标账号角色；设为 admin 时须包含至少一项业务权限。",
			},
			"admin_permissions": Schema{
				"type":        "array",
				"items":       schemaRef("AdminPermissionKey"),
				"description": "完整目标权限集合（去重）；降级为 user 时必须为空数组。",
			},
			"expected_authz_revision": Schema{
				"type":        "integer",
				"format":      "int64",
				"minimum":     1,
				"description": "客户端当前持有的授权修订号，不匹配时返回 409。",
			},
			"confirm_demote": Schema{
				"type":        "boolean",
				"description": "将当前管理员降级为普通用户并清空全部权限时必须显式置为 true。",
			},
		}),

		// ===== 以下为 T03 冻结的统一查询、范围动作、任务中心与导出基础契约样例（供 T06/T15/T16 复用） =====
		"ConsoleListQuery": objectSchema(nil, map[string]any{
			"page":           Schema{"type": "integer", "format": "int32", "minimum": 1, "default": 1},
			"per_page":       Schema{"type": "integer", "format": "int32", "enum": []int{50, 200, 500}, "default": 50},
			"q":              stringSchema(""),
			"status":         stringSchema(""),
			"created_from":   stringSchema("date-time"),
			"created_before": stringSchema("date-time"),
			"sort":           stringSchema(""),
			"direction":      Schema{"type": "string", "enum": []string{"asc", "desc"}},
		}),
		"ConsoleListMeta": objectSchema([]string{"page", "per_page", "total", "total_pages"}, map[string]any{
			"page":        integerSchema("int32"),
			"per_page":    integerSchema("int32"),
			"total":       integerSchema("int64"),
			"total_pages": integerSchema("int32"),
			"summary": Schema{
				"type":                 "object",
				"additionalProperties": integerSchema("int64"),
			},
			"eligible_counts": Schema{
				"type":                 "object",
				"additionalProperties": integerSchema("int64"),
			},
		}),
		"ConsoleScopeSelection": objectSchema([]string{"scope_mode"}, map[string]any{
			"scope_mode": Schema{
				"type":        "string",
				"enum":        []string{"selected", "matching"},
				"description": "selected 与 matching 互斥，禁止空选或无效条件回退为全量。",
			},
			"selected_ids": arraySchema(stringSchema("")),
			"filters": Schema{
				"type":                 "object",
				"additionalProperties": true,
			},
			"preview_token": stringSchema(""),
		}),
		"ConsoleTaskSide": {
			"type":        "string",
			"enum":        []string{"app", "admin"},
			"description": "任务中心固定视角标识，服务端按独立路由组隔离，不接受客户端任意跨视角查询。",
		},
		"ConsoleTaskStatus": {
			"type": "string",
			"enum": []string{"queued", "running", "waiting_worker", "completed", "partial", "failed", "stopped", "expired"},
		},
		"ConsoleTaskSummary": objectSchema(
			[]string{"task_ref", "side", "kind", "status", "processed", "total", "succeeded", "failed", "unknown", "created_at"},
			map[string]any{
				"task_ref":          stringSchema(""),
				"side":              schemaRef("ConsoleTaskSide"),
				"kind":              stringSchema(""),
				"status":            schemaRef("ConsoleTaskStatus"),
				"processed":         integerSchema("int64"),
				"total":             integerSchema("int64"),
				"succeeded":         integerSchema("int64"),
				"failed":            integerSchema("int64"),
				"unknown":           integerSchema("int64"),
				"started_at":        nullable(stringSchema("date-time")),
				"finished_at":       nullable(stringSchema("date-time")),
				"public_reason":     stringSchema(""),
				"available_actions": arraySchema(stringSchema("")),
				"source_ref":        stringSchema(""),
				"created_at":        stringSchema("date-time"),
			},
		),
		"ConsoleTaskPage": objectSchema([]string{"items", "page", "per_page", "total", "total_pages"}, map[string]any{
			"items":       arraySchema(schemaRef("ConsoleTaskSummary")),
			"page":        integerSchema("int32"),
			"per_page":    integerSchema("int32"),
			"total":       integerSchema("int64"),
			"total_pages": integerSchema("int32"),
			"summary": Schema{
				"type":                 "object",
				"additionalProperties": integerSchema("int64"),
			},
		}),
		"ConsoleExportFormat": {
			"type": "string",
			"enum": []string{"xlsx", "csv"},
		},
		"ConsoleExportResource": {
			"type": "string",
			"enum": []string{
				"admin_users",
				"admin_orders",
				"admin_transactions",
				"admin_donate_ledgers",
				"admin_remote_inventory",
				"admin_audit_logs",
				"app_batch_results",
			},
		},
		"ConsoleExportCreateRequest": objectSchema([]string{"resource", "scope_mode", "columns", "format", "request_id"}, map[string]any{
			"resource":     schemaRef("ConsoleExportResource"),
			"scope_mode":   Schema{"type": "string", "enum": []string{"selected", "matching"}},
			"selected_ids": arraySchema(stringSchema("")),
			"filters": Schema{
				"type":                 "object",
				"additionalProperties": true,
			},
			"columns": Schema{
				"type":     "array",
				"minItems": 1,
				"items":    stringSchema(""),
			},
			"format":     schemaRef("ConsoleExportFormat"),
			"request_id": stringSchema(""),
		}),
		"ConsoleExportAccepted": objectSchema([]string{"task_ref", "export_id", "accepted_at", "row_count", "status"}, map[string]any{
			"task_ref":    stringSchema(""),
			"export_id":   stringSchema(""),
			"accepted_at": stringSchema("date-time"),
			"row_count":   integerSchema("int64"),
			"status":      schemaRef("ConsoleTaskStatus"),
		}),
		"ConsoleExportRecord": objectSchema([]string{"export_id", "task_ref", "resource", "format", "status", "row_count", "downloadable", "created_at"}, map[string]any{
			"export_id":    stringSchema(""),
			"task_ref":     stringSchema(""),
			"resource":     schemaRef("ConsoleExportResource"),
			"format":       schemaRef("ConsoleExportFormat"),
			"status":       schemaRef("ConsoleTaskStatus"),
			"row_count":    integerSchema("int64"),
			"downloadable": boolSchema(),
			"created_at":   stringSchema("date-time"),
			"completed_at": nullable(stringSchema("date-time")),
			"expires_at":   nullable(stringSchema("date-time")),
		}),
		"ConsoleExportPage": objectSchema([]string{"items", "page", "per_page", "total", "total_pages"}, map[string]any{
			"items":       arraySchema(schemaRef("ConsoleExportRecord")),
			"page":        integerSchema("int32"),
			"per_page":    integerSchema("int32"),
			"total":       integerSchema("int64"),
			"total_pages": integerSchema("int32"),
		}),
	}
}
