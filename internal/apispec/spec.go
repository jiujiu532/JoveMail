package apispec

import (
	"encoding/json"
	"net/http"
	"sort"
	"strconv"
	"strings"

	"github.com/goccy/go-yaml"
)

type OpenAPI struct {
	OpenAPI           string              `json:"openapi" yaml:"openapi"`
	Info              Info                `json:"info" yaml:"info"`
	Servers           []Server            `json:"servers,omitempty" yaml:"servers,omitempty"`
	Tags              []Tag               `json:"tags,omitempty" yaml:"tags,omitempty"`
	Paths             map[string]PathItem `json:"paths" yaml:"paths"`
	Components        Components          `json:"components" yaml:"components"`
	XJovemailFrontend []FrontendOperation `json:"x-jovemail-frontend,omitempty" yaml:"x-jovemail-frontend,omitempty"`
}

type Info struct {
	Title       string `json:"title" yaml:"title"`
	Version     string `json:"version" yaml:"version"`
	Description string `json:"description,omitempty" yaml:"description,omitempty"`
}

type Server struct {
	URL         string `json:"url" yaml:"url"`
	Description string `json:"description,omitempty" yaml:"description,omitempty"`
}

type Tag struct {
	Name        string `json:"name" yaml:"name"`
	Description string `json:"description,omitempty" yaml:"description,omitempty"`
}

type Components struct {
	Schemas         map[string]Schema         `json:"schemas" yaml:"schemas"`
	SecuritySchemes map[string]SecurityScheme `json:"securitySchemes,omitempty" yaml:"securitySchemes,omitempty"`
}

type SecurityScheme struct {
	Type        string `json:"type" yaml:"type"`
	In          string `json:"in,omitempty" yaml:"in,omitempty"`
	Name        string `json:"name,omitempty" yaml:"name,omitempty"`
	Description string `json:"description,omitempty" yaml:"description,omitempty"`
}

type PathItem map[string]OpenAPIOperation

type OpenAPIOperation struct {
	Tags          []string                   `json:"tags,omitempty" yaml:"tags,omitempty"`
	Summary       string                     `json:"summary,omitempty" yaml:"summary,omitempty"`
	Description   string                     `json:"description,omitempty" yaml:"description,omitempty"`
	OperationID   string                     `json:"operationId" yaml:"operationId"`
	Security      []map[string][]string      `json:"security,omitempty" yaml:"security,omitempty"`
	Parameters    []OpenAPIParameter         `json:"parameters,omitempty" yaml:"parameters,omitempty"`
	RequestBody   *OpenAPIRequestBody        `json:"requestBody,omitempty" yaml:"requestBody,omitempty"`
	Responses     map[string]OpenAPIResponse `json:"responses" yaml:"responses"`
	XJovemailAuth string                     `json:"x-jovemail-auth,omitempty" yaml:"x-jovemail-auth,omitempty"`
}

type OpenAPIParameter struct {
	Name        string `json:"name" yaml:"name"`
	In          string `json:"in" yaml:"in"`
	Required    bool   `json:"required,omitempty" yaml:"required,omitempty"`
	Description string `json:"description,omitempty" yaml:"description,omitempty"`
	Schema      Schema `json:"schema,omitempty" yaml:"schema,omitempty"`
	Example     any    `json:"example,omitempty" yaml:"example,omitempty"`
}

type OpenAPIRequestBody struct {
	Description string                  `json:"description,omitempty" yaml:"description,omitempty"`
	Required    bool                    `json:"required,omitempty" yaml:"required,omitempty"`
	Content     map[string]MediaContent `json:"content" yaml:"content"`
}

type OpenAPIResponse struct {
	Description string                  `json:"description" yaml:"description"`
	Content     map[string]MediaContent `json:"content,omitempty" yaml:"content,omitempty"`
}

type MediaContent struct {
	Schema  Schema `json:"schema,omitempty" yaml:"schema,omitempty"`
	Example any    `json:"example,omitempty" yaml:"example,omitempty"`
}

