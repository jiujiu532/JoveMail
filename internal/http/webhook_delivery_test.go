package httpapi

import (
	"context"
	"net"
	"net/http"
	"strings"
	"testing"

	"jovemail/internal/config"
	"jovemail/internal/models"
	"jovemail/internal/webhook"
)

func TestWebhookTestQueueDisableAndReadback(t *testing.T) {
	db := httpTestDB(t)
	owner := createShareTestUser(t, db, "delivery@example.test")
	router := testRouterWithConfig(t, db, func(cfg *config.Config) { cfg.WebhooksEnabled = true })
	headers := cookieHeaders(loginShareTestUser(t, router, owner.Email).Result().Cookies())
	res := perform(router, http.MethodPost, "/api/webhooks", map[string]any{
		"name": "status", "url": "https://notify.example.test/orders", "scope": models.WebhookScopeAll,
	}, headers)
	if res.Code != http.StatusCreated {
		t.Fatalf("create status = %d", res.Code)
	}
	endpoint := decodeShareEnvelope[WebhookEndpointDTO](t, res.Body.Bytes()).Data
	path := "/api/webhooks/" + uintPath(endpoint.ID)
	res = perform(router, http.MethodPost, path+"/test", nil, headers)
	if res.Code != http.StatusOK {
		t.Fatalf("test status = %d", res.Code)
	}
	queued := decodeShareEnvelope[WebhookDeliveryDTO](t, res.Body.Bytes()).Data
	if queued.ID == "" || queued.EndpointID != endpoint.ID || queued.Status != models.WebhookDeliveryStatusPending || queued.AttemptCount != 0 || queued.SucceededAt != nil {
		t.Fatal("test must return a pending delivery receipt")
	}
	setEnabled := func(enabled bool) {
		t.Helper()
		res := perform(router, http.MethodPatch, path, map[string]bool{"enabled": enabled}, headers)
		if res.Code != http.StatusOK || decodeShareEnvelope[WebhookEndpointDTO](t, res.Body.Bytes()).Data.Enabled != enabled {
			t.Fatalf("toggle status = %d", res.Code)
		}
	}
	setEnabled(false)
	res = perform(router, http.MethodPost, path+"/test", nil, headers)
	if res.Code != http.StatusConflict || !strings.Contains(res.Body.String(), webhook.ErrEndpointDisabled.Error()) {
		t.Fatalf("expected explicit disabled endpoint rejection, status = %d", res.Code)
	}
	worker := webhook.NewWorker(db)
	worker.Resolve = func(context.Context, string) ([]net.IP, error) {
		t.Fatal("disabled endpoint started a delivery")
		return nil, nil
	}
	if err := worker.RunOnce(t.Context()); err != nil {
		t.Fatal(err)
	}
	// 目标服务器的响应可能回显私有数据，投递历史只返回状态和公开错误。
	if err := db.Model(&models.WebhookDelivery{}).Where("id = ?", queued.ID).Update("response_body", "untrusted-echo").Error; err != nil {
		t.Fatal(err)
	}
	res = perform(router, http.MethodGet, path+"/deliveries", nil, headers)
	if strings.Contains(res.Body.String(), "response_body") || strings.Contains(res.Body.String(), "untrusted-echo") {
		t.Fatal("delivery response included endpoint response data")
	}
	if res.Code != http.StatusOK {
		t.Fatalf("delivery list status = %d", res.Code)
	}
	page := decodeShareEnvelope[paginatedResponse[WebhookDeliveryDTO]](t, res.Body.Bytes()).Data
	if len(page.Items) != 1 || page.Items[0].ID != queued.ID || page.Items[0].Status != models.WebhookDeliveryStatusFailed || page.Items[0].Error != webhook.ErrEndpointDisabled.Error() || page.Items[0].NextAttemptAt != nil {
		t.Fatalf("unexpected disabled delivery history, count = %d", len(page.Items))
	}
	setEnabled(true)
	res = perform(router, http.MethodPost, path+"/test", nil, headers)
	if res.Code != http.StatusOK || decodeShareEnvelope[WebhookDeliveryDTO](t, res.Body.Bytes()).Data.ID == queued.ID {
		t.Fatalf("new test status after enabling = %d", res.Code)
	}
}
