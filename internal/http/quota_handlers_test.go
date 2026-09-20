package httpapi

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/models"
	"jovemail/internal/quota"
)

func TestQuotaUsageReturnsPlanDimensionsForSession(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.Plan{
		Code:      models.PlanCodeFree,
		Name:      "Free",
		IsActive:  true,
		QuotaJSON: `{"mailboxes_total":10,"public_mailbox_daily":15,"domains":1,"api_keys":2,"api_call_daily":200,"api_call_monthly":3000,"webhooks":1,"share_links":3,"remote_connections":1,"mailbox_retention_days":7,"message_size_mb":5,"webhook_deliveries_daily":100}`,
	}).Error; err != nil {
		t.Fatal(err)
	}
	admin := models.User{
		Email:        "quota-usage-admin@example.com",
		PasswordHash: hash,
		Role:         models.UserRoleAdmin,
		Enabled:      true,
	}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	lastUsed := time.Now()
	owner := models.User{
		Email:        "quota-usage@example.com",
		PasswordHash: hash,
		Role:         models.UserRoleUser,
		Enabled:      true,
		UsedToday:    3,
		LastUsedAt:   &lastUsed,
	}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email": "quota-usage@example.com", "password": "password123",
	}, nil)
	if login.Code != http.StatusOK {
		t.Fatalf("login = %d: %s", login.Code, login.Body.String())
	}
	response := perform(router, http.MethodGet, "/api/quota/usage", nil, sessionHeaders(login))
	if response.Code != http.StatusOK {
		t.Fatalf("quota usage = %d: %s", response.Code, response.Body.String())
	}
	var payload struct {
		Data []struct {
			Name      string `json:"name"`
			Used      int64  `json:"used"`
			Limit     int64  `json:"limit"`
			Remaining int64  `json:"remaining"`
		} `json:"data"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if len(payload.Data) != len(quota.AllDimensions()) {
		t.Fatalf("quota usage dimensions = %d, want %d", len(payload.Data), len(quota.AllDimensions()))
	}
	byName := map[string]struct {
		Used      int64
		Limit     int64
		Remaining int64
	}{}
	for _, item := range payload.Data {
		byName[item.Name] = struct {
			Used      int64
			Limit     int64
			Remaining int64
		}{item.Used, item.Limit, item.Remaining}
	}
	daily, ok := byName["api_call_daily"]
	if !ok {
		t.Fatalf("api_call_daily missing in %s", response.Body.String())
	}
	if daily.Used != 3 || daily.Limit != 200 || daily.Remaining != 197 {
		t.Fatalf("api_call_daily = %+v, want used 3 limit 200 remaining 197", daily)
	}
	mailboxes, ok := byName["mailboxes_total"]
	if !ok || mailboxes.Limit != 10 {
		t.Fatalf("mailboxes_total = %+v, want limit 10", mailboxes)
	}

	anonymous := perform(router, http.MethodGet, "/api/quota/usage", nil, nil)
	if anonymous.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous quota usage = %d, want 401", anonymous.Code)
	}
}
