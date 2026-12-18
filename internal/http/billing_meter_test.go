package httpapi

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"testing"
	"testing/synctest"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/localday"
	"jovemail/internal/models"
	"jovemail/internal/ratelimit"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func meterTestRouter(t *testing.T, daily, total int64) (*gorm.DB, *gin.Engine, *models.APIKey, map[string]string) {
	t.Helper()
	db := httpTestDB(t)
	user := quotaEnforcementUser(t, db, "meter@example.test", nil, models.UserRoleUser)
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	h := Handler{DB: db, APIKeys: auth.APIKeyService{DB: db}, RateLimiter: ratelimit.NewWithOptions(ratelimit.Options{})}
	key, plain, err := h.APIKeys.CreateFor(&user.ID, "meter", daily, total, nil)
	if err != nil {
		t.Fatal(err)
	}
	r := gin.New()
	r.Use(gin.RecoveryWithWriter(io.Discard), h.optionalAPIKey())
	r.GET("/api/emails", h.listEmails)
	r.GET("/api/mailboxes", h.listMailboxes)
	return db, r, key, map[string]string{"X-API-Key": plain}
}

// 在事务内实际删除预占后报错，验证回滚和后续独立事务。负数表示持续失败。
func failHoldDeletes(t *testing.T, db *gorm.DB, failures int) *int {
	t.Helper()
	attempts := 0
	if err := db.Callback().Delete().After("gorm:delete").Register("test:fail_hold_delete", func(tx *gorm.DB) {
		if _, ok := tx.Statement.Dest.(*models.APICallHold); !ok || tx.RowsAffected != 1 {
			return
		}
		attempts++
		if failures < 0 || attempts <= failures {
			tx.AddError(errors.New("injected hold delete failure"))
		}
	}); err != nil {
		t.Fatal(err)
	}
	return &attempts
}

