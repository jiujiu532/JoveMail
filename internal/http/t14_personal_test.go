package httpapi

import (
	"encoding/json"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"jovemail/internal/apispec"
	"jovemail/internal/auth"
	"jovemail/internal/batchreview"
	"jovemail/internal/config"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/ratelimit"

	"gorm.io/gorm"
)

func newT14HandlerAndRouter(t *testing.T, db *gorm.DB, now time.Time) (*Handler, http.Handler) {
	t.Helper()
	var step atomic.Int64
	h := &Handler{
		Config: config.Config{
			DevMode:          true,
			PublicBaseURL:    "https://mail.example.test",
			SessionSecret:    "t14-session-secret",
			FrontendDist:     t.TempDir(),
			BatchReviewGrace: 2 * time.Minute,
		},
		DB:       db,
		APIKeys:  auth.APIKeyService{DB: db},
		Sessions: auth.NewSessionService("t14-session-secret", db),
		Clock:    localday.NewFixedClock(now),
		RateLimiter: ratelimit.NewWithOptions(ratelimit.Options{
			Now: func() time.Time {
				return now.Add(time.Duration(step.Add(1)) * 10 * time.Second)
			},
		}),
	}
	h.SetCalendar(localday.SystemLocal())
	return h, NewRouter(h)
}

func t14SessionHeaders(t *testing.T, h *Handler, u models.User) map[string]string {
	t.Helper()
	hdrs := purchaseSessionHeaders(t, h, u)
	hdrs["Sec-Fetch-Site"] = "same-origin"
	hdrs[ConsoleContractHeader] = ConsoleContractVersion
	return hdrs
}

