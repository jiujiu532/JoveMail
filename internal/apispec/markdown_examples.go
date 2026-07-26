package apispec

import (
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
)

// 本文件把 Operation + Parameter.Example + RequestBody.Example 转成一个中立的
// "请求形状"（method/url/headers/body），再渲染成 curl / Python / Node 三段代码。
// 这与 web/src/lib/codegen.ts 的 generateCurl/generateFetch/generatePython 思路一致
// （同一个请求形状，三个渲染函数），但 Go 和 TS 不能共享代码，是两套实现、同一契约。

// exampleRequest 是渲染代码示例前的中立请求形状。
type exampleRequest struct {
	Method      string
	URL         string
	HeaderOrder []string
	Headers     map[string]string
	Body        string
}

// buildExampleRequest 从 Operation 派生出一个可直接渲染成代码的请求形状。
// 路径参数、查询参数、认证请求头全部来自注册表字段，不手打任何路径或参数字符串。
func buildExampleRequest(op Operation, baseURL string) exampleRequest {
	return buildExampleRequestWithBody(op, baseURL, "")
}

// buildExampleRequestWithBody 与 buildExampleRequest 相同，但允许场景章覆盖请求体。
// bodyOverride 非空时优先使用覆盖体（例如验证码场景应 share=false，分享场景用注册表默认 share=true）。
func buildExampleRequestWithBody(op Operation, baseURL, bodyOverride string) exampleRequest {
	path := pathWithExamples(op)

	var query []string
	for _, p := range op.Parameters {
		if p.In != "query" {
			continue
		}
		query = append(query, p.Name+"="+exampleParamString(p))
	}
	url := baseURL + path
	if len(query) > 0 {
		url += "?" + strings.Join(query, "&")
	}

	headers := map[string]string{}
	var order []string

	body := strings.TrimSpace(bodyOverride)
	if body == "" && op.RequestBody != nil {
		body = strings.TrimSpace(op.RequestBody.Example)
	}
	if body != "" && op.Method != "GET" {
		headers["Content-Type"] = "application/json"
		order = append(order, "Content-Type")
	}

	switch op.Auth {
	case AuthAPIKey:
		headers["X-API-Key"] = "YOUR_KEY"
		order = append(order, "X-API-Key")
	case AuthSession:
		// Web 会话端点依赖浏览器登录后的 jovemail_session cookie。
		// 不在示例请求头里写入 Cookie 字面量：文档测试与公开面禁止把会话头写成可复制“伪自动化”形态。
		// 实际请在 Web 控制台操作，或由已登录浏览器自动携带会话 cookie。
	}

	return exampleRequest{Method: op.Method, URL: url, HeaderOrder: order, Headers: headers, Body: body}
}

// pathWithExamples 把 {name} 路径参数替换成真实示例值，供可执行代码使用。
// 与 Operation.DisplayPath（换成 :name 给自然语言展示用）用途不同，因此单独实现。
func pathWithExamples(op Operation) string {
	path := op.Path
	for _, p := range op.Parameters {
		if p.In != "path" {
			continue
		}
		path = strings.ReplaceAll(path, "{"+p.Name+"}", exampleParamString(p))
	}
	return path
}

func exampleParamString(p Parameter) string {
	if p.Example == nil {
		return ""
	}
	if s, ok := p.Example.(string); ok {
		return s
	}
	return fmt.Sprintf("%v", p.Example)
}

// authNote 说明该端点该用哪种认证方式，直接读 Operation.Auth，不需要手写判断逻辑。
func authNote(auth AuthKind) string {
	switch auth {
	case AuthAPIKey:
		return "认证：API Key（`X-API-Key`），可在自动化脚本或 Agent 中直接调用。"
	case AuthSession:
		return "认证：cookie/会话（Web 控制台专用，`jovemail_session`）。**不能**用 `X-API-Key` 调用；下面的示例只展示方法与路径形状，请在已登录的 Web 控制台中操作。"
	default:
		return "认证：公开，无需任何凭据。"
	}
}

// exampleBlock 生成一段"认证说明 + curl/Python/Node 三段代码"的 Markdown。
func exampleBlock(op Operation, baseURL string) string {
	return exampleBlockWithBody(op, baseURL, "")
}

// exampleBlockWithBody 同 exampleBlock，但允许覆盖 RequestBody 示例 JSON。
func exampleBlockWithBody(op Operation, baseURL, bodyOverride string) string {
	req := buildExampleRequestWithBody(op, baseURL, bodyOverride)
	lines := []string{
		authNote(op.Auth),
		"",
		"**curl**",
		"",
		"```bash",
		renderCurl(req),
		"```",
		"",
		"**Python**",
		"",
		"```python",
		renderPython(req),
		"```",
		"",
		"**Node.js**",
		"",
		"```javascript",
		renderNode(req),
		"```",
	}
	return strings.Join(lines, "\n")
}

