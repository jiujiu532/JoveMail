package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"jovemail/internal/models"
)

func TestDomainCheckRejectsRetiredProbeSetting(t *testing.T) {
	db := httpTestDB(t)
	if err := db.AutoMigrate(&models.DomainCheckSettings{}, &models.DomainCheckRun{}); err != nil {
		t.Fatal(err)
	}
	createInstalledAdmin(t, db)
	router := testRouter(t, db)
	headers := adminLoginHeaders(t, router)
	const path = "/api/admin/domain-check-settings"
	patch := perform(router, http.MethodPatch, path, map[string]any{"expected_version": 1, "failure_threshold": 3}, headers)
	if patch.Code != http.StatusOK {
		t.Fatalf("save threshold: %d %s", patch.Code, patch.Body.String())
	}
	for _, value := range []any{true, false, nil} {
		got := perform(router, http.MethodPatch, path, map[string]any{"expected_version": 2, "global_probe_enabled": value, "failure_threshold": 5}, headers)
		if got.Code != http.StatusBadRequest {
			t.Errorf("retired setting %v: status %d, want 400", value, got.Code)
		}
	}
	get := perform(router, http.MethodGet, path, nil, headers)
	if get.Code != http.StatusOK {
		t.Fatalf("load settings: %d", get.Code)
	}
	data := decodeEnvelope(t, get.Body.Bytes())
	if _, present := data["global_probe_enabled"]; present || data["failure_threshold"] != float64(3) {
		t.Errorf("retired setting present=%t, saved threshold=%v", present, data["failure_threshold"])
	}
}

