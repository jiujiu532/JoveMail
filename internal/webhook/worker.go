package webhook

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"strings"
	"time"

	"jovemail/internal/config"
	"jovemail/internal/models"
	"jovemail/internal/observability"

	"github.com/google/uuid"
	"gorm.io/gorm"
)

var retryDelays = []time.Duration{
	time.Minute,
	5 * time.Minute,
	15 * time.Minute,
	time.Hour,
	3 * time.Hour,
	6 * time.Hour,
	12 * time.Hour,
	24 * time.Hour,
}

type Worker struct {
	DB                *gorm.DB
	Client            *http.Client
	Resolve           Resolver
	Now               func() time.Time
	Jitter            func(time.Duration) time.Duration
	LockedBy          string
	MaxBatch          int
	ResponseBodyLimit int64
}

func NewWorker(db *gorm.DB) *Worker {
	return &Worker{
		DB: db,
		Client: &http.Client{
			Timeout: 10 * time.Second,
		},
		Resolve:           DefaultResolver,
		Now:               func() time.Time { return time.Now().UTC() },
		Jitter:            defaultJitter,
		LockedBy:          "webhook-worker-" + uuid.NewString(),
		MaxBatch:          10,
		ResponseBodyLimit: 4096,
	}
}

func Start(ctx context.Context, db *gorm.DB, cfg config.Config) {
	if !cfg.WebhooksEnabled {
		return
	}
	worker := NewWorker(db)
	go worker.Run(ctx)
}

func (w *Worker) Run(ctx context.Context) {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		_ = w.RunOnce(ctx)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (w *Worker) RunOnce(ctx context.Context) error {
	w.observeQueueDepth(ctx)
	deliveries, err := w.claimDueDeliveries(ctx)
	if err != nil {
		return err
	}
	defer w.observeQueueDepth(ctx)
	for i := range deliveries {
		if err := w.deliver(ctx, &deliveries[i]); err != nil {
			return err
		}
	}
	return nil
}

func (w *Worker) observeQueueDepth(ctx context.Context) {
	var count int64
	now := w.now()
	err := w.DB.WithContext(ctx).
		Model(&models.WebhookDelivery{}).
		Where("status IN ? AND (next_attempt_at IS NULL OR next_attempt_at <= ?)",
			[]string{models.WebhookDeliveryStatusPending, models.WebhookDeliveryStatusRetry},
			now,
		).
		Count(&count).Error
	if err == nil {
		observability.SetWebhookQueueDepth(count)
	}
}

func (w *Worker) claimDueDeliveries(ctx context.Context) ([]models.WebhookDelivery, error) {
	now := w.now()
	staleBefore := now.Add(-10 * time.Minute)
	limit := w.MaxBatch
	if limit <= 0 {
		limit = 10
	}
	var candidates []models.WebhookDelivery
	err := w.DB.WithContext(ctx).
		Where("((status IN ? AND (next_attempt_at IS NULL OR next_attempt_at <= ?)) OR (status = ? AND locked_at < ?))",
			[]string{models.WebhookDeliveryStatusPending, models.WebhookDeliveryStatusRetry},
			now,
			models.WebhookDeliveryStatusDelivering,
			staleBefore,
		).
		Order("next_attempt_at asc, created_at asc").
		Limit(limit).
		Find(&candidates).Error
	if err != nil {
		return nil, err
	}
	claimed := make([]models.WebhookDelivery, 0, len(candidates))
	for _, candidate := range candidates {
		result := w.DB.WithContext(ctx).Model(&models.WebhookDelivery{}).
			Where("id = ? AND ((status IN ? AND (next_attempt_at IS NULL OR next_attempt_at <= ?)) OR (status = ? AND locked_at < ?))",
				candidate.ID,
				[]string{models.WebhookDeliveryStatusPending, models.WebhookDeliveryStatusRetry},
				now,
				models.WebhookDeliveryStatusDelivering,
				staleBefore,
			).
			Updates(map[string]any{
				"status":    models.WebhookDeliveryStatusDelivering,
				"locked_at": now,
				"locked_by": w.lockedBy(),
			})
		if result.Error != nil {
			return nil, result.Error
		}
		if result.RowsAffected == 0 {
			continue
		}
		var delivery models.WebhookDelivery
		if err := w.DB.WithContext(ctx).First(&delivery, "id = ? AND status = ? AND locked_by = ? AND locked_at = ?",
			candidate.ID, models.WebhookDeliveryStatusDelivering, w.lockedBy(), now).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				continue
			}
			return nil, err
		}
		claimed = append(claimed, delivery)
	}
	return claimed, nil
}