// generateEmailPlainBody 是「只生成邮箱、不开启分享」的请求体示例。
// 注册表默认 RequestBody.Example 为 share=true（服务分享能力说明），
// 快速开始 / 验证码 / 批量造箱等场景必须显式覆盖为 false，避免误导。
const generateEmailPlainBody = `{
  "prefix": "verify",
  "domain": "example.com",
  "address_type": "root",
  "share": false
}`

func renderCurl(req exampleRequest) string {
	var b strings.Builder
	b.WriteString("curl -X " + req.Method + " \"" + req.URL + "\"")
	for _, key := range req.HeaderOrder {
		b.WriteString(" \\\n  -H \"" + key + ": " + req.Headers[key] + "\"")
	}
	if req.Body != "" {
		b.WriteString(" \\\n  -d '" + req.Body + "'")
	}
	return b.String()
}

func renderPython(req exampleRequest) string {
	lines := []string{
		"import requests",
		"",
		"response = requests.request(",
		"    \"" + req.Method + "\",",
		"    \"" + req.URL + "\",",
	}
	if len(req.HeaderOrder) > 0 {
		lines = append(lines, "    headers={")
		for _, key := range req.HeaderOrder {
			lines = append(lines, "        \""+key+"\": \""+req.Headers[key]+"\",")
		}
		lines = append(lines, "    },")
	}
	if req.Body != "" {
		lines = append(lines, "    json="+jsonToPythonLiteral(req.Body)+",")
	}
	lines = append(lines, ")")
	lines = append(lines, "data = response.json()")
	return strings.Join(lines, "\n")
}

func renderNode(req exampleRequest) string {
	lines := []string{
		"const res = await fetch(\"" + req.URL + "\", {",
		"  method: \"" + req.Method + "\",",
	}
	if len(req.HeaderOrder) > 0 {
		lines = append(lines, "  headers: {")
		for _, key := range req.HeaderOrder {
			lines = append(lines, "    \""+key+"\": \""+req.Headers[key]+"\",")
		}
		lines = append(lines, "  },")
	}
	if req.Body != "" {
		lines = append(lines, "  body: JSON.stringify("+reindentJSON(req.Body, "  ")+"),")
	}
	lines = append(lines, "});")
	lines = append(lines, "const data = await res.json();")
	return strings.Join(lines, "\n")
}

// reindentJSON 给 JSON 文本除首行外的每一行加前缀缩进，方便嵌进 fetch() 调用里对齐。
func reindentJSON(raw, prefix string) string {
	lines := strings.Split(raw, "\n")
	for i := 1; i < len(lines); i++ {
		lines[i] = prefix + lines[i]
	}
	return strings.Join(lines, "\n")
}

// jsonToPythonLiteral 把 RequestBody.Example 的 JSON 文本转成 Python 字面量文本，
// 处理 bool/None 的大小写差异（true/false/null -> True/False/None）。
func jsonToPythonLiteral(raw string) string {
	var value any
	if err := json.Unmarshal([]byte(raw), &value); err != nil {
		return "None"
	}
	return pythonLiteral(value, 1)
}

func pythonLiteral(value any, depth int) string {
	indent := strings.Repeat("    ", depth)
	closeIndent := strings.Repeat("    ", depth-1)
	switch v := value.(type) {
	case nil:
		return "None"
	case bool:
		if v {
			return "True"
		}
		return "False"
	case string:
		return "\"" + v + "\""
	case float64:
		return formatPythonNumber(v)
	case map[string]any:
		if len(v) == 0 {
			return "{}"
		}
		keys := make([]string, 0, len(v))
		for k := range v {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		var b strings.Builder
		b.WriteString("{\n")
		for _, k := range keys {
			b.WriteString(indent + "\"" + k + "\": " + pythonLiteral(v[k], depth+1) + ",\n")
		}
		b.WriteString(closeIndent + "}")
		return b.String()
	case []any:
		if len(v) == 0 {
			return "[]"
		}
		var b strings.Builder
		b.WriteString("[\n")
		for _, item := range v {
			b.WriteString(indent + pythonLiteral(item, depth+1) + ",\n")
		}
		b.WriteString(closeIndent + "]")
		return b.String()
	default:
		return fmt.Sprintf("%v", v)
	}
}

func formatPythonNumber(v float64) string {
	if v == math.Trunc(v) {
		return strconv.FormatInt(int64(v), 10)
	}
	return strconv.FormatFloat(v, 'g', -1, 64)
}
