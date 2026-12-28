package httpapi

import (
	"context"
	"encoding/json"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"

	"jovemail/internal/config"
	"jovemail/internal/frontend"
)

func TestRouterSPABoundariesDiskMode(t *testing.T) {
	dist := t.TempDir()
	writeTestFile(t, filepath.Join(dist, "index.html"), "<!doctype html><html><body>disk-spa-index</body></html>")
	writeTestFile(t, filepath.Join(dist, "assets", "main.js"), "console.log('disk-asset');")
	writeTestFile(t, filepath.Join(dist, "brand-logo.svg"), "<svg>disk-logo</svg>")

	router := NewRouter(&Handler{
		DB: billingHTTPTestDB(t),
		Config: config.Config{
			DevMode:        true,
			PublicBaseURL:  "https://mail.example.com",
			FrontendDist:   dist,
			MetricsEnabled: true,
		},
	})

	assertRouterSPABoundaries(t, router, "disk-spa-index", "console.log('disk-asset');", "<svg>disk-logo</svg>")
}

func TestRouterSPABoundariesEmbeddedMode(t *testing.T) {
	embedded := fstest.MapFS{
		"index.html":     &fstest.MapFile{Data: []byte("<!doctype html><html><body>embedded-spa-index</body></html>")},
		"assets":         &fstest.MapFile{Mode: fs.ModeDir},
		"assets/main.js": &fstest.MapFile{Data: []byte("console.log('embedded-asset');")},
		"brand-logo.svg": &fstest.MapFile{Data: []byte("<svg>embedded-logo</svg>")},
	}

	h := &Handler{
		DB: billingHTTPTestDB(t),
		Config: config.Config{
			DevMode:        true,
			PublicBaseURL:  "https://mail.example.com",
			FrontendDist:   filepath.Join(t.TempDir(), "nonexistent-dist"),
			MetricsEnabled: true,
		},
	}
	// 通过完整 NewRouter 构建真实中间件链、API 路由、SEO 与 Metrics，再挂入嵌入式 FS
	router := NewRouter(h)
	if _, hasEmbedded := frontend.Embedded(); hasEmbedded {
		t.Skip("binary built with embed_frontend tag; skipping synthetic fstest embedded mount")
	}
	if !mountFrontendFS(router, embedded) {
		t.Fatal("mountFrontendFS returned false for valid embedded FS")
	}

	assertRouterSPABoundaries(t, router, "embedded-spa-index", "console.log('embedded-asset');", "<svg>embedded-logo</svg>")
}

