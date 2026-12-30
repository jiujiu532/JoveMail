package httpapi

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	"jovemail/internal/events"
	"jovemail/internal/jobs"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/ratelimit"
	"jovemail/internal/secret"

	"gorm.io/gorm"
)

// assertNoImportSecretsInDB 逐行检查 remote_import_jobs 与 remote_import_logs（且确认无凭据暂存明细表），
// 确保导入中断前后与重提完成后库内均零明文凭据、零代理密码、零 v1: 密文残留。
func assertNoImportSecretsInDB(t *testing.T, db *gorm.DB, forbidden ...string) {
	t.Helper()
	if db.Migrator().HasTable("remote_import_items") {
		t.Fatal("unexpected remote_import_items table exists; Q60 forbids persisting raw import items/credentials")
	}

	var allJobs []models.RemoteImportJob
	if err := db.Order("id asc").Find(&allJobs).Error; err != nil {
		t.Fatalf("query remote_import_jobs: %v", err)
	}
	var allLogs []models.RemoteImportLog
	if err := db.Order("id asc").Find(&allLogs).Error; err != nil {
		t.Fatalf("query remote_import_logs: %v", err)
	}

	jobsJSON, err := json.Marshal(allJobs)
	if err != nil {
		t.Fatalf("marshal remote_import_jobs: %v", err)
	}
	logsJSON, err := json.Marshal(allLogs)
	if err != nil {
		t.Fatalf("marshal remote_import_logs: %v", err)
	}
	combined := string(jobsJSON) + "\n" + string(logsJSON)

	for _, needle := range forbidden {
		if needle == "" {
			continue
		}
		if strings.Contains(combined, needle) {
			t.Fatalf("import job/log tables leaked forbidden credential token %q", needle)
		}
	}
	if strings.Contains(combined, "v1:") {
		t.Fatalf("import job/log tables unexpectedly contained sealed cipher prefix v1:")
	}
}

