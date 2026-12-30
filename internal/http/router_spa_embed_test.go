//go:build embed_frontend

package httpapi

import (
	"bytes"
	"encoding/json"
	"io/fs"
	"net/http"
	"path"
	"path/filepath"
	"strings"
	"testing"

	"jovemail/internal/config"
	"jovemail/internal/frontend"
)

// TestRouterSPABoundariesRealEmbeddedFrontend 在真实 -tags embed_frontend 编译形态下，
// 验证 NewRouter 在磁盘 FrontendDist 不存在时完全挂载真实内嵌 Vite 产物（index.html + /assets/*.js），
// 覆盖标准 SPA 深链回退、真实资产直出、缺失资产 404、未注册 API JSON 404、SEO 与健康检查边界。
func TestRouterSPABoundariesRealEmbeddedFrontend(t *testing.T) {
	embedded, hasEmbedded := frontend.Embedded()
	if !hasEmbedded || embedded == nil {
		t.Fatal("frontend.Embedded() returned false under embed_frontend build tag")
	}

	indexBytes, err := fs.ReadFile(embedded, "index.html")
	if err != nil {
		t.Fatalf("read embedded index.html: %v", err)
	}
	if len(indexBytes) == 0 || !strings.Contains(strings.ToLower(string(indexBytes)), "<html") {
		t.Fatalf("embedded index.html looks invalid (len=%d)", len(indexBytes))
	}

	assetEntries, err := fs.ReadDir(embedded, "assets")
	if err != nil {
		t.Fatalf("read embedded assets dir: %v", err)
	}
	var foundJS string
	for _, entry := range assetEntries {
		if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".js") {
			foundJS = entry.Name()
			break
		}
	}
	if foundJS == "" {
		t.Fatalf("embedded assets dir contains no real .js bundle (entries=%d)", len(assetEntries))
	}
	wantJSBytes, err := fs.ReadFile(embedded, path.Join("assets", foundJS))
	if err != nil {
		t.Fatalf("read embedded assets/%s: %v", foundJS, err)
	}
	if len(wantJSBytes) == 0 {
		t.Fatalf("embedded assets/%s is empty", foundJS)
	}

	// FrontendDist 显式指向不存在目录，证明路由完全经由真实内嵌 FS 提供前端产物。
	h := &Handler{
		DB: billingHTTPTestDB(t),
		Config: config.Config{
			DevMode:        true,
			PublicBaseURL:  "https://mail.example.com",
			FrontendDist:   filepath.Join(t.TempDir(), "missing-dist"),
			MetricsEnabled: true,
		},
	}
	router := NewRouter(h)

	// 1. 关键深链全部返回 200 且响应体与真实内嵌 index.html 字节一致。
	deepLinks := []string{
		"/",
		"/pricing",
		"/docs",
		"/share/abc",
		"/app/dashboard",
		"/app/batch-review/new",
		"/app/batch-review/123",
		"/admin/billing/orders",
		"/admin/dns-providers/42/zones/zone-1/records",
	}
	for _, target := range deepLinks {
		rec := doRequest(router, http.MethodGet, target)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s status = %d, want 200; body: %s", target, rec.Code, rec.Body.String())
		}
		if !bytes.Equal(rec.Body.Bytes(), indexBytes) {
			t.Fatalf("GET %s body len=%d does not match real embedded index.html len=%d", target, rec.Body.Len(), len(indexBytes))
		}
		if rec.Header().Get("X-Content-Type-Options") != "nosniff" {
			t.Fatalf("GET %s missing X-Content-Type-Options=nosniff", target)
		}
	}

	// 2. 真实 /assets/<found>.js 返回 200 非 HTML 且字节匹配；缺失 /assets/nonexistent-t18.js 返回 404 非 SPA HTML。
	assetPath := "/assets/" + foundJS
	assetRec := doRequest(router, http.MethodGet, assetPath)
	if assetRec.Code != http.StatusOK {
		t.Fatalf("GET %s status = %d, want 200", assetPath, assetRec.Code)
	}
	if strings.Contains(strings.ToLower(assetRec.Header().Get("Content-Type")), "text/html") {
		t.Fatalf("GET %s returned text/html Content-Type=%q", assetPath, assetRec.Header().Get("Content-Type"))
	}
	if !bytes.Equal(assetRec.Body.Bytes(), wantJSBytes) {
		t.Fatalf("GET %s body len=%d does not match embedded asset len=%d", assetPath, assetRec.Body.Len(), len(wantJSBytes))
	}

	for _, method := range []string{http.MethodGet, http.MethodPost} {
		missingRec := doRequest(router, method, "/assets/nonexistent-t18.js")
		if missingRec.Code != http.StatusNotFound {
			t.Fatalf("%s /assets/nonexistent-t18.js status = %d, want 404; body=%q", method, missingRec.Code, missingRec.Body.String())
		}
		if strings.Contains(strings.ToLower(missingRec.Header().Get("Content-Type")), "text/html") || bytes.Equal(missingRec.Body.Bytes(), indexBytes) {
			t.Fatalf("%s /assets/nonexistent-t18.js fell back to SPA HTML: content-type=%q", method, missingRec.Header().Get("Content-Type"))
		}
	}

	// 3. 未注册 /api/nonexistent-t18（GET/POST）必须返回 JSON 404，绝不回退 SPA HTML。
	for _, method := range []string{http.MethodGet, http.MethodPost} {
		apiRec := doRequest(router, method, "/api/nonexistent-t18")
		if apiRec.Code != http.StatusNotFound {
			t.Fatalf("%s /api/nonexistent-t18 status = %d, want 404; body=%s", method, apiRec.Code, apiRec.Body.String())
		}
		if bytes.Equal(apiRec.Body.Bytes(), indexBytes) {
			t.Fatalf("%s /api/nonexistent-t18 fell back to embedded SPA index.html", method)
		}
		var payload map[string]any
		if err := json.Unmarshal(apiRec.Body.Bytes(), &payload); err != nil {
			t.Fatalf("%s /api/nonexistent-t18 expected JSON body, got %q: %v", method, apiRec.Body.String(), err)
		}
		if success, ok := payload["success"].(bool); !ok || success {
			t.Fatalf("%s /api/nonexistent-t18 expected success=false envelope, got %v", method, payload)
		}
	}

	// 4. /robots.txt 必须包含 Disallow: /app 与 Disallow: /admin，/api/health 必须返回 200 非 SPA。
	robotsRec := doRequest(router, http.MethodGet, "/robots.txt")
	if robotsRec.Code != http.StatusOK {
		t.Fatalf("GET /robots.txt status = %d, want 200", robotsRec.Code)
	}
	robotsBody := robotsRec.Body.String()
	if bytes.Equal(robotsRec.Body.Bytes(), indexBytes) {
		t.Fatal("GET /robots.txt fell back to embedded SPA index.html")
	}
	for _, wantLine := range []string{"Disallow: /app", "Disallow: /admin"} {
		if !strings.Contains(robotsBody, wantLine) {
			t.Fatalf("robots.txt missing %q:\n%s", wantLine, robotsBody)
		}
	}

	healthRec := doRequest(router, http.MethodGet, "/api/health")
	if healthRec.Code != http.StatusOK || bytes.Equal(healthRec.Body.Bytes(), indexBytes) {
		t.Fatalf("GET /api/health status=%d body=%q, want 200 JSON", healthRec.Code, healthRec.Body.String())
	}
}