func assertRouterSPABoundaries(t *testing.T, router http.Handler, wantIndex, wantAsset, wantStatic string) {
	t.Helper()

	// 1. 标准深链必须正确回退 SPA index.html (200) 且携带安全响应头中间件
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
		if !strings.Contains(rec.Body.String(), wantIndex) {
			t.Fatalf("GET %s body = %q, want SPA index %q", target, rec.Body.String(), wantIndex)
		}
		if rec.Header().Get("X-Content-Type-Options") != "nosniff" {
			t.Fatalf("GET %s missing security header X-Content-Type-Options=nosniff", target)
		}
	}

	// 2. 未注册 /api/*（含 GET 与 POST）必须返回 JSON 404，严禁回退 SPA HTML
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/does-not-exist"},
		{http.MethodGet, "/api/admin/unknown-endpoint"},
		{http.MethodGet, "/api/v99/test"},
		{http.MethodPost, "/api/nonexistent"},
	} {
		rec := doRequest(router, tc.method, tc.path)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("%s %s status = %d, want 404; body: %s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), wantIndex) {
			t.Fatalf("%s %s fell back to SPA index HTML", tc.method, tc.path)
		}
		var payload map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
			t.Fatalf("%s %s expected JSON 404 body, got %q: %v", tc.method, tc.path, rec.Body.String(), err)
		}
		if success, ok := payload["success"].(bool); !ok || success {
			t.Fatalf("%s %s expected success=false in JSON envelope, got %v", tc.method, tc.path, payload)
		}
	}

	// 3. 已注册 /api/health 走真实 API 通道而非 SPA
	healthRec := doRequest(router, http.MethodGet, "/api/health")
	if healthRec.Code != http.StatusOK || strings.Contains(healthRec.Body.String(), wantIndex) {
		t.Fatalf("GET /api/health status=%d body=%q", healthRec.Code, healthRec.Body.String())
	}

	// 4. /assets/* 存在资产直出；缺失资产必须返回 404 非 SPA HTML
	assetRec := doRequest(router, http.MethodGet, "/assets/main.js")
	if assetRec.Code != http.StatusOK || !strings.Contains(assetRec.Body.String(), wantAsset) {
		t.Fatalf("GET /assets/main.js status=%d body=%q, want %q", assetRec.Code, assetRec.Body.String(), wantAsset)
	}
	t.Run("missing_asset_not_spa_html", func(t *testing.T) {
		missingAssetRec := doRequest(router, http.MethodGet, "/assets/nonexistent.js")
		if missingAssetRec.Code != http.StatusNotFound {
			t.Fatalf("GET /assets/nonexistent.js status=%d, want 404; body=%q", missingAssetRec.Code, missingAssetRec.Body.String())
		}
		if strings.Contains(missingAssetRec.Body.String(), wantIndex) {
			t.Fatalf("GET /assets/nonexistent.js fell back to SPA index HTML")
		}
	})
	t.Run("missing_asset_post_hits_noroute_404", func(t *testing.T) {
		postAssetRec := doRequest(router, http.MethodPost, "/assets/nonexistent.js")
		if postAssetRec.Code != http.StatusNotFound {
			t.Fatalf("POST /assets/nonexistent.js status=%d, want 404; body=%q", postAssetRec.Code, postAssetRec.Body.String())
		}
		if strings.Contains(postAssetRec.Body.String(), wantIndex) || strings.Contains(strings.ToLower(postAssetRec.Header().Get("Content-Type")), "text/html") {
			t.Fatalf("POST /assets/nonexistent.js fell back to SPA HTML: content-type=%q body=%q", postAssetRec.Header().Get("Content-Type"), postAssetRec.Body.String())
		}
	})

	staticRec := doRequest(router, http.MethodGet, "/brand-logo.svg")
	if staticRec.Code != http.StatusOK || !strings.Contains(staticRec.Body.String(), wantStatic) {
		t.Fatalf("GET /brand-logo.svg status=%d body=%q, want %q", staticRec.Code, staticRec.Body.String(), wantStatic)
	}

	// 5. MetricsEnabled 时 /metrics 必须输出 Prometheus 指标而不被 SPA 接管
	metricsRec := doRequest(router, http.MethodGet, "/metrics")
	if metricsRec.Code != http.StatusOK {
		t.Fatalf("GET /metrics status = %d, want 200; body: %s", metricsRec.Code, metricsRec.Body.String())
	}
	metricsBody := metricsRec.Body.String()
	if strings.Contains(metricsBody, wantIndex) || !strings.Contains(metricsBody, "# HELP") {
		t.Fatalf("GET /metrics did not return Prometheus metrics (got SPA or invalid body): %q", metricsBody[:min(len(metricsBody), 200)])
	}

	// 6. /robots.txt 必须包含 Disallow: /app 与 Disallow: /admin 且不被 SPA 接管
	robotsRec := doRequest(router, http.MethodGet, "/robots.txt")
	if robotsRec.Code != http.StatusOK {
		t.Fatalf("GET /robots.txt status = %d, want 200", robotsRec.Code)
	}
	robotsBody := robotsRec.Body.String()
	if strings.Contains(robotsBody, wantIndex) {
		t.Fatalf("GET /robots.txt fell back to SPA index")
	}
	for _, wantLine := range []string{"Disallow: /app", "Disallow: /admin", "Disallow: /share/", "Disallow: /api/"} {
		if !strings.Contains(robotsBody, wantLine) {
			t.Fatalf("robots.txt missing %q in:\n%s", wantLine, robotsBody)
		}
	}

	// 7. /sitemap.xml 必须返回 XML，不含 /app、/admin、/share 且不被 SPA 接管
	sitemapRec := doRequest(router, http.MethodGet, "/sitemap.xml")
	if sitemapRec.Code != http.StatusOK {
		t.Fatalf("GET /sitemap.xml status = %d, want 200", sitemapRec.Code)
	}
	sitemapBody := sitemapRec.Body.String()
	if strings.Contains(sitemapBody, wantIndex) || !strings.Contains(sitemapBody, "<urlset") {
		t.Fatalf("GET /sitemap.xml expected XML urlset, got: %s", sitemapBody)
	}
	for _, forbidden := range []string{"/app", "/admin", "/share"} {
		if strings.Contains(sitemapBody, forbidden) {
			t.Fatalf("sitemap.xml must not expose private/share path %q:\n%s", forbidden, sitemapBody)
		}
	}

	// 8. 外部支付回调 /api/callbacks/payments/epay 必须命中后端处理链而非 SPA index.html
	callbackRec := doRequest(router, http.MethodGet, "/api/callbacks/payments/epay")
	if strings.Contains(callbackRec.Body.String(), wantIndex) {
		t.Fatalf("GET /api/callbacks/payments/epay fell back to SPA index")
	}
	if callbackRec.Code == http.StatusNotFound {
		t.Fatalf("GET /api/callbacks/payments/epay unexpectedly returned 404: %s", callbackRec.Body.String())
	}
}

