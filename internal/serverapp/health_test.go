package serverapp

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"jovemail/internal/config"
	httpapi "jovemail/internal/http"
	"jovemail/internal/ratelimit"
)

func TestHealthReportsSMTPReadinessWithoutChangingLiveness(t *testing.T) {
	router := httpapi.NewRouter(&httpapi.Handler{
		Config:      config.Config{FrontendDist: t.TempDir()},
		RateLimiter: ratelimit.NewWithOptions(ratelimit.Options{}),
	})
	var ready atomic.Bool
	ctx := httpapi.WithSMTPReadiness(t.Context(), ready.Load)
	for i, want := range []bool{false, false, true, false, true} {
		ready.Store(want)
		req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/health", nil)
		if i != 0 {
			req = req.WithContext(ctx)
		}
		res := httptest.NewRecorder()
		router.ServeHTTP(res, req)
		var body struct {
			Success bool `json:"success"`
			Data    struct {
				Status string `json:"status"`
				Time   string `json:"time"`
				Ready  *bool  `json:"smtp_ready"`
			} `json:"data"`
		}
		if err := json.Unmarshal(res.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if res.Code != http.StatusOK || !body.Success || body.Data.Status != "ok" {
			t.Fatalf("HTTP liveness changed: %d %s", res.Code, res.Body)
		}
		if _, err := time.Parse(time.RFC3339, body.Data.Time); err != nil {
			t.Fatal(err)
		}
		if body.Data.Ready == nil || *body.Data.Ready != want {
			t.Fatalf("expected smtp_ready = %t, got %s", want, res.Body)
		}
	}
}
