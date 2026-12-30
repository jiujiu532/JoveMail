package pgtest

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	appdb "jovemail/internal/db"
	"jovemail/internal/events"
	"jovemail/internal/exportstore"
	httpapi "jovemail/internal/http"
	"jovemail/internal/jobs"
	"jovemail/internal/localday"
	"jovemail/internal/mailstore"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/ratelimit"
	"jovemail/internal/secret"
	"jovemail/internal/workerapp"

	"gorm.io/gorm"
)

func waitPGCondition(t *testing.T, timeout time.Duration, desc string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		if cond() {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("PG timed out waiting for: %s", desc)
		}
		time.Sleep(25 * time.Millisecond)
	}
}

func assertNoPGImportSecrets(t *testing.T, conn *gorm.DB, forbidden ...string) {
	t.Helper()
	if conn.Migrator().HasTable("remote_import_items") {
		t.Fatal("PG unexpected remote_import_items table exists")
	}
	var allJobs []models.RemoteImportJob
	requirePG(t, conn.Order("id asc").Find(&allJobs).Error)
	var allLogs []models.RemoteImportLog
	requirePG(t, conn.Order("id asc").Find(&allLogs).Error)

	jobsJSON, err := json.Marshal(allJobs)
	requirePG(t, err)
	logsJSON, err := json.Marshal(allLogs)
	requirePG(t, err)
	combined := string(jobsJSON) + "\n" + string(logsJSON)

	for _, needle := range forbidden {
		if needle != "" && strings.Contains(combined, needle) {
			t.Fatalf("PG import tables leaked credential token %q", needle)
		}
	}
	if strings.Contains(combined, "v1:") {
		t.Fatal("PG import tables unexpectedly contained sealed cipher prefix v1:")
	}
}

// TestPostgresT18A13QuotaAlerts501SamplesThreePageSizes 在真实 PostgreSQL 16 下使用 CreateInBatches 构造 501 条告警，
// 验证 per_page=50/200/500 三档精确分页拼接、第 1 页跨页搜索命中原第 501 位唯一对象、
// 翻页 summary 分类汇总绝对一致，以及拒绝一切时间筛选参数。
func TestPostgresT18A13QuotaAlerts501SamplesThreePageSizes(t *testing.T) {
	conn := openPostgres(t)

	root := models.User{
		Email:         "pg-t18-a13-root@example.test",
		PasswordHash:  "x",
		Role:          models.UserRoleAdmin,
		IsRoot:        true,
		Enabled:       true,
		EmailVerified: true,
	}
	requirePG(t, conn.Create(&root).Error)

	var freePlan models.Plan
	requirePG(t, conn.First(&freePlan, "code = ?", models.PlanCodeFree).Error)
	const dailyLimitJSON = `{"domain_mailbox_daily":100}`
	requirePG(t, conn.Model(&freePlan).Update("quota_json", dailyLimitJSON).Error)
	freePlan.QuotaJSON = dailyLimitJSON
	_, _, benefitErr := quota.PublishPlanBenefitVersionIfChanged(conn, &freePlan, 0, time.Now().UTC())
	requirePG(t, benefitErr)

	fixedNow := time.Date(2026, 8, 1, 18, 0, 0, 0, time.UTC)
	cal, calRow, calErr := appdb.ConfirmSiteCalendar(conn, "UTC", &root.ID, models.SiteCalendarSourceInstall, fixedNow)
	requirePG(t, calErr)
	today := cal.DayKey(fixedNow)
	baseUsedAt := time.Date(2026, 8, 1, 9, 0, 0, 0, time.UTC)

	// 批量构造 251 名触发告警用户（250 名使用率 82%..115% + 第 251 名唯一尾项 zzz-t18-needle-501 恰好 80%）
	// 与 250 把触发告警 API Key（归属前 250 名用户，使用率 82%..115%），总计精确 501 条告警。
	// 默认按 severity DESC -> usage ratio DESC -> label ASC 排序，确保 zzz-t18-needle-501 精准落于第 501 位。
	users := make([]models.User, 0, 251)
	for i := 0; i < 250; i++ {
		used := int64(82 + (i % 34))
		ts := baseUsedAt.Add(time.Duration(i) * time.Minute)
		users = append(users, models.User{
			Email:              fmt.Sprintf("pg-t18-alert-u-%03d@example.test", i+1),
			PasswordHash:       "x",
			Role:               models.UserRoleUser,
			Enabled:            true,
			EmailVerified:      true,
			DomainMailboxToday: used,
			DomainMailboxDate:  today,
			TotalUsed:          used,
			LastUsedAt:         &ts,
		})
	}
	const tailEmail = "zzz-t18-needle-501@example.test"
	tailUsedAt := baseUsedAt.Add(-30 * time.Minute)
	users = append(users, models.User{
		Email:              tailEmail,
		PasswordHash:       "x",
		Role:               models.UserRoleUser,
		Enabled:            true,
		EmailVerified:      true,
		DomainMailboxToday: 80,
		DomainMailboxDate:  today,
		TotalUsed:          80,
		LastUsedAt:         &tailUsedAt,
	})
	requirePG(t, conn.CreateInBatches(&users, 100).Error)

	keys := make([]models.APIKey, 0, 250)
	for i := 0; i < 250; i++ {
		used := int64(82 + (i % 34))
		ts := baseUsedAt.Add(time.Duration(180+i) * time.Minute)
		ownerID := users[i].ID
		keys = append(keys, models.APIKey{
			Name:       fmt.Sprintf("pg-t18-alert-k-%03d", i+1),
			KeyHash:    fmt.Sprintf("pg-t18-alert-hash-%03d", i+1),
			KeyPrefix:  "key-jm",
			OwnerID:    &ownerID,
			Enabled:    true,
			DailyLimit: 100,
			UsedToday:  used,
			TotalLimit: 0,
			TotalUsed:  used * 2,
			LastUsedAt: &ts,
		})
	}
	requirePG(t, conn.CreateInBatches(&keys, 100).Error)

	h := &httpapi.Handler{
		DB:       conn,
		Sessions: auth.NewSessionService("pg-t18-a13-session", conn),
		APIKeys:  auth.APIKeyService{DB: conn, Calendar: cal, Clock: localday.NewFixedClock(fixedNow)},
		Clock:    localday.NewFixedClock(fixedNow),
	}
	h.SetCalendarWithRecord(cal, calRow)
	token, err := h.Sessions.Create(root.ID, root.Role, time.Hour)
	requirePG(t, err)
	router := httpapi.NewRouter(h)

	// 1. 验证零时间筛选参数生效（created_from / created_before 一律返回 400）。
	for _, rawQuery := range []string{
		"created_from=" + url.QueryEscape("2026-08-01T00:00:00Z"),
		"created_before=" + url.QueryEscape("2026-08-02T00:00:00Z"),
	} {
		res := pgAdminGET(t, h, router, token, "/api/admin/quota-alerts?"+rawQuery)
		if res.Code != http.StatusBadRequest {
			t.Fatalf("PG quota-alerts?%s = %d, want 400: %s", rawQuery, res.Code, res.Body.String())
		}
	}

	// 2. 验证 per_page=50/200/500 三档精确首页条数、全页拼接 501 条一致、跨页 summary 完全不变。
	collectAll := func(perPage int) ([]string, map[string]int64, pgQuotaAlertItem) {
		t.Helper()
		var seq []string
		seen := make(map[string]bool, 501)
		var firstSummary map[string]int64
		var lastItem pgQuotaAlertItem
		totalPages := 1
		for page := 1; page <= totalPages; page++ {
			path := fmt.Sprintf("/api/admin/quota-alerts?page=%d&per_page=%d", page, perPage)
			data := decodePGQuotaAlertPage(t, pgAdminGETOK(t, h, router, token, path).Body.Bytes())
			if data.Total != 501 {
				t.Fatalf("per_page=%d page=%d total=%d, want 501", perPage, page, data.Total)
			}
			if page == 1 {
				if len(data.Items) != perPage {
					t.Fatalf("per_page=%d page=1 len=%d, want %d", perPage, len(data.Items), perPage)
				}
				totalPages = data.TotalPages
				firstSummary = data.Summary
			} else if !reflect.DeepEqual(data.Summary, firstSummary) {
				t.Fatalf("per_page=%d summary drifted on page=%d: got=%v want=%v", perPage, page, data.Summary, firstSummary)
			}
			for _, it := range data.Items {
				key := fmt.Sprintf("%s:%d", it.Kind, it.ID)
				if seen[key] {
					t.Fatalf("per_page=%d duplicate alert %s", perPage, key)
				}
				seen[key] = true
				seq = append(seq, key)
				lastItem = it
			}
		}
		if len(seq) != 501 {
			t.Fatalf("per_page=%d collected %d alerts, want 501", perPage, len(seq))
		}
		return seq, firstSummary, lastItem
	}

	seq50, sum50, last50 := collectAll(50)
	seq200, sum200, last200 := collectAll(200)
	seq500, sum500, last500 := collectAll(500)

	if !slices.Equal(seq50, seq200) || !slices.Equal(seq50, seq500) {
		t.Fatal("PG quota-alerts 501 sequence diverged across per_page 50/200/500")
	}
	if !reflect.DeepEqual(sum50, sum200) || !reflect.DeepEqual(sum50, sum500) {
		t.Fatalf("PG quota-alerts summary diverged across page sizes: 50=%v 200=%v 500=%v", sum50, sum200, sum500)
	}
	if sum50["total"] != 501 || sum50["user"] != 251 || sum50["api_key"] != 250 {
		t.Fatalf("PG quota-alerts summary counts unexpected: %v", sum50)
	}
	if last50.Label != tailEmail || last200.Label != tailEmail || last500.Label != tailEmail {
		t.Fatalf("expected 501st alert to be %s, got (%q, %q, %q)", tailEmail, last50.Label, last200.Label, last500.Label)
	}

	// 3. 在第 1 页发起跨页搜索，精准命中原本位于第 501 位的唯一对象。
	searchData := decodePGQuotaAlertPage(t, pgAdminGETOK(t, h, router, token, "/api/admin/quota-alerts?page=1&per_page=50&q="+url.QueryEscape("zzz-t18-needle-501")).Body.Bytes())
	if searchData.Total != 1 || len(searchData.Items) != 1 || searchData.Items[0].Kind != "user" || searchData.Items[0].Label != tailEmail {
		t.Fatalf("PG cross-page search for 501st item mismatch: %+v", searchData)
	}
}