func assertMeterState(t *testing.T, db *gorm.DB, key *models.APIKey, used, pending int64) {
	t.Helper()
	var k models.APIKey
	var u models.User
	if err := db.First(&k, key.ID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(&u, *key.OwnerID).Error; err != nil {
		t.Fatal(err)
	}
	if k.TotalUsed != used || k.UsedToday != used || u.TotalUsed != used || u.UsedToday != used || u.MonthUsed != used {
		t.Errorf("key total/day %d/%d, account total/day/month %d/%d/%d, want %d", k.TotalUsed, k.UsedToday, u.TotalUsed, u.UsedToday, u.MonthUsed, used)
	}
	for model, want := range map[any]int64{&models.APICallHold{}: pending, &models.APIUsageLog{}: used, &models.CreditLedger{}: 0} {
		var n int64
		if err := db.Model(model).Count(&n).Error; err != nil || n != want {
			t.Errorf("%T rows=%d want=%d err=%v", model, n, want, err)
		}
	}
}

func TestMeterRejectedReleaseRetry(t *testing.T) {
	db, r, key, headers := meterTestRouter(t, 0, 1)
	attempts := failHoldDeletes(t, db, 1)
	got := perform(r, http.MethodGet, "/api/emails", nil, headers)
	var res envelope
	if got.Code != 400 || json.Unmarshal(got.Body.Bytes(), &res) != nil || res.Error != "valid email required" || res.Usage["remaining_total"] != "1" || *attempts != 2 {
		t.Errorf("bad parameter: status=%d body=%s delete attempts=%d", got.Code, got.Body, *attempts)
	}
	assertMeterState(t, db, key, 0, 0)
	if next := perform(r, http.MethodGet, "/api/mailboxes", nil, headers); next.Code != 200 {
		t.Fatalf("next valid request: status=%d body=%s", next.Code, next.Body)
	}
	assertMeterState(t, db, key, 1, 0)
}

func TestMeterIgnoredHoldDeleteStaysPending(t *testing.T) {
	db, r, key, headers := meterTestRouter(t, 0, 1)
	// 模拟 SQL 执行未报错，但没有领取到刚刚查出的预占行。
	if err := db.Exec(`CREATE TRIGGER ignore_hold_delete BEFORE DELETE ON api_call_holds BEGIN SELECT RAISE(IGNORE); END`).Error; err != nil {
		t.Fatal(err)
	}
	got := perform(r, http.MethodGet, "/api/emails", nil, headers)
	if got.Code != 500 {
		t.Fatalf("ignored release reported as complete: status=%d body=%s", got.Code, got.Body)
	}
	assertMeterState(t, db, key, 0, 1)
}

func TestMeterStatusOnlyReleaseRetry(t *testing.T) {
	db, r, key, headers := meterTestRouter(t, 0, 1)
	attempts := failHoldDeletes(t, db, 1)
	r.POST("/api/generate-email", func(c *gin.Context) {
		c.Status(http.StatusBadRequest)
		c.Abort()
	})
	got := perform(r, http.MethodPost, "/api/generate-email", nil, headers)
	if got.Code != 400 || got.Body.Len() != 0 || *attempts != 2 {
		t.Fatalf("status=%d body=%s delete attempts=%d", got.Code, got.Body, *attempts)
	}
	assertMeterState(t, db, key, 0, 0)
}

func TestMeterPendingDoesNotReleaseOnWriterReentry(t *testing.T) {
	for _, tc := range []struct {
		name     string
		failures int
		attempts int
		handle   gin.HandlerFunc
	}{
		{"repeated release failure", -1, 2, func(c *gin.Context) { fail(c, 400, "invalid input") }},
		{"accepted settlement failure", 1, 1, func(c *gin.Context) { writeJSON(c, 202, "accepted") }},
		{"download settlement failure", 1, 1, func(c *gin.Context) {
			c.Header("Content-Disposition", "attachment")
			c.Header("Content-Length", "5")
			c.Writer.WriteHeaderNow()
			_, _ = c.Writer.WriteString("bytes")
			c.Writer.Flush()
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db, r, key, headers := meterTestRouter(t, 0, 1)
			attempts := failHoldDeletes(t, db, tc.failures)
			r.GET("/api/email/:id/raw", tc.handle)
			got := perform(r, http.MethodGet, "/api/email/1/raw", nil, headers)
			var res envelope
			if got.Code != 500 || json.Unmarshal(got.Body.Bytes(), &res) != nil || res.Error != "call settlement pending" || *attempts != tc.attempts {
				t.Fatalf("status=%d body=%s delete attempts=%d", got.Code, got.Body, *attempts)
			}
			if got.Header().Get("Content-Disposition") != "" || got.Header().Get("Content-Length") != "" {
				t.Fatal("pending response retained download headers")
			}
			if next := perform(r, http.MethodGet, "/api/mailboxes", nil, headers); next.Code != 429 {
				t.Fatalf("pending call lost its reservation: %d", next.Code)
			}
			assertMeterState(t, db, key, 0, 1)
		})
	}
}

func TestMeterAcceptedTransactionChargedOnce(t *testing.T) {
	db, r, key, headers := meterTestRouter(t, 0, 1)
	r.POST("/api/generate-email", func(c *gin.Context) {
		if err := db.Transaction(func(tx *gorm.DB) error { return settleAcceptedCall(tx, c) }); err != nil {
			t.Fatal(err)
		}
		created(c, "accepted")
	})
	got := perform(r, http.MethodPost, "/api/generate-email", nil, headers)
	var res envelope
	if got.Code != 201 || json.Unmarshal(got.Body.Bytes(), &res) != nil || res.Usage["total_usage"] != "1" {
		t.Fatalf("status=%d body=%s", got.Code, got.Body)
	}
	assertMeterState(t, db, key, 1, 0)
}

func TestMeterInterruptedBeforeWrite(t *testing.T) {
	for _, tc := range []struct {
		method, path string
		pending      int64
	}{
		{http.MethodGet, "/api/domains/available", 0},
		{http.MethodGet, "/api/emails/next", 1},
		{http.MethodPost, "/api/generate-email", 1},
	} {
		t.Run(tc.path, func(t *testing.T) {
			db, r, key, headers := meterTestRouter(t, 0, 1)
			attempts := failHoldDeletes(t, db, 1)
			r.Handle(tc.method, tc.path, func(*gin.Context) { panic("interrupted") })
			got := perform(r, tc.method, tc.path, nil, headers)
			if got.Code != 500 || (tc.pending == 1 && *attempts != 0) || (tc.pending == 0 && *attempts != 2) {
				t.Fatalf("status=%d delete attempts=%d", got.Code, *attempts)
			}
			assertMeterState(t, db, key, 0, tc.pending)
		})
	}
}

func TestMeterDailyUsageAfterMidnight(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db, r, key, headers := meterTestRouter(t, 1, 0)
		check := func(path string, status int, used, remaining, total string) {
			t.Helper()
			got := perform(r, http.MethodGet, path, nil, headers)
			var res envelope
			if got.Code != status || json.Unmarshal(got.Body.Bytes(), &res) != nil || res.Usage["used_today"] != used || res.Usage["remaining_today"] != remaining || res.Usage["total_usage"] != total {
				t.Errorf("%s: status=%d usage=%v, want status=%d used=%s remaining=%s total=%s", path, got.Code, res.Usage, status, used, remaining, total)
			}
		}
		// 隔离时钟走过两次本地午夜，首次成功、次日拒绝和再次准入均走真实计次入口。
		midnight := localday.StartOf(time.Now()).AddDate(0, 0, 1)
		time.Sleep(time.Until(midnight.Add(-time.Second)))
		yesterday := time.Now()
		check("/api/mailboxes", 200, "1", "0", "1")
		check("/api/mailboxes", 429, "1", "0", "1")
		time.Sleep(time.Until(midnight))
		check("/api/emails", 400, "0", "1", "1")
		var stored models.APIKey
		if err := db.First(&stored, key.ID).Error; err != nil || stored.LastUsedAt == nil || !stored.LastUsedAt.Equal(yesterday) || stored.UsedToday != 1 || stored.TotalUsed != 1 {
			t.Fatalf("failure changed the stored counters: %v", err)
		}
		check("/api/mailboxes", 200, "1", "0", "2")
		check("/api/mailboxes", 429, "1", "0", "2")
		time.Sleep(time.Until(midnight.AddDate(0, 0, 1)))
		check("/api/mailboxes", 200, "1", "0", "3")
	})
}
