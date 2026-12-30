package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"jovemail/internal/auth"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"jovemail/internal/remotesync"
	"jovemail/internal/secret"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func newRemoteImportHandlerTest(t *testing.T) (*Handler, *models.User, *models.User) {
	t.Helper()
	handler, user, other := newRemoteHandlerTest(t)
	if sqlDB, err := handler.DB.DB(); err == nil {
		sqlDB.SetMaxOpenConns(1)
	}
	ciph, err := secret.New("remote-import-test-secret-key-012345")
	if err != nil {
		t.Fatal(err)
	}
	handler.Secrets = ciph
	handler.SetCalendar(localday.SystemLocal())
	if err := handler.DB.AutoMigrate(
		&models.RemoteImportJob{},
		&models.RemoteImportLog{},
		&models.RemoteConnectionGroup{},
		&models.RemoteConnectionTag{},
		&models.RemoteConnectionTagJoin{},
		&models.SystemMailPlaneSettings{},
	); err != nil {
		t.Fatal(err)
	}
	return handler, user, other
}

func waitImportJobTerminal(t *testing.T, db *gorm.DB, jobID uint) models.RemoteImportJob {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		var job models.RemoteImportJob
		if err := db.First(&job, jobID).Error; err != nil {
			t.Fatal(err)
		}
		if job.Status == "completed" || job.Status == "stopped" || job.Status == "failed" {
			return job
		}
		time.Sleep(15 * time.Millisecond)
	}
	var job models.RemoteImportJob
	_ = db.First(&job, jobID).Error
	t.Fatalf("import job %d did not reach terminal state in time: %+v", jobID, job)
	return job
}

func decodeImportJob(t *testing.T, body []byte) models.RemoteImportJob {
	t.Helper()
	var env struct {
		Data models.RemoteImportJob `json:"data"`
	}
	if err := json.Unmarshal(body, &env); err != nil {
		t.Fatalf("decode import job: %v body=%s", err, string(body))
	}
	return env.Data
}

func decodeImportJobs(t *testing.T, body []byte) []models.RemoteImportJob {
	t.Helper()
	var env struct {
		Data []models.RemoteImportJob `json:"data"`
	}
	if err := json.Unmarshal(body, &env); err != nil {
		t.Fatalf("decode import jobs: %v body=%s", err, string(body))
	}
	return env.Data
}

func decodeImportLogs(t *testing.T, body []byte) []models.RemoteImportLog {
	t.Helper()
	var env struct {
		Data []models.RemoteImportLog `json:"data"`
	}
	if err := json.Unmarshal(body, &env); err != nil {
		t.Fatalf("decode import logs: %v body=%s", err, string(body))
	}
	return env.Data
}

func seedImportJob(t *testing.T, h *Handler, ownerID uint, family, status string) models.RemoteImportJob {
	t.Helper()
	now := time.Now()
	job := models.RemoteImportJob{
		OwnerID:     ownerID,
		Family:      family,
		Status:      status,
		Total:       2,
		Processed:   1,
		Created:     1,
		Concurrency: 10,
		StartedAt:   &now,
	}
	if err := h.DB.Create(&job).Error; err != nil {
		t.Fatal(err)
	}
	return job
}

func TestRemoteImportJobFastImportWithGroupTagsNoteAndRedaction(t *testing.T) {
	handler, user, _ := newRemoteImportHandlerTest(t)
	group := models.RemoteConnectionGroup{OwnerID: user.ID, Family: models.RemoteFamilyOutlook, Name: "主号组"}
	if err := handler.DB.Create(&group).Error; err != nil {
		t.Fatal(err)
	}
	tag := models.RemoteConnectionTag{OwnerID: user.ID, Name: "重要", Color: "#2563eb"}
	if err := handler.DB.Create(&tag).Error; err != nil {
		t.Fatal(err)
	}

	payload := map[string]any{
		"family":      "outlook",
		"verify_live": false,
		"group_id":    group.ID,
		"tag_ids":     []uint{tag.ID},
		"note":        "批量导入备注",
		"concurrency": 4,
		"connections": []map[string]any{
			{
				"line":          1,
				"provider_kind": "microsoft_graph",
				"address":       "First@Outlook.com",
				"secret":        "plain-refresh-token-secret-1",
				"secret_kind":   "oauth_refresh",
				"client_id":     "cid-1",
				"proxy_url":     "http://{mail}:proxy-pass-999@proxy.example:8080",
				"display_name":  "一号箱",
			},
			{
				"line":          2,
				"provider_kind": "microsoft_graph",
				"address":       "second@outlook.com",
				"secret":        "plain-refresh-token-secret-2",
			},
		},
	}
	raw, _ := json.Marshal(payload)
	c, w := remoteContext(http.MethodPost, "/api/remote-connections/import-jobs", raw, user)
	handler.createRemoteImportJob(c)
	if w.Code != http.StatusCreated {
		t.Fatalf("create import job = %d body=%s", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), "plain-refresh-token-secret") || strings.Contains(w.Body.String(), "proxy-pass-999") {
		t.Fatalf("create response leaked secret: %s", w.Body.String())
	}
	createdJob := decodeImportJob(t, w.Body.Bytes())
	if createdJob.Total != 2 || createdJob.VerifyLive || createdJob.Family != "outlook" {
		t.Fatalf("unexpected job: %+v", createdJob)
	}

	done := waitImportJobTerminal(t, handler.DB, createdJob.ID)
	if done.Status != "completed" || done.Processed != 2 || done.Created != 2 || done.Failed != 0 || done.Skipped != 0 || done.FinishedAt == nil {
		t.Fatalf("unexpected completed job: %+v", done)
	}

	var conns []models.RemoteConnection
	if err := handler.DB.Preload("Tags").Where("owner_id = ?", user.ID).Order("address asc").Find(&conns).Error; err != nil {
		t.Fatal(err)
	}
	if len(conns) != 2 {
		t.Fatalf("expected 2 connections, got %d", len(conns))
	}
	if conns[0].Address != "first@outlook.com" || conns[0].GroupID == nil || *conns[0].GroupID != group.ID || conns[0].Note != "批量导入备注" {
		t.Fatalf("unexpected conn[0]: %+v", conns[0])
	}
	if len(conns[0].Tags) != 1 || conns[0].Tags[0].ID != tag.ID {
		t.Fatalf("expected tag attached, got %+v", conns[0].Tags)
	}
	if strings.Contains(conns[0].SecretCipher, "plain-refresh-token-secret-1") || !strings.HasPrefix(conns[0].SecretCipher, "v1:") {
		t.Fatalf("secret was not sealed with v1 cipher: %q", conns[0].SecretCipher)
	}
	if strings.Contains(conns[0].ProxyURLCipher, "proxy-pass-999") || !strings.HasPrefix(conns[0].ProxyURLCipher, "v1:") {
		t.Fatalf("proxy url was not sealed with v1 cipher: %q", conns[0].ProxyURLCipher)
	}

	// 验证日志不含任何明文凭据。
	lc, lw := remoteContext(http.MethodGet, fmt.Sprintf("/api/remote-connections/import-logs?family=outlook&job_id=%d", createdJob.ID), nil, user)
	handler.listRemoteImportLogs(lc)
	if lw.Code != http.StatusOK {
		t.Fatalf("list logs = %d body=%s", lw.Code, lw.Body.String())
	}
	if strings.Contains(lw.Body.String(), "plain-refresh-token-secret") || strings.Contains(lw.Body.String(), "proxy-pass-999") {
		t.Fatalf("logs leaked secret: %s", lw.Body.String())
	}
	logs := decodeImportLogs(t, lw.Body.Bytes())
	if len(logs) != 2 {
		t.Fatalf("logs len = %d, want 2", len(logs))
	}
	for _, row := range logs {
		if row.Status != "created" || row.ConnectionID == nil {
			t.Fatalf("unexpected log row: %+v", row)
		}
	}
}

