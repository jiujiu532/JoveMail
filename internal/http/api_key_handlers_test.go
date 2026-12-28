package httpapi

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"jovemail/internal/models"
)

func TestPatchAPIKeyNameAndExpiresAt(t *testing.T) {
	db := httpTestDB(t)
	user := createShareTestUser(t, db, "patch-key-owner@example.test")
	router := testRouter(t, db)
	session := cookieHeaders(loginShareTestUser(t, router, user.Email).Result().Cookies())

	id, _ := createScopedTestKey(t, router, session, models.APIKeyScope{
		Operations:   []string{"listMailboxes", "listEmails", "getEmail"},
		AllResources: true,
	})
	path := "/api/api-keys/" + uintPath(id)

	// 1. 改名（自动去首尾空白），未传 expires_at 保持永不过期。
	renameBody := scopeRequest(t, router, http.MethodPatch, path, map[string]any{
		"name": "  production-sync  ",
	}, session, http.StatusOK)
	var renamed struct {
		Data models.APIKey `json:"data"`
	}
	if err := json.Unmarshal(renameBody, &renamed); err != nil {
		t.Fatalf("unmarshal rename response: %v", err)
	}
	if renamed.Data.Name != "production-sync" || renamed.Data.ExpiresAt != nil {
		t.Fatalf("unexpected rename response: name=%q expires_at=%v", renamed.Data.Name, renamed.Data.ExpiresAt)
	}

	// 2. 超长名称（>120 个 rune）返回 400 且不改库。
	scopeRequest(t, router, http.MethodPatch, path, map[string]any{
		"name": strings.Repeat("密", 121),
	}, session, http.StatusBadRequest)

	// 3. 设置未来过期时间并持久化。
	future := time.Now().UTC().Add(48 * time.Hour).Truncate(time.Second)
	setExpiryBody := scopeRequest(t, router, http.MethodPatch, path, map[string]any{
		"expires_at": future.Format(time.RFC3339),
	}, session, http.StatusOK)
	var withExpiry struct {
		Data models.APIKey `json:"data"`
	}
	if err := json.Unmarshal(setExpiryBody, &withExpiry); err != nil {
		t.Fatalf("unmarshal set expiry response: %v", err)
	}
	if withExpiry.Data.ExpiresAt == nil || !withExpiry.Data.ExpiresAt.Equal(future) {
		t.Fatalf("expires_at = %v, want %v", withExpiry.Data.ExpiresAt, future)
	}

	// 4. 省略 expires_at 更新其他字段时，原过期时间保持不变。
	scopeRequest(t, router, http.MethodPatch, path, map[string]any{
		"daily_limit": 88,
	}, session, http.StatusOK)
	var stored models.APIKey
	if err := db.First(&stored, id).Error; err != nil {
		t.Fatalf("load api key: %v", err)
	}
	if stored.Name != "production-sync" || stored.DailyLimit != 88 || stored.ExpiresAt == nil || !stored.ExpiresAt.Equal(future) {
		t.Fatalf("omitting expires_at mutated key: name=%q daily=%d expires_at=%v", stored.Name, stored.DailyLimit, stored.ExpiresAt)
	}

	// 5. 过去时间与非法格式返回 400 且不修改现有过期时间。
	// 每个新路由器带独立写限流桶，避免同 IP 连续多次 PATCH 命中全局写限流。
	past := time.Now().UTC().Add(-2 * time.Hour).Format(time.RFC3339)
	scopeRequest(t, testRouter(t, db), http.MethodPatch, path, map[string]any{"expires_at": past}, session, http.StatusBadRequest)
	scopeRequest(t, testRouter(t, db), http.MethodPatch, path, map[string]any{"expires_at": "invalid-date"}, session, http.StatusBadRequest)

	// 6. 显式传入 expires_at: "" 清空为永不过期。
	clearBody := scopeRequest(t, testRouter(t, db), http.MethodPatch, path, map[string]any{
		"expires_at": "",
	}, session, http.StatusOK)
	var cleared struct {
		Data map[string]any `json:"data"`
	}
	if err := json.Unmarshal(clearBody, &cleared); err != nil {
		t.Fatalf("unmarshal clear expiry response: %v", err)
	}
	if raw, exists := cleared.Data["expires_at"]; exists && raw != nil && raw != "" {
		t.Fatalf("cleared response still contained expires_at=%v", raw)
	}
	var afterClear models.APIKey
	if err := db.First(&afterClear, id).Error; err != nil {
		t.Fatalf("reload cleared api key: %v", err)
	}
	if afterClear.ExpiresAt != nil {
		t.Fatalf("expected nil expires_at in db after clear, got %v", afterClear.ExpiresAt)
	}
}
