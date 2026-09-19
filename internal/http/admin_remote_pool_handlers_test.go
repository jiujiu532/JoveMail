package httpapi

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/models"
)

func TestAdminRemotePoolSessionOnlyAndInventoryIsolation(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "pool-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, Enabled: true, EmailVerified: true}
	user := models.User{Email: "pool-user@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true, DailyLimit: 1000}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	adminSelf := models.RemoteConnection{
		OwnerID: admin.ID, ProviderKind: "gmail_imap", Address: "admin-self@gmail.com",
		AccessMode: models.RemoteAccessModeSelfBound, Status: "ready", SecretCipher: "sealed-admin-self",
	}
	if err := db.Create(&adminSelf).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	adminLogin := perform(router, http.MethodPost, "/api/auth/login", map[string]any{"email": admin.Email, "password": "password123"}, nil)
	if adminLogin.Code != http.StatusOK {
		t.Fatalf("admin login = %d %s", adminLogin.Code, adminLogin.Body.String())
	}
	userLogin := perform(router, http.MethodPost, "/api/auth/login", map[string]any{"email": user.Email, "password": "password123"}, nil)
	if userLogin.Code != http.StatusOK {
		t.Fatalf("user login = %d %s", userLogin.Code, userLogin.Body.String())
	}
	adminHeaders := sessionHeaders(adminLogin)
	userHeaders := sessionHeaders(userLogin)

	forbiddenPaths := []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodGet, "/api/admin/remote-pools", nil},
		{http.MethodPost, "/api/admin/remote-pools", map[string]any{"family": "gmail", "name": "gmail-pool"}},
		{http.MethodGet, "/api/admin/remote-inventory", nil},
		{http.MethodPost, "/api/admin/remote-inventory", map[string]any{"pool_id": 1, "provider_kind": "gmail_imap", "address": "x@gmail.com", "secret": "app-pass-secret"}},
		{http.MethodPost, "/api/admin/remote-inventory/1/assign", map[string]any{"user_id": user.ID}},
		{http.MethodPost, "/api/admin/remote-inventory/1/return", nil},
		{http.MethodPost, "/api/admin/remote-inventory/1/revoke", nil},
		{http.MethodPost, "/api/admin/remote-inventory/1/release", nil},
	}
	for _, route := range forbiddenPaths {
		response := perform(router, route.method, route.path, route.body, userHeaders)
		if response.Code != http.StatusForbidden {
			t.Fatalf("user %s %s = %d, want 403: %s", route.method, route.path, response.Code, response.Body.String())
		}
		if !strings.Contains(response.Body.String(), "admin login required") {
			t.Fatalf("user %s %s body = %s", route.method, route.path, response.Body.String())
		}
	}

	key, plain, err := (auth.APIKeyService{DB: db}).CreateFor(&admin.ID, "admin-pool-key", 100, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, route := range forbiddenPaths {
		response := perform(router, route.method, route.path, route.body, map[string]string{"X-API-Key": plain})
		if response.Code != http.StatusForbidden {
			t.Fatalf("api key %s %s = %d, want 403: %s", route.method, route.path, response.Code, response.Body.String())
		}
	}
	var refreshed models.APIKey
	if err := db.First(&refreshed, key.ID).Error; err != nil {
		t.Fatal(err)
	}
	if refreshed.UsedToday != 0 || refreshed.TotalUsed != 0 || refreshed.LastUsedAt != nil {
		t.Fatalf("admin pool API key consumed quota: used_today=%d total_used=%d last_used_at=%v", refreshed.UsedToday, refreshed.TotalUsed, refreshed.LastUsedAt)
	}

	createPool := perform(router, http.MethodPost, "/api/admin/remote-pools", map[string]any{
		"family": "gmail", "name": "gmail-ops", "note": "site inventory",
	}, adminHeaders)
	if createPool.Code != http.StatusCreated {
		t.Fatalf("create pool = %d %s", createPool.Code, createPool.Body.String())
	}
	var createdPool struct {
		Data adminRemotePoolDTO `json:"data"`
	}
	if err := json.Unmarshal(createPool.Body.Bytes(), &createdPool); err != nil {
		t.Fatal(err)
	}
	if createdPool.Data.ID == 0 || createdPool.Data.Family != "gmail" || !createdPool.Data.Enabled {
		t.Fatalf("created pool = %+v", createdPool.Data)
	}

	secret := "app-pass-secret"
	importInv := perform(router, http.MethodPost, "/api/admin/remote-inventory", map[string]any{
		"pool_id": createdPool.Data.ID, "provider_kind": "gmail_imap",
		"address": "pool-idle@gmail.com", "display_name": "idle", "secret": secret,
	}, adminHeaders)
	if importInv.Code != http.StatusCreated {
		t.Fatalf("import inventory = %d %s", importInv.Code, importInv.Body.String())
	}
	assertNoSecretMaterial(t, importInv.Body.String(), secret)
	var imported struct {
		Data adminRemoteInventoryItem `json:"data"`
	}
	if err := json.Unmarshal(importInv.Body.Bytes(), &imported); err != nil {
		t.Fatal(err)
	}
	if imported.Data.ID == 0 || imported.Data.InventoryStatus != models.RemotePoolInventoryAvailable || !imported.Data.HasSecret {
		t.Fatalf("imported item = %+v", imported.Data)
	}
	if imported.Data.AccessMode != models.RemoteAccessModePool {
		t.Fatalf("imported access_mode = %q", imported.Data.AccessMode)
	}

	listInv := perform(router, http.MethodGet, "/api/admin/remote-inventory?family=gmail", nil, adminHeaders)
	if listInv.Code != http.StatusOK {
		t.Fatalf("list inventory = %d %s", listInv.Code, listInv.Body.String())
	}
	assertNoSecretMaterial(t, listInv.Body.String(), secret)

	adminPersonal := perform(router, http.MethodGet, "/api/remote-connections?family=gmail", nil, adminHeaders)
	if adminPersonal.Code != http.StatusOK {
		t.Fatalf("admin personal list = %d %s", adminPersonal.Code, adminPersonal.Body.String())
	}
	if strings.Contains(adminPersonal.Body.String(), "pool-idle@gmail.com") {
		t.Fatalf("admin personal remote-connections leaked inventory: %s", adminPersonal.Body.String())
	}
	if !strings.Contains(adminPersonal.Body.String(), "admin-self@gmail.com") {
		t.Fatalf("admin personal list missing self-bound connection: %s", adminPersonal.Body.String())
	}

	userPersonal := perform(router, http.MethodGet, "/api/remote-connections?family=gmail", nil, userHeaders)
	if userPersonal.Code != http.StatusOK {
		t.Fatalf("user personal list = %d %s", userPersonal.Code, userPersonal.Body.String())
	}
	if strings.Contains(userPersonal.Body.String(), "pool-idle@gmail.com") {
		t.Fatalf("user remote-connections leaked unassigned inventory: %s", userPersonal.Body.String())
	}

	connID := strconv.FormatUint(uint64(imported.Data.ID), 10)
	assign := perform(router, http.MethodPost, "/api/admin/remote-inventory/"+connID+"/assign", map[string]any{"user_id": user.ID}, adminHeaders)
	if assign.Code != http.StatusOK {
		t.Fatalf("assign = %d %s", assign.Code, assign.Body.String())
	}
	assertNoSecretMaterial(t, assign.Body.String(), secret)
	var assigned struct {
		Data adminRemoteInventoryItem `json:"data"`
	}
	if err := json.Unmarshal(assign.Body.Bytes(), &assigned); err != nil {
		t.Fatal(err)
	}
	if assigned.Data.InventoryStatus != models.RemotePoolInventoryAssigned || assigned.Data.AssigneeUserID == nil || *assigned.Data.AssigneeUserID != user.ID {
		t.Fatalf("assigned item = %+v", assigned.Data)
	}

	userAssigned := perform(router, http.MethodGet, "/api/remote-connections?family=gmail", nil, userHeaders)
	if userAssigned.Code != http.StatusOK || !strings.Contains(userAssigned.Body.String(), "pool-idle@gmail.com") {
		t.Fatalf("assignee list missing pool mailbox: %d %s", userAssigned.Code, userAssigned.Body.String())
	}
	assertNoSecretMaterial(t, userAssigned.Body.String(), secret)
	if strings.Contains(userAssigned.Body.String(), `"secret_kind"`) {
		t.Fatalf("assignee DTO leaked secret_kind: %s", userAssigned.Body.String())
	}

	ret := perform(router, http.MethodPost, "/api/admin/remote-inventory/"+connID+"/return", nil, adminHeaders)
	if ret.Code != http.StatusOK {
		t.Fatalf("return = %d %s", ret.Code, ret.Body.String())
	}
	userAfterReturn := perform(router, http.MethodGet, "/api/remote-connections?family=gmail", nil, userHeaders)
	if strings.Contains(userAfterReturn.Body.String(), "pool-idle@gmail.com") {
		t.Fatalf("returned inventory still in user list: %s", userAfterReturn.Body.String())
	}

	release := perform(router, http.MethodPost, "/api/admin/remote-inventory/"+connID+"/release", nil, adminHeaders)
	if release.Code != http.StatusOK {
		t.Fatalf("release = %d %s", release.Code, release.Body.String())
	}
	var released struct {
		Data adminRemoteInventoryItem `json:"data"`
	}
	if err := json.Unmarshal(release.Body.Bytes(), &released); err != nil {
		t.Fatal(err)
	}
	if released.Data.InventoryStatus != models.RemotePoolInventoryAvailable {
		t.Fatalf("released status = %q", released.Data.InventoryStatus)
	}

	adminAfter := perform(router, http.MethodGet, "/api/remote-connections?family=gmail", nil, adminHeaders)
	if strings.Contains(adminAfter.Body.String(), "pool-idle@gmail.com") {
		t.Fatalf("released inventory leaked into admin personal list: %s", adminAfter.Body.String())
	}
}