func TestRemoteImportJobVerifyLiveSuccessRejectDegradedStorageAndQuotaRecovery(t *testing.T) {
	handler, user, _ := newRemoteImportHandlerTest(t)
	// Free 套餐限制 3 个远程连接：
	// 第 1 条 invalid -> 验活凭据失效剔除删除（释放名额！）
	// 第 2 条 good -> 验活成功拉信 4 封（占 1）
	// 第 3 条 timeout -> 验活网络超时保留标 degraded（占 2）
	// 第 4 条 storage_full -> 验活存储满保留标 storage_exhausted（占 3）
	// 第 5 条 over_quota -> 达到 3 上限 -> 记 quota_exceeded（不入库）
	if err := handler.DB.Create(&models.Plan{
		Code:      models.PlanCodeFree,
		Name:      "Free",
		IsActive:  true,
		QuotaJSON: `{"remote_connections":3}`,
	}).Error; err != nil {
		t.Fatal(err)
	}

	handler.remoteImportSyncFunc = func(ctx context.Context, connID, ownerID uint) (remotesync.Result, error) {
		var conn models.RemoteConnection
		if err := handler.DB.First(&conn, connID).Error; err != nil {
			return remotesync.Result{}, err
		}
		switch conn.Address {
		case "invalid@outlook.com":
			return remotesync.Result{}, &remotesync.GraphTokenError{
				StatusCode:  http.StatusBadRequest,
				Code:        "invalid_grant",
				Description: "AADSTS70000: token expired secret=should-not-leak",
			}
		case "good@outlook.com":
			return remotesync.Result{ConnectionID: connID, Status: "healthy", Imported: 4, Complete: true}, nil
		case "timeout@outlook.com":
			return remotesync.Result{ConnectionID: connID, Status: "degraded", Imported: 1}, errors.New("dial tcp 1.2.3.4:443: i/o timeout token=secret-net")
		case "storage@outlook.com":
			return remotesync.Result{ConnectionID: connID, Status: "healthy", Imported: 2, Complete: false, StoppedReason: "storage_exhausted"}, nil
		default:
			return remotesync.Result{ConnectionID: connID, Status: "healthy", Imported: 1, Complete: true}, nil
		}
	}

	// 顺序执行以确定性验证 5 类独立结果、凭据脱敏与失效账号名额回收；并发名额回收由下方顺序无关子用例专项覆盖。
	body, _ := json.Marshal(map[string]any{
		"family":      "outlook",
		"verify_live": true,
		"concurrency": 1,
		"connections": []map[string]any{
			{"line": 1, "provider_kind": "microsoft_graph", "address": "invalid@outlook.com", "secret": "bad-rt"},
			{"line": 2, "provider_kind": "microsoft_graph", "address": "good@outlook.com", "secret": "good-rt"},
			{"line": 3, "provider_kind": "microsoft_graph", "address": "timeout@outlook.com", "secret": "timeout-rt"},
			{"line": 4, "provider_kind": "microsoft_graph", "address": "storage@outlook.com", "secret": "storage-rt"},
			{"line": 5, "provider_kind": "microsoft_graph", "address": "overquota@outlook.com", "secret": "over-rt"},
		},
	})
	c, w := remoteContext(http.MethodPost, "/api/remote-connections/import-jobs", body, user)
	handler.createRemoteImportJob(c)
	if w.Code != http.StatusCreated {
		t.Fatalf("create = %d body=%s", w.Code, w.Body.String())
	}
	createdJob := decodeImportJob(t, w.Body.Bytes())
	done := waitImportJobTerminal(t, handler.DB, createdJob.ID)

	if done.Status != "completed" || done.Total != 5 || done.Processed != 5 {
		t.Fatalf("job status/total/processed = %+v", done)
	}
	// 3 条入库（good + timeout + storage），其中 degraded=1、storage_stopped=1；1 条 rejected；1 条 failed(quota_exceeded)。
	if done.Created != 3 || done.Rejected != 1 || done.Degraded != 1 || done.StorageStopped != 1 || done.Failed != 1 || done.Skipped != 0 {
		t.Fatalf("unexpected counters: %+v", done)
	}

	// 验证 invalid@outlook.com 与 overquota@outlook.com 不在库内，其余 3 条存在。
	var count int64
	if err := handler.DB.Model(&models.RemoteConnection{}).Where("owner_id = ?", user.ID).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 3 {
		t.Fatalf("stored connections = %d, want 3", count)
	}
	var invalidCount int64
	handler.DB.Model(&models.RemoteConnection{}).Where("owner_id = ? AND address = ?", user.ID, "invalid@outlook.com").Count(&invalidCount)
	if invalidCount != 0 {
		t.Fatalf("invalid connection should be deleted, got %d", invalidCount)
	}
	var timeoutConn models.RemoteConnection
	if err := handler.DB.Where("owner_id = ? AND address = ?", user.ID, "timeout@outlook.com").First(&timeoutConn).Error; err != nil {
		t.Fatalf("timeout connection should be preserved: %v", err)
	}
	if timeoutConn.Status != "degraded" || timeoutConn.LastError != "remote provider temporarily unavailable" || strings.Contains(timeoutConn.LastError, "secret-net") {
		t.Fatalf("timeout connection status/last_error = %q / %q", timeoutConn.Status, timeoutConn.LastError)
	}

	// 验证明细日志内容及敏感错误脱敏。
	lc, lw := remoteContext(http.MethodGet, fmt.Sprintf("/api/remote-connections/import-logs?family=outlook&job_id=%d", createdJob.ID), nil, user)
	handler.listRemoteImportLogs(lc)
	if strings.Contains(lw.Body.String(), "should-not-leak") || strings.Contains(lw.Body.String(), "secret-net") {
		t.Fatalf("import logs leaked raw provider error: %s", lw.Body.String())
	}
	logs := decodeImportLogs(t, lw.Body.Bytes())
	byAddr := make(map[string]models.RemoteImportLog, len(logs))
	for _, row := range logs {
		byAddr[row.Address] = row
	}
	if row := byAddr["invalid@outlook.com"]; row.Status != "rejected_invalid" || row.ConnectionID != nil || row.Error != "reauthorization required" {
		t.Fatalf("invalid log = %+v", row)
	}
	if row := byAddr["good@outlook.com"]; row.Status != "created" || row.ConnectionID == nil || row.ImportedMessages != 4 {
		t.Fatalf("good log = %+v", row)
	}
	if row := byAddr["timeout@outlook.com"]; row.Status != "degraded" || row.ConnectionID == nil || row.Error != "remote provider temporarily unavailable" {
		t.Fatalf("timeout log = %+v", row)
	}
	if row := byAddr["storage@outlook.com"]; row.Status != "storage_exhausted" || row.ConnectionID == nil || row.ImportedMessages != 2 || row.Error != "local storage exhausted" {
		t.Fatalf("storage log = %+v", row)
	}
	if row := byAddr["overquota@outlook.com"]; row.Status != "quota_exceeded" || row.ConnectionID != nil || row.Error != "远程邮箱连接数已达当前套餐上限" {
		t.Fatalf("quota log = %+v", row)
	}

	// only_issues=true 应过滤掉 created，仅返回其余 4 条。
	ic, iw := remoteContext(http.MethodGet, fmt.Sprintf("/api/remote-connections/import-logs?family=outlook&job_id=%d&only_issues=true", createdJob.ID), nil, user)
	handler.listRemoteImportLogs(ic)
	if iw.Code != http.StatusOK {
		t.Fatalf("only_issues status=%d body=%s", iw.Code, iw.Body.String())
	}
	issueLogs := decodeImportLogs(t, iw.Body.Bytes())
	if len(issueLogs) != 4 {
		t.Fatalf("only_issues len = %d, want 4: %+v", len(issueLogs), issueLogs)
	}
	for _, row := range issueLogs {
		if row.Status == "created" {
			t.Fatalf("only_issues included created row: %+v", row)
		}
	}

	// 并发名额回收专项验证（顺序无关）：配额 2、并发 10，2 条失效 + 2 条有效。
	// 无论 4 条 goroutine 以 24 种调度顺序中的哪一种抢占名额，两条有效账号都必须全部入库且零误判 quota_exceeded；
	// 若有效账号已先占满 2/2 配额且在途验活归零，剩余失效账号按配额上限记 quota_exceeded（不超额插库探测）。
	t.Run("concurrent_quota_recovery_on_invalid_reject", func(t *testing.T) {
		ch, cu, _ := newRemoteImportHandlerTest(t)
		freePlan := models.Plan{
			Code:      models.PlanCodeFree,
			Name:      "Free",
			IsActive:  true,
			QuotaJSON: `{"remote_connections":2}`,
		}
		if err := ch.DB.Create(&freePlan).Error; err != nil {
			t.Fatal(err)
		}
		if _, err := quota.CreateInitialPlanBenefitVersion(ch.DB, &freePlan, 0, time.Now().UTC()); err != nil {
			t.Fatal(err)
		}
		ch.remoteImportSyncFunc = func(ctx context.Context, connID, ownerID uint) (remotesync.Result, error) {
			var conn models.RemoteConnection
			if err := ch.DB.First(&conn, connID).Error; err != nil {
				return remotesync.Result{}, err
			}
			if strings.HasPrefix(conn.Address, "invalid-") {
				time.Sleep(20 * time.Millisecond)
				return remotesync.Result{}, &remotesync.GraphTokenError{
					StatusCode:  http.StatusBadRequest,
					Code:        "invalid_grant",
					Description: "expired",
				}
			}
			return remotesync.Result{ConnectionID: connID, Status: "healthy", Imported: 1, Complete: true}, nil
		}
		cBody, _ := json.Marshal(map[string]any{
			"family":      "outlook",
			"verify_live": true,
			"concurrency": 10,
			"connections": []map[string]any{
				{"line": 1, "provider_kind": "microsoft_graph", "address": "invalid-1@outlook.com", "secret": "bad-1"},
				{"line": 2, "provider_kind": "microsoft_graph", "address": "invalid-2@outlook.com", "secret": "bad-2"},
				{"line": 3, "provider_kind": "microsoft_graph", "address": "good-1@outlook.com", "secret": "good-1"},
				{"line": 4, "provider_kind": "microsoft_graph", "address": "good-2@outlook.com", "secret": "good-2"},
			},
		})
		cc, cw := remoteContext(http.MethodPost, "/api/remote-connections/import-jobs", cBody, cu)
		ch.createRemoteImportJob(cc)
		if cw.Code != http.StatusCreated {
			t.Fatalf("concurrent create = %d body=%s", cw.Code, cw.Body.String())
		}
		cDone := waitImportJobTerminal(t, ch.DB, decodeImportJob(t, cw.Body.Bytes()).ID)
		if cDone.Status != "completed" ||
			cDone.Total != 4 ||
			cDone.Processed != 4 ||
			cDone.Created != 2 ||
			cDone.Skipped != 0 ||
			cDone.Degraded != 0 ||
			cDone.StorageStopped != 0 ||
			cDone.Rejected+cDone.Failed != 2 {
			t.Fatalf("concurrent quota recovery counters = %+v, want created=2 and rejected+failed=2", cDone)
		}
		var stored int64
		if err := ch.DB.Model(&models.RemoteConnection{}).Where("owner_id = ?", cu.ID).Count(&stored).Error; err != nil {
			t.Fatal(err)
		}
		if stored != 2 {
			t.Fatalf("concurrent quota recovery stored = %d, want 2", stored)
		}
		var cLogs []models.RemoteImportLog
		if err := ch.DB.Where("job_id = ?", cDone.ID).Find(&cLogs).Error; err != nil {
			t.Fatal(err)
		}
		if len(cLogs) != 4 {
			t.Fatalf("concurrent quota recovery logs len = %d, want 4", len(cLogs))
		}
		cByAddr := make(map[string]models.RemoteImportLog, len(cLogs))
		for _, row := range cLogs {
			cByAddr[row.Address] = row
		}
		for _, addr := range []string{"good-1@outlook.com", "good-2@outlook.com"} {
			row, exists := cByAddr[addr]
			if !exists || row.Status != "created" || row.ConnectionID == nil {
				t.Fatalf("valid account %s log = %+v, want created with connection_id", addr, row)
			}
		}
		var rejectedLogs, quotaLogs int
		for _, addr := range []string{"invalid-1@outlook.com", "invalid-2@outlook.com"} {
			row, exists := cByAddr[addr]
			if !exists || row.ConnectionID != nil {
				t.Fatalf("invalid account %s log = %+v, want nil connection_id", addr, row)
			}
			switch row.Status {
			case "rejected_invalid":
				if row.Error != "reauthorization required" {
					t.Fatalf("invalid account %s rejected error = %q", addr, row.Error)
				}
				rejectedLogs++
			case "quota_exceeded":
				if row.Error != "远程邮箱连接数已达当前套餐上限" {
					t.Fatalf("invalid account %s quota error = %q", addr, row.Error)
				}
				quotaLogs++
			default:
				t.Fatalf("invalid account %s unexpected status = %+v", addr, row)
			}
		}
		if rejectedLogs != cDone.Rejected || quotaLogs != cDone.Failed {
			t.Fatalf("invalid logs breakdown rejected=%d quota=%d, counters=%+v", rejectedLogs, quotaLogs, cDone)
		}
	})

	// 确定性全量名额回收验证：配额 2、并发 10，3 条失效 + 1 条有效。
	// 因有效账号最多仅占 1/2 槽位、永不永久占满配额，无论何种调度顺序均必触发等待回收并固定得到 created=1、rejected=3、failed=0。
	t.Run("concurrent_quota_recovery_all_invalid_rejected", func(t *testing.T) {
		ch, cu, _ := newRemoteImportHandlerTest(t)
		freePlan := models.Plan{
			Code:      models.PlanCodeFree,
			Name:      "Free",
			IsActive:  true,
			QuotaJSON: `{"remote_connections":2}`,
		}
		if err := ch.DB.Create(&freePlan).Error; err != nil {
			t.Fatal(err)
		}
		if _, err := quota.CreateInitialPlanBenefitVersion(ch.DB, &freePlan, 0, time.Now().UTC()); err != nil {
			t.Fatal(err)
		}
		ch.remoteImportSyncFunc = func(ctx context.Context, connID, ownerID uint) (remotesync.Result, error) {
			var conn models.RemoteConnection
			if err := ch.DB.First(&conn, connID).Error; err != nil {
				return remotesync.Result{}, err
			}
			if strings.HasPrefix(conn.Address, "invalid-") {
				time.Sleep(20 * time.Millisecond)
				return remotesync.Result{}, &remotesync.GraphTokenError{
					StatusCode:  http.StatusBadRequest,
					Code:        "invalid_grant",
					Description: "expired",
				}
			}
			return remotesync.Result{ConnectionID: connID, Status: "healthy", Imported: 1, Complete: true}, nil
		}
		cBody, _ := json.Marshal(map[string]any{
			"family":      "outlook",
			"verify_live": true,
			"concurrency": 10,
			"connections": []map[string]any{
				{"line": 1, "provider_kind": "microsoft_graph", "address": "invalid-1@outlook.com", "secret": "bad-1"},
				{"line": 2, "provider_kind": "microsoft_graph", "address": "invalid-2@outlook.com", "secret": "bad-2"},
				{"line": 3, "provider_kind": "microsoft_graph", "address": "invalid-3@outlook.com", "secret": "bad-3"},
				{"line": 4, "provider_kind": "microsoft_graph", "address": "good-1@outlook.com", "secret": "good-1"},
			},
		})
		cc, cw := remoteContext(http.MethodPost, "/api/remote-connections/import-jobs", cBody, cu)
		ch.createRemoteImportJob(cc)
		if cw.Code != http.StatusCreated {
			t.Fatalf("concurrent create = %d body=%s", cw.Code, cw.Body.String())
		}
		cDone := waitImportJobTerminal(t, ch.DB, decodeImportJob(t, cw.Body.Bytes()).ID)
		if cDone.Status != "completed" ||
			cDone.Total != 4 ||
			cDone.Processed != 4 ||
			cDone.Created != 1 ||
			cDone.Rejected != 3 ||
			cDone.Failed != 0 ||
			cDone.Skipped != 0 ||
			cDone.Degraded != 0 ||
			cDone.StorageStopped != 0 {
			t.Fatalf("deterministic quota recovery counters = %+v, want created=1 rejected=3 failed=0", cDone)
		}
		var stored int64
		if err := ch.DB.Model(&models.RemoteConnection{}).Where("owner_id = ?", cu.ID).Count(&stored).Error; err != nil {
			t.Fatal(err)
		}
		if stored != 1 {
			t.Fatalf("deterministic quota recovery stored = %d, want 1", stored)
		}
		var cLogs []models.RemoteImportLog
		if err := ch.DB.Where("job_id = ?", cDone.ID).Find(&cLogs).Error; err != nil {
			t.Fatal(err)
		}
		if len(cLogs) != 4 {
			t.Fatalf("deterministic quota recovery logs len = %d, want 4", len(cLogs))
		}
		cByAddr := make(map[string]models.RemoteImportLog, len(cLogs))
		for _, row := range cLogs {
			cByAddr[row.Address] = row
		}
		if row, exists := cByAddr["good-1@outlook.com"]; !exists || row.Status != "created" || row.ConnectionID == nil {
			t.Fatalf("deterministic good-1 log = %+v, want created", row)
		}
		for _, addr := range []string{"invalid-1@outlook.com", "invalid-2@outlook.com", "invalid-3@outlook.com"} {
			if row, exists := cByAddr[addr]; !exists || row.Status != "rejected_invalid" || row.ConnectionID != nil || row.Error != "reauthorization required" {
				t.Fatalf("deterministic %s log = %+v, want rejected_invalid", addr, row)
			}
		}
	})
}

