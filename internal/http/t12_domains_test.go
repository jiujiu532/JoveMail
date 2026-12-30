package httpapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"gorm.io/gorm"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	"jovemail/internal/dnsprovider"
	"jovemail/internal/domainpool"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/ratelimit"
	"jovemail/internal/sitecal"
)

// TestT12AdminDomainDatasetsQueryScope 验证 A05/A06/A07 列表 T06 查询协议：
// 50/200/500 分页、A06 拒绝时间参数 400、A05/A07 时间区间、LIKE 转义与跨页 summary 真实零值。
func TestT12AdminDomainDatasetsQueryScope(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	router := testRouter(t, db)
	headers := adminLoginHeaders(t, router)

	ownerA := createShareTestUser(t, db, "pool_100%_alpha@example.test")
	ownerB := createShareTestUser(t, db, "pool-beta@example.test")

	t1 := time.Date(2026, 6, 1, 10, 0, 0, 0, time.UTC)
	t2 := time.Date(2026, 6, 2, 10, 0, 0, 0, time.UTC)
	t3 := time.Date(2026, 6, 3, 10, 0, 0, 0, time.UTC)

	d1 := models.Domain{
		Domain:           "site-alpha.com",
		Mode:             models.DomainModePublic,
		OwnerID:          &ownerA.ID,
		Active:           true,
		MXVerified:       true,
		WildcardEnabled:  true,
		LastHealthStatus: "healthy",
		LastMXCheckAt:    &t3,
		PoolMembership:   models.PoolMembershipIn,
		PoolOrigin:       models.PoolOriginSite,
		DonatedAt:        &t1,
	}
	d2 := models.Domain{
		Domain:           "donor-beta.com",
		Mode:             models.DomainModePublic,
		OwnerID:          &ownerB.ID,
		Active:           true,
		MXVerified:       false,
		LastHealthStatus: "unhealthy",
		LastMXCheckAt:    &t2,
		PoolMembership:   models.PoolMembershipSuspended,
		PoolOrigin:       models.PoolOriginUser,
		DonatedAt:        &t2,
	}
	for _, d := range []*models.Domain{&d1, &d2} {
		if err := db.Create(d).Error; err != nil {
			t.Fatal(err)
		}
	}

	// A05: 越界 per_page=501 返回 400；合法 per_page=500 + LIKE 通配符转义搜 100% 精确命中 ownerA；summary 固定键真零值。
	if rec := perform(router, http.MethodGet, "/api/admin/site-domains?per_page=501", nil, headers); rec.Code != http.StatusBadRequest {
		t.Fatalf("site-domains per_page=501 = %d, want 400", rec.Code)
	}
	q := url.QueryEscape("100%")
	recA05 := perform(router, http.MethodGet, "/api/admin/site-domains?per_page=500&q="+q, nil, headers)
	if recA05.Code != http.StatusOK {
		t.Fatalf("site-domains q=100%% = %d: %s", recA05.Code, recA05.Body.String())
	}
	var respA05 struct {
		Data struct {
			Items   []adminSiteDomainItem `json:"items"`
			Total   int64                 `json:"total"`
			Summary map[string]int64      `json:"summary"`
		} `json:"data"`
	}
	if err := json.Unmarshal(recA05.Body.Bytes(), &respA05); err != nil {
		t.Fatal(err)
	}
	if respA05.Data.Total != 1 || len(respA05.Data.Items) != 1 || respA05.Data.Items[0].Domain != "site-alpha.com" {
		t.Fatalf("site-domains LIKE escape mismatch: %+v", respA05.Data)
	}
	if respA05.Data.Summary["total"] != 1 || respA05.Data.Summary["in_pool"] != 1 || respA05.Data.Summary["suspended"] != 0 || respA05.Data.Summary["user_origin"] != 0 {
		t.Fatalf("site-domains summary zero values mismatch: %+v", respA05.Data.Summary)
	}
	// A05: 按用户精确正整数 ID + 时间范围 [t2, t3) 仅命中 d2。
	recA05Time := perform(
		router,
		http.MethodGet,
		fmt.Sprintf("/api/admin/site-domains?q=%d&created_from=%s&created_before=%s", ownerB.ID, url.QueryEscape(t2.Format(time.RFC3339)), url.QueryEscape(t3.Format(time.RFC3339))),
		nil,
		headers,
	)
	if recA05Time.Code != http.StatusOK || !strings.Contains(recA05Time.Body.String(), "donor-beta.com") || strings.Contains(recA05Time.Body.String(), "site-alpha.com") {
		t.Fatalf("site-domains userID + time range = %d: %s", recA05Time.Code, recA05Time.Body.String())
	}

	// A06: 严禁接受创建时间范围参数（created_from/created_before 一律 400）。
	for _, bad := range []string{
		"/api/admin/domain-health?created_from=2026-06-01T00:00:00Z",
		"/api/admin/domain-health?created_before=2026-06-02T00:00:00Z",
		"/api/admin/domain-health?per_page=501",
	} {
		if rec := perform(router, http.MethodGet, bad, nil, headers); rec.Code != http.StatusBadRequest {
			t.Fatalf("domain-health %s = %d, want 400: %s", bad, rec.Code, rec.Body.String())
		}
	}
	recA06 := perform(router, http.MethodGet, "/api/admin/domain-health?per_page=200&sort=domain&direction=asc", nil, headers)
	if recA06.Code != http.StatusOK {
		t.Fatalf("domain-health = %d: %s", recA06.Code, recA06.Body.String())
	}
	var respA06 struct {
		Data struct {
			Items   []adminDomainHealthItem `json:"items"`
			Total   int64                   `json:"total"`
			Summary map[string]int64        `json:"summary"`
		} `json:"data"`
	}
	if err := json.Unmarshal(recA06.Body.Bytes(), &respA06); err != nil {
		t.Fatal(err)
	}
	if respA06.Data.Total < 2 || respA06.Data.Summary["total"] != respA06.Data.Total {
		t.Fatalf("domain-health summary mismatch: total=%d summary=%+v", respA06.Data.Total, respA06.Data.Summary)
	}

	// A07: 巡检记录支持 started_at 时间区间、status/trigger 筛选、summary 与 runs+items 兼容。
	run1 := models.DomainCheckRun{Trigger: "manual", Status: "success", Total: 2, Checked: 2, Passed: 2, Failed: 0, StartedAt: t1}
	run2 := models.DomainCheckRun{Trigger: "schedule", Status: "failed", Total: 2, Checked: 1, Passed: 0, Failed: 1, StartedAt: t2, ErrorMessage: "domain check interrupted by service restart"}
	for _, r := range []*models.DomainCheckRun{&run1, &run2} {
		if err := db.Create(r).Error; err != nil {
			t.Fatal(err)
		}
	}
	recA07 := perform(
		router,
		http.MethodGet,
		fmt.Sprintf("/api/admin/domain-check-runs?per_page=50&status=failed&trigger=schedule&created_from=%s&created_before=%s", url.QueryEscape(t2.Format(time.RFC3339)), url.QueryEscape(t3.Format(time.RFC3339))),
		nil,
		headers,
	)
	if recA07.Code != http.StatusOK {
		t.Fatalf("domain-check-runs = %d: %s", recA07.Code, recA07.Body.String())
	}
	var respA07 struct {
		Data struct {
			Runs    []models.DomainCheckRun `json:"runs"`
			Items   []models.DomainCheckRun `json:"items"`
			Total   int64                   `json:"total"`
			Summary map[string]int64        `json:"summary"`
		} `json:"data"`
	}
	if err := json.Unmarshal(recA07.Body.Bytes(), &respA07); err != nil {
		t.Fatal(err)
	}
	if respA07.Data.Total != 1 || len(respA07.Data.Runs) != 1 || len(respA07.Data.Items) != 1 || respA07.Data.Runs[0].ID != run2.ID {
		t.Fatalf("domain-check-runs payload mismatch: %+v", respA07.Data)
	}
	if respA07.Data.Summary["failed"] != 1 || respA07.Data.Summary["success"] != 0 || respA07.Data.Summary["schedule"] != 1 || respA07.Data.Summary["manual"] != 0 {
		t.Fatalf("domain-check-runs summary mismatch: %+v", respA07.Data.Summary)
	}
}

