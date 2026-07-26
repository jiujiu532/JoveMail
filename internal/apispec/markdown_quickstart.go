package apispec

import "strings"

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
		"### 公开 API 边界",
		"",
		"API Key 自动化接口刻意保持小而稳定。OpenAPI、Markdown 文档、Skill 文档、健康检查和版本端点属于公开元数据。",
		"`POST /api/generate-email` 可以在同一次 API Key 调用中创建带 key 的邮箱分享。",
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
