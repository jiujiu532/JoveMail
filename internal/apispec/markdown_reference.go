package apispec

import (
	"fmt"
	"strings"
)

// 第 7 章「接口速查」：全部生成，不手写任何一条端点信息。

func referenceChapter(cfg Config) string {
	automation := AutomationOperations()
	session := WebSessionOperations()

	lines := []string{
		"## 7. 接口速查",
		"",
		fmt.Sprintf(
			"若你在写自动化脚本或 Agent，只需要下面 %d 个『API Key 自动化』端点；不要把下面 %d 个『Web 会话』端点当作可以用 API Key 调用的接口，那样只会拿到 401。",
			len(automation), len(session),
		),
		"",
		"### API Key 自动化端点",
		"",
		endpointTable(automation),
		"",
		"### 公开元数据端点",
		"",
		endpointTable(PublicMetaOperations()),
		"",
		"### 公开分享端点",
		"",
		endpointTable(PublicShareOperations()),
		"",
		"---",
		"",
		"**警示：下面的端点全部是 Web 会话专用（`jovemail_session` cookie），不能用 `X-API-Key` 调用。**",
		"",
		"### Web 会话端点",
		"",
		"这些端点需要 Web 控制台的 `jovemail_session` cookie/会话，不能通过 API Key 自动化调用。",
		"",
		endpointTable(session),
		"",
		"### Web 会话 · Gmail / Outlook 远程管理（子集，便于查阅）",
		"",
		"远程连接管理是 Web 控制台会话端点，管理的是外部 Gmail/Outlook 连接与已导入快照，不是本地域名收件箱；自动化取信只走 " + endpointRef(operationByID("listRemoteMail")) + " / " + endpointRef(operationByID("nextRemoteMail")) + " 这类 API Key 端点。",
		"",
		endpointTable(remoteManagementOperations()),
	}
	return strings.Join(lines, "\n")
}

// endpointTable 把一组 Operation 渲染成"方法 | 路径 | 认证 | 用途 | 参数"表格，
// 是本文件里唯一"遍历 registry 生成"的核心机制。
func endpointTable(ops []Operation) string {
	lines := []string{
		"| 方法 | 路径 | 认证 | 用途 | 参数 |",
		"| --- | --- | --- | --- | --- |",
	}
	for _, op := range ops {
		lines = append(lines, "| `"+op.Method+"` | `"+op.DisplayPath()+"` | "+markdownAuthLabel(op.Auth)+" | "+op.Description+" | "+paramSummary(op)+" |")
	}
	return strings.Join(lines, "\n")
}

// paramSummary 把一个操作的参数名压缩成一行，详细参数留给场景章节或 OpenAPI。
func paramSummary(op Operation) string {
	var names []string
	for _, p := range op.Parameters {
		names = append(names, p.Name)
	}
	if op.RequestBody != nil {
		names = append(names, "body")
	}
	if len(names) == 0 {
		return "—"
	}
	return strings.Join(names, ", ")
}

// parameterTable 从 Operation.Parameters 生成"参数名 | 位置 | 必填 | 说明 | 示例值"表格。
func parameterTable(params []Parameter) string {
	if len(params) == 0 {
		return "（该接口没有查询/路径参数。）"
	}
	lines := []string{
		"| 参数名 | 位置 | 必填 | 说明 | 示例值 |",
		"| --- | --- | --- | --- | --- |",
	}
	for _, p := range params {
		required := "否"
		if p.Required {
			required = "是"
		}
		lines = append(lines, "| `"+p.Name+"` | "+paramLocationLabel(p.In)+" | "+required+" | "+p.Description+" | `"+exampleParamString(p)+"` |")
	}
	return strings.Join(lines, "\n")
}

func paramLocationLabel(in string) string {
	switch in {
	case "path":
		return "路径"
	case "query":
		return "查询"
	default:
		return in
	}
}

// operationParamsSection 渲染场景章「关键参数」小节里单个接口的参数说明，
// 全部来自 Operation.Parameters / Operation.RequestBody，不再手写参数含义。
func operationParamsSection(op Operation) string {
	heading := "**" + endpointRef(op) + "** — " + op.Summary
	parts := []string{heading, ""}
	parts = append(parts, parameterTable(op.Parameters))
	if op.RequestBody != nil {
		parts = append(parts, "", "请求体（"+requiredLabel(op.RequestBody.Required)+"）："+op.RequestBody.Description)
	}
	return strings.Join(parts, "\n")
}

func requiredLabel(required bool) string {
	if required {
		return "必填"
	}
	return "可选"
}

func markdownAuthLabel(auth AuthKind) string {
	switch auth {
	case AuthAPIKey:
		return "API Key"
	case AuthSession:
		return "cookie/会话"
	default:
		return "公开"
	}
}

func remoteManagementOperations() []Operation {
	return filterOperations(func(op Operation) bool {
		return strings.HasPrefix(op.Path, "/api/remote-connections") ||
			strings.HasPrefix(op.Path, "/api/remote-connection-groups") ||
			strings.HasPrefix(op.Path, "/api/remote-connection-tags")
	})
}