// TestPostgresT18Q60ImportInterruptZeroSecretAndResubmitDedup 在真实 PostgreSQL 16 下验证 Q60 端到端闭环：
// 中断导入经 CloseInterruptedImports 终结且零凭据落库，原清单通过 HTTP 重提建新任务、原记录不被覆盖、已建项跳过。
func TestPostgresT18Q60ImportInterruptZeroSecretAndResubmitDedup(t *testing.T) {
	conn := openPostgres(t)
	now := time.Now().UTC().Truncate(time.Second)
	crashAt := now.Add(-5 * time.Minute)

	var freePlan models.Plan
	requirePG(t, conn.First(&freePlan, "code = ?", models.PlanCodeFree).Error)
	const quotaJSON = `{"remote_connections":50}`
	requirePG(t, conn.Model(&freePlan).Update("quota_json", quotaJSON).Error)
	freePlan.QuotaJSON = quotaJSON
	_, _, benefitErr := quota.PublishPlanBenefitVersionIfChanged(conn, &freePlan, 0, now)
	requirePG(t, benefitErr)

	owner := models.User{
		Email:         "pg-t18-q60-owner@example.test",
		PasswordHash:  "x",
		Role:          models.UserRoleUser,
		Enabled:       true,
		EmailVerified: true,
	}
	requirePG(t, conn.Create(&owner).Error)

	cal, calRow, calErr := appdb.ConfirmSiteCalendar(conn, "Asia/Shanghai", nil, models.SiteCalendarSourceInstall, now)
	requirePG(t, calErr)

	ciph, err := secret.New("pg-t18-q60-secret-key-0123456789")
	requirePG(t, err)

	secret1Plain := "pg-q60-refresh-secret-01"
	secret2Plain := "pg-q60-refresh-secret-02"
	secret3Plain := "pg-q60-refresh-secret-03"
	secret4Plain := "pg-q60-refresh-secret-04"
	proxyPassPlain := "pg-q60-proxy-pass-5432"

	cipher1, err := ciph.Seal(secret1Plain)
	requirePG(t, err)
	cipher2, err := ciph.Seal(secret2Plain)
	requirePG(t, err)

	existing1 := models.RemoteConnection{
		OwnerID:      owner.ID,
		AccessMode:   models.RemoteAccessModeSelfBound,
		ProviderKind: "microsoft_graph",
		Address:      "pg-q60-already1@outlook.com",
		SecretKind:   "oauth_refresh",
		SecretCipher: cipher1,
		ClientID:     "pg-cid-1",
		Status:       "healthy",
		Note:         "pg-before-crash-1",
	}
	existing2 := models.RemoteConnection{
		OwnerID:      owner.ID,
		AccessMode:   models.RemoteAccessModeSelfBound,
		ProviderKind: "microsoft_graph",
		Address:      "pg-q60-already2@outlook.com",
		SecretKind:   "oauth_refresh",
		SecretCipher: cipher2,
		ClientID:     "pg-cid-2",
		Status:       "healthy",
		Note:         "pg-before-crash-2",
	}
	requirePG(t, conn.Create(&existing1).Error)
	requirePG(t, conn.Create(&existing2).Error)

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
		StartedAt:   &crashAt,
		CreatedAt:   crashAt,
		UpdatedAt:   crashAt,
	}
	requirePG(t, conn.Create(&oldJob).Error)
	requirePG(t, conn.Create(&[]models.RemoteImportLog{
		{JobID: oldJob.ID, OwnerID: owner.ID, Line: 1, Address: existing1.Address, Status: "created", ConnectionID: &existing1.ID, CreatedAt: crashAt},
		{JobID: oldJob.ID, OwnerID: owner.ID, Line: 2, Address: existing2.Address, Status: "created", ConnectionID: &existing2.ID, CreatedAt: crashAt},
	}).Error)

	h := &httpapi.Handler{
		Config: config.Config{
			DevMode:       false,
			PublicBaseURL: "https://mail.example.test",
			SessionSecret: "pg-t18-q60-session",
			FrontendDist:  t.TempDir(),
		},
		DB:          conn,
		APIKeys:     auth.APIKeyService{DB: conn, Calendar: cal},
		Sessions:    auth.NewSessionService("pg-t18-q60-session", conn),
		Secrets:     ciph,
		Hub:         events.NewHub(),
		RateLimiter: ratelimit.New(),
	}
	h.SetCalendarWithRecord(cal, calRow)
	router := httpapi.NewRouter(h)

	tok, err := h.Sessions.Create(owner.ID, owner.Role, time.Hour)
	requirePG(t, err)
	doReq := func(method, target string, body any) *httptest.ResponseRecorder {
		var r *bytes.Reader
		if body != nil {
			raw, mErr := json.Marshal(body)
			requirePG(t, mErr)
			r = bytes.NewReader(raw)
		} else {
			r = bytes.NewReader(nil)
		}
		req := httptest.NewRequestWithContext(t.Context(), method, target, r)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		req.Header.Set("Cookie", "jovemail_session="+tok)
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		req.Header.Set(httpapi.ConsoleContractHeader, httpapi.ConsoleContractVersion)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}

	payload := map[string]any{
		"family":      models.RemoteFamilyOutlook,
		"verify_live": false,
		"note":        "pg-resubmit-note",
		"concurrency": 2,
		"connections": []map[string]any{
			{"line": 1, "provider_kind": "microsoft_graph", "address": "pg-q60-already1@outlook.com", "secret": secret1Plain, "client_id": "pg-cid-1", "proxy_url": "http://u1:" + proxyPassPlain + "@proxy.example:8080"},
			{"line": 2, "provider_kind": "microsoft_graph", "address": "pg-q60-already2@outlook.com", "secret": secret2Plain, "client_id": "pg-cid-2", "proxy_url": "http://u2:" + proxyPassPlain + "@proxy.example:8080"},
			{"line": 3, "provider_kind": "microsoft_graph", "address": "pg-q60-fresh3@outlook.com", "secret": secret3Plain, "client_id": "pg-cid-3", "proxy_url": "http://u3:" + proxyPassPlain + "@proxy.example:8080"},
			{"line": 4, "provider_kind": "microsoft_graph", "address": "pg-q60-fresh4@outlook.com", "secret": secret4Plain, "client_id": "pg-cid-4", "proxy_url": "http://u4:" + proxyPassPlain + "@proxy.example:8080"},
		},
	}

	// 启动收尾前并发锁应返回 409。
	if preRec := doReq(http.MethodPost, "/api/remote-connections/import-jobs", payload); preRec.Code != http.StatusConflict {
		t.Fatalf("PG resubmit before CloseInterruptedImports = %d, want 409: %s", preRec.Code, preRec.Body.String())
	}

	// 1. 终结中断导入并校验零凭据残留。
	requirePG(t, jobs.CloseInterruptedImports(conn, now))
	var closedOld models.RemoteImportJob
	requirePG(t, conn.First(&closedOld, oldJob.ID).Error)
	if closedOld.Status != "failed" || closedOld.ReasonCode != jobs.ReasonCodeInterruptedByRestart ||
		closedOld.FinishedAt == nil || closedOld.Processed != 2 || closedOld.Created != 2 {
		t.Fatalf("PG closed old import job unexpected: %+v", closedOld)
	}
	assertNoPGImportSecrets(t, conn, secret1Plain, secret2Plain, secret3Plain, secret4Plain, proxyPassPlain, cipher1, cipher2)

	// 2. 原清单经真实 HTTP 重提：生成新任务 ID，跳过已存在 2 条、创建新 2 条。
	resubmitRec := doReq(http.MethodPost, "/api/remote-connections/import-jobs", payload)
	if resubmitRec.Code != http.StatusCreated {
		t.Fatalf("PG resubmit = %d, want 201: %s", resubmitRec.Code, resubmitRec.Body.String())
	}
	for _, needle := range []string{secret1Plain, secret2Plain, secret3Plain, secret4Plain, proxyPassPlain} {
		if strings.Contains(resubmitRec.Body.String(), needle) {
			t.Fatalf("PG resubmit response leaked %q", needle)
		}
	}
	var jobEnv struct {
		Data models.RemoteImportJob `json:"data"`
	}
	requirePG(t, json.Unmarshal(resubmitRec.Body.Bytes(), &jobEnv))
	newJobID := jobEnv.Data.ID
	if newJobID == 0 || newJobID == oldJob.ID {
		t.Fatalf("PG resubmit expected new job ID != %d, got %d", oldJob.ID, newJobID)
	}

	var doneNew models.RemoteImportJob
	waitPGCondition(t, 10*time.Second, "PG resubmitted import job terminal", func() bool {
		if err := conn.First(&doneNew, newJobID).Error; err != nil {
			return false
		}
		return doneNew.Status == "completed" || doneNew.Status == "failed" || doneNew.Status == "stopped"
	})
	if doneNew.Status != "completed" || doneNew.Total != 4 || doneNew.Processed != 4 ||
		doneNew.Skipped != 2 || doneNew.Created != 2 || doneNew.Failed != 0 || doneNew.FinishedAt == nil {
		t.Fatalf("PG resubmitted import job unexpected: %+v", doneNew)
	}

	// 3. 原任务记录未覆盖、已有连接未篡改、新连接加密入库、导入表仍零凭据。
	var preservedOld models.RemoteImportJob
	requirePG(t, conn.First(&preservedOld, oldJob.ID).Error)
	if preservedOld.Status != "failed" || preservedOld.ReasonCode != jobs.ReasonCodeInterruptedByRestart || preservedOld.Created != 2 {
		t.Fatalf("PG old interrupted job mutated: %+v", preservedOld)
	}

	var conns []models.RemoteConnection
	requirePG(t, conn.Where("owner_id = ?", owner.ID).Find(&conns).Error)
	if len(conns) != 4 {
		t.Fatalf("PG owner connections = %d, want 4", len(conns))
	}
	byAddr := make(map[string]models.RemoteConnection, len(conns))
	for _, c := range conns {
		byAddr[c.Address] = c
	}
	if byAddr["pg-q60-already1@outlook.com"].Note != "pg-before-crash-1" || byAddr["pg-q60-already2@outlook.com"].Note != "pg-before-crash-2" {
		t.Fatalf("PG existing connections mutated: %+v / %+v", byAddr["pg-q60-already1@outlook.com"], byAddr["pg-q60-already2@outlook.com"])
	}
	for _, freshAddr := range []string{"pg-q60-fresh3@outlook.com", "pg-q60-fresh4@outlook.com"} {
		c, exists := byAddr[freshAddr]
		if !exists || !strings.HasPrefix(c.SecretCipher, "v1:") || !strings.HasPrefix(c.ProxyURLCipher, "v1:") {
			t.Fatalf("PG fresh connection %s missing or unsealed: %+v", freshAddr, c)
		}
	}

	assertNoPGImportSecrets(
		t,
		conn,
		secret1Plain,
		secret2Plain,
		secret3Plain,
		secret4Plain,
		proxyPassPlain,
		cipher1,
		cipher2,
		byAddr["pg-q60-fresh3@outlook.com"].SecretCipher,
		byAddr["pg-q60-fresh4@outlook.com"].SecretCipher,
		byAddr["pg-q60-fresh3@outlook.com"].ProxyURLCipher,
		byAddr["pg-q60-fresh4@outlook.com"].ProxyURLCipher,
	)
}