func TestRemoteImportJobSkipsInBatchAndExistingDBDuplicates(t *testing.T) {
	handler, user, _ := newRemoteImportHandlerTest(t)
	existing := models.RemoteConnection{
		OwnerID: user.ID, ProviderKind: "gmail_imap", Address: "already@gmail.com",
		Status: "healthy", SecretKind: "app_password", SecretCipher: "v1:keep", Note: "original-note",
	}
	if err := handler.DB.Create(&existing).Error; err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(map[string]any{
		"family":      "gmail",
		"verify_live": false,
		"note":        "new-note",
		"connections": []map[string]any{
			{"line": 1, "provider_kind": "gmail_imap", "address": "already@gmail.com", "secret": "p1"},
			{"line": 2, "provider_kind": "gmail_imap", "address": "fresh@gmail.com", "secret": "p2"},
			{"line": 3, "provider_kind": "gmail_imap", "address": "FRESH@GMAIL.COM", "secret": "p3"},
		},
	})
	c, w := remoteContext(http.MethodPost, "/api/remote-connections/import-jobs", body, user)
	handler.createRemoteImportJob(c)
	if w.Code != http.StatusCreated {
		t.Fatalf("create = %d body=%s", w.Code, w.Body.String())
	}
	done := waitImportJobTerminal(t, handler.DB, decodeImportJob(t, w.Body.Bytes()).ID)
	if done.Status != "completed" || done.Processed != 3 || done.Created != 1 || done.Skipped != 2 || done.Failed != 0 {
		t.Fatalf("unexpected dedupe job: %+v", done)
	}
	// 确认已有连接未被覆盖。
	var reloaded models.RemoteConnection
	if err := handler.DB.First(&reloaded, existing.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.Note != "original-note" {
		t.Fatalf("existing connection note mutated to %q", reloaded.Note)
	}
}

func TestRemoteImportJobConflictWhenAnotherRunning(t *testing.T) {
	handler, user, other := newRemoteImportHandlerTest(t)
	_ = seedImportJob(t, handler, user.ID, "gmail", "running")

	body := []byte(`{"family":"outlook","connections":[{"provider_kind":"microsoft_graph","address":"a@outlook.com","secret":"rt"}]}`)
	c, w := remoteContext(http.MethodPost, "/api/remote-connections/import-jobs", body, user)
	handler.createRemoteImportJob(c)
	if w.Code != http.StatusConflict {
		t.Fatalf("expected 409 conflict for same user active job, got %d body=%s", w.Code, w.Body.String())
	}

	// 其他用户不受影响。
	c2, w2 := remoteContext(http.MethodPost, "/api/remote-connections/import-jobs", body, other)
	handler.createRemoteImportJob(c2)
	if w2.Code != http.StatusCreated {
		t.Fatalf("other user should create job, got %d body=%s", w2.Code, w2.Body.String())
	}
	waitImportJobTerminal(t, handler.DB, decodeImportJob(t, w2.Body.Bytes()).ID)
}

func TestRemoteImportJobStopInterruptsRemainingItems(t *testing.T) {
	handler, user, _ := newRemoteImportHandlerTest(t)
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	var once sync.Once
	handler.remoteImportSyncFunc = func(ctx context.Context, connID, ownerID uint) (remotesync.Result, error) {
		once.Do(func() { started <- struct{}{} })
		<-release
		return remotesync.Result{ConnectionID: connID, Status: "healthy", Complete: true}, nil
	}

	body, _ := json.Marshal(map[string]any{
		"family":      "outlook",
		"verify_live": true,
		"concurrency": 1,
		"connections": []map[string]any{
			{"line": 1, "provider_kind": "microsoft_graph", "address": "stop1@outlook.com", "secret": "rt1"},
			{"line": 2, "provider_kind": "microsoft_graph", "address": "stop2@outlook.com", "secret": "rt2"},
			{"line": 3, "provider_kind": "microsoft_graph", "address": "stop3@outlook.com", "secret": "rt3"},
		},
	})
	c, w := remoteContext(http.MethodPost, "/api/remote-connections/import-jobs", body, user)
	handler.createRemoteImportJob(c)
	if w.Code != http.StatusCreated {
		t.Fatalf("create = %d body=%s", w.Code, w.Body.String())
	}
	job := decodeImportJob(t, w.Body.Bytes())
	<-started

	sc, sw := remoteContext(http.MethodPost, "/api/remote-connections/import-jobs/"+itoa(job.ID)+"/stop?family=outlook", nil, user)
	sc.Params = gin.Params{{Key: "id", Value: itoa(job.ID)}}
	handler.stopRemoteImportJob(sc)
	if sw.Code != http.StatusOK {
		t.Fatalf("stop status = %d body=%s", sw.Code, sw.Body.String())
	}
	close(release)

	done := waitImportJobTerminal(t, handler.DB, job.ID)
	if done.Status != "stopped" || !done.StopRequested || done.Processed != 1 || done.Created != 1 || done.FinishedAt == nil {
		t.Fatalf("stopped job = %+v, want stopped with processed=1", done)
	}
}

func TestRemoteImportStreamDrainsAllLogsBeforeDoneAndCursorPagination(t *testing.T) {
	for _, fault := range []bool{false, true} {
		t.Run(fmt.Sprint(fault), func(t *testing.T) {
			handler, user, _ := newRemoteImportHandlerTest(t)
			job := models.RemoteImportJob{
				OwnerID: user.ID, Family: "outlook", Status: "completed",
				Total: 250, Processed: 250, Created: 250,
			}
			if err := handler.DB.Create(&job).Error; err != nil {
				t.Fatal(err)
			}
			logs := make([]models.RemoteImportLog, job.Total)
			for i := range logs {
				logs[i] = models.RemoteImportLog{
					JobID: job.ID, OwnerID: user.ID, Line: i + 1,
					Address: fmt.Sprintf("u%d@outlook.com", i+1), Status: "created",
				}
			}
			if err := handler.DB.CreateInBatches(&logs, 50).Error; err != nil {
				t.Fatal(err)
			}
			if fault {
				calls := 0
				if err := handler.DB.Callback().Query().Before("gorm:query").Register("test:interrupt_import_logs", func(tx *gorm.DB) {
					if tx.Statement.Table == "remote_import_logs" {
						calls++
						if calls == 2 {
							tx.AddError(errors.New("private import query failure"))
						}
					}
				}); err != nil {
					t.Fatal(err)
				}
			}
			c, w := remoteContext(http.MethodGet, "/stream?family=outlook", nil, user)
			c.Params = gin.Params{{Key: "id", Value: itoa(job.ID)}}
			handler.streamRemoteImportJob(c)
			body := w.Body.String()
			if fault {
				if strings.Contains(body, "event: done") || strings.Contains(body, "private import query failure") || strings.Count(body, "event: log\n") != 100 {
					t.Fatalf("interruption misreported or exposed")
				}
				return
			}
			n := 0
			for _, frame := range strings.Split(body, "\n\n") {
				if strings.HasPrefix(frame, "event: log\n") {
					var row models.RemoteImportLog
					if err := json.Unmarshal([]byte(strings.TrimPrefix(frame, "event: log\ndata: ")), &row); err != nil {
						t.Fatal(err)
					}
					if row.Line != n+1 {
						t.Fatalf("wrong order at %d: line=%d", n, row.Line)
					}
					n++
				}
				if strings.HasPrefix(frame, "event: done") && n != job.Total {
					t.Fatalf("done emitted after %d of %d logs", n, job.Total)
				}
			}
			if n != 250 || strings.Count(body, "event: done") != 1 {
				t.Fatalf("incomplete stream: %d", n)
			}

			// before_id 游标分页验证。
			pc, pw := remoteContext(http.MethodGet, fmt.Sprintf("/logs?family=outlook&job_id=%d&before_id=%d&limit=100", job.ID, logs[100].ID), nil, user)
			handler.listRemoteImportLogs(pc)
			page := decodeImportLogs(t, pw.Body.Bytes())
			if len(page) != 100 || page[0].ID != logs[99].ID || page[99].ID != logs[0].ID {
				t.Fatalf("before_id cursor mismatch: len=%d", len(page))
			}
		})
	}
}

func TestRemoteImportJobOwnerAndFamilyIsolation404(t *testing.T) {
	handler, user, other := newRemoteImportHandlerTest(t)
	gmailJob := seedImportJob(t, handler, user.ID, "gmail", "running")
	outlookJob := seedImportJob(t, handler, user.ID, "outlook", "running")
	if err := handler.DB.Create(&models.RemoteImportLog{
		JobID: gmailJob.ID, OwnerID: user.ID, Line: 1, Address: "a@gmail.com", Status: "created",
	}).Error; err != nil {
		t.Fatal(err)
	}

	// get: 跨 family / 跨 owner -> 404
	c, w := remoteContext(http.MethodGet, "/?family=outlook", nil, user)
	c.Params = gin.Params{{Key: "id", Value: itoa(gmailJob.ID)}}
	handler.getRemoteImportJob(c)
	if w.Code != http.StatusNotFound {
		t.Fatalf("wrong family get = %d, want 404", w.Code)
	}
	c, w = remoteContext(http.MethodGet, "/?family=gmail", nil, other)
	c.Params = gin.Params{{Key: "id", Value: itoa(gmailJob.ID)}}
	handler.getRemoteImportJob(c)
	if w.Code != http.StatusNotFound {
		t.Fatalf("other owner get = %d, want 404", w.Code)
	}

	// stop: 跨 family / 跨 owner -> 404
	c, w = remoteContext(http.MethodPost, "/?family=gmail", nil, user)
	c.Params = gin.Params{{Key: "id", Value: itoa(outlookJob.ID)}}
	handler.stopRemoteImportJob(c)
	if w.Code != http.StatusNotFound {
		t.Fatalf("wrong family stop = %d, want 404", w.Code)
	}
	c, w = remoteContext(http.MethodPost, "/?family=gmail", nil, other)
	c.Params = gin.Params{{Key: "id", Value: itoa(gmailJob.ID)}}
	handler.stopRemoteImportJob(c)
	if w.Code != http.StatusNotFound {
		t.Fatalf("other owner stop = %d, want 404", w.Code)
	}

	// stream: 跨 family / 跨 owner -> 404
	c, w = remoteContext(http.MethodGet, "/?family=outlook", nil, user)
	c.Params = gin.Params{{Key: "id", Value: itoa(gmailJob.ID)}}
	handler.streamRemoteImportJob(c)
	if w.Code != http.StatusNotFound {
		t.Fatalf("wrong family stream = %d, want 404", w.Code)
	}
	c, w = remoteContext(http.MethodGet, "/?family=gmail", nil, other)
	c.Params = gin.Params{{Key: "id", Value: itoa(gmailJob.ID)}}
	handler.streamRemoteImportJob(c)
	if w.Code != http.StatusNotFound {
		t.Fatalf("other owner stream = %d, want 404", w.Code)
	}

	// logs: 跨 family / 跨 owner -> 404
	c, w = remoteContext(http.MethodGet, "/?family=outlook&job_id="+itoa(gmailJob.ID), nil, user)
	handler.listRemoteImportLogs(c)
	if w.Code != http.StatusNotFound {
		t.Fatalf("wrong family logs = %d, want 404", w.Code)
	}
	c, w = remoteContext(http.MethodGet, "/?family=gmail&job_id="+itoa(gmailJob.ID), nil, other)
	handler.listRemoteImportLogs(c)
	if w.Code != http.StatusNotFound {
		t.Fatalf("other owner logs = %d, want 404", w.Code)
	}

	// list: 严格按 family 过滤后再 limit
	c, w = remoteContext(http.MethodGet, "/?family=gmail&limit=10", nil, user)
	handler.listRemoteImportJobs(c)
	if w.Code != http.StatusOK {
		t.Fatalf("list jobs = %d body=%s", w.Code, w.Body.String())
	}
	jobs := decodeImportJobs(t, w.Body.Bytes())
	if len(jobs) != 1 || jobs[0].ID != gmailJob.ID {
		t.Fatalf("list jobs leaked other family: %+v", jobs)
	}
}

func TestRemoteImportJobValidationLimitsAndBodySize(t *testing.T) {
	handler, user, other := newRemoteImportHandlerTest(t)

	// 超 10000 条 -> 400
	items := make([]map[string]any, models.RemoteImportJobMaxItems+1)
	for i := range items {
		items[i] = map[string]any{"provider_kind": "gmail_imap", "address": "a@g.com", "secret": "s"}
	}
	overLimitBody, _ := json.Marshal(map[string]any{"family": "gmail", "connections": items})
	c, w := remoteContext(http.MethodPost, "/api/remote-connections/import-jobs", overLimitBody, user)
	handler.createRemoteImportJob(c)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("over 10000 items = %d, want 400: %s", w.Code, w.Body.String())
	}

	// 请求体超 10 MiB -> 413
	hugePad := strings.Repeat("x", models.RemoteImportMaxBodyBytes+1024)
	hugeBody := []byte(`{"family":"gmail","note":"` + hugePad + `","connections":[{"provider_kind":"gmail_imap","address":"a@gmail.com","secret":"s"}]}`)
	c, w = remoteContext(http.MethodPost, "/api/remote-connections/import-jobs", hugeBody, user)
	handler.createRemoteImportJob(c)
	if w.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("body > 10 MiB = %d, want 413: %s", w.Code, w.Body.String())
	}

	// 跨 family 的 group_id / 其他人的 tag_ids -> 400
	outlookGroup := models.RemoteConnectionGroup{OwnerID: user.ID, Family: "outlook", Name: "o"}
	otherTag := models.RemoteConnectionTag{OwnerID: other.ID, Name: "theirs"}
	if err := handler.DB.Create(&outlookGroup).Error; err != nil {
		t.Fatal(err)
	}
	if err := handler.DB.Create(&otherTag).Error; err != nil {
		t.Fatal(err)
	}
	badGroupBody, _ := json.Marshal(map[string]any{
		"family":      "gmail",
		"group_id":    outlookGroup.ID,
		"connections": []map[string]any{{"provider_kind": "gmail_imap", "address": "a@gmail.com", "secret": "s"}},
	})
	c, w = remoteContext(http.MethodPost, "/api/remote-connections/import-jobs", badGroupBody, user)
	handler.createRemoteImportJob(c)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("wrong family group_id = %d, want 400", w.Code)
	}
	badTagBody, _ := json.Marshal(map[string]any{
		"family":      "gmail",
		"tag_ids":     []uint{otherTag.ID},
		"connections": []map[string]any{{"provider_kind": "gmail_imap", "address": "a@gmail.com", "secret": "s"}},
	})
	c, w = remoteContext(http.MethodPost, "/api/remote-connections/import-jobs", badTagBody, user)
	handler.createRemoteImportJob(c)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("foreign tag_id = %d, want 400", w.Code)
	}
}

