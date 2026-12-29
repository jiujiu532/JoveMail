package pgtest

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	"jovemail/internal/db"
	"jovemail/internal/domainpool"
	httpapi "jovemail/internal/http"
	"jovemail/internal/jobs"
	"jovemail/internal/models"
	"jovemail/internal/secret"
)

func TestPostgresSettingsMigrationAndUpgrade(t *testing.T) {
	// 1. 全新空库幂等迁移两次，核对 26 号迁移、两张历史表、全部版本列与非白名单 CHECK 约束。
	name := createTestDatabase(t)
	for pass := 1; pass <= 2; pass++ {
		conn := connectPostgres(t, name)
		requirePG(t, db.AutoMigrate(conn))
		var valid bool
		requirePG(t, conn.Raw(`
SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 26 AND name = 'settings_versions_and_history')
  AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'plan_config_history')
  AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'settings_config_histories')
  AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'plan_config_history' AND column_name = 'schema_version' AND data_type = 'bigint')
  AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'settings_config_histories' AND column_name = 'schema_version' AND data_type = 'bigint')
  AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'system_billing_settings' AND column_name = 'pricing_rev' AND is_nullable = 'NO' AND data_type = 'bigint')
  AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'system_billing_settings' AND column_name = 'payment_rev' AND is_nullable = 'NO' AND data_type = 'bigint')
  AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'login_settings' AND column_name = 'registration_rev' AND is_nullable = 'NO' AND data_type = 'bigint')
  AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'login_settings' AND column_name = 'security_rev' AND is_nullable = 'NO' AND data_type = 'bigint')
  AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'plans' AND column_name = 'config_rev' AND is_nullable = 'NO' AND data_type = 'bigint')
  AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'system_mail_plane_settings' AND column_name = 'revision' AND is_nullable = 'NO' AND data_type = 'bigint')
  AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'oauth_provider_settings' AND column_name = 'revision' AND is_nullable = 'NO' AND data_type = 'bigint')
  AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'system_quota_settings' AND column_name = 'revision' AND is_nullable = 'NO' AND data_type = 'bigint')
  AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'domain_check_settings' AND column_name = 'revision' AND is_nullable = 'NO' AND data_type = 'bigint')`).Scan(&valid).Error)
		if !valid {
			t.Fatalf("pass %d: PostgreSQL 000026 settings version/history schema check failed", pass)
		}
		pool, err := conn.DB()
		requirePG(t, err)
		requirePG(t, pool.Close())
	}

	// 2. 模拟存量老库升级：在 8 张设置表均预置数据，删除新增版本列与 26 号迁移记录，
	//    关闭旧连接池后用新连接执行 AutoMigrate + Ensure*（避免同池 pgx 计划缓存 SQLSTATE 0A000），逐表验证版本回填为 1。
	upgradeDBName := createTestDatabase(t)
	conn := connectPostgres(t, upgradeDBName)
	requirePG(t, db.AutoMigrate(conn))
	_, err := db.EnsureBillingSettings(conn)
	requirePG(t, err)
	_, err = db.EnsureLoginSettings(conn)
	requirePG(t, err)
	_, err = db.EnsureSystemMailPlaneSettings(conn)
	requirePG(t, err)
	_, err = db.EnsureSystemQuotaSettings(conn)
	requirePG(t, err)
	_, err = jobs.EnsureDomainCheckSettings(conn)
	requirePG(t, err)
	_, err = domainpool.LoadSettings(conn)
	requirePG(t, err)
	requirePG(t, conn.Create(&models.OAuthProviderSetting{
		Provider: "github", ClientID: "pg-cid", Enabled: false, Revision: 1,
	}).Error)

	// 验证 PG CHECK 约束拒绝非白名单 scope。
	if badErr := conn.Exec(
		"INSERT INTO settings_config_histories (scope, object_id, version, schema_version, safe_snapshot, actor_id, actor_email, saved_at) VALUES ('billing_rules', 1, 1, 1, '{}', 1, 'root@test', NOW())",
	).Error; badErr == nil {
		t.Fatal("PostgreSQL CHECK constraint failed to reject non-whitelist scope billing_rules")
	}

	for _, stmt := range []string{
		"ALTER TABLE system_billing_settings DROP COLUMN pricing_rev",
		"ALTER TABLE system_billing_settings DROP COLUMN payment_rev",
		"ALTER TABLE login_settings DROP COLUMN registration_rev",
		"ALTER TABLE login_settings DROP COLUMN security_rev",
		"ALTER TABLE plans DROP COLUMN config_rev",
		"ALTER TABLE system_mail_plane_settings DROP COLUMN revision",
		"ALTER TABLE oauth_provider_settings DROP COLUMN revision",
		"ALTER TABLE system_quota_settings DROP COLUMN revision",
		"ALTER TABLE domain_check_settings DROP COLUMN revision",
		"DROP TABLE plan_config_history",
		"DROP TABLE settings_config_histories",
		"DELETE FROM schema_migrations WHERE version = 26",
	} {
		requirePG(t, conn.Exec(stmt).Error)
	}
	oldPool, err := conn.DB()
	requirePG(t, err)
	requirePG(t, oldPool.Close())

	// 使用全新连接池重跑迁移与 Ensure*，规避 pgx 计划缓存因 DDL 变更触发 SQLSTATE 0A000。
	fresh := connectPostgres(t, upgradeDBName)
	defer func() {
		if pool, poolErr := fresh.DB(); poolErr == nil {
			_ = pool.Close()
		}
	}()
	requirePG(t, db.AutoMigrate(fresh))
	_, err = db.EnsureBillingSettings(fresh)
	requirePG(t, err)
	_, err = db.EnsureLoginSettings(fresh)
	requirePG(t, err)
	_, err = db.EnsureSystemMailPlaneSettings(fresh)
	requirePG(t, err)
	_, err = db.EnsureSystemQuotaSettings(fresh)
	requirePG(t, err)
	_, err = jobs.EnsureDomainCheckSettings(fresh)
	requirePG(t, err)

	checkMinRevOne := func(table, col string) {
		t.Helper()
		var minRev int64
		requirePG(t, fresh.Raw("SELECT MIN("+col+") FROM "+table).Row().Scan(&minRev))
		if minRev != 1 {
			t.Fatalf("upgraded PG %s.%s = %d, want 1", table, col, minRev)
		}
	}
	checkMinRevOne("system_billing_settings", "pricing_rev")
	checkMinRevOne("system_billing_settings", "payment_rev")
	checkMinRevOne("login_settings", "registration_rev")
	checkMinRevOne("login_settings", "security_rev")
	checkMinRevOne("plans", "config_rev")
	checkMinRevOne("system_mail_plane_settings", "revision")
	checkMinRevOne("oauth_provider_settings", "revision")
	checkMinRevOne("system_quota_settings", "revision")
	checkMinRevOne("domain_check_settings", "revision")
	checkMinRevOne("donate_reward_settings", "revision")
}

