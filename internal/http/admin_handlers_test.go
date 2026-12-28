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

	"github.com/gin-gonic/gin"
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
	patch := perform(router, http.MethodPatch, path, map[string]any{"failure_threshold": 3}, headers)
	if patch.Code != http.StatusOK {
		t.Fatalf("save threshold: %d %s", patch.Code, patch.Body.String())
	}
	for _, value := range []any{true, false, nil} {
		got := perform(router, http.MethodPatch, path, map[string]any{"global_probe_enabled": value, "failure_threshold": 5}, headers)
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
	Items      []adminQuotaAlert `json:"items"`
	Total      int64             `json:"total"`
	Page       int               `json:"page"`
	TotalPages int               `json:"total_pages"`
} {
	t.Helper()
	var envelope struct {
		Data struct {
			Items      []adminQuotaAlert `json:"items"`
			Total      int64             `json:"total"`
			Page       int               `json:"page"`
			TotalPages int               `json:"total_pages"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		t.Fatal(err)
	}
	return envelope.Data
}

// 回归缺陷 #7：GET /api/admin/quota-alerts 分页越界时不得回绕到第 1 页数据，
// 否则响应 page 字段与实际返回的 items 不一致，靠空数组终止的客户端会无限循环。
func TestAdminQuotaAlertsOutOfRangePageReturnsEmptyItems(t *testing.T) {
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
	for i := 0; i < 2; i++ {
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
	gin.SetMode(gin.ReleaseMode)
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/admin/quota-alerts?page=99&per_page=8", nil)
	c.Set(userContext, &admin)

	handler.adminQuotaAlerts(c)

	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	data := decodeQuotaAlertEnvelope(t, recorder.Body.Bytes())
	if len(data.Items) != 0 {
		t.Fatalf("items = %#v, want empty slice for out-of-range page", data.Items)
	}
	if data.Page != 99 {
		t.Fatalf("page = %d, want 99 (must echo requested page)", data.Page)
	}
	if data.Total != 2 {
		t.Fatalf("total = %d, want 2", data.Total)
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
	gin.SetMode(gin.ReleaseMode)
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/admin/quota-alerts?page=1&per_page=20", nil)
	c.Set(userContext, &admin)
	handler.adminQuotaAlerts(c)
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