func TestRemoteImportJobRootExemptAndAdminPlusFloor(t *testing.T) {
	handler, _, _ := newRemoteImportHandlerTest(t)
	if err := handler.DB.Create(&models.Plan{
		Code: models.PlanCodeFree, Name: "Free", IsActive: true, QuotaJSON: `{"remote_connections":1}`,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := handler.DB.Create(&models.Plan{
		Code: models.PlanCodePlus, Name: "Plus", IsActive: true, QuotaJSON: `{"remote_connections":3}`,
	}).Error; err != nil {
		t.Fatal(err)
	}

	rootUser := &models.User{Email: "root@example.test", PasswordHash: "x", Role: models.UserRoleAdmin, IsRoot: true, Enabled: true}
	adminUser := &models.User{
		Email:            "admin-floor@example.test",
		PasswordHash:     "x",
		Role:             models.UserRoleAdmin,
		AdminPermissions: models.AdminPermissions{models.AdminOverview},
		IsRoot:           false,
		Enabled:          true,
	}
	if err := handler.DB.Create(rootUser).Error; err != nil {
		t.Fatal(err)
	}
	if err := handler.DB.Create(adminUser).Error; err != nil {
		t.Fatal(err)
	}

	// 普通管理员无套餐时享受 Plus 保底（3 条），提交 4 条应创建 3 条 + 1 条 quota_exceeded。
	adminBody, _ := json.Marshal(map[string]any{
		"family":      "gmail",
		"verify_live": false,
		"connections": []map[string]any{
			{"line": 1, "provider_kind": "gmail_imap", "address": "ad1@gmail.com", "secret": "s1"},
			{"line": 2, "provider_kind": "gmail_imap", "address": "ad2@gmail.com", "secret": "s2"},
			{"line": 3, "provider_kind": "gmail_imap", "address": "ad3@gmail.com", "secret": "s3"},
			{"line": 4, "provider_kind": "gmail_imap", "address": "ad4@gmail.com", "secret": "s4"},
		},
	})
	c, w := remoteContext(http.MethodPost, "/api/remote-connections/import-jobs", adminBody, adminUser)
	handler.createRemoteImportJob(c)
	if w.Code != http.StatusCreated {
		t.Fatalf("admin create = %d body=%s", w.Code, w.Body.String())
	}
	adminDone := waitImportJobTerminal(t, handler.DB, decodeImportJob(t, w.Body.Bytes()).ID)
	if adminDone.Created != 3 || adminDone.Failed != 1 {
		t.Fatalf("admin Plus floor job = %+v, want created=3 failed=1", adminDone)
	}

	// 唯一 Root 豁免持有总数限制，提交 4 条全部成功。
	rootBody, _ := json.Marshal(map[string]any{
		"family":      "gmail",
		"verify_live": false,
		"connections": []map[string]any{
			{"line": 1, "provider_kind": "gmail_imap", "address": "rt1@gmail.com", "secret": "s1"},
			{"line": 2, "provider_kind": "gmail_imap", "address": "rt2@gmail.com", "secret": "s2"},
			{"line": 3, "provider_kind": "gmail_imap", "address": "rt3@gmail.com", "secret": "s3"},
			{"line": 4, "provider_kind": "gmail_imap", "address": "rt4@gmail.com", "secret": "s4"},
		},
	})
	c2, w2 := remoteContext(http.MethodPost, "/api/remote-connections/import-jobs", rootBody, rootUser)
	handler.createRemoteImportJob(c2)
	if w2.Code != http.StatusCreated {
		t.Fatalf("root create = %d body=%s", w2.Code, w2.Body.String())
	}
	rootDone := waitImportJobTerminal(t, handler.DB, decodeImportJob(t, w2.Body.Bytes()).ID)
	if rootDone.Created != 4 || rootDone.Failed != 0 {
		t.Fatalf("root exempt job = %+v, want created=4 failed=0", rootDone)
	}
}

func TestRecordImportOutcomeAtomicityAndLateGuard(t *testing.T) {
	handler, user, _ := newRemoteImportHandlerTest(t)
	job := models.RemoteImportJob{OwnerID: user.ID, Family: "gmail", Status: "running", Total: 1}
	if err := handler.DB.Create(&job).Error; err != nil {
		t.Fatal(err)
	}
	// 注入日志写入失败触发器，确认计数回滚。
	if err := handler.DB.Exec(`CREATE TRIGGER reject_import_log BEFORE INSERT ON remote_import_logs
		BEGIN SELECT RAISE(ABORT, 'forced import log failure'); END`).Error; err != nil {
		t.Fatal(err)
	}
	row := models.RemoteImportLog{JobID: job.ID, OwnerID: user.ID, Line: 1, Address: "a@gmail.com", Status: "created"}
	if err := handler.recordImportOutcome(&row); err == nil || !strings.Contains(err.Error(), "forced import log failure") {
		t.Fatalf("expected forced error, got %v", err)
	}
	var reloaded models.RemoteImportJob
	if err := handler.DB.First(&reloaded, job.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.Processed != 0 || reloaded.Created != 0 {
		t.Fatalf("counters were not rolled back: %+v", reloaded)
	}

	// 终态后迟到结果必须被拒绝。
	stopped := models.RemoteImportJob{OwnerID: user.ID, Family: "gmail", Status: "stopped", Total: 2}
	if err := handler.DB.Create(&stopped).Error; err != nil {
		t.Fatal(err)
	}
	late := models.RemoteImportLog{JobID: stopped.ID, OwnerID: user.ID, Line: 1, Address: "b@gmail.com", Status: "created"}
	if err := handler.recordImportOutcome(&late); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("late outcome err = %v, want record not found", err)
	}
}

func TestDeleteUserCascadesRemoteImportJobsAndLogs(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	victim := models.User{
		Email: "empty-import-user@example.test", PasswordHash: hash, EmailVerified: true,
		Role: models.UserRoleUser, Enabled: true,
	}
	if err := db.Create(&victim).Error; err != nil {
		t.Fatal(err)
	}
	job := models.RemoteImportJob{OwnerID: victim.ID, Family: "outlook", Status: "completed", Total: 1, Processed: 1, Rejected: 1}
	if err := db.Create(&job).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.RemoteImportLog{JobID: job.ID, OwnerID: victim.ID, Line: 1, Address: "dead@outlook.com", Status: "rejected_invalid"}).Error; err != nil {
		t.Fatal(err)
	}

	router := testRouter(t, db)
	headers := adminLoginHeaders(t, router)
	resp := perform(router, http.MethodDelete, "/api/admin/users/"+uintPath(victim.ID), nil, headers)
	if resp.Code != http.StatusOK {
		t.Fatalf("delete user = %d body=%s", resp.Code, resp.Body.String())
	}
	var jobsLeft, logsLeft int64
	db.Model(&models.RemoteImportJob{}).Where("owner_id = ?", victim.ID).Count(&jobsLeft)
	db.Model(&models.RemoteImportLog{}).Where("owner_id = ?", victim.ID).Count(&logsLeft)
	if jobsLeft != 0 || logsLeft != 0 {
		t.Fatalf("import jobs/logs survived user delete: jobs=%d logs=%d", jobsLeft, logsLeft)
	}
}

func TestBulkPatchRemoteConnectionMetaGroupTagsModesAndIsolation(t *testing.T) {
	handler, user, other := newRemoteImportHandlerTest(t)

	groupA := models.RemoteConnectionGroup{OwnerID: user.ID, Family: "gmail", Name: "分组A"}
	groupB := models.RemoteConnectionGroup{OwnerID: user.ID, Family: "gmail", Name: "分组B"}
	outlookGroup := models.RemoteConnectionGroup{OwnerID: user.ID, Family: "outlook", Name: "Outlook组"}
	tag1 := models.RemoteConnectionTag{OwnerID: user.ID, Name: "标签1"}
	tag2 := models.RemoteConnectionTag{OwnerID: user.ID, Name: "标签2"}
	tag3 := models.RemoteConnectionTag{OwnerID: user.ID, Name: "标签3"}
	otherTag := models.RemoteConnectionTag{OwnerID: other.ID, Name: "他人标签"}
	for _, record := range []any{&groupA, &groupB, &outlookGroup, &tag1, &tag2, &tag3, &otherTag} {
		if err := handler.DB.Create(record).Error; err != nil {
			t.Fatal(err)
		}
	}

	c1 := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "gmail_imap", Address: "m1@gmail.com"}
	c2 := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "gmail_imap", Address: "m2@gmail.com"}
	theirs := models.RemoteConnection{OwnerID: other.ID, ProviderKind: "gmail_imap", Address: "t@gmail.com"}
	wrongFamily := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "microsoft_graph", Address: "o@outlook.com"}
	for _, conn := range []*models.RemoteConnection{&c1, &c2, &theirs, &wrongFamily} {
		if err := handler.DB.Create(conn).Error; err != nil {
			t.Fatal(err)
		}
	}
	poolConn, _ := seedAssignedPoolConnection(t, handler, other, user, models.RemoteConnection{
		ProviderKind: "gmail_imap", Address: "pool-meta@gmail.com",
	}, 1)

	// 1. 设置 groupA + add [tag1, tag2]；跨 owner、跨 family、号池 assignee 一律 not_found。
	req1, _ := json.Marshal(map[string]any{
		"connection_ids": []uint{c1.ID, c2.ID, theirs.ID, wrongFamily.ID, poolConn.ID},
		"group_id":       groupA.ID,
		"tag_mode":       "add",
		"tag_ids":        []uint{tag1.ID, tag2.ID},
	})
	ctx, rec := remoteContext(http.MethodPost, "/api/remote-connections/bulk-meta?family=gmail", req1, user)
	handler.bulkPatchRemoteConnectionMeta(ctx)
	if rec.Code != http.StatusOK {
		t.Fatalf("bulk-meta add = %d body=%s", rec.Code, rec.Body.String())
	}
	res1 := decodeBulkResults(t, rec.Body.Bytes())
	if len(res1) != 5 || res1[0].Status != "updated" || res1[1].Status != "updated" ||
		res1[2].Status != "not_found" || res1[3].Status != "not_found" || res1[4].Status != "not_found" {
		t.Fatalf("unexpected bulk-meta results: %+v", res1)
	}
	assertConnGroupAndTags(t, handler.DB, c1.ID, &groupA.ID, []uint{tag1.ID, tag2.ID})
	assertConnGroupAndTags(t, handler.DB, c2.ID, &groupA.ID, []uint{tag1.ID, tag2.ID})
	assertConnGroupAndTags(t, handler.DB, poolConn.ID, nil, nil)

	// 2. add 幂等追加 tag3（保留 tag1, tag2）并切换到 groupB。
	req2, _ := json.Marshal(map[string]any{
		"connection_ids": []uint{c1.ID},
		"group_id":       groupB.ID,
		"tag_mode":       "add",
		"tag_ids":        []uint{tag2.ID, tag3.ID},
	})
	ctx, rec = remoteContext(http.MethodPost, "/api/remote-connections/bulk-meta?family=gmail", req2, user)
	handler.bulkPatchRemoteConnectionMeta(ctx)
	if rec.Code != http.StatusOK {
		t.Fatalf("bulk-meta add2 = %d body=%s", rec.Code, rec.Body.String())
	}
	assertConnGroupAndTags(t, handler.DB, c1.ID, &groupB.ID, []uint{tag1.ID, tag2.ID, tag3.ID})

	// 3. remove [tag2] + clear_group=true。
	req3, _ := json.Marshal(map[string]any{
		"connection_ids": []uint{c1.ID},
		"clear_group":    true,
		"tag_mode":       "remove",
		"tag_ids":        []uint{tag2.ID},
	})
	ctx, rec = remoteContext(http.MethodPost, "/api/remote-connections/bulk-meta?family=gmail", req3, user)
	handler.bulkPatchRemoteConnectionMeta(ctx)
	if rec.Code != http.StatusOK {
		t.Fatalf("bulk-meta remove = %d body=%s", rec.Code, rec.Body.String())
	}
	assertConnGroupAndTags(t, handler.DB, c1.ID, nil, []uint{tag1.ID, tag3.ID})

	// 4. replace [tag2] 替换全部标签。
	req4, _ := json.Marshal(map[string]any{
		"connection_ids": []uint{c1.ID},
		"tag_mode":       "replace",
		"tag_ids":        []uint{tag2.ID},
	})
	ctx, rec = remoteContext(http.MethodPost, "/api/remote-connections/bulk-meta?family=gmail", req4, user)
	handler.bulkPatchRemoteConnectionMeta(ctx)
	if rec.Code != http.StatusOK {
		t.Fatalf("bulk-meta replace = %d body=%s", rec.Code, rec.Body.String())
	}
	assertConnGroupAndTags(t, handler.DB, c1.ID, nil, []uint{tag2.ID})

	// 5. 超 50 条 -> 400。
	tooMany := make([]uint, models.RemoteBulkMaxItems+1)
	for i := range tooMany {
		tooMany[i] = uint(i + 1)
	}
	overReq, _ := json.Marshal(map[string]any{"connection_ids": tooMany, "clear_group": true})
	ctx, rec = remoteContext(http.MethodPost, "/api/remote-connections/bulk-meta?family=gmail", overReq, user)
	handler.bulkPatchRemoteConnectionMeta(ctx)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("over 50 bulk-meta = %d, want 400", rec.Code)
	}

	// 6. 跨 family group_id / 他人 tag_id / 非法 tag_mode -> 400。
	for name, bodyMap := range map[string]map[string]any{
		"wrong_group_family": {"connection_ids": []uint{c1.ID}, "group_id": outlookGroup.ID},
		"foreign_tag":        {"connection_ids": []uint{c1.ID}, "tag_mode": "add", "tag_ids": []uint{otherTag.ID}},
		"invalid_tag_mode":   {"connection_ids": []uint{c1.ID}, "tag_mode": "overwrite", "tag_ids": []uint{tag1.ID}},
	} {
		raw, _ := json.Marshal(bodyMap)
		ctx, rec = remoteContext(http.MethodPost, "/api/remote-connections/bulk-meta?family=gmail", raw, user)
		handler.bulkPatchRemoteConnectionMeta(ctx)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s status = %d, want 400 body=%s", name, rec.Code, rec.Body.String())
		}
	}

	// 验证路由级别：匿名请求和真实有效 X-API-Key 访问 bulk-meta 均被拒绝（Web Session 专属）。
	if err := handler.DB.AutoMigrate(&models.APIKey{}, &models.APIUsageLog{}); err != nil {
		t.Fatal(err)
	}
	handler.APIKeys = auth.APIKeyService{DB: handler.DB}
	_, validPlainKey, err := handler.APIKeys.CreateFor(&user.ID, "bulk-meta-test-key", 100, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	router := NewRouter(handler)
	for _, tc := range []struct {
		name   string
		apiKey string
	}{
		{name: "anonymous", apiKey: ""},
		{name: "valid_api_key", apiKey: validPlainKey},
	} {
		req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/remote-connections/bulk-meta?family=gmail", bytes.NewReader(req4))
		req.Header.Set("Content-Type", "application/json")
		if tc.apiKey != "" {
			req.Header.Set("X-API-Key", tc.apiKey)
		}
		rw := httptest.NewRecorder()
		router.ServeHTTP(rw, req)
		if rw.Code != http.StatusUnauthorized && rw.Code != http.StatusForbidden {
			t.Fatalf("%s bulk-meta = %d, want 401/403 body=%s", tc.name, rw.Code, rw.Body.String())
		}
	}
}