// TestT12DNSProviderDetailHistoryAndApplyGuardrails 覆盖 T12.1 DNS 服务商全部安全与状态机门禁：
// GET /api/dns-providers/:id 归属隔离、只读历史分页无令牌泄露、旧预览 superseded、
// 失败记录与已应用记录禁重试（409）、删除确认门槛、以及并发 apply 原子抢占仅执行 1 次外部写。
func TestT12DNSProviderDetailHistoryAndApplyGuardrails(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	adminA := models.User{Email: "t12-dns-a@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminDNS}, Enabled: true, EmailVerified: true}
	adminB := models.User{Email: "t12-dns-b@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminDNS}, Enabled: true, EmailVerified: true}
	if err := db.Create(&adminA).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&adminB).Error; err != nil {
		t.Fatal(err)
	}
	accA := models.DNSProviderAccount{
		OwnerID:      &adminA.ID,
		Provider:     "cloudflare",
		DisplayName:  "CF Main",
		SecretCipher: "enc:" + dnsprovider.EncodeCloudflareToken("cf_secret_token_never_leak"),
		Enabled:      true,
	}
	if err := db.Create(&accA).Error; err != nil {
		t.Fatal(err)
	}

	h := &Handler{
		Config:      config.Config{DevMode: true, SessionSecret: "t12-dns-test-secret-0123456789", FrontendDist: t.TempDir()},
		DB:          db,
		APIKeys:     auth.APIKeyService{DB: db},
		Sessions:    auth.NewSessionService("t12-dns-test-secret-0123456789", db),
		RateLimiter: ratelimit.New(),
	}
	h.SetCalendar(localday.MustParseTimezone("UTC"))
	router := NewRouter(h)
	loginA := perform(router, http.MethodPost, "/api/auth/login", map[string]any{"email": adminA.Email, "password": "password123"}, nil)
	loginB := perform(router, http.MethodPost, "/api/auth/login", map[string]any{"email": adminB.Email, "password": "password123"}, nil)
	headersA := sessionHeaders(loginA)
	headersB := sessionHeaders(loginB)

	// 1. GET /api/dns-providers/:id 本人返回安全元数据（不含密钥），他人返回 404。
	ownDetail := perform(router, http.MethodGet, "/api/dns-providers/"+uintPath(accA.ID), nil, headersA)
	if ownDetail.Code != http.StatusOK || !strings.Contains(ownDetail.Body.String(), "CF Main") || strings.Contains(ownDetail.Body.String(), "cf_secret_token_never_leak") {
		t.Fatalf("own dns provider detail = %d: %s", ownDetail.Code, ownDetail.Body.String())
	}
	foreignDetail := perform(router, http.MethodGet, "/api/dns-providers/"+uintPath(accA.ID), nil, headersB)
	if foreignDetail.Code != http.StatusNotFound {
		t.Fatalf("foreign dns provider detail = %d, want 404", foreignDetail.Code)
	}

	zoneID := strings.Repeat("b", 32)
	recordsPath := "/client/v4/zones/" + zoneID + "/dns_records"
	const liveRecords = `{"success":true,"result":[{"id":"mx1","type":"MX","name":"dns-t12.test","content":"old.dns-t12.test","ttl":300,"priority":10},{"id":"mx2","type":"MX","name":"dns-t12.test","content":"backup.dns-t12.test","ttl":300,"priority":20}]}`

	var failWrites atomic.Bool
	var writeCount atomic.Int32
	writeGate := make(chan struct{})
	writeEntered := make(chan struct{}, 2)
	var gateEnabled atomic.Bool

	origTransport := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = origTransport })
	http.DefaultTransport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.Body != nil {
			defer r.Body.Close()
		}
		if r.Method == http.MethodGet && r.URL.Path == recordsPath {
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(liveRecords))}, nil
		}
		if r.URL.Host == "api.cloudflare.com" && strings.HasPrefix(r.URL.Path, recordsPath) {
			if gateEnabled.Load() {
				writeEntered <- struct{}{}
				<-writeGate
			}
			writeCount.Add(1)
			if failWrites.Load() {
				return &http.Response{StatusCode: http.StatusInternalServerError, Body: io.NopCloser(strings.NewReader(`{"success":false,"errors":[{"message":"Authorization bearer cf_secret_token_never_leak rejected"}]}`))}, nil
			}
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"success":true}`))}, nil
		}
		return nil, fmt.Errorf("unexpected outbound call %s %s", r.Method, r.URL.String())
	})

	previewOnce := func(target string, replaceMX bool) (uint, string) {
		t.Helper()
		rec := perform(router, http.MethodPost, "/api/dns-providers/"+uintPath(accA.ID)+"/change-sets", map[string]any{
			"zone_name":  "dns-t12.test",
			"zone_id":    zoneID,
			"replace_mx": replaceMX,
			"desired":    []dnsDesiredRecord{{Type: "MX", Name: "@", Content: target, Priority: 10, TTL: 600}},
		}, headersA)
		if rec.Code != http.StatusCreated {
			t.Fatalf("preview = %d: %s", rec.Code, rec.Body.String())
		}
		var out struct {
			Data struct {
				ChangeSet    models.DNSChangeSet `json:"change_set"`
				ConfirmToken string              `json:"confirm_token"`
			} `json:"data"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		if out.Data.ConfirmToken == "" {
			t.Fatalf("missing confirm_token in preview response: %s", rec.Body.String())
		}
		return out.Data.ChangeSet.ID, out.Data.ConfirmToken
	}

	// 2. 同区域再次预览将旧 previewed 自动置 superseded，旧记录应用必返 409。
	cs1, tok1 := previewOnce("mail1.dns-t12.test", false)
	cs2, tok2 := previewOnce("mail2.dns-t12.test", true) // 包含 delete old.dns-t12.test

	supersededApply := perform(router, http.MethodPost, "/api/dns-change-sets/"+uintPath(cs1)+"/apply", map[string]any{
		"confirm_token": tok1,
	}, headersA)
	if supersededApply.Code != http.StatusConflict {
		t.Fatalf("apply superseded cs1 = %d, want 409: %s", supersededApply.Code, supersededApply.Body.String())
	}

	// 3. 含删除操作未传 confirm_deletes=true 必返 409；上下文 zone_name 不一致必返 409。
	mismatchApply := perform(router, http.MethodPost, "/api/dns-change-sets/"+uintPath(cs2)+"/apply", map[string]any{
		"confirm_token":   tok2,
		"zone_name":       "other.test",
		"confirm_deletes": true,
	}, headersA)
	if mismatchApply.Code != http.StatusConflict {
		t.Fatalf("zone mismatch apply = %d, want 409", mismatchApply.Code)
	}
	noDelConfirm := perform(router, http.MethodPost, "/api/dns-change-sets/"+uintPath(cs2)+"/apply", map[string]any{
		"confirm_token": tok2,
	}, headersA)
	if noDelConfirm.Code != http.StatusConflict {
		t.Fatalf("missing confirm_deletes = %d, want 409: %s", noDelConfirm.Code, noDelConfirm.Body.String())
	}

	// 4. 模拟上游写入失败 -> 落库 status=failed 与脱敏 error_message，随后直接重试旧 failed 记录必返 409（必须重新预览）。
	failWrites.Store(true)
	failedApply := perform(router, http.MethodPost, "/api/dns-change-sets/"+uintPath(cs2)+"/apply", map[string]any{
		"confirm_token":   tok2,
		"confirm_deletes": true,
	}, headersA)
	if failedApply.Code != http.StatusBadGateway {
		t.Fatalf("failed apply = %d, want 502: %s", failedApply.Code, failedApply.Body.String())
	}
	if strings.Contains(failedApply.Body.String(), "cf_secret_token_never_leak") {
		t.Fatalf("failed apply leaked secret: %s", failedApply.Body.String())
	}
	var cs2Row models.DNSChangeSet
	if err := db.First(&cs2Row, cs2).Error; err != nil || cs2Row.Status != "failed" || cs2Row.ErrorMessage == "" || strings.Contains(cs2Row.ErrorMessage, "cf_secret_token_never_leak") {
		t.Fatalf("failed cs2 row invalid: %+v err=%v", cs2Row, err)
	}
	retryFailed := perform(router, http.MethodPost, "/api/dns-change-sets/"+uintPath(cs2)+"/apply", map[string]any{
		"confirm_token":   tok2,
		"confirm_deletes": true,
	}, headersA)
	if retryFailed.Code != http.StatusConflict {
		t.Fatalf("retry failed cs2 = %d, want 409: %s", retryFailed.Code, retryFailed.Body.String())
	}

	// 5. 并发双请求对同一新预览 apply：仅 1 个抢占成功并写上游，另一个立即返 409。
	h.RateLimiter = ratelimit.New()
	failWrites.Store(false)
	writeCount.Store(0)
	cs3, tok3 := previewOnce("mail3.dns-t12.test", false)
	gateEnabled.Store(true)

	var wg sync.WaitGroup
	codes := make([]int, 2)
	loserDone := make(chan int, 2)
	for i := range 2 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			rec := perform(router, http.MethodPost, "/api/dns-change-sets/"+uintPath(cs3)+"/apply", map[string]any{
				"confirm_token":       tok3,
				"provider_account_id": accA.ID,
				"zone_id":             zoneID,
				"zone_name":           "dns-t12.test",
			}, headersA)
			codes[idx] = rec.Code
			if rec.Code != http.StatusOK {
				loserDone <- rec.Code
			}
		}(i)
	}
	select {
	case <-writeEntered:
	case <-time.After(5 * time.Second):
		close(writeGate)
		t.Fatal("timed out waiting for first apply goroutine to enter outbound write")
	}
	select {
	case <-loserDone:
	case <-time.After(5 * time.Second):
		close(writeGate)
		t.Fatal("timed out waiting for concurrent apply conflict response")
	}
	close(writeGate)
	wg.Wait()
	gateEnabled.Store(false)

	okCount, conflictCount := 0, 0
	for _, code := range codes {
		switch code {
		case http.StatusOK:
			okCount++
		case http.StatusConflict:
			conflictCount++
		}
	}
	if okCount != 1 || conflictCount != 1 || writeCount.Load() != 1 {
		t.Fatalf("concurrent apply codes=%v writes=%d, want one 200, one 409, and 1 write", codes, writeCount.Load())
	}

	// 6. GET /api/dns-change-sets 只读历史：标准分页信封、summary 统计正确且绝不泄露 confirm_token / confirm_token_hash。
	histRec := perform(router, http.MethodGet, "/api/dns-change-sets?per_page=50&provider_account_id="+uintPath(accA.ID)+"&zone_id="+zoneID, nil, headersA)
	if histRec.Code != http.StatusOK {
		t.Fatalf("dns-change-sets history = %d: %s", histRec.Code, histRec.Body.String())
	}
	rawHist := histRec.Body.String()
	if strings.Contains(rawHist, tok1) || strings.Contains(rawHist, tok2) || strings.Contains(rawHist, tok3) || strings.Contains(rawHist, "confirm_token") {
		t.Fatalf("dns-change-sets leaked confirm_token: %s", rawHist)
	}
	var histResp struct {
		Data struct {
			Items   []dnsChangeSetHistoryItem `json:"items"`
			Total   int64                     `json:"total"`
			Summary map[string]int64          `json:"summary"`
		} `json:"data"`
	}
	if err := json.Unmarshal(histRec.Body.Bytes(), &histResp); err != nil {
		t.Fatal(err)
	}
	if histResp.Data.Total != 3 || histResp.Data.Summary["superseded"] != 1 || histResp.Data.Summary["failed"] != 1 || histResp.Data.Summary["applied"] != 1 {
		t.Fatalf("unexpected history summary: total=%d summary=%+v", histResp.Data.Total, histResp.Data.Summary)
	}
}

