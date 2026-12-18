package apispec

import "strings"

// 快速开始与 Skill 在首个请求前给出相同的授权和计次提示。
func automationPrerequisites() string {
	return strings.Join([]string{
		"- 个人 Key 默认仅有三项只读操作，可列邮箱 `listMailboxes`、列邮件 `listEmails`、读单封邮件 `getEmail`。个人 Key 不继承管理员或 Root 的管理权。",
		"- 操作与资源范围分别设置。默认「全部资源」覆盖本人当前和未来的域名、域名邮箱和自绑邮箱。站内库存须单独选择本次有效租约。",
		"- 使用「指定资源」时，查域名和建箱须包含目标域名。读信可限定到邮箱或所属域名，且本人须仍有访问权。任务专属 Key 只可查询指定任务的进度与结果。",
		"- 查域名、快捷建箱和轮询还需分别授权 `availableDomains`、`generateEmail` 和 `nextEmail`。领取未读会自动标记已读，只浏览时用 `listEmails`。",
		"- 随箱分享（`share=true`）须同时授权 `generateEmail` 和 `generateShare`。仅在用户要求分享时开启。",
		"- API Key 每次成功轮询计 1 次，包括空结果 `has_email=false`。设置等待上限，收到目标邮件后停止。",
		"",
		"**新建域名邮箱前**",
		"",
		"- 请 Key 所有人在控制台的 API Key 页面预确认「API 新建域名邮箱协议」，免费建箱也需要。协议按类别独立生效，站内库存购买仅限网页会话。",
		"- 建箱返回 `428` 表示缺少有效预确认（未确认、已撤销或版本已更新）。停止重试，请本人回控制台确认。网页单次确认或脚本传入 `terms_version` 都不能代替预确认。",
		"- 若站点最短期限大于 0，快捷新建会返回 `409`。改用目录购箱 " + endpointRef(operationByID("purchaseDomainCatalog")) + "，单独授权 `purchaseDomainCatalog`，按站点范围填写数量 `count` 和期限 `ttl_hours`（小时）。复用已有有效邮箱不续期。",
		"- 快捷建箱不会用余额支付购箱款。目录购箱若要扣余额，须单独授权该 Key 余额购箱，并按确认的报价提交 `request_id`、`expected_cents`。收费公共域的组合支付还须确认 `expected_covered` 和 `expected_unit_cents`。",
		"- 遇到 `403` 先核对本人权限、Key 操作和资源范围。需要扣款时再核对余额购箱授权，协议预确认不授予操作或扣款权限。",
	}, "\n")
}

// 第 1 章「快速开始」：从拿到 API Key 到收下第一封信的最短路径。
// 叙事手写，方法+路径全部通过 operationByID 派生。

func quickstartChapter(cfg Config) string {
	baseURL := normalizedBaseURL(cfg.BaseURL)
	available := operationByID("availableDomains")
	generate := operationByID("generateEmail")
	next := operationByID("nextEmail")

	lines := []string{
		"## 1. 快速开始",
		"",
		"目标：用 API Key 在约 5 分钟内生成一个邮箱，并读到发往该地址的第一封未读邮件。",
		"",
		"### 你需要准备什么",
		"",
		"1. 一份可用的 API Key（在 Web 控制台创建；明文只在创建时返回一次）。",
		"2. 把文档顶部的 Base URL 换成你自己的 JoveMail 实例地址。",
		"3. 请求头统一使用：",
		"",
		"```http",
		"X-API-Key: YOUR_KEY",
		"```",
		"",
		"### 先核对 Key 的权限",
		"",
		automationPrerequisites(),
		"",
		"### 公开 API 边界",
		"",
		"OpenAPI、Markdown 文档、Skill 文档、健康检查和版本端点属于公开元数据。",
		"分享链接和 Webhook 管理端点标记为 cookie/会话，它们是 Web 控制台会话端点，**不属于** API Key 自动化接口。",
		"远程连接管理同样是会话端点；自动化取远程信只走 `/api/remote-mail*`。",
		"",
		"### 三步最短路径",
		"",
		"1. 调用 " + endpointRef(available) + " 查看可选公共域名与当前 Key 可访问的私有域名。",
		"2. 调用 " + endpointRef(generate) + " 生成邮箱（不传 body 时使用随机公共域名）。",
		"3. 目标站点把邮件发到该地址后，循环调用 " + endpointRef(next) + " 读取最新未读邮件；`has_email=true` 后停止。",
		"",
		"### 步骤 1：查可用域名",
		"",
		exampleBlock(available, baseURL),
		"",
		"响应里优先读 `data.public_domains` 与 `data.private_domains`；`data.domains` 只是旧客户端兼容字段。",
		"",
		"### 步骤 2：生成邮箱",
		"",
		exampleBlockWithBody(generate, baseURL, generateEmailPlainBody),
		"",
		"新建返回 HTTP `201`；同一拥有者再次生成已有邮箱时可能返回 `200` 且 `data.reuse=true`。",
		"记下响应里的邮箱地址，填入下一步。",
		"若还要立刻生成分享链接，见第 6 章（`share=true`）。",
		"",
		"### 步骤 3：轮询下一封未读",
		"",
		exampleBlock(next, baseURL),
		"",
		"建议每 3 秒调用一次，最长约 120 秒。`has_email=false` 表示暂无未读；`has_email=true` 时响应会带上邮件详情，且该邮件已被自动标记已读。",
		"",
		"### 下一步读哪里",
		"",
		"- 两个邮件平面与认证方式：见第 2 章。",
		"- 完整验证码自动化：见第 3 章。",
		"- 全部可调用端点：见第 7 章「API Key 自动化端点」表。",
	}
	return strings.Join(lines, "\n")
}