func TestRemoteImportAndBulkMetaRejectAnonymousAndValidAPIKey(t *testing.T) {
	db := httpTestDB(t)
	owner := createShareTestUser(t, db, "remote-import-apikey-owner@example.test")
	group := models.RemoteConnectionGroup{OwnerID: owner.ID, Family: "gmail", Name: "不应被修改分组"}
	if err := db.Create(&group).Error; err != nil {
		t.Fatal(err)
	}
	conn := models.RemoteConnection{
		OwnerID: owner.ID, ProviderKind: "gmail_imap", Address: "guard@gmail.com",
		Status: "healthy", SecretKind: "app_password", SecretCipher: "v1:sealed",
	}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	runningJob := models.RemoteImportJob{
		OwnerID: owner.ID, Family: "gmail", Status: "running",
		Total: 5, Processed: 1, Created: 1, Concurrency: 5, StartedAt: &now,
	}
	if err := db.Create(&runningJob).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.RemoteImportLog{
		JobID: runningJob.ID, OwnerID: owner.ID, Line: 1, Address: "guard@gmail.com", Status: "created",
	}).Error; err != nil {
		t.Fatal(err)
	}

	apiKeyModel, plainKey, err := (auth.APIKeyService{DB: db}).CreateFor(&owner.ID, "remote-import-boundary-key", 100, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	jobIDStr := uintPath(runningJob.ID)

	endpoints := []struct {
		method string
		path   string
		body   any
	}{
		{
			method: http.MethodPost,
			path:   "/api/remote-connections/bulk-meta?family=gmail",
			body:   map[string]any{"connection_ids": []uint{conn.ID}, "group_id": group.ID},
		},
		{
			method: http.MethodPost,
			path:   "/api/remote-connections/import-jobs",
			body: map[string]any{
				"family": "gmail",
				"connections": []map[string]any{
					{"provider_kind": "gmail_imap", "address": "unauthorized@gmail.com", "secret": "s"},
				},
			},
		},
		{
			method: http.MethodGet,
			path:   "/api/remote-connections/import-jobs?family=gmail",
		},
		{
			method: http.MethodGet,
			path:   "/api/remote-connections/import-jobs/" + jobIDStr + "?family=gmail",
		},
		{
			method: http.MethodPost,
			path:   "/api/remote-connections/import-jobs/" + jobIDStr + "/stop?family=gmail",
		},
		{
			method: http.MethodGet,
			path:   "/api/remote-connections/import-jobs/" + jobIDStr + "/stream?family=gmail",
		},
		{
			method: http.MethodGet,
			path:   "/api/remote-connections/import-logs?family=gmail&job_id=" + jobIDStr,
		},
	}

	for _, authMode := range []struct {
		name    string
		headers map[string]string
	}{
		{name: "anonymous", headers: nil},
		{name: "valid_api_key", headers: map[string]string{"X-API-Key": plainKey}},
	} {
		for _, ep := range endpoints {
			resp := perform(router, ep.method, ep.path, ep.body, authMode.headers)
			if resp.Code != http.StatusUnauthorized && resp.Code != http.StatusForbidden {
				t.Fatalf("[%s] %s %s = %d, want 401/403 body=%s", authMode.name, ep.method, ep.path, resp.Code, resp.Body.String())
			}
			if !strings.Contains(resp.Body.String(), "login required") {
				t.Fatalf("[%s] %s %s expected login required, got body=%s", authMode.name, ep.method, ep.path, resp.Body.String())
			}
		}
	}

	// 验证无任何越权副作用：连接分组未变、未新建导入任务、运行中任务未被停止。
	var reloadedConn models.RemoteConnection
	if err := db.First(&reloadedConn, conn.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloadedConn.GroupID != nil {
		t.Fatalf("bulk-meta mutated connection group_id = %v", reloadedConn.GroupID)
	}
	var jobCount int64
	if err := db.Model(&models.RemoteImportJob{}).Where("owner_id = ?", owner.ID).Count(&jobCount).Error; err != nil {
		t.Fatal(err)
	}
	if jobCount != 1 {
		t.Fatalf("import job count = %d, want 1 (unauthorized create succeeded)", jobCount)
	}
	var reloadedJob models.RemoteImportJob
	if err := db.First(&reloadedJob, runningJob.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloadedJob.StopRequested || reloadedJob.Status != "running" {
		t.Fatalf("running job was mutated: %+v", reloadedJob)
	}

	// 验证被拒绝的会话专属管理请求不消耗 API Key 调用额度、不写 APIUsageLog。
	var refreshedKey models.APIKey
	if err := db.First(&refreshedKey, apiKeyModel.ID).Error; err != nil {
		t.Fatal(err)
	}
	if refreshedKey.UsedToday != 0 || refreshedKey.TotalUsed != 0 || refreshedKey.LastUsedAt != nil {
		t.Fatalf("rejected management calls consumed API key quota: %+v", refreshedKey)
	}
	var usageLogs int64
	if err := db.Model(&models.APIUsageLog{}).Where("api_key_id = ?", apiKeyModel.ID).Count(&usageLogs).Error; err != nil {
		t.Fatal(err)
	}
	if usageLogs != 0 {
		t.Fatalf("rejected management calls wrote %d APIUsageLog rows", usageLogs)
	}

	// 反向验证所签发的 X-API-Key 确实真实有效：可正常访问自动化平面 /api/remote-mail/accounts。
	okResp := perform(router, http.MethodGet, "/api/remote-mail/accounts", nil, map[string]string{"X-API-Key": plainKey})
	if okResp.Code != http.StatusOK {
		t.Fatalf("valid API key should access /api/remote-mail/accounts, got %d body=%s", okResp.Code, okResp.Body.String())
	}
}

func TestRemoteImportJobOversizedFieldsDoNotAbortBatch(t *testing.T) {
	handler, user, _ := newRemoteImportHandlerTest(t)

	// 在 SQLite 上用 BEFORE INSERT 触发器模拟 PostgreSQL VARCHAR(320/120/40/1000) 硬限制，
	// 只要任一写入超过列宽上限立即报错，确保 SQLite 与 PostgreSQL 行为完全一致。
	triggers := []string{
		`CREATE TRIGGER pg_len_import_log_addr BEFORE INSERT ON remote_import_logs
			WHEN LENGTH(NEW.address) > 320
			BEGIN SELECT RAISE(ABORT, 'value too long for type character varying(320)'); END`,
		`CREATE TRIGGER pg_len_import_log_status BEFORE INSERT ON remote_import_logs
			WHEN LENGTH(NEW.status) > 40
			BEGIN SELECT RAISE(ABORT, 'value too long for type character varying(40)'); END`,
		`CREATE TRIGGER pg_len_conn_addr BEFORE INSERT ON remote_connections
			WHEN LENGTH(NEW.address) > 320
			BEGIN SELECT RAISE(ABORT, 'value too long for type character varying(320)'); END`,
		`CREATE TRIGGER pg_len_conn_display_name BEFORE INSERT ON remote_connections
			WHEN LENGTH(NEW.display_name) > 120
			BEGIN SELECT RAISE(ABORT, 'value too long for type character varying(120)'); END`,
		`CREATE TRIGGER pg_len_conn_secret_kind BEFORE INSERT ON remote_connections
			WHEN LENGTH(NEW.secret_kind) > 40
			BEGIN SELECT RAISE(ABORT, 'value too long for type character varying(40)'); END`,
		`CREATE TRIGGER pg_len_conn_note BEFORE INSERT ON remote_connections
			WHEN LENGTH(NEW.note) > 1000
			BEGIN SELECT RAISE(ABORT, 'value too long for type character varying(1000)'); END`,
	}
	for _, ddl := range triggers {
		if err := handler.DB.Exec(ddl).Error; err != nil {
			t.Fatal(err)
		}
	}

	longASCIIAddr := strings.Repeat("a", 340) + "@gmail.com"
	longUnicodeAddr := strings.Repeat("邮", 325) + "@gmail.com"
	longDisplayName := strings.Repeat("名", 150)
	longNote := strings.Repeat("备", 1100)
	longSecretKind := strings.Repeat("k", 60)

	body, _ := json.Marshal(map[string]any{
		"family":      "gmail",
		"verify_live": false,
		"note":        longNote,
		"connections": []map[string]any{
			{"line": 1, "provider_kind": "gmail_imap", "address": longASCIIAddr, "secret": "s1"},
			{"line": 2, "provider_kind": "gmail_imap", "address": longUnicodeAddr, "secret": "s2"},
			{"line": 3, "provider_kind": "gmail_imap", "address": "badkind@gmail.com", "secret": "s3", "secret_kind": longSecretKind},
			{"line": 4, "provider_kind": "gmail_imap", "address": "longmeta@gmail.com", "secret": "s4", "display_name": longDisplayName},
			{"line": 5, "provider_kind": "gmail_imap", "address": "valid@gmail.com", "secret": "s5"},
		},
	})
	c, w := remoteContext(http.MethodPost, "/api/remote-connections/import-jobs", body, user)
	handler.createRemoteImportJob(c)
	if w.Code != http.StatusCreated {
		t.Fatalf("create = %d body=%s", w.Code, w.Body.String())
	}
	job := decodeImportJob(t, w.Body.Bytes())
	done := waitImportJobTerminal(t, handler.DB, job.ID)

	if done.Status != "completed" || done.Total != 5 || done.Processed != 5 || done.Created != 2 || done.Failed != 3 {
		t.Fatalf("oversized fields aborted or miscounted batch: %+v", done)
	}

	var logs []models.RemoteImportLog
	if err := handler.DB.Where("job_id = ?", job.ID).Order("line asc").Find(&logs).Error; err != nil {
		t.Fatal(err)
	}
	if len(logs) != 5 {
		t.Fatalf("logs len = %d, want 5", len(logs))
	}
	for _, idx := range []int{0, 1} {
		row := logs[idx]
		if row.Status != "error" || row.Error != "email address is too long" {
			t.Fatalf("line %d log = %+v, want error 'email address is too long'", row.Line, row)
		}
		if utf8.RuneCountInString(row.Address) != remoteImportAddressMaxRunes || !utf8.ValidString(row.Address) {
			t.Fatalf("line %d address rune len = %d valid=%v", row.Line, utf8.RuneCountInString(row.Address), utf8.ValidString(row.Address))
		}
	}
	if logs[2].Status != "error" || logs[2].Error != "unsupported secret_kind" {
		t.Fatalf("line 3 log = %+v, want unsupported secret_kind", logs[2])
	}
	if logs[3].Status != "created" || logs[4].Status != "created" {
		t.Fatalf("valid lines should succeed: line4=%+v line5=%+v", logs[3], logs[4])
	}

	var longMetaConn models.RemoteConnection
	if err := handler.DB.Where("owner_id = ? AND address = ?", user.ID, "longmeta@gmail.com").First(&longMetaConn).Error; err != nil {
		t.Fatal(err)
	}
	if utf8.RuneCountInString(longMetaConn.DisplayName) != remoteImportDisplayNameMaxRunes || !utf8.ValidString(longMetaConn.DisplayName) {
		t.Fatalf("display_name rune len = %d valid=%v", utf8.RuneCountInString(longMetaConn.DisplayName), utf8.ValidString(longMetaConn.DisplayName))
	}
	if utf8.RuneCountInString(longMetaConn.Note) != models.RemoteNoteMaxLen || !utf8.ValidString(longMetaConn.Note) {
		t.Fatalf("note rune len = %d valid=%v", utf8.RuneCountInString(longMetaConn.Note), utf8.ValidString(longMetaConn.Note))
	}

	// 单独验证 recordImportOutcome 对超长 Error / Address 也强制按 rune 截断。
	extraJob := models.RemoteImportJob{OwnerID: user.ID, Family: "gmail", Status: "running", Total: 1}
	if err := handler.DB.Create(&extraJob).Error; err != nil {
		t.Fatal(err)
	}
	hugeLog := models.RemoteImportLog{
		JobID:   extraJob.ID,
		OwnerID: user.ID,
		Line:    1,
		Address: strings.Repeat("x", 500),
		Status:  "error",
		Error:   strings.Repeat("错", remoteImportLogErrorMaxRunes+200),
	}
	if err := handler.recordImportOutcome(&hugeLog); err != nil {
		t.Fatalf("recordImportOutcome failed on oversized log: %v", err)
	}
	if utf8.RuneCountInString(hugeLog.Address) != remoteImportAddressMaxRunes || utf8.RuneCountInString(hugeLog.Error) != remoteImportLogErrorMaxRunes {
		t.Fatalf("log fields not clamped: addr=%d err=%d", utf8.RuneCountInString(hugeLog.Address), utf8.RuneCountInString(hugeLog.Error))
	}
}

func TestRemoteImportJobWorkerPanicRecoveryDoesNotCrashOrDeadlock(t *testing.T) {
	handler, user, _ := newRemoteImportHandlerTest(t)
	// 配额设为 3 以消除 good 与 invalid 并发抢占名额导致的调度竞态，稳定覆盖 panic 隔离、失效剔除与正常创建。
	if err := handler.DB.Create(&models.Plan{
		Code:      models.PlanCodeFree,
		Name:      "Free",
		IsActive:  true,
		QuotaJSON: `{"remote_connections":3}`,
	}).Error; err != nil {
		t.Fatal(err)
	}

	handler.remoteImportSyncFunc = func(ctx context.Context, connID, ownerID uint) (remotesync.Result, error) {
		var conn models.RemoteConnection
		if err := handler.DB.First(&conn, connID).Error; err != nil {
			return remotesync.Result{}, err
		}
		switch conn.Address {
		case "panic@outlook.com":
			panic("unexpected provider crash secret=do-not-expose-xyz")
		case "invalid@outlook.com":
			time.Sleep(30 * time.Millisecond)
			return remotesync.Result{}, &remotesync.GraphTokenError{
				StatusCode: http.StatusBadRequest, Code: "invalid_grant", Description: "expired",
			}
		default:
			return remotesync.Result{ConnectionID: connID, Status: "healthy", Imported: 1, Complete: true}, nil
		}
	}

	body, _ := json.Marshal(map[string]any{
		"family":      "outlook",
		"verify_live": true,
		"concurrency": 3,
		"connections": []map[string]any{
			{"line": 1, "provider_kind": "microsoft_graph", "address": "panic@outlook.com", "secret": "rt1"},
			{"line": 2, "provider_kind": "microsoft_graph", "address": "invalid@outlook.com", "secret": "rt2"},
			{"line": 3, "provider_kind": "microsoft_graph", "address": "good@outlook.com", "secret": "rt3"},
		},
	})
	c, w := remoteContext(http.MethodPost, "/api/remote-connections/import-jobs", body, user)
	handler.createRemoteImportJob(c)
	if w.Code != http.StatusCreated {
		t.Fatalf("create = %d body=%s", w.Code, w.Body.String())
	}
	job := decodeImportJob(t, w.Body.Bytes())
	done := waitImportJobTerminal(t, handler.DB, job.ID)

	if done.Status != "completed" || done.Total != 3 || done.Processed != 3 || done.Failed != 1 || done.Rejected != 1 || done.Created != 1 {
		t.Fatalf("panic recovery job state = %+v", done)
	}

	var logs []models.RemoteImportLog
	if err := handler.DB.Where("job_id = ?", job.ID).Find(&logs).Error; err != nil {
		t.Fatal(err)
	}
	byAddr := make(map[string]models.RemoteImportLog, len(logs))
	for _, row := range logs {
		if strings.Contains(row.Error, "do-not-expose-xyz") || strings.Contains(row.Error, "unexpected provider crash") {
			t.Fatalf("panic detail leaked into log: %+v", row)
		}
		byAddr[row.Address] = row
	}
	if row := byAddr["panic@outlook.com"]; row.Status != "error" || row.Error != "import worker failed" {
		t.Fatalf("panic log = %+v, want error 'import worker failed'", row)
	}
	if row := byAddr["good@outlook.com"]; row.Status != "created" || row.ConnectionID == nil {
		t.Fatalf("good log = %+v, want created", row)
	}

	// 验证不会锁死该用户的下次任务创建。
	followBody, _ := json.Marshal(map[string]any{
		"family":      "outlook",
		"verify_live": false,
		"connections": []map[string]any{
			{"line": 1, "provider_kind": "microsoft_graph", "address": "afterpanic@outlook.com", "secret": "rt4"},
		},
	})
	c2, w2 := remoteContext(http.MethodPost, "/api/remote-connections/import-jobs", followBody, user)
	handler.createRemoteImportJob(c2)
	if w2.Code != http.StatusCreated {
		t.Fatalf("follow-up create after panic = %d body=%s", w2.Code, w2.Body.String())
	}
	waitImportJobTerminal(t, handler.DB, decodeImportJob(t, w2.Body.Bytes()).ID)

	// 单独验证配额耗尽等待（createCond.Wait）在唯一在途 worker panic 时会被正确唤醒而不死锁，结果与调度顺序无关。
	t.Run("wakes_quota_waiter_when_worker_panics", func(t *testing.T) {
		h2, u2, _ := newRemoteImportHandlerTest(t)
		if err := h2.DB.Create(&models.Plan{
			Code:      models.PlanCodeFree,
			Name:      "Free",
			IsActive:  true,
			QuotaJSON: `{"remote_connections":1}`,
		}).Error; err != nil {
			t.Fatal(err)
		}
		// 通过 GORM 查询回调观测第 2 条并发 worker 在第 1 条处于 syncFn（inFlightVerifying=1）期间
		// 真正进入配额复核阶段，再让第 1 条短暂让出并触发 panic，避免纯固定 sleep 导致未进入 createCond.Wait 即空洞通过。
		firstInSync := make(chan struct{})
		secondReachedQuotaCheck := make(chan struct{}, 1)
		var firstSyncOnce sync.Once
		var secondSignalOnce sync.Once
		const cbName = "test:waiter_quota_check_barrier"
		if err := h2.DB.Callback().Query().Before("gorm:query").Register(cbName, func(tx *gorm.DB) {
			if tx.Statement.Table != "remote_connections" {
				return
			}
			select {
			case <-firstInSync:
				secondSignalOnce.Do(func() {
					secondReachedQuotaCheck <- struct{}{}
				})
			default:
			}
		}); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = h2.DB.Callback().Query().Remove(cbName)
		})

		h2.remoteImportSyncFunc = func(ctx context.Context, connID, ownerID uint) (remotesync.Result, error) {
			firstSyncOnce.Do(func() { close(firstInSync) })
			select {
			case <-secondReachedQuotaCheck:
			case <-time.After(2 * time.Second):
				t.Errorf("second worker did not reach quota check while first worker was in-flight")
			}
			// 给第 2 条 worker 完成该次 SQLite count 查询并落入 createCond.Wait() 的短暂窗口后再 panic。
			time.Sleep(15 * time.Millisecond)
			panic("waiter wakeup panic secret=never-leak-waiter")
		}
		waitBody, _ := json.Marshal(map[string]any{
			"family":      "outlook",
			"verify_live": true,
			"concurrency": 2,
			"connections": []map[string]any{
				{"line": 1, "provider_kind": "microsoft_graph", "address": "panic-a@outlook.com", "secret": "rt-a"},
				{"line": 2, "provider_kind": "microsoft_graph", "address": "panic-b@outlook.com", "secret": "rt-b"},
			},
		})
		cw, ww := remoteContext(http.MethodPost, "/api/remote-connections/import-jobs", waitBody, u2)
		h2.createRemoteImportJob(cw)
		if ww.Code != http.StatusCreated {
			t.Fatalf("create waiter panic job = %d body=%s", ww.Code, ww.Body.String())
		}
		waitJob := decodeImportJob(t, ww.Body.Bytes())
		waitDone := waitImportJobTerminal(t, h2.DB, waitJob.ID)
		if waitDone.Status != "completed" || waitDone.Total != 2 || waitDone.Processed != 2 || waitDone.Failed != 2 || waitDone.Created != 0 || waitDone.Rejected != 0 {
			t.Fatalf("waiter panic job state = %+v, want completed processed=2 failed=2", waitDone)
		}
		var waitLogs []models.RemoteImportLog
		if err := h2.DB.Where("job_id = ?", waitJob.ID).Find(&waitLogs).Error; err != nil {
			t.Fatal(err)
		}
		var panicErrCount, quotaExceededCount int
		for _, row := range waitLogs {
			if strings.Contains(row.Error, "never-leak-waiter") || strings.Contains(row.Error, "waiter wakeup panic") {
				t.Fatalf("waiter panic detail leaked into log: %+v", row)
			}
			switch row.Status {
			case "error":
				if row.Error != "import worker failed" {
					t.Fatalf("unexpected panic error log: %+v", row)
				}
				panicErrCount++
			case "quota_exceeded":
				quotaExceededCount++
			default:
				t.Fatalf("unexpected waiter panic log status: %+v", row)
			}
		}
		if panicErrCount != 1 || quotaExceededCount != 1 {
			t.Fatalf("waiter panic logs = %+v, want 1 error + 1 quota_exceeded", waitLogs)
		}
	})
}