// This registry is the OpenAPI/docs source of truth. Keep it on the stable
// /api/... surface: no /api/v1, no SSE streams, and no admin/auth/API-key
// management endpoints in the API-key automation group.
var registry = []Operation{
	{
		ID:          "health",
		Method:      http.MethodGet,
		Path:        "/api/health",
		Tags:        []string{TagPublicMeta},
		Summary:     "健康检查",
		Description: "返回服务健康状态元数据。",
		Auth:        AuthPublic,
		Responses:   okResponses("EnvelopeHealth"),
		Frontend: &FrontendHints{
			Title:       "健康状态",
			Description: "检查 API 服务是否可访问。",
			RequestPath: "/api/health",
		},
	},
	{
		ID:          "versionInfo",
		Method:      http.MethodGet,
		Path:        "/api/version",
		Tags:        []string{TagPublicMeta},
		Summary:     "版本信息",
		Description: "返回当前服务版本、commit 和构建时间。",
		Auth:        AuthPublic,
		Responses:   okResponses("EnvelopeVersion"),
		Frontend: &FrontendHints{
			Title:       "版本信息",
			Description: "读取服务版本元数据。",
			RequestPath: "/api/version",
		},
	},
	{
		ID:          "apiDocsMarkdown",
		Method:      http.MethodGet,
		Path:        "/api/docs.md",
		Tags:        []string{TagPublicMeta},
		Summary:     "Markdown API 指南",
		Description: "返回由 API 注册表生成、适合 AI 阅读的 Markdown 指南。",
		Auth:        AuthPublic,
		Responses: []OperationResponse{
			{Status: http.StatusOK, Description: "Markdown 文档", SchemaName: ""},
		},
		Frontend: &FrontendHints{
			Title:       "Markdown 文档",
			Description: "读取适合 AI 阅读的 Markdown API 参考。",
			RequestPath: "/api/docs.md",
		},
	},
	{
		ID:          "apiSkillMarkdown",
		Method:      http.MethodGet,
		Path:        "/api/skill.md",
		Tags:        []string{TagPublicMeta},
		Summary:     "Skill 指南",
		Description: "返回由 API 注册表生成的 AI 助手 Skill 指南。",
		Auth:        AuthPublic,
		Responses: []OperationResponse{
			{Status: http.StatusOK, Description: "Markdown Skill 文档", SchemaName: ""},
		},
		Frontend: &FrontendHints{
			Title:       "Skill 指南",
			Description: "读取 AI 助手 Skill 使用说明。",
			RequestPath: "/api/skill.md",
		},
	},
	{
		ID:          "openAPIJSON",
		Method:      http.MethodGet,
		Path:        "/api/openapi.json",
		Tags:        []string{TagPublicMeta},
		Summary:     "OpenAPI JSON",
		Description: "返回 JSON 格式的 OpenAPI 文档。",
		Auth:        AuthPublic,
		Responses: []OperationResponse{
			{Status: http.StatusOK, Description: "OpenAPI JSON 文档", SchemaName: ""},
		},
		Frontend: &FrontendHints{
			Title:       "OpenAPI JSON",
			Description: "读取机器可读的 OpenAPI 文档。",
			RequestPath: "/api/openapi.json",
		},
	},
	{
		ID:          "openAPIYAML",
		Method:      http.MethodGet,
		Path:        "/api/openapi.yaml",
		Tags:        []string{TagPublicMeta},
		Summary:     "OpenAPI YAML",
		Description: "返回 YAML 格式的 OpenAPI 文档。",
		Auth:        AuthPublic,
		Responses: []OperationResponse{
			{Status: http.StatusOK, Description: "OpenAPI YAML 文档", SchemaName: ""},
		},
		Frontend: &FrontendHints{
			Title:       "OpenAPI YAML",
			Description: "读取 YAML 格式的机器可读 OpenAPI 文档。",
			RequestPath: "/api/openapi.yaml",
		},
	},
	{
		ID:          "availableDomains",
		Method:      http.MethodGet,
		Path:        "/api/domains/available",
		Tags:        []string{TagAutomation},
		Summary:     "可用域名",
		Description: "列出可选择的公共域名以及 API Key 拥有者可访问的私有域名。客户端和 AI 助手应把该端点作为生成邮箱前的域名选择入口，优先使用 data.public_domains 与 data.private_domains；data.domains 仅为旧客户端公共域名兼容字段。",
		Auth:        AuthAPIKey,
		Responses:   okResponses("EnvelopeAvailableDomains"),
		Frontend: &FrontendHints{
			Title:       "可用域名",
			Description: "生成邮箱前先用它发现公共域名和当前 API Key 可访问的私有域名。",
			RequestPath: "/api/domains/available",
		},
	},
	{
		ID:          "generateEmail",
		Method:      http.MethodPost,
		Path:        "/api/generate-email",
		Tags:        []string{TagAutomation},
		Summary:     "生成邮箱",
		Description: "为 API Key 调用方创建或复用邮箱。快捷新建仅使用套餐，不扣余额。可传 expected_unit_cents（分）确认单价；传 0 表示只接受免费新建，单价变化时返回 409，不消耗抵扣。复用有效邮箱不续期、不重新计价。站点要求正期限时，快捷新建返回 409，请改用 POST /api/domain-catalog/purchase 并指定 ttl_hours。默认生成普通邮箱 prefix@domain；设置 address_type=subdomain 可生成泛子域名邮箱 prefix@subdomain.domain，subdomain 留空时自动生成。传入 domain=*.example.com 会按父域 example.com 的泛子域名邮箱处理。设置 share=true 或 share.enabled=true 可在同一响应中创建邮箱分享；返回的 data.share.url 是分享页 URL，data.share.access_url 会在 URL fragment 中带上 #key=。",
		Auth:        AuthAPIKey,
		RequestBody: &RequestBody{Description: "可选的邮箱生成参数。", SchemaName: "GenerateEmailRequest", Example: "{\n  \"prefix\": \"verify\",\n  \"domain\": \"example.com\",\n  \"address_type\": \"root\",\n  \"share\": true\n}", Required: false},
		Responses: mailboxPurchaseResponses([]OperationResponse{
			{Status: http.StatusCreated, Description: "邮箱已创建", SchemaName: "EnvelopeGenerateEmail"},
			{Status: http.StatusOK, Description: "复用已有邮箱", SchemaName: "EnvelopeGenerateEmail"},
		}, "地址或申请条件冲突。站点要求正期限时，请通过域名目录指定 ttl_hours"),
		Frontend: &FrontendHints{
			Title:        "生成邮箱",
			Description:  "创建邮箱，可同时生成带访问 key 的分享 URL。",
			RequestPath:  "/api/generate-email",
			BodyTemplate: "{\n  \"prefix\": \"verify\",\n  \"domain\": \"\",\n  \"address_type\": \"root\",\n  \"subdomain\": \"\",\n  \"share\": false\n}",
		},
	},
	{
		ID:          "listMailboxes",
		Method:      http.MethodGet,
		Path:        "/api/mailboxes",
		Tags:        []string{TagAutomation},
		Summary:     "邮箱列表",
		Description: "列出 API Key 拥有者创建的邮箱。使用 page 和 per_page 获取分页响应。",
		Auth:        AuthAPIKey,
		Parameters: []Parameter{
			queryParam("page", "分页页码。", integerSchema("int32"), false, 1),
			queryParam("per_page", "每页数量。", integerSchema("int32"), false, 20),
			queryParam("q", "可按邮箱地址、本地部分或主机名搜索。", stringSchema(""), false, "verify"),
		},
		Responses: okResponses("EnvelopeMailboxPage"),
		Frontend: &FrontendHints{
			Title:         "邮箱列表",
			Description:   "列出 API Key 拥有者创建的邮箱。",
			RequestPath:   "/api/mailboxes",
			QueryTemplate: "page=1&per_page=20",
		},
	},
	{
		ID:          "deleteMailbox",
		Method:      http.MethodDelete,
		Path:        "/api/mailboxes/{id}",
		Tags:        []string{TagAutomation},
		Summary:     "删除邮箱",
		Description: "删除指定邮箱记录以及该地址下已存储的邮件。",
		Auth:        AuthAPIKey,
		Parameters:  []Parameter{pathParam("id", "邮箱 ID。", integerSchema("uint64"), 45)},
		Responses:   okResponses("EnvelopeMailboxDelete"),
		Frontend: &FrontendHints{
			Title:       "删除邮箱",
			Description: "删除一个邮箱记录及其已存储邮件。",
			RequestPath: "/api/mailboxes/45",
			Dangerous:   true,
		},
	},
	{
		ID:          "listEmails",
		Method:      http.MethodGet,
		Path:        "/api/emails",
		Tags:        []string{TagAutomation},
		Summary:     "邮件列表",
		Description: "列出某个邮箱的邮件，不改变已读状态。使用 page 和 per_page 获取分页元数据。",
		Auth:        AuthAPIKey,
		Parameters: []Parameter{
			queryParam("email", "邮箱地址。", stringSchema("email"), true, "verify@example.com"),
			queryParam("page", "分页页码。", integerSchema("int32"), false, 1),
			queryParam("per_page", "每页数量。", integerSchema("int32"), false, 20),
			queryParam("limit", "兼容旧数组响应的数量限制。", integerSchema("int32"), false, 50),
		},
		Responses: okResponses("EnvelopeMessagePage"),
		Frontend: &FrontendHints{
			Title:         "邮件列表",
			Description:   "列出邮箱邮件，不会自动标记已读。",
			RequestPath:   "/api/emails",
			QueryTemplate: "email=verify@example.com&page=1&per_page=20",
		},
	},
	{
		ID:          "nextEmail",
		Method:      http.MethodGet,
		Path:        "/api/emails/next",
		Tags:        []string{TagAutomation},
		Summary:     "下一封未读邮件",
		Description: "返回邮箱中最新的未读邮件，并自动将该邮件标记为已读。没有未读邮件时返回 has_email=false。并发争抢达到重试上限且仍有未读时返回 409，请稍后重试。",
		Auth:        AuthAPIKey,
		Parameters:  []Parameter{queryParam("email", "邮箱地址。", stringSchema("email"), true, "verify@example.com")},
		Responses:   append(okResponses("EnvelopeNextEmail"), OperationResponse{Status: http.StatusConflict, Description: "领取竞争，请稍后重试", SchemaName: "ErrorEnvelope"}),
		Frontend: &FrontendHints{
			Title:         "下一封未读邮件",
			Description:   "轮询最新未读邮件，并自动标记为已读。",
			RequestPath:   "/api/emails/next",
			QueryTemplate: "email=verify@example.com",
		},
	},
	{
		ID:          "getEmail",
		Method:      http.MethodGet,
		Path:        "/api/email/{id}",
		Tags:        []string{TagAutomation},
		Summary:     "读取邮件",
		Description: "按 ID 读取一封邮件，包含文本正文、可用时的安全 HTML、邮件头和附件元数据。",
		Auth:        AuthAPIKey,
		Parameters:  []Parameter{pathParam("id", "邮件 ID。", stringSchema(""), "msg-uuid")},
		Responses:   okResponses("EnvelopeMessageDetail"),
		Frontend: &FrontendHints{
			Title:       "读取邮件",
			Description: "读取一封邮件的正文、邮件头、已读状态和附件元数据。",
			RequestPath: "/api/email/msg-uuid",
		},
	},
	{
		ID:          "listRemoteMail",
		Method:      http.MethodGet,
		Path:        "/api/remote-mail",
		Tags:        []string{TagAutomation},
		Summary:     "按地址/别名实时读取远程邮件",
		Description: "API Key 或登录会话。按邮箱地址或 JoveMail 本地别名解析 owner 下的远程连接，并实时 Graph/IMAP 取信。不是本地域名 `/api/emails`。",
		Auth:        AuthAPIKey,
		Parameters: []Parameter{
			queryParam("email", "主地址或本地查询别名。", stringSchema("email"), true, "user@gmail.com"),
			queryParam("folder", "文件夹：inbox/junk/deleted/all。", stringSchema(""), false, "inbox"),
			queryParam("q", "关键词。", stringSchema(""), false, "code"),
			queryParam("from", "发件人。", stringSchema(""), false, "noreply@"),
			queryParam("subject", "主题。", stringSchema(""), false, "verify"),
			queryParam("skip", "跳过条数。", integerSchema("int32"), false, 0),
			queryParam("top", "返回条数，最大 50。", integerSchema("int32"), false, 25),
		},
		Responses: okResponses("EnvelopeRemoteMailList"),
		Frontend: &FrontendHints{
			Title:         "远程实时取信",
			Description:   "按 email/alias 实时取信（非本地域）。",
			RequestPath:   "/api/remote-mail",
			QueryTemplate: "email=user@gmail.com&folder=inbox&top=25",
		},
	},
	{
		ID:          "nextRemoteMail",
		Method:      http.MethodGet,
		Path:        "/api/remote-mail/next",
		Tags:        []string{TagAutomation},
		Summary:     "获取下一封未读远程邮件",
		Description: "API Key 或登录会话。优先返回已导入未读；否则实时拉 inbox 中第一封未读。",
		Auth:        AuthAPIKey,
		Parameters: []Parameter{
			queryParam("email", "主地址或本地查询别名。", stringSchema("email"), true, "user@gmail.com"),
			queryParam("folder", "实时回退时的文件夹。", stringSchema(""), false, "inbox"),
		},
		Responses: okResponses("EnvelopeRemoteMailNext"),
		Frontend: &FrontendHints{
			Title:         "下一封远程未读",
			Description:   "验证码轮询用。",
			RequestPath:   "/api/remote-mail/next",
			QueryTemplate: "email=user@gmail.com",
		},
	},
	{
		ID:          "getRemoteMailMessage",
		Method:      http.MethodGet,
		Path:        "/api/remote-mail/messages/{message_id}",
		Tags:        []string{TagAutomation},
		Summary:     "读取已导入的远程邮件详情",
		Description: "API Key 或登录会话。仅 owner 下 remote_connection_id 非空的导入邮件。",
		Auth:        AuthAPIKey,
		Parameters:  []Parameter{pathParam("message_id", "邮件 ID。", stringSchema(""), "msg-uuid")},
		Responses:   okResponses("EnvelopeMessageDetail"),
		Frontend: &FrontendHints{
			Title:       "远程导入邮件详情",
			Description: "按 ID 读取远程导入邮件。",
			RequestPath: "/api/remote-mail/messages/msg-uuid",
		},
	},
	{
		ID:          "listRemoteMailAccounts",
		Method:      http.MethodGet,
		Path:        "/api/remote-mail/accounts",
		Tags:        []string{TagAutomation},
		Summary:     "列出远程邮箱账号池",
		Description: "API Key 或登录会话。列出当前 owner 的远程连接（无凭据）。",
		Auth:        AuthAPIKey,
		Parameters:  []Parameter{queryParam("family", "可选 gmail/outlook。", schemaRef("RemoteFamily"), false, "outlook")},
		Responses:   okResponses("EnvelopeGeneric"),
		Frontend: &FrontendHints{
			Title:         "远程账号池",
			Description:   "列出远程连接（无 secret）。",
			RequestPath:   "/api/remote-mail/accounts",
			QueryTemplate: "family=outlook",
		},
	},
	{
		ID:          "markEmailRead",
		Method:      http.MethodPatch,
		Path:        "/api/email/{id}/read",
		Tags:        []string{TagAutomation},
		Summary:     "标记邮件已读",
		Description: "将一封邮件标记为已读。",
		Auth:        AuthAPIKey,
		Parameters:  []Parameter{pathParam("id", "邮件 ID。", stringSchema(""), "msg-uuid")},
		Responses:   okResponses("EnvelopeMarkRead"),
		Frontend: &FrontendHints{
			Title:       "标记已读",
			Description: "将一封邮件标记为已读。",
			RequestPath: "/api/email/msg-uuid/read",
		},
	},
	{
		ID:          "deleteEmail",
		Method:      http.MethodDelete,
		Path:        "/api/email/{id}",
		Tags:        []string{TagAutomation},
		Summary:     "删除邮件",
		Description: "删除 API Key 调用方有权限访问的一封邮件。",
		Auth:        AuthAPIKey,
		Parameters:  []Parameter{pathParam("id", "邮件 ID。", stringSchema(""), "msg-uuid")},
		Responses:   okResponses("EnvelopeDeleteMessage"),
		Frontend: &FrontendHints{
			Title:       "删除邮件",
			Description: "删除当前 API Key 可访问的一封邮件。",
			RequestPath: "/api/email/msg-uuid",
			Dangerous:   true,
		},
	},
	{
		ID:          "clearEmails",
		Method:      http.MethodDelete,
		Path:        "/api/emails/clear",
		Tags:        []string{TagAutomation},
		Summary:     "清空邮箱邮件",
		Description: "清空邮件并保留邮箱。建议同时传确认时的 mailbox_id，同址重建后旧编号返回 409。API Key 省略编号时按当前地址操作。",
		Auth:        AuthAPIKey,
		Parameters: []Parameter{
			queryParam("email", "邮箱地址。", stringSchema("email"), true, "verify@example.com"),
			queryParam("mailbox_id", "确认时的实体邮箱 ID，0 只匹配私域泛收。", Schema{"type": "integer", "format": "int64", "minimum": 0}, false, 45),
		},
		Responses: append(okResponses("EnvelopeClearEmails"), OperationResponse{Status: http.StatusConflict, Description: "邮箱已变化，请重新确认", SchemaName: "ErrorEnvelope"}),
		Frontend: &FrontendHints{
			Title:         "清空收件箱",
			Description:   "只删邮件，保留邮箱。请填入确认时的邮箱 ID，私域泛收填 0。ID 不符时返回 409。API Key 省略 ID 时按当前地址清空。",
			RequestPath:   "/api/emails/clear",
			QueryTemplate: "email=verify@example.com&mailbox_id=45",
			Dangerous:     true,
		},
	},
	{
		ID:          "stats",
		Method:      http.MethodGet,
		Path:        "/api/stats",
		Tags:        []string{TagAutomation},
		Summary:     "统计信息",
		Description: "返回 API Key 拥有者可见的统计数据。",
		Auth:        AuthAPIKey,
		Responses:   okResponses("EnvelopeStats"),
		Frontend: &FrontendHints{
			Title:       "统计信息",
			Description: "获取 API Key 拥有者可见的统计数据。",
			RequestPath: "/api/stats",
		},
	},
	{
		ID:          "recentEmails",
		Method:      http.MethodGet,
		Path:        "/api/emails/recent",
		Tags:        []string{TagWebSession},
		Summary:     "近期邮件",
		Description: "网页登录会话端点。返回当前登录用户第一方本地域名邮箱近期收到的邮件摘要列表，用于仪表盘快速预览。",
		Auth:        AuthSession,
		Parameters: []Parameter{
			queryParam("limit", "返回条数，默认 5，最大 20。", integerSchema("int32"), false, 5),
		},
		Responses: okResponses("EnvelopeMessagePage"),
	},
	{
		ID:          "quotaUsage",
		Method:      http.MethodGet,
		Path:        "/api/quota/usage",
		Tags:        []string{TagWebSession},
		Summary:     "配额用量",
		Description: "网页登录会话端点。返回当前登录用户在生效套餐下各配额维度的用量视图。limit 为 0 表示无上限，remaining 为 -1 表示无上限，reset_at 仅在周期重置维度上返回。",
		Auth:        AuthSession,
		Responses:   okResponses("EnvelopeQuotaUsage"),
	},
	{
		ID:          "getMailPlanes",
		Method:      http.MethodGet,
		Path:        "/api/mail-planes",
		Tags:        []string{TagWebSession},
		Summary:     "邮件平面开关",
		Description: "网页登录会话端点。返回域名邮箱与高级邮箱的开放状态、购买范围和各远程类型的开售状态。响应不含库存地址或密钥。",
		Auth:        AuthSession,
		Responses:   okResponses("EnvelopeMailPlanes"),
	},
	{
		ID:          "getAdvancedCatalog",
		Method:      http.MethodGet,
		Path:        "/api/advanced-catalog",
		Tags:        []string{TagWebSession},
		Summary:     "本站高级货架",
		Description: "按类型返回在售状态、可售库存、固定租期及会员报价。unit_cents 为原单价，discount_bps 为减免基点，amount_cents 为折后每个邮箱的租金，单位为分。",
		Auth:        AuthSession,
		Responses:   okResponses("EnvelopeAdvancedCatalog"),
	},
	{
		ID:          "purchaseAdvancedCatalog",
		Method:      http.MethodPost,
		Path:        "/api/advanced-catalog/purchase",
		Tags:        []string{TagWebSession},
		Summary:     "购买本站高级邮箱",
		Description: "网页登录会话端点。第一期只接受 outlook。按数量整单抽号，库存不足则零成交。停售、调价或租期变更后，确认当前协议并以原请求号和原参数重试，只返回仍有效的原租约，不会再次分配或扣款。响应只有租客可见的 id、address、family、provider_kind、expires_at，不含密钥。",
		Auth:        AuthSession,
		RequestBody: &RequestBody{Description: "选择类型和数量，确认固定租期与总金额。相同操作重试须沿用 request_id，不能指定地址或续租。", SchemaName: "AdvancedPurchaseRequest", Required: true},
		Responses:   mailboxPurchaseResponses(okResponses("EnvelopeAdvancedPurchase"), "库存、租期、报价或原订单条件冲突"),
	},
	{
		ID:          "getSharedLink",
		Method:      http.MethodGet,
		Path:        "/api/shared/{token}",
		Tags:        []string{TagPublicShare},
		Summary:     "读取分享邮箱",
		Description: "邮箱分享 token 的公开端点。设了提取码且未传入 key 时返回锁定元数据，免提取码或传入正确 key 时返回邮箱元数据。",
		Auth:        AuthPublic,
		Parameters: []Parameter{
			pathParam("token", "创建分享时一次性返回的分享 token。", stringSchema(""), "share-jovemail_xxx"),
			queryParam("key", "邮箱分享提取码，设了提取码时需传入以解锁。", stringSchema(""), false, "A3K7M9P2"),
		},
		Responses: okResponses("EnvelopePublicShared"),
		Frontend: &FrontendHints{
			Title:         "读取分享邮箱",
			Description:   "打开分享 token；设了提取码的分享可传入 key 解锁。",
			RequestPath:   "/api/shared/share-jovemail_xxx",
			QueryTemplate: "key=A3K7M9P2",
		},
	},
	{
		ID:          "listSharedMailboxMessages",
		Method:      http.MethodGet,
		Path:        "/api/shared/{token}/messages",
		Tags:        []string{TagPublicShare},
		Summary:     "分享邮箱邮件列表",
		Description: "列出邮箱分享中的邮件。设了提取码时需在 key 查询参数中提供分享提取码；免提取码链接可直接访问。",
		Auth:        AuthPublic,
		Parameters: []Parameter{
			pathParam("token", "邮箱分享 token。", stringSchema(""), "share-jovemail_xxx"),
			queryParam("key", "邮箱分享提取码，设了提取码时需传入。", stringSchema(""), false, "A3K7M9P2"),
			queryParam("page", "分页页码。", integerSchema("int32"), false, 1),
			queryParam("per_page", "每页数量。", integerSchema("int32"), false, 20),
		},
		Responses: okResponses("EnvelopePublicSharedMailboxMessages"),
		Frontend: &FrontendHints{
			Title:         "分享邮箱邮件列表",
			Description:   "列出邮箱分享中的邮件（设了提取码时需携带 key）。",
			RequestPath:   "/api/shared/share-jovemail_xxx/messages",
			QueryTemplate: "key=A3K7M9P2&page=1&per_page=20",
		},
	},
	{
		ID:          "getSharedMailboxMessage",
		Method:      http.MethodGet,
		Path:        "/api/shared/{token}/messages/{message_id}",
		Tags:        []string{TagPublicShare},
		Summary:     "读取分享邮箱邮件",
		Description: "从邮箱分享中读取一封邮件。设了提取码时需提供分享提取码，且只返回属于该分享邮箱的邮件。",
		Auth:        AuthPublic,
		Parameters: []Parameter{
			pathParam("token", "邮箱分享 token。", stringSchema(""), "share-jovemail_xxx"),
			pathParam("message_id", "分享邮箱内的邮件 ID。", stringSchema(""), "msg-uuid"),
			queryParam("key", "邮箱分享提取码，设了提取码时需传入。", stringSchema(""), false, "A3K7M9P2"),
		},
		Responses: okResponses("EnvelopePublicSharedMailboxMessage"),
		Frontend: &FrontendHints{
			Title:         "读取分享邮箱邮件",
			Description:   "从邮箱分享中读取一封邮件（设了提取码时需携带 key）。",
			RequestPath:   "/api/shared/share-jovemail_xxx/messages/msg-uuid",
			QueryTemplate: "key=A3K7M9P2",
		},
	},
	{
		ID:          "createShareLink",
		Method:      http.MethodPost,
		Path:        "/api/share-links",
		Tags:        []string{TagWebSession},
		Summary:     "创建分享链接",
		Description: "网页登录会话端点。为当前登录用户创建域名邮箱或自绑外部邮箱分享链接，支持自动 8 位短提取码、自定义提取码或免提取码，并支持备注。",
		Auth:        AuthSession,
		RequestBody: &RequestBody{Description: "邮箱分享链接设置。", SchemaName: "CreateShareLinkRequest", Example: "{\n  \"resource_type\": \"mailbox\",\n  \"mailbox_id\": 45,\n  \"access_key_mode\": \"auto\",\n  \"note\": \"合作测试\"\n}", Required: true},
		Responses:   createdResponses("EnvelopeShareLink"),
	},
	{
		ID:          "listShareLinks",
		Method:      http.MethodGet,
		Path:        "/api/share-links",
		Tags:        []string{TagWebSession},
		Summary:     "分享链接列表",
		Description: "网页登录会话端点。分页列出当前登录用户的分享链接，支持按关键词、资源类型与状态跨页筛选，并附带全部自有链接的汇总统计。",
		Auth:        AuthSession,
		Parameters: append(paginationParams(),
			queryParam("q", "搜索关键词，匹配域名邮箱地址、外部邮箱地址、备注、token 前缀或正整数资源 ID。", stringSchema(""), false, "verify@example.com"),
			queryParam("resource_type", "按资源类型筛选：all（全部）、mailbox 或 remote_connection。", Schema{"type": "string", "enum": []any{"all", "mailbox", "remote_connection"}}, false, "all"),
			queryParam("status", "按链接状态筛选：all（全部）、active（生效中）或 inactive（已过期或已撤销）。", Schema{"type": "string", "enum": []any{"all", "active", "inactive"}}, false, "all"),
		),
		Responses: okResponses("EnvelopeShareLinkPage"),
	},
	{
		ID:          "bulkCreateShareLinks",
		Method:      http.MethodPost,
		Path:        "/api/share-links/bulk-create",
		Tags:        []string{TagWebSession},
		Summary:     "批量创建分享链接",
		Description: "网页登录会话端点。按选中的域名邮箱或自绑外部邮箱批量一对一创建分享链接（去重后最多 100 条），支持统一设置过期时间、备注与提取码模式。",
		Auth:        AuthSession,
		RequestBody: &RequestBody{
			Description: "批量创建参数：按 resource_type 传入对应资源 ID 列表及共享设置。",
			SchemaName:  "BulkCreateShareLinksRequest",
			Example:     "{\n  \"resource_type\": \"mailbox\",\n  \"mailbox_ids\": [45, 46],\n  \"access_key_mode\": \"auto\",\n  \"note\": \"批量分发\"\n}",
			Required:    true,
		},
		Responses: []OperationResponse{
			{Status: http.StatusCreated, Description: "已批量创建", SchemaName: "EnvelopeBulkCreateShareLinks"},
			{Status: http.StatusOK, Description: "所有目标均不可创建，返回失败明细", SchemaName: "EnvelopeBulkCreateShareLinks"},
		},
	},
	{
		ID:          "bulkDeleteShareLinks",
		Method:      http.MethodPost,
		Path:        "/api/share-links/bulk-delete",
		Tags:        []string{TagWebSession},
		Summary:     "批量删除分享链接",
		Description: "网页登录会话端点。按指定 ID 列表批量删除当前用户的分享链接（去重后最多 100 条），或设置 inactive_only=true 清理全部已过期/已撤销的分享链接，并级联删除对应访问日志。",
		Auth:        AuthSession,
		RequestBody: &RequestBody{
			Description: "批量删除参数：传入 ids 列表，或传 inactive_only=true 清理已失效链接。",
			SchemaName:  "BulkDeleteShareLinksRequest",
			Example:     "{\n  \"ids\": [1, 2],\n  \"inactive_only\": false\n}",
			Required:    true,
		},
		Responses: okResponses("EnvelopeBulkDeleteShareLinks"),
	},
	{
		ID:          "revealShareLinks",
		Method:      http.MethodPost,
		Path:        "/api/share-links/reveal",
		Tags:        []string{TagWebSession},
		Summary:     "按需取出分享链接副本",
		Description: "网页登录会话端点（拒绝 API Key）。本人按 ID 批量取出已加密保存的分享链接与提取码副本用于再复制或导出；未保存副本的历史链接返回 recoverable=false。",
		Auth:        AuthSession,
		RequestBody: &RequestBody{
			Description: "待取出副本的分享链接 ID 列表（去重后最多 100 条）。",
			SchemaName:  "RevealShareLinksRequest",
			Example:     "{\n  \"ids\": [1, 2]\n}",
			Required:    true,
		},
		Responses: okResponses("EnvelopeRevealShareLinks"),
	},
	{
		ID:          "getShareLink",
		Method:      http.MethodGet,
		Path:        "/api/share-links/{id}",
		Tags:        []string{TagWebSession},
		Summary:     "读取分享链接",
		Description: "网页登录会话端点。读取一个已管理的分享链接。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "分享链接 ID。", integerSchema("uint64"), 1)},
		Responses:   okResponses("EnvelopeShareLink"),
	},
	{
		ID:          "patchShareLink",
		Method:      http.MethodPatch,
		Path:        "/api/share-links/{id}",
		Tags:        []string{TagWebSession},
		Summary:     "更新分享链接",
		Description: "网页登录会话端点。更新一个分享链接的过期时间、备注或提取码模式（auto / custom / none）。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "分享链接 ID。", integerSchema("uint64"), 1)},
		RequestBody: &RequestBody{Description: "分享链接更新内容。", SchemaName: "PatchShareLinkRequest", Example: "{\n  \"expires_at\": \"2026-06-01T00:00:00Z\",\n  \"note\": \"合作测试\",\n  \"access_key_mode\": \"custom\",\n  \"access_key\": \"TEAM2026\"\n}", Required: false},
		Responses:   okResponses("EnvelopeShareLink"),
	},
	{
		ID:          "revokeShareLink",
		Method:      http.MethodPost,
		Path:        "/api/share-links/{id}/revoke",
		Tags:        []string{TagWebSession},
		Summary:     "撤销分享链接",
		Description: "网页登录会话端点。撤销一个分享链接。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "分享链接 ID。", integerSchema("uint64"), 1)},
		Responses:   okResponses("EnvelopeShareLink"),
	},
	{
		ID:          "deleteShareLink",
		Method:      http.MethodDelete,
		Path:        "/api/share-links/{id}",
		Tags:        []string{TagWebSession},
		Summary:     "Delete share link",
		Description: "Session-only endpoint. Deletes one managed share link and its access logs.",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "Share link ID.", integerSchema("uint64"), 1)},
		Responses:   okResponses("EnvelopeDeleted"),
	},
	{
		ID:          "rotateShareLinkToken",
		Method:      http.MethodPost,
		Path:        "/api/share-links/{id}/rotate-token",
		Tags:        []string{TagWebSession},
		Summary:     "重新生成完整分享链接",
		Description: "网页登录会话端点。重新生成分享的公开 token；原链接设有提取码时会同时轮换 8 位随机提取码，免提取码链接保持免提取码。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "分享链接 ID。", integerSchema("uint64"), 1)},
		Responses:   okResponses("EnvelopeShareLink"),
	},
	{
		ID:          "rotateShareLinkKey",
		Method:      http.MethodPost,
		Path:        "/api/share-links/{id}/rotate-key",
		Tags:        []string{TagWebSession},
		Summary:     "轮换邮箱分享 key",
		Description: "网页登录会话端点。轮换一个邮箱分享的访问 key，并只返回一次新 key。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "分享链接 ID。", integerSchema("uint64"), 1)},
		Responses:   okResponses("EnvelopeShareLink"),
	},
	{
		ID:          "listShareLinkAccessLogs",
		Method:      http.MethodGet,
		Path:        "/api/share-links/{id}/access-logs",
		Tags:        []string{TagWebSession},
		Summary:     "分享链接访问日志",
		Description: "网页登录会话端点。列出一个分享链接的访问尝试记录。",
		Auth:        AuthSession,
		Parameters:  append([]Parameter{pathParam("id", "分享链接 ID。", integerSchema("uint64"), 1)}, paginationParams()...),
		Responses:   okResponses("EnvelopeShareLinkAccessLogs"),
	},
	{
		ID:          "listWebhooks",
		Method:      http.MethodGet,
		Path:        "/api/webhooks",
		Tags:        []string{TagWebSession},
		Summary:     "Webhook 列表",
		Description: "网页登录会话端点。列出当前登录用户的 Webhook 端点。",
		Auth:        AuthSession,
		Parameters:  paginationParams(),
		Responses:   okResponses("EnvelopeWebhookPage"),
	},
	{
		ID:          "createWebhook",
		Method:      http.MethodPost,
		Path:        "/api/webhooks",
		Tags:        []string{TagWebSession},
		Summary:     "创建 Webhook",
		Description: "网页登录会话端点。创建一个 Webhook 端点。",
		Auth:        AuthSession,
		RequestBody: &RequestBody{Description: "Webhook 设置。", SchemaName: "WebhookRequest", Required: true},
		Responses:   createdResponses("EnvelopeWebhook"),
	},
	{
		ID:          "patchWebhook",
		Method:      http.MethodPatch,
		Path:        "/api/webhooks/{id}",
		Tags:        []string{TagWebSession},
		Summary:     "更新 Webhook",
		Description: "网页登录会话端点。更新一个 Webhook 端点。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "Webhook ID。", integerSchema("uint64"), 1)},
		RequestBody: &RequestBody{Description: "Webhook 更新内容。", SchemaName: "PatchWebhookRequest", Required: false},
		Responses:   okResponses("EnvelopeWebhook"),
	},
	{
		ID:          "deleteWebhook",
		Method:      http.MethodDelete,
		Path:        "/api/webhooks/{id}",
		Tags:        []string{TagWebSession},
		Summary:     "删除 Webhook",
		Description: "网页登录会话端点。删除一个 Webhook 端点。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "Webhook ID。", integerSchema("uint64"), 1)},
		Responses:   okResponses("EnvelopeDeleted"),
	},
	{
		ID:          "rotateWebhookSecret",
		Method:      http.MethodPost,
		Path:        "/api/webhooks/{id}/rotate-secret",
		Tags:        []string{TagWebSession},
		Summary:     "轮换 Webhook secret",
		Description: "网页登录会话端点。轮换一个 Webhook 端点的签名 secret。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "Webhook ID。", integerSchema("uint64"), 1)},
		Responses:   okResponses("EnvelopeWebhook"),
	},
	{
		ID:          "testWebhook",
		Method:      http.MethodPost,
		Path:        "/api/webhooks/{id}/test",
		Tags:        []string{TagWebSession},
		Summary:     "测试 Webhook",
		Description: "网页登录会话端点。将一次测试 Webhook 投递加入队列。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "Webhook ID。", integerSchema("uint64"), 1)},
		Responses:   okResponses("EnvelopeWebhookDelivery"),
	},
	{
		ID:          "listWebhookDeliveries",
		Method:      http.MethodGet,
		Path:        "/api/webhooks/{id}/deliveries",
		Tags:        []string{TagWebSession},
		Summary:     "Webhook 投递记录",
		Description: "网页登录会话端点。列出一个 Webhook 端点的投递尝试记录。",
		Auth:        AuthSession,
		Parameters:  append([]Parameter{pathParam("id", "Webhook ID。", integerSchema("uint64"), 1)}, paginationParams()...),
		Responses:   okResponses("EnvelopeWebhookDeliveries"),
	},
	{
		ID:          "listExtractorRules",
		Method:      http.MethodGet,
		Path:        "/api/extractor-rules",
		Tags:        []string{TagWebSession},
		Summary:     "提取规则列表",
		Description: "网页登录会话端点。列出当前用户可见的验证码/文本提取规则。",
		Auth:        AuthSession,
		Responses:   okResponses("EnvelopeGeneric"),
	},
	{
		ID:          "createExtractorRule",
		Method:      http.MethodPost,
		Path:        "/api/extractor-rules",
		Tags:        []string{TagWebSession},
		Summary:     "创建提取规则",
		Description: "网页登录会话端点。创建一条正则提取规则。",
		Auth:        AuthSession,
		Responses:   createdResponses("EnvelopeGeneric"),
	},
	{
		ID:          "previewExtractorRule",
		Method:      http.MethodPost,
		Path:        "/api/extractor-rules/preview",
		Tags:        []string{TagWebSession},
		Summary:     "预览提取规则",
		Description: "仅以本次样例和入站共用的规则校验与匹配，不读取邮箱或保存结果。",
		Auth:        AuthSession,
		RequestBody: &RequestBody{Required: true, SchemaName: "ExtractorPreviewRequest"},
		Responses:   okResponses("EnvelopeExtractorPreview"),
	},
	{
		ID:          "patchExtractorRule",
		Method:      http.MethodPatch,
		Path:        "/api/extractor-rules/{id}",
		Tags:        []string{TagWebSession},
		Summary:     "更新提取规则",
		Description: "网页登录会话端点。更新一条提取规则。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "规则 ID。", integerSchema("uint64"), 1)},
		Responses:   okResponses("EnvelopeGeneric"),
	},
	{
		ID:          "deleteExtractorRule",
		Method:      http.MethodDelete,
		Path:        "/api/extractor-rules/{id}",
		Tags:        []string{TagWebSession},
		Summary:     "删除提取规则",
		Description: "网页登录会话端点。删除一条提取规则。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "规则 ID。", integerSchema("uint64"), 1)},
		Responses:   okResponses("EnvelopeDeleted"),
	},
	{
		ID:          "listMessageExtractions",
		Method:      http.MethodGet,
		Path:        "/api/messages/{id}/extractions",
		Tags:        []string{TagWebSession},
		Summary:     "邮件提取结果",
		Description: "网页登录会话端点。列出一封邮件上的提取结果。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "邮件 ID。", stringSchema(""), "msg-uuid")},
		Responses:   okResponses("EnvelopeGeneric"),
	},
	{
		ID:          "listRemoteConnections",
		Method:      http.MethodGet,
		Path:        "/api/remote-connections",
		Tags:        []string{TagWebSession},
		Summary:     "远程邮箱连接列表",
		Description: "网页登录会话端点（cookie/session）。按 family 过滤 Gmail 或 Outlook 远程连接；与本地域名 `/api/emails` 无关。",
		Auth:        AuthSession,
		Parameters: []Parameter{
			queryParam("family", "产品族：gmail 或 outlook，必填。", schemaRef("RemoteFamily"), true, "gmail"),
			queryParam("group_id", "按分组 ID 过滤。", integerSchema("uint64"), false, 1),
			queryParam("tag_id", "按标签 ID 过滤。", integerSchema("uint64"), false, 1),
			queryParam("q", "搜索地址/显示名/备注。", stringSchema(""), false, "user@"),
		},
		Responses: okResponses("EnvelopeRemoteConnections"),
		Frontend: &FrontendHints{
			Title: "远程连接列表", Description: "Web 会话。按 family 列出 Gmail/Outlook 连接。",
			RequestPath: "/api/remote-connections", QueryTemplate: "family=gmail",
		},
	},
	{
		ID:          "createRemoteConnection",
		Method:      http.MethodPost,
		Path:        "/api/remote-connections",
		Tags:        []string{TagWebSession},
		Summary:     "创建远程邮箱连接",
		Description: "网页登录会话端点。创建 Gmail IMAP / generic IMAP / Microsoft Graph / Microsoft IMAP 连接；secret 加密存储且永不回显。",
		Auth:        AuthSession,
		Parameters:  []Parameter{queryParam("family", "产品族，必填；用于校验 provider_kind 归属。", schemaRef("RemoteFamily"), true, "outlook")},
		RequestBody: &RequestBody{
			Description: "连接创建参数。Gmail 用应用密码；Outlook 用 client_id + refresh_token（secret）。",
			SchemaName:  "RemoteConnectionCreateRequest",
			Example:     "{\n  \"provider_kind\": \"microsoft_graph\",\n  \"address\": \"user@outlook.com\",\n  \"secret\": \"REFRESH_TOKEN\",\n  \"client_id\": \"CLIENT_ID\"\n}",
			Required:    true,
		},
		Responses: createdResponses("EnvelopeRemoteConnection"),
		Frontend: &FrontendHints{
			Title: "创建远程连接", Description: "Web 会话。凭据只写不读。",
			RequestPath: "/api/remote-connections", QueryTemplate: "family=outlook",
			BodyTemplate: "{\n  \"provider_kind\": \"microsoft_graph\",\n  \"address\": \"user@outlook.com\",\n  \"secret\": \"REFRESH_TOKEN\",\n  \"client_id\": \"CLIENT_ID\"\n}",
		},
	},
	{
		ID:          "deleteRemoteConnection",
		Method:      http.MethodDelete,
		Path:        "/api/remote-connections/{id}",
		Tags:        []string{TagWebSession},
		Summary:     "删除远程邮箱连接",
		Description: "网页登录会话端点。删除当前用户拥有的远程连接及其导入邮件。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "连接 ID。", integerSchema("uint64"), 1), queryParam("family", "产品族：gmail 或 outlook，必填；错 family + 有效 id 视为 not-found。", schemaRef("RemoteFamily"), true, "gmail")},
		Responses:   okResponses("EnvelopeOk"),
		Frontend:    &FrontendHints{Title: "删除远程连接", Description: "Web 会话。删除连接。", RequestPath: "/api/remote-connections/1", Dangerous: true},
	},
	{
		ID:          "syncRemoteConnection",
		Method:      http.MethodPost,
		Path:        "/api/remote-connections/{id}/sync",
		Tags:        []string{TagWebSession},
		Summary:     "同步远程邮箱",
		Description: "网页登录会话端点。触发 Graph/IMAP 同步并把近期邮件导入连接作用域快照（默认 INBOX，非实时全量搜索）。status 表示连接健康状态。存储不足时 complete=false、stopped_reason=storage_exhausted，imported 只计已写入的副本。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "连接 ID。", integerSchema("uint64"), 1), queryParam("family", "产品族：gmail 或 outlook，必填；错 family + 有效 id 视为 not-found。", schemaRef("RemoteFamily"), true, "gmail")},
		Responses:   remoteImportResponses("EnvelopeRemoteSyncResult"),
		Frontend:    &FrontendHints{Title: "同步远程连接", Description: "Web 会话。导入连接邮件快照。", RequestPath: "/api/remote-connections/1/sync"},
	},
	{
		ID:          "pullAllRemoteMessages",
		Method:      http.MethodPost,
		Path:        "/api/remote-connections/{id}/pull-all",
		Tags:        []string{TagWebSession},
		Summary:     "拉取远程邮箱全部副本",
		Description: "网页登录会话端点。仅自绑所有者可调用。拉取收件箱和垃圾邮件，包含此前已删除的副本。folders 表示目标文件夹。存储不足返回 complete=false 和 stopped_reason=storage_exhausted。中途失败时已保存的副本仍保留。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "连接 ID。", integerSchema("uint64"), 1), queryParam("family", "产品族：gmail 或 outlook，必填；错 family + 有效 id 视为 not-found。", schemaRef("RemoteFamily"), true, "outlook")},
		Responses:   remoteImportResponses("EnvelopeRemotePullAll"),
		Frontend:    &FrontendHints{Title: "拉取全部", Description: "Web 会话。自绑号无视墓碑再导入。", RequestPath: "/api/remote-connections/1/pull-all"},
	},
	{
		ID:          "listRemoteMessages",
		Method:      http.MethodGet,
		Path:        "/api/remote-connections/{id}/messages",
		Tags:        []string{TagWebSession},
		Summary:     "列出远程连接邮件",
		Description: "网页登录会话端点。只返回当前用户指定远程连接已导入的邮件。支持 q/from/subject 与 page/per_page。不可用 `/api/emails` 读取。",
		Auth:        AuthSession,
		Parameters: []Parameter{
			pathParam("id", "连接 ID。", integerSchema("uint64"), 1),
			queryParam("family", "产品族：gmail 或 outlook，必填；错 family + 有效 id 视为 not-found。", schemaRef("RemoteFamily"), true, "gmail"),
			queryParam("q", "关键词（主题/发件人/正文）。", stringSchema(""), false, "code"),
			queryParam("from", "发件人过滤。", stringSchema(""), false, "noreply@"),
			queryParam("subject", "主题过滤。", stringSchema(""), false, "verify"),
			queryParam("page", "页码。", integerSchema("int32"), false, 1),
			queryParam("per_page", "每页数量。", integerSchema("int32"), false, 20),
		},
		Responses: okResponses("EnvelopeRemoteMessages"),
		Frontend:  &FrontendHints{Title: "远程邮件列表", Description: "连接作用域已导入邮件。", RequestPath: "/api/remote-connections/1/messages", QueryTemplate: "q=code&page=1&per_page=20"},
	},
	{
		ID:          "listRemoteLiveMessages",
		Method:      http.MethodGet,
		Path:        "/api/remote-connections/{id}/live-messages",
		Tags:        []string{TagWebSession},
		Summary:     "实时读取远程连接邮件",
		Description: "网页登录会话端点。从 Graph/IMAP 实时拉取；folder=inbox|junk|deleted|all；支持 q/from/subject/skip/top。",
		Auth:        AuthSession,
		Parameters: []Parameter{
			pathParam("id", "连接 ID。", integerSchema("uint64"), 1),
			queryParam("family", "产品族：gmail 或 outlook，必填；错 family + 有效 id 视为 not-found。", schemaRef("RemoteFamily"), true, "gmail"),
			queryParam("folder", "文件夹：inbox/junk/deleted/all。", stringSchema(""), false, "inbox"),
			queryParam("q", "关键词搜索。", stringSchema(""), false, "code"),
			queryParam("from", "发件人过滤。", stringSchema(""), false, "noreply@"),
			queryParam("subject", "主题过滤。", stringSchema(""), false, "verify"),
			queryParam("skip", "跳过条数。", integerSchema("int32"), false, 0),
			queryParam("top", "返回条数，最大 50。", integerSchema("int32"), false, 25),
		},
		Responses: okResponses("EnvelopeRemoteLiveResult"),
		Frontend:  &FrontendHints{Title: "实时远程邮件", Description: "folder + 搜索。", RequestPath: "/api/remote-connections/1/live-messages", QueryTemplate: "folder=inbox&top=25"},
	},
	{
		ID:          "listRemoteLiveAttachments",
		Method:      http.MethodGet,
		Path:        "/api/remote-connections/{id}/live-messages/{provider_message_id}/attachments",
		Tags:        []string{TagWebSession},
		Summary:     "列出 Graph 实时邮件附件",
		Description: "网页登录会话。仅 microsoft_graph。",
		Auth:        AuthSession,
		Parameters: []Parameter{
			pathParam("id", "连接 ID。", integerSchema("uint64"), 1),
			pathParam("provider_message_id", "Graph message id。", stringSchema(""), "AAMk..."),
			queryParam("family", "产品族：gmail 或 outlook，必填；错 family + 有效 id 视为 not-found。", schemaRef("RemoteFamily"), true, "gmail"),
		},
		Responses: okResponses("EnvelopeGeneric"),
	},
	{
		ID:          "downloadRemoteLiveAttachment",
		Method:      http.MethodGet,
		Path:        "/api/remote-connections/{id}/live-messages/{provider_message_id}/attachments/{attachment_id}",
		Tags:        []string{TagWebSession},
		Summary:     "下载 Graph 实时邮件附件",
		Description: "网页登录会话。仅 microsoft_graph。",
		Auth:        AuthSession,
		Parameters: []Parameter{
			pathParam("id", "连接 ID。", integerSchema("uint64"), 1),
			pathParam("provider_message_id", "Graph message id。", stringSchema(""), "AAMk..."),
			pathParam("attachment_id", "附件 ID。", stringSchema(""), "att"),
			queryParam("family", "产品族：gmail 或 outlook，必填；错 family + 有效 id 视为 not-found。", schemaRef("RemoteFamily"), true, "gmail"),
		},
		Responses: []OperationResponse{{Status: http.StatusOK, Description: "附件二进制"}},
	},
	{
		ID:          "downloadRemoteLiveMIME",
		Method:      http.MethodGet,
		Path:        "/api/remote-connections/{id}/live-messages/{provider_message_id}/raw",
		Tags:        []string{TagWebSession},
		Summary:     "下载 Graph 实时邮件 EML",
		Description: "网页登录会话。仅 microsoft_graph。",
		Auth:        AuthSession,
		Parameters: []Parameter{
			pathParam("id", "连接 ID。", integerSchema("uint64"), 1),
			pathParam("provider_message_id", "Graph message id。", stringSchema(""), "AAMk..."),
			queryParam("family", "产品族：gmail 或 outlook，必填；错 family + 有效 id 视为 not-found。", schemaRef("RemoteFamily"), true, "gmail"),
		},
		Responses: []OperationResponse{{Status: http.StatusOK, Description: "EML"}},
	},
	{
		ID:          "markRemoteLiveMessageRead",
		Method:      http.MethodPost,
		Path:        "/api/remote-connections/{id}/live-messages/{provider_message_id}/read",
		Tags:        []string{TagWebSession},
		Summary:     "标记 Graph 实时邮件已读",
		Description: "网页登录会话。仅 microsoft_graph。",
		Auth:        AuthSession,
		Parameters: []Parameter{
			pathParam("id", "连接 ID。", integerSchema("uint64"), 1),
			pathParam("provider_message_id", "Graph message id。", stringSchema(""), "AAMk..."),
			queryParam("family", "产品族：gmail 或 outlook，必填；错 family + 有效 id 视为 not-found。", schemaRef("RemoteFamily"), true, "gmail"),
		},
		Responses: okResponses("EnvelopeGeneric"),
	},
	{
		ID:          "downloadRemoteMessageAttachmentsZip",
		Method:      http.MethodGet,
		Path:        "/api/remote-connections/{id}/messages/{message_id}/attachments/download-all",
		Tags:        []string{TagWebSession},
		Summary:     "打包下载导入邮件全部附件",
		Description: "网页登录会话。ZIP 打包已落盘附件。",
		Auth:        AuthSession,
		Parameters: []Parameter{
			pathParam("id", "连接 ID。", integerSchema("uint64"), 1),
			pathParam("message_id", "邮件 ID。", stringSchema(""), "msg-uuid"),
			queryParam("family", "产品族：gmail 或 outlook，必填；错 family + 有效 id 视为 not-found。", schemaRef("RemoteFamily"), true, "gmail"),
		},
		Responses: []OperationResponse{{Status: http.StatusOK, Description: "ZIP"}},
	},
	{
		ID:          "bulkMarkRemoteMessagesRead",
		Method:      http.MethodPost,
		Path:        "/api/remote-connections/{id}/messages/bulk-read",
		Tags:        []string{TagWebSession},
		Summary:     "批量标记远程导入邮件已读",
		Description: "网页登录会话端点。仅标记当前连接可访问的导入副本，每次最多提交 50 个 ID。按去重后的请求顺序分别返回 updated_ids 和 failed_ids，无对应项时返回空数组。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "连接 ID。", integerSchema("uint64"), 1), queryParam("family", "产品族：gmail 或 outlook，必填；错 family + 有效 id 视为 not-found。", schemaRef("RemoteFamily"), true, "gmail")},
		RequestBody: &RequestBody{Description: "消息 ID 列表。", SchemaName: "RemoteBulkReadRequest", Example: "{\n  \"message_ids\": [\"msg-uuid\"]\n}", Required: true},
		Responses:   okResponses("EnvelopeRemoteBulkRead"),
		Frontend:    &FrontendHints{Title: "批量已读", Description: "导入邮件批量已读。", RequestPath: "/api/remote-connections/1/messages/bulk-read?family=gmail", BodyTemplate: "{\n  \"message_ids\": [\"msg-uuid\"]\n}"},
	},
	{
		ID:          "getRemoteMessage",
		Method:      http.MethodGet,
		Path:        "/api/remote-connections/{id}/messages/{message_id}",
		Tags:        []string{TagWebSession},
		Summary:     "读取远程连接邮件",
		Description: "网页登录会话端点。返回当前连接可访问的导入副本。原文下载以 raw_available 为准，附件下载需核对 downloadable 并使用当前连接的附件接口。",
		Auth:        AuthSession,
		Parameters: []Parameter{
			pathParam("id", "连接 ID。", integerSchema("uint64"), 1),
			pathParam("message_id", "邮件 ID。", stringSchema(""), "msg-uuid"),
			queryParam("family", "产品族：gmail 或 outlook，必填；错 family + 有效 id 视为 not-found。", schemaRef("RemoteFamily"), true, "gmail"),
		},
		Responses: okResponses("EnvelopeRemoteCopyDetail"),
		Frontend:  &FrontendHints{Title: "远程邮件详情", Description: "连接作用域邮件详情。", RequestPath: "/api/remote-connections/1/messages/msg-uuid?family=gmail"},
	},
	{
		ID:          "markRemoteMessageRead",
		Method:      http.MethodPost,
		Path:        "/api/remote-connections/{id}/messages/{message_id}/read",
		Tags:        []string{TagWebSession},
		Summary:     "标记远程邮件已读",
		Description: "网页登录会话端点。标记连接作用域内的已导入邮件为已读。",
		Auth:        AuthSession,
		Parameters: []Parameter{
			pathParam("id", "连接 ID。", integerSchema("uint64"), 1),
			pathParam("message_id", "邮件 ID。", stringSchema(""), "msg-uuid"),
			queryParam("family", "产品族：gmail 或 outlook，必填；错 family + 有效 id 视为 not-found。", schemaRef("RemoteFamily"), true, "gmail"),
		},
		Responses: okResponses("EnvelopeMarkRead"),
		Frontend:  &FrontendHints{Title: "标记远程邮件已读", Description: "Web 会话。", RequestPath: "/api/remote-connections/1/messages/msg-uuid/read"},
	},
	{
		ID:          "deleteRemoteMessage",
		Method:      http.MethodDelete,
		Path:        "/api/remote-connections/{id}/messages/{message_id}",
		Tags:        []string{TagWebSession},
		Summary:     "删除远程连接邮件",
		Description: "网页登录会话端点。记录本地删除墓碑（防止后续同步重复导入）并清理本地导入副本与附件 blob，不执行服务商侧远端删除。仅连接管理方（自绑连接）可调用，号池领用方不可删除。",
		Auth:        AuthSession,
		Parameters: []Parameter{
			pathParam("id", "连接 ID。", integerSchema("uint64"), 1),
			pathParam("message_id", "邮件 ID。", stringSchema(""), "msg-uuid"),
			queryParam("family", "产品族：gmail 或 outlook，必填；错 family + 有效 id 视为 not-found。", schemaRef("RemoteFamily"), true, "gmail"),
		},
		Responses: okResponses("EnvelopeOk"),
		Frontend:  &FrontendHints{Title: "删除远程邮件", Description: "Web 会话；仅清理本地副本并记录墓碑，不删除服务商原邮件。", RequestPath: "/api/remote-connections/1/messages/msg-uuid", Dangerous: true},
	},
	{
		ID:          "downloadRemoteMessageRaw",
		Method:      http.MethodGet,
		Path:        "/api/remote-connections/{id}/messages/{message_id}/raw",
		Tags:        []string{TagWebSession},
		Summary:     "下载远程导入邮件原始 EML",
		Description: "网页登录会话端点。连接作用域所有权校验；仅当导入时已存储 raw 时可用。",
		Auth:        AuthSession,
		Parameters: []Parameter{
			pathParam("id", "连接 ID。", integerSchema("uint64"), 1),
			pathParam("message_id", "邮件 ID。", stringSchema(""), "msg-uuid"),
			queryParam("family", "产品族：gmail 或 outlook，必填；错 family + 有效 id 视为 not-found。", schemaRef("RemoteFamily"), true, "gmail"),
		},
		Responses: []OperationResponse{{Status: http.StatusOK, Description: "EML 内容"}},
		Frontend:  &FrontendHints{Title: "远程 EML", Description: "连接作用域 raw。", RequestPath: "/api/remote-connections/1/messages/msg-uuid/raw"},
	},
	{
		ID:          "downloadRemoteMessageAttachment",
		Method:      http.MethodGet,
		Path:        "/api/remote-connections/{id}/messages/{message_id}/attachments/{attachment_id}",
		Tags:        []string{TagWebSession},
		Summary:     "下载远程导入邮件附件",
		Description: "网页登录会话端点。连接作用域所有权校验；仅当附件已落盘时可用。",
		Auth:        AuthSession,
		Parameters: []Parameter{
			pathParam("id", "连接 ID。", integerSchema("uint64"), 1),
			pathParam("message_id", "邮件 ID。", stringSchema(""), "msg-uuid"),
			pathParam("attachment_id", "附件 ID。", stringSchema(""), "att-uuid"),
			queryParam("family", "产品族：gmail 或 outlook，必填；错 family + 有效 id 视为 not-found。", schemaRef("RemoteFamily"), true, "gmail"),
		},
		Responses: []OperationResponse{{Status: http.StatusOK, Description: "附件内容"}},
		Frontend:  &FrontendHints{Title: "远程附件", Description: "连接作用域附件。", RequestPath: "/api/remote-connections/1/messages/msg-uuid/attachments/att-uuid"},
	},
	{
		ID:          "listRemoteAliases",
		Method:      http.MethodGet,
		Path:        "/api/remote-connections/{id}/aliases",
		Tags:        []string{TagWebSession},
		Summary:     "列出本地查询别名",
		Description: "网页登录会话端点。返回 JoveMail 本地查询别名；不会创建 Gmail sendAs 或 Microsoft 代理地址。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "连接 ID。", integerSchema("uint64"), 1), queryParam("family", "产品族：gmail 或 outlook，必填；错 family + 有效 id 视为 not-found。", schemaRef("RemoteFamily"), true, "gmail")},
		Responses:   okResponses("EnvelopeRemoteAliases"),
		Frontend:    &FrontendHints{Title: "本地别名列表", Description: "JoveMail 本地查询别名。", RequestPath: "/api/remote-connections/1/aliases"},
	},
	{
		ID:          "replaceRemoteAliases",
		Method:      http.MethodPut,
		Path:        "/api/remote-connections/{id}/aliases",
		Tags:        []string{TagWebSession},
		Summary:     "替换本地查询别名",
		Description: "网页登录会话端点。整体替换 JoveMail 本地查询别名；不得等于主地址，冲突返回 409。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "连接 ID。", integerSchema("uint64"), 1), queryParam("family", "产品族：gmail 或 outlook，必填；错 family + 有效 id 视为 not-found。", schemaRef("RemoteFamily"), true, "gmail")},
		RequestBody: &RequestBody{
			Description: "本地别名列表。",
			SchemaName:  "RemoteAliasReplaceRequest",
			Example:     "{\n  \"aliases\": [\"alias@example.com\"]\n}",
			Required:    true,
		},
		Responses: createdResponses("EnvelopeRemoteAliases"),
		Frontend: &FrontendHints{
			Title: "替换本地别名", Description: "不是提供商侧别名。",
			RequestPath:  "/api/remote-connections/1/aliases",
			BodyTemplate: "{\n  \"aliases\": [\"alias@example.com\"]\n}",
		},
	},
	{
		ID:          "updateRemoteCredentials",
		Method:      http.MethodPost,
		Path:        "/api/remote-connections/{id}/credentials",
		Tags:        []string{TagWebSession},
		Summary:     "更新 Outlook 凭据",
		Description: "网页登录会话端点。仅 Outlook family；安全更新 client_id 与 refresh_token，响应永不包含 secret/refresh_token。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "连接 ID。", integerSchema("uint64"), 1), queryParam("family", "产品族：gmail 或 outlook，必填；错 family + 有效 id 视为 not-found。", schemaRef("RemoteFamily"), true, "gmail")},
		RequestBody: &RequestBody{
			Description: "Outlook 重绑凭据。",
			SchemaName:  "RemoteCredentialUpdateRequest",
			Example:     "{\n  \"client_id\": \"CLIENT_ID\",\n  \"refresh_token\": \"REFRESH_TOKEN\"\n}",
			Required:    true,
		},
		Responses: okResponses("EnvelopeRemoteConnection"),
		Frontend: &FrontendHints{
			Title: "更新 Outlook 凭据", Description: "仅 Outlook；不回显凭据。",
			RequestPath:  "/api/remote-connections/1/credentials",
			BodyTemplate: "{\n  \"client_id\": \"CLIENT_ID\",\n  \"refresh_token\": \"REFRESH_TOKEN\"\n}",
		},
	},
	{
		ID:          "patchRemoteConnectionMeta",
		Method:      http.MethodPatch,
		Path:        "/api/remote-connections/{id}",
		Tags:        []string{TagWebSession},
		Summary:     "更新远程连接组织元数据",
		Description: "网页登录会话端点。更新显示名、备注、分组、标签；不改写凭据。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "连接 ID。", integerSchema("uint64"), 1)},
		RequestBody: &RequestBody{
			Description: "组织元数据。",
			SchemaName:  "RemoteConnectionMetaRequest",
			Example:     "{\n  \"note\": \"验证码号\",\n  \"tag_ids\": [1]\n}",
			Required:    false,
		},
		Responses: okResponses("EnvelopeRemoteConnection"),
		Frontend: &FrontendHints{
			Title: "更新连接元数据", Description: "备注/分组/标签。",
			RequestPath:  "/api/remote-connections/1",
			BodyTemplate: "{\n  \"note\": \"验证码号\",\n  \"tag_ids\": [1]\n}",
		},
	},
	{
		ID:          "batchImportRemoteConnections",
		Method:      http.MethodPost,
		Path:        "/api/remote-connections/batch",
		Tags:        []string{TagWebSession},
		Summary:     "批量导入远程连接",
		Description: "网页登录会话端点。最多 50 条，逐条部分成功；响应永不回显 secret。",
		Auth:        AuthSession,
		Parameters:  []Parameter{queryParam("family", "产品族，必填；用于校验 provider_kind。", schemaRef("RemoteFamily"), true, "gmail")},
		RequestBody: &RequestBody{
			Description: "批量连接列表。",
			SchemaName:  "RemoteBatchImportRequest",
			Example:     "{\n  \"connections\": [{\n    \"provider_kind\": \"gmail_imap\",\n    \"address\": \"user@gmail.com\",\n    \"secret\": \"APP_PASSWORD\"\n  }]\n}",
			Required:    true,
		},
		Responses: createdResponses("EnvelopeRemoteBatchImport"),
		Frontend: &FrontendHints{
			Title: "批量导入远程连接", Description: "≤50，部分成功。",
			RequestPath:   "/api/remote-connections/batch",
			QueryTemplate: "family=gmail",
			BodyTemplate:  "{\n  \"connections\": [{\n    \"provider_kind\": \"gmail_imap\",\n    \"address\": \"user@gmail.com\",\n    \"secret\": \"APP_PASSWORD\"\n  }]\n}",
		},
	},
	{
		ID:          "bulkSyncRemoteConnections",
		Method:      http.MethodPost,
		Path:        "/api/remote-connections/bulk-sync",
		Tags:        []string{TagWebSession},
		Summary:     "批量同步远程连接",
		Description: "网页登录会话端点。必须 query family + 显式 connection_ids；服务端按 owner+family 重载，并发同步。存储不足的项返回 status=storage_exhausted 和实际导入数。",
		Auth:        AuthSession,
		Parameters:  []Parameter{queryParam("family", "产品族，必填。", schemaRef("RemoteFamily"), true, "outlook")},
		RequestBody: &RequestBody{
			Description: "显式连接 ID 列表。",
			SchemaName:  "RemoteBulkIDsRequest",
			Example:     "{\n  \"connection_ids\": [1, 2]\n}",
			Required:    true,
		},
		Responses: okResponses("EnvelopeRemoteBulkResults"),
		Frontend: &FrontendHints{
			Title: "批量同步", Description: "显式 ID + family。",
			RequestPath: "/api/remote-connections/bulk-sync", QueryTemplate: "family=outlook",
			BodyTemplate: "{\n  \"connection_ids\": [1, 2]\n}",
		},
	},
	{
		ID:          "bulkPatchRemoteConnectionMeta",
		Method:      http.MethodPost,
		Path:        "/api/remote-connections/bulk-meta",
		Tags:        []string{TagWebSession},
		Summary:     "批量修改远程连接分组与标签",
		Description: "网页登录会话端点。必须 query family + 显式 connection_ids（最多 50 条）；按 owner+family 重载自绑连接并排除号池，事务内更新分组或按 keep/add/replace/remove 模式更新标签。",
		Auth:        AuthSession,
		Parameters:  []Parameter{queryParam("family", "产品族，必填。", schemaRef("RemoteFamily"), true, "outlook")},
		RequestBody: &RequestBody{
			Description: "连接 ID 列表及分组/标签变更配置。",
			SchemaName:  "RemoteBulkMetaRequest",
			Example:     "{\n  \"connection_ids\": [1, 2],\n  \"group_id\": 12,\n  \"tag_mode\": \"add\",\n  \"tag_ids\": [1, 2]\n}",
			Required:    true,
		},
		Responses: okResponses("EnvelopeRemoteBulkResults"),
		Frontend: &FrontendHints{
			Title: "批量修改分组/标签", Description: "显式 ID + family，单批 ≤50。",
			RequestPath: "/api/remote-connections/bulk-meta", QueryTemplate: "family=outlook",
			BodyTemplate: "{\n  \"connection_ids\": [1, 2],\n  \"group_id\": 12,\n  \"tag_mode\": \"add\",\n  \"tag_ids\": [1, 2]\n}",
		},
	},
	{
		ID:          "createRemoteImportJob",
		Method:      http.MethodPost,
		Path:        "/api/remote-connections/import-jobs",
		Tags:        []string{TagWebSession},
		Summary:     "创建远程邮箱大批量后台导入任务",
		Description: "网页登录会话端点。单次最多 10000 条、请求体最大 10 MiB，同一用户同时仅允许 1 个运行中导入任务（冲突返回 409）。支持可选 verify_live 验活拉信并自动剔除明确凭据失效账号、即时回收套餐名额；凭据在主线程加密，零明文落盘；进度见 import-jobs stream。",
		Auth:        AuthSession,
		RequestBody: &RequestBody{
			Description: "family 与 connections 必填。可选 verify_live、group_id、tag_ids、note、concurrency（默认 10，最大 20）。",
			SchemaName:  "RemoteImportJobCreateRequest",
			Example:     "{\n  \"family\": \"outlook\",\n  \"verify_live\": false,\n  \"concurrency\": 10,\n  \"connections\": [{\n    \"line\": 1,\n    \"provider_kind\": \"microsoft_graph\",\n    \"address\": \"user@outlook.com\",\n    \"secret\": \"REFRESH_TOKEN\"\n  }]\n}",
			Required:    true,
		},
		Responses: append(
			createdResponses("EnvelopeRemoteImportJob"),
			OperationResponse{Status: http.StatusConflict, Description: "当前用户已有运行中的导入任务", SchemaName: "ErrorEnvelope"},
			OperationResponse{Status: http.StatusRequestEntityTooLarge, Description: "请求体超过 10 MiB 上限", SchemaName: "ErrorEnvelope"},
		),
	},
	{
		ID: "listRemoteImportJobs", Method: http.MethodGet, Path: "/api/remote-connections/import-jobs", Tags: []string{TagWebSession},
		Summary: "导入任务列表", Description: "网页登录会话端点。按 owner+family 过滤后再 limit；family 必填。", Auth: AuthSession,
		Parameters: []Parameter{
			queryParam("family", "产品族，必填。", schemaRef("RemoteFamily"), true, "outlook"),
			queryParam("limit", "返回条数，默认 20，最大 100。", integerSchema("int"), false, 20),
		},
		Responses: okResponses("EnvelopeRemoteImportJobs"),
	},
	{
		ID: "getRemoteImportJob", Method: http.MethodGet, Path: "/api/remote-connections/import-jobs/{id}", Tags: []string{TagWebSession},
		Summary: "导入任务详情", Description: "网页登录会话端点。owner+family 作用域；跨用户或 family 不匹配返回 404。", Auth: AuthSession,
		Parameters: []Parameter{
			pathParam("id", "导入任务 ID。", integerSchema("uint64"), 1),
			queryParam("family", "产品族，必填。", schemaRef("RemoteFamily"), true, "outlook"),
		},
		Responses: okResponses("EnvelopeRemoteImportJob"),
	},
	{
		ID: "stopRemoteImportJob", Method: http.MethodPost, Path: "/api/remote-connections/import-jobs/{id}/stop", Tags: []string{TagWebSession},
		Summary: "停止后台导入任务", Description: "网页登录会话端点。仅 running 且 owner+family 匹配时可请求停止。", Auth: AuthSession,
		Parameters: []Parameter{
			pathParam("id", "导入任务 ID。", integerSchema("uint64"), 1),
			queryParam("family", "产品族，必填。", schemaRef("RemoteFamily"), true, "outlook"),
		},
		Responses: okResponses("EnvelopeRemoteImportJobStop"),
	},
	{
		ID: "streamRemoteImportJob", Method: http.MethodGet, Path: "/api/remote-connections/import-jobs/{id}/stream", Tags: []string{TagWebSession},
		Summary: "导入进度事件流", Description: "网页登录会话端点。text/event-stream，event: job|log|done；query family 必填且须与任务一致。按编号升序排尽终态日志后才发送最终 job 与 done。断流时可查询导入日志补读。", Auth: AuthSession,
		Parameters: []Parameter{
			pathParam("id", "导入任务 ID。", integerSchema("uint64"), 1),
			queryParam("family", "产品族，必填。", schemaRef("RemoteFamily"), true, "outlook"),
		},
		Responses: []OperationResponse{{Status: http.StatusOK, Description: "text/event-stream"}},
	},
	{
		ID: "listRemoteImportLogs", Method: http.MethodGet, Path: "/api/remote-connections/import-logs", Tags: []string{TagWebSession},
		Summary: "导入日志", Description: "网页登录会话端点。family 必填，job_id 须属同一 family，否则返回 404。支持 status 与 only_issues 过滤及 before_id 游标分页。", Auth: AuthSession,
		Parameters: []Parameter{
			queryParam("family", "产品族，必填。", schemaRef("RemoteFamily"), true, "outlook"),
			queryParam("job_id", "导入任务 ID。", integerSchema("uint64"), false, 1),
			queryParam("status", "日志状态过滤。", stringSchema(""), false, "rejected_invalid"),
			queryParam("only_issues", "传 true 时过滤掉 created，仅返回跳过/失效/异常等条目。", boolSchema(), false, true),
			queryParam("before_id", "仅返回编号小于此值的日志。", Schema{"type": "integer", "format": "int64", "minimum": 1}, false, 151),
			queryParam("limit", "返回条数，默认 100，最大 500。", integerSchema("int"), false, 100),
		},
		Responses: okResponses("EnvelopeRemoteImportLogs"),
	},
	{
		ID: "createRemoteRefreshJob", Method: http.MethodPost, Path: "/api/remote-connections/refresh-jobs", Tags: []string{TagWebSession},
		Summary:     "创建远程批量刷新任务",
		Description: "生产级批量同步：默认并发 20、最大 50；body.family 必填，按 owner+family 选择连接；支持可选 request_id 按 owner+family 幂等去重（同参重放返回 202，异参返回 409 IDEMPOTENCY_CONFLICT）；进度见 refresh-jobs stream。",
		Auth:        AuthSession,
		RequestBody: &RequestBody{
			Description: "family 必填。可选 only_failed、concurrency 与 request_id。省略 connection_ids 表示该产品族下全部符合条件的连接。指定时必须传非空正整数数组，格式错误返回 400。",
			SchemaName:  "RemoteRefreshJobCreateRequest",
			Example:     "{\n  \"family\": \"gmail\",\n  \"only_failed\": false,\n  \"concurrency\": 20\n}",
			Required:    true,
		},
		Responses: createdResponses("EnvelopeGeneric"),
	},
	{
		ID: "listRemoteRefreshJobs", Method: http.MethodGet, Path: "/api/remote-connections/refresh-jobs", Tags: []string{TagWebSession},
		Summary: "刷新任务列表", Description: "按 owner+family 过滤后再 limit；family 必填，可选按 request_id 精确复核。", Auth: AuthSession,
		Parameters: []Parameter{
			queryParam("family", "产品族，必填。", schemaRef("RemoteFamily"), true, "gmail"),
			queryParam("request_id", "可选幂等意图号精确过滤（仅匹配当前 owner+family）。", stringSchema(""), false, ""),
			queryParam("limit", "返回条数，默认 20，最大 100。", integerSchema("int"), false, 20),
		},
		Responses: okResponses("EnvelopeGeneric"),
	},
	{
		ID: "getRemoteRefreshJob", Method: http.MethodGet, Path: "/api/remote-connections/refresh-jobs/{id}", Tags: []string{TagWebSession},
		Summary: "刷新任务详情", Description: "owner+family 作用域；family 不匹配视为 not-found。", Auth: AuthSession,
		Parameters: []Parameter{
			pathParam("id", "任务 ID。", integerSchema("uint64"), 1),
			queryParam("family", "产品族，必填。", schemaRef("RemoteFamily"), true, "gmail"),
		},
		Responses: okResponses("EnvelopeGeneric"),
	},
	{
		ID: "stopRemoteRefreshJob", Method: http.MethodPost, Path: "/api/remote-connections/refresh-jobs/{id}/stop", Tags: []string{TagWebSession},
		Summary: "停止批量刷新", Description: "仅 running 且 owner+family 匹配时可停止。", Auth: AuthSession,
		Parameters: []Parameter{
			pathParam("id", "任务 ID。", integerSchema("uint64"), 1),
			queryParam("family", "产品族，必填。", schemaRef("RemoteFamily"), true, "gmail"),
		},
		Responses: okResponses("EnvelopeGeneric"),
	},
	{
		ID: "streamRemoteRefreshJob", Method: http.MethodGet, Path: "/api/remote-connections/refresh-jobs/{id}/stream", Tags: []string{TagWebSession},
		Summary: "刷新进度事件流", Description: "text/event-stream，event: job|log|done；query family 必填且须与任务一致。按编号升序补齐日志后才发送 done。断流时可查询日志补读。", Auth: AuthSession,
		Parameters: []Parameter{
			pathParam("id", "任务 ID。", integerSchema("uint64"), 1),
			queryParam("family", "产品族，必填。", schemaRef("RemoteFamily"), true, "gmail"),
		},
		Responses: []OperationResponse{{Status: http.StatusOK, Description: "text/event-stream"}},
	},
	{
		ID: "listRemoteRefreshLogs", Method: http.MethodGet, Path: "/api/remote-connections/refresh-logs", Tags: []string{TagWebSession},
		Summary: "刷新日志", Description: "family 必填，job_id 须属同一 family，否则返回 404。按日志编号降序返回，下一页使用本页最后一条的编号。", Auth: AuthSession,
		Parameters: []Parameter{
			queryParam("family", "产品族，必填。", schemaRef("RemoteFamily"), true, "gmail"),
			queryParam("job_id", "任务 ID。", integerSchema("uint64"), false, 1),
			queryParam("status", "日志状态过滤。", stringSchema(""), false, "error"),
			queryParam("before_id", "仅返回编号小于此值的日志。", Schema{"type": "integer", "format": "int64", "minimum": 1}, false, 151),
			queryParam("limit", "返回条数，默认 100，最大 500。", integerSchema("int"), false, 100),
		},
		Responses: okResponses("EnvelopeRemoteRefreshLogs"),
	},
	{
		ID:          "bulkDeleteRemoteConnections",
		Method:      http.MethodPost,
		Path:        "/api/remote-connections/bulk-delete",
		Tags:        []string{TagWebSession},
		Summary:     "批量删除远程连接",
		Description: "网页登录会话端点。必须 query family + 显式 connection_ids；服务端按 owner+family 重载。",
		Auth:        AuthSession,
		Parameters:  []Parameter{queryParam("family", "产品族，必填。", schemaRef("RemoteFamily"), true, "gmail")},
		RequestBody: &RequestBody{
			Description: "显式连接 ID 列表。",
			SchemaName:  "RemoteBulkIDsRequest",
			Example:     "{\n  \"connection_ids\": [1, 2]\n}",
			Required:    true,
		},
		Responses: okResponses("EnvelopeRemoteBulkResults"),
		Frontend: &FrontendHints{
			Title: "批量删除", Description: "显式 ID + family。",
			RequestPath: "/api/remote-connections/bulk-delete", QueryTemplate: "family=gmail",
			BodyTemplate: "{\n  \"connection_ids\": [1, 2]\n}", Dangerous: true,
		},
	},
	{
		ID:          "verifyRemoteExportPassword",
		Method:      http.MethodPost,
		Path:        "/api/remote-connections/export/verify",
		Tags:        []string{TagWebSession},
		Summary:     "远程凭据导出二次验证",
		Description: "网页登录会话端点。校验当前用户登录口令后签发一次性 verify_token（默认 300 秒），用于随后的明文凭据导出。失败返回 need_verify。",
		Auth:        AuthSession,
		RequestBody: &RequestBody{
			Description: "登录口令二次验证。",
			SchemaName:  "RemoteExportVerifyRequest",
			Example:     "{\n  \"login_password\": \"YOUR_LOGIN_PASSWORD\"\n}",
			Required:    true,
		},
		Responses: okResponses("EnvelopeRemoteExportVerify"),
		Frontend: &FrontendHints{
			Title: "导出二次验证", Description: "输入登录口令换取一次性导出 token。",
			RequestPath:  "/api/remote-connections/export/verify",
			BodyTemplate: "{\n  \"login_password\": \"YOUR_LOGIN_PASSWORD\"\n}",
			Dangerous:    true,
		},
	},
	{
		ID:          "exportSelectedRemoteConnections",
		Method:      http.MethodPost,
		Path:        "/api/remote-connections/export-selected",
		Tags:        []string{TagWebSession},
		Summary:     "批量导出远程连接凭据",
		Description: "网页登录会话端点。消费一次性 verify_token，按 owner+family 导出选中连接为 text/plain 附件；每行 email----password----client_id----refresh_token。列表 JSON 仍脱敏；OpenAPI 示例不含真实 secret。",
		Auth:        AuthSession,
		Parameters:  []Parameter{queryParam("family", "产品族，必填。", schemaRef("RemoteFamily"), true, "outlook")},
		RequestBody: &RequestBody{
			Description: "连接 ID 列表与二次验证 token。",
			SchemaName:  "RemoteExportSelectedRequest",
			Example:     "{\n  \"ids\": [1, 2],\n  \"verify_token\": \"ONE_TIME_EXPORT_TOKEN\"\n}",
			Required:    true,
		},
		Responses: []OperationResponse{
			{Status: http.StatusOK, Description: "text/plain 凭据导出附件", SchemaName: ""},
		},
		Frontend: &FrontendHints{
			Title: "导出选中连接", Description: "二次验证后下载 TXT。",
			RequestPath:   "/api/remote-connections/export-selected",
			QueryTemplate: "family=outlook",
			BodyTemplate:  "{\n  \"ids\": [1, 2],\n  \"verify_token\": \"ONE_TIME_EXPORT_TOKEN\"\n}",
			Dangerous:     true,
		},
	},
	{
		ID:          "listRemoteConnectionGroups",
		Method:      http.MethodGet,
		Path:        "/api/remote-connection-groups",
		Tags:        []string{TagWebSession},
		Summary:     "远程连接分组列表",
		Description: "网页登录会话端点。owner + family 作用域扁平分组。",
		Auth:        AuthSession,
		Parameters:  []Parameter{queryParam("family", "产品族，必填。", schemaRef("RemoteFamily"), true, "gmail")},
		Responses:   okResponses("EnvelopeRemoteGroups"),
		Frontend:    &FrontendHints{Title: "远程分组列表", Description: "owner+family。", RequestPath: "/api/remote-connection-groups", QueryTemplate: "family=gmail"},
	},
	{
		ID:          "createRemoteConnectionGroup",
		Method:      http.MethodPost,
		Path:        "/api/remote-connection-groups",
		Tags:        []string{TagWebSession},
		Summary:     "创建远程连接分组",
		Description: "网页登录会话端点。在指定 family 下创建分组。",
		Auth:        AuthSession,
		RequestBody: &RequestBody{
			Description: "分组创建参数。",
			SchemaName:  "RemoteGroupCreateRequest",
			Example:     "{\n  \"family\": \"gmail\",\n  \"name\": \"验证码\"\n}",
			Required:    true,
		},
		Responses: createdResponses("EnvelopeRemoteGroup"),
		Frontend: &FrontendHints{
			Title: "创建远程分组", Description: "Web 会话。",
			RequestPath:  "/api/remote-connection-groups",
			BodyTemplate: "{\n  \"family\": \"gmail\",\n  \"name\": \"验证码\"\n}",
		},
	},
	{
		ID:          "patchRemoteConnectionGroup",
		Method:      http.MethodPatch,
		Path:        "/api/remote-connection-groups/{id}",
		Tags:        []string{TagWebSession},
		Summary:     "更新远程连接分组",
		Description: "网页登录会话端点。更新分组名称或排序。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "分组 ID。", integerSchema("uint64"), 1)},
		RequestBody: &RequestBody{
			Description: "分组更新内容。",
			SchemaName:  "RemoteGroupPatchRequest",
			Example:     "{\n  \"name\": \"主号\"\n}",
			Required:    false,
		},
		Responses: okResponses("EnvelopeRemoteGroup"),
		Frontend: &FrontendHints{
			Title: "更新远程分组", Description: "Web 会话。",
			RequestPath:  "/api/remote-connection-groups/1",
			BodyTemplate: "{\n  \"name\": \"主号\"\n}",
		},
	},
	{
		ID:          "deleteRemoteConnectionGroup",
		Method:      http.MethodDelete,
		Path:        "/api/remote-connection-groups/{id}",
		Tags:        []string{TagWebSession},
		Summary:     "删除远程连接分组",
		Description: "网页登录会话端点。仅 SET NULL 连接 group_id，不删除连接。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "分组 ID。", integerSchema("uint64"), 1)},
		Responses:   okResponses("EnvelopeOk"),
		Frontend:    &FrontendHints{Title: "删除远程分组", Description: "不删除连接。", RequestPath: "/api/remote-connection-groups/1", Dangerous: true},
	},
	{
		ID:          "listRemoteConnectionTags",
		Method:      http.MethodGet,
		Path:        "/api/remote-connection-tags",
		Tags:        []string{TagWebSession},
		Summary:     "远程连接标签列表",
		Description: "网页登录会话端点。列出当前用户 owner 作用域标签。",
		Auth:        AuthSession,
		Responses:   okResponses("EnvelopeRemoteTags"),
		Frontend:    &FrontendHints{Title: "远程标签列表", Description: "Web 会话。", RequestPath: "/api/remote-connection-tags"},
	},
	{
		ID:          "createRemoteConnectionTag",
		Method:      http.MethodPost,
		Path:        "/api/remote-connection-tags",
		Tags:        []string{TagWebSession},
		Summary:     "创建远程连接标签",
		Description: "网页登录会话端点。创建 owner 作用域标签。",
		Auth:        AuthSession,
		RequestBody: &RequestBody{
			Description: "标签创建参数。",
			SchemaName:  "RemoteTagCreateRequest",
			Example:     "{\n  \"name\": \"重要\",\n  \"color\": \"#2563eb\"\n}",
			Required:    true,
		},
		Responses: createdResponses("EnvelopeRemoteTag"),
		Frontend: &FrontendHints{
			Title: "创建远程标签", Description: "Web 会话。",
			RequestPath:  "/api/remote-connection-tags",
			BodyTemplate: "{\n  \"name\": \"重要\",\n  \"color\": \"#2563eb\"\n}",
		},
	},
	{
		ID:          "deleteRemoteConnectionTag",
		Method:      http.MethodDelete,
		Path:        "/api/remote-connection-tags/{id}",
		Tags:        []string{TagWebSession},
		Summary:     "删除远程连接标签",
		Description: "网页登录会话端点。删除标签及其连接关联，不删除连接。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "标签 ID。", integerSchema("uint64"), 1)},
		Responses:   okResponses("EnvelopeOk"),
		Frontend:    &FrontendHints{Title: "删除远程标签", Description: "Web 会话。", RequestPath: "/api/remote-connection-tags/1", Dangerous: true},
	},
	{
		ID:          "listDNSProviders",
		Method:      http.MethodGet,
		Path:        "/api/dns-providers",
		Tags:        []string{TagWebSession},
		Summary:     "DNS Provider 列表",
		Description: "管理员网页登录会话端点。列出当前管理员自己的 Cloudflare/Spaceship 账号。非管理员返回 404。",
		Auth:        AuthSession,
		Responses:   okResponses("EnvelopeGeneric"),
	},
	{
		ID:          "getDNSProvider",
		Method:      http.MethodGet,
		Path:        "/api/dns-providers/{id}",
		Tags:        []string{TagWebSession},
		Summary:     "读取单个 DNS Provider 详情",
		Description: "管理员网页登录会话端点。仅返回当前管理员自己的 DNS 提供商账号安全元数据（不回传凭据），非本人或不存在返回 404。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "Provider ID。", integerSchema("uint64"), 1)},
		Responses:   okResponses("EnvelopeGeneric"),
	},
	{
		ID:          "createDNSProvider",
		Method:      http.MethodPost,
		Path:        "/api/dns-providers",
		Tags:        []string{TagWebSession},
		Summary:     "创建 DNS Provider",
		Description: "管理员网页登录会话端点。保存当前管理员自己的 DNS 提供商凭据。非管理员返回 404。",
		Auth:        AuthSession,
		Responses:   createdResponses("EnvelopeGeneric"),
	},
	{
		ID:          "validateDNSProvider",
		Method:      http.MethodPost,
		Path:        "/api/dns-providers/{id}/validate",
		Tags:        []string{TagWebSession},
		Summary:     "校验 DNS 账号凭据",
		Description: "管理员网页登录会话端点。调用 Cloudflare/Spaceship 校验当前管理员自己的 API 凭据是否可用。非管理员返回 404。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "Provider ID。", integerSchema("uint64"), 1)},
		Responses:   okResponses("EnvelopeGeneric"),
	},
	{
		ID:          "listDNSProviderZones",
		Method:      http.MethodGet,
		Path:        "/api/dns-providers/{id}/zones",
		Tags:        []string{TagWebSession},
		Summary:     "列出 DNS 账号下的 Zone",
		Description: "管理员网页登录会话端点。调用 Cloudflare/Spaceship API 列出当前管理员自己账号下的 zone/域名。非管理员返回 404。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "Provider ID。", integerSchema("uint64"), 1)},
		Responses:   okResponses("EnvelopeGeneric"),
	},
	{
		ID:          "listDNSProviderRecords",
		Method:      http.MethodGet,
		Path:        "/api/dns-providers/{id}/records",
		Tags:        []string{TagWebSession},
		Summary:     "列出 Zone 下 DNS 记录",
		Description: "管理员网页登录会话端点。查询当前管理员自己账号下 zone_id/zone_name 的现网 DNS 记录。非管理员返回 404。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "Provider ID。", integerSchema("uint64"), 1)},
		Responses:   okResponses("EnvelopeGeneric"),
	},
	{
		ID:          "createDNSChangeSet",
		Method:      http.MethodPost,
		Path:        "/api/dns-providers/{id}/change-sets",
		Tags:        []string{TagWebSession},
		Summary:     "创建 DNS change-set",
		Description: "管理员网页登录会话端点。对比现网记录与期望记录，生成 create/update/delete 预览。非管理员返回 404。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "Provider ID。", integerSchema("uint64"), 1)},
		Responses:   createdResponses("EnvelopeGeneric"),
	},
	{
		ID:          "listDNSChangeSets",
		Method:      http.MethodGet,
		Path:        "/api/dns-change-sets",
		Tags:        []string{TagWebSession},
		Summary:     "DNS change-set 列表",
		Description: "管理员网页登录会话端点。列出当前管理员自己的 DNS 变更预览记录。非管理员返回 404。",
		Auth:        AuthSession,
		Responses:   okResponses("EnvelopeGeneric"),
	},
	{
		ID:          "applyDNSChangeSet",
		Method:      http.MethodPost,
		Path:        "/api/dns-change-sets/{id}/apply",
		Tags:        []string{TagWebSession},
		Summary:     "应用 DNS change-set",
		Description: "管理员网页登录会话端点。调用 Cloudflare/Spaceship API 应用当前管理员自己的变更。非管理员返回 404。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "Change-set ID。", integerSchema("uint64"), 1)},
		Responses:   okResponses("EnvelopeGeneric"),
	},
	{
		ID:          "listPublicPlans",
		Method:      http.MethodGet,
		Path:        "/api/plans",
		Tags:        []string{TagPublicMeta},
		Summary:     "套餐列表",
		Description: "返回当前在售的套餐目录，含定价（单位为分）与配额维度快照 quota_json。",
		Auth:        AuthPublic,
		Responses:   okResponses("EnvelopePlanList"),
	},
	{
		ID:          "publicStats",
		Method:      http.MethodGet,
		Path:        "/api/public-stats",
		Tags:        []string{TagPublicMeta},
		Summary:     "公共统计",
		Description: "匿名可读的实例运营总量：启用用户、全部域名、已验证域名、公开域名计数、邮箱、第一方邮件、今日 API 调用，以及今日 24 小时新建邮箱、近 7 日序列、脱敏后的公开域排行。响应可缓存约 60 秒。不含远程邮件、失败域、管理员规模、增长曲线或未脱敏域名列表。",
		Auth:        AuthPublic,
		Responses:   okResponses("EnvelopePublicStats"),
	},
	{
		ID:          "epayPaymentCallback",
		Method:      http.MethodGet,
		Path:        "/api/callbacks/payments/epay",
		Tags:        []string{TagPublicMeta},
		Summary:     "支付网关回调",
		Description: "供支付网关服务器调用的异步通知端点。验签与金额比对通过后开通对应订单，返回纯文本 success 确认；验签失败返回 400。",
		Auth:        AuthPublic,
		Responses: []OperationResponse{
			{Status: http.StatusOK, Description: "纯文本确认串", SchemaName: ""},
		},
	},
	{
		ID:          "createBillingCheckout",
		Method:      http.MethodPost,
		Path:        "/api/billing/checkout",
		Tags:        []string{TagWebSession},
		Summary:     "创建购买订单",
		Description: "网页登录会话端点。服务端计算价格，并用 expected_cents 核对用户确认的金额（分）。充值原请求在调价后仍可按同一请求号和原参数回读原单。更换金额或通道返回 409。易支付返回收银跳转 URL，人工通道返回核销指引。",
		Auth:        AuthSession,
		RequestBody: &RequestBody{Description: "购买请求。", SchemaName: "CheckoutRequest", Example: "{\n  \"plan_id\": 2,\n  \"duration\": \"monthly\",\n  \"provider\": \"epay\",\n  \"expected_cents\": 990,\n  \"request_id\": \"example-monthly-1\"\n}", Required: true},
		Responses:   append(createdResponses("EnvelopeCheckout"), OperationResponse{Status: http.StatusConflict, Description: "报价已变化或请求号与原单参数冲突", SchemaName: "ErrorEnvelope"}),
	},
	{
		ID:          "listBillingOrders",
		Method:      http.MethodGet,
		Path:        "/api/billing/orders",
		Tags:        []string{TagWebSession},
		Summary:     "我的订单列表",
		Description: "网页登录会话端点。分页列出当前登录用户的购买订单。",
		Auth:        AuthSession,
		Parameters:  paginationParams(),
		Responses:   okResponses("EnvelopeBillingOrderPage"),
	},
	{
		ID:          "getBillingBalance",
		Method:      http.MethodGet,
		Path:        "/api/billing/balance",
		Tags:        []string{TagWebSession},
		Summary:     "我的余额",
		Description: "网页登录会话端点。返回当前登录用户的余额（单位为分）与流水分页。",
		Auth:        AuthSession,
		Parameters:  paginationParams(),
		Responses:   okResponses("EnvelopeBillingBalance"),
	},
	{
		ID:          "getBillingTimeline",
		Method:      http.MethodGet,
		Path:        "/api/billing/timeline",
		Tags:        []string{TagWebSession},
		Summary:     "统一账务时间线",
		Description: "网页登录会话端点。合并返回当前登录用户的订单、钱包流水与按本地自然日及 API Key 自动汇总的调用扣减记录；选择 category=api_calls 时展开逐条调用扣减明细。支持按分类、状态、关键词检索与分页，并返回全量汇总指标。",
		Auth:        AuthSession,
		Parameters: append(
			paginationParams(),
			queryParam("category", "账务分类过滤：all（默认，含汇总）、orders（订单）、wallet（余额与次数变动）、api_calls（展开逐条调用扣减明细）。", Schema{"type": "string", "enum": []string{"all", "orders", "wallet", "api_calls"}}, false, "all"),
			queryParam("status", "状态过滤：all（默认）、pending（待支付）、manual_review（待审核）、completed（已完成或已支付）、cancelled（已取消或已过期）。", Schema{"type": "string", "enum": []string{"all", "pending", "manual_review", "completed", "cancelled"}}, false, "all"),
			queryParam("q", "按订单号、套餐名、引用号、备注、API Key 名称或编号、原因、支付通道及驳回原因检索（最多 120 字符）。", Schema{"type": "string", "maxLength": 120}, false, "JM2026"),
		),
		Responses: okResponses("EnvelopeBillingTimelinePage"),
	},
	{
		ID:          "createManualClaim",
		Method:      http.MethodPost,
		Path:        "/api/billing/manual-claim",
		Tags:        []string{TagWebSession},
		Summary:     "提交人工核销申请",
		Description: "网页登录会话端点。对本人待支付订单提交付款凭证备注，订单转为人工审核状态。",
		Auth:        AuthSession,
		RequestBody: &RequestBody{Description: "人工核销申请。", SchemaName: "ManualClaimRequest", Example: "{\n  \"order_no\": \"JM20260920...\",\n  \"note\": \"已转账，凭证尾号 1234\"\n}", Required: true},
		Responses:   okResponses("EnvelopeBillingOrder"),
	},
	{
		ID:          "redeemCDK",
		Method:      http.MethodPost,
		Path:        "/api/cdk/redeem",
		Tags:        []string{TagWebSession},
		Summary:     "兑换 CDK",
		Description: "网页登录会话端点。提交兑换码核销权益。请求体只含 code；响应不含完整码。example 仅使用占位前缀。",
		Auth:        AuthSession,
		RequestBody: &RequestBody{Description: "兑换码。", SchemaName: "CDKRedeemRequest", Example: "{\n  \"code\": \"cdk-jovemail-xxxxxxxxxxxxxxxx\"\n}", Required: true},
		Responses:   okResponses("EnvelopeCDKRedemption"),
		Frontend: &FrontendHints{
			Title:        "兑换 CDK",
			Description:  "提交兑换码核销权益。",
			RequestPath:  "/api/cdk/redeem",
			BodyTemplate: "{\n  \"code\": \"cdk-jovemail-xxxxxxxxxxxxxxxx\"\n}",
		},
	},
	{
		ID:          "listCDKRedemptions",
		Method:      http.MethodGet,
		Path:        "/api/cdk/redemptions",
		Tags:        []string{TagWebSession},
		Summary:     "我的兑换记录",
		Description: "网页登录会话端点。分页列出当前用户已兑换码的前缀与类型（不含完整码），支持按兑换码前缀与类型跨页筛选，并附带全部兑换记录汇总统计。",
		Auth:        AuthSession,
		Parameters: append(paginationParams(),
			queryParam("q", "按兑换码前缀搜索（最多 120 字符）。", Schema{"type": "string", "maxLength": 120}, false, "cdk-jovemail-"),
			queryParam("type", "按兑换码类型筛选：all（默认，全部）、balance（余额）或 plan（套餐）。", Schema{"type": "string", "enum": []string{"all", "balance", "plan"}}, false, "all"),
		),
		Responses: okResponses("EnvelopeCDKRedemptionPage"),
	},
	{
		ID:          "listFeedbackTickets",
		Method:      http.MethodGet,
		Path:        "/api/feedback/tickets",
		Tags:        []string{TagWebSession},
		Summary:     "我的反馈工单",
		Description: "网页登录会话端点。分页列出当前用户的反馈工单。可选 status=open 或 closed。",
		Auth:        AuthSession,
		Parameters:  append(paginationParams(), queryParam("status", "工单状态过滤。", stringSchema(""), false, "open")),
		Responses:   okResponses("EnvelopeFeedbackTicketPage"),
	},
	{
		ID:          "createFeedbackTicket",
		Method:      http.MethodPost,
		Path:        "/api/feedback/tickets",
		Tags:        []string{TagWebSession},
		Summary:     "提交反馈",
		Description: "网页登录会话端点。创建工单并写入首条消息。同一用户未结工单不得超过 5 张。",
		Auth:        AuthSession,
		RequestBody: &RequestBody{Description: "工单标题与正文。", SchemaName: "FeedbackTicketRequest", Example: "{\n  \"subject\": \"无法收取验证码\",\n  \"body\": \"域名邮箱创建后一直没有收到邮件。\"\n}", Required: true},
		Responses:   createdResponses("EnvelopeFeedbackTicket"),
	},
	{
		ID:          "getFeedbackTicket",
		Method:      http.MethodGet,
		Path:        "/api/feedback/tickets/{id}",
		Tags:        []string{TagWebSession},
		Summary:     "反馈工单详情",
		Description: "网页登录会话端点。读取本人工单头与消息时间正序。错主返回 not_found。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "工单 ID。", integerSchema("uint64"), 12)},
		Responses:   okResponses("EnvelopeFeedbackTicket"),
	},
	{
		ID:          "replyFeedbackTicket",
		Method:      http.MethodPost,
		Path:        "/api/feedback/tickets/{id}/replies",
		Tags:        []string{TagWebSession},
		Summary:     "追评反馈",
		Description: "网页登录会话端点。仅 open 工单可追评。关闭后再写返回 409。",
		Auth:        AuthSession,
		Parameters:  []Parameter{pathParam("id", "工单 ID。", integerSchema("uint64"), 12)},
		RequestBody: &RequestBody{Description: "追评正文。", SchemaName: "FeedbackReplyRequest", Example: "{\n  \"body\": \"补充说明。\"\n}", Required: true},
		Responses:   createdResponses("EnvelopeFeedbackMessage"),
	},
	{
		ID: "leavePoolDomain", Method: http.MethodPost, Path: "/api/domains/{id}/leave-pool", Tags: []string{TagWebSession},
		Summary: "撤回本次域名捐赠", Description: "仅限本人网页登录会话。请使用确认时 ledgers 中对应的原单 ID。撤回后保留已有邮箱和邮件。", Auth: AuthSession,
		Parameters:  []Parameter{pathParam("id", "域名 ID。", integerSchema("uint64"), 1)},
		RequestBody: &RequestBody{Description: "确认撤回的原捐赠单。", SchemaName: "LeavePoolRequest", Example: `{"ledger_id":42}`, Required: true},
		Responses:   append(okResponses("EnvelopeDomain"), OperationResponse{Status: http.StatusConflict, Description: "原捐赠单已失效，请刷新后重新确认", SchemaName: "ErrorEnvelope"}),
	},
	{
		ID:          "donateRewardsMe",
		Method:      http.MethodGet,
		Path:        "/api/donate-rewards/me",
		Tags:        []string{TagWebSession},
		Summary:     "我的捐域奖励",
		Description: "网页登录会话端点。返回本人在池账本、可抽次数、封禁状态与历史摘要，不含别人的数据。",
		Auth:        AuthSession,
		Responses:   okResponses("EnvelopeDonateRewardsMe"),
	},
	{
		ID:          "donateRewardDraw",
		Method:      http.MethodPost,
		Path:        "/api/donate-rewards/draws",
		Tags:        []string{TagWebSession},
		Summary:     "抽取捐域奖励",
		Description: "消耗本人一次抽奖次数，按本站当前奖池抽取，退池后仍可使用剩余次数。可选携带 request_id 实现网络超时后的幂等重放。",
		Auth:        AuthSession,
		RequestBody: &RequestBody{Description: "可选幂等参数。", SchemaName: "DonateDrawRequest", Required: false},
		Responses:   okResponses("EnvelopeDonateDraw"),
	},
	{
		ID:          "purchaseDomainCatalog",
		Method:      http.MethodPost,
		Path:        "/api/domain-catalog/purchase",
		Tags:        []string{TagAutomation},
		Summary:     "批量购买域名邮箱",
		Description: "整单创建域名邮箱。仅首箱尝试使用 prefix，遇到已占用地址时改用随机前缀，后续邮箱使用随机前缀。自动化须本人提前确认协议，余额支付还须逐 Key 授权。plan 仅用套餐，balance 仅用余额，combined 先用套餐再以余额补足。付费提交需携带 request_id 和确认金额 expected_cents（分）。组合支付还需确认套餐抵扣数量 expected_covered 和单价 expected_unit_cents（分）。明细变化须重新确认。停售或调整购买范围后，以原请求号和原参数重试只回读仍有权限的有效原邮箱，仍须满足当前协议要求。成功重取不重复收取购箱款，计次调用按请求计费。私有域名免费。",
		Auth:        AuthAPIKey,
		RequestBody: &RequestBody{Description: "批量购买参数。", SchemaName: "DomainPurchaseRequest", Example: "{\n  \"prefix\": \"verify\",\n  \"domain\": \"example.com\",\n  \"count\": 2,\n  \"ttl_hours\": 24\n}", Required: true},
		Responses:   mailboxPurchaseResponses(createdResponses("EnvelopeDomainPurchase"), "域名供给、地址、期限、报价或原订单条件冲突"),
		Frontend: &FrontendHints{
			Title:        "批量购买域名邮箱",
			Description:  "按数量整单创建本域邮箱。",
			RequestPath:  "/api/domain-catalog/purchase",
			BodyTemplate: "{\n  \"prefix\": \"verify\",\n  \"domain\": \"example.com\",\n  \"count\": 2,\n  \"ttl_hours\": 24\n}",
		},
	},
	{
		ID:          "downloadEmailRaw",
		Method:      http.MethodGet,
		Path:        "/api/email/{id}/raw",
		Tags:        []string{TagAutomation},
		Summary:     "下载原始 EML",
		Description: "下载已存储的原始邮件文件。",
		Auth:        AuthAPIKey,
		Parameters:  []Parameter{pathParam("id", "邮件 ID。", stringSchema(""), "msg-uuid")},
		Responses: []OperationResponse{
			{Status: http.StatusOK, Description: "EML 内容", SchemaName: ""},
		},
	},
	{
		ID:          "downloadEmailAttachment",
		Method:      http.MethodGet,
		Path:        "/api/email/{id}/attachments/{attachment_id}",
		Tags:        []string{TagAutomation},
		Summary:     "下载附件",
		Description: "下载已落盘的邮件附件二进制。",
		Auth:        AuthAPIKey,
		Parameters: []Parameter{
			pathParam("id", "邮件 ID。", stringSchema(""), "msg-uuid"),
			pathParam("attachment_id", "附件 ID。", stringSchema(""), "att-uuid"),
		},
		Responses: []OperationResponse{
			{Status: http.StatusOK, Description: "附件内容", SchemaName: ""},
		},
	},
}