// 同一进程也可能重新领取超时任务，旧回执不得覆盖新的领取结果。
func claimedDelivery(db *gorm.DB, delivery *models.WebhookDelivery) *gorm.DB {
	return db.Model(&models.WebhookDelivery{}).Where("id = ? AND status = ? AND locked_by = ? AND locked_at = ?",
		delivery.ID, models.WebhookDeliveryStatusDelivering, delivery.LockedBy, delivery.LockedAt)
}

func (w *Worker) cancelDisabled(ctx context.Context, delivery *models.WebhookDelivery) error {
	// 没有发出请求，不增加尝试次数或端点失败数。重新启用后不重放这条记录。
	return claimedDelivery(w.DB.WithContext(ctx), delivery).Updates(map[string]any{
		"status": models.WebhookDeliveryStatusFailed, "error": ErrEndpointDisabled.Error(),
		"locked_at": nil, "locked_by": "", "next_attempt_at": nil, "response_body": "", "response_status": nil,
	}).Error
}

func (w *Worker) deliver(ctx context.Context, delivery *models.WebhookDelivery) error {
	now := w.now()
	deliverable, err := w.messageStillDeliverable(ctx, delivery, now)
	if err != nil {
		return err
	}
	if !deliverable {
		return nil
	}
	// 逐条读取，避免使用批量领取时的端点状态。解析域名期间也可能发生停用。
	active := w.DB.WithContext(ctx).Model(&models.WebhookEndpoint{}).
		Where("id = ? AND owner_id = ? AND enabled = ? AND disabled_at IS NULL", delivery.EndpointID, delivery.OwnerID, true)
	var endpoint models.WebhookEndpoint
	if err := active.Session(&gorm.Session{}).First(&endpoint).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return w.cancelDisabled(ctx, delivery)
		}
		return err
	}
	if err := ValidateDeliveryURL(ctx, endpoint.URL, w.Resolve); err != nil {
		return w.finishFailure(ctx, delivery, now, publicDeliveryError(err), nil, "", isRetryableError(err))
	}
	attempt := delivery.AttemptCount + 1
	result := claimedDelivery(w.DB.WithContext(ctx), delivery).
		Where("EXISTS (?)", active.Select("id")).
		Updates(map[string]any{
			"attempt_count":   attempt,
			"last_attempt_at": now,
			"response_status": nil,
			"response_body":   "",
			"error":           "",
		})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected == 0 {
		return w.cancelDisabled(ctx, delivery)
	}
	claimed, err := w.deliveryStillClaimed(ctx, delivery)
	if err != nil {
		return err
	}
	if !claimed {
		return nil
	}
	timestamp := now.UTC().Format(time.RFC3339)
	rawPayload := []byte(delivery.PayloadJSON)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint.URL, bytes.NewReader(rawPayload))
	if err != nil {
		return w.finishFailure(ctx, delivery, now, "invalid webhook request", nil, "", false)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "jovemail-webhook/1")
	req.Header.Set("X-Jovemail-Event", delivery.EventType)
	req.Header.Set("X-Jovemail-Delivery", delivery.ID)
	req.Header.Set("X-Jovemail-Timestamp", timestamp)
	req.Header.Set("X-Jovemail-Signature", "v1="+Sign(endpoint.Secret, timestamp, delivery.ID, rawPayload))
	req.Header.Set("X-Jovemail-Attempt", fmt.Sprintf("%d", attempt))

	client := w.httpClient()
	resp, err := client.Do(req)
	if err != nil {
		return w.finishFailure(ctx, delivery, now, publicDeliveryError(err), nil, "", isRetryableError(err))
	}
	defer func() { _ = resp.Body.Close() }()
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, w.responseBodyLimit()+1))
	responseBody := string(body)
	if int64(len(body)) > w.responseBodyLimit() {
		responseBody = string(body[:w.responseBodyLimit()]) + "...(truncated)"
	}
	if readErr != nil {
		return w.finishFailure(ctx, delivery, now, "webhook response read failed", &resp.StatusCode, "", true)
	}
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return w.finishSuccess(ctx, delivery, now, resp.StatusCode, responseBody)
	}
	retryable := resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500
	return w.finishFailure(ctx, delivery, now, fmt.Sprintf("webhook returned HTTP %d", resp.StatusCode), &resp.StatusCode, responseBody, retryable)
}