func TestRemoteImportJobTopLevelPanicRecoveryMarksFailedAndUnlocks(t *testing.T) {
	handler, user, _ := newRemoteImportHandlerTest(t)
	var triggered atomic.Bool
	if err := handler.DB.Callback().Query().Before("gorm:query").Register("test:import_top_panic", func(tx *gorm.DB) {
		if tx.Statement.Table == "remote_import_jobs" && tx.Statement.SQL.String() == "" && len(tx.Statement.Selects) > 0 {
			if triggered.CompareAndSwap(false, true) {
				panic("top level query panic secret=should-never-leak")
			}
		}
	}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = handler.DB.Callback().Query().Remove("test:import_top_panic")
	})

	body, _ := json.Marshal(map[string]any{
		"family":      "gmail",
		"verify_live": false,
		"connections": []map[string]any{
			{"line": 1, "provider_kind": "gmail_imap", "address": "top1@gmail.com", "secret": "s1"},
		},
	})
	c, w := remoteContext(http.MethodPost, "/api/remote-connections/import-jobs", body, user)
	handler.createRemoteImportJob(c)
	if w.Code != http.StatusCreated {
		t.Fatalf("create = %d body=%s", w.Code, w.Body.String())
	}
	job := decodeImportJob(t, w.Body.Bytes())
	done := waitImportJobTerminal(t, handler.DB, job.ID)
	if done.Status != "failed" || done.FinishedAt == nil {
		t.Fatalf("top-level panic job = %+v, want failed with finished_at", done)
	}

	// 取消表已清理且后续任务不再被 409 锁死。
	handler.importCancelMu.Lock()
	_, stillRegistered := handler.importCancels[job.ID]
	handler.importCancelMu.Unlock()
	if stillRegistered {
		t.Fatalf("importCancels still contains panicked job %d", job.ID)
	}

	c2, w2 := remoteContext(http.MethodPost, "/api/remote-connections/import-jobs", body, user)
	handler.createRemoteImportJob(c2)
	if w2.Code != http.StatusCreated {
		t.Fatalf("follow-up create after top-level panic = %d body=%s", w2.Code, w2.Body.String())
	}
	done2 := waitImportJobTerminal(t, handler.DB, decodeImportJob(t, w2.Body.Bytes()).ID)
	if done2.Status != "completed" || done2.Created != 1 {
		t.Fatalf("follow-up job = %+v, want completed with created=1", done2)
	}
}