func Operations() []Operation {
	out := append([]Operation(nil), registry...)
	out = append(out, batchOperations()...)
	out = append(out, purchaseOperations()...)
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Path == out[j].Path {
			return methodOrder(out[i].Method) < methodOrder(out[j].Method)
		}
		return out[i].Path < out[j].Path
	})
	return out
}

func RegisteredRoutes() []RegisteredRoute {
	ops := Operations()
	out := make([]RegisteredRoute, 0, len(ops))
	for _, op := range ops {
		out = append(out, RegisteredRoute{
			ID:     op.ID,
			Method: op.Method,
			Path:   op.Path,
		})
	}
	return out
}

func AutomationOperations() []Operation {
	return filterOperations(func(op Operation) bool { return op.IsAutomation() })
}

func PublicMetaOperations() []Operation {
	return filterOperations(func(op Operation) bool { return op.IsPublicMeta() })
}

func PublicShareOperations() []Operation {
	return filterOperations(func(op Operation) bool { return op.IsPublicShare() })
}

func WebSessionOperations() []Operation {
	return filterOperations(func(op Operation) bool { return op.IsWebSession() })
}

func OpenAPIDocument(cfg Config) OpenAPI {
	baseURL := strings.TrimRight(cfg.BaseURL, "/")
	if baseURL == "" {
		baseURL = "http://localhost:3000"
	}
	version := strings.TrimSpace(cfg.Version)
	if version == "" {
		version = "dev"
	}
	doc := OpenAPI{
		OpenAPI: "3.0.3",
		Info: Info{
			Title:       "JoveMail API",
			Version:     version,
			Description: "由内部 apispec 注册表生成的机器可读 API 元数据。",
		},
		Servers: []Server{{URL: baseURL, Description: "已配置的公开基础 URL"}},
		Tags: []Tag{
			{Name: TagAutomation, Description: "供 Agent 和脚本使用的稳定 API Key 自动化接口。"},
			{Name: TagPublicMeta, Description: "公开元数据和文档端点；API Key 请求头不会计入配额。"},
			{Name: TagPublicShare, Description: "使用不可猜测分享 token 和可选邮箱访问 key 的公开分享端点。"},
			{Name: TagWebSession, Description: "需要 jovemail_session Cookie/会话的 Web Console 端点，不属于 API Key 自动化接口。"},
		},
		Paths: map[string]PathItem{},
		Components: Components{
			Schemas: AllSchemas(),
			SecuritySchemes: map[string]SecurityScheme{
				"apiKeyAuth": {
					Type:        "apiKey",
					In:          "header",
					Name:        "X-API-Key",
					Description: "自动化端点使用的 API Key。",
				},
				"sessionCookie": {
					Type:        "apiKey",
					In:          "cookie",
					Name:        "jovemail_session",
					Description: "Web Console 会话专用管理端点使用的会话 Cookie。",
				},
			},
		},
		XJovemailFrontend: FrontendProjection(),
	}
	for _, op := range Operations() {
		item := doc.Paths[op.Path]
		if item == nil {
			item = PathItem{}
		}
		item[strings.ToLower(op.Method)] = openAPIOperation(op)
		doc.Paths[op.Path] = item
	}
	return doc
}