func TestT14AppDonationsPaginationFiltersIsolationAndSummary(t *testing.T) {
	db := httpTestDB(t)
	now := time.Date(2026, 6, 10, 12, 0, 0, 0, time.UTC)
	h, router := newT14HandlerAndRouter(t, db, now)

	alice := createShareTestUser(t, db, "t14-donate-alice@example.test")
	bob := createShareTestUser(t, db, "t14-donate-bob@example.test")
	aliceHeaders := t14SessionHeaders(t, h, alice)

	_, apiKeyPlain, err := h.APIKeys.CreateFor(&alice.ID, "t14-donate-key", 50, 0, nil)
	if err != nil {
		t.Fatal(err)
	}

	d1 := createShareTestDomain(t, db, "cool.alice.test", models.DomainModePublic, &alice.ID)
	d2 := createShareTestDomain(t, db, "granted.alice.test", models.DomainModePublic, &alice.ID)
	d3 := createShareTestDomain(t, db, "paused.alice.test", models.DomainModePublic, &alice.ID)
	d4 := createShareTestDomain(t, db, "exited.alice.test", models.DomainModePublic, &alice.ID)
	d5 := createShareTestDomain(t, db, "qualified.alice.test", models.DomainModePublic, &alice.ID)
	d6 := createShareTestDomain(t, db, "suspended.alice.test", models.DomainModePublic, &alice.ID)
	d7 := createShareTestDomain(t, db, "granted-paused.alice.test", models.DomainModePublic, &alice.ID)
	dBob := createShareTestDomain(t, db, "secret.bob.test", models.DomainModePublic, &bob.ID)

	t1 := now.Add(-7 * time.Hour)
	t2 := now.Add(-6 * time.Hour)
	t3 := now.Add(-5 * time.Hour)
	t4 := now.Add(-4 * time.Hour)
	t5 := now.Add(-3 * time.Hour)
	t6 := now.Add(-2 * time.Hour)
	t7 := now.Add(-1 * time.Hour)
	qualTime := t2.Add(30 * time.Minute)
	grantTime := t2.Add(45 * time.Minute)
	pauseTime := t3.Add(20 * time.Minute)
	exitTime := t4.Add(15 * time.Minute)
	pendingQualTime := t5.Add(10 * time.Minute)
	suspendTime := t6.Add(10 * time.Minute)
	grantedPauseTime := t7.Add(25 * time.Minute)

	ledgers := []models.DonateDomainLedger{
		{
			UserID: alice.ID, Domain: d1.Domain, DomainID: &d1.ID, Stage: models.DonateStageJunior,
			FactorBPS: 10000, RewardEligible: true, RewardCents: 100, RewardAPICalls: 10, RewardDraws: 1,
			MinStayDays: 7, CommitmentDays: 30, RepairDays: 7, ViolationDays: 90,
			EligibleFrom: t1.Add(7 * 24 * time.Hour), Status: models.DonateLedgerActive, CreatedAt: t1,
		},
		{
			UserID: alice.ID, Domain: d2.Domain, DomainID: &d2.ID, Stage: models.DonateStageMiddle,
			FactorBPS: 12000, RewardEligible: true, RewardCents: 300, RewardAPICalls: 30, RewardDraws: 2,
			MinStayDays: 7, CommitmentDays: 30, RepairDays: 7, ViolationDays: 90,
			EligibleFrom: t2.Add(7 * 24 * time.Hour), QualifiedAt: &qualTime, GrantedAt: &grantTime,
			Status: models.DonateLedgerActive, CreatedAt: t2,
		},
		{
			UserID: alice.ID, Domain: d3.Domain, DomainID: &d3.ID, Stage: models.DonateStageJunior,
			FactorBPS: 10000, RewardEligible: true, RewardCents: 50, RewardAPICalls: 5, RewardDraws: 0,
			MinStayDays: 7, CommitmentDays: 30, RepairDays: 7, ViolationDays: 90,
			EligibleFrom: t3.Add(7 * 24 * time.Hour), PausedAt: &pauseTime,
			Status: models.DonateLedgerActive, CreatedAt: t3,
		},
		{
			UserID: alice.ID, Domain: d4.Domain, DomainID: &d4.ID, Stage: models.DonateStageJunior,
			FactorBPS: 10000, RewardEligible: false, RewardCents: 0, RewardAPICalls: 0, RewardDraws: 0,
			MinStayDays: 7, CommitmentDays: 30, RepairDays: 7, ViolationDays: 90,
			EligibleFrom: t4.Add(7 * 24 * time.Hour), ExitedAt: &exitTime,
			Status: models.DonateLedgerExitedUser, CreatedAt: t4,
		},
		{
			UserID: alice.ID, Domain: d5.Domain, DomainID: &d5.ID, Stage: models.DonateStageMiddle,
			FactorBPS: 11000, RewardEligible: true, RewardCents: 200, RewardAPICalls: 20, RewardDraws: 1,
			MinStayDays: 7, CommitmentDays: 30, RepairDays: 7, ViolationDays: 90,
			EligibleFrom: t5.Add(7 * 24 * time.Hour), QualifiedAt: &pendingQualTime,
			Status: models.DonateLedgerActive, CreatedAt: t5,
		},
		{
			UserID: alice.ID, Domain: d6.Domain, DomainID: &d6.ID, Stage: models.DonateStageJunior,
			FactorBPS: 10000, RewardEligible: true, RewardCents: 80, RewardAPICalls: 8, RewardDraws: 0,
			MinStayDays: 7, CommitmentDays: 30, RepairDays: 7, ViolationDays: 90,
			EligibleFrom: t6.Add(7 * 24 * time.Hour), SuspendedAt: &suspendTime,
			Status: models.DonateLedgerActive, CreatedAt: t6,
		},
		{
			UserID: alice.ID, Domain: d7.Domain, DomainID: &d7.ID, Stage: models.DonateStageMiddle,
			FactorBPS: 12000, RewardEligible: true, RewardCents: 120, RewardAPICalls: 12, RewardDraws: 1,
			MinStayDays: 7, CommitmentDays: 30, RepairDays: 7, ViolationDays: 90,
			EligibleFrom: t7.Add(7 * 24 * time.Hour), QualifiedAt: &qualTime, GrantedAt: &grantTime, PausedAt: &grantedPauseTime,
			Status: models.DonateLedgerActive, CreatedAt: t7,
		},
		{
			UserID: bob.ID, Domain: dBob.Domain, DomainID: &dBob.ID, Stage: models.DonateStageSenior,
			FactorBPS: 15000, RewardEligible: true, RewardCents: 999, RewardAPICalls: 99, RewardDraws: 9,
			MinStayDays: 7, CommitmentDays: 30, RepairDays: 7, ViolationDays: 90,
			EligibleFrom: t1.Add(7 * 24 * time.Hour), Status: models.DonateLedgerActive, CreatedAt: t1,
		},
	}
	for i := range ledgers {
		if err := db.Create(&ledgers[i]).Error; err != nil {
			t.Fatal(err)
		}
	}
	bobLedgerID := ledgers[len(ledgers)-1].ID

	// 1. 认证门禁：匿名 401、仅 API Key 401。
	if res := perform(router, http.MethodGet, "/api/app/donations", nil, nil); res.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous /api/app/donations = %d, want 401", res.Code)
	}
	if res := perform(router, http.MethodGet, "/api/app/donations", nil, map[string]string{"X-API-Key": apiKeyPlain}); res.Code != http.StatusUnauthorized {
		t.Fatalf("api-key-only /api/app/donations = %d, want 401", res.Code)
	}

	type donationsPage struct {
		Items      []map[string]any `json:"items"`
		Page       int              `json:"page"`
		PerPage    int              `json:"per_page"`
		Total      int64            `json:"total"`
		TotalPages int              `json:"total_pages"`
		Summary    map[string]int64 `json:"summary"`
	}
	getDonations := func(query string) donationsPage {
		t.Helper()
		res := perform(router, http.MethodGet, "/api/app/donations"+query, nil, aliceHeaders)
		if res.Code != http.StatusOK {
			t.Fatalf("GET /api/app/donations%s = %d: %s", query, res.Code, res.Body.String())
		}
		var env testEnvelope[donationsPage]
		if err := json.Unmarshal(res.Body.Bytes(), &env); err != nil {
			t.Fatalf("decode donations%s: %v", query, err)
		}
		return env.Data
	}

	// 2. 支持 50/200/500 且非法参数报 400。
	for _, pp := range []int{50, 200, 500} {
		data := getDonations("?per_page=" + strconv.Itoa(pp))
		if data.PerPage != pp || data.Total != 7 || len(data.Items) != 7 {
			t.Fatalf("per_page=%d got per_page=%d total=%d len=%d", pp, data.PerPage, data.Total, len(data.Items))
		}
	}
	for _, bad := range []string{
		"?per_page=501", "?per_page=0", "?page=0",
		"?status=unknown", "?event=bogus", "?sort=unknown", "?direction=side",
		"?donation_id=0", "?donation_id=abc", "?domain_id=-1",
		"?created_from=not-a-time",
		"?created_from=" + url.QueryEscape(t4.Format(time.RFC3339)) + "&created_before=" + url.QueryEscape(t4.Format(time.RFC3339)),
		"?created_from=" + url.QueryEscape(t5.Format(time.RFC3339)) + "&created_before=" + url.QueryEscape(t4.Format(time.RFC3339)),
	} {
		if res := perform(router, http.MethodGet, "/api/app/donations"+bad, nil, aliceHeaders); res.Code != http.StatusBadRequest {
			t.Fatalf("bad query %s = %d, want 400: %s", bad, res.Code, res.Body.String())
		}
	}

	// 3. 跨页 summary 一致，且五桶严格互斥（优先级 exited > paused/suspended > granted > qualified > cooling：
	// d2 仅计入 granted，d6 仅计入 paused，d7 已发奖但在池暂挂优先计入 paused 不计入 granted，五桶求和恒等于 total）。
	p1 := getDonations("?per_page=2&page=1")
	p2 := getDonations("?per_page=2&page=2")
	if p1.Total != 7 || p1.TotalPages != 4 || len(p1.Items) != 2 || len(p2.Items) != 2 {
		t.Fatalf("pagination mismatch: p1=%+v p2=%+v", p1, p2)
	}
	wantSummary := map[string]int64{
		"total": 7, "active": 6, "cooling": 1, "qualified": 1, "granted": 1, "paused": 3, "exited": 1,
		"total_reward_cents": 850, "total_reward_api_calls": 85, "total_reward_draws": 5,
	}
	for k, want := range wantSummary {
		if p1.Summary[k] != want || p2.Summary[k] != want {
			t.Fatalf("summary[%q] p1=%d p2=%d, want %d", k, p1.Summary[k], p2.Summary[k], want)
		}
	}
	assertPartitionSum := func(label string, page donationsPage) {
		t.Helper()
		buckets := page.Summary["cooling"] + page.Summary["qualified"] + page.Summary["granted"] + page.Summary["paused"] + page.Summary["exited"]
		if buckets != page.Summary["total"] || buckets != page.Total {
			t.Fatalf("%s 5-bucket sum=%d != summary.total=%d / total=%d (summary=%+v)", label, buckets, page.Summary["total"], page.Total, page.Summary)
		}
	}
	assertPartitionSum("all", p1)

	// 4. event=qualified / event=cooling / event=paused / event=granted 互斥筛选，以及 status / 时间区间 / 搜索 / donation_id 定位与跨用户隔离。
	qualified := getDonations("?event=qualified")
	if qualified.Total != 1 || len(qualified.Items) != 1 || qualified.Items[0]["domain"] != d5.Domain ||
		qualified.Summary["qualified"] != 1 || qualified.Summary["granted"] != 0 {
		t.Fatalf("event=qualified unexpected: %+v", qualified)
	}
	assertPartitionSum("event=qualified", qualified)

	cooling := getDonations("?event=cooling")
	if cooling.Total != 1 || len(cooling.Items) != 1 || cooling.Items[0]["domain"] != d1.Domain ||
		cooling.Summary["cooling"] != 1 || cooling.Summary["paused"] != 0 {
		t.Fatalf("event=cooling unexpected: %+v", cooling)
	}
	assertPartitionSum("event=cooling", cooling)

	paused := getDonations("?event=paused")
	if paused.Total != 3 || len(paused.Items) != 3 || paused.Summary["paused"] != 3 || paused.Summary["cooling"] != 0 || paused.Summary["granted"] != 0 {
		t.Fatalf("event=paused unexpected: %+v", paused)
	}
	pausedDomains := []string{
		paused.Items[0]["domain"].(string),
		paused.Items[1]["domain"].(string),
		paused.Items[2]["domain"].(string),
	}
	if !slices.Contains(pausedDomains, d3.Domain) || !slices.Contains(pausedDomains, d6.Domain) || !slices.Contains(pausedDomains, d7.Domain) {
		t.Fatalf("event=paused domains = %v, want %s, %s and %s", pausedDomains, d3.Domain, d6.Domain, d7.Domain)
	}
	assertPartitionSum("event=paused", paused)

	granted := getDonations("?event=granted")
	if granted.Total != 1 || len(granted.Items) != 1 || granted.Items[0]["domain"] != d2.Domain ||
		granted.Summary["granted"] != 1 || granted.Summary["qualified"] != 0 || granted.Summary["paused"] != 0 {
		t.Fatalf("event=granted unexpected: %+v", granted)
	}
	assertPartitionSum("event=granted", granted)

	exited := getDonations("?status=" + models.DonateLedgerExitedUser)
	if exited.Total != 1 || exited.Summary["exited"] != 1 || exited.Summary["active"] != 0 || exited.Items[0]["domain"] != d4.Domain {
		t.Fatalf("status=exited_user unexpected: %+v", exited)
	}
	assertPartitionSum("status=exited_user", exited)
	ranged := getDonations("?created_from=" + url.QueryEscape(t2.Format(time.RFC3339)) + "&created_before=" + url.QueryEscape(t4.Format(time.RFC3339)))
	if ranged.Total != 2 {
		t.Fatalf("time range [t2, t4) total = %d, want 2", ranged.Total)
	}
	byDomainQ := getDonations("?q=GRANTED.alice")
	if byDomainQ.Total != 1 || byDomainQ.Items[0]["domain"] != d2.Domain {
		t.Fatalf("q domain unexpected: %+v", byDomainQ)
	}
	byOwnID := getDonations("?donation_id=" + strconv.FormatUint(uint64(ledgers[1].ID), 10))
	if byOwnID.Total != 1 || byOwnID.Items[0]["domain"] != d2.Domain {
		t.Fatalf("own donation_id unexpected: %+v", byOwnID)
	}
	// 查他人的 donation_id 与他人域名关键字必须返空集，不泄露他人记录。
	crossUserByID := getDonations("?donation_id=" + strconv.FormatUint(uint64(bobLedgerID), 10))
	if crossUserByID.Total != 0 || len(crossUserByID.Items) != 0 || crossUserByID.Summary["total"] != 0 {
		t.Fatalf("cross-user donation_id leaked: %+v", crossUserByID)
	}
	crossUserByQ := getDonations("?q=secret.bob.test")
	if crossUserByQ.Total != 0 || len(crossUserByQ.Items) != 0 {
		t.Fatalf("cross-user q leaked: %+v", crossUserByQ)
	}
}