// TestRouterSPAAssetsNoRoute404WithoutAssetsDir 在无 assets 子目录的磁盘与嵌入式模式下，
// 真实命中 NoRoute 的 /assets/ 404 分支，验证缺失资产不回退 SPA HTML。
func TestRouterSPAAssetsNoRoute404WithoutAssetsDir(t *testing.T) {
	t.Run("disk_mode_without_assets_dir", func(t *testing.T) {
		dist := t.TempDir()
		writeTestFile(t, filepath.Join(dist, "index.html"), "<!doctype html><html><body>no-assets-disk-index</body></html>")

		router := NewRouter(&Handler{
			DB: billingHTTPTestDB(t),
			Config: config.Config{
				DevMode:       true,
				PublicBaseURL: "https://mail.example.com",
				FrontendDist:  dist,
			},
		})
		if routeRegistered(router, http.MethodGet, "/assets/*filepath") {
			t.Fatal("disk mode without assets dir must not register StaticFS /assets/*filepath")
		}
		assertNoAssetsDirNoRoute404(t, router, "no-assets-disk-index")
	})

	t.Run("embedded_mode_without_assets_dir", func(t *testing.T) {
		embedded := fstest.MapFS{
			"index.html": &fstest.MapFile{Data: []byte("<!doctype html><html><body>no-assets-embedded-index</body></html>")},
		}
		router := NewRouter(&Handler{
			DB: billingHTTPTestDB(t),
			Config: config.Config{
				DevMode:       true,
				PublicBaseURL: "https://mail.example.com",
				FrontendDist:  filepath.Join(t.TempDir(), "nonexistent-dist"),
			},
		})
		if _, hasEmbedded := frontend.Embedded(); hasEmbedded {
			t.Skip("binary built with embed_frontend tag; skipping synthetic fstest embedded mount")
		}
		if !mountFrontendFS(router, embedded) {
			t.Fatal("mountFrontendFS returned false for valid embedded FS without assets dir")
		}
		if routeRegistered(router, http.MethodGet, "/assets/*filepath") {
			t.Fatal("embedded mode without assets dir must not register StaticFS /assets/*filepath")
		}
		assertNoAssetsDirNoRoute404(t, router, "no-assets-embedded-index")
	})
}

func assertNoAssetsDirNoRoute404(t *testing.T, router http.Handler, wantIndex string) {
	t.Helper()

	// 先确认 SPA 首页仍走 NoRoute 返回 200，避免因前端未挂载导致的伪通过。
	indexRec := doRequest(router, http.MethodGet, "/")
	if indexRec.Code != http.StatusOK || !strings.Contains(indexRec.Body.String(), wantIndex) {
		t.Fatalf("GET / status=%d body=%q, want 200 SPA index %q", indexRec.Code, indexRec.Body.String(), wantIndex)
	}

	for _, method := range []string{http.MethodGet, http.MethodPost} {
		rec := doRequest(router, method, "/assets/nonexistent.js")
		if rec.Code != http.StatusNotFound {
			t.Fatalf("%s /assets/nonexistent.js status=%d, want 404; body=%q", method, rec.Code, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), wantIndex) || strings.Contains(strings.ToLower(rec.Header().Get("Content-Type")), "text/html") {
			t.Fatalf("%s /assets/nonexistent.js fell back to SPA HTML: content-type=%q body=%q", method, rec.Header().Get("Content-Type"), rec.Body.String())
		}
	}
}

func doRequest(router http.Handler, method, target string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	req := httptest.NewRequestWithContext(context.Background(), method, target, nil)
	router.ServeHTTP(rec, req)
	return rec
}

func writeTestFile(t *testing.T, fullPath, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(fullPath), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", fullPath, err)
	}
	if err := os.WriteFile(fullPath, []byte(content), 0o600); err != nil {
		t.Fatalf("write %s: %v", fullPath, err)
	}
}