func JSON(cfg Config) ([]byte, error) {
	return json.MarshalIndent(OpenAPIDocument(cfg), "", "  ")
}

func YAML(cfg Config) ([]byte, error) {
	return yaml.Marshal(OpenAPIDocument(cfg))
}

func openAPIOperation(op Operation) OpenAPIOperation {
	out := OpenAPIOperation{
		Tags:          op.Tags,
		Summary:       op.Summary,
		Description:   op.Description,
		OperationID:   op.ID,
		Security:      operationSecurity(op.Auth),
		Parameters:    openAPIParameters(op.Parameters),
		Responses:     openAPIResponses(op),
		XJovemailAuth: authLabel(op.Auth),
	}
	if op.RequestBody != nil {
		content := MediaContent{Schema: schemaRef(op.RequestBody.SchemaName)}
		if strings.TrimSpace(op.RequestBody.Example) != "" {
			var example any
			if err := json.Unmarshal([]byte(op.RequestBody.Example), &example); err == nil {
				content.Example = example
			}
		}
		out.RequestBody = &OpenAPIRequestBody{
			Description: op.RequestBody.Description,
			Required:    op.RequestBody.Required,
			Content:     map[string]MediaContent{"application/json": content},
		}
	}
	return out
}

func openAPIParameters(params []Parameter) []OpenAPIParameter {
	if len(params) == 0 {
		return nil
	}
	out := make([]OpenAPIParameter, 0, len(params))
	for _, param := range params {
		out = append(out, OpenAPIParameter(param))
	}
	return out
}

