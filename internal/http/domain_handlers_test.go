package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
)

// 回归缺陷 #8：POST /api/domains/batch-request 超过批量上限时必须显式 400，
// 不得静默截断到前 50 条后仍返回 201。
func TestBatchRequestDomainRejectsOverLimit(t *testing.T) {
	db := httpTestDB(t)
	user := models.User{Email: "batch-owner@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}

	items := make([]string, domainBatchMaxItems+1)
	for i := range items {
		items[i] = fmt.Sprintf(`{"domain":"batch%d.example.test"}`, i)
	}
	body := []byte(`{"domains":[` + strings.Join(items, ",") + `],"mode":"private"}`)

	handler := &Handler{DB: db}
	gin.SetMode(gin.ReleaseMode)
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/domains/batch-request", bytes.NewReader(body))
	c.Request.Header.Set("Content-Type", "application/json")
	c.Set(userContext, &user)

	handler.batchRequestDomain(c)

	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	if strings.Contains(recorder.Body.String(), `"results"`) {
		t.Fatalf("over-limit response must not contain truncated results: %s", recorder.Body.String())
	}
}

// 确认未超限（<=50 条）时行为不受本次修复影响，仍是 201 且逐项处理。
func TestBatchRequestDomainAllowsUpToLimit(t *testing.T) {
	db := httpTestDB(t)
	user := models.User{Email: "batch-owner-ok@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}

	body := []byte(`{"domains":[{"domain":"one.example.test"},{"domain":"two.example.test"}],"mode":"private"}`)

	handler := &Handler{DB: db}
	gin.SetMode(gin.ReleaseMode)
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/domains/batch-request", bytes.NewReader(body))
	c.Request.Header.Set("Content-Type", "application/json")
	c.Set(userContext, &user)

	handler.batchRequestDomain(c)

	if recorder.Code != http.StatusCreated {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var envelope struct {
		Data struct {
			Results []struct {
				Status string `json:"status"`
			} `json:"results"`
		} `json:"data"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	if len(envelope.Data.Results) != 2 {
		t.Fatalf("results = %#v, want 2 items", envelope.Data.Results)
	}
	for _, r := range envelope.Data.Results {
		if r.Status != "created" {
			t.Fatalf("result status = %q, want created", r.Status)
		}
	}
}