func TestRemoteImportJobStopCancelsInFlightSyncAndWakesQuotaWaiters(t *testing.T) {
	handler, user, _ := newRemoteImportHandlerTest(t)
	// 配额为 1、并发为 2：第 1 条进入阻塞中的 syncFn，第 2 条因配额满阻塞在 createCond.Wait()。
	if err := handler.DB.Create(&models.Plan{
		Code:      models.PlanCodeFree,
		Name:      "Free",
		IsActive:  true,
		QuotaJSON: `{"remote_connections":1}`,
	}).Error; err != nil {
		t.Fatal(err)
	}

	started := make(chan struct{}, 1)
	canceled := make(chan struct{}, 1)
	handler.remoteImportSyncFunc = func(ctx context.Context, connID, ownerID uint) (remotesync.Result, error) {
		select {
		case started <- struct{}{}:
		default:
		}
		<-ctx.Done()
		select {
		case canceled <- struct{}{}:
		default:
		}
		return remotesync.Result{}, ctx.Err()
	}

	body, _ := json.Marshal(map[string]any{
		"family":      "outlook",
		"verify_live": true,
		"concurrency": 2,
		"connections": []map[string]any{
			{"line": 1, "provider_kind": "microsoft_graph", "address": "block1@outlook.com", "secret": "rt1"},
			{"line": 2, "provider_kind": "microsoft_graph", "address": "waiter2@outlook.com", "secret": "rt2"},
			{"line": 3, "provider_kind": "microsoft_graph", "address": "queued3@outlook.com", "secret": "rt3"},
		},
	})
	c, w := remoteContext(http.MethodPost, "/api/remote-connections/import-jobs", body, user)
	handler.createRemoteImportJob(c)
	if w.Code != http.StatusCreated {
		t.Fatalf("create = %d body=%s", w.Code, w.Body.String())
	}
	job := decodeImportJob(t, w.Body.Bytes())
	<-started
	// 给第 2 条 worker 短暂时间进入 createCond.Wait()。
	time.Sleep(40 * time.Millisecond)

	sc, sw := remoteContext(http.MethodPost, "/api/remote-connections/import-jobs/"+itoa(job.ID)+"/stop?family=outlook", nil, user)
	sc.Params = gin.Params{{Key: "id", Value: itoa(job.ID)}}
	handler.stopRemoteImportJob(sc)
	if sw.Code != http.StatusOK {
		t.Fatalf("stop status = %d body=%s", sw.Code, sw.Body.String())
	}

	select {
	case <-canceled:
	case <-time.After(time.Second):
		t.Fatal("in-flight syncFn was not canceled promptly after stop")
	}

	done := waitImportJobTerminal(t, handler.DB, job.ID)
	if done.Status != "stopped" || !done.StopRequested || done.FinishedAt == nil {
		t.Fatalf("stopped job = %+v, want stopped with finished_at", done)
	}
	handler.importCancelMu.Lock()
	_, stillRegistered := handler.importCancels[job.ID]
	handler.importCancelMu.Unlock()
	if stillRegistered {
		t.Fatalf("importCancels still contains stopped job %d", job.ID)
	}

	// 验证 stop 完成后不锁死下一次导入创建（不报 409）。
	handler.remoteImportSyncFunc = nil
	nextBody, _ := json.Marshal(map[string]any{
		"family":      "outlook",
		"verify_live": false,
		"connections": []map[string]any{
			{"line": 1, "provider_kind": "microsoft_graph", "address": "next@outlook.com", "secret": "rt-next"},
		},
	})
	c2, w2 := remoteContext(http.MethodPost, "/api/remote-connections/import-jobs", nextBody, user)
	handler.createRemoteImportJob(c2)
	if w2.Code != http.StatusCreated {
		t.Fatalf("next import after stop = %d, want 201 body=%s", w2.Code, w2.Body.String())
	}
	waitImportJobTerminal(t, handler.DB, decodeImportJob(t, w2.Body.Bytes()).ID)
}