func TestT14AppBatchTasksAndItemsDelegationAndSafeExportColumns(t *testing.T) {
	db := httpTestDB(t)
	now := time.Date(2026, 6, 10, 12, 0, 0, 0, time.UTC)
	h, router := newT14HandlerAndRouter(t, db, now)

	alice := createShareTestUser(t, db, "t14-batch-alice@example.test")
	bob := createShareTestUser(t, db, "t14-batch-bob@example.test")
	aliceHeaders := t14SessionHeaders(t, h, alice)
	bobHeaders := t14SessionHeaders(t, h, bob)

	dom := createShareTestDomain(t, db, "t14batch.test", models.DomainModePrivate, &alice.ID)
	box1 := createShareTestMailbox(t, db, alice, dom, "alpha@t14batch.test")
	box2 := createShareTestMailbox(t, db, alice, dom, "beta@t14batch.test")
	msg1 := models.Message{
		ID: "t14-msg-1", Recipient: box1.Email, RecipientLocal: box1.LocalPart, RecipientDomain: box1.Host,
		RootDomain: dom.Domain, DomainID: &dom.ID, OwnerID: &alice.ID, MailboxID: &box1.ID,
		FromAddress: "sender@example.test", Subject: "SecretSubjectXYZ", TextContent: "SecretBody999",
		CreatedAt: now, ExpiresAt: now.Add(time.Hour),
	}
	if err := db.Create(&msg1).Error; err != nil {
		t.Fatal(err)
	}

	t1 := models.BatchTask{
		OwnerID: alice.ID, Name: "Precise Audit Alpha", Mode: "precise", DurationMinutes: 30,
		Status: "completed", CreatedAt: now.Add(-2 * time.Hour), UpdatedAt: now.Add(-1 * time.Hour),
	}
	t2 := models.BatchTask{
		OwnerID: alice.ID, Name: "Quick Sweep Beta", Mode: "quick", DurationMinutes: 15,
		Status: "draft", CreatedAt: now.Add(-1 * time.Hour), UpdatedAt: now.Add(-30 * time.Minute),
	}
	tBob := models.BatchTask{
		OwnerID: bob.ID, Name: "Bob Secret Task", Mode: "quick", DurationMinutes: 15,
		Status: "running", CreatedAt: now, UpdatedAt: now,
	}
	for _, task := range []*models.BatchTask{&t1, &t2, &tBob} {
		if err := db.Create(task).Error; err != nil {
			t.Fatal(err)
		}
	}

	r1 := models.BatchRound{TaskID: t1.ID, StartedAt: now.Add(-2 * time.Hour), Deadline: now.Add(-90 * time.Minute), CheckUntil: now.Add(-88 * time.Minute), Status: "completed"}
	if err := db.Create(&r1).Error; err != nil {
		t.Fatal(err)
	}
	targets := []models.BatchTarget{
		{
			TaskID: t1.ID, Email: box1.Email, Expected: "TopSecretExpectedCode777",
			MailboxID: box1.ID, RoundID: &r1.ID, Status: "confirmed", OriginalStatus: "review",
			Revision: 2, MessageID: msg1.ID, Corrected: true,
		},
		{
			TaskID: t1.ID, Email: box2.Email, Expected: "AnotherSecret888",
			MailboxID: box2.ID, RoundID: &r1.ID, Status: "missed", OriginalStatus: "missed",
			Revision: 1, Corrected: false,
		},
		{
			TaskID: t2.ID, Email: box1.Email, MailboxID: box1.ID, Status: "pending", Revision: 1,
		},
	}
	for i := range targets {
		if err := db.Create(&targets[i]).Error; err != nil {
			t.Fatal(err)
		}
	}

	_, taskKeyPlain, err := h.APIKeys.CreateBatchReader(alice.ID, t1.ID, "t14-task-key", 50)
	if err != nil {
		t.Fatal(err)
	}
	_, normalKeyPlain, err := h.APIKeys.CreateFor(&alice.ID, "t14-normal-key", 50, 0, nil)
	if err != nil {
		t.Fatal(err)
	}

	// 1. GET /api/app/batch-tasks 本人分页、筛选、排序、summary 与隔离。
	type taskPage struct {
		Items      []batchreview.TaskDTO `json:"items"`
		Page       int                   `json:"page"`
		PerPage    int                   `json:"per_page"`
		Total      int64                 `json:"total"`
		TotalPages int                   `json:"total_pages"`
		Summary    map[string]int64      `json:"summary"`
	}
	res := perform(router, http.MethodGet, "/api/app/batch-tasks?per_page=50&sort=created_at&direction=desc", nil, aliceHeaders)
	if res.Code != http.StatusOK {
		t.Fatalf("GET /api/app/batch-tasks = %d: %s", res.Code, res.Body.String())
	}
	var tasksEnv testEnvelope[taskPage]
	if err := json.Unmarshal(res.Body.Bytes(), &tasksEnv); err != nil {
		t.Fatal(err)
	}
	if tasksEnv.Data.Total != 2 || len(tasksEnv.Data.Items) != 2 {
		t.Fatalf("unexpected batch tasks total=%d len=%d", tasksEnv.Data.Total, len(tasksEnv.Data.Items))
	}
	if tasksEnv.Data.Summary["completed"] != 1 || tasksEnv.Data.Summary["draft"] != 1 || tasksEnv.Data.Summary["running"] != 0 {
		t.Fatalf("unexpected batch tasks summary: %+v", tasksEnv.Data.Summary)
	}
	// 验证 TaskDTO total/confirmed/pending 统计准确。
	if tasksEnv.Data.Items[1].ID != t1.ID || tasksEnv.Data.Items[1].Total != 2 || tasksEnv.Data.Items[1].Confirmed != 1 || tasksEnv.Data.Items[1].Pending != 0 {
		t.Fatalf("unexpected task1 counts: %+v", tasksEnv.Data.Items[1])
	}
	// 既有 GET /api/batch-tasks 保持返回 []TaskDTO 100% 兼容。
	legacyRes := perform(router, http.MethodGet, "/api/batch-tasks", nil, aliceHeaders)
	if legacyRes.Code != http.StatusOK {
		t.Fatalf("legacy GET /api/batch-tasks = %d: %s", legacyRes.Code, legacyRes.Body.String())
	}
	var legacyEnv testEnvelope[[]batchreview.TaskDTO]
	if err := json.Unmarshal(legacyRes.Body.Bytes(), &legacyEnv); err != nil || len(legacyEnv.Data) != 2 {
		t.Fatalf("legacy GET /api/batch-tasks broken: err=%v len=%d", err, len(legacyEnv.Data))
	}

	// 2. GET /api/app/batch-tasks/:id/items 分页、筛选、summary、q 严禁搜 expected/邮件正文、错用户 404。
	type itemPage struct {
		Items      []batchreview.TargetDTO `json:"items"`
		Page       int                     `json:"page"`
		PerPage    int                     `json:"per_page"`
		Total      int64                   `json:"total"`
		TotalPages int                     `json:"total_pages"`
		Summary    map[string]int64        `json:"summary"`
	}
	itemsPath := "/api/app/batch-tasks/" + uintPath(t1.ID) + "/items"
	itemsRes := perform(router, http.MethodGet, itemsPath+"?per_page=50&round_id="+uintPath(r1.ID), nil, aliceHeaders)
	if itemsRes.Code != http.StatusOK {
		t.Fatalf("GET %s = %d: %s", itemsPath, itemsRes.Code, itemsRes.Body.String())
	}
	var itemsEnv testEnvelope[itemPage]
	if err := json.Unmarshal(itemsRes.Body.Bytes(), &itemsEnv); err != nil {
		t.Fatal(err)
	}
	if itemsEnv.Data.Total != 2 || itemsEnv.Data.Summary["confirmed"] != 1 || itemsEnv.Data.Summary["missed"] != 1 || itemsEnv.Data.Summary["corrected"] != 1 {
		t.Fatalf("unexpected items summary: %+v", itemsEnv.Data)
	}
	if !itemsEnv.Data.Items[0].MessageAvailable || itemsEnv.Data.Items[1].MessageAvailable {
		t.Fatalf("unexpected message_available flags: %+v", itemsEnv.Data.Items)
	}
	// q 搜索预期密文或邮件正文必须返回 0 条。
	for _, secretQ := range []string{"TopSecretExpectedCode777", "SecretSubjectXYZ", "SecretBody999"} {
		qRes := perform(router, http.MethodGet, itemsPath+"?q="+url.QueryEscape(secretQ), nil, aliceHeaders)
		if qRes.Code != http.StatusOK {
			t.Fatalf("q=%s status=%d", secretQ, qRes.Code)
		}
		var qEnv testEnvelope[itemPage]
		if err := json.Unmarshal(qRes.Body.Bytes(), &qEnv); err != nil || qEnv.Data.Total != 0 {
			t.Fatalf("q=%s leaked target: err=%v total=%d", secretQ, err, qEnv.Data.Total)
		}
	}
	// 不支持时间区间过滤：传 created_from 报 400。
	if badTime := perform(router, http.MethodGet, itemsPath+"?created_from=2026-06-01T00:00:00Z", nil, aliceHeaders); badTime.Code != http.StatusBadRequest {
		t.Fatalf("batch items created_from = %d, want 400", badTime.Code)
	}
	// 错用户访问 -> 404。
	if wrongOwner := perform(router, http.MethodGet, itemsPath, nil, bobHeaders); wrongOwner.Code != http.StatusNotFound {
		t.Fatalf("wrong owner on %s = %d, want 404", itemsPath, wrongOwner.Code)
	}

	// 3. 任务专用 Key 授权边界：拒绝调 /api/app/batch-tasks*（401），仅可调 /api/batch-tasks/:id/results（200）；
	//    普通 Key 调 results -> 403；仅会话调 results -> 401。
	for _, blockedPath := range []string{"/api/app/batch-tasks", itemsPath} {
		if r := perform(router, http.MethodGet, blockedPath, nil, map[string]string{"X-API-Key": taskKeyPlain}); r.Code != http.StatusUnauthorized {
			t.Fatalf("task key on %s = %d, want 401: %s", blockedPath, r.Code, r.Body.String())
		}
		if r := perform(router, http.MethodGet, blockedPath, nil, map[string]string{"X-API-Key": normalKeyPlain}); r.Code != http.StatusUnauthorized {
			t.Fatalf("normal key on %s = %d, want 401: %s", blockedPath, r.Code, r.Body.String())
		}
	}
	resultsPath := "/api/batch-tasks/" + uintPath(t1.ID) + "/results"
	if r := perform(router, http.MethodGet, resultsPath, nil, map[string]string{"X-API-Key": taskKeyPlain}); r.Code != http.StatusOK {
		t.Fatalf("task key on %s = %d, want 200: %s", resultsPath, r.Code, r.Body.String())
	}
	if r := perform(router, http.MethodGet, resultsPath, nil, map[string]string{"X-API-Key": normalKeyPlain}); r.Code != http.StatusForbidden {
		t.Fatalf("normal key on %s = %d, want 403", resultsPath, r.Code)
	}
	if r := perform(router, http.MethodGet, resultsPath, nil, aliceHeaders); r.Code != http.StatusUnauthorized {
		t.Fatalf("session-only on %s = %d, want 401", resultsPath, r.Code)
	}

	// 4. 确认 batch_review_results 数据集导出安全列白名单严禁包含邮件内容或任务密钥。
	spec, okSpec := consoleDatasetSpec("batch_review_results")
	if !okSpec {
		t.Fatal("batch_review_results dataset spec not registered")
	}
	wantCols := []string{"id", "email", "status", "original_status", "problem", "round_id", "corrected", "message_available"}
	if !slices.Equal(spec.CandidateExportColumns, wantCols) {
		t.Fatalf("batch_review_results CandidateExportColumns = %v, want %v", spec.CandidateExportColumns, wantCols)
	}
	for _, forbidden := range []string{"subject", "sender", "from_address", "body", "text_content", "html_content", "raw", "eml", "attachments", "expected", "api_key", "plain_key", "secret"} {
		if slices.Contains(spec.CandidateExportColumns, forbidden) {
			t.Fatalf("forbidden export column %q present in batch_review_results", forbidden)
		}
	}
}