// TestT18Q60RemoteImportInterruptAndResubmitZeroSecretDedup 串联 Q60 完整 SQLite 端到端闭环：
// 已有部分自绑连接 + 运行中中断任务 -> CloseInterruptedImports 终结原任务并校验零凭据落库
// -> 原清单经真实 HTTP POST /api/remote-connections/import-jobs（携带 X-Console-Contract）重提
// -> 独立新任务 ID、原记录不被覆盖、已存在项按既有规则跳过、新项正常落库且全程零凭据泄露。
func TestT18Q60RemoteImportInterruptAndResubmitZeroSecretDedup(t *testing.T) {
	db := httpTestDB(t)
	if sqlDB, err := db.DB(); err == nil {
		sqlDB.SetMaxOpenConns(1)
	}
	if err := db.AutoMigrate(
		&models.RemoteImportJob{},
		&models.RemoteImportLog{},
		&models.RemoteConnectionGroup{},
		&models.RemoteConnectionTag{},
		&models.RemoteConnectionTagJoin{},
		&models.SystemMailPlaneSettings{},
	); err != nil {
		t.Fatalf("migrate remote import tables: %v", err)
	}
	quotaSeedPlan(t, db, models.PlanCodeFree, `{"remote_connections":20}`)

	ciph, err := secret.New("t18-q60-sqlite-secret-key-012345")
	if err != nil {
		t.Fatalf("init secret cipher: %v", err)
	}

	owner := createShareTestUser(t, db, "t18-q60-owner@example.test")
	now := time.Now().UTC().Truncate(time.Second)
	crashCreatedAt := now.Add(-5 * time.Minute)

	// 1. 预置重启前已完成创建的 2 条自绑连接（带原备注与原密文，用于校验重提跳过且绝不覆盖）。
	secret1Plain := "t18-q60-refresh-secret-01"
	secret2Plain := "t18-q60-refresh-secret-02"
	secret3Plain := "t18-q60-refresh-secret-03"
	secret4Plain := "t18-q60-refresh-secret-04"
	proxyPassPlain := "t18-q60-proxy-pass-9876"

	cipher1, err := ciph.Seal(secret1Plain)
	if err != nil {
		t.Fatalf("seal secret 1: %v", err)
	}
	cipher2, err := ciph.Seal(secret2Plain)
	if err != nil {
		t.Fatalf("seal secret 2: %v", err)
	}

	existing1 := models.RemoteConnection{
		OwnerID:      owner.ID,
		AccessMode:   models.RemoteAccessModeSelfBound,
		ProviderKind: "microsoft_graph",
		Address:      "q60-already1@outlook.com",
		SecretKind:   "oauth_refresh",
		SecretCipher: cipher1,
		ClientID:     "cid-q60-1",
		Status:       "healthy",
		Note:         "t18-before-crash-note-1",
	}
	existing2 := models.RemoteConnection{
		OwnerID:      owner.ID,
		AccessMode:   models.RemoteAccessModeSelfBound,
		ProviderKind: "microsoft_graph",
		Address:      "q60-already2@outlook.com",
		SecretKind:   "oauth_refresh",
		SecretCipher: cipher2,
		ClientID:     "cid-q60-2",
		Status:       "healthy",
		Note:         "t18-before-crash-note-2",
	}
	if err := db.Create(&existing1).Error; err != nil {
		t.Fatalf("seed existing1: %v", err)
	}
	if err := db.Create(&existing2).Error; err != nil {
		t.Fatalf("seed existing2: %v", err)
	}

	// 2. 写入模拟中断的 running 导入任务（总 4 条，已创建 2 条）及其已知明细日志。
	oldJob := models.RemoteImportJob{
		OwnerID:     owner.ID,
		Family:      models.RemoteFamilyOutlook,
		Status:      "running",
		VerifyLive:  false,
		Total:       4,
		Processed:   2,
		Created:     2,
		Concurrency: 4,
		Revision:    1,
		StartedAt:   &crashCreatedAt,
		CreatedAt:   crashCreatedAt,
		UpdatedAt:   crashCreatedAt,
	}
	if err := db.Create(&oldJob).Error; err != nil {
		t.Fatalf("seed interrupted import job: %v", err)
	}
	oldLogs := []models.RemoteImportLog{
		{
			JobID:        oldJob.ID,
			OwnerID:      owner.ID,
			Line:         1,
			Address:      existing1.Address,
			Status:       "created",
			ConnectionID: &existing1.ID,
			CreatedAt:    crashCreatedAt,
		},
		{
			JobID:        oldJob.ID,
			OwnerID:      owner.ID,
			Line:         2,
			Address:      existing2.Address,
			Status:       "created",
			ConnectionID: &existing2.ID,
			CreatedAt:    crashCreatedAt,
		},
	}
	if err := db.Create(&oldLogs).Error; err != nil {
		t.Fatalf("seed old import logs: %v", err)
	}

	h := &Handler{
		Config: config.Config{
			DevMode:       false,
			PublicBaseURL: "https://mail.example.test",
			SessionSecret: "t18-q60-session-secret",
			FrontendDist:  t.TempDir(),
		},
		DB:          db,
		APIKeys:     auth.APIKeyService{DB: db},
		Sessions:    auth.NewSessionService("t18-q60-session-secret", db),
		Secrets:     ciph,
		Hub:         events.NewHub(),
		RateLimiter: ratelimit.New(),
	}
	h.SetCalendar(localday.SystemLocal())
	router := NewRouter(h)

	tok, err := h.Sessions.Create(owner.ID, owner.Role, time.Hour)
	if err != nil {
		t.Fatalf("create owner session: %v", err)
	}
	hdrs := map[string]string{
		"Cookie":              "jovemail_session=" + tok,
		"Sec-Fetch-Site":      "same-origin",
		ConsoleContractHeader: ConsoleContractVersion,
	}

	resubmitPayload := map[string]any{
		"family":      models.RemoteFamilyOutlook,
		"verify_live": false,
		"note":        "t18-resubmit-note",
		"concurrency": 2,
		"connections": []map[string]any{
			{
				"line":          1,
				"provider_kind": "microsoft_graph",
				"address":       "q60-already1@outlook.com",
				"secret":        secret1Plain,
				"client_id":     "cid-q60-1",
				"proxy_url":     "http://u1:" + proxyPassPlain + "@proxy.example:8080",
			},
			{
				"line":          2,
				"provider_kind": "microsoft_graph",
				"address":       "q60-already2@outlook.com",
				"secret":        secret2Plain,
				"client_id":     "cid-q60-2",
				"proxy_url":     "http://u2:" + proxyPassPlain + "@proxy.example:8080",
			},
			{
				"line":          3,
				"provider_kind": "microsoft_graph",
				"address":       "q60-fresh3@outlook.com",
				"secret":        secret3Plain,
				"client_id":     "cid-q60-3",
				"proxy_url":     "http://u3:" + proxyPassPlain + "@proxy.example:8080",
			},
			{
				"line":          4,
				"provider_kind": "microsoft_graph",
				"address":       "q60-fresh4@outlook.com",
				"secret":        secret4Plain,
				"client_id":     "cid-q60-4",
				"proxy_url":     "http://u4:" + proxyPassPlain + "@proxy.example:8080",
			},
		},
	}

	// 启动收尾前，同用户并发锁拦截重复提交（409）。
	blockedRes := perform(router, http.MethodPost, "/api/remote-connections/import-jobs", resubmitPayload, hdrs)
	if blockedRes.Code != http.StatusConflict {
		t.Fatalf("resubmit before CloseInterruptedImports = %d, want 409: %s", blockedRes.Code, blockedRes.Body.String())
	}

	// 3. 调用真实启动恢复函数 jobs.CloseInterruptedImports 终结原中断任务。
	if err := jobs.CloseInterruptedImports(db, now); err != nil {
		t.Fatalf("CloseInterruptedImports failed: %v", err)
	}

	var closedOld models.RemoteImportJob
	if err := db.First(&closedOld, oldJob.ID).Error; err != nil {
		t.Fatalf("reload closed old import job: %v", err)
	}
	if closedOld.Status != "failed" || closedOld.ReasonCode != jobs.ReasonCodeInterruptedByRestart ||
		closedOld.FinishedAt == nil || closedOld.Processed != 2 || closedOld.Created != 2 || closedOld.Revision != 2 {
		t.Fatalf("unexpected closed old import job: %+v", closedOld)
	}
	assertNoImportSecretsInDB(t, db, secret1Plain, secret2Plain, secret3Plain, secret4Plain, proxyPassPlain, cipher1, cipher2)

	// 4. 使用完全相同的原清单通过真实 HTTP 接口重新提交导入。
	resubmitRes := perform(router, http.MethodPost, "/api/remote-connections/import-jobs", resubmitPayload, hdrs)
	if resubmitRes.Code != http.StatusCreated {
		t.Fatalf("resubmit after CloseInterruptedImports = %d, want 201: %s", resubmitRes.Code, resubmitRes.Body.String())
	}
	for _, forbidden := range []string{secret1Plain, secret2Plain, secret3Plain, secret4Plain, proxyPassPlain} {
		if strings.Contains(resubmitRes.Body.String(), forbidden) {
			t.Fatalf("resubmit HTTP response leaked secret %q", forbidden)
		}
	}
	newJob := decodeImportJob(t, resubmitRes.Body.Bytes())
	if newJob.ID == 0 || newJob.ID == oldJob.ID {
		t.Fatalf("expected independent new job ID != %d, got %d", oldJob.ID, newJob.ID)
	}

	doneNew := waitImportJobTerminal(t, db, newJob.ID)
	if doneNew.Status != "completed" || doneNew.Total != 4 || doneNew.Processed != 4 ||
		doneNew.Skipped != 2 || doneNew.Created != 2 || doneNew.Failed != 0 || doneNew.FinishedAt == nil {
		t.Fatalf("unexpected resubmitted import job terminal state: %+v", doneNew)
	}

	// 5. 原中断任务记录必须完好保留且未被覆盖。
	var preservedOld models.RemoteImportJob
	if err := db.First(&preservedOld, oldJob.ID).Error; err != nil {
		t.Fatalf("reload preserved old job: %v", err)
	}
	if preservedOld.Status != "failed" || preservedOld.ReasonCode != jobs.ReasonCodeInterruptedByRestart ||
		preservedOld.Processed != 2 || preservedOld.Created != 2 || preservedOld.FinishedAt == nil {
		t.Fatalf("old interrupted import job was mutated: %+v", preservedOld)
	}

	// 6. 校验已存在连接未被覆盖、新连接已加密落库且总量精确为 4。
	var conns []models.RemoteConnection
	if err := db.Where("owner_id = ?", owner.ID).Order("address asc").Find(&conns).Error; err != nil {
		t.Fatalf("list owner remote connections: %v", err)
	}
	if len(conns) != 4 {
		t.Fatalf("owner remote connections count = %d, want 4", len(conns))
	}
	byAddr := make(map[string]models.RemoteConnection, len(conns))
	for _, conn := range conns {
		byAddr[conn.Address] = conn
	}
	if byAddr["q60-already1@outlook.com"].Note != "t18-before-crash-note-1" || byAddr["q60-already1@outlook.com"].SecretCipher != cipher1 {
		t.Fatalf("existing1 mutated by resubmit: %+v", byAddr["q60-already1@outlook.com"])
	}
	if byAddr["q60-already2@outlook.com"].Note != "t18-before-crash-note-2" || byAddr["q60-already2@outlook.com"].SecretCipher != cipher2 {
		t.Fatalf("existing2 mutated by resubmit: %+v", byAddr["q60-already2@outlook.com"])
	}
	for _, freshAddr := range []string{"q60-fresh3@outlook.com", "q60-fresh4@outlook.com"} {
		conn, exists := byAddr[freshAddr]
		if !exists {
			t.Fatalf("missing newly imported connection %s", freshAddr)
		}
		if !strings.HasPrefix(conn.SecretCipher, "v1:") || !strings.HasPrefix(conn.ProxyURLCipher, "v1:") {
			t.Fatalf("fresh connection %s not sealed with v1 cipher: secret=%q proxy=%q", freshAddr, conn.SecretCipher, conn.ProxyURLCipher)
		}
		if strings.Contains(conn.SecretCipher, "t18-q60-refresh-secret") || strings.Contains(conn.ProxyURLCipher, proxyPassPlain) {
			t.Fatalf("fresh connection %s stored plaintext secret/proxy", freshAddr)
		}
	}

	// 7. 通过真实 HTTP 查询新任务明细日志并再次全库校验零凭据落库。
	logsRes := perform(router, http.MethodGet, fmt.Sprintf("/api/remote-connections/import-logs?family=outlook&job_id=%d", newJob.ID), nil, hdrs)
	if logsRes.Code != http.StatusOK {
		t.Fatalf("GET import-logs = %d: %s", logsRes.Code, logsRes.Body.String())
	}
	logs := decodeImportLogs(t, logsRes.Body.Bytes())
	if len(logs) != 4 {
		t.Fatalf("new job logs len = %d, want 4", len(logs))
	}
	statusByAddr := make(map[string]string, len(logs))
	for _, row := range logs {
		statusByAddr[row.Address] = row.Status
	}
	if statusByAddr["q60-already1@outlook.com"] != "skipped" || statusByAddr["q60-already2@outlook.com"] != "skipped" ||
		statusByAddr["q60-fresh3@outlook.com"] != "created" || statusByAddr["q60-fresh4@outlook.com"] != "created" {
		t.Fatalf("unexpected resubmit log statuses: %+v", statusByAddr)
	}

	assertNoImportSecretsInDB(
		t,
		db,
		secret1Plain,
		secret2Plain,
		secret3Plain,
		secret4Plain,
		proxyPassPlain,
		cipher1,
		cipher2,
		byAddr["q60-fresh3@outlook.com"].SecretCipher,
		byAddr["q60-fresh4@outlook.com"].SecretCipher,
		byAddr["q60-fresh3@outlook.com"].ProxyURLCipher,
		byAddr["q60-fresh4@outlook.com"].ProxyURLCipher,
	)
}