func openAPIResponses(op Operation) map[string]OpenAPIResponse {
	responses := map[string]OpenAPIResponse{}
	for _, response := range op.Responses {
		out := OpenAPIResponse{Description: response.Description}
		if response.SchemaName != "" {
			out.Content = map[string]MediaContent{
				"application/json": {Schema: schemaRef(response.SchemaName)},
			}
		} else if op.Path == "/api/docs.md" || op.Path == "/api/skill.md" {
			out.Content = map[string]MediaContent{
				"text/markdown": {Schema: stringSchema("")},
			}
		} else if strings.HasSuffix(op.Path, ".yaml") {
			out.Content = map[string]MediaContent{
				"application/yaml": {Schema: stringSchema("")},
			}
		} else {
			out.Content = map[string]MediaContent{
				"application/json": {Schema: Schema{"type": "object", "additionalProperties": true}},
			}
		}
		responses[strconv.Itoa(response.Status)] = out
	}
	for _, status := range []int{http.StatusBadRequest, http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusGone, http.StatusTooManyRequests, http.StatusInternalServerError} {
		if _, exists := responses[strconv.Itoa(status)]; exists {
			continue
		}
		responses[strconv.Itoa(status)] = OpenAPIResponse{
			Description: statusTextCN(status),
			Content: map[string]MediaContent{
				"application/json": {Schema: schemaRef("ErrorEnvelope")},
			},
		}
	}
	return responses
}

