package pgtest

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/batchreview"
	"jovemail/internal/config"
	"jovemail/internal/db"
	httpapi "jovemail/internal/http"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/ratelimit"
	"jovemail/internal/secret"

	"gorm.io/gorm"
)

type pgT14Fixture struct {
	conn   *gorm.DB
	h      *httpapi.Handler
	router http.Handler
	now    time.Time
}

func newPGT14Fixture(t *testing.T) *pgT14Fixture {
	t.Helper()
	conn := openPostgres(t)
	now := time.Date(2026, 6, 15, 10, 0, 0, 0, time.UTC)
	root := models.User{
		Email:         "pg-t14-root@example.test",
		PasswordHash:  "x",
		Role:          models.UserRoleAdmin,
		IsRoot:        true,
		Enabled:       true,
		EmailVerified: true,
	}
	requirePG(t, conn.Create(&root).Error)
	cal, calRow, err := db.ConfirmSiteCalendar(conn, "Asia/Shanghai", &root.ID, models.SiteCalendarSourceInstall, now)
	requirePG(t, err)
	ciph, err := secret.New("pg-t14-secret-key-0123456789abcdef")
	requirePG(t, err)

	var rlStep atomic.Int64
	h := &httpapi.Handler{
		Config: config.Config{
			DevMode:             false,
			PublicBaseURL:       "https://mail.example.test",
			SessionSecret:       "pg-t14-session-secret",
			SecretEncryptionKey: "pg-t14-secret-key-0123456789abcdef",
			FrontendDist:        t.TempDir(),
			BatchReviewGrace:    2 * time.Minute,
		},
		DB:       conn,
		Sessions: auth.NewSessionService("pg-t14-session-secret", conn),
		APIKeys:  auth.APIKeyService{DB: conn, Calendar: cal},
		Secrets:  ciph,
		Clock:    localday.NewFixedClock(now),
		RateLimiter: ratelimit.NewWithOptions(ratelimit.Options{
			Now: func() time.Time {
				return now.Add(time.Duration(rlStep.Add(1)) * 10 * time.Second)
			},
		}),
	}
	h.SetCalendarWithRecord(cal, calRow)
	return &pgT14Fixture{
		conn:   conn,
		h:      h,
		router: httpapi.NewRouter(h),
		now:    now,
	}
}

func (f *pgT14Fixture) headers(t *testing.T, u models.User) map[string]string {
	t.Helper()
	tok, err := f.h.Sessions.Create(u.ID, u.Role, time.Hour)
	requirePG(t, err)
	return map[string]string{
		"Cookie":                      "jovemail_session=" + tok,
		"Sec-Fetch-Site":              "same-origin",
		httpapi.ConsoleContractHeader: httpapi.ConsoleContractVersion,
	}
}