func decodeQuotaAlertEnvelope(t *testing.T, body []byte) struct {
	Items          []adminQuotaAlert `json:"items"`
	Total          int64             `json:"total"`
	Page           int               `json:"page"`
	PerPage        int               `json:"per_page"`
	TotalPages     int               `json:"total_pages"`
	Summary        map[string]int64  `json:"summary"`
	EligibleCounts map[string]int64  `json:"eligible_counts"`
} {
	t.Helper()
	var envelope struct {
		Success bool `json:"success"`
		Data    struct {
			Items          []adminQuotaAlert `json:"items"`
			Total          int64             `json:"total"`
			Page           int               `json:"page"`
			PerPage        int               `json:"per_page"`
			TotalPages     int               `json:"total_pages"`
			Summary        map[string]int64  `json:"summary"`
			EligibleCounts map[string]int64  `json:"eligible_counts"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		t.Fatal(err)
	}
	if !envelope.Success {
		t.Fatalf("expected success=true, body=%s", string(body))
	}
	return envelope.Data
}

// 回归验证 T06 统一页码校正契约：GET /api/admin/quota-alerts 请求越界页时，
// 有数据时必须将 page 钳位到末页 total_pages 并返回末页实际 items（确保 page 与 items 始终一致）；
// 零匹配时必须返回 items=[]、page=1、total_pages=1 且 summary 全 0。
func TestAdminQuotaAlertsOutOfRangePageClampsToLastPage(t *testing.T) {
	db := httpTestDB(t)
	admin := models.User{Email: "admin@example.test", PasswordHash: "x", Role: models.UserRoleAdmin, IsRoot: true, Enabled: true}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.SystemQuotaSettings{UserDailyPublicMailboxLimit: 5}).Error; err != nil {
		t.Fatal(err)
	}
	quotaSeedPlan(t, db, models.PlanCodeFree, `{"domain_mailbox_daily":5}`)
	today := time.Now().Local().Format("2006-01-02")
	for i := 0; i < 3; i++ {
		user := models.User{
			Email:              fmt.Sprintf("over-quota-%d@example.test", i),
			PasswordHash:       "x",
			Role:               models.UserRoleUser,
			Enabled:            true,
			DailyLimit:         0,
			DomainMailboxToday: 5,
			DomainMailboxDate:  today,
		}
		if err := db.Create(&user).Error; err != nil {
			t.Fatal(err)
		}
	}

	handler := &Handler{DB: db}
	clamped := serveMatchedRoute(
		http.MethodGet,
		"/api/admin/quota-alerts",
		&admin,
		handler.adminQuotaAlerts,
		httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/admin/quota-alerts?page=99&per_page=2", nil),
	)
	if clamped.Code != http.StatusOK {
		t.Fatalf("clamped status=%d body=%s", clamped.Code, clamped.Body.String())
	}
	data := decodeQuotaAlertEnvelope(t, clamped.Body.Bytes())
	if data.Total != 3 || data.TotalPages != 2 || data.Page != 2 || data.PerPage != 2 {
		t.Fatalf("clamped meta = (total=%d total_pages=%d page=%d per_page=%d), want (3, 2, 2, 2)", data.Total, data.TotalPages, data.Page, data.PerPage)
	}
	if len(data.Items) != 1 || data.Items[0].Label != "over-quota-2@example.test" {
		t.Fatalf("clamped items = %#v, want last page single item over-quota-2@example.test", data.Items)
	}
	if data.Summary["total"] != 3 || data.Summary["critical"] != 3 || data.Summary["warning"] != 0 || data.Summary["user"] != 3 || data.Summary["api_key"] != 0 {
		t.Fatalf("clamped summary = %#v, want full-match counts", data.Summary)
	}

	// 零匹配场景：即便传入越界页码，也必须稳定回落至 items=[]、page=1、total_pages=1。
	empty := serveMatchedRoute(
		http.MethodGet,
		"/api/admin/quota-alerts",
		&admin,
		handler.adminQuotaAlerts,
		httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/admin/quota-alerts?severity=warning&page=99&per_page=8", nil),
	)
	if empty.Code != http.StatusOK {
		t.Fatalf("empty status=%d body=%s", empty.Code, empty.Body.String())
	}
	emptyData := decodeQuotaAlertEnvelope(t, empty.Body.Bytes())
	if emptyData.Items == nil || len(emptyData.Items) != 0 {
		t.Fatalf("empty items = %#v, want non-nil empty slice", emptyData.Items)
	}
	if emptyData.Total != 0 || emptyData.Page != 1 || emptyData.TotalPages != 1 {
		t.Fatalf("empty meta = (total=%d page=%d total_pages=%d), want (0, 1, 1)", emptyData.Total, emptyData.Page, emptyData.TotalPages)
	}
	for _, key := range []string{"total", "critical", "warning", "user", "api_key"} {
		if emptyData.Summary[key] != 0 {
			t.Fatalf("empty summary[%q] = %d, want 0", key, emptyData.Summary[key])
		}
	}
}

func TestAdminQuotaAlertsUserUsesDomainMailboxLedgerNotAPIDaily(t *testing.T) {
	db := httpTestDB(t)
	admin := models.User{Email: "admin-ledger@example.test", PasswordHash: "x", Role: models.UserRoleAdmin, IsRoot: true, Enabled: true}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.SystemQuotaSettings{UserDailyPublicMailboxLimit: 5}).Error; err != nil {
		t.Fatal(err)
	}
	quotaSeedPlan(t, db, models.PlanCodeFree, `{"domain_mailbox_daily":5}`)
	today := time.Now().Local().Format("2006-01-02")
	exhausted := models.User{
		Email:              "public-full@example.test",
		PasswordHash:       "x",
		Role:               models.UserRoleUser,
		Enabled:            true,
		DailyLimit:         0,
		DomainMailboxToday: 5,
		DomainMailboxDate:  today,
	}
	falsePositive := models.User{
		Email:              "api-small@example.test",
		PasswordHash:       "x",
		Role:               models.UserRoleUser,
		Enabled:            true,
		DailyLimit:         1,
		DomainMailboxToday: 0,
		DomainMailboxDate:  today,
	}
	if err := db.Create(&exhausted).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&falsePositive).Error; err != nil {
		t.Fatal(err)
	}

	handler := &Handler{DB: db}
	recorder := serveMatchedRoute(
		http.MethodGet,
		"/api/admin/quota-alerts",
		&admin,
		handler.adminQuotaAlerts,
		httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/admin/quota-alerts?page=1&per_page=20", nil),
	)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	data := decodeQuotaAlertEnvelope(t, recorder.Body.Bytes())

	var sawPublicFull, sawAPIFalsePositive bool
	for _, alert := range data.Items {
		if alert.Kind != "user" {
			continue
		}
		if alert.Label == exhausted.Email {
			sawPublicFull = true
			if alert.DailyLimit != 5 || alert.UsedToday != 5 {
				t.Fatalf("public full alert = %#v, want daily 5/5 from public-mailbox ledger", alert)
			}
			if alert.Reason != "daily_exceeded" {
				t.Fatalf("public full reason = %q, want daily_exceeded", alert.Reason)
			}
		}
		if alert.Label == falsePositive.Email {
			sawAPIFalsePositive = true
		}
	}
	if !sawPublicFull {
		t.Fatalf("missing domain-mailbox exhausted alert in %#v", data.Items)
	}
	if sawAPIFalsePositive {
		t.Fatalf("API DailyLimit must not invent a public-mailbox alert: %#v", data.Items)
	}
}