func operationSecurity(auth AuthKind) []map[string][]string {
	switch auth {
	case AuthAPIKey:
		return []map[string][]string{{"apiKeyAuth": []string{}}}
	case AuthSession:
		return []map[string][]string{{"sessionCookie": []string{}}}
	default:
		return nil
	}
}

func authLabel(auth AuthKind) string {
	switch auth {
	case AuthAPIKey:
		return "X-API-Key"
	case AuthSession:
		return "cookie/session"
	default:
		return "public"
	}
}

func okResponses(schemaName string) []OperationResponse {
	return []OperationResponse{{Status: http.StatusOK, Description: "成功", SchemaName: schemaName}}
}

func remoteImportResponses(name string) []OperationResponse {
	return append(okResponses(name), OperationResponse{Status: http.StatusBadRequest, Description: "导入失败。若已写入部分副本，data 含实际导入数、complete=false 和 stopped_reason=incomplete。", SchemaName: "RemoteImportError"})
}

func mailboxPurchaseResponses(success []OperationResponse, conflict string) []OperationResponse {
	return append(success,
		OperationResponse{Status: http.StatusConflict, Description: conflict, SchemaName: "ErrorEnvelope"},
		OperationResponse{Status: http.StatusPreconditionRequired, Description: "需本人在控制台确认当前类别的邮箱使用协议", SchemaName: "ErrorEnvelope"},
	)
}