// TestT12DonateLedgersAndThresholdDeduplicatedUnblock 覆盖 T12.2 核心场景：
// 阈值 3 时甲 3 次违规命中 2 行仅解封 1 次并清全部 3 条有效违规，乙 1 次违规不清除，
// 保留违规历史/登录/其他权限；同时验证 selected/matching 互斥、0 人禁执行与预览防扩大。
func TestT12DonateLedgersAndThresholdDeduplicatedUnblock(t *testing.T) {
	db := donateHTTPDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{
		Email:            "t12-donate-admin@example.test",
		PasswordHash:     hash,
		Role:             models.UserRoleAdmin,
		AdminPermissions: models.AdminPermissions{models.AdminDonations},
		Enabled:          true,
		EmailVerified:    true,
	}
	userA := models.User{Email: "alpha_donor@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
	userB := models.User{Email: "beta_donor@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
	userC := models.User{Email: "gamma_donor@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
	for _, u := range []*models.User{&admin, &userA, &userB, &userC} {
		if err := db.Create(u).Error; err != nil {
			t.Fatal(err)
		}
	}
	if _, err := domainpool.LoadSettings(db); err != nil {
		t.Fatal(err)
	}

	now := time.Now().UTC()
	seedLedgerViolation := func(uid uint, domain string, withViolation bool) models.DonateDomainLedger {
		t.Helper()
		l := models.DonateDomainLedger{
			UserID:       uid,
			Domain:       domain,
			Stage:        models.DonateStageJunior,
			FactorBPS:    10000,
			Status:       models.DonateLedgerExitedUser,
			EligibleFrom: now.Add(-24 * time.Hour),
			CreatedAt:    now,
		}
		if err := db.Create(&l).Error; err != nil {
			t.Fatal(err)
		}
		if withViolation {
			v := models.DonateViolation{
				UserID:    uid,
				LedgerID:  l.ID,
				Reason:    models.DonateLedgerExitedUser,
				ExpiresAt: now.Add(48 * time.Hour),
			}
			if err := db.Create(&v).Error; err != nil {
				t.Fatal(err)
			}
		}
		return l
	}

	// 甲：3 条有效违规（2 条带 target- 域名在本次选中/筛选内，1 条其他域名不在选中内，用于验证清除甲全站全部 3 条）。
	lA1 := seedLedgerViolation(userA.ID, "target-a1.com", true)
	lA2 := seedLedgerViolation(userA.ID, "target-a2.com", true)
	_ = seedLedgerViolation(userA.ID, "other-a3.com", true)
	// 乙：仅 1 条有效违规（< 阈值 3）。
	lB1 := seedLedgerViolation(userB.ID, "target-b1.com", true)

	h := &Handler{
		Config:      config.Config{DevMode: true, SessionSecret: "t12-donate-test-secret-0123456789", FrontendDist: t.TempDir()},
		DB:          db,
		APIKeys:     auth.APIKeyService{DB: db},
		Sessions:    auth.NewSessionService("t12-donate-test-secret-0123456789", db),
		RateLimiter: ratelimit.New(),
	}
	h.SetCalendar(localday.MustParseTimezone("UTC"))
	router := NewRouter(h)
	login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{"email": admin.Email, "password": "password123"}, nil)
	if login.Code != http.StatusOK {
		t.Fatalf("admin login = %d: %s", login.Code, login.Body.String())
	}
	headers := sessionHeaders(login)

	// 1. 列表查询：q="target-" 命中 3 行（甲 2 行 + 乙 1 行），去重用户 2，待解封仅 1（甲）。
	listRec := perform(router, http.MethodGet, "/api/admin/donate-rewards/ledgers?per_page=50&q=target-", nil, headers)
	if listRec.Code != http.StatusOK {
		t.Fatalf("ledgers list = %d: %s", listRec.Code, listRec.Body.String())
	}
	var listResp struct {
		Data struct {
			Items          []map[string]any `json:"items"`
			Total          int64            `json:"total"`
			Summary        map[string]int64 `json:"summary"`
			EligibleCounts map[string]int64 `json:"eligible_counts"`
		} `json:"data"`
	}
	if err := json.Unmarshal(listRec.Body.Bytes(), &listResp); err != nil {
		t.Fatal(err)
	}
	if listResp.Data.Total != 3 ||
		listResp.Data.Summary["distinct_users"] != 2 ||
		listResp.Data.Summary["eligible_unblock_users"] != 1 ||
		listResp.Data.EligibleCounts["unblock_users"] != 1 {
		t.Fatalf("unexpected ledgers summary: %+v", listResp.Data)
	}

	// 2. 单人解封：乙未达阈值返回 409 not_blocked 且保留其有效违规。
	unblockB := perform(router, http.MethodPost, "/api/admin/donate-rewards/users/"+uintPath(userB.ID)+"/unblock", map[string]any{}, headers)
	if unblockB.Code != http.StatusConflict || !strings.Contains(unblockB.Body.String(), "not_blocked") {
		t.Fatalf("unblock userB = %d: %s, want 409 not_blocked", unblockB.Code, unblockB.Body.String())
	}

	// 3. 预览互斥校验：selected 混传 filters / matching 混传 ledger_ids / 空选均报 400。
	for _, bad := range []map[string]any{
		{"scope_mode": "selected", "ledger_ids": []uint{lA1.ID}, "filters": map[string]any{"q": "target-"}},
		{"scope_mode": "selected", "ledger_ids": []uint{}},
		{"scope_mode": "matching", "ledger_ids": []uint{lA1.ID}, "filters": map[string]any{}},
		{"scope_mode": "matching"},
	} {
		rec := perform(router, http.MethodPost, "/api/admin/donate-rewards/unblock-preview", bad, headers)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("invalid preview payload %+v = %d, want 400", bad, rec.Code)
		}
	}

	// 4. matching 预览防扩大：预览仅命中甲，确认前丙增至 3 次违规且进入匹配范围 -> 执行旧令牌必须返回 409 拒绝扩大。
	matchPrevRec := perform(router, http.MethodPost, "/api/admin/donate-rewards/unblock-preview", map[string]any{
		"scope_mode": "matching",
		"filters":    map[string]any{"q": "target-"},
	}, headers)
	if matchPrevRec.Code != http.StatusOK {
		t.Fatalf("matching preview = %d: %s", matchPrevRec.Code, matchPrevRec.Body.String())
	}
	var matchPrev struct {
		Data struct {
			MatchedLedgerCount  int64  `json:"matched_ledger_count"`
			DistinctUserCount   int64  `json:"distinct_user_count"`
			EligibleUserCount   int64  `json:"eligible_user_count"`
			IneligibleUserCount int64  `json:"ineligible_user_count"`
			PreviewToken        string `json:"preview_token"`
		} `json:"data"`
	}
	if err := json.Unmarshal(matchPrevRec.Body.Bytes(), &matchPrev); err != nil {
		t.Fatal(err)
	}
	if matchPrev.Data.MatchedLedgerCount != 3 || matchPrev.Data.DistinctUserCount != 2 || matchPrev.Data.EligibleUserCount != 1 || matchPrev.Data.IneligibleUserCount != 1 {
		t.Fatalf("unexpected matching preview stats: %+v", matchPrev.Data)
	}

	// 确认前丙变成达标封禁用户并进入 target- 范围！
	_ = seedLedgerViolation(userC.ID, "target-c1.com", true)
	_ = seedLedgerViolation(userC.ID, "target-c2.com", true)
	_ = seedLedgerViolation(userC.ID, "target-c3.com", true)

	expandedExec := perform(router, http.MethodPost, "/api/admin/donate-rewards/unblock", map[string]any{
		"preview_token": matchPrev.Data.PreviewToken,
	}, headers)
	if expandedExec.Code != http.StatusConflict || !strings.Contains(expandedExec.Body.String(), "expanded") {
		t.Fatalf("expanded scope execute = %d: %s, want 409", expandedExec.Code, expandedExec.Body.String())
	}

	// 5. selected 选中甲的 2 行 + 乙的 1 行 -> 仅解封甲 1 次、清除甲全部 3 条有效违规、乙的 1 条保留、丙的 3 条保留！
	h.RateLimiter = ratelimit.New()
	selPrevRec := perform(router, http.MethodPost, "/api/admin/donate-rewards/unblock-preview", map[string]any{
		"scope_mode": "selected",
		"ledger_ids": []uint{lA1.ID, lA2.ID, lB1.ID},
	}, headers)
	if selPrevRec.Code != http.StatusOK {
		t.Fatalf("selected preview = %d: %s", selPrevRec.Code, selPrevRec.Body.String())
	}
	var selPrev struct {
		Data struct {
			MatchedLedgerCount  int64  `json:"matched_ledger_count"`
			DistinctUserCount   int64  `json:"distinct_user_count"`
			EligibleUserCount   int64  `json:"eligible_user_count"`
			IneligibleUserCount int64  `json:"ineligible_user_count"`
			PreviewToken        string `json:"preview_token"`
		} `json:"data"`
	}
	if err := json.Unmarshal(selPrevRec.Body.Bytes(), &selPrev); err != nil {
		t.Fatal(err)
	}
	if selPrev.Data.MatchedLedgerCount != 3 || selPrev.Data.DistinctUserCount != 2 || selPrev.Data.EligibleUserCount != 1 || selPrev.Data.IneligibleUserCount != 1 {
		t.Fatalf("unexpected selected preview: %+v", selPrev.Data)
	}

	execRec := perform(router, http.MethodPost, "/api/admin/donate-rewards/unblock", map[string]any{
		"preview_token": selPrev.Data.PreviewToken,
	}, headers)
	if execRec.Code != http.StatusOK {
		t.Fatalf("selected execute = %d: %s", execRec.Code, execRec.Body.String())
	}
	var execResp struct {
		Data struct {
			SucceededUsers     int64 `json:"succeeded_users"`
			SkippedUsers       int64 `json:"skipped_users"`
			FailedUsers        int64 `json:"failed_users"`
			ReleasedViolations int64 `json:"released_violations"`
		} `json:"data"`
	}
	if err := json.Unmarshal(execRec.Body.Bytes(), &execResp); err != nil {
		t.Fatal(err)
	}
	if execResp.Data.SucceededUsers != 1 || execResp.Data.SkippedUsers != 0 || execResp.Data.FailedUsers != 0 || execResp.Data.ReleasedViolations != 3 {
		t.Fatalf("unexpected execute result: %+v", execResp.Data)
	}

	// 核验：甲有效违规清零（但 3 条历史记录仍保留且带 released_at）、乙仍保留 1 条有效违规、甲账号 enabled 保持 true。
	counts, err := domainpool.ActiveViolationCountsByUser(db, []uint{userA.ID, userB.ID, userC.ID}, now)
	if err != nil {
		t.Fatal(err)
	}
	if counts[userA.ID] != 0 || counts[userB.ID] != 1 || counts[userC.ID] != 3 {
		t.Fatalf("active counts after selected unblock = %+v, want A=0 B=1 C=3", counts)
	}
	var totalHistoryA int64
	if err := db.Model(&models.DonateViolation{}).Where("user_id = ?", userA.ID).Count(&totalHistoryA).Error; err != nil || totalHistoryA != 3 {
		t.Fatalf("userA violation history rows = %d err=%v, want 3 preserved", totalHistoryA, err)
	}
	var userAReloaded models.User
	if err := db.First(&userAReloaded, userA.ID).Error; err != nil || !userAReloaded.Enabled || userAReloaded.Role != models.UserRoleUser {
		t.Fatalf("userA account state altered: %+v", userAReloaded)
	}

	// 6. 仅选中未达阈值的乙（eligible_user_count == 0）执行必返 409。
	zeroPrevRec := perform(router, http.MethodPost, "/api/admin/donate-rewards/unblock-preview", map[string]any{
		"scope_mode": "selected",
		"ledger_ids": []uint{lB1.ID},
	}, headers)
	var zeroPrev struct {
		Data struct {
			EligibleUserCount int64  `json:"eligible_user_count"`
			PreviewToken      string `json:"preview_token"`
		} `json:"data"`
	}
	if err := json.Unmarshal(zeroPrevRec.Body.Bytes(), &zeroPrev); err != nil {
		t.Fatal(err)
	}
	if zeroPrev.Data.EligibleUserCount != 0 {
		t.Fatalf("expected 0 eligible users for userB, got %d", zeroPrev.Data.EligibleUserCount)
	}
	zeroExec := perform(router, http.MethodPost, "/api/admin/donate-rewards/unblock", map[string]any{
		"preview_token": zeroPrev.Data.PreviewToken,
	}, headers)
	if zeroExec.Code != http.StatusConflict {
		t.Fatalf("0-eligible execute = %d, want 409", zeroExec.Code)
	}
}

// TestQ52DonationDrawEntitlementLockAndPermanentFallbackHTTP 端到端 HTTP 验证 Q52：
// 1) V1->V2 后经 HTTP 抽奖锁定 V2；2) 同档顺延期间升 V3 不影响已发放 V2；
// 3) 永久 V1 会员切换临时高级档到期后准确恢复永久 V1。
func TestQ52DonationDrawEntitlementLockAndPermanentFallbackHTTP(t *testing.T) {
	db := donateHTTPDB(t)
	cal := localday.MustParseTimezone("UTC")
	t0 := time.Date(2026, 8, 1, 10, 0, 0, 0, time.UTC)
	now := t0

	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	donor := models.User{Email: "q52-donor@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
	if err := db.Create(&donor).Error; err != nil {
		t.Fatal(err)
	}

	plus := models.Plan{Code: models.PlanCodePlus, Name: "Plus", IsActive: true, PriceMonthlyCents: 990, QuotaJSON: `{"mailboxes_total":40}`}
	pro := models.Plan{Code: models.PlanCodePro, Name: "Pro", IsActive: true, PriceMonthlyCents: 2990, QuotaJSON: `{"mailboxes_total":300}`}
	if err := db.Create(&plus).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&pro).Error; err != nil {
		t.Fatal(err)
	}
	plusV1, err := quota.CreateInitialPlanBenefitVersion(db, &plus, 0, t0)
	if err != nil {
		t.Fatal(err)
	}
	proV1, err := quota.CreateInitialPlanBenefitVersion(db, &pro, 0, t0)
	if err != nil {
		t.Fatal(err)
	}

	// 场景 1 & 2：先升 Plus V1 -> V2，经 HTTP POST /api/donate-rewards/draws 抽奖锁 V2；
	// 随后发布 V3，核实已发放段仍锁定 V2（180）而不漂移至 V3（600）。
	plus.QuotaJSON = `{"mailboxes_total":180}`
	if err := db.Model(&plus).Update("quota_json", plus.QuotaJSON).Error; err != nil {
		t.Fatal(err)
	}
	plusV2, changed, err := quota.PublishPlanBenefitVersionIfChanged(db, &plus, 1, t0.Add(time.Hour))
	if err != nil || !changed || plusV2.ID == plusV1.ID {
		t.Fatalf("publish plus v2 failed: changed=%v err=%v", changed, err)
	}

	if _, err := domainpool.LoadSettings(db); err != nil {
		t.Fatal(err)
	}
	machineJSON := fmt.Sprintf(
		`{"base_draws":1,"levels":[{"name":"junior","days":0,"factor_bps":10000}],"prizes":[{"id":"plus-7d","kind":"plan","plan_id":%d,"plan_days":7,"weight":1}]}`,
		plus.ID,
	)
	if err := db.Model(&models.DonateRewardSettings{}).Where("id = 1").Update("machine_json", machineJSON).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.DonateAccount{UserID: donor.ID, DrawsAvailable: 2}).Error; err != nil {
		t.Fatal(err)
	}

	clock := localday.NewFixedClock(now)
	h := &Handler{
		Config:   config.Config{DevMode: true, SessionSecret: "q52-test-session-secret-0123456789", FrontendDist: t.TempDir()},
		DB:       db,
		APIKeys:  auth.APIKeyService{DB: db},
		Sessions: auth.NewSessionService("q52-test-session-secret-0123456789", db),
		Clock:    clock,
	}
	h.SetCalendar(cal)
	router := NewRouter(h)

	login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{"email": donor.Email, "password": "password123"}, nil)
	if login.Code != http.StatusOK {
		t.Fatalf("donor login = %d: %s", login.Code, login.Body.String())
	}
	donorHeaders := sessionHeaders(login)

	now = t0.Add(2 * time.Hour)
	clock.Set(now)
	draw1 := perform(router, http.MethodPost, "/api/donate-rewards/draws", map[string]any{"request_id": "q52-http-draw-v2"}, donorHeaders)
	if draw1.Code != http.StatusOK {
		t.Fatalf("draw1 = %d: %s", draw1.Code, draw1.Body.String())
	}

	// 同档顺延期间升级到 V3（600）
	plus.QuotaJSON = `{"mailboxes_total":600}`
	if err := db.Model(&plus).Update("quota_json", plus.QuotaJSON).Error; err != nil {
		t.Fatal(err)
	}
	plusV3, changedV3, err := quota.PublishPlanBenefitVersionIfChanged(db, &plus, 1, t0.Add(3*time.Hour))
	if err != nil || !changedV3 || plusV3.ID == plusV2.ID {
		t.Fatalf("publish plus v3 failed: changed=%v err=%v", changedV3, err)
	}

	// 升 V3 后再次抽奖：新发放的 7 天顺延段应锁定 V3（600），而第一段 7 天仍保持 V2（180），在交界前后精准切换。
	draw1Time := now
	now = t0.Add(3*time.Hour + 30*time.Minute)
	clock.Set(now)
	draw2 := perform(router, http.MethodPost, "/api/donate-rewards/draws", map[string]any{"request_id": "q52-http-draw-v3"}, donorHeaders)
	if draw2.Code != http.StatusOK {
		t.Fatalf("draw2 (after V3 publish) = %d: %s", draw2.Code, draw2.Body.String())
	}

	dbCal := sitecal.WithCalendar(db, cal)
	projMid, err := quota.ResolveMembershipAt(dbCal, &donor, draw1Time.Add(24*time.Hour))
	if err != nil || projMid.BenefitID == nil || *projMid.BenefitID != plusV2.ID {
		t.Fatalf("projection during V2 window = %+v err=%v, want locked plusV2=%d", projMid, err, plusV2.ID)
	}
	dimMid, err := quota.ResolveDimensionWithCalendar(dbCal, cal, donor.ID, quota.DimMailboxesTotal, draw1Time.Add(24*time.Hour))
	if err != nil || dimMid.Limit != 180 {
		t.Fatalf("mailboxes_total during V2 window = %+v err=%v, want 180", dimMid, err)
	}
	afterV2Boundary := draw1Time.Add(8 * 24 * time.Hour)
	projV3, err := quota.ResolveMembershipAt(dbCal, &donor, afterV2Boundary)
	if err != nil || projV3.BenefitID == nil || *projV3.BenefitID != plusV3.ID {
		t.Fatalf("projection after V2->V3 boundary = %+v err=%v, want locked plusV3=%d", projV3, err, plusV3.ID)
	}
	dimV3, err := quota.ResolveDimensionWithCalendar(dbCal, cal, donor.ID, quota.DimMailboxesTotal, afterV2Boundary)
	if err != nil || dimV3.Limit != 600 {
		t.Fatalf("mailboxes_total after V2->V3 boundary = %+v err=%v, want 600", dimV3, err)
	}

	// 场景 3：永久会员 V1（Plus V1）用户在永久底座上再通过抽奖获得临时 Pro V1（3 天）；
	// 临时期间生效 Pro V1（300），到期后自动恢复永久 Plus V1（40）。
	permUser := models.User{Email: "q52-perm@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
	if err := db.Create(&permUser).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Transaction(func(tx *gorm.DB) error {
		_, gErr := quota.GrantEntitlement(tx, cal, quota.GrantRequest{
			UserID:         permUser.ID,
			PlanID:         plus.ID,
			BenefitID:      plusV1.ID,
			SourceKind:     models.EntitlementSourceRootAssignment,
			SourceID:       "q52-perm-base",
			TermKind:       models.EntitlementTermPermanent,
			DurationPolicy: models.DurationPolicyPermanent,
			GrantedAt:      t0,
		})
		return gErr
	}); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.DonateAccount{UserID: permUser.ID, DrawsAvailable: 1}).Error; err != nil {
		t.Fatal(err)
	}
	proMachine := fmt.Sprintf(
		`{"base_draws":1,"levels":[{"name":"junior","days":0,"factor_bps":10000}],"prizes":[{"id":"pro-3d","kind":"plan","plan_id":%d,"plan_days":3,"weight":1}]}`,
		pro.ID,
	)
	if err := db.Model(&models.DonateRewardSettings{}).Where("id = 1").Update("machine_json", proMachine).Error; err != nil {
		t.Fatal(err)
	}

	permLogin := perform(router, http.MethodPost, "/api/auth/login", map[string]any{"email": permUser.Email, "password": "password123"}, nil)
	if permLogin.Code != http.StatusOK {
		t.Fatalf("perm login = %d: %s", permLogin.Code, permLogin.Body.String())
	}
	permHeaders := sessionHeaders(permLogin)

	now = t0.Add(4 * time.Hour)
	clock.Set(now)
	drawPerm := perform(router, http.MethodPost, "/api/donate-rewards/draws", map[string]any{"request_id": "q52-perm-temp-pro"}, permHeaders)
	if drawPerm.Code != http.StatusOK {
		t.Fatalf("perm draw = %d: %s", drawPerm.Code, drawPerm.Body.String())
	}

	// 临时 3 天内应生效 Pro V1（300）
	duringTemp := now.Add(24 * time.Hour)
	dimTemp, err := quota.ResolveDimensionWithCalendar(dbCal, cal, permUser.ID, quota.DimMailboxesTotal, duringTemp)
	if err != nil || dimTemp.Limit != 300 {
		t.Fatalf("during temp Pro limit = %+v err=%v, want 300", dimTemp, err)
	}
	projTemp, err := quota.ResolveMembershipAt(dbCal, &permUser, duringTemp)
	if err != nil || projTemp.BenefitID == nil || *projTemp.BenefitID != proV1.ID {
		t.Fatalf("during temp Pro projection = %+v, want proV1=%d", projTemp, proV1.ID)
	}

	// 3 天到期后应无缝恢复永久底座 Plus V1（40）
	afterTemp := now.Add(4 * 24 * time.Hour)
	projRestored, err := quota.ResolveMembershipAt(dbCal, &permUser, afterTemp)
	if err != nil || projRestored.BenefitID == nil || *projRestored.BenefitID != plusV1.ID || !projRestored.HasPermanentBase || projRestored.SegmentEnd != nil {
		t.Fatalf("after temp Pro expired projection = %+v err=%v, want permanent plusV1=%d", projRestored, err, plusV1.ID)
	}
	dimRestored, err := quota.ResolveDimensionWithCalendar(dbCal, cal, permUser.ID, quota.DimMailboxesTotal, afterTemp)
	if err != nil || dimRestored.Limit != 40 {
		t.Fatalf("after temp Pro expired limit = %+v err=%v, want 40 (permanent V1)", dimRestored, err)
	}
}

