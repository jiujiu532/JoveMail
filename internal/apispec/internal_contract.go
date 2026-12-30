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
	// ErrorCodeEpayInFlightOrders 表示存在待支付或处于 30h 回调补偿期内的易支付订单，禁止变更易支付配置。
	ErrorCodeEpayInFlightOrders = "EPAY_IN_FLIGHT_ORDERS"
	// ErrorCodeIdempotencyConflict 表示相同幂等意图号携带了不同的请求参数指纹。
	ErrorCodeIdempotencyConflict = "IDEMPOTENCY_CONFLICT"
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
	AdminScope             string // "" 表示非管理会话，"root" 表示仅站长，"any_business" 表示任意业务管理权限，其余为 models.Admin* 常量
	RequireConsoleContract bool
	Parameters             []Parameter
	RequestSchema          string
	ResponseSchema         string
	ResponseContentType    string
	SuccessStatus          int
	ExtraResponses         map[string]OpenAPIResponse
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
		{
			ID:                     "externalAccountsRefreshPreview",
			Method:                 http.MethodPost,
			Path:                   "/api/app/external-accounts/refresh-preview",
			Domain:                 "remote_mail",
			Tag:                    TagConsoleSession,
			Summary:                "预览外部账号批量刷新范围",
			Description:            "仅按本人自绑外部账号（self_bound）与厂商分组返回范围预览；超过单批上限（50）时标记 exceeds_single_batch 且不开启跨页新执行。",
			RequireConsoleContract: true,
			RequestSchema:          "ExternalAccountsRefreshPreviewRequest",
			ResponseSchema:         "EnvelopeExternalAccountsRefreshPreview",
			SuccessStatus:          http.StatusOK,
		},
		{
			ID:             "appListDonations",
			Method:         http.MethodGet,
			Path:           "/api/app/donations",
			Domain:         "auth_user",
			Tag:            TagConsoleSession,
			Summary:        "分页查询本人捐域台账",
			Description:    "仅本人会话可用，严格按当前登录用户隔离，支持状态、事件阶段、时间区间、域名或台账 ID 搜索、排序与只读快照汇总。",
			Parameters:     appDonationsQueryParams(),
			ResponseSchema: "EnvelopeAppDonationPage",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:             "appListBatchTasks",
			Method:         http.MethodGet,
			Path:           "/api/app/batch-tasks",
			Domain:         "first_party_mail",
			Tag:            TagConsoleSession,
			Summary:        "分页查询本人批量核对任务",
			Description:    "仅本人会话可用，按 owner_id 隔离，支持状态、模式、时间区间、名称或精确 ID 搜索、排序与只读快照状态汇总。",
			Parameters:     appBatchTasksQueryParams(),
			ResponseSchema: "EnvelopeAppBatchTaskPage",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:             "appListBatchTaskItems",
			Method:         http.MethodGet,
			Path:           "/api/app/batch-tasks/{id}/items",
			Domain:         "first_party_mail",
			Tag:            TagConsoleSession,
			Summary:        "分页查询本人批量核对任务逐址明细",
			Description:    "仅本人会话可用（严禁任务 Key 或普通 API Key 调用），校验任务归属后支持状态、更正标记、轮次与邮箱/目标 ID 搜索、排序及跨页状态汇总。",
			Parameters:     appBatchTaskItemsQueryParams(),
			ResponseSchema: "EnvelopeAppBatchTaskItemPage",
			SuccessStatus:  http.StatusOK,
		},
		// 个人任务中心 W02（仅本人会话，严禁混入管理任务）
		{
			ID:             "appListTasks",
			Method:         http.MethodGet,
			Path:           "/api/app/tasks",
			Domain:         "tasks",
			Tag:            TagConsoleSession,
			Summary:        "分页查询个人任务中心列表（W02）",
			Description:    "在单一只读快照视图中汇聚本人外部刷新、外部导入与批量核对任务，支持分类、状态、厂商、时间区间、关键字与稳定排序分页。",
			Parameters:     appTasksQueryParams(),
			ResponseSchema: "EnvelopeConsoleTaskPage",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:             "appGetTask",
			Method:         http.MethodGet,
			Path:           "/api/app/tasks/{ref}",
			Domain:         "tasks",
			Tag:            TagConsoleSession,
			Summary:        "查看个人任务中心单任务详情（W02）",
			Description:    "按稳定 task_ref 返回脱敏任务摘要与分类明细附加块；跨视角前缀、跨账号或非法引用一律返回 404。",
			Parameters:     extractPathParams("/api/app/tasks/{ref}"),
			ResponseSchema: "EnvelopeConsoleTaskDetail",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:                  "appStreamTasks",
			Method:              http.MethodGet,
			Path:                "/api/app/tasks/stream",
			Domain:              "tasks",
			Tag:                 TagConsoleSession,
			Summary:             "订阅个人任务中心实时状态流（W02）",
			Description:         "要求同源本人会话；建连后推送首帧活跃任务 snapshot 与后续轻量 task 增量事件（text/event-stream），客户端断开不会停止后台任务。",
			ResponseContentType: "text/event-stream",
			SuccessStatus:       http.StatusOK,
		},
		// 个人快照导出（4 条，仅本人会话，仅接受 app_batch_results）
		{
			ID:                     "appCreateExport",
			Method:                 http.MethodPost,
			Path:                   "/api/app/exports",
			Domain:                 "exports",
			Tag:                    TagConsoleSession,
			Summary:                "发起个人快照导出（同步 200 直下或异步 202 排队）",
			Description:            "仅接受个人会话（禁止 API Key 与任务 Key）及 app_batch_results；小量命中在 T0 读视图后直接返回 200 附件流，超预算则单遍落盘不可变分块快照并返回 202 异步受理结果。",
			RequireConsoleContract: true,
			RequestSchema:          "ConsoleExportCreateRequest",
			ResponseSchema:         "EnvelopeConsoleExportAccepted",
			SuccessStatus:          http.StatusAccepted,
			ExtraResponses:         exportCreateExtraResponses(),
		},
		{
			ID:             "appListExports",
			Method:         http.MethodGet,
			Path:           "/api/app/exports",
			Domain:         "exports",
			Tag:            TagConsoleSession,
			Summary:        "分页查询个人快照导出记录",
			Description:    "仅返回当前登录用户本人发起的个人导出历史，按持续授权与过期时刻实时投影 file_status 与 downloadable。",
			Parameters:     consoleExportsQueryParams(models.ExportScopeApp),
			ResponseSchema: "EnvelopeConsoleExportPage",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:             "appGetExport",
			Method:         http.MethodGet,
			Path:           "/api/app/exports/{exportId}",
			Domain:         "exports",
			Tag:            TagConsoleSession,
			Summary:        "查看单条个人快照导出详情",
			Description:    "仅本人可见，他人或跨视角返回 404，绝不暴露内部存储键或行数据。",
			Parameters:     extractPathParams("/api/app/exports/{exportId}"),
			ResponseSchema: "EnvelopeConsoleExportRecord",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:                  "appDownloadExport",
			Method:              http.MethodGet,
			Path:                "/api/app/exports/{exportId}/download",
			Domain:              "exports",
			Tag:                 TagConsoleSession,
			Summary:             "受控下载个人快照导出成品",
			Description:         "校验本人归属、持续授权与实时到期状态；父任务被删除返 403，成品过期即刻返回 410 Gone。",
			Parameters:          extractPathParams("/api/app/exports/{exportId}/download"),
			ResponseContentType: "application/octet-stream",
			SuccessStatus:       http.StatusOK,
			ExtraResponses:      exportDownloadExtraResponses(),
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
		// DNS 服务商管理（9 条，dns 权限 + 本人隔离）
		adminRoute("adminListDNSProviders", http.MethodGet, "/api/dns-providers", "dns_providers", models.AdminDNS, "列出本人 DNS 服务商"),
		adminRoute("adminGetDNSProvider", http.MethodGet, "/api/dns-providers/{id}", "dns_providers", models.AdminDNS, "查看本人单个 DNS 服务商安全元数据"),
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
			Description:    "支持按角色、状态、有效套餐、创建时间半开区间与关键字（邮箱/昵称/API Key 前缀/精确 ID）做服务端筛选、稳定排序、分页（1..500）与全集统计汇总。",
			AdminScope:     models.AdminUsers,
			Parameters:     adminUsersQueryParams(),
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
			Summary:                "编辑用户资料、启用状态或配额（禁止改角色、管理权限与会员指派）",
			Description:            "普通 users 管理员仅可修改普通账号 enabled；站长可修改资料与配额覆盖。携带 role、admin_permissions、plan_id 或 plan_expires_at 字段时返回 400 零副作用，权限变更须改用 PUT /api/admin/users/{id}/authorization，人工会员授予/撤销须改用 /api/admin/users/{id}/manual-grants。",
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
		{
			ID:             "adminGetUserEntitlements",
			Method:         http.MethodGet,
			Path:           "/api/admin/users/{id}/entitlements",
			Domain:         "admin_governance",
			Tag:            TagConsoleAdmin,
			Summary:        "查看用户会员分段投影、全来源授予明细与候选套餐权益版本（站长专属）",
			Description:    "返回当前时刻的会员投影、独立来源授予列表（含是否可撤销标记）与可选套餐当前不可变权益版本。",
			AdminScope:     "root",
			Parameters:     extractPathParams("/api/admin/users/{id}/entitlements"),
			ResponseSchema: "EnvelopeAdminUserEntitlements",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:                     "adminPreviewUserManualGrant",
			Method:                 http.MethodPost,
			Path:                   "/api/admin/users/{id}/manual-grants/preview",
			Domain:                 "admin_governance",
			Tag:                    TagConsoleAdmin,
			Summary:                "预演站长人工会员授予排期与旧日限清零影响（站长专属，不写库）",
			Description:            "校验候选 expected_benefit_id 与期限参数，返回预计排队起止及是否会清除旧正数 daily_limit。",
			AdminScope:             "root",
			RequireConsoleContract: true,
			Parameters:             extractPathParams("/api/admin/users/{id}/manual-grants/preview"),
			RequestSchema:          "AdminManualGrantPreviewRequest",
			ResponseSchema:         "EnvelopeAdminManualGrantPreview",
			SuccessStatus:          http.StatusOK,
		},
		{
			ID:                     "adminCreateUserManualGrant",
			Method:                 http.MethodPost,
			Path:                   "/api/admin/users/{id}/manual-grants",
			Domain:                 "admin_governance",
			Tag:                    TagConsoleAdmin,
			Summary:                "站长确认独立人工会员授予（站长专属）",
			Description:            "按 (actor_id, request_id) + 参数指纹严格幂等，校验 expected_benefit_id 匹配当前权益版后写入 root_assignments、membership_grants 与 membership_schedule；版本漂移返回 409 VERSION_CONFLICT。",
			AdminScope:             "root",
			RequireConsoleContract: true,
			Parameters:             extractPathParams("/api/admin/users/{id}/manual-grants"),
			RequestSchema:          "AdminManualGrantCreateRequest",
			ResponseSchema:         "EnvelopeAdminManualGrantCreate",
			SuccessStatus:          http.StatusOK,
		},
		{
			ID:                     "adminPreviewUserManualGrantRevoke",
			Method:                 http.MethodPost,
			Path:                   "/api/admin/users/{id}/manual-grants/{grant_id}/revoke-preview",
			Domain:                 "admin_governance",
			Tag:                    TagConsoleAdmin,
			Summary:                "预演撤销指定人工会员授予的截断与后续段前移影响（站长专属，不写库）",
			Description:            "仅接受未结束的 root_assignment 来源授予，返回保留前缀、移除时长、受影响后续段新起止与永久底座回落提示。",
			AdminScope:             "root",
			RequireConsoleContract: true,
			Parameters:             extractPathParams("/api/admin/users/{id}/manual-grants/{grant_id}/revoke-preview"),
			ResponseSchema:         "EnvelopeAdminManualGrantRevokePreview",
			SuccessStatus:          http.StatusOK,
		},
		{
			ID:                     "adminRevokeUserManualGrant",
			Method:                 http.MethodPost,
			Path:                   "/api/admin/users/{id}/manual-grants/{grant_id}/revoke",
			Domain:                 "admin_governance",
			Tag:                    TagConsoleAdmin,
			Summary:                "站长原子撤销指定人工会员授予（站长专属）",
			Description:            "仅撤销指定 root_assignment 授予，保留已用前缀与后续段各自完整承诺时长并顺次前移，不触碰其他来源、别档时钟、旧日限或个人覆盖；同 request_id 幂等重放。",
			AdminScope:             "root",
			RequireConsoleContract: true,
			Parameters:             extractPathParams("/api/admin/users/{id}/manual-grants/{grant_id}/revoke"),
			RequestSchema:          "AdminManualGrantRevokeRequest",
			ResponseSchema:         "EnvelopeAdminManualGrantRevoke",
			SuccessStatus:          http.StatusOK,
		},
		adminRoute("adminDeleteUser", http.MethodDelete, "/api/admin/users/{id}", "admin_governance", "root", "受保护删除空账号"),

		// Domains & Site Domains & Domain Check（11 条：10 domains + 1 root）
		adminRoute("adminDomainHealth", http.MethodGet, "/api/admin/domain-health", "admin_domain", models.AdminDomains, "全站域名健康列表"),
		adminRoute("adminCheckDomainMX", http.MethodPost, "/api/admin/domains/{id}/check-mx", "admin_domain", models.AdminDomains, "单域 MX 巡检"),
		adminRoute("adminPatchDomain", http.MethodPatch, "/api/admin/domains/{id}", "admin_domain", models.AdminDomains, "受限更新域名属性"),
		adminRoute("adminDeleteDomain", http.MethodDelete, "/api/admin/domains/{id}", "admin_domain", "root", "受保护删除域名"),
		{
			ID:             "adminDomainCheckSettings",
			Method:         http.MethodGet,
			Path:           "/api/admin/domain-check-settings",
			Domain:         "admin_domain",
			Tag:            TagConsoleAdmin,
			Summary:        "读取域名巡检配置",
			Description:    "返回域名巡检策略配置与并发版本号 version。",
			AdminScope:     models.AdminDomains,
			ResponseSchema: "EnvelopeAdminDomainCheckSettings",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:                     "adminPatchDomainCheckSettings",
			Method:                 http.MethodPatch,
			Path:                   "/api/admin/domain-check-settings",
			Domain:                 "admin_domain",
			Tag:                    TagConsoleAdmin,
			Summary:                "更新域名巡检配置",
			Description:            "必须携带 expected_version；限定配置列条件更新，不覆盖后台巡检刷新的 last_run_at/next_run_at；冲突返回 409 VERSION_CONFLICT。",
			AdminScope:             models.AdminDomains,
			RequireConsoleContract: true,
			RequestSchema:          "AdminDomainCheckSettingsPatchRequest",
			ResponseSchema:         "EnvelopeAdminDomainCheckSettings",
			SuccessStatus:          http.StatusOK,
		},
		adminRoute("adminCreateDomainCheckRun", http.MethodPost, "/api/admin/domain-check-runs", "admin_domain", models.AdminDomains, "触发域名巡检任务"),
		adminRoute("adminListDomainCheckRuns", http.MethodGet, "/api/admin/domain-check-runs", "admin_domain", models.AdminDomains, "查询域名巡检任务列表"),
		adminRoute("adminGetDomainCheckRun", http.MethodGet, "/api/admin/domain-check-runs/{id}", "admin_domain", models.AdminDomains, "查看单次域名巡检详情"),
		adminRoute("adminListSiteDomains", http.MethodGet, "/api/admin/site-domains", "admin_domain", models.AdminDomains, "查询站点公开域池成员"),
		adminRoute("adminKickSiteDomain", http.MethodPost, "/api/admin/site-domains/{id}/kick", "admin_domain", models.AdminDomains, "将域名移出站点公开池"),

		// OAuth / Registration / Security / Login / Quota Settings & Site Calendar（13 条 root）
		{
			ID:             "adminListOAuthProviders",
			Method:         http.MethodGet,
			Path:           "/api/admin/oauth/providers",
			Domain:         "admin_governance",
			Tag:            TagConsoleAdmin,
			Summary:        "列出 OAuth 登录提供商",
			Description:    "返回每个厂商独立并发版本 version（首次未落库返回 0）与脱敏配置状态，绝不回传 client_secret 明文或密文。",
			AdminScope:     "root",
			ResponseSchema: "EnvelopeAdminOAuthProviderList",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:                     "adminUpdateOAuthProvider",
			Method:                 http.MethodPatch,
			Path:                   "/api/admin/oauth/providers/{provider}",
			Domain:                 "admin_governance",
			Tag:                    TagConsoleAdmin,
			Summary:                "更新单个 OAuth 提供商配置",
			Description:            "按厂商独立校验 expected_version（首存传 0），client_secret 留空保留原值、传 clear_client_secret=true 清空。",
			AdminScope:             "root",
			RequireConsoleContract: true,
			Parameters:             extractPathParams("/api/admin/oauth/providers/{provider}"),
			RequestSchema:          "AdminOAuthProviderPatchRequest",
			ResponseSchema:         "EnvelopeAdminOAuthProvider",
			SuccessStatus:          http.StatusOK,
		},
		{
			ID:             "adminRegistrationSettings",
			Method:         http.MethodGet,
			Path:           "/api/admin/registration-settings",
			Domain:         "admin_governance",
			Tag:            TagConsoleAdmin,
			Summary:        "读取注册开放与验证发信配置",
			Description:    "独立保存范围，返回注册发信版本号 version 与 smtp_password_set 布尔标记，不回传明文或密文。",
			AdminScope:     "root",
			ResponseSchema: "EnvelopeAdminRegistrationSettings",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:                     "adminPatchRegistrationSettings",
			Method:                 http.MethodPatch,
			Path:                   "/api/admin/registration-settings",
			Domain:                 "admin_governance",
			Tag:                    TagConsoleAdmin,
			Summary:                "更新注册开放与验证发信配置",
			Description:            "必须携带 expected_version；仅更新注册与发信列，不触碰登录安全列或 security_rev；smtp_password 留空不隐式清空，需传 clear_smtp_password=true 才清空。",
			AdminScope:             "root",
			RequireConsoleContract: true,
			RequestSchema:          "AdminRegistrationSettingsPatchRequest",
			ResponseSchema:         "EnvelopeAdminRegistrationSettings",
			SuccessStatus:          http.StatusOK,
		},
		{
			ID:                     "adminTestRegistrationSettingsEmail",
			Method:                 http.MethodPost,
			Path:                   "/api/admin/registration-settings/test-email",
			Domain:                 "admin_governance",
			Tag:                    TagConsoleAdmin,
			Summary:                "测试注册验证发信配置",
			Description:            "仅按草稿或当前配置发送测试邮件，不发布设置，也不覆写注册/安全版本列。",
			AdminScope:             "root",
			RequireConsoleContract: true,
			RequestSchema:          "AdminRegistrationTestEmailRequest",
			ResponseSchema:         "EnvelopeAdminRegistrationTestEmail",
			SuccessStatus:          http.StatusOK,
		},
		{
			ID:             "adminLoginSecurity",
			Method:         http.MethodGet,
			Path:           "/api/admin/login-security",
			Domain:         "admin_governance",
			Tag:            TagConsoleAdmin,
			Summary:        "读取登录安全配置（Turnstile 与 Passkey）",
			Description:    "独立保存范围，返回安全配置版本号 version 与 turnstile_secret_key_set 布尔标记，不回传密钥。",
			AdminScope:     "root",
			ResponseSchema: "EnvelopeAdminLoginSecurity",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:                     "adminPatchLoginSecurity",
			Method:                 http.MethodPatch,
			Path:                   "/api/admin/login-security",
			Domain:                 "admin_governance",
			Tag:                    TagConsoleAdmin,
			Summary:                "更新登录安全配置（Turnstile 与 Passkey）",
			Description:            "必须携带 expected_version；仅更新 Turnstile 与 Passkey 列，不触碰注册发信列或 registration_rev；turnstile_secret_key 留空不隐式清空。",
			AdminScope:             "root",
			RequireConsoleContract: true,
			RequestSchema:          "AdminLoginSecurityPatchRequest",
			ResponseSchema:         "EnvelopeAdminLoginSecurity",
			SuccessStatus:          http.StatusOK,
		},
		{
			ID:             "adminQuotaSettings",
			Method:         http.MethodGet,
			Path:           "/api/admin/quota-settings",
			Domain:         "admin_governance",
			Tag:            TagConsoleAdmin,
			Summary:        "读取全局策略与导出保留设置（含只读站点业务时区）",
			Description:    "返回全局策略、后台导出成品保留小时数 export_retention_hours（默认 24，范围 1..168）、并发版本号 version 及只读 business_timezone / calendar_source / calendar_confirmed_at 字段，已退役的 user_daily_public_mailbox_limit 恒为 0。",
			AdminScope:     "root",
			ResponseSchema: "EnvelopeAdminQuotaSettings",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:                     "adminPatchQuotaSettings",
			Method:                 http.MethodPatch,
			Path:                   "/api/admin/quota-settings",
			Domain:                 "admin_governance",
			Tag:                    TagConsoleAdmin,
			Summary:                "更新全局策略与导出保留设置（拒绝任意时区字段写入）",
			Description:            "必须携带 expected_version；export_retention_hours 仅接受 1..168；拒绝非零已退役公开域日限与任意时区/未知字段（400 零写入）；版本冲突返回 409 VERSION_CONFLICT。",
			AdminScope:             "root",
			RequireConsoleContract: true,
			RequestSchema:          "AdminQuotaSettingsPatchRequest",
			ResponseSchema:         "EnvelopeAdminQuotaSettings",
			SuccessStatus:          http.StatusOK,
		},
		{
			ID:                     "adminConfirmSiteCalendar",
			Method:                 http.MethodPost,
			Path:                   "/api/admin/site-calendar/confirm",
			Domain:                 "admin_governance",
			Tag:                    TagConsoleAdmin,
			Summary:                "旧站升级一次性确认站点业务时区（站长专属）",
			Description:            "仅在旧站升级且 site_calendar 尚未确认时允许站长一次性写入合法规范 IANA 时区；已确认后再次调用一律返回 409。",
			AdminScope:             "root",
			RequireConsoleContract: true,
			RequestSchema:          "SiteCalendarConfirmRequest",
			ResponseSchema:         "EnvelopeSiteCalendarConfirm",
			SuccessStatus:          http.StatusOK,
		},
		{
			ID:             "adminGetWorkerStatus",
			Method:         http.MethodGet,
			Path:           "/api/admin/workers/status",
			Domain:         "admin_governance",
			Tag:            TagConsoleAdmin,
			Summary:        "读取站点独立执行节点职责状态（站长专属）",
			Description:    "仅站长可见；返回入站、刷新、核对、导出四类可拆职责的运行模式、配置代次、健康/排空节点聚合计数与待处理作业数，绝不暴露主机名、IP、路径或凭据。",
			AdminScope:     "root",
			ResponseSchema: "EnvelopeAdminWorkerStatusResponse",
			SuccessStatus:  http.StatusOK,
		},

		// Supply（4 条：管理读、统一发布写与白名单配置历史）
		{
			ID:             "adminGetMailPlanes",
			Method:         http.MethodGet,
			Path:           "/api/admin/mail-planes",
			Domain:         "admin_domain",
			Tag:            TagConsoleAdmin,
			Summary:        "读取邮件平面渠道配置与版本",
			Description:    "返回域名邮箱、站内高级邮箱与自绑三组统一配置及并发版本号 version。",
			AdminScope:     models.AdminSupply,
			ResponseSchema: "EnvelopeAdminMailPlaneSettings",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:                     "adminPatchMailPlanes",
			Method:                 http.MethodPatch,
			Path:                   "/api/admin/mail-planes",
			Domain:                 "admin_domain",
			Tag:                    TagConsoleAdmin,
			Summary:                "更新邮件平面渠道配置并写入版本历史",
			Description:            "三组共用 expected_version 原子校验并写入 settings_config_histories(scope=mail_planes)；自绑改动不连带修改开售与租期。",
			AdminScope:             models.AdminSupply,
			RequireConsoleContract: true,
			RequestSchema:          "AdminMailPlaneSettingsPatchRequest",
			ResponseSchema:         "EnvelopeAdminMailPlaneSettings",
			SuccessStatus:          http.StatusOK,
		},
		{
			ID:             "adminListMailPlanesHistory",
			Method:         http.MethodGet,
			Path:           "/api/admin/mail-planes/history",
			Domain:         "admin_domain",
			Tag:            TagConsoleAdmin,
			Summary:        "查询邮件平面渠道配置历史列表",
			Description:    "返回按版本倒序排列的渠道配置历史摘要、修改人与相邻版本字段差异。",
			AdminScope:     models.AdminSupply,
			ResponseSchema: "EnvelopeConfigHistoryList",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:             "adminGetMailPlanesHistoryVersion",
			Method:         http.MethodGet,
			Path:           "/api/admin/mail-planes/history/{version}",
			Domain:         "admin_domain",
			Tag:            TagConsoleAdmin,
			Summary:        "查看邮件平面渠道配置指定历史版本快照",
			Description:    "返回可载入到草稿的安全快照与相对上一版本的字段差异，只读不直接发布。",
			AdminScope:     models.AdminSupply,
			Parameters:     extractPathParams("/api/admin/mail-planes/history/{version}"),
			ResponseSchema: "EnvelopeMailPlanesHistoryDetail",
			SuccessStatus:  http.StatusOK,
		},

		// Plans（6 条：目录、创建、单套餐详情、编辑与白名单配置历史）
		{
			ID:             "adminListPlans",
			Method:         http.MethodGet,
			Path:           "/api/admin/plans",
			Domain:         "admin_commercial",
			Tag:            TagConsoleAdmin,
			Summary:        "查询全量套餐目录",
			Description:    "返回全量会员套餐及其配置版本号 version（对应底层 config_rev）。",
			AdminScope:     models.AdminPlans,
			ResponseSchema: "EnvelopeAdminPlanList",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:                     "adminCreatePlan",
			Method:                 http.MethodPost,
			Path:                   "/api/admin/plans",
			Domain:                 "admin_commercial",
			Tag:                    TagConsoleAdmin,
			Summary:                "创建会员套餐并记录初版配置历史",
			Description:            "同事务创建套餐（version=1）并写入 plan_config_history 初版安全快照。",
			AdminScope:             models.AdminPlans,
			RequireConsoleContract: true,
			RequestSchema:          "AdminPlanCreateRequest",
			ResponseSchema:         "EnvelopeAdminPlan",
			SuccessStatus:          http.StatusOK,
		},
		{
			ID:             "adminGetPlan",
			Method:         http.MethodGet,
			Path:           "/api/admin/plans/{id}",
			Domain:         "admin_commercial",
			Tag:            TagConsoleAdmin,
			Summary:        "读取单个会员套餐详情与配置版本",
			Description:    "返回单套餐完整可编辑配置与当前 version。",
			AdminScope:     models.AdminPlans,
			Parameters:     extractPathParams("/api/admin/plans/{id}"),
			ResponseSchema: "EnvelopeAdminPlan",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:                     "adminPatchPlan",
			Method:                 http.MethodPatch,
			Path:                   "/api/admin/plans/{id}",
			Domain:                 "admin_commercial",
			Tag:                    TagConsoleAdmin,
			Summary:                "更新单个会员套餐并写入配置历史",
			Description:            "必须携带 expected_version；条件递增 config_rev 并在同事务记录 plan_config_history，支持 restored_from_version 溯源。",
			AdminScope:             models.AdminPlans,
			RequireConsoleContract: true,
			Parameters:             extractPathParams("/api/admin/plans/{id}"),
			RequestSchema:          "AdminPlanPatchRequest",
			ResponseSchema:         "EnvelopeAdminPlan",
			SuccessStatus:          http.StatusOK,
		},
		{
			ID:             "adminListPlanHistory",
			Method:         http.MethodGet,
			Path:           "/api/admin/plans/{id}/history",
			Domain:         "admin_commercial",
			Tag:            TagConsoleAdmin,
			Summary:        "查询单个会员套餐配置历史列表",
			Description:    "返回单套餐按版本倒序排列的配置历史摘要与相邻版本字段差异。",
			AdminScope:     models.AdminPlans,
			Parameters:     extractPathParams("/api/admin/plans/{id}/history"),
			ResponseSchema: "EnvelopeConfigHistoryList",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:             "adminGetPlanHistoryVersion",
			Method:         http.MethodGet,
			Path:           "/api/admin/plans/{id}/history/{version}",
			Domain:         "admin_commercial",
			Tag:            TagConsoleAdmin,
			Summary:        "查看单个会员套餐指定历史版本快照",
			Description:    "返回可载入到草稿的安全套餐快照与相对上一版本的字段差异，只读不直接发布。",
			AdminScope:     models.AdminPlans,
			Parameters:     extractPathParams("/api/admin/plans/{id}/history/{version}"),
			ResponseSchema: "EnvelopePlanHistoryDetail",
			SuccessStatus:  http.StatusOK,
		},

		// Orders & Transactions & Billing Rules & Payment Settings & Wallet（12 条：4 orders + 2 transactions + 6 root）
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
		{
			ID:             "adminGetOrder",
			Method:         http.MethodGet,
			Path:           "/api/admin/orders/{id}",
			Domain:         "admin_commercial",
			Tag:            TagConsoleAdmin,
			Summary:        "查看单笔管理订单详情",
			Description:    "返回单笔订单完整锁版信息与权益版本号；仅站长额外透出累计补偿金额与剩余可补金额，绝不透出钱包流水明细。",
			AdminScope:     models.AdminOrders,
			Parameters:     extractPathParams("/api/admin/orders/{id}"),
			ResponseSchema: "EnvelopeAdminOrderDetail",
			SuccessStatus:  http.StatusOK,
		},
		adminRoute("adminApproveOrderManually", http.MethodPost, "/api/admin/orders/{id}/manual-approve", "admin_commercial", models.AdminOrders, "人工核准订单"),
		adminRoute("adminRejectOrderManually", http.MethodPost, "/api/admin/orders/{id}/manual-reject", "admin_commercial", models.AdminOrders, "人工拒绝订单"),
		{
			ID:             "adminListTransactions",
			Method:         http.MethodGet,
			Path:           "/api/admin/transactions",
			Domain:         "admin_commercial",
			Tag:            TagConsoleAdmin,
			Summary:        "查询全站资金流水（只读）",
			Description:    "仅查询有效钱包资金变动（排除 order_paid 履约凭据与零金额纯次数记录），提供跨页一致的入账、支出与净变动汇总及服务端 can_verify 判定。",
			AdminScope:     models.AdminTransactions,
			Parameters:     adminTransactionsQueryParams(),
			ResponseSchema: "EnvelopeAdminTransactionPage",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:             "adminGetTransaction",
			Method:         http.MethodGet,
			Path:           "/api/admin/transactions/{id}",
			Domain:         "admin_commercial",
			Tag:            TagConsoleAdmin,
			Summary:        "查看单笔资金流水详情（只读）",
			Description:    "返回单笔资金流水事实、关联钱包操作摘要、结算凭据与受限关联订单摘要；仅站长且原扣款处于待核实状态时 can_verify=true。",
			AdminScope:     models.AdminTransactions,
			Parameters:     extractPathParams("/api/admin/transactions/{id}"),
			ResponseSchema: "EnvelopeAdminTransactionDetail",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:             "adminBillingRules",
			Method:         http.MethodGet,
			Path:           "/api/admin/billing-rules",
			Domain:         "admin_commercial",
			Tag:            TagConsoleAdmin,
			Summary:        "读取计费规则（单价、充值与次数包）",
			Description:    "独立保存范围，返回 pricing_rev 映射的 version，与支付配置完全解耦。",
			AdminScope:     "root",
			ResponseSchema: "EnvelopeAdminBillingRules",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:                     "adminPatchBillingRules",
			Method:                 http.MethodPatch,
			Path:                   "/api/admin/billing-rules",
			Domain:                 "admin_commercial",
			Tag:                    TagConsoleAdmin,
			Summary:                "更新计费规则（单价、充值与次数包）",
			Description:            "必须携带 expected_version；仅更新 5 项计费列与 pricing_rev，绝不触碰支付列或 payment_rev。",
			AdminScope:             "root",
			RequireConsoleContract: true,
			RequestSchema:          "AdminBillingRulesPatchRequest",
			ResponseSchema:         "EnvelopeAdminBillingRules",
			SuccessStatus:          http.StatusOK,
		},
		{
			ID:             "adminPaymentSettings",
			Method:         http.MethodGet,
			Path:           "/api/admin/payment-settings",
			Domain:         "admin_commercial",
			Tag:            TagConsoleAdmin,
			Summary:        "读取支付通道配置",
			Description:    "独立保存范围，返回 payment_rev 映射的 version 与 epay_key_set 标记，绝不回传 epay_key。",
			AdminScope:     "root",
			ResponseSchema: "EnvelopeAdminPaymentSettings",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:                     "adminPatchPaymentSettings",
			Method:                 http.MethodPatch,
			Path:                   "/api/admin/payment-settings",
			Domain:                 "admin_commercial",
			Tag:                    TagConsoleAdmin,
			Summary:                "更新支付通道配置",
			Description:            "必须携带 expected_version；仅更新支付列与 payment_rev，绝不触碰计费规则列；修改易支付凭据或网关时若存在在途或 30h 补偿期内易支付订单返回 409 EPAY_IN_FLIGHT_ORDERS，仅修改 manual_claim_note 放行。",
			AdminScope:             "root",
			RequireConsoleContract: true,
			RequestSchema:          "AdminPaymentSettingsPatchRequest",
			ResponseSchema:         "EnvelopeAdminPaymentSettings",
			SuccessStatus:          http.StatusOK,
		},
		{
			ID:                     "adminCompensateOrder",
			Method:                 http.MethodPost,
			Path:                   "/api/admin/orders/{id}/compensate",
			Domain:                 "admin_commercial",
			Tag:                    TagConsoleAdmin,
			Summary:                "订单余额补偿（站长专属）",
			Description:            "仅站长可对已支付正向金额套餐单按上限执行服务补偿，按 request_id 幂等并另记正向 compensation 流水。",
			AdminScope:             "root",
			RequireConsoleContract: true,
			Parameters:             extractPathParams("/api/admin/orders/{id}/compensate"),
			RequestSchema:          "AdminOrderCompensateRequest",
			ResponseSchema:         "EnvelopeAdminOrderCompensate",
			SuccessStatus:          http.StatusOK,
		},
		{
			ID:                     "adminSettleWalletOperation",
			Method:                 http.MethodPost,
			Path:                   "/api/admin/wallet-operations/{id}/settle",
			Domain:                 "admin_commercial",
			Tag:                    TagConsoleAdmin,
			Summary:                "核实结算待确认钱包扣款（站长专属）",
			Description:            "仅站长可从待核实原扣款详情发起结算；服务端按 wallet_operations.id 核验归属与唯一原扣款，写入 wallet_delivery_settlements 凭据，仅应退大于 0 时另记 refund 流水，同金额重放幂等、异金额返回 409。",
			AdminScope:             "root",
			RequireConsoleContract: true,
			Parameters:             extractPathParams("/api/admin/wallet-operations/{id}/settle"),
			RequestSchema:          "AdminWalletOperationSettleRequest",
			ResponseSchema:         "EnvelopeAdminWalletOperationSettle",
			SuccessStatus:          http.StatusOK,
		},

		// Shares（4 条）
		{
			ID:             "adminListShareLinks",
			Method:         http.MethodGet,
			Path:           "/api/admin/share-links",
			Domain:         "admin_governance",
			Tag:            TagConsoleAdmin,
			Summary:        "治理视图列出分享链接",
			Description:    "支持按状态、资源类型、创建时间半开区间与关键字（前缀/所有者/目标邮箱/精确 ID，不搜备注）做服务端筛选、稳定排序、分页（1..500）与全集统计，绝不暴露提取码或明文 token。",
			AdminScope:     models.AdminShares,
			Parameters:     adminShareLinksQueryParams(),
			ResponseSchema: "EnvelopeAdminShareLinkPage",
			SuccessStatus:  http.StatusOK,
		},
		adminRoute("adminRevokeShareLink", http.MethodPost, "/api/admin/share-links/{id}/revoke", "admin_governance", models.AdminShares, "撤销分享链接"),
		adminRoute("adminDeleteShareLink", http.MethodDelete, "/api/admin/share-links/{id}", "admin_governance", models.AdminShares, "删除分享链接"),
		adminRoute("adminListShareLinkAccessLogs", http.MethodGet, "/api/admin/share-links/{id}/access-logs", "admin_governance", models.AdminShares, "查看分享访问日志"),

		// Webhooks（4 条）
		{
			ID:             "adminListWebhooks",
			Method:         http.MethodGet,
			Path:           "/api/admin/webhooks",
			Domain:         "admin_governance",
			Tag:            TagConsoleAdmin,
			Summary:        "治理视图列出 Webhook",
			Description:    "支持按状态、作用域、创建时间半开区间与关键字（名称/URL/所有者/域名/邮箱/精确 ID，不搜密钥与载荷）做服务端筛选、稳定排序、分页（1..500）与全集统计。",
			AdminScope:     models.AdminWebhooks,
			Parameters:     adminWebhooksQueryParams(),
			ResponseSchema: "EnvelopeAdminWebhookPage",
			SuccessStatus:  http.StatusOK,
		},
		adminRoute("adminDisableWebhook", http.MethodPost, "/api/admin/webhooks/{id}/disable", "admin_governance", models.AdminWebhooks, "禁用 Webhook"),
		adminRoute("adminDeleteWebhook", http.MethodDelete, "/api/admin/webhooks/{id}", "admin_governance", models.AdminWebhooks, "删除 Webhook"),
		adminRoute("adminListWebhookDeliveries", http.MethodGet, "/api/admin/webhooks/{id}/deliveries", "admin_governance", models.AdminWebhooks, "查看 Webhook 投递记录"),

		// Audit（1 条）
		{
			ID:             "adminAuditLogs",
			Method:         http.MethodGet,
			Path:           "/api/admin/audit-logs",
			Domain:         "admin_governance",
			Tag:            TagConsoleAdmin,
			Summary:        "查询脱敏审计日志",
			Description:    "支持按分类、严重度、动作、目标类型、创建时间半开区间与关键字（动作/操作者/目标/精确 ID，不搜 metadata 载荷）做服务端筛选、稳定排序、分页（1..500）与全集分项统计。",
			AdminScope:     models.AdminAudit,
			Parameters:     adminAuditLogsQueryParams(),
			ResponseSchema: "EnvelopeAdminAuditLogPage",
			SuccessStatus:  http.StatusOK,
		},

		// Announcements（3 条）
		{
			ID:             "adminListAnnouncements",
			Method:         http.MethodGet,
			Path:           "/api/admin/announcements",
			Domain:         "admin_governance",
			Tag:            TagConsoleAdmin,
			Summary:        "分页查询公告与阅读统计",
			Description:    "返回标准分页信封与全集阅读汇总，支持按创建时间半开区间与标题/精确 ID 搜索（不搜正文）、稳定排序与分页（1..500）。",
			AdminScope:     models.AdminAnnouncements,
			Parameters:     adminAnnouncementsQueryParams(),
			ResponseSchema: "EnvelopeAdminAnnouncementPage",
			SuccessStatus:  http.StatusOK,
		},
		adminRoute("adminCreateAnnouncement", http.MethodPost, "/api/admin/announcements", "admin_governance", models.AdminAnnouncements, "发布公告"),
		adminRoute("adminDeleteAnnouncement", http.MethodDelete, "/api/admin/announcements/{id}", "admin_governance", models.AdminAnnouncements, "删除公告"),

		// Inventory（10 条）
		adminRoute("adminListRemotePools", http.MethodGet, "/api/admin/remote-pools", "admin_domain", models.AdminInventory, "查询号池列表"),
		adminRoute("adminCreateRemotePool", http.MethodPost, "/api/admin/remote-pools", "admin_domain", models.AdminInventory, "创建远程号池"),
		{
			ID:          "adminListRemoteInventory",
			Method:      http.MethodGet,
			Path:        "/api/admin/remote-inventory",
			Domain:      "admin_domain",
			Tag:         TagConsoleAdmin,
			Summary:     "查询号池库存",
			Description: "T06 标准分页（默认 50，最大 500）、多维筛选与排序，并在同一只读视图下返回全量状态汇总 summary。",
			AdminScope:  models.AdminInventory,
			Parameters: []Parameter{
				queryParam("page", "页码，从 1 开始。", integerSchema("int32"), false, 1),
				queryParam("per_page", "每页条数，默认 50，允许 1..500（标准档位 50/200/500）。", integerSchema("int32"), false, 50),
				queryParam("family", "厂商过滤：all|gmail|outlook。", Schema{"type": "string", "enum": []string{"all", "gmail", "outlook"}}, false, "all"),
				queryParam("pool_id", "号池 ID（正整数）。", integerSchema("uint64"), false, ""),
				queryParam("inventory_status", "库存状态：all|available|assigned|reading|handover|revoking|quarantined|disabled。", Schema{"type": "string", "enum": []string{"all", "available", "assigned", "reading", "handover", "revoking", "quarantined", "quarantine", "disabled", "retired", "expired"}}, false, "all"),
				queryParam("user_id", "当前承租用户 ID（正整数）。", integerSchema("uint64"), false, ""),
				queryParam("created_from", "创建时间起点（RFC3339 含时区）。", stringSchema("date-time"), false, ""),
				queryParam("created_before", "创建时间上界（RFC3339 含时区，开区间）。", stringSchema("date-time"), false, ""),
				queryParam("q", "搜索邮箱地址、展示名、号池名或精确 ID/号池 ID。", stringSchema(""), false, ""),
				queryParam("sort", "排序键：created_at|email|inventory_status|access_generation|id。", Schema{"type": "string", "enum": []string{"created_at", "email", "inventory_status", "access_generation", "id"}}, false, "created_at"),
				queryParam("direction", "排序方向：asc|desc。", Schema{"type": "string", "enum": []string{"asc", "desc"}}, false, "desc"),
			},
			ResponseSchema: "EnvelopeAdminRemoteInventoryPage",
			SuccessStatus:  http.StatusOK,
		},
		adminRoute("adminImportRemoteInventory", http.MethodPost, "/api/admin/remote-inventory", "admin_domain", models.AdminInventory, "导入号池库存"),
		adminRoute("adminAssignRemoteInventory", http.MethodPost, "/api/admin/remote-inventory/{id}/assign", "admin_domain", models.AdminInventory, "分配号池库存"),
		adminRoute("adminReturnRemoteInventory", http.MethodPost, "/api/admin/remote-inventory/{id}/return", "admin_domain", models.AdminInventory, "归还号池库存"),
		adminRoute("adminRevokeRemoteInventory", http.MethodPost, "/api/admin/remote-inventory/{id}/revoke", "admin_domain", models.AdminInventory, "收回号池库存"),
		adminRoute("adminReleaseRemoteInventory", http.MethodPost, "/api/admin/remote-inventory/{id}/release", "admin_domain", models.AdminInventory, "释放号池库存"),
		adminRoute("adminListRemoteInventoryMessages", http.MethodGet, "/api/admin/remote-inventory/{id}/messages", "admin_domain", models.AdminInventory, "查看库存跨租期邮件列表"),
		adminRoute("adminDeleteRemoteInventoryMessage", http.MethodDelete, "/api/admin/remote-inventory/{id}/messages/{message_id}", "admin_domain", models.AdminInventory, "删除库存邮件"),

		// Codes（4 条）
		{
			ID:             "adminListCDKPlanOptions",
			Method:         http.MethodGet,
			Path:           "/api/admin/cdks/plan-options",
			Domain:         "admin_commercial",
			Tag:            TagConsoleAdmin,
			Summary:        "获取受限发码套餐选项",
			Description:    "仅 codes 权限可读，只返回可签发付费套餐的 ID、代码、展示名及当前不可变权益版本 ID 与版本号，不含定价、配额、配置版本或历史。",
			AdminScope:     models.AdminCodes,
			ResponseSchema: "EnvelopeAdminCDKPlanOptionList",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:                     "adminCreateCDKs",
			Method:                 http.MethodPost,
			Path:                   "/api/admin/cdks",
			Domain:                 "admin_commercial",
			Tag:                    TagConsoleAdmin,
			Summary:                "批量生成兑换码",
			Description:            "单批 1..50 张，仅本次创建响应返回一次明文码；套餐码强校验 expected_benefit_id，版本变更返回 409 VERSION_CONFLICT 与受限 latest 选项。",
			AdminScope:             models.AdminCodes,
			RequireConsoleContract: true,
			RequestSchema:          "AdminCDKCreateRequest",
			ResponseSchema:         "EnvelopeAdminCDKCreate",
			SuccessStatus:          http.StatusCreated,
		},
		{
			ID:             "adminListCDKs",
			Method:         http.MethodGet,
			Path:           "/api/admin/cdks",
			Domain:         "admin_commercial",
			Tag:            TagConsoleAdmin,
			Summary:        "查询兑换码列表与全集状态汇总",
			Description:    "支持按类型、状态、创建时间区间与前缀/批次关键字做服务端筛选、排序与分页（1..500），永不返回或检索明文码及哈希。",
			AdminScope:     models.AdminCodes,
			Parameters:     adminCDKsQueryParams(),
			ResponseSchema: "EnvelopeAdminCDKPage",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:                     "adminVoidCDK",
			Method:                 http.MethodPost,
			Path:                   "/api/admin/cdks/{id}/void",
			Domain:                 "admin_commercial",
			Tag:                    TagConsoleAdmin,
			Summary:                "作废兑换码",
			Description:            "将指定兑换码标记为 void（幂等），已兑入权益不受影响。",
			AdminScope:             models.AdminCodes,
			RequireConsoleContract: true,
			Parameters:             extractPathParams("/api/admin/cdks/{id}/void"),
			ResponseSchema:         "EnvelopeAdminCDK",
			SuccessStatus:          http.StatusOK,
		},

		// Feedback（4 条）
		{
			ID:             "adminListFeedbackTickets",
			Method:         http.MethodGet,
			Path:           "/api/admin/feedback/tickets",
			Domain:         "admin_governance",
			Tag:            TagConsoleAdmin,
			Summary:        "查询站点工单列表",
			Description:    "支持按状态、等待方、创建时间半开区间与关键字（主题/用户邮箱/精确 ID，不搜正文）做服务端筛选、稳定排序、分页（1..500）与全集统计汇总。",
			AdminScope:     models.AdminFeedback,
			Parameters:     adminFeedbackTicketsQueryParams(),
			ResponseSchema: "EnvelopeAdminFeedbackTicketPage",
			SuccessStatus:  http.StatusOK,
		},
		adminRoute("adminGetFeedbackTicket", http.MethodGet, "/api/admin/feedback/tickets/{id}", "admin_governance", models.AdminFeedback, "查看站点工单详情"),
		adminRoute("adminReplyFeedbackTicket", http.MethodPost, "/api/admin/feedback/tickets/{id}/replies", "admin_governance", models.AdminFeedback, "回复站点工单"),
		adminRoute("adminCloseFeedbackTicket", http.MethodPost, "/api/admin/feedback/tickets/{id}/close", "admin_governance", models.AdminFeedback, "关闭站点工单"),

		// Donations（6 条：整套配置、白名单配置历史、账本与解封）
		{
			ID:             "adminGetDonateRewardSettings",
			Method:         http.MethodGet,
			Path:           "/api/admin/donate-rewards/settings",
			Domain:         "admin_domain",
			Tag:            TagConsoleAdmin,
			Summary:        "读取捐域奖励设置",
			Description:    "返回整套捐域奖励规则及数字版本号 version（底层 revision 仅在适配层转换，不直接暴露）。",
			AdminScope:     models.AdminDonations,
			ResponseSchema: "EnvelopeDonateRewardSettings",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:                     "adminPutDonateRewardSettings",
			Method:                 http.MethodPut,
			Path:                   "/api/admin/donate-rewards/settings",
			Domain:                 "admin_domain",
			Tag:                    TagConsoleAdmin,
			Summary:                "更新捐域奖励设置并写入版本历史",
			Description:            "必须携带 expected_version（正整数），支持 restored_from_version；同事务条件更新并记录 settings_config_histories(scope=donate_rewards)，冲突返回 409 VERSION_CONFLICT 与安全最新基线。",
			AdminScope:             models.AdminDonations,
			RequireConsoleContract: true,
			RequestSchema:          "DonateRewardSettingsUpdateRequest",
			ResponseSchema:         "EnvelopeDonateRewardSettings",
			SuccessStatus:          http.StatusOK,
		},
		{
			ID:             "adminListDonateRewardSettingsHistory",
			Method:         http.MethodGet,
			Path:           "/api/admin/donate-rewards/settings/history",
			Domain:         "admin_domain",
			Tag:            TagConsoleAdmin,
			Summary:        "查询捐域奖励配置历史列表",
			Description:    "返回按版本倒序排列的奖励配置历史摘要、操作者、恢复来源与脱敏字段差异。",
			AdminScope:     models.AdminDonations,
			ResponseSchema: "EnvelopeConfigHistoryList",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:             "adminGetDonateRewardSettingsHistoryVersion",
			Method:         http.MethodGet,
			Path:           "/api/admin/donate-rewards/settings/history/{version}",
			Domain:         "admin_domain",
			Tag:            TagConsoleAdmin,
			Summary:        "查看捐域奖励配置指定历史版本快照",
			Description:    "返回可载入到草稿的安全配置快照与相对上一版本的字段差异，不直接发布上线。",
			AdminScope:     models.AdminDonations,
			Parameters:     extractPathParams("/api/admin/donate-rewards/settings/history/{version}"),
			ResponseSchema: "EnvelopeDonateRewardHistoryDetail",
			SuccessStatus:  http.StatusOK,
		},
		// Donations（8 条：整套配置、白名单配置历史、账本、单人与批量去重解封）
		adminRoute("adminListDonateLedgers", http.MethodGet, "/api/admin/donate-rewards/ledgers", "admin_domain", models.AdminDonations, "查询捐域奖励账本"),
		adminRoute("adminUnblockDonateUser", http.MethodPost, "/api/admin/donate-rewards/users/{id}/unblock", "admin_domain", models.AdminDonations, "按阈值复核解除单用户捐域封禁"),
		adminRoute("adminPreviewDonateUnblock", http.MethodPost, "/api/admin/donate-rewards/unblock-preview", "admin_domain", models.AdminDonations, "预演批量去重解封目标人数并签发确认令牌"),
		adminRoute("adminExecuteDonateUnblock", http.MethodPost, "/api/admin/donate-rewards/unblock", "admin_domain", models.AdminDonations, "基于预览令牌执行批量去重解封"),

		// 管理任务中心 A02（3 条：多业务管理入口 any_business，零个人任务）
		{
			ID:             "adminListTasks",
			Method:         http.MethodGet,
			Path:           "/api/admin/tasks",
			Domain:         "admin_tasks",
			Tag:            TagConsoleAdmin,
			Summary:        "分页查询管理端共享任务中心列表（A02）",
			Description:    "要求站长或至少一项业务管理权限（仅 exports 管理员隐匿返回 404）；管理端永不返回任何个人任务，仅在具备 domains 权限时投影全站手动与定时域名巡检。",
			AdminScope:     "any_business",
			Parameters:     adminTasksQueryParams(),
			ResponseSchema: "EnvelopeConsoleTaskPage",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:             "adminGetTask",
			Method:         http.MethodGet,
			Path:           "/api/admin/tasks/{ref}",
			Domain:         "admin_tasks",
			Tag:            TagConsoleAdmin,
			Summary:        "查看管理端共享任务详情（A02）",
			Description:    "按稳定 task_ref 返回脱敏共享巡检摘要与逐域检查明细（仅只读 view_detail，不含控制操作）；跨视角前缀或缺乏源模块权限返回 404。",
			AdminScope:     "any_business",
			Parameters:     extractPathParams("/api/admin/tasks/{ref}"),
			ResponseSchema: "EnvelopeConsoleTaskDetail",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:                  "adminStreamTasks",
			Method:              http.MethodGet,
			Path:                "/api/admin/tasks/stream",
			Domain:              "admin_tasks",
			Tag:                 TagConsoleAdmin,
			Summary:             "订阅管理端任务中心实时状态流（A02）",
			Description:         "要求同源多业务管理员会话（text/event-stream）；建连推送首帧活跃快照，并周期及事件时复核 authz_revision 与模块权限，失权后立即推送 authz_changed 并断流。",
			AdminScope:          "any_business",
			ResponseContentType: "text/event-stream",
			SuccessStatus:       http.StatusOK,
		},
		// 管理端快照导出（4 条，要求同时持有 exports 与源模块权限，且仅本人可查看/下载自己的导出）
		{
			ID:                     "adminCreateExport",
			Method:                 http.MethodPost,
			Path:                   "/api/admin/exports",
			Domain:                 "admin_exports",
			Tag:                    TagConsoleAdmin,
			Summary:                "发起管理端快照导出（同步 200 直下或异步 202 排队）",
			Description:            "要求站长或同时持有 exports 与源模块业务权限；小量命中返回 200 二进制附件，超预算在 T0 读视图落盘分块快照并返回 202 异步任务，按 (scope, initiator_id, request_id) 严格幂等。",
			AdminScope:             models.AdminExports,
			RequireConsoleContract: true,
			RequestSchema:          "ConsoleExportCreateRequest",
			ResponseSchema:         "EnvelopeConsoleExportAccepted",
			SuccessStatus:          http.StatusAccepted,
			ExtraResponses:         exportCreateExtraResponses(),
		},
		{
			ID:             "adminListExports",
			Method:         http.MethodGet,
			Path:           "/api/admin/exports",
			Domain:         "admin_exports",
			Tag:            TagConsoleAdmin,
			Summary:        "分页查询本人发起的管理端快照导出记录",
			Description:    "严格按发起人本人隔离（含站长亦不可查看他人导出），过滤当前已失权模块并实时投影文件到期与撤权状态。",
			AdminScope:     models.AdminExports,
			Parameters:     consoleExportsQueryParams(models.ExportScopeAdmin),
			ResponseSchema: "EnvelopeConsoleExportPage",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:             "adminGetExport",
			Method:         http.MethodGet,
			Path:           "/api/admin/exports/{exportId}",
			Domain:         "admin_exports",
			Tag:            TagConsoleAdmin,
			Summary:        "查看单条本人发起的管理端快照导出详情",
			Description:    "仅发起人本人可见且需持续具备源模块权限；他人、跨视角或无权访问返回 404。",
			AdminScope:     models.AdminExports,
			Parameters:     extractPathParams("/api/admin/exports/{exportId}"),
			ResponseSchema: "EnvelopeConsoleExportRecord",
			SuccessStatus:  http.StatusOK,
		},
		{
			ID:                  "adminDownloadExport",
			Method:              http.MethodGet,
			Path:                "/api/admin/exports/{exportId}/download",
			Domain:              "admin_exports",
			Tag:                 TagConsoleAdmin,
			Summary:             "受控下载本人管理端快照导出成品",
			Description:         "校验本人归属、模块与导出撤权代次、非 Root 目标用户未升权以及实时到期状态；失权返 403，过期返 410 Gone，绝不复活旧任务。",
			AdminScope:          models.AdminExports,
			Parameters:          extractPathParams("/api/admin/exports/{exportId}/download"),
			ResponseContentType: "application/octet-stream",
			SuccessStatus:       http.StatusOK,
			ExtraResponses:      exportDownloadExtraResponses(),
		},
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

func adminTransactionsQueryParams() []Parameter {
	return []Parameter{
		queryParam("page", "页码（正整数，默认 1；超出末页时由服务端钳位到 total_pages）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "default": 1}, false, 1),
		queryParam("per_page", "每页条数（1..500，标准档位 50/200/500，默认 50；越界返回 400）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "maximum": 500, "default": 50}, false, 50),
		queryParam("flow", "按资金方向筛选（all/in/out，省略表示不限）。", Schema{"type": "string", "enum": []string{"all", "in", "out"}}, false, "all"),
		queryParam("reason", "按资金流水原因白名单筛选（禁止 order_paid 与 api_call）。", Schema{"type": "string", "enum": []string{"all", "topup", "plan_purchase", models.CreditReasonCdkRedeem, models.CreditReasonDonateReward, "domain_purchase", "rental", "exchange", "auto_exchange", "delivery", "refund", "compensation", models.CreditReasonManualAdjust}}, false, "all"),
		queryParam("q", "综合搜索关键字（匹配 ref_id、用户邮箱、关联订单号，正整数时额外精确匹配流水 id/user_id/operation_id；最长 200 字符）。", Schema{"type": "string", "maxLength": 200}, false, "JM2026"),
		queryParam("created_from", "创建时间起始边界（含，严格 RFC 3339 带时区绝对时刻）。", stringSchema("date-time"), false, "2026-05-01T00:00:00Z"),
		queryParam("created_before", "创建时间截止边界（不含，严格 RFC 3339 带时区绝对时刻，须晚于 created_from）。", stringSchema("date-time"), false, "2026-05-02T00:00:00Z"),
		queryParam("sort", "排序字段（默认 created_at，始终附加 id 作为平局决胜键）。", Schema{"type": "string", "enum": []string{"created_at", "delta_cents", "reason", "id"}, "default": "created_at"}, false, "created_at"),
		queryParam("direction", "排序方向（asc 或 desc，默认 desc）。", Schema{"type": "string", "enum": []string{"asc", "desc"}, "default": "desc"}, false, "desc"),
	}
}

func adminCDKsQueryParams() []Parameter {
	return []Parameter{
		queryParam("page", "页码（正整数，默认 1；超出末页时由服务端钳位到 total_pages）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "default": 1}, false, 1),
		queryParam("per_page", "每页条数（1..500，标准档位 50/200/500，默认 50；越界返回 400）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "maximum": 500, "default": 50}, false, 50),
		queryParam("type", "按兑换码类型筛选（all/balance/plan/addon）。", Schema{"type": "string", "enum": []string{"all", models.CDKTypeBalance, models.CDKTypePlan, models.CDKTypeAddon}}, false, "all"),
		queryParam("status", "按兑换码有效生命周期状态筛选（all/active/void/exhausted/expired）。", Schema{"type": "string", "enum": []string{"all", models.CDKStatusActive, models.CDKStatusVoid, "exhausted", "expired"}}, false, "all"),
		queryParam("q", "搜索关键字（仅匹配 code_prefix 与 batch，绝不匹配明文或哈希；最长 200 字符）。", Schema{"type": "string", "maxLength": 200}, false, "cdk-jovemail-"),
		queryParam("created_from", "创建时间起始边界（含，严格 RFC 3339 带时区绝对时刻）。", stringSchema("date-time"), false, "2026-05-01T00:00:00Z"),
		queryParam("created_before", "创建时间截止边界（不含，严格 RFC 3339 带时区绝对时刻，须晚于 created_from）。", stringSchema("date-time"), false, "2026-05-02T00:00:00Z"),
		queryParam("sort", "排序字段（默认 created_at，始终附加 id 作为平局决胜键）。", Schema{"type": "string", "enum": []string{"created_at", "redeem_count", "max_uses", "expires_at", "id"}, "default": "created_at"}, false, "created_at"),
		queryParam("direction", "排序方向（asc 或 desc，默认 desc）。", Schema{"type": "string", "enum": []string{"asc", "desc"}, "default": "desc"}, false, "desc"),
	}
}

func adminUsersQueryParams() []Parameter {
	return []Parameter{
		queryParam("page", "页码（正整数，默认 1；超出末页时由服务端钳位到 total_pages）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "default": 1}, false, 1),
		queryParam("per_page", "每页条数（1..500，标准档位 50/200/500，默认 50；越界返回 400）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "maximum": 500, "default": 50}, false, 50),
		queryParam("page_size", "兼容每页条数别名（1..500，与 per_page 同传时须一致）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "maximum": 500}, false, 50),
		queryParam("q", "综合搜索关键字（匹配邮箱、昵称、API Key 名称/前缀与精确正整数 ID；最长 200 字符）。", Schema{"type": "string", "maxLength": 200}, false, "user@example.test"),
		queryParam("search", "兼容搜索关键字别名。", Schema{"type": "string", "maxLength": 200}, false, ""),
		queryParam("role", "按账号角色筛选（all/admin/user）。", Schema{"type": "string", "enum": []string{"all", models.UserRoleAdmin, models.UserRoleUser}}, false, "all"),
		queryParam("status", "按启用状态筛选（all/enabled/disabled）。", Schema{"type": "string", "enum": []string{"all", "enabled", "disabled"}}, false, "all"),
		queryParam("plan_id", "按有效套餐筛选（all/free/none 或正整数套餐 ID）。", stringSchema(""), false, "all"),
		queryParam("created_from", "创建时间起始边界（含，严格 RFC 3339 带时区绝对时刻）。", stringSchema("date-time"), false, "2026-05-01T00:00:00Z"),
		queryParam("created_before", "创建时间截止边界（不含，严格 RFC 3339 带时区绝对时刻，须晚于 created_from）。", stringSchema("date-time"), false, "2026-05-02T00:00:00Z"),
		queryParam("sort", "排序字段（默认 created_at，始终附加 id 作为平局决胜键）。", Schema{"type": "string", "enum": []string{"created_at", "email", "used_today", "total_used", "last_used_at", "id"}, "default": "created_at"}, false, "created_at"),
		queryParam("direction", "排序方向（asc 或 desc，默认 desc）。", Schema{"type": "string", "enum": []string{"asc", "desc"}, "default": "desc"}, false, "desc"),
	}
}

func adminFeedbackTicketsQueryParams() []Parameter {
	return []Parameter{
		queryParam("page", "页码（正整数，默认 1；超出末页时由服务端钳位到 total_pages）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "default": 1}, false, 1),
		queryParam("per_page", "每页条数（1..500，标准档位 50/200/500，默认 50；越界返回 400）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "maximum": 500, "default": 50}, false, 50),
		queryParam("status", "按工单状态筛选（all/open/closed）。", Schema{"type": "string", "enum": []string{"all", models.FeedbackStatusOpen, models.FeedbackStatusClosed}}, false, "all"),
		queryParam("waiting", "按等待回复方筛选（all/admin/user）。", Schema{"type": "string", "enum": []string{"all", "admin", "user"}}, false, "all"),
		queryParam("q", "综合搜索关键字（仅匹配主题、用户邮箱与精确工单 ID，不搜正文；最长 200 字符）。", Schema{"type": "string", "maxLength": 200}, false, ""),
		queryParam("created_from", "创建时间起始边界（含，严格 RFC 3339 带时区绝对时刻）。", stringSchema("date-time"), false, "2026-05-01T00:00:00Z"),
		queryParam("created_before", "创建时间截止边界（不含，严格 RFC 3339 带时区绝对时刻，须晚于 created_from）。", stringSchema("date-time"), false, "2026-05-02T00:00:00Z"),
		queryParam("sort", "排序字段（默认 last_message_at，始终附加 id 作为平局决胜键）。", Schema{"type": "string", "enum": []string{"last_message_at", "created_at", "status", "id"}, "default": "last_message_at"}, false, "last_message_at"),
		queryParam("direction", "排序方向（asc 或 desc，默认 desc）。", Schema{"type": "string", "enum": []string{"asc", "desc"}, "default": "desc"}, false, "desc"),
	}
}

func adminAnnouncementsQueryParams() []Parameter {
	return []Parameter{
		queryParam("page", "页码（正整数，默认 1；超出末页时由服务端钳位到 total_pages）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "default": 1}, false, 1),
		queryParam("per_page", "每页条数（1..500，标准档位 50/200/500，默认 50；越界返回 400）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "maximum": 500, "default": 50}, false, 50),
		queryParam("q", "搜索关键字（仅匹配公告标题与精确 ID，不搜正文；最长 200 字符）。", Schema{"type": "string", "maxLength": 200}, false, ""),
		queryParam("created_from", "创建时间起始边界（含，严格 RFC 3339 带时区绝对时刻）。", stringSchema("date-time"), false, "2026-05-01T00:00:00Z"),
		queryParam("created_before", "创建时间截止边界（不含，严格 RFC 3339 带时区绝对时刻，须晚于 created_from）。", stringSchema("date-time"), false, "2026-05-02T00:00:00Z"),
		queryParam("sort", "排序字段（默认 created_at，始终附加 id 作为平局决胜键）。", Schema{"type": "string", "enum": []string{"created_at", "reader_count", "title", "id"}, "default": "created_at"}, false, "created_at"),
		queryParam("direction", "排序方向（asc 或 desc，默认 desc）。", Schema{"type": "string", "enum": []string{"asc", "desc"}, "default": "desc"}, false, "desc"),
	}
}

func adminShareLinksQueryParams() []Parameter {
	return []Parameter{
		queryParam("page", "页码（正整数，默认 1；超出末页时由服务端钳位到 total_pages）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "default": 1}, false, 1),
		queryParam("per_page", "每页条数（1..500，标准档位 50/200/500，默认 50；越界返回 400）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "maximum": 500, "default": 50}, false, 50),
		queryParam("status", "按分享状态筛选（all/active/revoked/expired）。", Schema{"type": "string", "enum": []string{"all", "active", "revoked", "expired"}}, false, "all"),
		queryParam("resource_type", "按资源类型筛选（all/mailbox/remote_connection）。", Schema{"type": "string", "enum": []string{"all", models.ShareResourceTypeMailbox, models.ShareResourceTypeRemoteConnection}}, false, "all"),
		queryParam("q", "综合搜索关键字（匹配前缀、所有者邮箱、目标邮箱与精确 ID，不搜备注明文；最长 200 字符）。", Schema{"type": "string", "maxLength": 200}, false, ""),
		queryParam("created_from", "创建时间起始边界（含，严格 RFC 3339 带时区绝对时刻）。", stringSchema("date-time"), false, "2026-05-01T00:00:00Z"),
		queryParam("created_before", "创建时间截止边界（不含，严格 RFC 3339 带时区绝对时刻，须晚于 created_from）。", stringSchema("date-time"), false, "2026-05-02T00:00:00Z"),
		queryParam("sort", "排序字段（默认 created_at，始终附加 id 作为平局决胜键）。", Schema{"type": "string", "enum": []string{"created_at", "expires_at", "access_count", "last_accessed_at", "id"}, "default": "created_at"}, false, "created_at"),
		queryParam("direction", "排序方向（asc 或 desc，默认 desc）。", Schema{"type": "string", "enum": []string{"asc", "desc"}, "default": "desc"}, false, "desc"),
	}
}

func adminWebhooksQueryParams() []Parameter {
	return []Parameter{
		queryParam("page", "页码（正整数，默认 1；超出末页时由服务端钳位到 total_pages）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "default": 1}, false, 1),
		queryParam("per_page", "每页条数（1..500，标准档位 50/200/500，默认 50；越界返回 400）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "maximum": 500, "default": 50}, false, 50),
		queryParam("status", "按端点状态筛选（all/enabled/disabled/failing）。", Schema{"type": "string", "enum": []string{"all", "enabled", "disabled", "failing"}}, false, "all"),
		queryParam("scope", "按监听范围筛选（any 表示不筛选；all/domain/mailbox 分别对应全站/域名/邮箱范围）。", Schema{"type": "string", "enum": []string{"any", models.WebhookScopeAll, models.WebhookScopeDomain, models.WebhookScopeMailbox}}, false, "any"),
		queryParam("q", "综合搜索关键字（匹配名称、URL、所有者邮箱、域名、邮箱与精确 ID，不搜密钥与载荷；最长 200 字符）。", Schema{"type": "string", "maxLength": 200}, false, ""),
		queryParam("created_from", "创建时间起始边界（含，严格 RFC 3339 带时区绝对时刻）。", stringSchema("date-time"), false, "2026-05-01T00:00:00Z"),
		queryParam("created_before", "创建时间截止边界（不含，严格 RFC 3339 带时区绝对时刻，须晚于 created_from）。", stringSchema("date-time"), false, "2026-05-02T00:00:00Z"),
		queryParam("sort", "排序字段（默认 created_at，始终附加 id 作为平局决胜键）。", Schema{"type": "string", "enum": []string{"created_at", "failure_count", "last_success_at", "last_failure_at", "id"}, "default": "created_at"}, false, "created_at"),
		queryParam("direction", "排序方向（asc 或 desc，默认 desc）。", Schema{"type": "string", "enum": []string{"asc", "desc"}, "default": "desc"}, false, "desc"),
	}
}

func adminAuditLogsQueryParams() []Parameter {
	return []Parameter{
		queryParam("page", "页码（正整数，默认 1；超出末页时由服务端钳位到 total_pages）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "default": 1}, false, 1),
		queryParam("per_page", "每页条数（1..500，标准档位 50/200/500，默认 50；越界返回 400）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "maximum": 500, "default": 50}, false, 50),
		queryParam("category", "按日志分类筛选（all/security/activity/system）。", Schema{"type": "string", "enum": []string{"all", "security", "activity", "system"}}, false, "all"),
		queryParam("severity", "按严重度筛选（all/critical/warning/info）。", Schema{"type": "string", "enum": []string{"all", "critical", "warning", "info"}}, false, "all"),
		queryParam("action", "按精确审计动作标识筛选（空或 all 表示不筛选）。", stringSchema(""), false, "all"),
		queryParam("target_type", "按目标类型筛选（空或 all 表示不筛选）。", stringSchema(""), false, "all"),
		queryParam("q", "综合搜索关键字（仅匹配动作、操作者、目标与精确 ID，严禁搜索 metadata 载荷；最长 200 字符）。", Schema{"type": "string", "maxLength": 200}, false, ""),
		queryParam("created_from", "创建时间起始边界（含，严格 RFC 3339 带时区绝对时刻）。", stringSchema("date-time"), false, "2026-05-01T00:00:00Z"),
		queryParam("created_before", "创建时间截止边界（不含，严格 RFC 3339 带时区绝对时刻，须晚于 created_from）。", stringSchema("date-time"), false, "2026-05-02T00:00:00Z"),
		queryParam("sort", "排序字段（默认 created_at，始终附加 id 作为平局决胜键）。", Schema{"type": "string", "enum": []string{"created_at", "severity", "category", "action", "id"}, "default": "created_at"}, false, "created_at"),
		queryParam("direction", "排序方向（asc 或 desc，默认 desc）。", Schema{"type": "string", "enum": []string{"asc", "desc"}, "default": "desc"}, false, "desc"),
	}
}

func appDonationsQueryParams() []Parameter {
	return []Parameter{
		queryParam("page", "页码（正整数，默认 1；超出末页时由服务端钳位到 total_pages）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "default": 1}, false, 1),
		queryParam("per_page", "每页条数（1..500，标准档位 50/200/500，默认 50；越界返回 400）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "maximum": 500, "default": 50}, false, 50),
		queryParam("status", "按捐域台账状态筛选（all/active/exited_user/exited_mx/exited_admin）。", Schema{"type": "string", "enum": []string{"all", models.DonateLedgerActive, models.DonateLedgerExitedUser, models.DonateLedgerExitedMX, models.DonateLedgerExitedAdmin}}, false, "all"),
		queryParam("event", "按捐域进度事件筛选（all/cooling/qualified/granted/paused/exited）。", Schema{"type": "string", "enum": []string{"all", "cooling", "qualified", "granted", "paused", "exited"}}, false, "all"),
		queryParam("q", "综合搜索关键字（匹配本人捐域域名与精确正整数台账 ID；最长 200 字符）。", Schema{"type": "string", "maxLength": 200}, false, "example.test"),
		queryParam("donation_id", "按单条台账正整数 ID 精确过滤（跨用户或不存在返回空集）。", Schema{"type": "integer", "format": "int64", "minimum": 1}, false, 1),
		queryParam("domain_id", "按域名正整数 ID 过滤。", Schema{"type": "integer", "format": "int64", "minimum": 1}, false, 1),
		queryParam("created_from", "创建时间起始边界（含，严格 RFC 3339 带时区绝对时刻）。", stringSchema("date-time"), false, "2026-05-01T00:00:00Z"),
		queryParam("created_before", "创建时间截止边界（不含，严格 RFC 3339 带时区绝对时刻，须晚于 created_from）。", stringSchema("date-time"), false, "2026-05-02T00:00:00Z"),
		queryParam("sort", "排序字段（默认 created_at，始终附加 id 作为平局决胜键）。", Schema{"type": "string", "enum": []string{"created_at", "eligible_from", "reward_cents", "status", "id"}, "default": "created_at"}, false, "created_at"),
		queryParam("direction", "排序方向（asc 或 desc，默认 desc）。", Schema{"type": "string", "enum": []string{"asc", "desc"}, "default": "desc"}, false, "desc"),
	}
}

func appBatchTasksQueryParams() []Parameter {
	return []Parameter{
		queryParam("page", "页码（正整数，默认 1；超出末页时由服务端钳位到 total_pages）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "default": 1}, false, 1),
		queryParam("per_page", "每页条数（1..500，标准档位 50/200/500，默认 50；越界返回 400）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "maximum": 500, "default": 50}, false, 50),
		queryParam("status", "按任务状态筛选（all/draft/partial/running/checking/completed/stopped）。", Schema{"type": "string", "enum": []string{"all", "draft", "partial", "running", "checking", "completed", "stopped"}}, false, "all"),
		queryParam("mode", "按核对模式筛选（all/precise/quick）。", Schema{"type": "string", "enum": []string{"all", "precise", "quick"}}, false, "all"),
		queryParam("q", "综合搜索关键字（匹配任务名称与精确正整数任务 ID；最长 200 字符）。", Schema{"type": "string", "maxLength": 200}, false, ""),
		queryParam("created_from", "创建时间起始边界（含，严格 RFC 3339 带时区绝对时刻）。", stringSchema("date-time"), false, "2026-05-01T00:00:00Z"),
		queryParam("created_before", "创建时间截止边界（不含，严格 RFC 3339 带时区绝对时刻，须晚于 created_from）。", stringSchema("date-time"), false, "2026-05-02T00:00:00Z"),
		queryParam("sort", "排序字段（默认 created_at，始终附加 id 作为平局决胜键）。", Schema{"type": "string", "enum": []string{"created_at", "updated_at", "status", "id"}, "default": "created_at"}, false, "created_at"),
		queryParam("direction", "排序方向（asc 或 desc，默认 desc）。", Schema{"type": "string", "enum": []string{"asc", "desc"}, "default": "desc"}, false, "desc"),
	}
}

func appBatchTaskItemsQueryParams() []Parameter {
	params := extractPathParams("/api/app/batch-tasks/{id}/items")
	return append(params,
		queryParam("page", "页码（正整数，默认 1；超出末页时由服务端钳位到 total_pages）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "default": 1}, false, 1),
		queryParam("per_page", "每页条数（1..500，标准档位 50/200/500，默认 50；越界返回 400）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "maximum": 500, "default": 50}, false, 50),
		queryParam("status", "按逐址状态筛选（all/pending/waiting/review/confirmed/missed/incomplete/stopped）。", Schema{"type": "string", "enum": []string{"all", "pending", "waiting", "review", "confirmed", "missed", "incomplete", "stopped"}}, false, "all"),
		queryParam("corrected", "按是否人工更正筛选（all/true/false）。", Schema{"type": "string", "enum": []string{"all", "true", "false"}}, false, "all"),
		queryParam("round_id", "按轮次正整数 ID 过滤。", Schema{"type": "integer", "format": "int64", "minimum": 1}, false, 1),
		queryParam("q", "综合搜索关键字（仅匹配邮箱地址与精确正整数目标 ID，不搜预期值与邮件内容；最长 200 字符）。", Schema{"type": "string", "maxLength": 200}, false, ""),
		queryParam("sort", "排序字段（默认 id，始终附加 id 作为平局决胜键）。", Schema{"type": "string", "enum": []string{"id", "email", "status"}, "default": "id"}, false, "id"),
		queryParam("direction", "排序方向（asc 或 desc，默认 asc）。", Schema{"type": "string", "enum": []string{"asc", "desc"}, "default": "asc"}, false, "asc"),
	)
}

func appTasksQueryParams() []Parameter {
	return []Parameter{
		queryParam("page", "页码（正整数，默认 1；超出末页时由服务端钳位到 total_pages）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "default": 1}, false, 1),
		queryParam("per_page", "每页条数（1..500，标准档位 50/200/500，默认 50；越界返回 400）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "maximum": 500, "default": 50}, false, 50),
		queryParam("kind", "按个人任务分类筛选（all/remote_refresh/remote_import/batch_review/export）。", Schema{"type": "string", "enum": []string{"all", "remote_refresh", "remote_import", "batch_review", "export"}}, false, "all"),
		queryParam("status", "按归一化任务状态筛选。", Schema{"type": "string", "enum": []string{"all", "queued", "running", "waiting_worker", "completed", "partial", "failed", "stopped", "expired"}}, false, "all"),
		queryParam("family", "按外部邮箱厂商筛选（all/outlook/gmail）。", Schema{"type": "string", "enum": []string{"all", "outlook", "gmail"}}, false, "all"),
		queryParam("q", "综合搜索关键字（匹配 task_ref、标题、厂商或精确正整数 source_id；最长 200 字符）。", Schema{"type": "string", "maxLength": 200}, false, ""),
		queryParam("created_from", "受理时间起始边界（含，严格 RFC 3339 带时区绝对时刻）。", stringSchema("date-time"), false, "2026-05-01T00:00:00Z"),
		queryParam("created_before", "受理时间截止边界（不含，严格 RFC 3339 带时区绝对时刻，须晚于 created_from）。", stringSchema("date-time"), false, "2026-05-02T00:00:00Z"),
		queryParam("sort", "排序字段（默认 accepted_at，稳定补键 accepted_at/kind/source_id）。", Schema{"type": "string", "enum": []string{"accepted_at", "updated_at", "status"}, "default": "accepted_at"}, false, "accepted_at"),
		queryParam("direction", "排序方向（asc 或 desc，默认 desc）。", Schema{"type": "string", "enum": []string{"asc", "desc"}, "default": "desc"}, false, "desc"),
	}
}

func adminTasksQueryParams() []Parameter {
	return []Parameter{
		queryParam("page", "页码（正整数，默认 1；超出末页时由服务端钳位到 total_pages）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "default": 1}, false, 1),
		queryParam("per_page", "每页条数（1..500，标准档位 50/200/500，默认 50；越界返回 400）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "maximum": 500, "default": 50}, false, 50),
		queryParam("kind", "按管理端任务分类筛选（all/domain_check/export）。", Schema{"type": "string", "enum": []string{"all", "domain_check", "export"}}, false, "all"),
		queryParam("status", "按归一化任务状态筛选。", Schema{"type": "string", "enum": []string{"all", "queued", "running", "waiting_worker", "completed", "partial", "failed", "stopped", "expired"}}, false, "all"),
		queryParam("origin", "按任务来源方式筛选（all/manual/system）。", Schema{"type": "string", "enum": []string{"all", "manual", "system"}}, false, "all"),
		queryParam("q", "综合搜索关键字（匹配 task_ref、标题、触发方式或精确正整数 source_id；最长 200 字符）。", Schema{"type": "string", "maxLength": 200}, false, ""),
		queryParam("created_from", "受理时间起始边界（含，严格 RFC 3339 带时区绝对时刻）。", stringSchema("date-time"), false, "2026-05-01T00:00:00Z"),
		queryParam("created_before", "受理时间截止边界（不含，严格 RFC 3339 带时区绝对时刻，须晚于 created_from）。", stringSchema("date-time"), false, "2026-05-02T00:00:00Z"),
		queryParam("sort", "排序字段（默认 accepted_at，稳定补键 accepted_at/kind/source_id）。", Schema{"type": "string", "enum": []string{"accepted_at", "updated_at", "status"}, "default": "accepted_at"}, false, "accepted_at"),
		queryParam("direction", "排序方向（asc 或 desc，默认 desc）。", Schema{"type": "string", "enum": []string{"asc", "desc"}, "default": "desc"}, false, "desc"),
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
	successContent := map[string]MediaContent{
		"application/json": {Schema: schemaRef(respSchema)},
	}
	if route.ResponseContentType != "" {
		successContent = map[string]MediaContent{
			route.ResponseContentType: {Schema: stringSchema("")},
		}
	}

	responses := map[string]OpenAPIResponse{
		jsonStatusKey(status): {
			Description: "成功",
			Content:     successContent,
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

	for code, resp := range route.ExtraResponses {
		responses[code] = resp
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

func exportCreateExtraResponses() map[string]OpenAPIResponse {
	return map[string]OpenAPIResponse{
		"200": {
			Description: "小量导出同步直出二进制附件流（XLSX 或 CSV），附带 private, no-store 与 nosniff 响应头。",
			Content: map[string]MediaContent{
				"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": {Schema: Schema{"type": "string", "format": "binary"}},
				"text/csv": {Schema: Schema{"type": "string", "format": "binary"}},
			},
		},
	}
}

func exportDownloadExtraResponses() map[string]OpenAPIResponse {
	return map[string]OpenAPIResponse{
		"200": {
			Description: "受控附件二进制下载流（XLSX 或 CSV）。",
			Content: map[string]MediaContent{
				"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": {Schema: Schema{"type": "string", "format": "binary"}},
				"text/csv":                 {Schema: Schema{"type": "string", "format": "binary"}},
				"application/octet-stream": {Schema: Schema{"type": "string", "format": "binary"}},
			},
		},
		"410": {
			Description: "导出成品已过期（EXPORT_FILE_EXPIRED），即使物理清理尚未运行也立即拒绝下载。",
			Content: map[string]MediaContent{
				"application/json": {Schema: schemaRef("ConsoleErrorEnvelope")},
			},
		},
	}
}

func consoleExportsQueryParams(scope string) []Parameter {
	resources := []string{models.ExportResourceAppBatchResults}
	if scope == models.ExportScopeAdmin {
		resources = []string{
			models.ExportResourceAdminUsers,
			models.ExportResourceAdminOrders,
			models.ExportResourceAdminTransactions,
			models.ExportResourceAdminDonateLedgers,
			models.ExportResourceAdminRemoteInventory,
			models.ExportResourceAdminAuditLogs,
		}
	}
	return []Parameter{
		queryParam("resource", "按规范数据集过滤（可选）。", Schema{"type": "string", "enum": resources}, false, resources[0]),
		queryParam("page", "页码（正整数，默认 1）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "default": 1}, false, 1),
		queryParam("per_page", "每页条数（1..100，默认 20）。", Schema{"type": "integer", "format": "int32", "minimum": 1, "maximum": 100, "default": 20}, false, 20),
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
		"ConsoleErrorEnvelope": internalEnvelope(Schema{
			"nullable":             true,
			"additionalProperties": true,
		}),
		"SettingsVersionConflictData": objectSchema([]string{"current_version", "latest"}, map[string]any{
			"current_version": integerSchema("int64"),
			"latest": Schema{
				"type":                 "object",
				"additionalProperties": true,
				"description":          "服务端当前生效的安全基线快照（绝不含敏感密钥）。",
			},
		}),
		"ConfigFieldDiff": objectSchema([]string{"field"}, map[string]any{
			"field":  stringSchema(""),
			"before": Schema{"nullable": true},
			"after":  Schema{"nullable": true},
		}),
		"ConfigHistorySummary": objectSchema(
			[]string{"version", "schema_version", "actor_id", "actor_email", "saved_at", "change_count", "changes"},
			map[string]any{
				"version":               Schema{"type": "integer", "format": "int64", "minimum": 1},
				"schema_version":        integerSchema("int32"),
				"actor_id":              integerSchema("uint64"),
				"actor_email":           stringSchema(""),
				"saved_at":              stringSchema("date-time"),
				"benefit_id":            nullable(integerSchema("uint64")),
				"benefit_version_no":    integerSchema("int64"),
				"restored_from_version": nullable(integerSchema("int64")),
				"change_count":          integerSchema("int32"),
				"changes":               arraySchema(schemaRef("ConfigFieldDiff")),
			},
		),
		"ConfigHistoryListData": objectSchema([]string{"items"}, map[string]any{
			"items": arraySchema(schemaRef("ConfigHistorySummary")),
		}),
		"EnvelopeConfigHistoryList": internalEnvelope(schemaRef("ConfigHistoryListData")),
		"DonateRewardSafeSnapshot": objectSchema(
			[]string{"min_stay_days", "commitment_days", "repair_days", "violation_days", "exit_limit", "machine_json"},
			map[string]any{
				"min_stay_days":   integerSchema("int32"),
				"commitment_days": integerSchema("int32"),
				"repair_days":     integerSchema("int32"),
				"violation_days":  integerSchema("int32"),
				"exit_limit":      integerSchema("int32"),
				"machine_json":    stringSchema(""),
			},
		),
		"DonateRewardSettings": objectSchema(
			[]string{"version", "min_stay_days", "commitment_days", "repair_days", "violation_days", "exit_limit", "machine_json"},
			map[string]any{
				"version":         Schema{"type": "integer", "format": "int64", "minimum": 1},
				"min_stay_days":   integerSchema("int32"),
				"commitment_days": integerSchema("int32"),
				"repair_days":     integerSchema("int32"),
				"violation_days":  integerSchema("int32"),
				"exit_limit":      integerSchema("int32"),
				"machine_json":    stringSchema(""),
				"updated_at":      stringSchema("date-time"),
			},
		),
		"EnvelopeDonateRewardSettings": internalEnvelope(schemaRef("DonateRewardSettings")),
		"DonateRewardSettingsUpdateRequest": objectSchema(
			[]string{"expected_version", "min_stay_days", "commitment_days", "repair_days", "violation_days", "exit_limit", "machine_json"},
			map[string]any{
				"expected_version":      Schema{"type": "integer", "format": "int64", "minimum": 1},
				"restored_from_version": nullable(Schema{"type": "integer", "format": "int64", "minimum": 1}),
				"min_stay_days":         integerSchema("int32"),
				"commitment_days":       integerSchema("int32"),
				"repair_days":           integerSchema("int32"),
				"violation_days":        integerSchema("int32"),
				"exit_limit":            integerSchema("int32"),
				"machine_json":          stringSchema(""),
			},
		),
		"DonateRewardHistoryDetail": objectSchema(
			[]string{"version", "schema_version", "actor_id", "actor_email", "saved_at", "snapshot", "changes"},
			map[string]any{
				"version":               Schema{"type": "integer", "format": "int64", "minimum": 1},
				"schema_version":        integerSchema("int32"),
				"actor_id":              integerSchema("uint64"),
				"actor_email":           stringSchema(""),
				"saved_at":              stringSchema("date-time"),
				"restored_from_version": nullable(integerSchema("int64")),
				"previous_version":      nullable(integerSchema("int64")),
				"snapshot":              schemaRef("DonateRewardSafeSnapshot"),
				"changes":               arraySchema(schemaRef("ConfigFieldDiff")),
			},
		),
		"EnvelopeDonateRewardHistoryDetail": internalEnvelope(schemaRef("DonateRewardHistoryDetail")),
		"AdminMailPlaneFamily": objectSchema([]string{"family", "sell_enabled", "reclaim_hours"}, map[string]any{
			"family":        stringSchema(""),
			"sell_enabled":  boolSchema(),
			"bind_enabled":  boolSchema(),
			"reclaim_hours": integerSchema("int32"),
		}),
		"AdminMailPlaneFamilyPatch": objectSchema([]string{"family"}, map[string]any{
			"family":        stringSchema(""),
			"sell_enabled":  boolSchema(),
			"bind_enabled":  boolSchema(),
			"reclaim_hours": integerSchema("int32"),
		}),
		"MailPlanesSafeSnapshot": objectSchema(
			[]string{"domain_enabled", "advanced_enabled", "advanced_buy_min", "advanced_buy_max", "domain_buy_min", "domain_buy_max", "domain_ttl_min_hours", "domain_ttl_max_hours", "families"},
			map[string]any{
				"domain_enabled":       boolSchema(),
				"advanced_enabled":     boolSchema(),
				"advanced_buy_min":     integerSchema("int32"),
				"advanced_buy_max":     integerSchema("int32"),
				"domain_buy_min":       integerSchema("int32"),
				"domain_buy_max":       integerSchema("int32"),
				"domain_ttl_min_hours": integerSchema("int32"),
				"domain_ttl_max_hours": integerSchema("int32"),
				"families":             arraySchema(schemaRef("AdminMailPlaneFamily")),
			},
		),
		"AdminMailPlaneSettings": objectSchema(
			[]string{"version", "domain_unit_cents", "domain_enabled", "advanced_enabled", "advanced_buy_min", "advanced_buy_max", "domain_buy_min", "domain_buy_max", "domain_ttl_min_hours", "domain_ttl_max_hours", "families"},
			map[string]any{
				"version":              Schema{"type": "integer", "format": "int64", "minimum": 1},
				"domain_unit_cents":    integerSchema("int64"),
				"domain_enabled":       boolSchema(),
				"advanced_enabled":     boolSchema(),
				"advanced_buy_min":     integerSchema("int32"),
				"advanced_buy_max":     integerSchema("int32"),
				"domain_buy_min":       integerSchema("int32"),
				"domain_buy_max":       integerSchema("int32"),
				"domain_ttl_min_hours": integerSchema("int32"),
				"domain_ttl_max_hours": integerSchema("int32"),
				"families":             arraySchema(schemaRef("AdminMailPlaneFamily")),
				"updated_at":           stringSchema("date-time"),
			},
		),
		"EnvelopeAdminMailPlaneSettings": internalEnvelope(schemaRef("AdminMailPlaneSettings")),
		"AdminMailPlaneSettingsPatchRequest": objectSchema([]string{"expected_version"}, map[string]any{
			"expected_version":      Schema{"type": "integer", "format": "int64", "minimum": 1},
			"restored_from_version": nullable(Schema{"type": "integer", "format": "int64", "minimum": 1}),
			"domain_enabled":        boolSchema(),
			"advanced_enabled":      boolSchema(),
			"advanced_buy_min":      integerSchema("int32"),
			"advanced_buy_max":      integerSchema("int32"),
			"domain_buy_min":        integerSchema("int32"),
			"domain_buy_max":        integerSchema("int32"),
			"domain_ttl_min_hours":  integerSchema("int32"),
			"domain_ttl_max_hours":  integerSchema("int32"),
			"families":              arraySchema(schemaRef("AdminMailPlaneFamilyPatch")),
		}),
		"MailPlanesHistoryDetail": objectSchema(
			[]string{"version", "schema_version", "actor_id", "actor_email", "saved_at", "snapshot", "changes"},
			map[string]any{
				"version":               Schema{"type": "integer", "format": "int64", "minimum": 1},
				"schema_version":        integerSchema("int32"),
				"actor_id":              integerSchema("uint64"),
				"actor_email":           stringSchema(""),
				"saved_at":              stringSchema("date-time"),
				"restored_from_version": nullable(integerSchema("int64")),
				"previous_version":      nullable(integerSchema("int64")),
				"snapshot":              schemaRef("MailPlanesSafeSnapshot"),
				"changes":               arraySchema(schemaRef("ConfigFieldDiff")),
			},
		),
		"EnvelopeMailPlanesHistoryDetail": internalEnvelope(schemaRef("MailPlanesHistoryDetail")),
		"PlanSafeSnapshot": objectSchema(
			[]string{"code", "name", "tagline", "sort_order", "is_active", "featured", "listed", "price_monthly_cents", "price_quarterly_cents", "price_yearly_cents", "duration_days", "tier", "domain_free_monthly", "rental_discount_bps", "quota_json"},
			map[string]any{
				"code":                  stringSchema(""),
				"name":                  stringSchema(""),
				"tagline":               stringSchema(""),
				"sort_order":            integerSchema("int32"),
				"is_active":             boolSchema(),
				"featured":              boolSchema(),
				"listed":                boolSchema(),
				"price_monthly_cents":   integerSchema("int64"),
				"price_quarterly_cents": integerSchema("int64"),
				"price_yearly_cents":    integerSchema("int64"),
				"duration_days":         integerSchema("int64"),
				"tier":                  integerSchema("int32"),
				"domain_free_monthly":   integerSchema("int64"),
				"rental_discount_bps":   integerSchema("int64"),
				"quota_json":            stringSchema(""),
			},
		),
		"AdminPlan": objectSchema(
			[]string{"id", "version", "code", "name", "tagline", "sort_order", "is_active", "featured", "listed", "price_monthly_cents", "price_quarterly_cents", "price_yearly_cents", "quota_json", "duration_days", "tier", "domain_free_monthly", "rental_discount_bps"},
			map[string]any{
				"id":                         integerSchema("uint64"),
				"version":                    Schema{"type": "integer", "format": "int64", "minimum": 1},
				"code":                       stringSchema(""),
				"name":                       stringSchema(""),
				"tagline":                    stringSchema(""),
				"sort_order":                 integerSchema("int32"),
				"is_active":                  boolSchema(),
				"featured":                   boolSchema(),
				"listed":                     boolSchema(),
				"price_monthly_cents":        integerSchema("int64"),
				"price_quarterly_cents":      integerSchema("int64"),
				"price_yearly_cents":         integerSchema("int64"),
				"quota_json":                 stringSchema(""),
				"duration_days":              integerSchema("int64"),
				"tier":                       integerSchema("int32"),
				"domain_free_monthly":        integerSchema("int64"),
				"rental_discount_bps":        integerSchema("int64"),
				"current_benefit_id":         nullable(integerSchema("uint64")),
				"current_benefit_version_no": integerSchema("int64"),
				"created_at":                 stringSchema("date-time"),
				"updated_at":                 stringSchema("date-time"),
			},
		),
		"AdminPlanListData": objectSchema([]string{"plans"}, map[string]any{
			"plans": arraySchema(schemaRef("AdminPlan")),
		}),
		"EnvelopeAdminPlanList": internalEnvelope(schemaRef("AdminPlanListData")),
		"EnvelopeAdminPlan":     internalEnvelope(schemaRef("AdminPlan")),
		"AdminPlanCreateRequest": objectSchema([]string{"code"}, map[string]any{
			"code":                  stringSchema(""),
			"name":                  stringSchema(""),
			"tagline":               stringSchema(""),
			"sort_order":            integerSchema("int32"),
			"is_active":             boolSchema(),
			"featured":              boolSchema(),
			"listed":                boolSchema(),
			"price_monthly_cents":   integerSchema("int64"),
			"price_quarterly_cents": integerSchema("int64"),
			"price_yearly_cents":    integerSchema("int64"),
			"quota_json":            stringSchema(""),
			"duration_days":         integerSchema("int64"),
			"tier":                  integerSchema("int32"),
			"domain_free_monthly":   integerSchema("int64"),
			"rental_discount_bps":   integerSchema("int64"),
		}),
		"AdminPlanPatchRequest": objectSchema([]string{"expected_version"}, map[string]any{
			"expected_version":      Schema{"type": "integer", "format": "int64", "minimum": 1},
			"restored_from_version": nullable(Schema{"type": "integer", "format": "int64", "minimum": 1}),
			"code":                  stringSchema(""),
			"name":                  stringSchema(""),
			"tagline":               stringSchema(""),
			"sort_order":            integerSchema("int32"),
			"is_active":             boolSchema(),
			"featured":              boolSchema(),
			"listed":                boolSchema(),
			"price_monthly_cents":   integerSchema("int64"),
			"price_quarterly_cents": integerSchema("int64"),
			"price_yearly_cents":    integerSchema("int64"),
			"quota_json":            stringSchema(""),
			"duration_days":         integerSchema("int64"),
			"tier":                  integerSchema("int32"),
			"domain_free_monthly":   integerSchema("int64"),
			"rental_discount_bps":   integerSchema("int64"),
		}),
		"PlanHistoryDetail": objectSchema(
			[]string{"version", "schema_version", "actor_id", "actor_email", "saved_at", "snapshot", "changes"},
			map[string]any{
				"version":               Schema{"type": "integer", "format": "int64", "minimum": 1},
				"schema_version":        integerSchema("int32"),
				"actor_id":              integerSchema("uint64"),
				"actor_email":           stringSchema(""),
				"saved_at":              stringSchema("date-time"),
				"benefit_id":            nullable(integerSchema("uint64")),
				"benefit_version_no":    integerSchema("int64"),
				"restored_from_version": nullable(integerSchema("int64")),
				"previous_version":      nullable(integerSchema("int64")),
				"snapshot":              schemaRef("PlanSafeSnapshot"),
				"changes":               arraySchema(schemaRef("ConfigFieldDiff")),
			},
		),
		"EnvelopePlanHistoryDetail": internalEnvelope(schemaRef("PlanHistoryDetail")),
		"AdminBillingRules": objectSchema(
			[]string{"version", "domain_unit_cents", "outlook_unit_cents", "api_pack_cents", "api_pack_calls", "topup_cents"},
			map[string]any{
				"version":            Schema{"type": "integer", "format": "int64", "minimum": 1},
				"domain_unit_cents":  integerSchema("int64"),
				"outlook_unit_cents": integerSchema("int64"),
				"api_pack_cents":     integerSchema("int64"),
				"api_pack_calls":     integerSchema("int64"),
				"topup_cents":        integerSchema("int64"),
				"updated_at":         stringSchema("date-time"),
			},
		),
		"EnvelopeAdminBillingRules": internalEnvelope(schemaRef("AdminBillingRules")),
		"AdminBillingRulesPatchRequest": objectSchema([]string{"expected_version"}, map[string]any{
			"expected_version":   Schema{"type": "integer", "format": "int64", "minimum": 1},
			"domain_unit_cents":  integerSchema("int64"),
			"outlook_unit_cents": integerSchema("int64"),
			"api_pack_cents":     integerSchema("int64"),
			"api_pack_calls":     integerSchema("int64"),
			"topup_cents":        integerSchema("int64"),
		}),
		"AdminPaymentSettings": objectSchema(
			[]string{"version", "epay_gateway_url", "epay_pid", "epay_key_set", "epay_channel", "manual_claim_note"},
			map[string]any{
				"version":           Schema{"type": "integer", "format": "int64", "minimum": 1},
				"epay_gateway_url":  stringSchema(""),
				"epay_pid":          stringSchema(""),
				"epay_key_set":      boolSchema(),
				"epay_channel":      stringSchema(""),
				"manual_claim_note": stringSchema(""),
				"updated_at":        stringSchema("date-time"),
			},
		),
		"EnvelopeAdminPaymentSettings": internalEnvelope(schemaRef("AdminPaymentSettings")),
		"AdminPaymentSettingsPatchRequest": objectSchema([]string{"expected_version"}, map[string]any{
			"expected_version":  Schema{"type": "integer", "format": "int64", "minimum": 1},
			"epay_gateway_url":  stringSchema(""),
			"epay_pid":          stringSchema(""),
			"epay_key":          stringSchema(""),
			"clear_epay_key":    boolSchema(),
			"epay_channel":      stringSchema(""),
			"manual_claim_note": stringSchema(""),
		}),
		"AdminRegistrationSettings": objectSchema(
			[]string{"version", "registration_open", "email_registration_enabled", "email_verification_mode", "internal_sender_prefix", "smtp_host", "smtp_port", "smtp_security", "smtp_username", "smtp_password_set", "smtp_from_name", "smtp_from_email", "email_delivery_ready"},
			map[string]any{
				"version":                       Schema{"type": "integer", "format": "int64", "minimum": 1},
				"registration_open":             boolSchema(),
				"email_registration_enabled":    boolSchema(),
				"email_verification_mode":       Schema{"type": "string", "enum": []string{models.EmailVerificationModeInternal, models.EmailVerificationModeSMTP}},
				"internal_sender_prefix":        stringSchema(""),
				"smtp_host":                     stringSchema(""),
				"smtp_port":                     integerSchema("int32"),
				"smtp_security":                 Schema{"type": "string", "enum": []string{models.SMTPSecurityNone, models.SMTPSecuritySTARTTLS, models.SMTPSecurityTLS}},
				"smtp_username":                 stringSchema(""),
				"smtp_password_set":             boolSchema(),
				"smtp_from_name":                stringSchema(""),
				"smtp_from_email":               stringSchema(""),
				"email_delivery_ready":          boolSchema(),
				"email_delivery_tested_at":      nullable(stringSchema("date-time")),
				"email_delivery_test_recipient": stringSchema(""),
				"updated_at":                    stringSchema("date-time"),
			},
		),
		"EnvelopeAdminRegistrationSettings": internalEnvelope(schemaRef("AdminRegistrationSettings")),
		"AdminRegistrationSettingsPatchRequest": objectSchema([]string{"expected_version"}, map[string]any{
			"expected_version":           Schema{"type": "integer", "format": "int64", "minimum": 1},
			"registration_open":          boolSchema(),
			"email_registration_enabled": boolSchema(),
			"email_verification_mode":    Schema{"type": "string", "enum": []string{models.EmailVerificationModeInternal, models.EmailVerificationModeSMTP}},
			"internal_sender_prefix":     stringSchema(""),
			"smtp_host":                  stringSchema(""),
			"smtp_port":                  integerSchema("int32"),
			"smtp_security":              Schema{"type": "string", "enum": []string{models.SMTPSecurityNone, models.SMTPSecuritySTARTTLS, models.SMTPSecurityTLS}},
			"smtp_username":              stringSchema(""),
			"smtp_password":              stringSchema(""),
			"clear_smtp_password":        boolSchema(),
			"smtp_from_name":             stringSchema(""),
			"smtp_from_email":            stringSchema(""),
		}),
		"AdminRegistrationTestEmailSettingsDraft": objectSchema(nil, map[string]any{
			"registration_open":          boolSchema(),
			"email_registration_enabled": boolSchema(),
			"email_verification_mode":    Schema{"type": "string", "enum": []string{models.EmailVerificationModeInternal, models.EmailVerificationModeSMTP}},
			"internal_sender_prefix":     stringSchema(""),
			"smtp_host":                  stringSchema(""),
			"smtp_port":                  integerSchema("int32"),
			"smtp_security":              Schema{"type": "string", "enum": []string{models.SMTPSecurityNone, models.SMTPSecuritySTARTTLS, models.SMTPSecurityTLS}},
			"smtp_username":              stringSchema(""),
			"smtp_password":              stringSchema(""),
			"clear_smtp_password":        boolSchema(),
			"smtp_from_name":             stringSchema(""),
			"smtp_from_email":            stringSchema(""),
		}),
		"AdminRegistrationTestEmailRequest": objectSchema([]string{"recipient"}, map[string]any{
			"recipient": stringSchema("email"),
			"settings":  schemaRef("AdminRegistrationTestEmailSettingsDraft"),
		}),
		"AdminRegistrationTestEmailResponse": objectSchema(
			[]string{"version", "registration_open", "email_registration_enabled", "email_verification_mode", "email_delivery_ready", "tested_mode"},
			map[string]any{
				"version":                       Schema{"type": "integer", "format": "int64", "minimum": 1},
				"registration_open":             boolSchema(),
				"email_registration_enabled":    boolSchema(),
				"email_verification_mode":       stringSchema(""),
				"internal_sender_prefix":        stringSchema(""),
				"smtp_host":                     stringSchema(""),
				"smtp_port":                     integerSchema("int32"),
				"smtp_security":                 stringSchema(""),
				"smtp_username":                 stringSchema(""),
				"smtp_password_set":             boolSchema(),
				"smtp_from_name":                stringSchema(""),
				"smtp_from_email":               stringSchema(""),
				"email_delivery_ready":          boolSchema(),
				"email_delivery_tested_at":      nullable(stringSchema("date-time")),
				"email_delivery_test_recipient": stringSchema(""),
				"updated_at":                    stringSchema("date-time"),
				"tested_mode":                   stringSchema(""),
				"delivery_id":                   stringSchema(""),
				"email_delivery_status":         stringSchema(""),
				"email_delivery_stage":          stringSchema(""),
				"email_delivery_error":          stringSchema(""),
				"sent":                          boolSchema(),
			},
		),
		"EnvelopeAdminRegistrationTestEmail": internalEnvelope(schemaRef("AdminRegistrationTestEmailResponse")),
		"AdminLoginSecurity": objectSchema(
			[]string{"version", "turnstile_enabled", "turnstile_site_key", "turnstile_secret_key_set", "passkey_enabled"},
			map[string]any{
				"version":                  Schema{"type": "integer", "format": "int64", "minimum": 1},
				"turnstile_enabled":        boolSchema(),
				"turnstile_site_key":       stringSchema(""),
				"turnstile_secret_key_set": boolSchema(),
				"passkey_enabled":          boolSchema(),
				"updated_at":               stringSchema("date-time"),
			},
		),
		"EnvelopeAdminLoginSecurity": internalEnvelope(schemaRef("AdminLoginSecurity")),
		"AdminLoginSecurityPatchRequest": objectSchema([]string{"expected_version"}, map[string]any{
			"expected_version":           Schema{"type": "integer", "format": "int64", "minimum": 1},
			"turnstile_enabled":          boolSchema(),
			"turnstile_site_key":         stringSchema(""),
			"turnstile_secret_key":       stringSchema(""),
			"clear_turnstile_secret_key": boolSchema(),
			"passkey_enabled":            boolSchema(),
		}),
		"AdminOAuthProvider": objectSchema(
			[]string{"provider", "name", "enabled", "configured", "auth_url", "version", "client_secret_set"},
			map[string]any{
				"provider":          stringSchema(""),
				"name":              stringSchema(""),
				"enabled":           boolSchema(),
				"configured":        boolSchema(),
				"auth_url":          stringSchema(""),
				"version":           Schema{"type": "integer", "format": "int64", "minimum": 0},
				"client_id":         stringSchema(""),
				"client_secret":     stringSchema(""),
				"client_secret_set": boolSchema(),
				"redirect_url":      stringSchema(""),
			},
		),
		"EnvelopeAdminOAuthProvider":     internalEnvelope(schemaRef("AdminOAuthProvider")),
		"EnvelopeAdminOAuthProviderList": internalEnvelope(arraySchema(schemaRef("AdminOAuthProvider"))),
		"AdminOAuthProviderPatchRequest": objectSchema([]string{"expected_version"}, map[string]any{
			"expected_version":    Schema{"type": "integer", "format": "int64", "minimum": 0},
			"client_id":           stringSchema(""),
			"client_secret":       stringSchema(""),
			"clear_client_secret": boolSchema(),
			"redirect_url":        stringSchema(""),
			"enabled":             boolSchema(),
		}),
		"AdminQuotaSettings": objectSchema(
			[]string{"id", "version", "public_domain_mailbox_limit", "user_daily_public_mailbox_limit", "require_public_domain_for_quota", "enable_user_onboarding", "storage_warn_percent", "export_retention_hours", "business_timezone"},
			map[string]any{
				"id":                              integerSchema("uint64"),
				"version":                         Schema{"type": "integer", "format": "int64", "minimum": 1},
				"public_domain_mailbox_limit":     integerSchema("int64"),
				"user_daily_public_mailbox_limit": integerSchema("int64"),
				"require_public_domain_for_quota": boolSchema(),
				"enable_user_onboarding":          boolSchema(),
				"storage_warn_percent":            integerSchema("int32"),
				"storage_warn_message":            stringSchema(""),
				"export_retention_hours":          Schema{"type": "integer", "format": "int32", "minimum": 1, "maximum": 168, "default": 24, "description": "后台导出成品保留小时数（范围 1..168，默认 24，到期自动清理）。"},
				"business_timezone":               Schema{"type": "string", "readOnly": true, "description": "站点业务时区（只读，禁止通过全局配额设置接口修改）。"},
				"calendar_source":                 Schema{"type": "string", "readOnly": true},
				"calendar_confirmed_at":           nullable(stringSchema("date-time")),
				"created_at":                      stringSchema("date-time"),
				"updated_at":                      stringSchema("date-time"),
			},
		),
		"EnvelopeAdminQuotaSettings": internalEnvelope(schemaRef("AdminQuotaSettings")),
		"AdminQuotaSettingsPatchRequest": objectSchema([]string{"expected_version"}, map[string]any{
			"expected_version":                Schema{"type": "integer", "format": "int64", "minimum": 1},
			"public_domain_mailbox_limit":     integerSchema("int64"),
			"user_daily_public_mailbox_limit": integerSchema("int64"),
			"require_public_domain_for_quota": boolSchema(),
			"enable_user_onboarding":          boolSchema(),
			"storage_warn_percent":            integerSchema("int32"),
			"storage_warn_message":            stringSchema(""),
			"export_retention_hours":          Schema{"type": "integer", "format": "int32", "minimum": 1, "maximum": 168},
		}),
		"AdminDomainCheckSettings": objectSchema(
			[]string{"id", "version", "enabled", "interval_minutes", "timeout_ms", "max_concurrency", "resolver_list_json", "resolvers", "check_inactive", "failure_threshold", "recovery_threshold"},
			map[string]any{
				"id":                 integerSchema("uint64"),
				"version":            Schema{"type": "integer", "format": "int64", "minimum": 1},
				"enabled":            boolSchema(),
				"interval_minutes":   integerSchema("int32"),
				"timeout_ms":         integerSchema("int32"),
				"max_concurrency":    integerSchema("int32"),
				"resolver_list_json": stringSchema(""),
				"resolvers":          arraySchema(stringSchema("")),
				"check_inactive":     boolSchema(),
				"failure_threshold":  integerSchema("int32"),
				"recovery_threshold": integerSchema("int32"),
				"last_run_at":        nullable(stringSchema("date-time")),
				"next_run_at":        nullable(stringSchema("date-time")),
				"created_at":         stringSchema("date-time"),
				"updated_at":         stringSchema("date-time"),
			},
		),
		"EnvelopeAdminDomainCheckSettings": internalEnvelope(schemaRef("AdminDomainCheckSettings")),
		"AdminDomainCheckSettingsPatchRequest": objectSchema([]string{"expected_version"}, map[string]any{
			"expected_version":   Schema{"type": "integer", "format": "int64", "minimum": 1},
			"enabled":            boolSchema(),
			"interval_minutes":   integerSchema("int32"),
			"timeout_ms":         integerSchema("int32"),
			"max_concurrency":    integerSchema("int32"),
			"resolvers":          arraySchema(stringSchema("")),
			"resolver_list_json": stringSchema(""),
			"check_inactive":     boolSchema(),
			"failure_threshold":  integerSchema("int32"),
			"recovery_threshold": integerSchema("int32"),
		}),
		"ConsoleGenericData": {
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
				"effective_benefit_id":      nullable(integerSchema("uint64")),
				"effective_segment_end":     nullable(stringSchema("date-time")),
				"effective_timed_queue_end": nullable(stringSchema("date-time")),
				"has_permanent_base":        boolSchema(),
				"next_change_at":            nullable(stringSchema("date-time")),
				"quota_overrides":           arraySchema(schemaRef("QuotaOverrideItem")),
				"created_at":                stringSchema("date-time"),
				"updated_at":                stringSchema("date-time"),
			},
		),
		"EnvelopeAdminUser": internalEnvelope(schemaRef("AdminUser")),
		"AdminUserSummary": objectSchema([]string{"total", "enabled", "disabled", "admin", "user"}, map[string]any{
			"total":    integerSchema("int64"),
			"enabled":  integerSchema("int64"),
			"disabled": integerSchema("int64"),
			"admin":    integerSchema("int64"),
			"user":     integerSchema("int64"),
		}),
		"AdminUserPlanOption": objectSchema([]string{"id", "code", "name"}, map[string]any{
			"id":   integerSchema("uint64"),
			"code": stringSchema(""),
			"name": stringSchema(""),
		}),
		"AdminUserPage": objectSchema([]string{"items", "page", "per_page", "total", "total_pages", "summary"}, map[string]any{
			"items":        arraySchema(schemaRef("AdminUser")),
			"page":         integerSchema("int32"),
			"per_page":     integerSchema("int32"),
			"total":        integerSchema("int64"),
			"total_pages":  integerSchema("int32"),
			"summary":      schemaRef("AdminUserSummary"),
			"plan_options": arraySchema(schemaRef("AdminUserPlanOption")),
		}),
		"EnvelopeAdminUserPage": internalEnvelope(schemaRef("AdminUserPage")),
		"AdminFeedbackTicketItem": objectSchema(
			[]string{"id", "subject", "status", "last_author_role", "created_at", "user_id", "user_email", "has_admin_reply"},
			map[string]any{
				"id":               integerSchema("uint64"),
				"subject":          stringSchema(""),
				"status":           Schema{"type": "string", "enum": []string{models.FeedbackStatusOpen, models.FeedbackStatusClosed}},
				"last_author_role": stringSchema(""),
				"last_message_at":  nullable(stringSchema("date-time")),
				"closed_at":        nullable(stringSchema("date-time")),
				"created_at":       stringSchema("date-time"),
				"user_id":          integerSchema("uint64"),
				"user_email":       stringSchema(""),
				"waiting":          stringSchema(""),
				"has_admin_reply":  boolSchema(),
			},
		),
		"AdminFeedbackSummary": objectSchema([]string{"total", "open", "closed", "waiting_admin", "waiting_user"}, map[string]any{
			"total":         integerSchema("int64"),
			"open":          integerSchema("int64"),
			"closed":        integerSchema("int64"),
			"waiting_admin": integerSchema("int64"),
			"waiting_user":  integerSchema("int64"),
		}),
		"AdminFeedbackTicketPage": objectSchema([]string{"items", "page", "per_page", "total", "total_pages", "summary"}, map[string]any{
			"items":       arraySchema(schemaRef("AdminFeedbackTicketItem")),
			"page":        integerSchema("int32"),
			"per_page":    integerSchema("int32"),
			"total":       integerSchema("int64"),
			"total_pages": integerSchema("int32"),
			"summary":     schemaRef("AdminFeedbackSummary"),
		}),
		"EnvelopeAdminFeedbackTicketPage": internalEnvelope(schemaRef("AdminFeedbackTicketPage")),
		"AdminAnnouncementItem": objectSchema(
			[]string{"id", "title", "content", "admin_id", "created_at", "updated_at", "reader_count"},
			map[string]any{
				"id":           integerSchema("uint64"),
				"title":        stringSchema(""),
				"content":      stringSchema(""),
				"admin_id":     integerSchema("uint64"),
				"created_at":   stringSchema("date-time"),
				"updated_at":   stringSchema("date-time"),
				"reader_count": integerSchema("int64"),
			},
		),
		"AdminAnnouncementSummary": objectSchema([]string{"total", "read_records"}, map[string]any{
			"total":        integerSchema("int64"),
			"read_records": integerSchema("int64"),
		}),
		"AdminAnnouncementPage": objectSchema([]string{"items", "page", "per_page", "total", "total_pages", "summary"}, map[string]any{
			"items":       arraySchema(schemaRef("AdminAnnouncementItem")),
			"page":        integerSchema("int32"),
			"per_page":    integerSchema("int32"),
			"total":       integerSchema("int64"),
			"total_pages": integerSchema("int32"),
			"summary":     schemaRef("AdminAnnouncementSummary"),
		}),
		"EnvelopeAdminAnnouncementPage": internalEnvelope(schemaRef("AdminAnnouncementPage")),
		"AdminShareLinkRemoteSummary": objectSchema([]string{"id", "address", "provider_kind"}, map[string]any{
			"id":            integerSchema("uint64"),
			"address":       stringSchema(""),
			"provider_kind": stringSchema(""),
			"display_name":  stringSchema(""),
		}),
		"AdminShareLinkItem": objectSchema(
			[]string{"id", "resource_type", "token_prefix", "key_set", "access_count", "created_at", "updated_at", "owner_id"},
			map[string]any{
				"id":                        integerSchema("uint64"),
				"resource_type":             Schema{"type": "string", "enum": []string{models.ShareResourceTypeMailbox, models.ShareResourceTypeRemoteConnection}},
				"mailbox_id":                nullable(integerSchema("uint64")),
				"mailbox_email":             stringSchema(""),
				"mailbox_owner_id":          integerSchema("uint64"),
				"remote_connection_id":      nullable(integerSchema("uint64")),
				"remote_connection_address": stringSchema(""),
				"remote_connection":         nullable(schemaRef("AdminShareLinkRemoteSummary")),
				"token_prefix":              stringSchema(""),
				"key_set":                   boolSchema(),
				"note":                      stringSchema(""),
				"expires_at":                nullable(stringSchema("date-time")),
				"revoked_at":                nullable(stringSchema("date-time")),
				"access_count":              integerSchema("int64"),
				"last_accessed_at":          nullable(stringSchema("date-time")),
				"created_at":                stringSchema("date-time"),
				"updated_at":                stringSchema("date-time"),
				"owner_id":                  integerSchema("uint64"),
				"owner_email":               stringSchema(""),
				"owner_role":                stringSchema(""),
			},
		),
		"AdminShareLinkSummary": objectSchema([]string{"total", "active", "revoked", "expired"}, map[string]any{
			"total":   integerSchema("int64"),
			"active":  integerSchema("int64"),
			"revoked": integerSchema("int64"),
			"expired": integerSchema("int64"),
		}),
		"AdminShareLinkPage": objectSchema([]string{"items", "page", "per_page", "total", "total_pages", "summary"}, map[string]any{
			"items":       arraySchema(schemaRef("AdminShareLinkItem")),
			"page":        integerSchema("int32"),
			"per_page":    integerSchema("int32"),
			"total":       integerSchema("int64"),
			"total_pages": integerSchema("int32"),
			"summary":     schemaRef("AdminShareLinkSummary"),
		}),
		"EnvelopeAdminShareLinkPage": internalEnvelope(schemaRef("AdminShareLinkPage")),
		"AdminWebhookItem": objectSchema(
			[]string{"id", "owner_id", "name", "url", "enabled", "events", "scope", "failure_count", "created_at", "updated_at"},
			map[string]any{
				"id":              integerSchema("uint64"),
				"owner_id":        integerSchema("uint64"),
				"owner_email":     stringSchema(""),
				"owner_role":      stringSchema(""),
				"name":            stringSchema(""),
				"url":             stringSchema(""),
				"enabled":         boolSchema(),
				"events":          arraySchema(stringSchema("")),
				"scope":           Schema{"type": "string", "enum": []string{models.WebhookScopeAll, models.WebhookScopeDomain, models.WebhookScopeMailbox}},
				"domain_id":       nullable(integerSchema("uint64")),
				"domain_name":     stringSchema(""),
				"mailbox_id":      nullable(integerSchema("uint64")),
				"mailbox_email":   stringSchema(""),
				"last_success_at": nullable(stringSchema("date-time")),
				"last_failure_at": nullable(stringSchema("date-time")),
				"failure_count":   integerSchema("int32"),
				"disabled_at":     nullable(stringSchema("date-time")),
				"created_at":      stringSchema("date-time"),
				"updated_at":      stringSchema("date-time"),
			},
		),
		"AdminWebhookSummary": objectSchema([]string{"total", "enabled", "disabled", "failing"}, map[string]any{
			"total":    integerSchema("int64"),
			"enabled":  integerSchema("int64"),
			"disabled": integerSchema("int64"),
			"failing":  integerSchema("int64"),
		}),
		"AdminWebhookPage": objectSchema([]string{"items", "page", "per_page", "total", "total_pages", "summary"}, map[string]any{
			"items":       arraySchema(schemaRef("AdminWebhookItem")),
			"page":        integerSchema("int32"),
			"per_page":    integerSchema("int32"),
			"total":       integerSchema("int64"),
			"total_pages": integerSchema("int32"),
			"summary":     schemaRef("AdminWebhookSummary"),
		}),
		"EnvelopeAdminWebhookPage": internalEnvelope(schemaRef("AdminWebhookPage")),
		"AdminAuditLogItem": objectSchema(
			[]string{"id", "category", "severity", "action", "actor", "target_type", "target_id", "target", "created_at"},
			map[string]any{
				"id":          integerSchema("uint64"),
				"category":    Schema{"type": "string", "enum": []string{"security", "activity", "system"}},
				"severity":    Schema{"type": "string", "enum": []string{"critical", "warning", "info"}},
				"action":      stringSchema(""),
				"actor":       stringSchema(""),
				"target_type": stringSchema(""),
				"target_id":   stringSchema(""),
				"target":      stringSchema(""),
				"metadata":    stringSchema(""),
				"created_at":  stringSchema("date-time"),
			},
		),
		"AdminAuditLogSummary": objectSchema([]string{"total", "security", "activity", "system", "critical", "warning", "info"}, map[string]any{
			"total":    integerSchema("int64"),
			"security": integerSchema("int64"),
			"activity": integerSchema("int64"),
			"system":   integerSchema("int64"),
			"critical": integerSchema("int64"),
			"warning":  integerSchema("int64"),
			"info":     integerSchema("int64"),
		}),
		"AdminAuditLogPage": objectSchema([]string{"items", "page", "per_page", "total", "total_pages", "summary"}, map[string]any{
			"items":       arraySchema(schemaRef("AdminAuditLogItem")),
			"page":        integerSchema("int32"),
			"per_page":    integerSchema("int32"),
			"total":       integerSchema("int64"),
			"total_pages": integerSchema("int32"),
			"summary":     schemaRef("AdminAuditLogSummary"),
		}),
		"EnvelopeAdminAuditLogPage": internalEnvelope(schemaRef("AdminAuditLogPage")),
		"AdminOrderItem": objectSchema(
			[]string{
				"id", "order_no", "user_id", "user_email", "plan_id", "plan_name",
				"duration", "amount_cents", "status", "provider", "provider_trade_no",
				"paid_at", "expire_at", "created_at", "claim_note", "kind", "rejection_reason",
			},
			map[string]any{
				"id":                            integerSchema("uint64"),
				"order_no":                      stringSchema(""),
				"user_id":                       integerSchema("uint64"),
				"user_email":                    stringSchema(""),
				"plan_id":                       integerSchema("uint64"),
				"plan_name":                     stringSchema(""),
				"benefit_id":                    nullable(integerSchema("uint64")),
				"benefit_version_no":            integerSchema("int64"),
				"confirmed_duration_days":       integerSchema("int64"),
				"duration_policy":               stringSchema(""),
				"sale_config_rev":               integerSchema("int64"),
				"display_label_at_sale":         stringSchema(""),
				"duration":                      stringSchema(""),
				"amount_cents":                  integerSchema("int64"),
				"status":                        Schema{"type": "string", "enum": []string{models.OrderStatusPending, models.OrderStatusManualReview, models.OrderStatusPaid, models.OrderStatusExpired, models.OrderStatusCancelled}},
				"provider":                      stringSchema(""),
				"provider_trade_no":             stringSchema(""),
				"paid_at":                       nullable(stringSchema("date-time")),
				"expire_at":                     stringSchema("date-time"),
				"created_at":                    stringSchema("date-time"),
				"claim_note":                    stringSchema(""),
				"kind":                          Schema{"type": "string", "enum": []string{"plan", "topup"}},
				"rejection_reason":              stringSchema(""),
				"compensated_cents":             integerSchema("int64"),
				"remaining_compensatable_cents": integerSchema("int64"),
			},
		),
		"AdminOrderDetailData": objectSchema([]string{"order"}, map[string]any{
			"order": schemaRef("AdminOrderItem"),
		}),
		"EnvelopeAdminOrderDetail": internalEnvelope(schemaRef("AdminOrderDetailData")),
		"AdminOrderCompensateRequest": objectSchema([]string{"amount_cents", "reason", "request_id"}, map[string]any{
			"amount_cents": Schema{"type": "integer", "format": "int64", "minimum": 1},
			"reason":       Schema{"type": "string", "minLength": 1, "maxLength": 240},
			"request_id":   stringSchema(""),
		}),
		"AdminOrderCompensateData": objectSchema([]string{"order_id", "operation_id", "amount_cents"}, map[string]any{
			"order_id":     integerSchema("uint64"),
			"operation_id": integerSchema("uint64"),
			"amount_cents": integerSchema("int64"),
		}),
		"EnvelopeAdminOrderCompensate": internalEnvelope(schemaRef("AdminOrderCompensateData")),
		"AdminWalletOperationSettleRequest": objectSchema([]string{"due_cents", "reason"}, map[string]any{
			"user_id":            integerSchema("uint64"),
			"original_ledger_id": integerSchema("uint64"),
			"due_cents":          Schema{"type": "integer", "format": "int64", "minimum": 0},
			"reason":             Schema{"type": "string", "minLength": 1, "maxLength": 240},
		}),
		"AdminWalletOperationSettleData": objectSchema(
			[]string{"settled", "idempotent", "operation_id", "original_ledger_id", "status", "due_cents", "refund_cents", "settled_at"},
			map[string]any{
				"settled":            boolSchema(),
				"idempotent":         boolSchema(),
				"operation_id":       integerSchema("uint64"),
				"original_ledger_id": integerSchema("uint64"),
				"status":             stringSchema(""),
				"due_cents":          integerSchema("int64"),
				"refund_cents":       integerSchema("int64"),
				"refund_ledger_id":   nullable(integerSchema("uint64")),
				"settled_at":         stringSchema("date-time"),
			},
		),
		"EnvelopeAdminWalletOperationSettle": internalEnvelope(schemaRef("AdminWalletOperationSettleData")),
		"AdminTransactionItem": objectSchema(
			[]string{"id", "created_at", "user_id", "user_email", "reason", "delta_cents", "delta_calls", "ref_id", "can_verify"},
			map[string]any{
				"id":               integerSchema("uint64"),
				"created_at":       stringSchema("date-time"),
				"user_id":          integerSchema("uint64"),
				"user_email":       stringSchema(""),
				"reason":           stringSchema(""),
				"delta_cents":      integerSchema("int64"),
				"delta_calls":      integerSchema("int64"),
				"ref_id":           stringSchema(""),
				"order_id":         nullable(integerSchema("uint64")),
				"order_no":         stringSchema(""),
				"operation_id":     nullable(integerSchema("uint64")),
				"operation_status": stringSchema(""),
				"actor_id":         nullable(integerSchema("uint64")),
				"actor_email":      stringSchema(""),
				"note":             stringSchema(""),
				"can_verify":       boolSchema(),
			},
		),
		"AdminTransactionSummary": objectSchema(
			[]string{"total", "inflow_cents", "outflow_cents", "net_cents", "inflow_count", "outflow_count"},
			map[string]any{
				"total":         integerSchema("int64"),
				"inflow_cents":  integerSchema("int64"),
				"outflow_cents": integerSchema("int64"),
				"net_cents":     integerSchema("int64"),
				"inflow_count":  integerSchema("int64"),
				"outflow_count": integerSchema("int64"),
			},
		),
		"AdminTransactionPage": objectSchema(
			[]string{"items", "page", "per_page", "total", "total_pages", "summary"},
			map[string]any{
				"items":       arraySchema(schemaRef("AdminTransactionItem")),
				"page":        integerSchema("int32"),
				"per_page":    integerSchema("int32"),
				"total":       integerSchema("int64"),
				"total_pages": integerSchema("int32"),
				"summary":     schemaRef("AdminTransactionSummary"),
			},
		),
		"EnvelopeAdminTransactionPage": internalEnvelope(schemaRef("AdminTransactionPage")),
		"AdminTransactionOperation": objectSchema(
			[]string{"id", "user_id", "kind", "ref", "cents", "calls", "partial", "status", "refunded_cents", "created_at", "updated_at"},
			map[string]any{
				"id":             integerSchema("uint64"),
				"user_id":        integerSchema("uint64"),
				"kind":           stringSchema(""),
				"ref":            stringSchema(""),
				"cents":          integerSchema("int64"),
				"calls":          integerSchema("int64"),
				"mode":           stringSchema(""),
				"partial":        boolSchema(),
				"status":         stringSchema(""),
				"refunded_cents": integerSchema("int64"),
				"created_at":     stringSchema("date-time"),
				"updated_at":     stringSchema("date-time"),
			},
		),
		"AdminTransactionSettlement": objectSchema(
			[]string{"id", "operation_id", "user_id", "original_ledger_id", "due_cents", "refund_cents", "actor_kind", "reason", "settled_at"},
			map[string]any{
				"id":                 integerSchema("uint64"),
				"operation_id":       integerSchema("uint64"),
				"user_id":            integerSchema("uint64"),
				"original_ledger_id": integerSchema("uint64"),
				"due_cents":          integerSchema("int64"),
				"refund_cents":       integerSchema("int64"),
				"refund_ledger_id":   nullable(integerSchema("uint64")),
				"actor_id":           nullable(integerSchema("uint64")),
				"actor_kind":         Schema{"type": "string", "enum": []string{"root", "system"}},
				"actor_email":        stringSchema(""),
				"reason":             stringSchema(""),
				"settled_at":         stringSchema("date-time"),
			},
		),
		"AdminTransactionLinkedOrder": objectSchema(
			[]string{"id", "order_no", "kind", "status", "provider", "amount_cents"},
			map[string]any{
				"id":           integerSchema("uint64"),
				"order_no":     stringSchema(""),
				"kind":         stringSchema(""),
				"status":       stringSchema(""),
				"provider":     stringSchema(""),
				"amount_cents": integerSchema("int64"),
			},
		),
		"AdminTransactionDetail": objectSchema(
			[]string{"transaction", "can_verify"},
			map[string]any{
				"transaction":  schemaRef("AdminTransactionItem"),
				"operation":    nullable(schemaRef("AdminTransactionOperation")),
				"settlement":   nullable(schemaRef("AdminTransactionSettlement")),
				"linked_order": nullable(schemaRef("AdminTransactionLinkedOrder")),
				"can_verify":   boolSchema(),
			},
		),
		"EnvelopeAdminTransactionDetail": internalEnvelope(schemaRef("AdminTransactionDetail")),
		"AdminCDKPlanOption": objectSchema(
			[]string{"id", "code", "name", "current_benefit_id", "current_benefit_version_no"},
			map[string]any{
				"id":                         integerSchema("uint64"),
				"code":                       stringSchema(""),
				"name":                       stringSchema(""),
				"current_benefit_id":         integerSchema("uint64"),
				"current_benefit_version_no": integerSchema("int64"),
			},
		),
		"AdminCDKPlanOptionListData": objectSchema([]string{"plans"}, map[string]any{
			"plans": arraySchema(schemaRef("AdminCDKPlanOption")),
		}),
		"EnvelopeAdminCDKPlanOptionList": internalEnvelope(schemaRef("AdminCDKPlanOptionListData")),
		"AdminCDKItem": objectSchema(
			[]string{"id", "prefix", "type", "status", "effective_status", "redeem_count", "max_uses", "created_at"},
			map[string]any{
				"id":                 integerSchema("uint64"),
				"prefix":             stringSchema(""),
				"type":               Schema{"type": "string", "enum": []string{models.CDKTypeBalance, models.CDKTypePlan, models.CDKTypeAddon}},
				"status":             Schema{"type": "string", "enum": []string{models.CDKStatusActive, models.CDKStatusVoid}},
				"effective_status":   Schema{"type": "string", "enum": []string{models.CDKStatusActive, models.CDKStatusVoid, "exhausted", "expired"}},
				"redeem_count":       integerSchema("int32"),
				"max_uses":           integerSchema("int32"),
				"expires_at":         nullable(stringSchema("date-time")),
				"batch":              stringSchema(""),
				"issue_spec_id":      nullable(integerSchema("uint64")),
				"benefit_id":         nullable(integerSchema("uint64")),
				"benefit_version_no": integerSchema("int64"),
				"plan_id":            nullable(integerSchema("uint64")),
				"plan_name":          stringSchema(""),
				"duration_days":      nullable(integerSchema("int64")),
				"term_kind":          stringSchema(""),
				"amount_cents":       nullable(integerSchema("int64")),
				"created_at":         stringSchema("date-time"),
			},
		),
		"EnvelopeAdminCDK": internalEnvelope(schemaRef("AdminCDKItem")),
		"AdminCDKCreatedItem": objectSchema(
			[]string{"id", "prefix", "type", "status", "effective_status", "redeem_count", "max_uses", "created_at", "code"},
			map[string]any{
				"id":                 integerSchema("uint64"),
				"prefix":             stringSchema(""),
				"type":               Schema{"type": "string", "enum": []string{models.CDKTypeBalance, models.CDKTypePlan}},
				"status":             Schema{"type": "string", "enum": []string{models.CDKStatusActive, models.CDKStatusVoid}},
				"effective_status":   Schema{"type": "string", "enum": []string{models.CDKStatusActive, models.CDKStatusVoid, "exhausted", "expired"}},
				"redeem_count":       integerSchema("int32"),
				"max_uses":           integerSchema("int32"),
				"expires_at":         nullable(stringSchema("date-time")),
				"batch":              stringSchema(""),
				"issue_spec_id":      nullable(integerSchema("uint64")),
				"benefit_id":         nullable(integerSchema("uint64")),
				"benefit_version_no": integerSchema("int64"),
				"plan_id":            nullable(integerSchema("uint64")),
				"plan_name":          stringSchema(""),
				"duration_days":      nullable(integerSchema("int64")),
				"term_kind":          stringSchema(""),
				"amount_cents":       nullable(integerSchema("int64")),
				"created_at":         stringSchema("date-time"),
				"code":               Schema{"type": "string", "example": "cdk-jovemail-xxxxxxxxxxxxxxxx"},
			},
		),
		"AdminCDKCreateRequest": objectSchema([]string{"type", "payload", "max_uses"}, map[string]any{
			"type":                Schema{"type": "string", "enum": []string{models.CDKTypeBalance, models.CDKTypePlan}},
			"payload":             Schema{"type": "object", "additionalProperties": true},
			"max_uses":            Schema{"type": "integer", "format": "int32", "minimum": 1},
			"expires_at":          stringSchema("date-time"),
			"batch":               stringSchema(""),
			"count":               Schema{"type": "integer", "format": "int32", "minimum": 1, "maximum": 50},
			"issue_id":            stringSchema(""),
			"expected_benefit_id": nullable(integerSchema("uint64")),
		}),
		"AdminCDKCreateData": objectSchema([]string{"items"}, map[string]any{
			"items": arraySchema(schemaRef("AdminCDKCreatedItem")),
		}),
		"EnvelopeAdminCDKCreate": internalEnvelope(schemaRef("AdminCDKCreateData")),
		"AdminCDKSummary": objectSchema(
			[]string{"total", models.CDKStatusActive, models.CDKStatusVoid, "exhausted", "expired"},
			map[string]any{
				"total":                integerSchema("int64"),
				models.CDKStatusActive: integerSchema("int64"),
				models.CDKStatusVoid:   integerSchema("int64"),
				"exhausted":            integerSchema("int64"),
				"expired":              integerSchema("int64"),
			},
		),
		"AdminCDKPage": objectSchema(
			[]string{"items", "page", "per_page", "total", "total_pages", "summary"},
			map[string]any{
				"items":       arraySchema(schemaRef("AdminCDKItem")),
				"page":        integerSchema("int32"),
				"per_page":    integerSchema("int32"),
				"total":       integerSchema("int64"),
				"total_pages": integerSchema("int32"),
				"summary":     schemaRef("AdminCDKSummary"),
			},
		),
		"EnvelopeAdminCDKPage": internalEnvelope(schemaRef("AdminCDKPage")),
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
			"installed":         boolSchema(),
			"user":              nullable(schemaRef("AdminUser")),
			"calendar_status":   Schema{"type": "string", "enum": []string{"uninstalled", "confirmed", "needs_confirmation", "invalid"}},
			"business_timezone": stringSchema(""),
		}),
		"EnvelopeAuthMe": internalEnvelope(schemaRef("AuthMeData")),
		"SiteCalendarConfirmRequest": objectSchema([]string{"business_timezone"}, map[string]any{
			"business_timezone": Schema{
				"type":        "string",
				"description": "合法规范 IANA 时区标识，例如 Asia/Shanghai、America/New_York 或 UTC；拒绝 Local、缩写与纯偏移。",
			},
		}),
		"SiteCalendarConfirmData": objectSchema([]string{"calendar_status", "business_timezone", "source", "confirmed_at", "rules_build"}, map[string]any{
			"calendar_status":   Schema{"type": "string", "enum": []string{"confirmed"}},
			"business_timezone": stringSchema(""),
			"source":            Schema{"type": "string", "enum": []string{models.SiteCalendarSourceInstall, models.SiteCalendarSourceUpgradeAuto, models.SiteCalendarSourceUpgradeConfirm, models.SiteCalendarSourceCLI}},
			"confirmed_at":      stringSchema("date-time"),
			"rules_build":       stringSchema(""),
		}),
		"EnvelopeSiteCalendarConfirm": internalEnvelope(schemaRef("SiteCalendarConfirmData")),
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
		"AdminUserEntitlementGrant": objectSchema(
			[]string{"id", "plan_id", "plan_code", "plan_name", "benefit_id", "benefit_version_no", "effective_tier", "source_kind", "source_id", "term_kind", "duration_policy", "effect", "state", "granted_at", "can_revoke"},
			map[string]any{
				"id":                 integerSchema("uint64"),
				"plan_id":            integerSchema("uint64"),
				"plan_code":          stringSchema(""),
				"plan_name":          stringSchema(""),
				"benefit_id":         integerSchema("uint64"),
				"benefit_version_no": integerSchema("int64"),
				"effective_tier":     integerSchema("int32"),
				"source_kind":        stringSchema(""),
				"source_id":          stringSchema(""),
				"term_kind":          stringSchema(""),
				"duration_days":      nullable(integerSchema("int64")),
				"duration_seconds":   nullable(integerSchema("int64")),
				"duration_policy":    stringSchema(""),
				"effect":             stringSchema(""),
				"state":              stringSchema(""),
				"start_at":           nullable(stringSchema("date-time")),
				"end_at":             nullable(stringSchema("date-time")),
				"granted_at":         stringSchema("date-time"),
				"revoked_at":         nullable(stringSchema("date-time")),
				"revoke_reason":      stringSchema(""),
				"can_revoke":         boolSchema(),
			},
		),
		"AdminCandidatePlanBenefit": objectSchema(
			[]string{"plan_id", "code", "name", "is_active", "benefit_id", "version_no", "effective_tier", "quota_json", "domain_free_monthly", "rental_discount_bps"},
			map[string]any{
				"plan_id":             integerSchema("uint64"),
				"code":                stringSchema(""),
				"name":                stringSchema(""),
				"is_active":           boolSchema(),
				"benefit_id":          integerSchema("uint64"),
				"version_no":          integerSchema("int64"),
				"effective_tier":      integerSchema("int32"),
				"quota_json":          stringSchema(""),
				"domain_free_monthly": integerSchema("int64"),
				"rental_discount_bps": integerSchema("int64"),
			},
		),
		"AdminMembershipSourceSummary": objectSchema(
			[]string{"grant_id", "plan_id", "plan_code", "plan_name", "benefit_id", "source_kind", "term_kind", "effect", "state"},
			map[string]any{
				"grant_id":    integerSchema("uint64"),
				"plan_id":     integerSchema("uint64"),
				"plan_code":   stringSchema(""),
				"plan_name":   stringSchema(""),
				"benefit_id":  integerSchema("uint64"),
				"source_kind": stringSchema(""),
				"term_kind":   stringSchema(""),
				"effect":      stringSchema(""),
				"state":       stringSchema(""),
				"start_at":    nullable(stringSchema("date-time")),
				"end_at":      nullable(stringSchema("date-time")),
			},
		),
		"AdminUserEntitlementsData": objectSchema(
			[]string{"user_id", "email", "daily_limit", "entitlement_rev", "projection", "grants", "candidate_plans"},
			map[string]any{
				"user_id":         integerSchema("uint64"),
				"email":           stringSchema(""),
				"daily_limit":     integerSchema("int64"),
				"entitlement_rev": integerSchema("int64"),
				"projection": objectSchema([]string{"as_of", "effective_tier", "has_permanent_base", "source_summary"}, map[string]any{
					"as_of":              stringSchema("date-time"),
					"plan_id":            nullable(integerSchema("uint64")),
					"plan_code":          stringSchema(""),
					"plan_name":          stringSchema(""),
					"benefit_id":         nullable(integerSchema("uint64")),
					"benefit_version_no": integerSchema("int64"),
					"effective_tier":     integerSchema("int32"),
					"grant_id":           nullable(integerSchema("uint64")),
					"source_kind":        stringSchema(""),
					"segment_end":        nullable(stringSchema("date-time")),
					"timed_queue_end":    nullable(stringSchema("date-time")),
					"has_permanent_base": boolSchema(),
					"next_change_at":     nullable(stringSchema("date-time")),
					"source_summary":     arraySchema(schemaRef("AdminMembershipSourceSummary")),
				}),
				"grants":          arraySchema(schemaRef("AdminUserEntitlementGrant")),
				"candidate_plans": arraySchema(schemaRef("AdminCandidatePlanBenefit")),
			},
		),
		"EnvelopeAdminUserEntitlements": internalEnvelope(schemaRef("AdminUserEntitlementsData")),
		"AdminManualGrantPreviewRequest": objectSchema([]string{"plan_id", "expected_benefit_id", "term_kind"}, map[string]any{
			"plan_id":             integerSchema("uint64"),
			"expected_benefit_id": integerSchema("uint64"),
			"term_kind":           Schema{"type": "string", "enum": []string{models.EntitlementTermFinite, models.EntitlementTermPermanent}},
			"duration_days":       nullable(integerSchema("int64")),
			"expires_at":          stringSchema("date-time"),
		}),
		"AdminManualGrantPreviewData": objectSchema([]string{"plan_id", "benefit_id", "version_no", "term_kind", "duration_policy", "effect", "will_clear_daily_limit", "current_daily_limit"}, map[string]any{
			"plan_id":                integerSchema("uint64"),
			"benefit_id":             integerSchema("uint64"),
			"version_no":             integerSchema("int64"),
			"term_kind":              stringSchema(""),
			"duration_days":          nullable(integerSchema("int64")),
			"duration_seconds":       nullable(integerSchema("int64")),
			"duration_policy":        stringSchema(""),
			"effect":                 stringSchema(""),
			"planned_start":          nullable(stringSchema("date-time")),
			"planned_end":            nullable(stringSchema("date-time")),
			"will_clear_daily_limit": boolSchema(),
			"current_daily_limit":    integerSchema("int64"),
		}),
		"EnvelopeAdminManualGrantPreview": internalEnvelope(schemaRef("AdminManualGrantPreviewData")),
		"AdminManualGrantCreateRequest": objectSchema([]string{"request_id", "plan_id", "expected_benefit_id", "term_kind"}, map[string]any{
			"request_id":          stringSchema(""),
			"plan_id":             integerSchema("uint64"),
			"expected_benefit_id": integerSchema("uint64"),
			"term_kind":           Schema{"type": "string", "enum": []string{models.EntitlementTermFinite, models.EntitlementTermPermanent}},
			"duration_days":       nullable(integerSchema("int64")),
			"expires_at":          stringSchema("date-time"),
			"reason":              stringSchema(""),
		}),
		"AdminManualGrantCreateData": objectSchema([]string{"assignment_id", "grant_id", "plan_id", "benefit_id", "effect", "cleared_daily_limit", "idempotent", "entitlements"}, map[string]any{
			"assignment_id":       integerSchema("uint64"),
			"grant_id":            integerSchema("uint64"),
			"plan_id":             integerSchema("uint64"),
			"benefit_id":          integerSchema("uint64"),
			"effect":              stringSchema(""),
			"start_at":            nullable(stringSchema("date-time")),
			"end_at":              nullable(stringSchema("date-time")),
			"cleared_daily_limit": boolSchema(),
			"idempotent":          boolSchema(),
			"entitlements":        schemaRef("AdminUserEntitlementsData"),
		}),
		"EnvelopeAdminManualGrantCreate": internalEnvelope(schemaRef("AdminManualGrantCreateData")),
		"AdminRescheduleDiffItem": objectSchema([]string{"grant_id", "action", "old_start"}, map[string]any{
			"grant_id":  integerSchema("uint64"),
			"action":    stringSchema(""),
			"old_start": stringSchema("date-time"),
			"old_end":   nullable(stringSchema("date-time")),
			"new_start": nullable(stringSchema("date-time")),
			"new_end":   nullable(stringSchema("date-time")),
		}),
		"AdminManualGrantRevokePreviewData": objectSchema([]string{"grant_id", "plan_id", "benefit_id", "term_kind", "action", "previous_start", "removed_duration_seconds", "affected", "fallback_to_permanent_base"}, map[string]any{
			"grant_id":                   integerSchema("uint64"),
			"plan_id":                    integerSchema("uint64"),
			"benefit_id":                 integerSchema("uint64"),
			"term_kind":                  stringSchema(""),
			"action":                     stringSchema(""),
			"previous_start":             stringSchema("date-time"),
			"previous_end":               nullable(stringSchema("date-time")),
			"retained_until":             nullable(stringSchema("date-time")),
			"removed_duration_seconds":   integerSchema("int64"),
			"affected":                   arraySchema(schemaRef("AdminRescheduleDiffItem")),
			"fallback_to_permanent_base": boolSchema(),
			"fallback_benefit_id":        nullable(integerSchema("uint64")),
		}),
		"EnvelopeAdminManualGrantRevokePreview": internalEnvelope(schemaRef("AdminManualGrantRevokePreviewData")),
		"AdminManualGrantRevokeRequest": objectSchema([]string{"request_id", "reason"}, map[string]any{
			"request_id": stringSchema(""),
			"reason":     stringSchema(""),
		}),
		"AdminManualGrantRevokeData": objectSchema([]string{"revocation_id", "grant_id", "idempotent", "affected", "entitlements"}, map[string]any{
			"revocation_id": integerSchema("uint64"),
			"grant_id":      integerSchema("uint64"),
			"idempotent":    boolSchema(),
			"affected":      arraySchema(schemaRef("AdminRescheduleDiffItem")),
			"entitlements":  schemaRef("AdminUserEntitlementsData"),
		}),
		"EnvelopeAdminManualGrantRevoke": internalEnvelope(schemaRef("AdminManualGrantRevokeData")),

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
		"ConsoleTaskKind": {
			"type": "string",
			"enum": []string{"remote_refresh", "remote_import", "batch_review", "domain_check", "export"},
		},
		"ConsoleTaskSummary": objectSchema(
			[]string{
				"task_ref", "side", "kind", "source_id", "title", "origin", "status", "source_status",
				"revision", "stop_requested", "total", "processed", "succeeded", "failed", "skipped", "unknown",
				"detail_path", "available_actions", "accepted_at", "updated_at",
			},
			map[string]any{
				"task_ref":            stringSchema(""),
				"side":                schemaRef("ConsoleTaskSide"),
				"kind":                schemaRef("ConsoleTaskKind"),
				"source_id":           integerSchema("uint64"),
				"title":               stringSchema(""),
				"family":              Schema{"type": "string", "enum": []string{"gmail", "outlook"}},
				"origin":              Schema{"type": "string", "enum": []string{"manual", "system"}},
				"status":              schemaRef("ConsoleTaskStatus"),
				"source_status":       stringSchema(""),
				"revision":            Schema{"type": "integer", "format": "int64", "minimum": 1},
				"stop_requested":      boolSchema(),
				"total":               integerSchema("int64"),
				"processed":           integerSchema("int64"),
				"succeeded":           integerSchema("int64"),
				"failed":              integerSchema("int64"),
				"skipped":             integerSchema("int64"),
				"unknown":             integerSchema("int64"),
				"progress_percent":    nullable(integerSchema("int32")),
				"round_id":            nullable(integerSchema("uint64")),
				"check_until":         nullable(stringSchema("date-time")),
				"detail_path":         stringSchema(""),
				"public_reason":       stringSchema(""),
				"available_actions":   arraySchema(stringSchema("")),
				"file_status":         schemaRef("ConsoleExportFileStatus"),
				"expires_at":          nullable(stringSchema("date-time")),
				"dataset":             stringSchema(""),
				"format":              schemaRef("ConsoleExportFormat"),
				"download_path":       stringSchema(""),
				"artifact_filename":   stringSchema(""),
				"artifact_size_bytes": integerSchema("int64"),
				"accepted_at":         stringSchema("date-time"),
				"started_at":          nullable(stringSchema("date-time")),
				"finished_at":         nullable(stringSchema("date-time")),
				"updated_at":          stringSchema("date-time"),
			},
		),
		"ConsoleTaskStatsSummary": objectSchema(
			[]string{"total", "active", "completed", "attention", "stopped"},
			map[string]any{
				"total":     integerSchema("int64"),
				"active":    integerSchema("int64"),
				"completed": integerSchema("int64"),
				"attention": integerSchema("int64"),
				"stopped":   integerSchema("int64"),
			},
		),
		"ConsoleTaskPage": objectSchema([]string{"items", "page", "per_page", "total", "total_pages", "summary"}, map[string]any{
			"items":       arraySchema(schemaRef("ConsoleTaskSummary")),
			"page":        integerSchema("int32"),
			"per_page":    integerSchema("int32"),
			"total":       integerSchema("int64"),
			"total_pages": integerSchema("int32"),
			"summary":     schemaRef("ConsoleTaskStatsSummary"),
		}),
		"EnvelopeConsoleTaskPage": internalEnvelope(schemaRef("ConsoleTaskPage")),
		"ConsoleTaskDetail": objectSchema(
			[]string{
				"task_ref", "side", "kind", "source_id", "title", "origin", "status", "source_status",
				"revision", "stop_requested", "total", "processed", "succeeded", "failed", "skipped", "unknown",
				"detail_path", "available_actions", "accepted_at", "updated_at", "detail",
			},
			map[string]any{
				"task_ref":            stringSchema(""),
				"side":                schemaRef("ConsoleTaskSide"),
				"kind":                schemaRef("ConsoleTaskKind"),
				"source_id":           integerSchema("uint64"),
				"title":               stringSchema(""),
				"family":              Schema{"type": "string", "enum": []string{"gmail", "outlook"}},
				"origin":              Schema{"type": "string", "enum": []string{"manual", "system"}},
				"status":              schemaRef("ConsoleTaskStatus"),
				"source_status":       stringSchema(""),
				"revision":            Schema{"type": "integer", "format": "int64", "minimum": 1},
				"stop_requested":      boolSchema(),
				"total":               integerSchema("int64"),
				"processed":           integerSchema("int64"),
				"succeeded":           integerSchema("int64"),
				"failed":              integerSchema("int64"),
				"skipped":             integerSchema("int64"),
				"unknown":             integerSchema("int64"),
				"progress_percent":    nullable(integerSchema("int32")),
				"round_id":            nullable(integerSchema("uint64")),
				"check_until":         nullable(stringSchema("date-time")),
				"detail_path":         stringSchema(""),
				"public_reason":       stringSchema(""),
				"available_actions":   arraySchema(stringSchema("")),
				"file_status":         schemaRef("ConsoleExportFileStatus"),
				"expires_at":          nullable(stringSchema("date-time")),
				"dataset":             stringSchema(""),
				"format":              schemaRef("ConsoleExportFormat"),
				"download_path":       stringSchema(""),
				"artifact_filename":   stringSchema(""),
				"artifact_size_bytes": integerSchema("int64"),
				"accepted_at":         stringSchema("date-time"),
				"started_at":          nullable(stringSchema("date-time")),
				"finished_at":         nullable(stringSchema("date-time")),
				"updated_at":          stringSchema("date-time"),
				"detail": Schema{
					"type":                 "object",
					"additionalProperties": true,
					"description":          "按任务类型返回的脱敏明细附加块（刷新项状态与最近日志、导入分项与不可续跑提示码、核对轮次与结果汇总、巡检逐域记录、导出文件元数据）。",
				},
			},
		),
		"EnvelopeConsoleTaskDetail": internalEnvelope(schemaRef("ConsoleTaskDetail")),
		"ConsoleExportFormat": {
			"type": "string",
			"enum": []string{"xlsx", "csv"},
		},
		"ConsoleExportStatus": {
			"type": "string",
			"enum": []string{"queued", "claimed", "running", "waiting_worker", "completed", "failed", "stopped", "interrupted", "partial", "expired"},
		},
		"ConsoleExportFileStatus": {
			"type": "string",
			"enum": []string{"ready", "expired", "revoked", "unavailable", "none"},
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
			"page":      Schema{"type": "integer", "format": "int32", "minimum": 1},
			"per_page":  Schema{"type": "integer", "format": "int32", "minimum": 1, "maximum": 500},
			"sort":      stringSchema(""),
			"direction": Schema{"type": "string", "enum": []string{"asc", "desc"}},
			"columns": Schema{
				"type":     "array",
				"minItems": 1,
				"items":    stringSchema(""),
			},
			"format":     schemaRef("ConsoleExportFormat"),
			"request_id": Schema{"type": "string", "minLength": 1, "maxLength": 128},
		}),
		"ConsoleExportAccepted": objectSchema([]string{"task_ref", "export_id", "accepted_at", "row_count", "status"}, map[string]any{
			"task_ref":    stringSchema(""),
			"export_id":   stringSchema(""),
			"accepted_at": stringSchema("date-time"),
			"row_count":   integerSchema("int64"),
			"status":      schemaRef("ConsoleExportStatus"),
		}),
		"EnvelopeConsoleExportAccepted": internalEnvelope(schemaRef("ConsoleExportAccepted")),
		"ConsoleExportRecord": objectSchema([]string{"export_id", "task_ref", "resource", "format", "status", "file_status", "row_count", "downloadable", "created_at"}, map[string]any{
			"export_id":           stringSchema(""),
			"task_ref":            stringSchema(""),
			"resource":            schemaRef("ConsoleExportResource"),
			"format":              schemaRef("ConsoleExportFormat"),
			"status":              schemaRef("ConsoleExportStatus"),
			"file_status":         schemaRef("ConsoleExportFileStatus"),
			"row_count":           integerSchema("int64"),
			"written_rows":        integerSchema("int64"),
			"artifact_filename":   stringSchema(""),
			"artifact_size_bytes": integerSchema("int64"),
			"scope_mode":          Schema{"type": "string", "enum": []string{"selected", "matching"}},
			"reason_code":         stringSchema(""),
			"downloadable":        boolSchema(),
			"accepted_at":         nullable(stringSchema("date-time")),
			"created_at":          stringSchema("date-time"),
			"completed_at":        nullable(stringSchema("date-time")),
			"finished_at":         nullable(stringSchema("date-time")),
			"expires_at":          nullable(stringSchema("date-time")),
		}),
		"EnvelopeConsoleExportRecord": internalEnvelope(schemaRef("ConsoleExportRecord")),
		"ConsoleExportPage": objectSchema([]string{"items", "page", "per_page", "total", "total_pages"}, map[string]any{
			"items":       arraySchema(schemaRef("ConsoleExportRecord")),
			"page":        integerSchema("int32"),
			"per_page":    integerSchema("int32"),
			"total":       integerSchema("int64"),
			"total_pages": integerSchema("int32"),
		}),
		"EnvelopeConsoleExportPage": internalEnvelope(schemaRef("ConsoleExportPage")),
		"AdminRemoteInventorySummary": objectSchema([]string{"total", "available", "assigned", "quarantined", "disabled"}, map[string]any{
			"total":       integerSchema("int64"),
			"available":   integerSchema("int64"),
			"assigned":    integerSchema("int64"),
			"quarantined": integerSchema("int64"),
			"disabled":    integerSchema("int64"),
		}),
		"AdminRemoteInventoryItem": objectSchema([]string{
			"id", "pool_id", "family", "provider_kind", "address", "display_name",
			"status", "inventory_status", "access_mode", "access_generation", "has_secret",
			"created_at", "updated_at",
		}, map[string]any{
			"id":                integerSchema("uint64"),
			"pool_id":           integerSchema("uint64"),
			"family":            stringSchema(""),
			"provider_kind":     stringSchema(""),
			"address":           stringSchema(""),
			"display_name":      stringSchema(""),
			"status":            stringSchema(""),
			"inventory_status":  stringSchema(""),
			"access_mode":       stringSchema(""),
			"access_generation": integerSchema("uint64"),
			"read_revision":     stringSchema(""),
			"has_secret":        boolSchema(),
			"last_sync_at":      nullable(stringSchema("date-time")),
			"last_error":        stringSchema(""),
			"assignee_user_id":  nullable(integerSchema("uint64")),
			"assignment_id":     nullable(integerSchema("uint64")),
			"assignment_status": stringSchema(""),
			"assigned_at":       nullable(stringSchema("date-time")),
			"expires_at":        nullable(stringSchema("date-time")),
			"created_at":        stringSchema("date-time"),
			"updated_at":        stringSchema("date-time"),
		}),
		"AdminRemoteInventoryPage": objectSchema([]string{"items", "page", "per_page", "total", "total_pages", "summary"}, map[string]any{
			"items":       arraySchema(schemaRef("AdminRemoteInventoryItem")),
			"page":        integerSchema("int32"),
			"per_page":    integerSchema("int32"),
			"total":       integerSchema("int64"),
			"total_pages": integerSchema("int32"),
			"summary":     schemaRef("AdminRemoteInventorySummary"),
		}),
		"EnvelopeAdminRemoteInventoryPage": internalEnvelope(schemaRef("AdminRemoteInventoryPage")),
		"ExternalAccountsRefreshPreviewRequest": objectSchema([]string{"scope_mode"}, map[string]any{
			"scope_mode": Schema{"type": "string", "enum": []string{"matching", "selected"}},
			"connection_ids": Schema{
				"type":     "array",
				"maxItems": 500,
				"items":    integerSchema("uint64"),
			},
			"family":         Schema{"type": "string", "enum": []string{"", "all", "gmail", "outlook"}},
			"group_id":       nullable(integerSchema("uint64")),
			"ungrouped":      boolSchema(),
			"tag_id":         nullable(integerSchema("uint64")),
			"status":         Schema{"type": "string", "enum": []string{"", "all", "healthy", "reauth", "error", "ok", "paused", "syncing"}},
			"only_failed":    boolSchema(),
			"q":              stringSchema(""),
			"created_from":   stringSchema("date-time"),
			"created_before": stringSchema("date-time"),
		}),
		"ExternalAccountsRefreshPreviewGroup": objectSchema([]string{"family", "eligible_count", "connection_ids", "exceeds_single_batch"}, map[string]any{
			"family":               Schema{"type": "string", "enum": []string{"gmail", "outlook"}},
			"eligible_count":       integerSchema("int32"),
			"connection_ids":       arraySchema(integerSchema("uint64")),
			"exceeds_single_batch": boolSchema(),
		}),
		"ExternalAccountsRefreshPreviewResponse": objectSchema([]string{
			"scope_mode", "total_matched", "eligible_count", "rejected_count",
			"cross_page_execution_supported", "max_batch_size", "groups",
		}, map[string]any{
			"scope_mode":                     Schema{"type": "string", "enum": []string{"matching", "selected"}},
			"total_matched":                  integerSchema("int32"),
			"eligible_count":                 integerSchema("int32"),
			"rejected_count":                 integerSchema("int32"),
			"cross_page_execution_supported": boolSchema(),
			"max_batch_size":                 integerSchema("int32"),
			"preview_token":                  stringSchema(""),
			"target_hash":                    stringSchema(""),
			"groups":                         arraySchema(schemaRef("ExternalAccountsRefreshPreviewGroup")),
		}),
		"RefreshPreviewResponse": objectSchema([]string{
			"scope_mode", "total_matched", "eligible_count", "rejected_count",
			"cross_page_execution_supported", "max_batch_size", "groups",
		}, map[string]any{
			"scope_mode":                     Schema{"type": "string", "enum": []string{"matching", "selected"}},
			"total_matched":                  integerSchema("int32"),
			"eligible_count":                 integerSchema("int32"),
			"rejected_count":                 integerSchema("int32"),
			"cross_page_execution_supported": boolSchema(),
			"max_batch_size":                 integerSchema("int32"),
			"preview_token":                  stringSchema(""),
			"target_hash":                    stringSchema(""),
			"groups":                         arraySchema(schemaRef("ExternalAccountsRefreshPreviewGroup")),
		}),
		"CreateRemoteRefreshJobRequest": objectSchema([]string{"family"}, map[string]any{
			"family":         Schema{"type": "string", "enum": []string{"gmail", "outlook"}},
			"connection_ids": arraySchema(integerSchema("uint64")),
			"only_failed":    boolSchema(),
			"concurrency":    Schema{"type": "integer", "format": "int32", "minimum": 1, "maximum": 50},
			"request_id":     stringSchema(""),
			"preview_token":  stringSchema(""),
		}),
		"RemoteRefreshJob": objectSchema([]string{
			"id", "owner_id", "status", "total", "succeeded", "failed", "skipped", "unknown",
			"has_persisted_items", "revision", "concurrency", "stop_requested", "created_at", "updated_at",
		}, map[string]any{
			"id":                  integerSchema("uint64"),
			"owner_id":            integerSchema("uint64"),
			"family":              Schema{"type": "string", "enum": []string{"gmail", "outlook"}},
			"request_id":          stringSchema(""),
			"status":              stringSchema(""),
			"total":               integerSchema("int32"),
			"succeeded":           integerSchema("int32"),
			"failed":              integerSchema("int32"),
			"skipped":             integerSchema("int32"),
			"unknown":             integerSchema("int32"),
			"has_persisted_items": boolSchema(),
			"revision":            integerSchema("int64"),
			"reason_code":         stringSchema(""),
			"concurrency":         integerSchema("int32"),
			"stop_requested":      boolSchema(),
			"started_at":          nullable(stringSchema("date-time")),
			"finished_at":         nullable(stringSchema("date-time")),
			"created_at":          stringSchema("date-time"),
			"updated_at":          stringSchema("date-time"),
		}),
		"EnvelopeExternalAccountsRefreshPreview": internalEnvelope(schemaRef("ExternalAccountsRefreshPreviewResponse")),
		"AppDonationLedger": objectSchema([]string{
			"id", "domain", "status", "stage", "factor_bps", "reward_eligible",
			"reward_cents", "reward_api_calls", "reward_draws", "eligible_from",
			"created_at", "min_stay_days", "commitment_days", "repair_days", "violation_days",
		}, map[string]any{
			"id":               integerSchema("uint64"),
			"domain":           stringSchema(""),
			"domain_id":        nullable(integerSchema("uint64")),
			"status":           stringSchema(""),
			"stage":            stringSchema(""),
			"factor_bps":       integerSchema("int64"),
			"reward_eligible":  boolSchema(),
			"reward_cents":     integerSchema("int64"),
			"reward_api_calls": integerSchema("int64"),
			"reward_draws":     integerSchema("int64"),
			"eligible_from":    stringSchema("date-time"),
			"commit_until":     nullable(stringSchema("date-time")),
			"qualified_at":     nullable(stringSchema("date-time")),
			"granted_at":       nullable(stringSchema("date-time")),
			"suspended_at":     nullable(stringSchema("date-time")),
			"paused_at":        nullable(stringSchema("date-time")),
			"repair_until":     nullable(stringSchema("date-time")),
			"exited_at":        nullable(stringSchema("date-time")),
			"created_at":       stringSchema("date-time"),
			"min_stay_days":    integerSchema("int32"),
			"commitment_days":  integerSchema("int32"),
			"repair_days":      integerSchema("int32"),
			"violation_days":   integerSchema("int32"),
		}),
		"AppDonationsSummary": objectSchema([]string{
			"total", "active", "cooling", "qualified", "granted", "paused", "exited",
			"total_reward_cents", "total_reward_api_calls", "total_reward_draws",
		}, map[string]any{
			"total":                  integerSchema("int64"),
			"active":                 integerSchema("int64"),
			"cooling":                integerSchema("int64"),
			"qualified":              integerSchema("int64"),
			"granted":                integerSchema("int64"),
			"paused":                 integerSchema("int64"),
			"exited":                 integerSchema("int64"),
			"total_reward_cents":     integerSchema("int64"),
			"total_reward_api_calls": integerSchema("int64"),
			"total_reward_draws":     integerSchema("int64"),
		}),
		"AppDonationPage": objectSchema([]string{"items", "page", "per_page", "total", "total_pages", "summary"}, map[string]any{
			"items":       arraySchema(schemaRef("AppDonationLedger")),
			"page":        integerSchema("int32"),
			"per_page":    integerSchema("int32"),
			"total":       integerSchema("int64"),
			"total_pages": integerSchema("int32"),
			"summary":     schemaRef("AppDonationsSummary"),
		}),
		"EnvelopeAppDonationPage": internalEnvelope(schemaRef("AppDonationPage")),
		"AppBatchTaskItem": objectSchema([]string{
			"id", "name", "mode", "duration_minutes", "status", "created_at", "total", "confirmed", "pending",
		}, map[string]any{
			"id":               integerSchema("uint64"),
			"name":             stringSchema(""),
			"mode":             Schema{"type": "string", "enum": []string{"precise", "quick"}},
			"duration_minutes": integerSchema("int32"),
			"status":           stringSchema(""),
			"created_at":       stringSchema("date-time"),
			"first_started_at": nullable(stringSchema("date-time")),
			"total":            integerSchema("int32"),
			"confirmed":        integerSchema("int32"),
			"pending":          integerSchema("int32"),
		}),
		"AppBatchTasksSummary": objectSchema([]string{
			"total", "draft", "partial", "running", "checking", "completed", "stopped",
		}, map[string]any{
			"total":     integerSchema("int64"),
			"draft":     integerSchema("int64"),
			"partial":   integerSchema("int64"),
			"running":   integerSchema("int64"),
			"checking":  integerSchema("int64"),
			"completed": integerSchema("int64"),
			"stopped":   integerSchema("int64"),
		}),
		"AppBatchTaskPage": objectSchema([]string{"items", "page", "per_page", "total", "total_pages", "summary"}, map[string]any{
			"items":       arraySchema(schemaRef("AppBatchTaskItem")),
			"page":        integerSchema("int32"),
			"per_page":    integerSchema("int32"),
			"total":       integerSchema("int64"),
			"total_pages": integerSchema("int32"),
			"summary":     schemaRef("AppBatchTasksSummary"),
		}),
		"EnvelopeAppBatchTaskPage": internalEnvelope(schemaRef("AppBatchTaskPage")),
		"AppBatchTargetItem": objectSchema([]string{
			"id", "email", "status", "problem", "message_available", "corrected",
		}, map[string]any{
			"id":                integerSchema("uint64"),
			"email":             stringSchema(""),
			"expected":          stringSchema(""),
			"revision":          integerSchema("uint64"),
			"status":            stringSchema(""),
			"problem":           stringSchema(""),
			"round_id":          nullable(integerSchema("uint64")),
			"original_status":   stringSchema(""),
			"message_available": boolSchema(),
			"corrected":         boolSchema(),
		}),
		"AppBatchTaskItemsSummary": objectSchema([]string{
			"total", "pending", "waiting", "review", "confirmed", "missed", "incomplete", "stopped", "corrected",
		}, map[string]any{
			"total":      integerSchema("int64"),
			"pending":    integerSchema("int64"),
			"waiting":    integerSchema("int64"),
			"review":     integerSchema("int64"),
			"confirmed":  integerSchema("int64"),
			"missed":     integerSchema("int64"),
			"incomplete": integerSchema("int64"),
			"stopped":    integerSchema("int64"),
			"corrected":  integerSchema("int64"),
		}),
		"AppBatchTaskItemPage": objectSchema([]string{"items", "page", "per_page", "total", "total_pages", "summary"}, map[string]any{
			"items":       arraySchema(schemaRef("AppBatchTargetItem")),
			"page":        integerSchema("int32"),
			"per_page":    integerSchema("int32"),
			"total":       integerSchema("int64"),
			"total_pages": integerSchema("int32"),
			"summary":     schemaRef("AppBatchTaskItemsSummary"),
		}),
		"EnvelopeAppBatchTaskItemPage": internalEnvelope(schemaRef("AppBatchTaskItemPage")),
		"AdminWorkerRoleStatus": objectSchema(
			[]string{"role", "mode", "config_epoch", "online", "healthy_instances", "draining_instances", "waiting_jobs"},
			map[string]any{
				"role":               Schema{"type": "string", "enum": models.AllWorkerRoles()},
				"mode":               Schema{"type": "string", "enum": []string{models.WorkerModeLocal, models.WorkerModeExternal}},
				"config_epoch":       integerSchema("int64"),
				"online":             boolSchema(),
				"healthy_instances":  integerSchema("int32"),
				"draining_instances": integerSchema("int32"),
				"waiting_jobs":       integerSchema("int64"),
			},
		),
		"AdminWorkerStatusResponse": objectSchema(
			[]string{"checked_at", "has_external_roles", "has_offline_external_roles", "offline_roles", "roles"},
			map[string]any{
				"checked_at":                 stringSchema("date-time"),
				"has_external_roles":         boolSchema(),
				"has_offline_external_roles": boolSchema(),
				"offline_roles":              arraySchema(Schema{"type": "string", "enum": models.AllWorkerRoles()}),
				"roles":                      arraySchema(schemaRef("AdminWorkerRoleStatus")),
			},
		),
		"EnvelopeAdminWorkerStatusResponse": internalEnvelope(schemaRef("AdminWorkerStatusResponse")),
	}
}