func (f *pgT14Fixture) doJSON(method, path string, body any, headers map[string]string) *httptest.ResponseRecorder {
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

func TestPostgresT14PersonalWorkspacesAndSideChannelGuards(t *testing.T) {
	f := newPGT14Fixture(t)
	alice := models.User{
		Email: "pg-t14-alice@example.test", PasswordHash: "x", Role: models.UserRoleUser,
		Enabled: true, EmailVerified: true,
	}
	bob := models.User{
		Email: "pg-t14-bob@example.test", PasswordHash: "x", Role: models.UserRoleUser,
		Enabled: true, EmailVerified: true,
	}
	requirePG(t, f.conn.Create(&alice).Error)
	requirePG(t, f.conn.Create(&bob).Error)
	aliceHdrs := f.headers(t, alice)
	bobHdrs := f.headers(t, bob)

	dom := models.Domain{
		Domain: "pgt14.example.test", Mode: models.DomainModePrivate, OwnerID: &alice.ID,
		MXVerified: true, Active: true,
	}
	requirePG(t, f.conn.Create(&dom).Error)
	box := models.Mailbox{
		Email: "inbox@pgt14.example.test", LocalPart: "inbox", Host: dom.Domain,
		DomainID: dom.ID, OwnerID: alice.ID,
	}
	requirePG(t, f.conn.Create(&box).Error)

	// 1. GET /api/app/donations (PG16: 只读快照、可空列排序、汇总与跨用户隔离)
	qualAt := f.now.Add(-30 * time.Minute)
	grantAt := f.now.Add(-15 * time.Minute)
	aliceLedger1 := models.DonateDomainLedger{
		UserID: alice.ID, Domain: "cool.pgt14.test", DomainID: &dom.ID, Stage: models.DonateStageJunior,
		FactorBPS: 10000, RewardEligible: true, RewardCents: 120, RewardAPICalls: 12, RewardDraws: 1,
		MinStayDays: 7, CommitmentDays: 30, RepairDays: 7, ViolationDays: 90,
		EligibleFrom: f.now.Add(7 * 24 * time.Hour), Status: models.DonateLedgerActive, CreatedAt: f.now.Add(-2 * time.Hour),
	}
	aliceLedger2 := models.DonateDomainLedger{
		UserID: alice.ID, Domain: "granted.pgt14.test", DomainID: &dom.ID, Stage: models.DonateStageMiddle,
		FactorBPS: 12000, RewardEligible: true, RewardCents: 280, RewardAPICalls: 28, RewardDraws: 2,
		MinStayDays: 7, CommitmentDays: 30, RepairDays: 7, ViolationDays: 90,
		EligibleFrom: f.now.Add(3 * 24 * time.Hour), QualifiedAt: &qualAt, GrantedAt: &grantAt,
		Status: models.DonateLedgerActive, CreatedAt: f.now.Add(-1 * time.Hour),
	}
	bobLedger := models.DonateDomainLedger{
		UserID: bob.ID, Domain: "bob.pgt14.test", Stage: models.DonateStageJunior,
		FactorBPS: 10000, RewardEligible: true, RewardCents: 500, RewardAPICalls: 50, RewardDraws: 5,
		MinStayDays: 7, CommitmentDays: 30, RepairDays: 7, ViolationDays: 90,
		EligibleFrom: f.now.Add(7 * 24 * time.Hour), Status: models.DonateLedgerActive, CreatedAt: f.now,
	}
	requirePG(t, f.conn.Create(&aliceLedger1).Error)
	requirePG(t, f.conn.Create(&aliceLedger2).Error)
	requirePG(t, f.conn.Create(&bobLedger).Error)

	rec := f.doJSON(http.MethodGet, "/api/app/donations?sort=eligible_from&direction=asc&per_page=50", nil, aliceHdrs)
	if rec.Code != http.StatusOK {
		t.Fatalf("PG GET /api/app/donations = %d: %s", rec.Code, rec.Body.String())
	}
	var donEnv struct {
		Data struct {
			Total   int64            `json:"total"`
			Summary map[string]int64 `json:"summary"`
		} `json:"data"`
	}
	requirePG(t, json.Unmarshal(rec.Body.Bytes(), &donEnv))
	donBuckets := donEnv.Data.Summary["cooling"] + donEnv.Data.Summary["qualified"] + donEnv.Data.Summary["granted"] + donEnv.Data.Summary["paused"] + donEnv.Data.Summary["exited"]
	if donEnv.Data.Total != 2 || donEnv.Data.Summary["cooling"] != 1 || donEnv.Data.Summary["qualified"] != 0 || donEnv.Data.Summary["granted"] != 1 || donBuckets != donEnv.Data.Total || donEnv.Data.Summary["total_reward_cents"] != 400 {
		t.Fatalf("PG /api/app/donations unexpected: %+v", donEnv.Data)
	}
	recBobDon := f.doJSON(http.MethodGet, "/api/app/donations?donation_id="+strconv.FormatUint(uint64(bobLedger.ID), 10), nil, aliceHdrs)
	if recBobDon.Code != http.StatusOK {
		t.Fatalf("PG cross-user donation_id = %d", recBobDon.Code)
	}
	var crossEnv struct {
		Data struct {
			Total int64 `json:"total"`
		} `json:"data"`
	}
	requirePG(t, json.Unmarshal(recBobDon.Body.Bytes(), &crossEnv))
	if crossEnv.Data.Total != 0 {
		t.Fatalf("PG cross-user donation_id leaked %d rows", crossEnv.Data.Total)
	}

	// 2. GET /api/app/batch-tasks & GET /api/app/batch-tasks/:id/items (PG16 GROUP BY + message_available)
	msg := models.Message{
		ID: "pg-t14-msg-1", Recipient: box.Email, RecipientLocal: box.LocalPart, RecipientDomain: box.Host,
		RootDomain: dom.Domain, DomainID: &dom.ID, OwnerID: &alice.ID, MailboxID: &box.ID,
		FromAddress: "sender@example.test", Subject: "pg-msg", TextContent: "body",
		CreatedAt: f.now, ExpiresAt: f.now.Add(time.Hour),
	}
	requirePG(t, f.conn.Create(&msg).Error)

	task := models.BatchTask{
		OwnerID: alice.ID, Name: "PG Task 1", Mode: "precise", DurationMinutes: 30,
		Status: "completed", CreatedAt: f.now.Add(-time.Hour), UpdatedAt: f.now,
	}
	requirePG(t, f.conn.Create(&task).Error)
	round := models.BatchRound{
		TaskID: task.ID, StartedAt: f.now.Add(-time.Hour), Deadline: f.now.Add(-30 * time.Minute),
		CheckUntil: f.now.Add(-28 * time.Minute), Status: "completed",
	}
	requirePG(t, f.conn.Create(&round).Error)
	target := models.BatchTarget{
		TaskID: task.ID, Email: box.Email, Expected: "PGSecretExpected",
		MailboxID: box.ID, RoundID: &round.ID, Status: "confirmed", OriginalStatus: "confirmed",
		Revision: 1, MessageID: msg.ID, Corrected: false,
	}
	requirePG(t, f.conn.Create(&target).Error)

	btRec := f.doJSON(http.MethodGet, "/api/app/batch-tasks?sort=updated_at&direction=desc&per_page=50", nil, aliceHdrs)
	if btRec.Code != http.StatusOK {
		t.Fatalf("PG GET /api/app/batch-tasks = %d: %s", btRec.Code, btRec.Body.String())
	}
	var btEnv struct {
		Data struct {
			Items   []batchreview.TaskDTO `json:"items"`
			Total   int64                 `json:"total"`
			Summary map[string]int64      `json:"summary"`
		} `json:"data"`
	}
	requirePG(t, json.Unmarshal(btRec.Body.Bytes(), &btEnv))
	if btEnv.Data.Total != 1 || len(btEnv.Data.Items) != 1 || btEnv.Data.Items[0].Total != 1 || btEnv.Data.Items[0].Confirmed != 1 || btEnv.Data.Summary["completed"] != 1 {
		t.Fatalf("PG /api/app/batch-tasks unexpected: %+v", btEnv.Data)
	}

	itemsPath := "/api/app/batch-tasks/" + strconv.FormatUint(uint64(task.ID), 10) + "/items"
	biRec := f.doJSON(http.MethodGet, itemsPath+"?status=confirmed&corrected=false&round_id="+strconv.FormatUint(uint64(round.ID), 10), nil, aliceHdrs)
	if biRec.Code != http.StatusOK {
		t.Fatalf("PG GET %s = %d: %s", itemsPath, biRec.Code, biRec.Body.String())
	}
	var biEnv struct {
		Data struct {
			Items   []batchreview.TargetDTO `json:"items"`
			Total   int64                   `json:"total"`
			Summary map[string]int64        `json:"summary"`
		} `json:"data"`
	}
	requirePG(t, json.Unmarshal(biRec.Body.Bytes(), &biEnv))
	if biEnv.Data.Total != 1 || !biEnv.Data.Items[0].MessageAvailable || biEnv.Data.Summary["confirmed"] != 1 {
		t.Fatalf("PG %s unexpected: %+v", itemsPath, biEnv.Data)
	}
	if wrong := f.doJSON(http.MethodGet, itemsPath, nil, bobHdrs); wrong.Code != http.StatusNotFound {
		t.Fatalf("PG wrong owner on %s = %d, want 404", itemsPath, wrong.Code)
	}

	// 3. GET /api/webhooks?q=... (PG16 CHR(63) 无斜杠 ?query 与路径令牌防侧信道)
	wh := models.WebhookEndpoint{
		OwnerID: alice.ID, Name: "PG NoSlash Hook",
		URL:           "https://pg.hook.example.test?token=PGQuerySecret777",
		Secret:        "whsec_pg_secret_555",
		SecretPreview: "whsec_pg...555",
		Enabled:       true, Scope: models.WebhookScopeAll, CreatedAt: f.now,
	}
	requirePG(t, f.conn.Create(&wh).Error)

	whHit := f.doJSON(http.MethodGet, "/api/webhooks?q=pg.hook.example.test&per_page=500", nil, aliceHdrs)
	if whHit.Code != http.StatusOK {
		t.Fatalf("PG GET /api/webhooks host hit = %d: %s", whHit.Code, whHit.Body.String())
	}
	var whEnv struct {
		Data struct {
			Total   int64 `json:"total"`
			Summary struct {
				Total   int64 `json:"total"`
				Enabled int64 `json:"enabled"`
			} `json:"summary"`
		} `json:"data"`
	}
	requirePG(t, json.Unmarshal(whHit.Body.Bytes(), &whEnv))
	if whEnv.Data.Total != 1 || whEnv.Data.Summary.Enabled != 1 {
		t.Fatalf("PG /api/webhooks host hit unexpected: %+v", whEnv.Data)
	}
	for _, secretQ := range []string{"PGQuerySecret777", "whsec_pg_secret_555"} {
		whLeak := f.doJSON(http.MethodGet, "/api/webhooks?q="+url.QueryEscape(secretQ), nil, aliceHdrs)
		if whLeak.Code != http.StatusOK {
			t.Fatalf("PG /api/webhooks leak probe %s = %d: %s", secretQ, whLeak.Code, whLeak.Body.String())
		}
		var leakEnv struct {
			Data struct {
				Total int64 `json:"total"`
			} `json:"data"`
		}
		requirePG(t, json.Unmarshal(whLeak.Body.Bytes(), &leakEnv))
		if leakEnv.Data.Total != 0 {
			t.Fatalf("PG /api/webhooks q=%q leaked %d rows", secretQ, leakEnv.Data.Total)
		}
	}

	// 4. GET /api/billing/timeline (PG16 per_page=500 + 时间半开区间 + 501 报 400)
	oldOrd := models.Order{
		OrderNo: "PG-T14-OLD", UserID: alice.ID, Kind: "topup", AmountCents: 100,
		Status: models.OrderStatusPaid, Provider: models.PaymentProviderManual, CreatedAt: f.now.Add(-48 * time.Hour),
	}
	newOrd := models.Order{
		OrderNo: "PG-T14-NEW", UserID: alice.ID, Kind: "topup", AmountCents: 200,
		Status: models.OrderStatusPending, Provider: models.PaymentProviderManual, CreatedAt: f.now.Add(-1 * time.Hour),
	}
	requirePG(t, f.conn.Create(&oldOrd).Error)
	requirePG(t, f.conn.Create(&newOrd).Error)

	tlRec := f.doJSON(
		http.MethodGet,
		"/api/billing/timeline?per_page=500&created_from="+url.QueryEscape(f.now.Add(-24*time.Hour).Format(time.RFC3339))+"&created_before="+url.QueryEscape(f.now.Format(time.RFC3339)),
		nil,
		aliceHdrs,
	)
	if tlRec.Code != http.StatusOK {
		t.Fatalf("PG GET /api/billing/timeline = %d: %s", tlRec.Code, tlRec.Body.String())
	}
	var tlEnv struct {
		Data struct {
			Total   int64 `json:"total"`
			PerPage int   `json:"per_page"`
		} `json:"data"`
	}
	requirePG(t, json.Unmarshal(tlRec.Body.Bytes(), &tlEnv))
	if tlEnv.Data.Total != 1 || tlEnv.Data.PerPage != 500 {
		t.Fatalf("PG /api/billing/timeline unexpected: %+v", tlEnv.Data)
	}
	if badTL := f.doJSON(http.MethodGet, "/api/billing/timeline?per_page=501", nil, aliceHdrs); badTL.Code != http.StatusBadRequest {
		t.Fatalf("PG /api/billing/timeline?per_page=501 = %d, want 400", badTL.Code)
	}

	// 5. 倒挂或空时间区间（created_from >= created_before）均返回 400。
	equalTS := url.QueryEscape(f.now.Format(time.RFC3339))
	laterTS := url.QueryEscape(f.now.Add(time.Hour).Format(time.RFC3339))
	earlierTS := url.QueryEscape(f.now.Add(-time.Hour).Format(time.RFC3339))
	for _, ep := range []string{"/api/app/donations", "/api/app/batch-tasks", "/api/billing/timeline"} {
		for _, q := range []string{
			"?created_from=" + equalTS + "&created_before=" + equalTS,
			"?created_from=" + laterTS + "&created_before=" + earlierTS,
		} {
			if badRange := f.doJSON(http.MethodGet, ep+q, nil, aliceHdrs); badRange.Code != http.StatusBadRequest {
				t.Fatalf("PG %s%s = %d, want 400: %s", ep, q, badRange.Code, badRange.Body.String())
			}
		}
	}

	// 6. 任务专用 API Key 隔离：禁止访问 /api/app/batch-tasks*（401），允许读取指定 /api/batch-tasks/:id/results（200）。
	_, taskKeyPlain, err := f.h.APIKeys.CreateBatchReader(alice.ID, task.ID, "pg-t14-task-key", 50)
	requirePG(t, err)
	taskKeyHdrs := map[string]string{"X-API-Key": taskKeyPlain}
	for _, blockedPath := range []string{"/api/app/batch-tasks", itemsPath} {
		if r := f.doJSON(http.MethodGet, blockedPath, nil, taskKeyHdrs); r.Code != http.StatusUnauthorized {
			t.Fatalf("PG task key on %s = %d, want 401: %s", blockedPath, r.Code, r.Body.String())
		}
	}
	resultsPath := "/api/batch-tasks/" + strconv.FormatUint(uint64(task.ID), 10) + "/results"
	if r := f.doJSON(http.MethodGet, resultsPath, nil, taskKeyHdrs); r.Code != http.StatusOK {
		t.Fatalf("PG task key on %s = %d, want 200: %s", resultsPath, r.Code, r.Body.String())
	}
}
