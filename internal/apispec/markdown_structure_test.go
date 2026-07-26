package apispec_test

import (
	"strings"
	"testing"

	"jovemail/internal/apispec"
)

func TestMarkdownRewriteSmoke(t *testing.T) {
	body := apispec.Markdown(apispec.Config{BaseURL: "https://mail.example.com", ExpectedMX: "mail.example.com"})
	for _, want := range []string{
		"## 1. 快速开始",
		"## 2. 核心概念",
		"## 3. 场景：接收注册验证码",
		"## 4. 场景：批量创建测试邮箱",
		"## 5. 场景：接入已有 Gmail/Outlook",
		"## 6. 场景：把邮箱分享给同事",
		"## 7. 接口速查",
		"## 8. 错误码与排查",
		"### API Key 自动化端点",
		"两条互不相通的读取路径",
		"每 3 秒一次，最长 120s",
		"验证 MX",
		"X-API-Key",
		"/api/remote-mail",
		"YOUR_KEY",
		"个『API Key 自动化』端点",
		"公开 API 边界",
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("missing %q", want)
		}
	}
	for _, forbidden := range []string{"SSE", "Cookie", "\"refresh_token\": \"ey", "\"secret\": \"ya29", "enc:"} {
		if strings.Contains(body, forbidden) {
			t.Fatalf("forbidden %q present", forbidden)
		}
	}

	// 非分享场景不得把 generate-email 示例默认成 share=true。
	// 第 6 章（分享）允许 true；第 1/3/4 章应使用 plain body（share=false）。
	for _, chapter := range []string{
		"## 1. 快速开始",
		"## 3. 场景：接收注册验证码",
		"## 4. 场景：批量创建测试邮箱",
	} {
		chunk := chapterChunk(body, chapter)
		if strings.Contains(chunk, `"share": true`) {
			t.Fatalf("%s must not demonstrate share=true generate-email", chapter)
		}
		if !strings.Contains(chunk, `"share": false`) {
			t.Fatalf("%s should include a plain generate-email example with share=false", chapter)
		}
	}
	shareChapter := chapterChunk(body, "## 6. 场景：把邮箱分享给同事")
	if !strings.Contains(shareChapter, `"share": true`) {
		t.Fatalf("scenario 6 must demonstrate share=true")
	}

	// 场景章统一小节标题（每个场景各 1 次，共 4 次）。
	for _, sub := range []string{"### 适用情形", "### 前置条件", "### 流程", "### 完整示例", "### 关键参数", "### 常见失败与处理"} {
		if got := strings.Count(body, sub); got != 4 {
			t.Fatalf("%s count=%d want 4", sub, got)
		}
	}

	// 自动化表不得混入远程连接管理路径。
	autoTable := sectionBetween(body, "### API Key 自动化端点", "### 公开元数据端点")
	if strings.Contains(autoTable, "remote-connection") {
		t.Fatalf("automation table must not include remote-connection management")
	}
	if !strings.Contains(autoTable, "remote-mail") {
		t.Fatalf("automation table should include remote-mail")
	}

	t.Logf("body_len=%d", len(body))
}

func chapterChunk(body, heading string) string {
	idx := strings.Index(body, heading)
	if idx < 0 {
		return ""
	}
	rest := body[idx+len(heading):]
	next := strings.Index(rest, "\n## ")
	if next < 0 {
		return body[idx:]
	}
	return body[idx : idx+len(heading)+next]
}

func sectionBetween(body, start, end string) string {
	i := strings.Index(body, start)
	if i < 0 {
		return ""
	}
	j := strings.Index(body[i+len(start):], end)
	if j < 0 {
		return body[i:]
	}
	return body[i : i+len(start)+j]
}
