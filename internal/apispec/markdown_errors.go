package apispec

import (
	"fmt"
	"net/http"
	"strings"
)

// 第 8 章「错误码与排查」。
// 状态码中文含义复用 statusTextCN，与 OpenAPI 描述保持一致；
// 典型触发场景与处置动作手写。

func errorsChapter() string {
	rows := []struct {
		status int
		when   string
		action string
	}{
		{http.StatusBadRequest, "参数缺失/非法、批量超上限、业务校验失败", "对照第 7 章参数表与场景章「关键参数」；批量远程导入单批不要超过 50"},
		{http.StatusUnauthorized, "缺少或错误的 API Key；分享 key 错误；会话 cookie 无效", "检查 `X-API-Key: YOUR_KEY`；分享场景检查 query `key`；会话端点先登录 Web 控制台"},
		{http.StatusForbidden, "已认证但无权操作该资源", "确认资源属于当前拥有者；不要跨账号猜测 ID"},
		{http.StatusNotFound, "邮箱/邮件/连接不存在，或不在当前拥有者可见范围", "先 list 再操作；跨平面 ID 不可复用"},
		{http.StatusGone, "分享链接过期或已撤销", "在控制台重新生成分享链接；旧 token/key 不可恢复"},
		{http.StatusTooManyRequests, "触发限流或日配额耗尽", "降低频率；检查响应 `usage.remaining_today`；联系管理员提额"},
		{http.StatusInternalServerError, "服务端未预期错误", "带上请求 ID（若有）重试；持续失败查看服务端日志（日志中不应出现明文 secret）"},
	}

	var table []string
	table = append(table,
		"| HTTP | 含义 | 典型触发 | 处置 |",
		"| --- | --- | --- | --- |",
	)
	for _, row := range rows {
		table = append(table, fmt.Sprintf("| `%d` | %s | %s | %s |",
			row.status, statusTextCN(row.status), row.when, row.action))
	}

	lines := []string{
		"## 8. 错误码与排查",
		"",
		"控制流程请优先看 **HTTP 状态码** 与响应体里的 `success` 标志；`error` 字段是给人看的说明，可能本地化，不要做精确字符串匹配。",
		"",
		"### 通用状态码",
		"",
		strings.Join(table, "\n"),
		"",
		"### 响应分支建议",
		"",
		"1. 先看 HTTP 状态。",
		"2. 再看 JSON 的 `success`。",
		"3. 需要展示原因时再读 `error`。",
		"4. API Key 请求可附带 `usage`，用于判断是否接近配额。",
		"",
		"### 远程连接状态（管理面）",
		"",
		// 与 internal/remotesync 中 ClassifyRemoteError 的产品语义对齐；此处不 import remotesync，避免文档包反向依赖业务包。
		"Web 会话管理远程连接时，连接或刷新日志可能出现以下**状态字符串**（不是 HTTP 状态码）：",
		"",
		"| 状态 | 含义 | 处置 |",
		"| --- | --- | --- |",
		"| `reauthorization_required` | 授权失效（如 `invalid_grant` / 目录拒绝） | 重新授权或更新凭据；不要死循环自动刷 token |",
		"| `degraded` | 瞬时网络/上游问题 | 退避重试；仍失败再人工检查 |",
		"| `error` | 其他已分类失败 | 查看脱敏后的短错误文案；禁止把原始 provider body 当作用户可见文案 |",
		"",
		"对外 HTTP / LastError / 刷新日志只会暴露脱敏短文案，不会回显 refresh token、secret 或密文前缀。",
		"",
		"### 仍无法定位时",
		"",
		"- 回到第 2 章确认是否混用了首方与远程平面。",
		"- 回到第 7 章确认该端点认证列是「API Key」还是「cookie/会话」。",
		"- 对照 OpenAPI（`/api/openapi.json`）核对请求体字段；文档与注册表同源。",
	}
	return strings.Join(lines, "\n")
}