func (w *Worker) messageStillDeliverable(ctx context.Context, delivery *models.WebhookDelivery, now time.Time) (bool, error) {
	if delivery.EventType != models.WebhookEventMessageReceived || delivery.MessageID == "" {
		return true, nil
	}
	var msg models.Message
	err := w.DB.WithContext(ctx).Select("id", "expires_at").First(&msg, "id = ?", delivery.MessageID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return false, RedactMessageDeliveriesByID(w.DB.WithContext(ctx), delivery.MessageID, now, RedactionReasonMessageDeleted)
	}
	if err != nil {
		return false, err
	}
	if !msg.ExpiresAt.After(now) {
		return false, RedactMessageDeliveriesByID(w.DB.WithContext(ctx), delivery.MessageID, now, RedactionReasonMessageExpired)
	}
	return true, nil
}

func (w *Worker) deliveryStillClaimed(ctx context.Context, delivery *models.WebhookDelivery) (bool, error) {
	var current models.WebhookDelivery
	if err := claimedDelivery(w.DB.WithContext(ctx), delivery).Select("status", "payload_json").First(&current).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return false, nil
		}
		return false, err
	}
	return current.Status == models.WebhookDeliveryStatusDelivering && current.PayloadJSON == delivery.PayloadJSON, nil
}

func (w *Worker) finishSuccess(ctx context.Context, delivery *models.WebhookDelivery, now time.Time, status int, body string) error {
	applied := false
	err := w.DB.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		result := claimedDelivery(tx, delivery).
			Updates(map[string]any{
				"status":          models.WebhookDeliveryStatusSucceeded,
				"locked_at":       nil,
				"locked_by":       "",
				"succeeded_at":    now,
				"next_attempt_at": nil,
				"response_status": status,
				"response_body":   body,
				"error":           "",
			})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected == 0 {
			return nil
		}
		applied = true
		return tx.Model(&models.WebhookEndpoint{}).Where("id = ?", delivery.EndpointID).Updates(map[string]any{
			"last_success_at": now,
			"failure_count":   0,
		}).Error
	})
	if err == nil && applied {
		observability.ObserveWebhookDelivery("success")
	}
	return err
}

func (w *Worker) finishFailure(ctx context.Context, delivery *models.WebhookDelivery, now time.Time, message string, status *int, body string, retryable bool) error {
	attempt := delivery.AttemptCount + 1
	final := !retryable || attempt >= delivery.MaxAttempts
	nextStatus := models.WebhookDeliveryStatusFailed
	var nextAttemptAt *time.Time
	if !final {
		nextStatus = models.WebhookDeliveryStatusRetry
		next := now.Add(nextRetryDelay(attempt, w.jitter()))
		nextAttemptAt = &next
	}
	applied := false
	err := w.DB.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		updates := map[string]any{
			"status":          nextStatus,
			"attempt_count":   attempt,
			"locked_at":       nil,
			"locked_by":       "",
			"last_attempt_at": now,
			"next_attempt_at": nextAttemptAt,
			"response_status": status,
			"response_body":   body,
			"error":           message,
		}
		result := claimedDelivery(tx, delivery).
			Updates(updates)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected == 0 {
			return nil
		}
		applied = true
		return tx.Model(&models.WebhookEndpoint{}).Where("id = ?", delivery.EndpointID).Updates(map[string]any{
			"last_failure_at": now,
			"failure_count":   gorm.Expr("failure_count + ?", 1),
		}).Error
	})
	if err == nil && applied {
		if final {
			observability.ObserveWebhookDelivery("failed")
		} else {
			observability.ObserveWebhookDelivery("retry")
		}
	}
	return err
}