// TestPostgresConcurrentSettingsConflictRealTwoConnections 在真实 PostgreSQL 16 多连接下验证：
// 1. 同一保存范围（donate_rewards）双连接同时提交 v1，严格 1 成功(200) + 1 冲突(409 VERSION_CONFLICT)；
// 2. 独立保存范围（billing-rules 与 payment-settings）共享同一行并行写，双方均成功互不覆盖；
// 3. OAuth 首存（expected_version: 0）双连接并发竞争，严格 1×200 + 1×409 VERSION_CONFLICT（无 PG 25P02 500 且零密钥泄露）；
// 4. 独立保存范围（registration-settings 与 login-security）共享 login_settings 同一行并行写，双方均成功互不覆盖。
func TestPostgresConcurrentSettingsConflictRealTwoConnections(t *testing.T) {
	conn := openPostgres(t)
	root := models.User{
		Email:         "pg-t07-root@example.test",
		PasswordHash:  "x",
		Role:          models.UserRoleAdmin,
		IsRoot:        true,
		Enabled:       true,
		EmailVerified: true,
	}
	requirePG(t, conn.Create(&root).Error)
	cal, calRow, err := db.ConfirmSiteCalendar(conn, "UTC", &root.ID, models.SiteCalendarSourceInstall, time.Now().UTC())
	requirePG(t, err)
	_, err = db.EnsureBillingSettings(conn)
	requirePG(t, err)
	_, err = db.EnsureLoginSettings(conn)
	requirePG(t, err)

	ciph, err := secret.New("pg-t07-secret-key-0123456789abcdef")
	requirePG(t, err)

	h := &httpapi.Handler{
		Config: config.Config{
			DevMode:             false,
			PublicBaseURL:       "https://mail.example.test",
			SessionSecret:       "pg-t07-session-secret",
			SecretEncryptionKey: "pg-t07-secret-key-0123456789abcdef",
			FrontendDist:        t.TempDir(),
		},
		DB:       conn,
		Sessions: auth.NewSessionService("pg-t07-session-secret", conn),
		APIKeys:  auth.APIKeyService{DB: conn, Calendar: cal},
		Secrets:  ciph,
	}
	h.SetCalendarWithRecord(cal, calRow)
	token, err := h.Sessions.Create(root.ID, root.Role, time.Hour)
	requirePG(t, err)
	router := httpapi.NewRouter(h)

	doWriteRaw := func(method, path string, raw []byte) *httptest.ResponseRecorder {
		req := httptest.NewRequestWithContext(t.Context(), method, path, bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		req.Header.Set(httpapi.ConsoleContractHeader, httpapi.ConsoleContractVersion)
		req.AddCookie(&http.Cookie{Name: "jovemail_session", Value: token})
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}

	marshalBody := func(body map[string]any) []byte {
		t.Helper()
		raw, mErr := json.Marshal(body)
		requirePG(t, mErr)
		return raw
	}

	// 1) 同一保存范围 donate_rewards 双并发竞争 v1 -> 严格 1×200 + 1×409 VERSION_CONFLICT。
	machine := `{"base_cents":100,"base_api_calls":50,"base_draws":1,"levels":[{"name":"junior","days":0,"factor_bps":10000}],"prizes":[{"id":"p1","kind":"empty","weight":1}]}`
	donatePayloads := [][]byte{
		marshalBody(map[string]any{
			"expected_version": 1, "min_stay_days": 7, "commitment_days": 30,
			"repair_days": 7, "violation_days": 90, "exit_limit": 3, "machine_json": machine,
		}),
		marshalBody(map[string]any{
			"expected_version": 1, "min_stay_days": 8, "commitment_days": 31,
			"repair_days": 7, "violation_days": 90, "exit_limit": 3, "machine_json": machine,
		}),
	}
	start := make(chan struct{})
	results := make([]*httptest.ResponseRecorder, 2)
	var wg sync.WaitGroup
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			results[idx] = doWriteRaw(http.MethodPut, "/api/admin/donate-rewards/settings", donatePayloads[idx])
		}(i)
	}
	close(start)
	wg.Wait()

	okCount, conflictCount := 0, 0
	for _, rec := range results {
		switch rec.Code {
		case http.StatusOK:
			okCount++
		case http.StatusConflict:
			conflictCount++
			var env struct {
				Code string `json:"code"`
				Data struct {
					CurrentVersion int64 `json:"current_version"`
				} `json:"data"`
			}
			requirePG(t, json.Unmarshal(rec.Body.Bytes(), &env))
			if env.Code != httpapi.ErrorCodeVersionConflict || env.Data.CurrentVersion != 2 {
				t.Fatalf("unexpected PG 409 body: %s", rec.Body.String())
			}
		default:
			t.Fatalf("unexpected PG concurrent status %d: %s", rec.Code, rec.Body.String())
		}
	}
	if okCount != 1 || conflictCount != 1 {
		t.Fatalf("PG concurrent donate write: ok=%d conflict=%d, want 1/1", okCount, conflictCount)
	}

	// 2) 独立保存范围并行写（billing-rules 与 payment-settings 共享 system_billing_settings id=1）-> 双双成功互不覆盖。
	rulesPayload := marshalBody(map[string]any{
		"expected_version": 1, "domain_unit_cents": 333, "topup_cents": 500,
	})
	payPayload := marshalBody(map[string]any{
		"expected_version": 1, "epay_pid": "pg-pid-1", "manual_claim_note": "pg-note",
	})
	startSplit := make(chan struct{})
	var splitWG sync.WaitGroup
	var rulesRec, payRec *httptest.ResponseRecorder
	splitWG.Add(2)
	go func() {
		defer splitWG.Done()
		<-startSplit
		rulesRec = doWriteRaw(http.MethodPatch, "/api/admin/billing-rules", rulesPayload)
	}()
	go func() {
		defer splitWG.Done()
		<-startSplit
		payRec = doWriteRaw(http.MethodPatch, "/api/admin/payment-settings", payPayload)
	}()
	close(startSplit)
	splitWG.Wait()

	if rulesRec.Code != http.StatusOK || payRec.Code != http.StatusOK {
		t.Fatalf("PG split concurrent writes failed: rules=%d (%s) pay=%d (%s)",
			rulesRec.Code, rulesRec.Body.String(), payRec.Code, payRec.Body.String())
	}
	var finalBilling models.SystemBillingSettings
	requirePG(t, conn.First(&finalBilling, 1).Error)
	if finalBilling.PricingRev != 2 || finalBilling.PaymentRev != 2 ||
		finalBilling.DomainUnitCents != 333 || finalBilling.EpayPID != "pg-pid-1" || finalBilling.ManualClaimNote != "pg-note" {
		t.Fatalf("PG split concurrent write clobbered sibling columns: %+v", finalBilling)
	}

	// 3) OAuth 首存（expected_version: 0）双连接并发竞争：必须严格 1×200 + 1×409 VERSION_CONFLICT，绝不因 23505->25P02 返 500，且零密钥泄露。
	const secretA = "pg-oauth-secret-sentinel-alpha"
	const secretB = "pg-oauth-secret-sentinel-beta"
	oauthPayloads := [][]byte{
		marshalBody(map[string]any{
			"expected_version": 0, "client_id": "pg-gh-a", "client_secret": secretA, "enabled": true,
		}),
		marshalBody(map[string]any{
			"expected_version": 0, "client_id": "pg-gh-b", "client_secret": secretB, "enabled": true,
		}),
	}
	startOAuth := make(chan struct{})
	oauthRecs := make([]*httptest.ResponseRecorder, 2)
	var oauthWG sync.WaitGroup
	for i := 0; i < 2; i++ {
		oauthWG.Add(1)
		go func(idx int) {
			defer oauthWG.Done()
			<-startOAuth
			oauthRecs[idx] = doWriteRaw(http.MethodPatch, "/api/admin/oauth/providers/github", oauthPayloads[idx])
		}(i)
	}
	close(startOAuth)
	oauthWG.Wait()

	oauthOK, oauthConflict := 0, 0
	for _, rec := range oauthRecs {
		bodyStr := rec.Body.String()
		if strings.Contains(bodyStr, secretA) || strings.Contains(bodyStr, secretB) {
			t.Fatalf("PG OAuth concurrent response leaked secret: %s", bodyStr)
		}
		switch rec.Code {
		case http.StatusOK:
			oauthOK++
		case http.StatusConflict:
			oauthConflict++
			var env struct {
				Code string `json:"code"`
				Data struct {
					CurrentVersion int64          `json:"current_version"`
					Latest         map[string]any `json:"latest"`
				} `json:"data"`
			}
			requirePG(t, json.Unmarshal(rec.Body.Bytes(), &env))
			if env.Code != httpapi.ErrorCodeVersionConflict || env.Data.CurrentVersion != 1 || env.Data.Latest["client_secret_set"] != true {
				t.Fatalf("unexpected PG OAuth 409 body: %s", bodyStr)
			}
		default:
			t.Fatalf("unexpected PG OAuth concurrent status %d: %s", rec.Code, bodyStr)
		}
	}
	if oauthOK != 1 || oauthConflict != 1 {
		t.Fatalf("PG concurrent OAuth first-save: ok=%d conflict=%d, want 1/1", oauthOK, oauthConflict)
	}

	// 4) 独立保存范围并行写（registration-settings 与 login-security 共享 login_settings id=1）-> 双双成功互不覆盖。
	regPayload := marshalBody(map[string]any{
		"expected_version": 1, "registration_open": true, "smtp_from_name": "PG-Mailer",
	})
	secPayload := marshalBody(map[string]any{
		"expected_version": 1, "passkey_enabled": true,
	})
	startLogin := make(chan struct{})
	var loginWG sync.WaitGroup
	var regRec, secRec *httptest.ResponseRecorder
	loginWG.Add(2)
	go func() {
		defer loginWG.Done()
		<-startLogin
		regRec = doWriteRaw(http.MethodPatch, "/api/admin/registration-settings", regPayload)
	}()
	go func() {
		defer loginWG.Done()
		<-startLogin
		secRec = doWriteRaw(http.MethodPatch, "/api/admin/login-security", secPayload)
	}()
	close(startLogin)
	loginWG.Wait()

	if regRec.Code != http.StatusOK || secRec.Code != http.StatusOK {
		t.Fatalf("PG split login writes failed: reg=%d (%s) sec=%d (%s)",
			regRec.Code, regRec.Body.String(), secRec.Code, secRec.Body.String())
	}
	var finalLogin models.LoginSettings
	requirePG(t, conn.First(&finalLogin, 1).Error)
	if finalLogin.RegistrationRev != 2 || finalLogin.SecurityRev != 2 ||
		!finalLogin.RegistrationOpen || finalLogin.SMTPFromName != "PG-Mailer" || !finalLogin.PasskeyEnabled {
		t.Fatalf("PG split login concurrent write clobbered sibling columns: %+v", finalLogin)
	}
}