// TestPostgresT18Q61ExportInterruptNoResumeAndResubmitFreshT0 在真实 PostgreSQL 16 下验证 Q61：
// 已进入 generation_started=true 的导出任务租约过期后由 RecoverExpiredExportJobs 置为终态 interrupted，
// 快照标 pending_delete，ExportWorker 绝不续跑且下载被拒无半成品；
// 改源数据后以新 request_id 重提生成独立新任务并产出新 T0 快照成品，原中断记录完好保留。
func TestPostgresT18Q61ExportInterruptNoResumeAndResubmitFreshT0(t *testing.T) {
	f := newPGT16Fixture(t)
	conn := f.conn

	buyer := models.User{
		Email:         "pg-t18-q61-buyer@example.test",
		PasswordHash:  "x",
		Role:          models.UserRoleUser,
		Enabled:       true,
		EmailVerified: true,
	}
	requirePG(t, conn.Create(&buyer).Error)
	plan := models.Plan{Code: "pg_q61_pro", Name: "PG Q61 Pro", PriceMonthlyCents: 1999, DurationDays: 30, IsActive: true, QuotaJSON: `{}`}
	requirePG(t, conn.Create(&plan).Error)

	o1 := models.Order{OrderNo: "PG-Q61-001", UserID: buyer.ID, PlanID: plan.ID, Kind: "plan", AmountCents: 1100, Status: models.OrderStatusPaid, Provider: models.PaymentProviderManual, CreatedAt: f.now.Add(-2 * time.Hour)}
	o2 := models.Order{OrderNo: "PG-Q61-002", UserID: buyer.ID, PlanID: plan.ID, Kind: "plan", AmountCents: 2200, Status: models.OrderStatusPaid, Provider: models.PaymentProviderManual, CreatedAt: f.now.Add(-time.Hour)}
	requirePG(t, conn.Create(&o1).Error)
	requirePG(t, conn.Create(&o2).Error)

	rootHdrs := f.headers(t, f.root)

	// 1. 经真实异步导出接口创建原导出任务并落盘真实 T0 快照。
	recOrig := f.doJSON(http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":   models.ExportResourceAdminOrders,
		"scope_mode": models.ExportScopeModeMatching,
		"columns":    []string{"order_no", "amount_cents"},
		"format":     models.ExportFormatCSV,
		"sort":       "order_no",
		"direction":  "asc",
		"request_id": "pg-t18-q61-orig",
	}, rootHdrs)
	if recOrig.Code != http.StatusAccepted {
		t.Fatalf("PG Q61 create orig export = %d, want 202: %s", recOrig.Code, recOrig.Body.String())
	}
	var origAcc struct {
		Data struct {
			ExportID string `json:"export_id"`
		} `json:"data"`
	}
	requirePG(t, json.Unmarshal(recOrig.Body.Bytes(), &origAcc))
	origIDUint64, err := strconv.ParseUint(origAcc.Data.ExportID, 10, 64)
	requirePG(t, err)
	origJobID := uint(origIDUint64)

	var origJob models.ExportJob
	requirePG(t, conn.First(&origJob, origJobID).Error)
	if origJob.SnapshotObjectID == nil || *origJob.SnapshotObjectID == 0 {
		t.Fatalf("PG Q61 orig export missing snapshot_object_id: %+v", origJob)
	}
	origSnapID := *origJob.SnapshotObjectID

	// 2. 推进至 running + generation_started=true 且租约已过期，模拟生成中途崩溃。
	startedAt := f.now.Add(-3 * time.Minute)
	expiredAt := f.now.Add(-30 * time.Second)
	requirePG(t, conn.Model(&models.ExportJob{}).Where("id = ?", origJobID).Updates(map[string]any{
		"status":             models.ExportStatusRunning,
		"generation_started": true,
		"lease_owner":        "pg-dead-q61-worker",
		"lease_fence":        2,
		"lease_expires_at":   expiredAt,
		"started_at":         startedAt,
		"revision":           gorm.Expr("revision + 1"),
	}).Error)

	// 3. 执行 RecoverExpiredExportJobs：必须收尾为 interrupted，快照标 pending_delete，Worker 绝不续跑，下载被拒。
	recovered, err := jobs.RecoverExpiredExportJobs(conn, f.clock.Now())
	requirePG(t, err)
	if recovered != 1 {
		t.Fatalf("PG Q61 RecoverExpiredExportJobs = %d, want 1", recovered)
	}

	var interruptedJob models.ExportJob
	requirePG(t, conn.First(&interruptedJob, origJobID).Error)
	if interruptedJob.Status != models.ExportStatusInterrupted ||
		interruptedJob.ReasonCode != models.ExportReasonGenerationInterrupted ||
		interruptedJob.FileStatus != models.ExportFileStatusUnavailable ||
		interruptedJob.FinishedAt == nil || interruptedJob.LeaseOwner != "" || interruptedJob.LeaseExpiresAt != nil {
		t.Fatalf("PG Q61 interrupted export state unexpected: %+v", interruptedJob)
	}

	var snapObj models.ExportObject
	requirePG(t, conn.First(&snapObj, origSnapID).Error)
	if snapObj.State != models.ExportObjectStatePendingDelete {
		t.Fatalf("PG Q61 interrupted snapshot state = %q, want pending_delete", snapObj.State)
	}

	worker := jobs.NewExportWorker(jobs.ExportWorkerConfig{
		DB:       conn,
		Store:    f.store,
		Clock:    f.clock,
		WorkerID: "pg-t18-q61-worker",
	})
	worked, err := worker.RunOnce(t.Context())
	requirePG(t, err)
	if worked {
		t.Fatal("PG Q61 ExportWorker unexpectedly resumed an interrupted export job")
	}

	dlOrig := f.doJSON(http.MethodGet, "/api/admin/exports/"+origAcc.Data.ExportID+"/download", nil, rootHdrs)
	if dlOrig.Code == http.StatusOK {
		t.Fatalf("PG Q61 download interrupted export unexpectedly returned 200: %s", dlOrig.Body.String())
	}
	if dlOrig.Code != http.StatusConflict {
		t.Fatalf("PG Q61 download interrupted export = %d, want 409: %s", dlOrig.Code, dlOrig.Body.String())
	}

	// 4. 修改源数据并推进时钟，使用新 request_id 重新提交导出 -> 独立新任务 + 新 T0 快照成品。
	requirePG(t, conn.Model(&o1).Update("amount_cents", 8888).Error)
	o3 := models.Order{OrderNo: "PG-Q61-003", UserID: buyer.ID, PlanID: plan.ID, Kind: "plan", AmountCents: 3300, Status: models.OrderStatusPaid, Provider: models.PaymentProviderManual, CreatedAt: f.now.Add(time.Minute)}
	requirePG(t, conn.Create(&o3).Error)
	f.clock.Advance(2 * time.Minute)

	recNew := f.doJSON(http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":   models.ExportResourceAdminOrders,
		"scope_mode": models.ExportScopeModeMatching,
		"columns":    []string{"order_no", "amount_cents"},
		"format":     models.ExportFormatCSV,
		"sort":       "order_no",
		"direction":  "asc",
		"request_id": "pg-t18-q61-resubmit",
	}, rootHdrs)
	if recNew.Code != http.StatusAccepted {
		t.Fatalf("PG Q61 resubmit export = %d, want 202: %s", recNew.Code, recNew.Body.String())
	}
	var newAcc struct {
		Data struct {
			ExportID string `json:"export_id"`
		} `json:"data"`
	}
	requirePG(t, json.Unmarshal(recNew.Body.Bytes(), &newAcc))
	if newAcc.Data.ExportID == origAcc.Data.ExportID {
		t.Fatalf("PG Q61 resubmit reused old export_id %s", origAcc.Data.ExportID)
	}

	workedNew, err := worker.RunOnce(t.Context())
	requirePG(t, err)
	if !workedNew {
		t.Fatal("PG Q61 worker did not execute resubmitted export")
	}

	dlNew := f.doJSON(http.MethodGet, "/api/admin/exports/"+newAcc.Data.ExportID+"/download", nil, rootHdrs)
	if dlNew.Code != http.StatusOK {
		t.Fatalf("PG Q61 download resubmitted export = %d, want 200: %s", dlNew.Code, dlNew.Body.String())
	}
	body := dlNew.Body.Bytes()
	if len(body) < 3 || body[0] != 0xEF || body[1] != 0xBB || body[2] != 0xBF {
		t.Fatal("PG Q61 resubmitted CSV missing UTF-8 BOM")
	}
	rows, err := csv.NewReader(bytes.NewReader(body[3:])).ReadAll()
	requirePG(t, err)
	if len(rows) != 4 ||
		rows[1][0] != "PG-Q61-001" || rows[1][1] != "88.88" ||
		rows[2][0] != "PG-Q61-002" || rows[2][1] != "22.00" ||
		rows[3][0] != "PG-Q61-003" || rows[3][1] != "33.00" {
		t.Fatalf("PG Q61 resubmitted fresh T0 CSV mismatch: %v", rows)
	}

	// 原中断任务历史记录完好保留。
	var stillInterrupted models.ExportJob
	requirePG(t, conn.First(&stillInterrupted, origJobID).Error)
	if stillInterrupted.Status != models.ExportStatusInterrupted || stillInterrupted.ReasonCode != models.ExportReasonGenerationInterrupted {
		t.Fatalf("PG Q61 original interrupted record mutated: %+v", stillInterrupted)
	}
}