func Sign(secret, timestamp, deliveryID string, rawPayload []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(timestamp))
	mac.Write([]byte("."))
	mac.Write([]byte(deliveryID))
	mac.Write([]byte("."))
	mac.Write(rawPayload)
	return hex.EncodeToString(mac.Sum(nil))
}

func nextRetryDelay(attempt int, jitter func(time.Duration) time.Duration) time.Duration {
	if attempt <= 0 {
		attempt = 1
	}
	index := attempt - 1
	if index >= len(retryDelays) {
		index = len(retryDelays) - 1
	}
	delay := retryDelays[index]
	if jitter != nil {
		delay += jitter(delay)
	}
	return delay
}

func defaultJitter(delay time.Duration) time.Duration {
	max := int64(delay / 5)
	if max <= 0 {
		return 0
	}
	n, err := rand.Int(rand.Reader, big.NewInt(max+1))
	if err != nil {
		return 0
	}
	return time.Duration(n.Int64())
}

func publicDeliveryError(err error) string {
	if err == nil {
		return "webhook delivery failed"
	}
	message := strings.ToLower(err.Error())
	switch {
	case strings.Contains(message, "webhook host address is not allowed"):
		return "webhook host address is not allowed"
	case strings.Contains(message, "webhook host is not allowed"):
		return "webhook host is not allowed"
	case isRetryableError(err):
		return "webhook request timed out"
	case strings.Contains(message, "resolve webhook host"), strings.Contains(message, "webhook host resolved to no addresses"):
		return "webhook host lookup failed"
	default:
		return "webhook delivery failed"
	}
}

func isRetryableError(err error) bool {
	// 请求错误的文本包含端点 URL，超时只按错误链判定。
	var netErr net.Error
	return errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &netErr) && netErr.Timeout())
}

func (w *Worker) httpClient() *http.Client {
	if w.Client == nil {
		w.Client = &http.Client{Timeout: 10 * time.Second}
	}
	client := *w.Client
	if client.Transport == nil {
		transport := http.DefaultTransport.(*http.Transport).Clone()
		transport.Proxy = nil
		transport.DialContext = safeWebhookDialer{Resolve: w.Resolve}.DialContext
		client.Transport = transport
	}
	baseCheck := client.CheckRedirect
	client.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) >= 3 {
			return http.ErrUseLastResponse
		}
		if err := ValidateDeliveryURL(req.Context(), req.URL.String(), w.Resolve); err != nil {
			return err
		}
		if baseCheck != nil {
			return baseCheck(req, via)
		}
		return nil
	}
	return &client
}

func (w *Worker) now() time.Time {
	if w.Now != nil {
		return w.Now().UTC()
	}
	return time.Now().UTC()
}

func (w *Worker) jitter() func(time.Duration) time.Duration {
	if w.Jitter != nil {
		return w.Jitter
	}
	return defaultJitter
}

func (w *Worker) lockedBy() string {
	if w.LockedBy != "" {
		return w.LockedBy
	}
	w.LockedBy = "webhook-worker-" + uuid.NewString()
	return w.LockedBy
}

func (w *Worker) responseBodyLimit() int64 {
	if w.ResponseBodyLimit > 0 {
		return w.ResponseBodyLimit
	}
	return 4096
}
