package pgtest

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	"jovemail/internal/db"
	httpapi "jovemail/internal/http"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/ratelimit"
	"jovemail/internal/remotepool"
	"jovemail/internal/secret"

	"gorm.io/gorm"
)

type pgT11Fixture struct {
	conn   *gorm.DB
	h      *httpapi.Handler
	router http.Handler
	root   models.User
}

func newPGT11Fixture(t *testing.T) *pgT11Fixture {
	t.Helper()
	conn := openPostgres(t)
	start := time.Date(2026, 4, 1, 8, 0, 0, 0, time.UTC)
	root := models.User{
		Email:         "pg-t11-root@example.test",
		PasswordHash:  "x",
		Role:          models.UserRoleAdmin,
		IsRoot:        true,
		Enabled:       true,
		EmailVerified: true,
	}
	requirePG(t, conn.Create(&root).Error)
	cal, calRow, err := db.ConfirmSiteCalendar(conn, "UTC", &root.ID, models.SiteCalendarSourceInstall, start)
	requirePG(t, err)
	_, err = db.EnsureBillingSettings(conn)
	requirePG(t, err)
	ciph, err := secret.New("pg-t11-secret-key-0123456789abcdef")
	requirePG(t, err)

	h := &httpapi.Handler{
		Config: config.Config{
			DevMode:             false,
			PublicBaseURL:       "https://mail.example.test",
			SessionSecret:       "pg-t11-session-secret",
			SecretEncryptionKey: "pg-t11-secret-key-0123456789abcdef",
			FrontendDist:        t.TempDir(),
		},
		DB:       conn,
		Sessions: auth.NewSessionService("pg-t11-session-secret", conn),
		APIKeys:  auth.APIKeyService{DB: conn, Calendar: cal},
		Secrets:  ciph,
		Clock:    localday.NewFixedClock(start),
	}
	h.SetCalendarWithRecord(cal, calRow)
	return &pgT11Fixture{
		conn:   conn,
		h:      h,
		router: httpapi.NewRouter(h),
		root:   root,
	}
}

func (f *pgT11Fixture) sessionHeaders(t *testing.T, u models.User) map[string]string {
	t.Helper()
	tok, err := f.h.Sessions.Create(u.ID, u.Role, time.Hour)
	requirePG(t, err)
	return map[string]string{
		"Cookie":                      "jovemail_session=" + tok,
		"Sec-Fetch-Site":              "same-origin",
		httpapi.ConsoleContractHeader: httpapi.ConsoleContractVersion,
	}
}

func (f *pgT11Fixture) doJSON(method, path string, body any, headers map[string]string) *httptest.ResponseRecorder {
	var reader *bytes.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		reader = bytes.NewReader(raw)
	} else {
		reader = bytes.NewReader(nil)
	}
	req := httptest.NewRequestWithContext(context.Background(), method, path, reader)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	f.router.ServeHTTP(rec, req)
	return rec
}