func TestT14UserWebhooksFiltersSummaryAndSecretURLSideChannelGuard(t *testing.T) {
	db := httpTestDB(t)
	now := time.Date(2026, 6, 10, 12, 0, 0, 0, time.UTC)
	h, router := newT14HandlerAndRouter(t, db, now)

	alice := createShareTestUser(t, db, "t14-wh-alice@example.test")
	bob := createShareTestUser(t, db, "t14-wh-bob@example.test")
	aliceHeaders := t14SessionHeaders(t, h, alice)

	dom := createShareTestDomain(t, db, "wh.alice.test", models.DomainModePrivate, &alice.ID)
	box := createShareTestMailbox(t, db, alice, dom, "hook@wh.alice.test")

	disabledAt := now.Add(-30 * time.Minute)
	endpoints := []models.WebhookEndpoint{
		{
			OwnerID: alice.ID, Name: "Primary Hook",
			URL:           "https://user:pass999@hooks.alpha.test:8443/secret-path-token/v1?token=QuerySecretABC#fragSecret",
			Secret:        "whsec_ultra_secret_value_12345",
			SecretPreview: "whsec_ul...2345",
			Enabled:       true, Scope: models.WebhookScopeDomain, DomainID: &dom.ID,
			FailureCount: 0, CreatedAt: now.Add(-3 * time.Hour),
		},
		{
			OwnerID: alice.ID, Name: "Failing Hook",
			URL:           "https://notify.beta.test?token=NoSlashQuerySecretXYZ",
			Secret:        "whsec_failing_secret_98765",
			SecretPreview: "whsec_fa...8765",
			Enabled:       false, DisabledAt: &disabledAt, Scope: models.WebhookScopeMailbox, MailboxID: &box.ID,
			FailureCount: 3, CreatedAt: now.Add(-1 * time.Hour),
		},
		{
			OwnerID: bob.ID, Name: "Bob Private Hook",
			URL:           "https://bob.hooks.test/callback",
			Secret:        "whsec_bob_secret",
			SecretPreview: "whsec_bo...cret",
			Enabled:       true, Scope: models.WebhookScopeAll, CreatedAt: now,
		},
	}
	for i := range endpoints {
		if err := db.Create(&endpoints[i]).Error; err != nil {
			t.Fatal(err)
		}
	}
	// GORM default:true 在 Create 时会覆写布尔零值，需显式 Update("enabled", false)。
	if err := db.Model(&endpoints[1]).Update("enabled", false).Error; err != nil {
		t.Fatal(err)
	}

	type webhooksPage struct {
		Items      []WebhookEndpointDTO    `json:"items"`
		Page       int                     `json:"page"`
		PerPage    int                     `json:"per_page"`
		Total      int64                   `json:"total"`
		TotalPages int                     `json:"total_pages"`
		Summary    adminWebhooksSummaryDTO `json:"summary"`
	}
	getWebhooks := func(query string) webhooksPage {
		t.Helper()
		res := perform(router, http.MethodGet, "/api/webhooks"+query, nil, aliceHeaders)
		if res.Code != http.StatusOK {
			t.Fatalf("GET /api/webhooks%s = %d: %s", query, res.Code, res.Body.String())
		}
		var env testEnvelope[webhooksPage]
		if err := json.Unmarshal(res.Body.Bytes(), &env); err != nil {
			t.Fatal(err)
		}
		return env.Data
	}

	// 1. 50/200/500 生效，501/0 报 400，且跨用户隔离。
	for _, pp := range []int{50, 200, 500} {
		data := getWebhooks("?per_page=" + strconv.Itoa(pp))
		if data.PerPage != pp || data.Total != 2 || data.Summary.Total != 2 || data.Summary.Enabled != 1 || data.Summary.Disabled != 1 || data.Summary.Failing != 1 {
			t.Fatalf("per_page=%d unexpected: %+v", pp, data)
		}
	}
	for _, bad := range []string{"?per_page=501", "?per_page=0", "?status=unknown", "?created_from=bad"} {
		if res := perform(router, http.MethodGet, "/api/webhooks"+bad, nil, aliceHeaders); res.Code != http.StatusBadRequest {
			t.Fatalf("GET /api/webhooks%s = %d, want 400", bad, res.Code)
		}
	}

	// 2. status + 时间区间 + 脱敏 host 命中。
	failing := getWebhooks("?status=failing")
	if failing.Total != 1 || failing.Summary.Failing != 1 || failing.Summary.Disabled != 1 || failing.Summary.Enabled != 0 {
		t.Fatalf("status=failing unexpected: %+v", failing)
	}
	ranged := getWebhooks("?created_from=" + url.QueryEscape(now.Add(-2*time.Hour).Format(time.RFC3339)))
	if ranged.Total != 1 || ranged.Items[0].Name != "Failing Hook" {
		t.Fatalf("time range unexpected: %+v", ranged)
	}
	if hostHit := getWebhooks("?q=hooks.alpha.test"); hostHit.Total != 1 || hostHit.Items[0].ID != endpoints[0].ID {
		t.Fatalf("public host search failed: %+v", hostHit)
	}
	if noSlashHostHit := getWebhooks("?q=notify.beta.test"); noSlashHostHit.Total != 1 || noSlashHostHit.Items[0].ID != endpoints[1].ID {
		t.Fatalf("no-slash host search failed: %+v", noSlashHostHit)
	}

	// 3. 严禁搜 secret / URL 路径令牌 / ?token= / userinfo / fragment（全部 total=0）。
	for _, leak := range []string{
		"whsec_ultra_secret_value_12345",
		"secret-path-token",
		"QuerySecretABC",
		"NoSlashQuerySecretXYZ",
		"pass999",
		"fragSecret",
		"bob.hooks.test",
	} {
		probe := getWebhooks("?q=" + url.QueryEscape(leak))
		if probe.Total != 0 || len(probe.Items) != 0 {
			t.Fatalf("webhook search q=%q leaked %d rows", leak, probe.Total)
		}
	}
}