func createdResponses(schemaName string) []OperationResponse {
	return []OperationResponse{{Status: http.StatusCreated, Description: "已创建", SchemaName: schemaName}}
}

func pathParam(name, description string, schema Schema, example any) Parameter {
	return Parameter{Name: name, In: "path", Required: true, Description: description, Schema: schema, Example: example}
}

func queryParam(name, description string, schema Schema, required bool, example any) Parameter {
	return Parameter{Name: name, In: "query", Required: required, Description: description, Schema: schema, Example: example}
}

func paginationParams() []Parameter {
	return []Parameter{
		queryParam("page", "分页页码。", integerSchema("int32"), false, 1),
		queryParam("per_page", "每页数量。", integerSchema("int32"), false, 20),
	}
}

func statusTextCN(status int) string {
	switch status {
	case http.StatusBadRequest:
		return "请求参数错误"
	case http.StatusUnauthorized:
		return "未认证"
	case http.StatusForbidden:
		return "无权限"
	case http.StatusNotFound:
		return "未找到"
	case http.StatusGone:
		return "资源已失效"
	case http.StatusTooManyRequests:
		return "请求过于频繁"
	case http.StatusInternalServerError:
		return "服务器内部错误"
	default:
		return http.StatusText(status)
	}
}

func filterOperations(keep func(Operation) bool) []Operation {
	var out []Operation
	for _, op := range Operations() {
		if keep(op) {
			out = append(out, op)
		}
	}
	return out
}

func methodOrder(method string) int {
	switch method {
	case http.MethodGet:
		return 0
	case http.MethodPost:
		return 1
	case http.MethodPatch:
		return 2
	case http.MethodDelete:
		return 3
	default:
		return 10
	}
}