func waitRefreshJobTerminal(t *testing.T, conn *gorm.DB, jobID uint) {
	t.Helper()
	if jobID == 0 {
		return
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		var job models.RemoteRefreshJob
		if err := conn.Select("id", "status").First(&job, jobID).Error; err != nil {
			return
		}
		if job.Status != "running" && job.Status != "pending" {
			return
		}
		if time.Now().After(deadline) {
			t.Errorf("pg refresh job %d did not reach terminal status within 5s (status=%s)", jobID, job.Status)
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
}

func TestPostgresT11RefreshIdempotencyRaceAndMailPlanesAndInventory(t *testing.T) {
	f := newPGT11Fixture(t)

	// 1. 真实 PG16 并发同 request_id 竞态：只建 1 条任务，并发重放返回 202 同 job ID，异参返回 409 IDEMPOTENCY_CONFLICT。
	user := models.User{Email: "pg-t11-user@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
	requirePG(t, f.conn.Create(&user).Error)
	gm1 := models.RemoteConnection{OwnerID: user.ID, AccessMode: models.RemoteAccessModeSelfBound, ProviderKind: "gmail_imap", Address: "pg-gm1@gmail.com", Status: "healthy", SecretCipher: "sealed"}
	gm2 := models.RemoteConnection{OwnerID: user.ID, AccessMode: models.RemoteAccessModeSelfBound, ProviderKind: "gmail_imap", Address: "pg-gm2@gmail.com", Status: "healthy", SecretCipher: "sealed"}
	requirePG(t, f.conn.Create(&gm1).Error)
	requirePG(t, f.conn.Create(&gm2).Error)

	userHeaders := f.sessionHeaders(t, user)
	intentID := "pg-t11-race-001"
	const workers = 5
	type raceResult struct {
		status int
		jobID  uint
		body   string
	}
	results := make([]raceResult, workers)
	startCh := make(chan struct{})
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-startCh
			rec := f.doJSON(http.MethodPost, "/api/remote-connections/refresh-jobs", map[string]any{
				"family":         "gmail",
				"connection_ids": []uint{gm1.ID, gm2.ID},
				"only_failed":    false,
				"concurrency":    10,
				"request_id":     intentID,
			}, userHeaders)
			res := raceResult{status: rec.Code, body: rec.Body.String()}
			switch rec.Code {
			case http.StatusCreated:
				var env struct {
					Data struct {
						ID uint `json:"id"`
					} `json:"data"`
				}
				if json.Unmarshal(rec.Body.Bytes(), &env) == nil {
					res.jobID = env.Data.ID
				}
			case http.StatusAccepted:
				var env struct {
					Data struct {
						Job struct {
							ID uint `json:"id"`
						} `json:"job"`
					} `json:"data"`
				}
				if json.Unmarshal(rec.Body.Bytes(), &env) == nil {
					res.jobID = env.Data.Job.ID
				}
			}
			results[idx] = res
		}(i)
	}
	close(startCh)
	wg.Wait()

	var createdCount int
	var canonicalJobID uint
	for i, res := range results {
		if res.status != http.StatusCreated && res.status != http.StatusAccepted {
			t.Fatalf("worker %d status = %d, want 201 or 202: %s", i, res.status, res.body)
		}
		if res.status == http.StatusCreated {
			createdCount++
		}
		if res.jobID == 0 {
			t.Fatalf("worker %d returned empty job id: %s", i, res.body)
		}
		if canonicalJobID == 0 {
			canonicalJobID = res.jobID
		} else if res.jobID != canonicalJobID {
			t.Fatalf("worker %d jobID = %d, want %d", i, res.jobID, canonicalJobID)
		}
	}
	if createdCount != 1 {
		t.Fatalf("concurrent race createdCount = %d, want 1", createdCount)
	}
	t.Cleanup(func() {
		waitRefreshJobTerminal(t, f.conn, canonicalJobID)
	})

	var dbJobCount int64
	requirePG(t, f.conn.Model(&models.RemoteRefreshJob{}).Where("owner_id = ? AND family = ? AND request_id = ?", user.ID, models.RemoteFamilyGmail, intentID).Count(&dbJobCount).Error)
	if dbJobCount != 1 {
		t.Fatalf("pg refresh job count = %d, want 1", dbJobCount)
	}

	// 异参重放 -> 409 IDEMPOTENCY_CONFLICT。
	f.h.RateLimiter = ratelimit.New()
	conflict := f.doJSON(http.MethodPost, "/api/remote-connections/refresh-jobs", map[string]any{
		"family":         "gmail",
		"connection_ids": []uint{gm1.ID},
		"only_failed":    false,
		"concurrency":    10,
		"request_id":     intentID,
	}, userHeaders)
	if conflict.Code != http.StatusConflict || !strings.Contains(conflict.Body.String(), httpapi.ErrorCodeIdempotencyConflict) {
		t.Fatalf("mismatched replay = %d: %s", conflict.Code, conflict.Body.String())
	}

	// 2. 非 Outlook sell_enabled=true 在真实 PG16 下返回 400 且整笔事务回滚（3 组不变、revision 不递增）。
	rootHeaders := f.sessionHeaders(t, f.root)
	badPatch := f.doJSON(http.MethodPatch, "/api/admin/mail-planes", map[string]any{
		"expected_version": 1,
		"domain_enabled":   false,
		"families":         []map[string]any{{"family": "gmail", "sell_enabled": true, "reclaim_hours": 12}},
	}, rootHeaders)
	if badPatch.Code != http.StatusBadRequest {
		t.Fatalf("pg gmail sell_enabled=true = %d, want 400: %s", badPatch.Code, badPatch.Body.String())
	}
	var mp models.SystemMailPlaneSettings
	requirePG(t, f.conn.First(&mp, "id = ?", 1).Error)
	if mp.Revision != 1 || !mp.DomainEnabled {
		t.Fatalf("pg rollback failed: revision=%d domain_enabled=%v", mp.Revision, mp.DomainEnabled)
	}

	// 3. 真实 PG16 下 GET /api/admin/remote-inventory T06 查询 + summary + 回收留信且下任隔离。
	famJSON, err := db.EncodeMailPlaneFamilySettings([]models.MailPlaneFamilySetting{
		{Family: models.RemoteFamilyOutlook, SellEnabled: true, ReclaimHours: 24},
		{Family: models.RemoteFamilyGmail, SellEnabled: false, ReclaimHours: 24},
	})
	requirePG(t, err)
	requirePG(t, f.conn.Model(&models.SystemMailPlaneSettings{}).Where("id = ?", 1).Update("family_settings_json", famJSON).Error)

	pool := models.RemotePool{Family: models.RemoteFamilyOutlook, Name: "PGPool", Enabled: true}
	requirePG(t, f.conn.Create(&pool).Error)
	connRow := models.RemoteConnection{
		OwnerID: f.root.ID, AccessMode: models.RemoteAccessModePool, PoolID: &pool.ID,
		ProviderKind: "microsoft_graph", Address: "pg-pool-box@outlook.com", DisplayName: "PG Box",
		Status: "healthy", InventoryStatus: models.RemotePoolInventoryAvailable, SecretCipher: "sealed",
	}
	requirePG(t, f.conn.Create(&connRow).Error)

	invRes := f.doJSON(http.MethodGet, "/api/admin/remote-inventory?per_page=50&q=PGPool&sort=email&direction=asc", nil, rootHeaders)
	if invRes.Code != http.StatusOK {
		t.Fatalf("pg GET /api/admin/remote-inventory = %d: %s", invRes.Code, invRes.Body.String())
	}
	var invEnv struct {
		Data struct {
			Total   int64 `json:"total"`
			Summary struct {
				Total     int64 `json:"total"`
				Available int64 `json:"available"`
			} `json:"summary"`
		} `json:"data"`
	}
	requirePG(t, json.Unmarshal(invRes.Body.Bytes(), &invEnv))
	if invEnv.Data.Total != 1 || invEnv.Data.Summary.Total != 1 || invEnv.Data.Summary.Available != 1 {
		t.Fatalf("pg inventory summary mismatch: %+v", invEnv.Data)
	}

	// 分配给 user -> 写旧信 -> 回收留信 -> 再分配给 nextUser -> nextUser 看不到旧信。
	nextUser := models.User{Email: "pg-t11-next@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
	requirePG(t, f.conn.Create(&nextUser).Error)

	svc := remotepool.NewService(f.conn)
	a1, err := svc.Assign(pool.ID, connRow.ID, user.ID, 24*time.Hour)
	requirePG(t, err)
	oldMsg := models.Message{
		ID:                 "pg-t11-gen1-msg",
		OwnerID:            &user.ID,
		RemoteConnectionID: &connRow.ID,
		RemoteAssignmentID: &a1.ID,
		AccessGeneration:   a1.Generation,
		ProviderMessageKey: "pg-prov-gen1",
		Recipient:          connRow.Address,
		RecipientLocal:     "pg-pool-box",
		RecipientDomain:    "outlook.com",
		RootDomain:         "outlook.com",
		FromAddress:        "verify@example.test",
		Subject:            "PG Gen1 Secret",
		TextContent:        "123456",
		CreatedAt:          time.Now().UTC(),
		ExpiresAt:          time.Now().UTC().Add(24 * time.Hour),
	}
	requirePG(t, f.conn.Create(&oldMsg).Error)

	_, err = svc.EndLease(connRow.ID, a1.Generation, models.RemoteAssignmentStatusReturned, "done")
	requirePG(t, err)
	var kept int64
	requirePG(t, f.conn.Model(&models.Message{}).Where("id = ?", oldMsg.ID).Count(&kept).Error)
	if kept != 1 {
		t.Fatalf("pg recycle dropped message, kept=%d", kept)
	}

	requirePG(t, f.conn.Model(&models.RemoteConnection{}).Where("id = ?", connRow.ID).Update("inventory_status", models.RemotePoolInventoryAvailable).Error)
	a2, err := svc.Assign(pool.ID, connRow.ID, nextUser.ID, 24*time.Hour)
	requirePG(t, err)
	if a2.Generation <= a1.Generation {
		t.Fatalf("pg next generation = %d, want > %d", a2.Generation, a1.Generation)
	}

	nextHeaders := f.sessionHeaders(t, nextUser)
	nextMsgs := f.doJSON(http.MethodGet, fmt.Sprintf("/api/remote-connections/%d/messages?family=outlook", connRow.ID), nil, nextHeaders)
	if nextMsgs.Code != http.StatusOK || strings.Contains(nextMsgs.Body.String(), "PG Gen1 Secret") {
		t.Fatalf("pg next tenant leaked old message: %d %s", nextMsgs.Code, nextMsgs.Body.String())
	}
}