func TestT14PersonalBillingCDKShareAndFeedbackPerPageAndTimeRange(t *testing.T) {
	db := httpTestDB(t)
	now := time.Date(2026, 6, 10, 12, 0, 0, 0, time.UTC)
	h, router := newT14HandlerAndRouter(t, db, now)

	alice := createShareTestUser(t, db, "t14-bill-alice@example.test")
	bob := createShareTestUser(t, db, "t14-bill-bob@example.test")
	aliceHeaders := t14SessionHeaders(t, h, alice)

	// 1. 预置本人与他人订单、钱包流水、CDK 兑换、分享链接、工单。
	oldAt := now.Add(-48 * time.Hour)
	newAt := now.Add(-2 * time.Hour)

	for _, o := range []models.Order{
		{OrderNo: "T14-ALICE-OLD", UserID: alice.ID, Kind: "topup", AmountCents: 100, Status: models.OrderStatusPaid, Provider: models.PaymentProviderManual, CreatedAt: oldAt},
		{OrderNo: "T14-ALICE-NEW", UserID: alice.ID, Kind: "topup", AmountCents: 200, Status: models.OrderStatusPending, Provider: models.PaymentProviderManual, CreatedAt: newAt},
		{OrderNo: "T14-BOB-OTHER", UserID: bob.ID, Kind: "topup", AmountCents: 999, Status: models.OrderStatusPaid, Provider: models.PaymentProviderManual, CreatedAt: newAt},
	} {
		if err := db.Create(&o).Error; err != nil {
			t.Fatal(err)
		}
	}

	cdk1 := models.CDK{CodeHash: "h1", CodePrefix: "cdk-t14-old", CodeType: models.CDKTypeBalance, Status: models.CDKStatusActive, MaxUses: 1}
	cdk2 := models.CDK{CodeHash: "h2", CodePrefix: "cdk-t14-new", CodeType: models.CDKTypePlan, Status: models.CDKStatusActive, MaxUses: 1}
	cdk3 := models.CDK{CodeHash: "h3", CodePrefix: "cdk-t14-bob", CodeType: models.CDKTypeBalance, Status: models.CDKStatusActive, MaxUses: 1}
	for _, cRow := range []*models.CDK{&cdk1, &cdk2, &cdk3} {
		if err := db.Create(cRow).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, r := range []models.CDKRedemption{
		{CDKID: cdk1.ID, UserID: alice.ID, CodePrefix: cdk1.CodePrefix, CodeType: cdk1.CodeType, CreatedAt: oldAt},
		{CDKID: cdk2.ID, UserID: alice.ID, CodePrefix: cdk2.CodePrefix, CodeType: cdk2.CodeType, CreatedAt: newAt},
		{CDKID: cdk3.ID, UserID: bob.ID, CodePrefix: cdk3.CodePrefix, CodeType: cdk3.CodeType, CreatedAt: newAt},
	} {
		if err := db.Create(&r).Error; err != nil {
			t.Fatal(err)
		}
	}

	// 2. 账单时间线：仅本人记录、per_page=500 生效、501 报 400、时间区间半开过滤正确。
	tl500 := perform(router, http.MethodGet, "/api/billing/timeline?per_page=500", nil, aliceHeaders)
	if tl500.Code != http.StatusOK {
		t.Fatalf("billing timeline per_page=500 = %d: %s", tl500.Code, tl500.Body.String())
	}
	if strings.Contains(tl500.Body.String(), "T14-BOB-OTHER") {
		t.Fatal("billing timeline leaked another user's order")
	}
	var tlEnv testEnvelope[struct {
		Items   []billingTimelineItemDTO `json:"items"`
		PerPage int                      `json:"per_page"`
		Total   int64                    `json:"total"`
	}]
	if err := json.Unmarshal(tl500.Body.Bytes(), &tlEnv); err != nil || tlEnv.Data.PerPage != 500 || tlEnv.Data.Total != 2 {
		t.Fatalf("billing timeline per_page=500 payload unexpected: err=%v data=%+v", err, tlEnv.Data)
	}
	tlRange := perform(router, http.MethodGet, "/api/billing/timeline?created_from="+url.QueryEscape(now.Add(-24*time.Hour).Format(time.RFC3339))+"&created_before="+url.QueryEscape(now.Format(time.RFC3339)), nil, aliceHeaders)
	if tlRange.Code != http.StatusOK {
		t.Fatalf("billing timeline time range = %d: %s", tlRange.Code, tlRange.Body.String())
	}
	var tlRangeEnv testEnvelope[struct {
		Items []billingTimelineItemDTO `json:"items"`
		Total int64                    `json:"total"`
	}]
	if err := json.Unmarshal(tlRange.Body.Bytes(), &tlRangeEnv); err != nil || tlRangeEnv.Data.Total != 1 || tlRangeEnv.Data.Items[0].OrderNo != "T14-ALICE-NEW" {
		t.Fatalf("billing timeline time range unexpected: err=%v data=%+v", err, tlRangeEnv.Data)
	}

	// 3. CDK 兑换记录：仅本人、per_page=500 生效、时间区间生效。
	cdk500 := perform(router, http.MethodGet, "/api/cdk/redemptions?per_page=500", nil, aliceHeaders)
	if cdk500.Code != http.StatusOK || strings.Contains(cdk500.Body.String(), "cdk-t14-bob") {
		t.Fatalf("cdk redemptions per_page=500 = %d body=%s", cdk500.Code, cdk500.Body.String())
	}
	cdkRange := perform(router, http.MethodGet, "/api/cdk/redemptions?created_from="+url.QueryEscape(now.Add(-24*time.Hour).Format(time.RFC3339)), nil, aliceHeaders)
	if cdkRange.Code != http.StatusOK {
		t.Fatalf("cdk redemptions time range = %d: %s", cdkRange.Code, cdkRange.Body.String())
	}
	var cdkRangeEnv testEnvelope[cdkRedemptionListResponse]
	if err := json.Unmarshal(cdkRange.Body.Bytes(), &cdkRangeEnv); err != nil || cdkRangeEnv.Data.Total != 1 || cdkRangeEnv.Data.Items[0].CodePrefix != "cdk-t14-new" {
		t.Fatalf("cdk redemptions range unexpected: err=%v data=%+v", err, cdkRangeEnv.Data)
	}

	// 4. 全部 5 条个人列表接口校验 per_page=500 通过、per_page=501 & per_page=0 报 400。
	for _, ep := range []string{
		"/api/billing/timeline",
		"/api/billing/orders",
		"/api/cdk/redemptions",
		"/api/share-links",
		"/api/feedback/tickets",
	} {
		if r := perform(router, http.MethodGet, ep+"?per_page=500", nil, aliceHeaders); r.Code != http.StatusOK {
			t.Fatalf("%s?per_page=500 = %d: %s", ep, r.Code, r.Body.String())
		}
		for _, bad := range []string{"?per_page=501", "?per_page=0", "?per_page=-1", "?per_page=abc"} {
			if r := perform(router, http.MethodGet, ep+bad, nil, aliceHeaders); r.Code != http.StatusBadRequest {
				t.Fatalf("%s%s = %d, want 400", ep, bad, r.Code)
			}
		}
	}
	for _, ep := range []string{"/api/billing/timeline", "/api/cdk/redemptions"} {
		if r := perform(router, http.MethodGet, ep+"?created_from=invalid", nil, aliceHeaders); r.Code != http.StatusBadRequest {
			t.Fatalf("%s invalid created_from = %d, want 400", ep, r.Code)
		}
	}
}

func TestT14ProfileSavePreservesOAuthAndPasskeys(t *testing.T) {
	db := httpTestDB(t)
	now := time.Date(2026, 6, 10, 12, 0, 0, 0, time.UTC)
	h, router := newT14HandlerAndRouter(t, db, now)

	if err := db.AutoMigrate(&models.OAuthIdentity{}, &models.PasskeyCredential{}); err != nil {
		t.Fatal(err)
	}
	user := createShareTestUser(t, db, "t14-profile@example.test")
	oauthRow := models.OAuthIdentity{
		UserID:      user.ID,
		Provider:    "github",
		ProviderUID: "gh-uid-12345",
	}
	if err := db.Create(&oauthRow).Error; err != nil {
		t.Fatal(err)
	}
	passkeyRow := models.PasskeyCredential{
		UserID:       user.ID,
		CredentialID: "pk-cred-12345",
		Name:         "My YubiKey",
		Credential:   `{"id":"pk-cred-12345"}`,
	}
	if err := db.Create(&passkeyRow).Error; err != nil {
		t.Fatal(err)
	}

	headers := t14SessionHeaders(t, h, user)
	res := perform(router, http.MethodPatch, "/api/user/profile", map[string]any{"nickname": "UpdatedNickname"}, headers)
	if res.Code != http.StatusOK {
		t.Fatalf("PATCH /api/user/profile = %d: %s", res.Code, res.Body.String())
	}

	var refreshed models.User
	if err := db.First(&refreshed, user.ID).Error; err != nil || refreshed.Nickname != "UpdatedNickname" {
		t.Fatalf("nickname not updated: err=%v nick=%q", err, refreshed.Nickname)
	}

	var oauthAfter models.OAuthIdentity
	if err := db.First(&oauthAfter, oauthRow.ID).Error; err != nil || oauthAfter.Provider != "github" || oauthAfter.ProviderUID != "gh-uid-12345" {
		t.Fatalf("OAuthIdentity altered or deleted after profile save: err=%v row=%+v", err, oauthAfter)
	}
	var passkeyAfter models.PasskeyCredential
	if err := db.First(&passkeyAfter, passkeyRow.ID).Error; err != nil || passkeyAfter.CredentialID != "pk-cred-12345" || passkeyAfter.Name != "My YubiKey" {
		t.Fatalf("PasskeyCredential altered or deleted after profile save: err=%v row=%+v", err, passkeyAfter)
	}
}

func TestT14PublicDocsExcludeAdminAndAppInternalRoutesAndSSE(t *testing.T) {
	cfg := apispec.Config{BaseURL: "https://mail.example.test", Version: "1.0.0"}
	specBytes, err := json.Marshal(apispec.OpenAPIDocument(cfg))
	if err != nil {
		t.Fatal(err)
	}
	docs := map[string]string{
		"openapi":  string(specBytes),
		"markdown": apispec.Markdown(cfg),
		"skill":    apispec.SkillMarkdown(cfg),
	}
	for name, content := range docs {
		for _, forbidden := range []string{"/api/admin", "/api/app/donations", "/api/app/batch-tasks", "SSE"} {
			if strings.Contains(content, forbidden) {
				t.Fatalf("public %s unexpectedly contains forbidden substring %q", name, forbidden)
			}
		}
	}
	for _, op := range apispec.AutomationOperations() {
		if strings.HasPrefix(op.Path, "/api/admin") || strings.HasPrefix(op.Path, "/api/app/") {
			t.Fatalf("AutomationOperations must not include internal route %s %s", op.Method, op.Path)
		}
	}
	internalBytes, err := json.Marshal(apispec.InternalContractDocument(cfg))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(internalBytes), "SSE") {
		t.Fatal("internal contract document must not contain SSE substring")
	}
}