func TestAdminRemoteInventoryRevokeThenRelease(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "revoke-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, Enabled: true, EmailVerified: true}
	user := models.User{Email: "revoke-user@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true, DailyLimit: 1000}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	pool := models.RemotePool{Family: models.RemoteFamilyGmail, Name: "ops", Enabled: true}
	if err := db.Create(&pool).Error; err != nil {
		t.Fatal(err)
	}
	conn := models.RemoteConnection{
		OwnerID: admin.ID, ProviderKind: "gmail_imap", Address: "revoke-me@gmail.com",
		AccessMode: models.RemoteAccessModePool, PoolID: &pool.ID,
		InventoryStatus: models.RemotePoolInventoryAvailable, Status: "ready", SecretCipher: "sealed-revoke",
	}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	adminLogin := perform(router, http.MethodPost, "/api/auth/login", map[string]any{"email": admin.Email, "password": "password123"}, nil)
	if adminLogin.Code != http.StatusOK {
		t.Fatalf("login = %d %s", adminLogin.Code, adminLogin.Body.String())
	}
	headers := sessionHeaders(adminLogin)
	connID := strconv.FormatUint(uint64(conn.ID), 10)
	assign := perform(router, http.MethodPost, "/api/admin/remote-inventory/"+connID+"/assign", map[string]any{"user_id": user.ID}, headers)
	if assign.Code != http.StatusOK {
		t.Fatalf("assign = %d %s", assign.Code, assign.Body.String())
	}
	revoke := perform(router, http.MethodPost, "/api/admin/remote-inventory/"+connID+"/revoke", map[string]any{"reason": "disabled"}, headers)
	if revoke.Code != http.StatusOK {
		t.Fatalf("revoke = %d %s", revoke.Code, revoke.Body.String())
	}
	assertNoSecretMaterial(t, revoke.Body.String(), "sealed-revoke")
	var revoked struct {
		Data adminRemoteInventoryItem `json:"data"`
	}
	if err := json.Unmarshal(revoke.Body.Bytes(), &revoked); err != nil {
		t.Fatal(err)
	}
	if revoked.Data.InventoryStatus != models.RemotePoolInventoryQuarantine {
		t.Fatalf("revoked status = %q", revoked.Data.InventoryStatus)
	}
	release := perform(router, http.MethodPost, "/api/admin/remote-inventory/"+connID+"/release", nil, headers)
	if release.Code != http.StatusOK {
		t.Fatalf("release = %d %s", release.Code, release.Body.String())
	}
}

func assertNoSecretMaterial(t *testing.T, body, secret string) {
	t.Helper()
	lower := strings.ToLower(body)
	for _, token := range []string{secret, "secret_cipher", "refresh_token", "cookie", "cipher"} {
		if token == "" {
			continue
		}
		if strings.Contains(lower, strings.ToLower(token)) {
			t.Fatalf("response leaked %q: %s", token, body)
		}
	}
}

func TestAdminRemoteInventoryReleaseRejectsLeftoverMessages(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "leftover-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, Enabled: true, EmailVerified: true}
	user := models.User{Email: "leftover-user@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true, DailyLimit: 1000}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	pool := models.RemotePool{Family: models.RemoteFamilyGmail, Name: "ops", Enabled: true}
	if err := db.Create(&pool).Error; err != nil {
		t.Fatal(err)
	}
	conn := models.RemoteConnection{
		OwnerID: admin.ID, ProviderKind: "gmail_imap", Address: "leftover@gmail.com",
		AccessMode: models.RemoteAccessModePool, PoolID: &pool.ID,
		InventoryStatus: models.RemotePoolInventoryAvailable, Status: "ready", SecretCipher: "sealed-leftover",
	}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	adminLogin := perform(router, http.MethodPost, "/api/auth/login", map[string]any{"email": admin.Email, "password": "password123"}, nil)
	if adminLogin.Code != http.StatusOK {
		t.Fatalf("login = %d %s", adminLogin.Code, adminLogin.Body.String())
	}
	headers := sessionHeaders(adminLogin)
	connID := strconv.FormatUint(uint64(conn.ID), 10)
	assign := perform(router, http.MethodPost, "/api/admin/remote-inventory/"+connID+"/assign", map[string]any{"user_id": user.ID}, headers)
	if assign.Code != http.StatusOK {
		t.Fatalf("assign = %d %s", assign.Code, assign.Body.String())
	}
	var assigned struct {
		Data adminRemoteInventoryItem `json:"data"`
	}
	if err := json.Unmarshal(assign.Body.Bytes(), &assigned); err != nil {
		t.Fatal(err)
	}
	ownerID := admin.ID
	assignmentID := assigned.Data.AssignmentID
	if assignmentID == nil {
		t.Fatal("missing assignment id")
	}
	msg := models.Message{
		ID: "leftover-pool-msg", Recipient: conn.Address, RecipientLocal: "leftover", RecipientDomain: "gmail.com", RootDomain: "gmail.com",
		OwnerID: &ownerID, RemoteConnectionID: &conn.ID, RemoteAssignmentID: assignmentID,
		AccessGeneration: assigned.Data.AccessGeneration, ProviderMessageKey: "imap:leftover:1",
		FromAddress: "s@example.test", Subject: "old", RawStorageKey: "eml/leftover-pool-msg.eml", ExpiresAt: time.Now().Add(72 * time.Hour),
	}
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	revoke := perform(router, http.MethodPost, "/api/admin/remote-inventory/"+connID+"/revoke", map[string]any{"reason": "disabled"}, headers)
	if revoke.Code != http.StatusOK {
		t.Fatalf("revoke = %d %s", revoke.Code, revoke.Body.String())
	}
	release := perform(router, http.MethodPost, "/api/admin/remote-inventory/"+connID+"/release", nil, headers)
	if release.Code != http.StatusConflict {
		t.Fatalf("dirty release = %d %s", release.Code, release.Body.String())
	}
	if !strings.Contains(release.Body.String(), "leftover messages, attachments, and live claims") {
		t.Fatalf("dirty release body = %s", release.Body.String())
	}
	assertNoSecretMaterial(t, release.Body.String(), "sealed-leftover")
	var dirty struct {
		Data adminRemoteInventoryItem `json:"data"`
	}
	_ = json.Unmarshal(release.Body.Bytes(), &dirty)
	if dirty.Data.InventoryStatus == models.RemotePoolInventoryAvailable {
		t.Fatal("dirty release must not mark inventory available")
	}
	var reloaded models.RemoteConnection
	if err := db.First(&reloaded, conn.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.InventoryStatus != models.RemotePoolInventoryQuarantine {
		t.Fatalf("inventory = %q, want quarantine", reloaded.InventoryStatus)
	}

	if err := db.Unscoped().Where("id = ?", msg.ID).Delete(&models.Message{}).Error; err != nil {
		t.Fatal(err)
	}
	clean := perform(router, http.MethodPost, "/api/admin/remote-inventory/"+connID+"/release", nil, headers)
	if clean.Code != http.StatusOK {
		t.Fatalf("clean release = %d %s", clean.Code, clean.Body.String())
	}
	var released struct {
		Data adminRemoteInventoryItem `json:"data"`
	}
	if err := json.Unmarshal(clean.Body.Bytes(), &released); err != nil {
		t.Fatal(err)
	}
	if released.Data.InventoryStatus != models.RemotePoolInventoryAvailable {
		t.Fatalf("released status = %q", released.Data.InventoryStatus)
	}
}

func TestAdminRemoteInventoryRejectsDuplicateAddress(t *testing.T) {
	db := httpTestDB(t)
	_ = db.Exec(`DROP INDEX IF EXISTS idx_remote_connection_owner_address`).Error
	if err := db.Exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_remote_connection_owner_address ON remote_connections(owner_id, address)`).Error; err != nil {
		t.Fatal(err)
	}
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "dup-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, Enabled: true, EmailVerified: true}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{"email": admin.Email, "password": "password123"}, nil)
	if login.Code != http.StatusOK {
		t.Fatalf("admin login = %d %s", login.Code, login.Body.String())
	}
	headers := sessionHeaders(login)
	createPool := perform(router, http.MethodPost, "/api/admin/remote-pools", map[string]any{
		"family": "gmail", "name": "dup-pool",
	}, headers)
	if createPool.Code != http.StatusCreated {
		t.Fatalf("create pool = %d %s", createPool.Code, createPool.Body.String())
	}
	var createdPool struct {
		Data adminRemotePoolDTO `json:"data"`
	}
	if err := json.Unmarshal(createPool.Body.Bytes(), &createdPool); err != nil {
		t.Fatal(err)
	}
	secret := "app-pass-secret"
	payload := map[string]any{
		"pool_id": createdPool.Data.ID, "provider_kind": "gmail_imap",
		"address": "dup-idle@gmail.com", "secret": secret,
	}
	first := perform(router, http.MethodPost, "/api/admin/remote-inventory", payload, headers)
	if first.Code != http.StatusCreated {
		t.Fatalf("first import = %d %s", first.Code, first.Body.String())
	}
	assertNoSecretMaterial(t, first.Body.String(), secret)
	second := perform(router, http.MethodPost, "/api/admin/remote-inventory", payload, headers)
	if second.Code != http.StatusBadRequest {
		t.Fatalf("duplicate import = %d %s", second.Code, second.Body.String())
	}
	if !strings.Contains(second.Body.String(), "connection address already exists") {
		t.Fatalf("duplicate body = %s", second.Body.String())
	}
	assertNoSecretMaterial(t, second.Body.String(), secret)
	var count int64
	if err := db.Model(&models.RemoteConnection{}).Where("address = ?", "dup-idle@gmail.com").Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("inventory rows for address = %d, want 1", count)
	}
}