// TestPostgresT18Q62Q63WorkerAppExportOfflineOnlineAndRootStatus 在真实 PostgreSQL 16 下验证 Q62+Q63 完整闭环：
// export 切为 external -> 离线时 Root 提交导出入队 waiting_worker，GET /api/admin/workers/status 对 Root 报离线待处理、
// 对非 Root 管理员与普通用户一律 404 -> 经真实 workerapp.PrepareWithOptions 启动 PG16 独立 export Worker
// -> 心跳上线、状态变健康、原导出单次发布完成并产生 runtime_events、下载校验字节与 SHA-256 一致。
func TestPostgresT18Q62Q63WorkerAppExportOfflineOnlineAndRootStatus(t *testing.T) {
	dbName := createTestDatabase(t)
	conn := connectPostgres(t, dbName)
	requirePG(t, appdb.AutoMigrate(conn))
	requirePG(t, appdb.EnsureWorkerRuntimeSchema(conn))
	workerConn := connectPostgres(t, dbName)

	now := time.Now().UTC().Truncate(time.Second)
	clk := newPGT16Clock(now)

	root := models.User{
		Email:         "pg-t18-q62-root@example.test",
		PasswordHash:  "x",
		Role:          models.UserRoleAdmin,
		IsRoot:        true,
		Enabled:       true,
		EmailVerified: true,
	}
	nonRootAdmin := models.User{
		Email:            "pg-t18-q62-admin@example.test",
		PasswordHash:     "x",
		Role:             models.UserRoleAdmin,
		AdminPermissions: models.AdminPermissions{models.AdminOverview, models.AdminOrders, models.AdminExports},
		Enabled:          true,
		EmailVerified:    true,
	}
	ordinary := models.User{
		Email:         "pg-t18-q62-user@example.test",
		PasswordHash:  "x",
		Role:          models.UserRoleUser,
		Enabled:       true,
		EmailVerified: true,
	}
	for _, u := range []*models.User{&root, &nonRootAdmin, &ordinary} {
		requirePG(t, conn.Create(u).Error)
	}

	cal, calRow, err := appdb.ConfirmSiteCalendar(conn, "Asia/Shanghai", &root.ID, models.SiteCalendarSourceInstall, now)
	requirePG(t, err)

	tmpRoot := t.TempDir()
	mStore, err := mailstore.New(filepath.Join(tmpRoot, "mail"))
	requirePG(t, err)
	eStore, err := exportstore.New(filepath.Join(tmpRoot, "exports"))
	requirePG(t, err)

	mailID, err := mStore.EnsureStorageIdentity()
	requirePG(t, err)
	requirePG(t, appdb.RegisterStorageIdentityRecord(conn, models.StorageKindMail, mailID, now))
	exportID, err := eStore.EnsureStorageIdentity()
	requirePG(t, err)
	requirePG(t, appdb.RegisterStorageIdentityRecord(conn, models.StorageKindExport, exportID, now))

	roleState, err := appdb.SyncWorkerRoleMode(conn, models.WorkerRoleExport, models.WorkerModeExternal, now)
	requirePG(t, err)
	if roleState.Mode != models.WorkerModeExternal || roleState.ConfigEpoch != 2 {
		t.Fatalf("PG Q62 export external state unexpected: %+v", roleState)
	}

	plan := models.Plan{Code: "pg_q62_pro", Name: "PG Q62 Pro", PriceMonthlyCents: 2999, DurationDays: 30, IsActive: true, QuotaJSON: `{}`}
	requirePG(t, conn.Create(&plan).Error)
	planBV, _, benefitErr := quota.PublishPlanBenefitVersionIfChanged(conn, &plan, root.ID, now)
	requirePG(t, benefitErr)
	requirePG(t, conn.Create(&[]models.Order{
		{OrderNo: "PG-Q62-001", UserID: ordinary.ID, PlanID: plan.ID, BenefitID: &planBV.ID, Kind: "plan", AmountCents: 1200, Status: models.OrderStatusPaid, Provider: models.PaymentProviderManual, CreatedAt: now.Add(-2 * time.Hour)},
		{OrderNo: "PG-Q62-002", UserID: ordinary.ID, PlanID: plan.ID, BenefitID: &planBV.ID, Kind: "plan", AmountCents: 3400, Status: models.OrderStatusPaid, Provider: models.PaymentProviderManual, CreatedAt: now.Add(-time.Hour)},
	}).Error)

	var rlStep atomic.Int64
	h := &httpapi.Handler{
		Config: config.Config{
			DevMode:           false,
			PublicBaseURL:     "https://mail.example.test",
			SessionSecret:     "pg-t18-q62-session",
			FrontendDist:      t.TempDir(),
			ExportStorageRoot: eStore.Root,
			ExportWorkerMode:  models.WorkerModeExternal,
		},
		DB:                conn,
		Sessions:          auth.NewSessionService("pg-t18-q62-session", conn),
		APIKeys:           auth.APIKeyService{DB: conn, Calendar: cal},
		Hub:               events.NewHub(),
		ExportStore:       eStore,
		ExportSyncMaxRows: 1,
		Clock:             clk,
		RateLimiter: ratelimit.NewWithOptions(ratelimit.Options{
			Now: func() time.Time {
				return now.Add(time.Duration(rlStep.Add(1)) * 10 * time.Second)
			},
		}),
	}
	h.SetCalendarWithRecord(cal, calRow)
	router := httpapi.NewRouter(h)

	sessionHdrs := func(u models.User) map[string]string {
		t.Helper()
		tok, sErr := h.Sessions.Create(u.ID, u.Role, time.Hour)
		requirePG(t, sErr)
		return map[string]string{
			"Cookie":                      "jovemail_session=" + tok,
			"Sec-Fetch-Site":              "same-origin",
			httpapi.ConsoleContractHeader: httpapi.ConsoleContractVersion,
		}
	}
	doJSON := func(method, target string, body any, hdrs map[string]string) *httptest.ResponseRecorder {
		var r *bytes.Reader
		if body != nil {
			raw, mErr := json.Marshal(body)
			requirePG(t, mErr)
			r = bytes.NewReader(raw)
		} else {
			r = bytes.NewReader(nil)
		}
		req := httptest.NewRequestWithContext(t.Context(), method, target, r)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		for k, v := range hdrs {
			req.Header.Set(k, v)
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}

	rootHdrs := sessionHdrs(root)
	adminHdrs := sessionHdrs(nonRootAdmin)
	userHdrs := sessionHdrs(ordinary)

	// 1. Worker 离线阶段：Root 提交导出必须落库 waiting_worker，且 /api/admin/workers/status 仅 Root 可见并报离线待处理。
	expRec := doJSON(http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":   models.ExportResourceAdminOrders,
		"scope_mode": models.ExportScopeModeMatching,
		"columns":    []string{"order_no", "amount_cents"},
		"format":     models.ExportFormatCSV,
		"sort":       "order_no",
		"direction":  "asc",
		"request_id": "pg-t18-q62-export",
	}, rootHdrs)
	if expRec.Code != http.StatusAccepted {
		t.Fatalf("PG Q62 submit export while worker offline = %d, want 202: %s", expRec.Code, expRec.Body.String())
	}
	var expAcc struct {
		Data struct {
			ExportID string `json:"export_id"`
			Status   string `json:"status"`
		} `json:"data"`
	}
	requirePG(t, json.Unmarshal(expRec.Body.Bytes(), &expAcc))
	if expAcc.Data.Status != models.ExportStatusWaitingWorker {
		t.Fatalf("PG Q62 export status while worker offline = %q, want waiting_worker", expAcc.Data.Status)
	}
	expIDUint64, err := strconv.ParseUint(expAcc.Data.ExportID, 10, 64)
	requirePG(t, err)
	expJobID := uint(expIDUint64)

	for label, hdrs := range map[string]map[string]string{
		"non_root_admin": adminHdrs,
		"ordinary_user":  userHdrs,
	} {
		denied := doJSON(http.MethodGet, "/api/admin/workers/status", nil, hdrs)
		if denied.Code != http.StatusNotFound {
			t.Fatalf("PG Q63 %s GET /api/admin/workers/status = %d, want 404: %s", label, denied.Code, denied.Body.String())
		}
	}

	fetchWorkerStatus := func() (httpapi.AdminWorkerStatusResponse, string) {
		t.Helper()
		rec := doJSON(http.MethodGet, "/api/admin/workers/status", nil, rootHdrs)
		if rec.Code != http.StatusOK {
			t.Fatalf("PG Q63 Root GET /api/admin/workers/status = %d, want 200: %s", rec.Code, rec.Body.String())
		}
		var env struct {
			Success bool                              `json:"success"`
			Data    httpapi.AdminWorkerStatusResponse `json:"data"`
		}
		requirePG(t, json.Unmarshal(rec.Body.Bytes(), &env))
		return env.Data, rec.Body.String()
	}
	findRole := func(resp httpapi.AdminWorkerStatusResponse, role string) httpapi.AdminWorkerRoleStatus {
		t.Helper()
		for _, r := range resp.Roles {
			if r.Role == role {
				return r
			}
		}
		t.Fatalf("role %q missing from worker status response: %+v", role, resp.Roles)
		return httpapi.AdminWorkerRoleStatus{}
	}

	offlineStatus, _ := fetchWorkerStatus()
	offlineExport := findRole(offlineStatus, models.WorkerRoleExport)
	if !offlineStatus.HasExternalRoles || !offlineStatus.HasOfflineExternalRoles ||
		!slices.Contains(offlineStatus.OfflineRoles, models.WorkerRoleExport) ||
		offlineExport.Mode != models.WorkerModeExternal || offlineExport.Online ||
		offlineExport.HealthyInstances != 0 || offlineExport.WaitingJobs < 1 {
		t.Fatalf("PG Q62/Q63 offline status unexpected: status=%+v exportRole=%+v", offlineStatus, offlineExport)
	}

	// 2. 通过真实 workerapp.PrepareWithOptions 启动 PG16 独立 export Worker（零 SESSION_SECRET / INBOX_TOKEN_SECRET / SECRET_ENCRYPTION_KEY）。
	// DatabaseURL 仅用于通过 ValidateWorker() 校验，实际运行复用下方显式注入的 workerConn。
	pgPort := strings.TrimSpace(os.Getenv("JOVEMAIL_TEST_PG_PORT"))
	if pgPort == "" {
		pgPort = "5432"
	}
	workerCfg := config.Config{
		DatabaseDriver:    "postgres",
		DatabaseURL:       fmt.Sprintf("postgres://jm_test@127.0.0.1:%s/%s", pgPort, dbName),
		DBMaxOpenConns:    4,
		DBMaxIdleConns:    2,
		ExportStorageRoot: eStore.Root,
		WorkerRoles:       models.WorkerRoleExport,
		WorkerID:          "pg-t18-export-worker-01",
	}
	rt, err := workerapp.PrepareWithOptions(t.Context(), workerCfg, workerapp.Options{
		Database:          workerConn,
		Clock:             clk,
		HeartbeatInterval: 40 * time.Millisecond,
		ExportPoll:        40 * time.Millisecond,
		ExportRecover:     200 * time.Millisecond,
		DrainTimeout:      5 * time.Second,
	})
	requirePG(t, err)

	workerCtx, cancelWorker := context.WithCancel(t.Context())
	runErrCh := make(chan error, 1)
	go func() {
		runErrCh <- rt.Run(workerCtx)
	}()
	stoppedWorker := false
	stopWorker := func() error {
		if stoppedWorker {
			return nil
		}
		stoppedWorker = true
		cancelWorker()
		runErr := <-runErrCh
		_ = rt.Close()
		return runErr
	}
	defer func() { _ = stopWorker() }()

	// 等待 WorkerInstance 上线、导出任务单次发布完成且跨进程 runtime_events 已落库。
	var completedJob models.ExportJob
	waitPGCondition(t, 10*time.Second, "PG standalone export worker ready, export published, and runtime event recorded", func() bool {
		var inst models.WorkerInstance
		if err := conn.Where("worker_id = ? AND status = ?", rt.WorkerID(), models.WorkerInstanceStatusReady).First(&inst).Error; err != nil {
			return false
		}
		if err := conn.First(&completedJob, expJobID).Error; err != nil {
			return false
		}
		if completedJob.Status != models.ExportStatusCompleted || completedJob.FileStatus != models.ExportFileStatusReady {
			return false
		}
		var taskEvtCount, notifEvtCount int64
		if err := conn.Model(&models.RuntimeEvent{}).
			Where("source_instance_id = ? AND topic = ?", rt.WorkerID(), models.RuntimeEventTopicTask).
			Count(&taskEvtCount).Error; err != nil {
			return false
		}
		if err := conn.Model(&models.RuntimeEvent{}).
			Where("source_instance_id = ? AND topic = ?", rt.WorkerID(), models.RuntimeEventTopicNotification).
			Count(&notifEvtCount).Error; err != nil {
			return false
		}
		return taskEvtCount >= 1 && notifEvtCount >= 1
	})

	// 推进时钟 1s，等待后台心跳循环自然将 worker_instances.last_heartbeat_at 推进至最新时间。
	clk.Advance(time.Second)
	var onlineInst models.WorkerInstance
	waitPGCondition(t, 5*time.Second, "PG standalone export worker heartbeat advanced", func() bool {
		if err := conn.Where("worker_id = ?", rt.WorkerID()).First(&onlineInst).Error; err != nil {
			return false
		}
		return onlineInst.Status == models.WorkerInstanceStatusReady && onlineInst.LastHeartbeatAt.UTC().Equal(clk.Now())
	})

	// 3. 验证 Root 查询 /api/admin/workers/status 已转为健康，且零实例 ID / 主机名泄露。
	onlineStatus, rawOnline := fetchWorkerStatus()
	onlineExport := findRole(onlineStatus, models.WorkerRoleExport)
	if !onlineStatus.HasExternalRoles || onlineStatus.HasOfflineExternalRoles || len(onlineStatus.OfflineRoles) != 0 ||
		!onlineExport.Online || onlineExport.HealthyInstances != 1 || onlineExport.WaitingJobs != 0 {
		t.Fatalf("PG Q62/Q63 online status unexpected: status=%+v exportRole=%+v", onlineStatus, onlineExport)
	}
	for _, forbidden := range []string{rt.WorkerID(), "hostname", "worker_id"} {
		if strings.Contains(rawOnline, forbidden) {
			t.Fatalf("PG Q63 worker status leaked %q: %s", forbidden, rawOnline)
		}
	}

	// 4. 验证原导出单次发布（恰好 1 个 artifact 对象）、跨进程 runtime_events 已落库且下载字节与内容完全一致。
	var artifactCount int64
	requirePG(t, conn.Model(&models.ExportObject{}).
		Where("job_id = ? AND purpose = ?", expJobID, models.ExportObjectPurposeArtifact).
		Count(&artifactCount).Error)
	if artifactCount != 1 {
		t.Fatalf("PG Q62 artifact object count = %d, want 1 (single publish)", artifactCount)
	}

	var runtimeEvents []models.RuntimeEvent
	requirePG(t, conn.Where("source_instance_id = ?", rt.WorkerID()).Order("id asc").Find(&runtimeEvents).Error)
	if len(runtimeEvents) == 0 {
		t.Fatal("PG Q62 expected runtime_events rows published by standalone export worker")
	}
	var sawTaskEvent bool
	for _, ev := range runtimeEvents {
		if strings.Contains(ev.ChannelKeys, "admin:all") {
			t.Fatalf("PG Q62 admin export runtime_event leaked to admin:all: %+v", ev)
		}
		if ev.Topic == models.RuntimeEventTopicTask {
			sawTaskEvent = true
		}
	}
	if !sawTaskEvent {
		t.Fatalf("PG Q62 runtime_events missing task topic event: %+v", runtimeEvents)
	}

	dlRec := doJSON(http.MethodGet, "/api/admin/exports/"+expAcc.Data.ExportID+"/download", nil, rootHdrs)
	if dlRec.Code != http.StatusOK {
		t.Fatalf("PG Q62 download published export = %d, want 200: %s", dlRec.Code, dlRec.Body.String())
	}
	dlBytes := dlRec.Body.Bytes()
	if int64(len(dlBytes)) != completedJob.ArtifactSizeBytes {
		t.Fatalf("PG Q62 download size = %d, want artifact_size_bytes=%d", len(dlBytes), completedJob.ArtifactSizeBytes)
	}
	sum := sha256.Sum256(dlBytes)
	if hex.EncodeToString(sum[:]) != completedJob.ArtifactSHA256 {
		t.Fatalf("PG Q62 download sha256 mismatch: got %s want %s", hex.EncodeToString(sum[:]), completedJob.ArtifactSHA256)
	}
	if len(dlBytes) < 3 || dlBytes[0] != 0xEF || dlBytes[1] != 0xBB || dlBytes[2] != 0xBF {
		t.Fatal("PG Q62 downloaded CSV missing UTF-8 BOM")
	}
	rows, err := csv.NewReader(bytes.NewReader(dlBytes[3:])).ReadAll()
	requirePG(t, err)
	if len(rows) != 3 ||
		rows[1][0] != "PG-Q62-001" || rows[1][1] != "12.00" ||
		rows[2][0] != "PG-Q62-002" || rows[2][1] != "34.00" {
		t.Fatalf("PG Q62 downloaded CSV mismatch: %v", rows)
	}

	// 5. 优雅停止独立 Worker 并核验实例转 stopped。
	requirePG(t, stopWorker())
	var stoppedInst models.WorkerInstance
	requirePG(t, conn.Where("worker_id = ?", rt.WorkerID()).First(&stoppedInst).Error)
	if stoppedInst.Status != models.WorkerInstanceStatusStopped || stoppedInst.StoppedAt == nil {
		t.Fatalf("PG Q62 stopped worker instance state unexpected: %+v", stoppedInst)
	}
}

