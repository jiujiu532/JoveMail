package httpapi

import (
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/models"
)

// 1a：failAdminPoolError 的 4xx 文案是公开契约，必须锁定且不带驱动/SQL 痕迹。
func TestAdminPoolErrorResponsesUsePublicCopy(t *testing.T) {
	db := httpTestDB(t)
	enableFamilySale(t, db, models.RemoteFamilyGmail, 12)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "copy-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminInventory}, Enabled: true, EmailVerified: true}
	first := models.User{Email: "copy-first@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true, DailyLimit: 1000}
	second := models.User{Email: "copy-second@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true, DailyLimit: 1000}
	for _, u := range []*models.User{&admin, &first, &second} {
		if err := db.Create(u).Error; err != nil {
			t.Fatal(err)
		}
	}
	pool := models.RemotePool{Family: models.RemoteFamilyGmail, Name: "copy-pool", Enabled: true}
	if err := db.Create(&pool).Error; err != nil {
		t.Fatal(err)
	}
	conn := models.RemoteConnection{
		OwnerID: admin.ID, ProviderKind: "gmail_imap", Address: "copy@gmail.com",
		AccessMode: models.RemoteAccessModePool, PoolID: &pool.ID,
		InventoryStatus: models.RemotePoolInventoryAvailable, Status: "ready", SecretCipher: "sealed-copy",
	}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{"email": admin.Email, "password": "password123"}, nil)
	if login.Code != http.StatusOK {
		t.Fatalf("admin login = %d %s", login.Code, login.Body.String())
	}
	headers := sessionHeaders(login)
	connID := strconv.FormatUint(uint64(conn.ID), 10)

	assertPublicPoolError := func(body string) {
		t.Helper()
		lower := strings.ToLower(body)
		for _, trace := range []string{"no such table", "sql", "sqlite", "constraint"} {
			if strings.Contains(lower, trace) {
				t.Fatalf("response leaked driver trace %q: %s", trace, body)
			}
		}
		assertNoSecretMaterial(t, body, "sealed-copy")
	}

	// assign 已分配（并发窗口语义：连接仍 available 但已有 active assignment）→ 409 connection is already assigned
	end := time.Now().Add(time.Hour)
	if err := db.Create(&models.RemotePoolAssignment{
		ExpiresAt: &end,
		PoolID:    pool.ID, RemoteConnectionID: conn.ID, UserID: first.ID,
		Status: models.RemoteAssignmentStatusActive, Generation: 1,
		AssignedAt: time.Now(),
	}).Error; err != nil {
		t.Fatal(err)
	}
	dupAssign := perform(router, http.MethodPost, "/api/admin/remote-inventory/"+connID+"/assign", map[string]any{"user_id": second.ID}, headers)
	if dupAssign.Code != http.StatusConflict || !strings.Contains(dupAssign.Body.String(), "connection is already assigned") {
		t.Fatalf("dup assign = %d %s", dupAssign.Code, dupAssign.Body.String())
	}
	assertPublicPoolError(dupAssign.Body.String())

	// return 后再次 return → 404 not_found
	// 恢复真实已分配状态后再验证归还，不能在代际不明时放回库存。
	if err := db.Model(&conn).Updates(map[string]any{"access_generation": 1, "inventory_status": models.RemotePoolInventoryAssigned}).Error; err != nil {
		t.Fatal(err)
	}
	ret := perform(router, http.MethodPost, "/api/admin/remote-inventory/"+connID+"/return", map[string]any{"access_generation": 1}, headers)
	if ret.Code != http.StatusOK {
		t.Fatalf("return = %d %s", ret.Code, ret.Body.String())
	}
	retAgain := perform(router, http.MethodPost, "/api/admin/remote-inventory/"+connID+"/return", map[string]any{"access_generation": 1}, headers)
	if retAgain.Code != http.StatusNotFound || !strings.Contains(retAgain.Body.String(), "not_found") {
		t.Fatalf("second return = %d %s", retAgain.Code, retAgain.Body.String())
	}
	assertPublicPoolError(retAgain.Body.String())

	// Clock B：return 后库存已是 available。再分配后 revoke 才进 quarantine。
	reassign := perform(router, http.MethodPost, "/api/admin/remote-inventory/"+connID+"/assign", map[string]any{"user_id": first.ID}, headers)
	if reassign.Code != http.StatusOK {
		t.Fatalf("reassign = %d %s", reassign.Code, reassign.Body.String())
	}
	revoked := perform(router, http.MethodPost, "/api/admin/remote-inventory/"+connID+"/revoke", map[string]any{"access_generation": 2, "reason": "copy-check"}, headers)
	if revoked.Code != http.StatusOK {
		t.Fatalf("revoke = %d %s", revoked.Code, revoked.Body.String())
	}
	// release：第一次 quarantine → available 合法；对 available 连接再 release → 409 pool is unavailable
	firstRelease := perform(router, http.MethodPost, "/api/admin/remote-inventory/"+connID+"/release", map[string]any{"access_generation": 2}, headers)
	if firstRelease.Code != http.StatusOK {
		t.Fatalf("first release = %d %s", firstRelease.Code, firstRelease.Body.String())
	}
	release := perform(router, http.MethodPost, "/api/admin/remote-inventory/"+connID+"/release", map[string]any{"access_generation": 2}, headers)
	if release.Code != http.StatusConflict || !strings.Contains(release.Body.String(), "pool is unavailable") {
		t.Fatalf("release available = %d %s", release.Code, release.Body.String())
	}
	assertPublicPoolError(release.Body.String())
}
