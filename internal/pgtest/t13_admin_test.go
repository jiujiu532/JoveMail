package pgtest

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	"jovemail/internal/db"
	httpapi "jovemail/internal/http"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/ratelimit"
	"jovemail/internal/secret"

	"gorm.io/gorm"
)

type pgT13Fixture struct {
	conn   *gorm.DB
	h      *httpapi.Handler
	router http.Handler
	root   models.User
	now    time.Time
}

func newPGT13Fixture(t *testing.T) *pgT13Fixture {
	t.Helper()
	conn := openPostgres(t)
	now := time.Date(2026, 5, 1, 12, 0, 0, 0, time.UTC)
	root := models.User{
		Email:         "pg-t13-root@example.test",
		PasswordHash:  "x",
		Role:          models.UserRoleAdmin,
		IsRoot:        true,
		Enabled:       true,
		EmailVerified: true,
	}
	requirePG(t, conn.Create(&root).Error)
	cal, calRow, err := db.ConfirmSiteCalendar(conn, "Asia/Shanghai", &root.ID, models.SiteCalendarSourceInstall, now)
	requirePG(t, err)
	ciph, err := secret.New("pg-t13-secret-key-0123456789abcdef")
	requirePG(t, err)

	// 使用不启动后台清理协程的递增时钟限流器，防止同路由连续 6+ 次表驱动查询触发 burst=5 限流（429），同时保持 -race 安全。
	var rlStep atomic.Int64
	h := &httpapi.Handler{
		Config: config.Config{
			DevMode:             false,
			PublicBaseURL:       "https://mail.example.test",
			SessionSecret:       "pg-t13-session-secret",
			SecretEncryptionKey: "pg-t13-secret-key-0123456789abcdef",
			FrontendDist:        t.TempDir(),
		},
		DB:       conn,
		Sessions: auth.NewSessionService("pg-t13-session-secret", conn),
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
	return &pgT13Fixture{
		conn:   conn,
		h:      h,
		router: httpapi.NewRouter(h),
		root:   root,
		now:    now,
	}
}

func (f *pgT13Fixture) headers(t *testing.T, u models.User) map[string]string {
	t.Helper()
	tok, err := f.h.Sessions.Create(u.ID, u.Role, time.Hour)
	requirePG(t, err)
	return map[string]string{
		"Cookie":                      "jovemail_session=" + tok,
		"Sec-Fetch-Site":              "same-origin",
		httpapi.ConsoleContractHeader: httpapi.ConsoleContractVersion,
	}
}

func (f *pgT13Fixture) doJSON(method, path string, body any, headers map[string]string) *httptest.ResponseRecorder {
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

func TestPostgresT13Migration000032Upgrade(t *testing.T) {
	// 1. 全新空库执行 AutoMigrate，核对 schema_migrations 32 号记录与 BIGINT 非空列类型。
	upgradeDBName := createTestDatabase(t)
	conn := connectPostgres(t, upgradeDBName)
	requirePG(t, db.AutoMigrate(conn))
	qs, err := db.EnsureSystemQuotaSettings(conn)
	requirePG(t, err)
	if qs.ExportRetentionHours != 24 {
		t.Fatalf("fresh pg export_retention_hours = %d, want 24", qs.ExportRetentionHours)
	}

	assertSchema000032 := func(target *gorm.DB, stage string) {
		t.Helper()
		var valid bool
		requirePG(t, target.Raw(`
SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 32 AND name = 'export_retention_hours')
  AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'system_quota_settings'
        AND column_name = 'export_retention_hours'
        AND is_nullable = 'NO'
        AND data_type = 'bigint'
  )`).Scan(&valid).Error)
		if !valid {
			t.Fatalf("%s: PostgreSQL 000032 schema check failed", stage)
		}
	}
	assertSchema000032(conn, "initial")

	// 2. 模拟存量老库升级：预置 system_quota_settings 行，删列并移除 32 号迁移记录，
	//    关闭旧连接池换新连接执行 db.AutoMigrate（规避 pgx 计划缓存 SQLSTATE 0A000），验证 000032 补回 BIGINT 非空列并回填 24。
	requirePG(t, conn.Exec("ALTER TABLE system_quota_settings DROP COLUMN export_retention_hours").Error)
	requirePG(t, conn.Exec("DELETE FROM schema_migrations WHERE version = 32").Error)
	oldPool, err := conn.DB()
	requirePG(t, err)
	requirePG(t, oldPool.Close())

	fresh := connectPostgres(t, upgradeDBName)
	requirePG(t, db.AutoMigrate(fresh))
	assertSchema000032(fresh, "upgraded-from-missing-column")
	var backfilled int64
	requirePG(t, fresh.Raw("SELECT export_retention_hours FROM system_quota_settings WHERE id = 1").Scan(&backfilled).Error)
	if backfilled != 24 {
		t.Fatalf("upgraded pg export_retention_hours = %d, want 24", backfilled)
	}
	freshPool, err := fresh.DB()
	requirePG(t, err)
	requirePG(t, freshPool.Close())

	// 3. 验证 000032 自身的 UPDATE 归正越界值 0 与 999（直接跑 db.RunMigrations，不经 EnsureSystemQuotaSettings）。
	for _, badVal := range []int64{0, 999} {
		stepConn := connectPostgres(t, upgradeDBName)
		requirePG(t, stepConn.Exec("UPDATE system_quota_settings SET export_retention_hours = ? WHERE id = 1", badVal).Error)
		requirePG(t, stepConn.Exec("DELETE FROM schema_migrations WHERE version = 32").Error)
		stepPool, poolErr := stepConn.DB()
		requirePG(t, poolErr)
		requirePG(t, stepPool.Close())

		migratedConn := connectPostgres(t, upgradeDBName)
		requirePG(t, db.RunMigrations(migratedConn))
		assertSchema000032(migratedConn, "normalized-out-of-range")
		var normalized int64
		requirePG(t, migratedConn.Raw("SELECT export_retention_hours FROM system_quota_settings WHERE id = 1").Scan(&normalized).Error)
		if normalized != 24 {
			t.Fatalf("000032 failed to normalize export_retention_hours=%d -> %d, want 24", badVal, normalized)
		}
		migratedPool, mPoolErr := migratedConn.DB()
		requirePG(t, mPoolErr)
		requirePG(t, migratedPool.Close())
	}
}

func TestPostgresT13Migration000032AndSixAdminLists(t *testing.T) {
	f := newPGT13Fixture(t)
	rootHeaders := f.headers(t, f.root)

	// 1. 验证 000032 幂等重跑与默认保留时长。
	requirePG(t, db.RunMigrations(f.conn))
	qs, err := db.EnsureSystemQuotaSettings(f.conn)
	requirePG(t, err)
	if qs.ExportRetentionHours != 24 {
		t.Fatalf("pg default export_retention_hours = %d, want 24", qs.ExportRetentionHours)
	}

	// 验证 HTTP PATCH 拒绝 0 / 169 与时区写入，接受 1 / 168。
	for _, bad := range []map[string]any{
		{"expected_version": 1, "export_retention_hours": 0},
		{"expected_version": 1, "export_retention_hours": 169},
		{"expected_version": 1, "business_timezone": "UTC"},
	} {
		rec := f.doJSON(http.MethodPatch, "/api/admin/quota-settings", bad, rootHeaders)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("pg PATCH quota-settings %v = %d, want 400: %s", bad, rec.Code, rec.Body.String())
		}
	}
	recOK := f.doJSON(http.MethodPatch, "/api/admin/quota-settings", map[string]any{
		"expected_version":       1,
		"export_retention_hours": 168,
	}, rootHeaders)
	if recOK.Code != http.StatusOK || !strings.Contains(recOK.Body.String(), `"export_retention_hours":168`) {
		t.Fatalf("pg PATCH export_retention_hours=168 failed: %d %s", recOK.Code, recOK.Body.String())
	}

	// 2. 在真实 PG16 下验证 6 个新列表的 withReadView（REPEATABLE READ READ ONLY）、跨页汇总、大小写不敏感搜索与防侧信道。
	user := models.User{
		Email:         "PG-MixedCase@Example.Test",
		Nickname:      "MixedNick",
		PasswordHash:  "x",
		Role:          models.UserRoleUser,
		Enabled:       true,
		EmailVerified: true,
		CreatedAt:     f.now,
	}
	requirePG(t, f.conn.Create(&user).Error)

	dom := models.Domain{Domain: "pg-t13.test", Mode: models.DomainModePublic, Active: true, MXVerified: true}
	requirePG(t, f.conn.Create(&dom).Error)
	mb := models.Mailbox{OwnerID: user.ID, DomainID: dom.ID, LocalPart: "mixed", Host: dom.Domain, Email: "Mixed@pg-t13.test"}
	requirePG(t, f.conn.Create(&mb).Error)

	ticket := models.FeedbackTicket{
		UserID:         user.ID,
		Subject:        "PG Ticket Subject",
		Status:         models.FeedbackStatusOpen,
		LastAuthorRole: models.FeedbackAuthorUser,
		LastMessageAt:  &f.now,
		CreatedAt:      f.now,
	}
	requirePG(t, f.conn.Create(&ticket).Error)
	ticketNullLast := models.FeedbackTicket{
		UserID:         user.ID,
		Subject:        "PG Ticket Without LastMessageAt",
		Status:         models.FeedbackStatusClosed,
		LastAuthorRole: models.FeedbackAuthorAdmin,
		LastMessageAt:  nil,
		CreatedAt:      f.now.Add(-time.Hour),
	}
	requirePG(t, f.conn.Create(&ticketNullLast).Error)
	requirePG(t, f.conn.Create(&models.FeedbackMessage{
		TicketID:   ticket.ID,
		AuthorID:   user.ID,
		AuthorRole: models.FeedbackAuthorUser,
		Body:       "PG_BODY_SECRET",
	}).Error)

	ann := models.Announcement{Title: "PG Release Announcement", Content: "PG_ANN_BODY_SECRET", AdminID: f.root.ID, CreatedAt: f.now}
	requirePG(t, f.conn.Create(&ann).Error)
	requirePG(t, f.conn.Create(&models.AnnouncementRead{UserID: user.ID, AnnouncementID: ann.ID, ReadAt: f.now}).Error)

	future := f.now.Add(24 * time.Hour)
	share := models.ShareLink{
		OwnerID:      user.ID,
		TokenHash:    "pg-share-hash",
		TokenPrefix:  "share-jovemail-PGPref",
		ResourceType: models.ShareResourceTypeMailbox,
		MailboxID:    &mb.ID,
		Note:         "PG_SHARE_NOTE_SECRET",
		ExpiresAt:    &future,
		CreatedAt:    f.now,
	}
	requirePG(t, f.conn.Create(&share).Error)

	wh := models.WebhookEndpoint{
		OwnerID:       user.ID,
		Name:          "PGHookAlpha",
		URL:           "https://user:pass@hooks.example.com/services/T000/B000/owner-secret?token=secret-xyz",
		Secret:        "pg_wh_secret",
		SecretPreview: "whsec_pg...1",
		Enabled:       true,
		EventsJSON:    `["message.received"]`,
		Scope:         models.WebhookScopeDomain,
		DomainID:      &dom.ID,
		FailureCount:  2,
		CreatedAt:     f.now,
	}
	requirePG(t, f.conn.Create(&wh).Error)

	audit := models.AuditLog{
		Category:   "security",
		Severity:   "warning",
		Action:     "user.authorization",
		Actor:      f.root.Email,
		TargetType: "user",
		TargetID:   user.Email,
		Target:     user.Email,
		Metadata:   "PG_AUDIT_META_SECRET",
		CreatedAt:  f.now,
	}
	requirePG(t, f.conn.Create(&audit).Error)

	// 逐个验证大小写不敏感匹配、Webhook URL 防路径/Query/userinfo 盲注、审计 from==to 精确闭区间与隐私不命中。
	exactTS := f.now.Format(time.RFC3339)
	cases := []struct {
		name         string
		path         string
		wantTotal    int64
		wantContains string
	}{
		{"users_ci", "/api/admin/users?q=" + url.QueryEscape("pg-mixedcase"), 1, `"user":1`},
		{"feedback_ci", "/api/admin/feedback/tickets?q=" + url.QueryEscape("pg ticket subject"), 1, `"waiting_admin":1`},
		{"feedback_body_excluded", "/api/admin/feedback/tickets?q=PG_BODY_SECRET", 0, `"total":0`},
		{"announcements_ci", "/api/admin/announcements?q=" + url.QueryEscape("release announcement"), 1, `"read_records":1`},
		{"announcements_body_excluded", "/api/admin/announcements?q=PG_ANN_BODY_SECRET", 0, `"total":0`},
		{"shares_ci", "/api/admin/share-links?q=" + url.QueryEscape("pgpref"), 1, `"active":1`},
		{"shares_note_excluded", "/api/admin/share-links?q=PG_SHARE_NOTE_SECRET", 0, `"total":0`},
		{"webhooks_ci", "/api/admin/webhooks?scope=domain&q=" + url.QueryEscape("pghookalpha"), 1, `"failing":1`},
		{"webhooks_host_hit", "/api/admin/webhooks?q=" + url.QueryEscape("hooks.example.com"), 1, `"failing":1`},
		{"webhooks_domain_hit", "/api/admin/webhooks?q=" + url.QueryEscape(dom.Domain), 1, `"failing":1`},
		{"webhooks_path_secret_excluded", "/api/admin/webhooks?q=" + url.QueryEscape("owner-secret"), 0, `"total":0`},
		{"webhooks_query_secret_excluded", "/api/admin/webhooks?q=" + url.QueryEscape("token=secret-xyz"), 0, `"total":0`},
		{"webhooks_userinfo_excluded", "/api/admin/webhooks?q=" + url.QueryEscape("user:pass"), 0, `"total":0`},
		{"webhooks_path_segment_excluded", "/api/admin/webhooks?q=" + url.QueryEscape("services/T000"), 0, `"total":0`},
		{"audit_ci", "/api/admin/audit-logs?category=all&q=" + url.QueryEscape("USER.AUTHORIZATION"), 1, `"warning":`},
		{"audit_meta_excluded", "/api/admin/audit-logs?category=all&q=PG_AUDIT_META_SECRET", 0, `"total":0`},
		{"audit_exact_from_eq_to", "/api/admin/audit-logs?category=all&from=" + url.QueryEscape(exactTS) + "&to=" + url.QueryEscape(exactTS), 1, `"user.authorization"`},
	}
	for _, tc := range cases {
		rec := f.doJSON(http.MethodGet, tc.path, nil, rootHeaders)
		if rec.Code != http.StatusOK {
			t.Fatalf("pg %s (%s) = %d: %s", tc.name, tc.path, rec.Code, rec.Body.String())
		}
		var env struct {
			Data struct {
				Total int64 `json:"total"`
			} `json:"data"`
		}
		requirePG(t, json.Unmarshal(rec.Body.Bytes(), &env))
		if env.Data.Total != tc.wantTotal {
			t.Fatalf("pg %s total = %d, want %d: %s", tc.name, env.Data.Total, tc.wantTotal, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), tc.wantContains) {
			t.Fatalf("pg %s missing %q in body: %s", tc.name, tc.wantContains, rec.Body.String())
		}
	}

	// 验证 PG16 下工单默认排序（desc）与升序（asc）均保证 last_message_at IS NULL 置底。
	for _, dir := range []string{"desc", "asc"} {
		rec := f.doJSON(http.MethodGet, "/api/admin/feedback/tickets?sort=last_message_at&direction="+dir, nil, rootHeaders)
		if rec.Code != http.StatusOK {
			t.Fatalf("pg feedback sort=%s = %d: %s", dir, rec.Code, rec.Body.String())
		}
		var env struct {
			Data struct {
				Items []struct {
					ID uint `json:"id"`
				} `json:"items"`
			} `json:"data"`
		}
		requirePG(t, json.Unmarshal(rec.Body.Bytes(), &env))
		if len(env.Data.Items) != 2 || env.Data.Items[1].ID != ticketNullLast.ID {
			t.Fatalf("pg feedback %s order did not place NULL last_message_at last: %+v", dir, env.Data.Items)
		}
	}
}