func TestRemoteImportJobVerifyLivePerItemTimeout(t *testing.T) {
	handler, user, _ := newRemoteImportHandlerTest(t)
	prevTimeout := remoteImportVerifyTimeout
	remoteImportVerifyTimeout = 80 * time.Millisecond
	t.Cleanup(func() {
		remoteImportVerifyTimeout = prevTimeout
	})

	handler.remoteImportSyncFunc = func(ctx context.Context, connID, ownerID uint) (remotesync.Result, error) {
		var conn models.RemoteConnection
		if err := handler.DB.First(&conn, connID).Error; err != nil {
			return remotesync.Result{}, err
		}
		if conn.Address == "hang@outlook.com" {
			<-ctx.Done()
			return remotesync.Result{}, ctx.Err()
		}
		return remotesync.Result{ConnectionID: connID, Status: "healthy", Imported: 2, Complete: true}, nil
	}

	body, _ := json.Marshal(map[string]any{
		"family":      "outlook",
		"verify_live": true,
		"concurrency": 2,
		"connections": []map[string]any{
			{"line": 1, "provider_kind": "microsoft_graph", "address": "hang@outlook.com", "secret": "rt1"},
			{"line": 2, "provider_kind": "microsoft_graph", "address": "fast@outlook.com", "secret": "rt2"},
		},
	})
	c, w := remoteContext(http.MethodPost, "/api/remote-connections/import-jobs", body, user)
	handler.createRemoteImportJob(c)
	if w.Code != http.StatusCreated {
		t.Fatalf("create = %d body=%s", w.Code, w.Body.String())
	}
	job := decodeImportJob(t, w.Body.Bytes())
	done := waitImportJobTerminal(t, handler.DB, job.ID)
	if done.Status != "completed" || done.Processed != 2 || done.Created != 2 || done.Degraded != 1 || done.Failed != 0 {
		t.Fatalf("timeout job = %+v, want completed with created=2 degraded=1", done)
	}

	var logs []models.RemoteImportLog
	if err := handler.DB.Where("job_id = ?", job.ID).Find(&logs).Error; err != nil {
		t.Fatal(err)
	}
	byAddr := make(map[string]models.RemoteImportLog, len(logs))
	for _, row := range logs {
		byAddr[row.Address] = row
	}
	if row := byAddr["hang@outlook.com"]; row.Status != "degraded" || row.Error != "remote provider temporarily unavailable" {
		t.Fatalf("hang log = %+v, want degraded with public timeout message", row)
	}
	if row := byAddr["fast@outlook.com"]; row.Status != "created" || row.ImportedMessages != 2 {
		t.Fatalf("fast log = %+v, want created with 2 imported messages", row)
	}
}

func assertConnGroupAndTags(t *testing.T, db *gorm.DB, connID uint, wantGroup *uint, wantTags []uint) {
	t.Helper()
	var conn models.RemoteConnection
	if err := db.Preload("Tags").First(&conn, connID).Error; err != nil {
		t.Fatal(err)
	}
	if (wantGroup == nil) != (conn.GroupID == nil) || (wantGroup != nil && *wantGroup != *conn.GroupID) {
		t.Fatalf("conn %d group_id = %v, want %v", connID, conn.GroupID, wantGroup)
	}
	got := make(map[uint]bool, len(conn.Tags))
	for _, tag := range conn.Tags {
		got[tag.ID] = true
	}
	if len(got) != len(wantTags) {
		t.Fatalf("conn %d tags = %+v, want %v", connID, conn.Tags, wantTags)
	}
	for _, id := range wantTags {
		if !got[id] {
			t.Fatalf("conn %d missing tag %d: got %+v", connID, id, conn.Tags)
		}
	}
}