// TestT12ReviewRegressionsBackend 覆盖两路代码审查检出的全部后端回归项：
// H2（去硬编码 HMAC 密钥）、H3（DNS zone_id 归一化与 superseded）、H4/L1（分块查询与纯只读设置）、
// M1（错误脱敏顺序/关键词/UTF-8 截断）、M2（cooling 统计口径）、M3（mailbox_count 存活排序）、
// M4（warning 排除已过期域名）、M5（exit_limit TOCTOU 保护与一次性令牌防重放）、L2（A05 unhealthy 对齐）、L3（A07 interrupted 兼容）。
func TestT12ReviewRegressionsBackend(t *testing.T) {
	t.Run("H2_NoHardcodedUnblockHMACKey", func(t *testing.T) {
		h1 := &Handler{Config: config.Config{}}
		h2 := &Handler{Config: config.Config{}}
		claims := donateUnblockTokenClaims{
			ActorID:             1,
			AuthzRevision:       1,
			ScopeMode:           ConsoleScopeModeSelected,
			LedgerIDs:           []uint{1},
			EligibleUserIDs:     []uint{2},
			EligibleUserIDsHash: hashSortedUintIDs([]uint{2}),
			ExitLimit:           3,
			Exp:                 time.Now().UTC().Add(time.Minute).Unix(),
		}
		tok, err := h1.signDonateUnblockToken(claims)
		if err != nil {
			t.Fatalf("h1 sign failed: %v", err)
		}
		if _, err := h1.verifyDonateUnblockToken(tok); err != nil {
			t.Fatalf("h1 self-verify failed: %v", err)
		}
		if _, err := h2.verifyDonateUnblockToken(tok); err == nil {
			t.Fatal("fresh handler without shared secret unexpectedly verified h1 token")
		}
	})

	t.Run("M1_SanitizeDNSProviderErrorOrderKeywordsUTF8", func(t *testing.T) {
		longPrefix := strings.Repeat("x", 240)
		for _, kw := range []string{"Auth-Key: abc", "auth_key=abc", "credential=1", "password=1", "cookie=sid", "bearer xyz"} {
			got := sanitizeDNSProviderError(errors.New(longPrefix + " " + kw))
			if got != "provider request failed" {
				t.Fatalf("keyword %q after 240 bytes was not redacted: got %q", kw, got)
			}
		}
		// 多字节中文超过 200 字符按 rune 截断且保持合法 UTF-8，非法字节与 NUL 全部剥离。
		zhLong := strings.Repeat("域", 210) + "\xff\x00尾"
		got := sanitizeDNSProviderError(errors.New(zhLong))
		if strings.ContainsRune(got, '\x00') || !strings.HasSuffix(got, "…") {
			t.Fatalf("unexpected sanitized unicode error: %q", got)
		}
		if len([]rune(strings.TrimSuffix(got, "…"))) != 200 {
			t.Fatalf("expected 200 runes before ellipsis, got %d", len([]rune(strings.TrimSuffix(got, "…"))))
		}
	})

	t.Run("H3_DNSZoneIDNormalizationAndSuperseded", func(t *testing.T) {
		db := httpTestDB(t)
		hash, _ := auth.HashSecret("password123")
		admin := models.User{Email: "h3-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminDNS}, Enabled: true, EmailVerified: true}
		if err := db.Create(&admin).Error; err != nil {
			t.Fatal(err)
		}
		cfAcc := models.DNSProviderAccount{OwnerID: &admin.ID, Provider: "cloudflare", DisplayName: "CF", SecretCipher: "enc:" + dnsprovider.EncodeCloudflareToken("cf_tok"), Enabled: true}
		ssAcc := models.DNSProviderAccount{OwnerID: &admin.ID, Provider: "spaceship", DisplayName: "SS", SecretCipher: "enc:" + dnsprovider.EncodeSpaceship("ss_key", "ss_sec"), Enabled: true}
		if err := db.Create(&cfAcc).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&ssAcc).Error; err != nil {
			t.Fatal(err)
		}

		origTransport := http.DefaultTransport
		t.Cleanup(func() { http.DefaultTransport = origTransport })
		http.DefaultTransport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
			if r.Body != nil {
				defer r.Body.Close()
			}
			if r.URL.Host == "api.cloudflare.com" {
				if r.Method == http.MethodGet {
					return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"success":true,"result":[]}`))}, nil
				}
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"success":true}`))}, nil
			}
			if r.URL.Host == "spaceship.dev" {
				if r.Method == http.MethodGet {
					return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"items":[]}`))}, nil
				}
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{}`))}, nil
			}
			return nil, fmt.Errorf("unexpected outbound call %s %s", r.Method, r.URL.String())
		})

		router := testRouter(t, db)
		login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{"email": admin.Email, "password": "password123"}, nil)
		headers := sessionHeaders(login)

		// Spaceship 传入与 zone_name 不匹配的自定义 zone_id 必须返回 400。
		badSS := perform(router, http.MethodPost, "/api/dns-providers/"+uintPath(ssAcc.ID)+"/change-sets", map[string]any{
			"zone_name": "Ship.Example.Test",
			"zone_id":   "other-zone",
			"desired":   []dnsDesiredRecord{{Type: "MX", Name: "@", Content: "mail.ship.example.test", Priority: 10, TTL: 300}},
		}, headers)
		if badSS.Code != http.StatusBadRequest {
			t.Fatalf("spaceship mismatched zone_id = %d, want 400", badSS.Code)
		}

		// Spaceship 不同大小写连续预览：旧预览应被置 superseded，且新预览 zone_id 归一化小写。
		ss1 := perform(router, http.MethodPost, "/api/dns-providers/"+uintPath(ssAcc.ID)+"/change-sets", map[string]any{
			"zone_name": "Ship.Example.Test",
			"desired":   []dnsDesiredRecord{{Type: "MX", Name: "@", Content: "mail1.ship.example.test", Priority: 10, TTL: 300}},
		}, headers)
		ss2 := perform(router, http.MethodPost, "/api/dns-providers/"+uintPath(ssAcc.ID)+"/change-sets", map[string]any{
			"zone_name": "ship.example.test",
			"zone_id":   "SHIP.EXAMPLE.TEST",
			"desired":   []dnsDesiredRecord{{Type: "MX", Name: "@", Content: "mail2.ship.example.test", Priority: 10, TTL: 300}},
		}, headers)
		if ss1.Code != http.StatusCreated || ss2.Code != http.StatusCreated {
			t.Fatalf("spaceship previews = %d / %d", ss1.Code, ss2.Code)
		}
		var ss1Out, ss2Out struct {
			Data struct {
				ChangeSet    models.DNSChangeSet `json:"change_set"`
				ConfirmToken string              `json:"confirm_token"`
			} `json:"data"`
		}
		_ = json.Unmarshal(ss1.Body.Bytes(), &ss1Out)
		_ = json.Unmarshal(ss2.Body.Bytes(), &ss2Out)
		var reloadedSS1 models.DNSChangeSet
		if err := db.First(&reloadedSS1, ss1Out.Data.ChangeSet.ID).Error; err != nil || reloadedSS1.Status != "superseded" {
			t.Fatalf("spaceship cs1 status = %q err=%v, want superseded", reloadedSS1.Status, err)
		}
		if ss2Out.Data.ChangeSet.ZoneID != "ship.example.test" {
			t.Fatalf("spaceship normalized zone_id = %q, want ship.example.test", ss2Out.Data.ChangeSet.ZoneID)
		}

		// 使用独立路由实例隔离 per-API burst 限流，单独验证 Cloudflare 非法 zone_id 与大小写 hex 归一化。
		cfRouter := testRouter(t, db)
		cfLogin := perform(cfRouter, http.MethodPost, "/api/auth/login", map[string]any{"email": admin.Email, "password": "password123"}, nil)
		cfHeaders := sessionHeaders(cfLogin)

		// Cloudflare 传入非法自定义 zone_id（即使 ListZones 返回空或无匹配）也必须直接 400 拒绝且零落库，避免绕过同区域 superseded。
		var beforeCFCount int64
		db.Model(&models.DNSChangeSet{}).Where("provider_account_id = ?", cfAcc.ID).Count(&beforeCFCount)
		badCF := perform(cfRouter, http.MethodPost, "/api/dns-providers/"+uintPath(cfAcc.ID)+"/change-sets", map[string]any{
			"zone_name": "cf.example.test",
			"zone_id":   "bogus-zone",
			"desired":   []dnsDesiredRecord{{Type: "MX", Name: "@", Content: "mail.cf.example.test", Priority: 10, TTL: 300}},
		}, cfHeaders)
		if badCF.Code != http.StatusBadRequest {
			t.Fatalf("cloudflare bogus zone_id = %d body=%s, want 400", badCF.Code, badCF.Body.String())
		}
		badCFByName := perform(cfRouter, http.MethodPost, "/api/dns-providers/"+uintPath(cfAcc.ID)+"/change-sets", map[string]any{
			"zone_name": "cf.example.test",
			"zone_id":   "cf.example.test",
			"desired":   []dnsDesiredRecord{{Type: "MX", Name: "@", Content: "mail.cf.example.test", Priority: 10, TTL: 300}},
		}, cfHeaders)
		if badCFByName.Code != http.StatusBadRequest {
			t.Fatalf("cloudflare unresolved domain zone_id = %d body=%s, want 400", badCFByName.Code, badCFByName.Body.String())
		}
		var afterCFCount int64
		db.Model(&models.DNSChangeSet{}).Where("provider_account_id = ?", cfAcc.ID).Count(&afterCFCount)
		if afterCFCount != beforeCFCount {
			t.Fatalf("cloudflare rejected previews persisted %d rows, want 0", afterCFCount-beforeCFCount)
		}

		// Cloudflare 大小写 hex zone_id 归一化与 apply EqualFold 比对。
		cfLower := strings.Repeat("a", 32)
		cfUpper := strings.Repeat("A", 32)
		cf1 := perform(cfRouter, http.MethodPost, "/api/dns-providers/"+uintPath(cfAcc.ID)+"/change-sets", map[string]any{
			"zone_name": "cf.example.test",
			"zone_id":   cfLower,
			"desired":   []dnsDesiredRecord{{Type: "MX", Name: "@", Content: "mail1.cf.example.test", Priority: 10, TTL: 300}},
		}, cfHeaders)
		cf2 := perform(cfRouter, http.MethodPost, "/api/dns-providers/"+uintPath(cfAcc.ID)+"/change-sets", map[string]any{
			"zone_name": "cf.example.test",
			"zone_id":   cfUpper,
			"desired":   []dnsDesiredRecord{{Type: "MX", Name: "@", Content: "mail2.cf.example.test", Priority: 10, TTL: 300}},
		}, cfHeaders)
		if cf1.Code != http.StatusCreated || cf2.Code != http.StatusCreated {
			t.Fatalf("cf previews = %d / %d", cf1.Code, cf2.Code)
		}
		var cf1Out, cf2Out struct {
			Data struct {
				ChangeSet    models.DNSChangeSet `json:"change_set"`
				ConfirmToken string              `json:"confirm_token"`
			} `json:"data"`
		}
		_ = json.Unmarshal(cf1.Body.Bytes(), &cf1Out)
		_ = json.Unmarshal(cf2.Body.Bytes(), &cf2Out)
		var reloadedCF1 models.DNSChangeSet
		if err := db.First(&reloadedCF1, cf1Out.Data.ChangeSet.ID).Error; err != nil || reloadedCF1.Status != "superseded" {
			t.Fatalf("cf cs1 status = %q err=%v, want superseded", reloadedCF1.Status, err)
		}
		applyCF2 := perform(router, http.MethodPost, "/api/dns-change-sets/"+uintPath(cf2Out.Data.ChangeSet.ID)+"/apply", map[string]any{
			"confirm_token": cf2Out.Data.ConfirmToken,
			"zone_id":       cfUpper,
			"zone_name":     "CF.EXAMPLE.TEST",
		}, headers)
		if applyCF2.Code != http.StatusOK {
			t.Fatalf("cf apply with uppercase zone_id = %d: %s", applyCF2.Code, applyCF2.Body.String())
		}
	})

	t.Run("H4_ChunkedActiveViolationCountsAndReadOnlySettings", func(t *testing.T) {
		db := donateHTTPDB(t)
		now := time.Now().UTC()
		// 构造 520 个去重用户 ID（超过 500 分块阈值）+ 重复 ID，验证跨批次聚合无参数溢出且不重复累加。
		ids := make([]uint, 0, 525)
		for i := uint(1); i <= 520; i++ {
			ids = append(ids, i)
		}
		ids = append(ids, 1, 515, 520)
		for _, uid := range []uint{1, 515, 520} {
			if err := db.Create(&models.DonateViolation{
				UserID: uid, LedgerID: uid * 10, Reason: models.DonateLedgerExitedUser, ExpiresAt: now.Add(time.Hour),
			}).Error; err != nil {
				t.Fatal(err)
			}
		}
		counts, err := domainpool.ActiveViolationCountsByUser(db, ids, now)
		if err != nil {
			t.Fatalf("chunked ActiveViolationCountsByUser failed: %v", err)
		}
		if counts[1] != 1 || counts[515] != 1 || counts[520] != 1 || counts[250] != 0 {
			t.Fatalf("unexpected chunked counts: %+v", counts)
		}

		// L1: donate_reward_settings 空表时 LoadSettingsReadOnly 不触发写库并正常返回默认阈值 3。
		if err := db.Where("1 = 1").Delete(&models.DonateRewardSettings{}).Error; err != nil {
			t.Fatal(err)
		}
		var settingsCount int64
		if err := db.Model(&models.DonateRewardSettings{}).Count(&settingsCount).Error; err != nil {
			t.Fatal(err)
		}
		if settingsCount != 0 {
			t.Fatalf("expected empty donate_reward_settings, got %d", settingsCount)
		}
		roSettings, err := domainpool.LoadSettingsReadOnly(db)
		if err != nil || roSettings.ExitLimit != 3 {
			t.Fatalf("LoadSettingsReadOnly = %+v err=%v", roSettings, err)
		}
		if err := db.Model(&models.DonateRewardSettings{}).Count(&settingsCount).Error; err != nil || settingsCount != 0 {
			t.Fatalf("LoadSettingsReadOnly unexpectedly inserted settings row: count=%d err=%v", settingsCount, err)
		}
	})

	t.Run("M2_M5_DonateCoolingSummaryAndTokenReplayAndExitLimitTOCTOU", func(t *testing.T) {
		db := donateHTTPDB(t)
		hash, _ := auth.HashSecret("password123")
		admin := models.User{Email: "m2m5-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminDonations}, Enabled: true, EmailVerified: true}
		userA := models.User{Email: "m2m5-a@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
		userB := models.User{Email: "m2m5-b@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
		for _, u := range []*models.User{&admin, &userA, &userB} {
			if err := db.Create(u).Error; err != nil {
				t.Fatal(err)
			}
		}
		if _, err := domainpool.LoadSettings(db); err != nil {
			t.Fatal(err)
		}
		now := time.Now().UTC()
		qualTime := now.Add(-time.Hour)
		pauseTime := now.Add(-30 * time.Minute)
		// 1 条真正 cooling（active + qualified_at=nil + paused_at=nil）
		// 1 条 active + qualified_at!=nil + granted_at=nil（已达标待发，非 cooling）
		// 1 条 active + paused_at!=nil + granted_at=nil（已暂停，非 cooling）
		ledgers := []models.DonateDomainLedger{
			{UserID: userA.ID, Domain: "cooling-only.com", Stage: models.DonateStageJunior, Status: models.DonateLedgerActive, EligibleFrom: now.Add(time.Hour)},
			{UserID: userA.ID, Domain: "qualified-pending.com", Stage: models.DonateStageJunior, Status: models.DonateLedgerActive, EligibleFrom: now.Add(-2 * time.Hour), QualifiedAt: &qualTime},
			{UserID: userA.ID, Domain: "paused-active.com", Stage: models.DonateStageJunior, Status: models.DonateLedgerActive, EligibleFrom: now.Add(time.Hour), PausedAt: &pauseTime},
		}
		for i := range ledgers {
			if err := db.Create(&ledgers[i]).Error; err != nil {
				t.Fatal(err)
			}
		}
		// 给 userA 和 userB 各记 3 条有效违规，便于测试一次性消费令牌与 exit_limit 漂移。
		for _, uid := range []uint{userA.ID, userB.ID} {
			for i := 1; i <= 3; i++ {
				l := models.DonateDomainLedger{UserID: uid, Domain: fmt.Sprintf("viol-%d-%d.com", uid, i), Stage: models.DonateStageJunior, Status: models.DonateLedgerExitedUser, EligibleFrom: now}
				if err := db.Create(&l).Error; err != nil {
					t.Fatal(err)
				}
				if err := db.Create(&models.DonateViolation{UserID: uid, LedgerID: l.ID, Reason: models.DonateLedgerExitedUser, ExpiresAt: now.Add(24 * time.Hour)}).Error; err != nil {
					t.Fatal(err)
				}
			}
		}

		router := testRouter(t, db)
		login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{"email": admin.Email, "password": "password123"}, nil)
		headers := sessionHeaders(login)

		// M2: summary["cooling"] 严格等于 event=cooling 筛选总数（=1）。
		allRec := perform(router, http.MethodGet, "/api/admin/donate-rewards/ledgers?per_page=50", nil, headers)
		coolRec := perform(router, http.MethodGet, "/api/admin/donate-rewards/ledgers?per_page=50&event=cooling", nil, headers)
		var allResp, coolResp struct {
			Data struct {
				Total   int64            `json:"total"`
				Summary map[string]int64 `json:"summary"`
			} `json:"data"`
		}
		_ = json.Unmarshal(allRec.Body.Bytes(), &allResp)
		_ = json.Unmarshal(coolRec.Body.Bytes(), &coolResp)
		if allResp.Data.Summary["cooling"] != 1 || coolResp.Data.Total != 1 {
			t.Fatalf("cooling mismatch: summary=%d event=cooling total=%d", allResp.Data.Summary["cooling"], coolResp.Data.Total)
		}

		// M5-a: ReleaseViolationsIfBlockedWithExpectedLimit 事务内检测 exit_limit 变更立即报 ErrExitLimitChanged。
		errLimit := db.Transaction(func(tx *gorm.DB) error {
			_, err := domainpool.ReleaseViolationsIfBlockedWithExpectedLimit(tx, userB.ID, admin.ID, 2, now)
			return err
		})
		if !errors.Is(errLimit, domainpool.ErrExitLimitChanged) {
			t.Fatalf("expected ErrExitLimitChanged, got %v", errLimit)
		}

		// M5-b: preview_token 执行一次后重放必返 409。
		prevRec := perform(router, http.MethodPost, "/api/admin/donate-rewards/unblock-preview", map[string]any{
			"scope_mode": "selected",
			"ledger_ids": []uint{ledgers[0].ID},
		}, headers)
		var prevOut struct {
			Data struct {
				PreviewToken string `json:"preview_token"`
			} `json:"data"`
		}
		_ = json.Unmarshal(prevRec.Body.Bytes(), &prevOut)
		firstExec := perform(router, http.MethodPost, "/api/admin/donate-rewards/unblock", map[string]any{
			"preview_token": prevOut.Data.PreviewToken,
		}, headers)
		if firstExec.Code != http.StatusOK {
			t.Fatalf("first execute = %d: %s", firstExec.Code, firstExec.Body.String())
		}
		replayExec := perform(router, http.MethodPost, "/api/admin/donate-rewards/unblock", map[string]any{
			"preview_token": prevOut.Data.PreviewToken,
		}, headers)
		if replayExec.Code != http.StatusConflict || !strings.Contains(replayExec.Body.String(), "already used") {
			t.Fatalf("replay execute = %d: %s, want 409 already used", replayExec.Code, replayExec.Body.String())
		}
	})

	t.Run("M3_M4_L2_L3_DomainSortWarningUnhealthyAndInterrupted", func(t *testing.T) {
		db := httpTestDB(t)
		createInstalledAdmin(t, db)
		router := testRouter(t, db)
		headers := adminLoginHeaders(t, router)
		owner := createShareTestUser(t, db, "sort-owner@example.test")

		now := time.Now().UTC()
		expiredAt := now.Add(-48 * time.Hour)
		expiringAt := now.Add(5 * 24 * time.Hour)

		// domA: 历史累计 99 但仅 1 个存活邮箱；同时测试 L2（paused 但 last_health_status=healthy 不计入 unhealthy）。
		domA := models.Domain{
			Domain:              "few-live.example.test",
			Mode:                models.DomainModePublic,
			OwnerID:             &owner.ID,
			Active:              true,
			MXVerified:          true,
			LastMXCheckAt:       &now,
			LastHealthStatus:    "healthy",
			PoolMembership:      models.PoolMembershipSuspended,
			PoolOrigin:          models.PoolOriginSite,
			MailboxCreatedCount: 99,
		}
		// domB: 历史累计 2 但有 3 个存活邮箱；应排在 domA 前面。
		domB := models.Domain{
			Domain:              "more-live.example.test",
			Mode:                models.DomainModePublic,
			OwnerID:             &owner.ID,
			Active:              true,
			MXVerified:          true,
			LastMXCheckAt:       &now,
			LastHealthStatus:    "healthy",
			PoolMembership:      models.PoolMembershipIn,
			PoolOrigin:          models.PoolOriginSite,
			MailboxCreatedCount: 2,
		}
		// domExpired: 已过期且未巡检 -> 属 critical，绝不能混入 severity=warning。
		domExpired := models.Domain{
			Domain:          "expired-crit.example.test",
			Mode:            models.DomainModePrivate,
			OwnerID:         &owner.ID,
			Active:          true,
			MXVerified:      true,
			DomainExpiresAt: &expiredAt,
			LastMXCheckAt:   nil,
		}
		// domExpiring: 5 天后过期 -> 属 warning。
		domExpiring := models.Domain{
			Domain:          "expiring-warn.example.test",
			Mode:            models.DomainModePrivate,
			OwnerID:         &owner.ID,
			Active:          true,
			MXVerified:      true,
			DomainExpiresAt: &expiringAt,
			LastMXCheckAt:   &now,
		}
		for _, d := range []*models.Domain{&domA, &domB, &domExpired, &domExpiring} {
			if err := db.Create(d).Error; err != nil {
				t.Fatal(err)
			}
		}
		if err := db.Create(&models.Mailbox{OwnerID: owner.ID, DomainID: domA.ID, Email: "a1@few-live.example.test", LocalPart: "a1", Host: domA.Domain}).Error; err != nil {
			t.Fatal(err)
		}
		for i := 1; i <= 3; i++ {
			if err := db.Create(&models.Mailbox{OwnerID: owner.ID, DomainID: domB.ID, Email: fmt.Sprintf("b%d@more-live.example.test", i), LocalPart: fmt.Sprintf("b%d", i), Host: domB.Domain}).Error; err != nil {
				t.Fatal(err)
			}
		}

		// M3 + L2: A05 按存活邮箱数降序 domB(3) 排在 domA(1) 前；suspended+healthy 不算 unhealthy。
		a05Rec := perform(router, http.MethodGet, "/api/admin/site-domains?sort=mailbox_count&direction=desc", nil, headers)
		var a05Resp struct {
			Data struct {
				Items   []adminSiteDomainItem `json:"items"`
				Summary map[string]int64      `json:"summary"`
			} `json:"data"`
		}
		_ = json.Unmarshal(a05Rec.Body.Bytes(), &a05Resp)
		if len(a05Resp.Data.Items) < 2 || a05Resp.Data.Items[0].Domain != domB.Domain || a05Resp.Data.Items[1].Domain != domA.Domain {
			t.Fatalf("A05 sort=mailbox_count order mismatch: %+v", a05Resp.Data.Items)
		}
		if a05Resp.Data.Summary["suspended"] != 1 || a05Resp.Data.Summary["unhealthy"] != 0 {
			t.Fatalf("A05 L2 summary mismatch: %+v", a05Resp.Data.Summary)
		}

		// M3: A06 按存活邮箱数降序 domB(3) 排在 domA(1) 前。
		a06Sort := perform(router, http.MethodGet, "/api/admin/domain-health?sort=mailbox_count&direction=desc", nil, headers)
		var a06SortResp struct {
			Data struct {
				Items []adminDomainHealthItem `json:"items"`
			} `json:"data"`
		}
		_ = json.Unmarshal(a06Sort.Body.Bytes(), &a06SortResp)
		idxA, idxB := -1, -1
		for i, item := range a06SortResp.Data.Items {
			if item.Domain.Domain == domA.Domain {
				idxA = i
			}
			if item.Domain.Domain == domB.Domain {
				idxB = i
			}
		}
		if idxB == -1 || idxA == -1 || idxB >= idxA {
			t.Fatalf("A06 sort=mailbox_count expected domB before domA, got idxB=%d idxA=%d", idxB, idxA)
		}

		// M4: A06 severity=warning 绝不能包含已过期域 domExpired，应包含 domExpiring。
		a06Warn := perform(router, http.MethodGet, "/api/admin/domain-health?severity=warning", nil, headers)
		if strings.Contains(a06Warn.Body.String(), domExpired.Domain) || !strings.Contains(a06Warn.Body.String(), domExpiring.Domain) {
			t.Fatalf("A06 severity=warning mismatch: %s", a06Warn.Body.String())
		}

		// L3: A07 status=interrupted 同时命中 canceled 与重启中断落库的 failed 记录，排除普通 failed 记录。
		rRestart := models.DomainCheckRun{Trigger: "schedule", Status: "failed", StartedAt: now.Add(-3 * time.Minute), ErrorMessage: "domain check interrupted by service restart"}
		rCanceled := models.DomainCheckRun{Trigger: "manual", Status: "canceled", StartedAt: now.Add(-2 * time.Minute)}
		rNormalFail := models.DomainCheckRun{Trigger: "manual", Status: "failed", StartedAt: now.Add(-time.Minute), ErrorMessage: "dns timeout"}
		for _, r := range []*models.DomainCheckRun{&rRestart, &rCanceled, &rNormalFail} {
			if err := db.Create(r).Error; err != nil {
				t.Fatal(err)
			}
		}
		a07Rec := perform(router, http.MethodGet, "/api/admin/domain-check-runs?status=interrupted", nil, headers)
		var a07Resp struct {
			Data struct {
				Runs  []models.DomainCheckRun `json:"runs"`
				Total int64                   `json:"total"`
			} `json:"data"`
		}
		_ = json.Unmarshal(a07Rec.Body.Bytes(), &a07Resp)
		if a07Resp.Data.Total != 2 {
			t.Fatalf("A07 status=interrupted total=%d want 2: %s", a07Resp.Data.Total, a07Rec.Body.String())
		}
		for _, r := range a07Resp.Data.Runs {
			if r.ID == rNormalFail.ID {
				t.Fatalf("A07 status=interrupted unexpectedly returned normal failed run %d", rNormalFail.ID)
			}
		}
	})
}