// TestPostgresT18Q64ExportRepeatDownloadNoExtendAndGC 在真实 PostgreSQL 16 下验证 Q64：
// 过期前重复下载两次均 200 且 expires_at 丝毫不续期；越过 expires_at 但未清理时下载即刻 410 EXPORT_FILE_EXPIRED；
// 运行 RunExpiredExportCleanup + RunExportObjectGCCleanup 后物理成品文件安全删除、对象标 deleted，
// 而 export_jobs 历史记录完整保留（status=completed、file_status=expired）。
func TestPostgresT18Q64ExportRepeatDownloadNoExtendAndGC(t *testing.T) {
	f := newPGT16Fixture(t)
	conn := f.conn

	buyer := models.User{
		Email:         "pg-t18-q64-buyer@example.test",
		PasswordHash:  "x",
		Role:          models.UserRoleUser,
		Enabled:       true,
		EmailVerified: true,
	}
	requirePG(t, conn.Create(&buyer).Error)
	plan := models.Plan{Code: "pg_q64_pro", Name: "PG Q64 Pro", PriceMonthlyCents: 4999, DurationDays: 30, IsActive: true, QuotaJSON: `{}`}
	requirePG(t, conn.Create(&plan).Error)
	requirePG(t, conn.Create(&[]models.Order{
		{OrderNo: "PG-Q64-001", UserID: buyer.ID, PlanID: plan.ID, Kind: "plan", AmountCents: 5000, Status: models.OrderStatusPaid, Provider: models.PaymentProviderManual, CreatedAt: f.now.Add(-2 * time.Hour)},
		{OrderNo: "PG-Q64-002", UserID: buyer.ID, PlanID: plan.ID, Kind: "plan", AmountCents: 6000, Status: models.OrderStatusPaid, Provider: models.PaymentProviderManual, CreatedAt: f.now.Add(-time.Hour)},
	}).Error)

	rootHdrs := f.headers(t, f.root)
	recCreate := f.doJSON(http.MethodPost, "/api/admin/exports", map[string]any{
		"resource":   models.ExportResourceAdminOrders,
		"scope_mode": models.ExportScopeModeMatching,
		"columns":    []string{"order_no", "amount_cents"},
		"format":     models.ExportFormatCSV,
		"sort":       "order_no",
		"direction":  "asc",
		"request_id": "pg-t18-q64-export",
	}, rootHdrs)
	if recCreate.Code != http.StatusAccepted {
		t.Fatalf("PG Q64 create export = %d, want 202: %s", recCreate.Code, recCreate.Body.String())
	}
	var acc struct {
		Data struct {
			ExportID string `json:"export_id"`
		} `json:"data"`
	}
	requirePG(t, json.Unmarshal(recCreate.Body.Bytes(), &acc))
	jobIDUint64, err := strconv.ParseUint(acc.Data.ExportID, 10, 64)
	requirePG(t, err)
	jobID := uint(jobIDUint64)

	worker := jobs.NewExportWorker(jobs.ExportWorkerConfig{
		DB:       conn,
		Store:    f.store,
		Clock:    f.clock,
		WorkerID: "pg-t18-q64-worker",
	})
	worked, err := worker.RunOnce(t.Context())
	requirePG(t, err)
	if !worked {
		t.Fatal("PG Q64 worker did not publish export")
	}

	var published models.ExportJob
	requirePG(t, conn.First(&published, jobID).Error)
	if published.Status != models.ExportStatusCompleted || published.FileStatus != models.ExportFileStatusReady ||
		published.ExpiresAt == nil || published.ArtifactObjectID == nil || *published.ArtifactObjectID == 0 {
		t.Fatalf("PG Q64 published export unexpected: %+v", published)
	}
	origExpiresAt := published.ExpiresAt.UTC()
	artifactObjID := *published.ArtifactObjectID

	var artifactObj models.ExportObject
	requirePG(t, conn.First(&artifactObj, artifactObjID).Error)
	if artifactObj.State != models.ExportObjectStateActive {
		t.Fatalf("PG Q64 artifact initial state = %q, want active", artifactObj.State)
	}

	// 1. 过期前连续下载两次均 200，内容完全一致且 expires_at 绝不续期。
	f.clock.Advance(2 * time.Hour)
	dl1 := f.doJSON(http.MethodGet, "/api/admin/exports/"+acc.Data.ExportID+"/download", nil, rootHdrs)
	if dl1.Code != http.StatusOK {
		t.Fatalf("PG Q64 first download = %d, want 200: %s", dl1.Code, dl1.Body.String())
	}
	f.clock.Advance(5 * time.Hour)
	dl2 := f.doJSON(http.MethodGet, "/api/admin/exports/"+acc.Data.ExportID+"/download", nil, rootHdrs)
	if dl2.Code != http.StatusOK {
		t.Fatalf("PG Q64 second download = %d, want 200: %s", dl2.Code, dl2.Body.String())
	}
	if !bytes.Equal(dl1.Body.Bytes(), dl2.Body.Bytes()) {
		t.Fatal("PG Q64 repeated download bytes diverged")
	}
	var afterTwoDownloads models.ExportJob
	requirePG(t, conn.First(&afterTwoDownloads, jobID).Error)
	if afterTwoDownloads.ExpiresAt == nil || !afterTwoDownloads.ExpiresAt.UTC().Equal(origExpiresAt) {
		t.Fatalf("PG Q64 repeated downloads mutated expires_at: got %v want %v", afterTwoDownloads.ExpiresAt, origExpiresAt)
	}

	// 2. 推进时钟越过 expires_at 但尚未运行物理清理：下载即刻返回 410 EXPORT_FILE_EXPIRED，且物理文件仍在。
	f.clock.Advance(20 * time.Hour)
	dlExpired := f.doJSON(http.MethodGet, "/api/admin/exports/"+acc.Data.ExportID+"/download", nil, rootHdrs)
	if dlExpired.Code != http.StatusGone {
		t.Fatalf("PG Q64 download after expiry = %d, want 410: %s", dlExpired.Code, dlExpired.Body.String())
	}
	var expErr struct {
		Code string `json:"code"`
	}
	requirePG(t, json.Unmarshal(dlExpired.Body.Bytes(), &expErr))
	if expErr.Code != httpapi.ErrorCodeExportFileExpired {
		t.Fatalf("PG Q64 expired code = %q, want %q", expErr.Code, httpapi.ErrorCodeExportFileExpired)
	}
	preGCFile, _, preGCErr := f.store.Open(artifactObj.ObjectKey)
	requirePG(t, preGCErr)
	requirePG(t, preGCFile.Close())

	// 3. 执行 RunExpiredExportCleanup + RunExportObjectGCCleanup：物理文件安全删除、对象标 deleted、历史记录完整保留。
	expiredJobs, err := jobs.RunExpiredExportCleanup(conn, f.clock.Now())
	requirePG(t, err)
	if expiredJobs != 1 {
		t.Fatalf("PG Q64 RunExpiredExportCleanup = %d, want 1", expiredJobs)
	}
	deletedObjs, err := jobs.RunExportObjectGCCleanup(conn, f.store, f.clock.Now(), time.Hour)
	requirePG(t, err)
	if deletedObjs < 1 {
		t.Fatalf("PG Q64 RunExportObjectGCCleanup deleted = %d, want >= 1", deletedObjs)
	}

	var deletedArtifact models.ExportObject
	requirePG(t, conn.First(&deletedArtifact, artifactObjID).Error)
	if deletedArtifact.State != models.ExportObjectStateDeleted || deletedArtifact.LastError != "" {
		t.Fatalf("PG Q64 artifact after GC unexpected: %+v", deletedArtifact)
	}
	if _, _, openErr := f.store.Open(artifactObj.ObjectKey); !errors.Is(openErr, os.ErrNotExist) {
		t.Fatalf("PG Q64 expected physical artifact deleted (ErrNotExist), got err=%v", openErr)
	}

	var historyJob models.ExportJob
	requirePG(t, conn.First(&historyJob, jobID).Error)
	if historyJob.Status != models.ExportStatusCompleted ||
		historyJob.FileStatus != models.ExportFileStatusExpired ||
		historyJob.ReasonCode != models.ExportReasonFileExpired ||
		historyJob.ExpiresAt == nil || !historyJob.ExpiresAt.UTC().Equal(origExpiresAt) {
		t.Fatalf("PG Q64 export_jobs history unexpected after GC: %+v", historyJob)
	}

	// HTTP 详情接口也准确呈现 completed + expired + downloadable=false。
	detailRec := f.doJSON(http.MethodGet, "/api/admin/exports/"+acc.Data.ExportID, nil, rootHdrs)
	if detailRec.Code != http.StatusOK {
		t.Fatalf("PG Q64 GET export detail after GC = %d, want 200: %s", detailRec.Code, detailRec.Body.String())
	}
	var detailEnv struct {
		Data struct {
			Status       string `json:"status"`
			FileStatus   string `json:"file_status"`
			Downloadable bool   `json:"downloadable"`
		} `json:"data"`
	}
	requirePG(t, json.Unmarshal(detailRec.Body.Bytes(), &detailEnv))
	if detailEnv.Data.Status != models.ExportStatusCompleted || detailEnv.Data.FileStatus != models.ExportFileStatusExpired || detailEnv.Data.Downloadable {
		t.Fatalf("PG Q64 export detail DTO unexpected after GC: %+v", detailEnv.Data)
	}
}