// TestT18StandaloneStaticHostingAndReverseProxyContract 验证独立静态托管 + 反向代理部署形态：
// 1. 深链 /app/dashboard、/admin/billing/orders 刷新回退静态站点 index.html；
// 2. 缺失静态资源 /assets/missing.js 返回 404 非 HTML，已有资源直出；
// 3. 未注册 /api/nonexistent 与 /robots.txt、/sitemap.xml 反代到真实 Go 后端并返回后端 JSON 404 / SEO；
// 4. 经反代发起同源会话写：正确 X-Console-Contract 成功，错版/缺头返回 409 CLIENT_VERSION_MISMATCH 且零副作用，跨源返回 403。
func TestT18StandaloneStaticHostingAndReverseProxyContract(t *testing.T) {
	// 先预占反代监听端口，使后端 Handler 在构造前即可获得确定 PublicBaseURL（零并发读写竞态）。
	var lc net.ListenConfig
	proxyLn, err := lc.Listen(t.Context(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen proxy port: %v", err)
	}
	t.Cleanup(func() { _ = proxyLn.Close() })
	proxyOrigin := "http://" + proxyLn.Addr().String()

	db := httpTestDB(t)
	owner := createShareTestUser(t, db, "t18-proxy-owner@example.test")
	if err := db.Model(&owner).Update("nickname", "BeforeProxyNick").Error; err != nil {
		t.Fatalf("set initial nickname: %v", err)
	}

	// 后端刻意不挂载前端目录，证明全部静态文件均由前方独立托管服务提供。
	h := &Handler{
		Config: config.Config{
			DevMode:       false,
			PublicBaseURL: proxyOrigin,
			SessionSecret: "t18-proxy-session-secret",
			FrontendDist:  filepath.Join(t.TempDir(), "backend-without-frontend"),
		},
		DB:          db,
		APIKeys:     auth.APIKeyService{DB: db},
		Sessions:    auth.NewSessionService("t18-proxy-session-secret", db),
		Hub:         events.NewHub(),
		RateLimiter: ratelimit.New(),
	}
	h.SetCalendar(localday.SystemLocal())

	backendSrv := httptest.NewServer(NewRouter(h))
	defer backendSrv.Close()

	backendURL, err := url.Parse(backendSrv.URL)
	if err != nil {
		t.Fatalf("parse backend url: %v", err)
	}
	reverseProxy := httputil.NewSingleHostReverseProxy(backendURL)

	staticDir := t.TempDir()
	const standaloneIndex = "<!doctype html><html><body>standalone-t18-spa-index</body></html>"
	const standaloneAsset = "console.log('standalone-t18-asset');"
	writeTestFile(t, filepath.Join(staticDir, "index.html"), standaloneIndex)
	writeTestFile(t, filepath.Join(staticDir, "assets", "app-t18.js"), standaloneAsset)

	proxyHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reqPath := r.URL.Path
		if reqPath == "/api" || strings.HasPrefix(reqPath, "/api/") || reqPath == "/robots.txt" || reqPath == "/sitemap.xml" {
			reverseProxy.ServeHTTP(w, r)
			return
		}
		if strings.HasPrefix(reqPath, "/assets/") {
			cleanAsset := path.Clean(strings.TrimPrefix(reqPath, "/assets/"))
			if cleanAsset == "." || strings.HasPrefix(cleanAsset, "..") {
				http.NotFound(w, r)
				return
			}
			fullPath := filepath.Join(staticDir, "assets", filepath.FromSlash(cleanAsset))
			info, statErr := os.Stat(fullPath)
			if statErr != nil || info.IsDir() {
				w.Header().Set("Content-Type", "text/plain; charset=utf-8")
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte("asset not found"))
				return
			}
			http.ServeFile(w, r, fullPath)
			return
		}
		cleanRel := path.Clean(strings.TrimPrefix(reqPath, "/"))
		if cleanRel != "." && !strings.HasPrefix(cleanRel, "..") {
			candidate := filepath.Join(staticDir, filepath.FromSlash(cleanRel))
			if info, statErr := os.Stat(candidate); statErr == nil && !info.IsDir() {
				http.ServeFile(w, r, candidate)
				return
			}
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		http.ServeFile(w, r, filepath.Join(staticDir, "index.html"))
	})

	proxySrv := httptest.NewUnstartedServer(proxyHandler)
	_ = proxySrv.Listener.Close()
	proxySrv.Listener = proxyLn
	proxySrv.Start()
	defer proxySrv.Close()

	client := proxySrv.Client()
	doProxyReq := func(method, reqPath string, body any, headers map[string]string) (int, http.Header, []byte) {
		t.Helper()
		var reader io.Reader
		if body != nil {
			raw, mErr := json.Marshal(body)
			if mErr != nil {
				t.Fatalf("marshal request body: %v", mErr)
			}
			reader = bytes.NewReader(raw)
		}
		req, reqErr := http.NewRequestWithContext(t.Context(), method, proxySrv.URL+reqPath, reader)
		if reqErr != nil {
			t.Fatalf("new request %s %s: %v", method, reqPath, reqErr)
		}
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		resp, doErr := client.Do(req)
		if doErr != nil {
			t.Fatalf("execute %s %s: %v", method, reqPath, doErr)
		}
		defer resp.Body.Close()
		respBytes, readErr := io.ReadAll(resp.Body)
		if readErr != nil {
			t.Fatalf("read response %s %s: %v", method, reqPath, readErr)
		}
		return resp.StatusCode, resp.Header.Clone(), respBytes
	}

	// 1. 深链刷新返回静态托管 SPA index.html，真实静态资产直出。
	for _, deepLink := range []string{"/app/dashboard", "/admin/billing/orders"} {
		code, _, body := doProxyReq(http.MethodGet, deepLink, nil, nil)
		if code != http.StatusOK || !strings.Contains(string(body), "standalone-t18-spa-index") {
			t.Fatalf("GET %s via proxy = %d body=%q, want 200 SPA index", deepLink, code, string(body))
		}
	}
	assetCode, assetHdr, assetBody := doProxyReq(http.MethodGet, "/assets/app-t18.js", nil, nil)
	if assetCode != http.StatusOK || !strings.Contains(string(assetBody), standaloneAsset) ||
		strings.Contains(strings.ToLower(assetHdr.Get("Content-Type")), "text/html") {
		t.Fatalf("GET /assets/app-t18.js = %d ct=%q body=%q", assetCode, assetHdr.Get("Content-Type"), string(assetBody))
	}

	// 2. 缺失 /assets/missing.js 返回 404 非 HTML。
	missCode, missHdr, missBody := doProxyReq(http.MethodGet, "/assets/missing.js", nil, nil)
	if missCode != http.StatusNotFound || strings.Contains(string(missBody), "standalone-t18-spa-index") ||
		strings.Contains(strings.ToLower(missHdr.Get("Content-Type")), "text/html") {
		t.Fatalf("GET /assets/missing.js = %d ct=%q body=%q, want 404 non-HTML", missCode, missHdr.Get("Content-Type"), string(missBody))
	}

	// 3. 未注册 /api/nonexistent 由后端返回 JSON 404；/robots.txt 与 /sitemap.xml 由后端直出。
	for _, method := range []string{http.MethodGet, http.MethodPost} {
		apiCode, _, apiBody := doProxyReq(method, "/api/nonexistent", nil, nil)
		if apiCode != http.StatusNotFound || strings.Contains(string(apiBody), "standalone-t18-spa-index") {
			t.Fatalf("%s /api/nonexistent via proxy = %d body=%q, want backend JSON 404", method, apiCode, string(apiBody))
		}
		var env map[string]any
		if err := json.Unmarshal(apiBody, &env); err != nil {
			t.Fatalf("%s /api/nonexistent expected JSON body, got %q: %v", method, string(apiBody), err)
		}
		if success, ok := env["success"].(bool); !ok || success {
			t.Fatalf("%s /api/nonexistent expected success=false, got %v", method, env)
		}
	}
	robotsCode, _, robotsBody := doProxyReq(http.MethodGet, "/robots.txt", nil, nil)
	if robotsCode != http.StatusOK || !strings.Contains(string(robotsBody), "Disallow: /app") || !strings.Contains(string(robotsBody), "Disallow: /admin") {
		t.Fatalf("GET /robots.txt via proxy = %d body=%q", robotsCode, string(robotsBody))
	}
	sitemapCode, _, sitemapBody := doProxyReq(http.MethodGet, "/sitemap.xml", nil, nil)
	if sitemapCode != http.StatusOK || !strings.Contains(string(sitemapBody), "<urlset") ||
		strings.Contains(string(sitemapBody), "/app") || strings.Contains(string(sitemapBody), "/admin") {
		t.Fatalf("GET /sitemap.xml via proxy = %d body=%q", sitemapCode, string(sitemapBody))
	}

	// 4. 经反代发起会话写操作：校验同源策略与 X-Console-Contract 版本握手（错版/缺头 409 零副作用，正确头 200 成功）。
	sessionTok, err := h.Sessions.Create(owner.ID, owner.Role, time.Hour)
	if err != nil {
		t.Fatalf("create session token: %v", err)
	}
	cookieVal := "jovemail_session=" + sessionTok

	for name, hdrs := range map[string]map[string]string{
		"wrong_contract": {
			"Cookie":              cookieVal,
			"Origin":              proxyOrigin,
			ConsoleContractHeader: "2025.0",
		},
		"missing_contract": {
			"Cookie": cookieVal,
			"Origin": proxyOrigin,
		},
	} {
		code, _, body := doProxyReq(http.MethodPatch, "/api/user/profile", map[string]any{
			"nickname": "BlockedByContract",
		}, hdrs)
		if code != http.StatusConflict {
			t.Fatalf("%s PATCH /api/user/profile via proxy = %d, want 409: %s", name, code, string(body))
		}
		var env envelope
		if err := json.Unmarshal(body, &env); err != nil || env.Code != ErrorCodeClientVersionMismatch {
			t.Fatalf("%s expected code %s, got %s", name, ErrorCodeClientVersionMismatch, string(body))
		}
	}

	// 跨源 Origin 即使带正确 X-Console-Contract 也必须被同源保护拦截（403）且零副作用。
	crossCode, _, crossBody := doProxyReq(http.MethodPatch, "/api/user/profile", map[string]any{
		"nickname": "CrossOriginBlocked",
	}, map[string]string{
		"Cookie":              cookieVal,
		"Origin":              "https://evil.example",
		ConsoleContractHeader: ConsoleContractVersion,
	})
	if crossCode != http.StatusForbidden {
		t.Fatalf("cross-origin PATCH /api/user/profile via proxy = %d, want 403: %s", crossCode, string(crossBody))
	}

	var checkBefore models.User
	if err := db.First(&checkBefore, owner.ID).Error; err != nil {
		t.Fatalf("reload owner before valid write: %v", err)
	}
	if checkBefore.Nickname != "BeforeProxyNick" {
		t.Fatalf("rejected proxy writes mutated nickname to %q, want BeforeProxyNick", checkBefore.Nickname)
	}
	var auditBefore int64
	if err := db.Model(&models.AuditLog{}).Where("action = ?", "user.profile.patch").Count(&auditBefore).Error; err != nil {
		t.Fatalf("count profile audits: %v", err)
	}
	if auditBefore != 0 {
		t.Fatalf("rejected proxy writes produced %d audit rows", auditBefore)
	}

	// 携带正确 X-Console-Contract 与同源 Origin 发起写入 -> 200 成功落库。
	okCode, _, okBody := doProxyReq(http.MethodPatch, "/api/user/profile", map[string]any{
		"nickname": "ProxyUpdatedNick",
	}, map[string]string{
		"Cookie":              cookieVal,
		"Origin":              proxyOrigin,
		ConsoleContractHeader: ConsoleContractVersion,
	})
	if okCode != http.StatusOK {
		t.Fatalf("valid PATCH /api/user/profile via proxy = %d, want 200: %s", okCode, string(okBody))
	}
	var checkAfter models.User
	if err := db.First(&checkAfter, owner.ID).Error; err != nil {
		t.Fatalf("reload owner after valid write: %v", err)
	}
	if checkAfter.Nickname != "ProxyUpdatedNick" {
		t.Fatalf("nickname after valid proxy write = %q, want ProxyUpdatedNick", checkAfter.Nickname)
	}
}
