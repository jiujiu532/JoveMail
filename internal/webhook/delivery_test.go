package webhook

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"jovemail/internal/models"
)

func TestEnqueueTestRejectsInactiveBeforeStorage(t *testing.T) {
	now := time.Now().UTC()
	deleted := models.WebhookEndpoint{Enabled: true}
	deleted.DeletedAt.Time, deleted.DeletedAt.Valid = now, true
	for name, endpoint := range map[string]models.WebhookEndpoint{
		"disabled":  {Enabled: false},
		"suspended": {Enabled: true, DisabledAt: &now},
		"deleted":   deleted,
	} {
		t.Run(name, func(t *testing.T) {
			row, err := EnqueueTestDelivery(nil, endpoint, now)
			if row != nil || !errors.Is(err, ErrEndpointDisabled) {
				t.Fatalf("expected rejection before storage, got delivery=%t, err=%v", row != nil, err)
			}
		})
	}
}

func TestDeliveryTimeoutClassificationWithoutNetwork(t *testing.T) {
	lookupErr := ValidateDeliveryURL(t.Context(), "https://notify.example.test/events", func(_ context.Context, host string) ([]net.IP, error) {
		return nil, &net.DNSError{Name: host, Err: "lookup took too long", IsTimeout: true}
	})
	for _, tc := range []struct {
		name  string
		err   error
		retry bool
		want  string
	}{
		{"wrapped DNS timeout", lookupErr, true, "webhook request timed out"},
		{"HTTP deadline", &url.Error{Op: "Post", URL: "https://notify.example.test/events", Err: context.DeadlineExceeded}, true, "webhook request timed out"},
		{"timeout in URL only", &url.Error{Op: "Post", URL: "https://notify.example.test/timeout", Err: errors.New("request rejected")}, false, "webhook delivery failed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := isRetryableError(tc.err); got != tc.retry {
				t.Errorf("retry = %t, want %t", got, tc.retry)
			}
			if got := publicDeliveryError(tc.err); got != tc.want {
				t.Errorf("public error = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestEnqueueTestRejectsDisabledEndpointIncludingStaleInput(t *testing.T) {
	db := webhookTestDB(t)
	owner := createWebhookTestUser(t, db, "delivery@example.test")
	endpoint := createWebhookTestEndpoint(t, db, owner.ID, "https://notify.example.test/events", "")
	now := time.Now().UTC()
	for _, disabled := range []map[string]any{
		{"enabled": false},
		{"enabled": true, "disabled_at": now},
	} {
		if err := db.Model(&models.WebhookEndpoint{}).Where("id = ?", endpoint.ID).Updates(disabled).Error; err != nil {
			t.Fatal(err)
		}
		if row, err := EnqueueTestDelivery(db, endpoint, now); !errors.Is(err, ErrEndpointDisabled) || row != nil {
			t.Fatalf("stale enqueue = %v", err)
		}
	}
	var count int64
	if err := db.Model(&models.WebhookDelivery{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("disabled deliveries = %d, %v", count, err)
	}
}

func TestWorkerStopsDisabledQueueWithoutPostingOrReplaying(t *testing.T) {
	for _, stage := range []string{"pending", "claimed", "resolving", "retry"} {
		t.Run(stage, func(t *testing.T) {
			db := webhookTestDB(t)
			owner := createWebhookTestUser(t, db, "delivery@example.test")
			endpoint := createWebhookTestEndpoint(t, db, owner.ID, "https://notify.example.test/events", "")
			now := time.Now().UTC()
			delivery, err := EnqueueTestDelivery(db, endpoint, now)
			if err != nil || delivery.Status != models.WebhookDeliveryStatusPending {
				t.Fatalf("enqueue = %v", err)
			}
			setEnabled := func(enabled bool) {
				t.Helper()
				var disabledAt *time.Time
				if !enabled {
					disabledAt = &now
				}
				if err := db.Model(&models.WebhookEndpoint{}).Where("id = ?", endpoint.ID).Updates(map[string]any{"enabled": enabled, "disabled_at": disabledAt}).Error; err != nil {
					t.Fatal(err)
				}
			}
			worker := NewWorker(db)
			worker.Now = func() time.Time { return now }
			worker.Jitter = func(time.Duration) time.Duration { return 0 }
			worker.Resolve = publicExampleResolver
			posts := 0
			worker.Client = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				posts++
				if stage == "retry" && posts == 1 {
					return webhookHTTPResponse(http.StatusServiceUnavailable, ""), nil
				}
				return webhookHTTPResponse(http.StatusOK, ""), nil
			})}
			ctx := t.Context()
			wantPosts := 0
			if stage == "retry" {
				if err := worker.RunOnce(ctx); err != nil {
					t.Fatal(err)
				}
				now = now.Add(time.Minute)
				wantPosts = 1
			}
			if stage == "pending" || stage == "retry" {
				setEnabled(false)
			}
			claimed, err := worker.claimDueDeliveries(ctx)
			if err != nil || len(claimed) != 1 {
				t.Fatalf("claimed = %d, %v", len(claimed), err)
			}
			if stage == "claimed" {
				setEnabled(false)
			}
			if stage == "resolving" {
				worker.Resolve = func(ctx context.Context, host string) ([]net.IP, error) {
					setEnabled(false)
					return publicExampleResolver(ctx, host)
				}
			}
			if err := worker.deliver(ctx, &claimed[0]); err != nil {
				t.Fatal(err)
			}
			var row models.WebhookDelivery
			if err := db.First(&row, "id = ?", delivery.ID).Error; err != nil {
				t.Fatal(err)
			}
			if posts != wantPosts || row.Status != models.WebhookDeliveryStatusFailed || row.Error != "endpoint disabled" || row.NextAttemptAt != nil || row.LockedAt != nil || row.AttemptCount != wantPosts {
				t.Fatalf("disabled status=%q posts=%d attempts=%d", row.Status, posts, row.AttemptCount)
			}
			worker.Resolve = publicExampleResolver
			setEnabled(true)
			now = now.Add(time.Hour)
			if err := worker.RunOnce(ctx); err != nil || posts != wantPosts {
				t.Fatalf("replayed disabled delivery: posts=%d err=%v", posts, err)
			}
			if _, err := EnqueueTestDelivery(db, endpoint, now); err != nil {
				t.Fatal(err)
			}
			if err := worker.RunOnce(ctx); err != nil || posts != wantPosts+1 {
				t.Fatalf("new delivery after enabling: posts=%d err=%v", posts, err)
			}
		})
	}
}

func TestWorkerRetryRecoveryAndStaleReceipt(t *testing.T) {
	db := webhookTestDB(t)
	owner := createWebhookTestUser(t, db, "delivery@example.test")
	endpoint := createWebhookTestEndpoint(t, db, owner.ID, "https://notify.example.test/events", "")
	now := time.Now().UTC()
	delivery, err := EnqueueTestDelivery(db, endpoint, now)
	if err != nil {
		t.Fatal(err)
	}
	worker := NewWorker(db)
	worker.Now = func() time.Time { return now }
	worker.Jitter = func(time.Duration) time.Duration { return 0 }
	worker.Resolve = publicExampleResolver
	posts := 0
	worker.Client = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.Header.Get("X-Jovemail-Delivery") != delivery.ID {
			t.Fatal("retry changed delivery identity")
		}
		posts++
		if posts == 1 {
			return nil, timeoutErr{}
		}
		return webhookHTTPResponse(http.StatusNoContent, ""), nil
	})}
	ctx := t.Context()
	stale, err := worker.claimDueDeliveries(ctx)
	if err != nil || len(stale) != 1 {
		t.Fatalf("claim = %d, %v", len(stale), err)
	}
	now = now.Add(11 * time.Minute)
	fresh, err := worker.claimDueDeliveries(ctx)
	if err != nil || len(fresh) != 1 {
		t.Fatalf("reclaim = %d, %v", len(fresh), err)
	}
	if err := worker.finishSuccess(ctx, &stale[0], now, 200, ""); err != nil {
		t.Fatal(err)
	}
	if err := worker.deliver(ctx, &stale[0]); err != nil || posts != 0 {
		t.Fatalf("stale worker posted: %v", err)
	}
	if err := worker.deliver(ctx, &fresh[0]); err != nil {
		t.Fatal(err)
	}
	var retry models.WebhookDelivery
	if err := db.First(&retry, "id = ?", delivery.ID).Error; err != nil || retry.Status != models.WebhookDeliveryStatusRetry || retry.NextAttemptAt == nil || !retry.NextAttemptAt.Equal(now.Add(time.Minute)) || retry.AttemptCount != 1 || strings.Contains(retry.Error, endpoint.URL) {
		t.Fatalf("retry status=%q, attempts=%d, err=%v", retry.Status, retry.AttemptCount, err)
	}
	if err := worker.RunOnce(ctx); err != nil || posts != 1 {
		t.Fatalf("early retry posts=%d, err=%v", posts, err)
	}
	now = now.Add(time.Minute)
	if err := worker.RunOnce(ctx); err != nil {
		t.Fatal(err)
	}
	var done models.WebhookDelivery
	if err := db.First(&done, "id = ?", delivery.ID).Error; err != nil || posts != 2 || done.Status != models.WebhookDeliveryStatusSucceeded || done.NextAttemptAt != nil || done.Error != "" || done.AttemptCount != 2 {
		t.Fatalf("recovery status=%q posts=%d attempts=%d, err=%v", done.Status, posts, done.AttemptCount, err)
	}
	if err := db.First(&endpoint, endpoint.ID).Error; err != nil || endpoint.FailureCount != 0 || endpoint.LastFailureAt == nil || endpoint.LastSuccessAt == nil {
		t.Fatalf("endpoint history missing after retry: %v", err)
	}
}
