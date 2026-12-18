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
	"jovemail/internal/remotepool"
)

func TestAdminRemotePoolSessionOnlyAndInventoryIsolation(t *testing.T) {
	db := httpTestDB(t)
	enableFamilySale(t, db, models.RemoteFamilyGmail, 12)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "pool-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminInventory}, Enabled: true, EmailVerified: true}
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
		{http.MethodGet, "/api/admin/remote-inventory/1/messages", nil},
		{http.MethodDelete, "/api/admin/remote-inventory/1/messages/x", nil},
	}
	for _, route := range forbiddenPaths {
		response := perform(router, route.method, route.path, route.body, userHeaders)
		if response.Code != http.StatusNotFound {
			t.Fatalf("user %s %s = %d, want 404: %s", route.method, route.path, response.Code, response.Body.String())
		}
		if !strings.Contains(response.Body.String(), "api route not found") {
			t.Fatalf("user %s %s body = %s", route.method, route.path, response.Body.String())
		}
	}

	key, plain, err := (auth.APIKeyService{DB: db}).CreateFor(&admin.ID, "admin-pool-key", 100, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, route := range forbiddenPaths {
		response := perform(router, route.method, route.path, route.body, map[string]string{"X-API-Key": plain})
		if response.Code != http.StatusNotFound {
			t.Fatalf("api key %s %s = %d, want 404: %s", route.method, route.path, response.Code, response.Body.String())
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

	ret := perform(router, http.MethodPost, "/api/admin/remote-inventory/"+connID+"/return", map[string]any{"access_generation": assigned.Data.AccessGeneration}, adminHeaders)
	if ret.Code != http.StatusOK {
		t.Fatalf("return = %d %s", ret.Code, ret.Body.String())
	}
	userAfterReturn := perform(router, http.MethodGet, "/api/remote-connections?family=gmail", nil, userHeaders)
	if strings.Contains(userAfterReturn.Body.String(), "pool-idle@gmail.com") {
		t.Fatalf("returned inventory still in user list: %s", userAfterReturn.Body.String())
	}

	var returned struct {
		Data adminRemoteInventoryItem `json:"data"`
	}
	if err := json.Unmarshal(ret.Body.Bytes(), &returned); err != nil {
		t.Fatal(err)
	}
	if returned.Data.InventoryStatus != models.RemotePoolInventoryAvailable {
		t.Fatalf("returned status = %q, want available", returned.Data.InventoryStatus)
	}

	adminAfter := perform(router, http.MethodGet, "/api/remote-connections?family=gmail", nil, adminHeaders)
	if strings.Contains(adminAfter.Body.String(), "pool-idle@gmail.com") {
		t.Fatalf("released inventory leaked into admin personal list: %s", adminAfter.Body.String())
	}
}

func TestAdminRemoteInventoryRequiresReviewedGeneration(t *testing.T) {
	db := httpTestDB(t)
	admin := models.User{Email: "inventory@example.test", Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminInventory}, Enabled: true, EmailVerified: true}
	first := models.User{Email: "first@example.test", Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
	second := models.User{Email: "second@example.test", Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
	for _, user := range []*models.User{&admin, &first, &second} {
		if err := db.Create(user).Error; err != nil {
			t.Fatal(err)
		}
	}
	h, _ := purchaseTestHandler(t, db)
	headers := purchaseSessionHeaders(t, h, admin)
	headers["Sec-Fetch-Site"] = "same-origin"
	for _, action := range []string{"return", "revoke"} {
		t.Run(action+"/invalid-generation", func(t *testing.T) {
			router := testRouter(t, db)
			conn, lease := seedAssignedPoolConnection(t, h, &admin, &first, models.RemoteConnection{
				ProviderKind: "microsoft_graph", Address: action + "@example.test", Status: "healthy",
			}, 8)
			path := "/api/admin/remote-inventory/" + uintPath(conn.ID) + "/" + action
			for _, body := range []any{nil, map[string]any{}, map[string]any{"access_generation": 0}, map[string]any{"access_generation": -1}, map[string]any{"access_generation": "8"}} {
				if w := perform(router, http.MethodPost, path, body, headers); w.Code != http.StatusBadRequest {
					t.Fatalf("invalid generation %v: status=%d, want 400", body, w.Code)
				}
			}
			if active, err := models.LoadActivePoolAssignment(db, conn.ID); err != nil || active.ID != lease.ID {
				t.Fatalf("invalid request changed lease: %v", err)
			}
		})
		for _, renter := range []*models.User{&first, &second} {
			t.Run(action+"/"+renter.Email, func(t *testing.T) {
				router := testRouter(t, db)
				conn, old := seedAssignedPoolConnection(t, h, &admin, &first, models.RemoteConnection{
					ProviderKind: "microsoft_graph", Address: action + "-" + renter.Email, Status: "healthy",
				}, 7)
				if err := h.poolService().Return(old.ID); err != nil {
					t.Fatal(err)
				}
				current, err := h.poolService().Assign(old.PoolID, conn.ID, renter.ID, time.Hour)
				if err != nil {
					t.Fatal(err)
				}
				path := "/api/admin/remote-inventory/" + uintPath(conn.ID) + "/" + action
				stale := perform(router, http.MethodPost, path, map[string]any{"access_generation": old.Generation}, headers)
				if stale.Code != http.StatusConflict {
					t.Fatalf("stale generation %d after reassignment to generation %d: status=%d, want 409", old.Generation, current.Generation, stale.Code)
				}
				active, err := models.LoadActivePoolAssignment(db, conn.ID)
				if err != nil || active.ID != current.ID || active.UserID != renter.ID || active.Generation != current.Generation {
					t.Fatalf("replacement lease changed: %v", err)
				}
				if err := db.First(&conn, conn.ID).Error; err != nil || !active.Matches(conn) || conn.InventoryStatus != models.RemotePoolInventoryAssigned {
					t.Fatalf("replacement inventory changed: %v", err)
				}
				if w := perform(router, http.MethodPost, path, map[string]any{"access_generation": current.Generation}, headers); w.Code != http.StatusOK {
					t.Fatalf("reviewed generation %d: status=%d, want 200", current.Generation, w.Code)
				}
			})
		}
	}
}

func TestAdminRemoteInventoryReleaseRejectsMalformedRequests(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "release-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminInventory}, Enabled: true, EmailVerified: true}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	pool := models.RemotePool{Family: models.RemoteFamilyGmail, Name: "ops", Enabled: true}
	if err := db.Create(&pool).Error; err != nil {
		t.Fatal(err)
	}
	conn := models.RemoteConnection{OwnerID: admin.ID, ProviderKind: "gmail_imap", Address: "quarantine@example.test", AccessMode: models.RemoteAccessModePool, PoolID: &pool.ID, InventoryStatus: models.RemotePoolInventoryQuarantine, Status: "ready", AccessGeneration: 1}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{"email": admin.Email, "password": "password123"}, nil)
	headers := sessionHeaders(login)
	path := "/api/admin/remote-inventory/" + strconv.Itoa(int(conn.ID)) + "/release"
	for _, invalid := range []any{
		map[string]any{"access_generation": nil}, map[string]any{"access_generation": -1},
		map[string]any{"access_generation": 1, "confirmed_stopped": false},
		map[string]any{"access_generation": 1, "read_revision": ""},
		map[string]any{"access_generation": 1, "read_revision": nil},
	} {
		if w := perform(router, http.MethodPost, path, invalid, headers); w.Code != http.StatusBadRequest {
			t.Fatalf("invalid release %v: status=%d", invalid, w.Code)
		}
	}
}

func TestAdminRemoteInventoryRevokeThenRelease(t *testing.T) {
	db := httpTestDB(t)
	enableFamilySale(t, db, models.RemoteFamilyGmail, 12)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "revoke-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminInventory}, Enabled: true, EmailVerified: true}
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
		InventoryStatus: models.RemotePoolInventoryQuarantine, Status: "ready", SecretCipher: "sealed-revoke",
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
	path := "/api/admin/remote-inventory/" + connID + "/release"
	if w := perform(router, http.MethodPost, path, map[string]any{}, headers); w.Code != http.StatusBadRequest {
		t.Fatalf("missing generation: status=%d", w.Code)
	}
	if w := perform(router, http.MethodPost, path, map[string]any{"access_generation": 0}, headers); w.Code != http.StatusOK {
		t.Fatalf("initial release: status=%d", w.Code)
	}
	assign := perform(router, http.MethodPost, "/api/admin/remote-inventory/"+connID+"/assign", map[string]any{"user_id": user.ID}, headers)
	if assign.Code != http.StatusOK {
		t.Fatalf("assign = %d %s", assign.Code, assign.Body.String())
	}
	revoke := perform(router, http.MethodPost, "/api/admin/remote-inventory/"+connID+"/revoke", map[string]any{"access_generation": 1, "reason": "disabled"}, headers)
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
	body := map[string]any{"access_generation": revoked.Data.AccessGeneration}
	release := perform(router, http.MethodPost, path, body, headers)
	if release.Code != http.StatusOK {
		t.Fatalf("release = %d %s", release.Code, release.Body.String())
	}
	svc := remotepool.NewService(db)
	next, err := svc.Assign(pool.ID, conn.ID, user.ID, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.Revoke(next.ID, "second"); err != nil {
		t.Fatal(err)
	}
	if w := perform(router, http.MethodPost, path, body, headers); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "lease generation changed") {
		t.Fatalf("stale release: status=%d", w.Code)
	}
	if err := db.First(&conn, conn.ID).Error; err != nil || conn.InventoryStatus != models.RemotePoolInventoryQuarantine || conn.AccessGeneration != next.Generation {
		t.Fatalf("new quarantine changed: %v", err)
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

func TestAdminRemoteInventoryReleaseAllowsLeftoverMessages(t *testing.T) {
	db := httpTestDB(t)
	enableFamilySale(t, db, models.RemoteFamilyGmail, 12)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "leftover-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminInventory}, Enabled: true, EmailVerified: true}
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
	revoke := perform(router, http.MethodPost, "/api/admin/remote-inventory/"+connID+"/revoke", map[string]any{"access_generation": assigned.Data.AccessGeneration, "reason": "disabled"}, headers)
	if revoke.Code != http.StatusOK {
		t.Fatalf("revoke = %d %s", revoke.Code, revoke.Body.String())
	}
	release := perform(router, http.MethodPost, "/api/admin/remote-inventory/"+connID+"/release", map[string]any{"access_generation": assigned.Data.AccessGeneration}, headers)
	if release.Code != http.StatusOK {
		t.Fatalf("leftover release = %d %s", release.Code, release.Body.String())
	}
	assertNoSecretMaterial(t, release.Body.String(), "sealed-leftover")
	var released struct {
		Data adminRemoteInventoryItem `json:"data"`
	}
	if err := json.Unmarshal(release.Body.Bytes(), &released); err != nil {
		t.Fatal(err)
	}
	if released.Data.InventoryStatus != models.RemotePoolInventoryAvailable {
		t.Fatalf("released status = %q, want available with leftover messages", released.Data.InventoryStatus)
	}
	var leftover int64
	if err := db.Unscoped().Model(&models.Message{}).Where("id = ?", msg.ID).Count(&leftover).Error; err != nil {
		t.Fatal(err)
	}
	if leftover != 1 {
		t.Fatalf("leftover message deleted on release: %d", leftover)
	}
}

func TestAdminRemoteInventoryRejectsDuplicateAddress(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "dup-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminInventory}, Enabled: true, EmailVerified: true}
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

// 1b：admin inventory DTO 对存量脏 last_error 读时净化；白名单固定文案原样透传。
func TestAdminRemoteInventorySanitizesHistoricalLastError(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "sanitize-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminInventory}, Enabled: true, EmailVerified: true}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	pool := models.RemotePool{Family: models.RemoteFamilyGmail, Name: "sanitize-pool", Enabled: true}
	if err := db.Create(&pool).Error; err != nil {
		t.Fatal(err)
	}
	dirty := models.RemoteConnection{
		OwnerID: admin.ID, ProviderKind: "gmail_imap", Address: "dirty@gmail.com",
		AccessMode: models.RemoteAccessModePool, PoolID: &pool.ID,
		InventoryStatus: models.RemotePoolInventoryAvailable, Status: "degraded",
		SecretCipher: "sealed-dirty", LastError: "GET https://graph.microsoft.com/v1.0 failed token=supersecret",
	}
	if err := db.Create(&dirty).Error; err != nil {
		t.Fatal(err)
	}
	whitelisted := models.RemoteConnection{
		OwnerID: admin.ID, ProviderKind: "gmail_imap", Address: "whitelist@gmail.com",
		AccessMode: models.RemoteAccessModePool, PoolID: &pool.ID,
		InventoryStatus: models.RemotePoolInventoryAvailable, Status: "degraded",
		SecretCipher: "sealed-clean", LastError: "secret missing or undecryptable",
	}
	if err := db.Create(&whitelisted).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{"email": admin.Email, "password": "password123"}, nil)
	if login.Code != http.StatusOK {
		t.Fatalf("admin login = %d %s", login.Code, login.Body.String())
	}
	headers := sessionHeaders(login)
	list := perform(router, http.MethodGet, "/api/admin/remote-inventory?family=gmail", nil, headers)
	if list.Code != http.StatusOK {
		t.Fatalf("list inventory = %d %s", list.Code, list.Body.String())
	}
	body := list.Body.String()
	if strings.Contains(body, "supersecret") || strings.Contains(body, "https://") || strings.Contains(body, "graph.microsoft.com") {
		t.Fatalf("historical last_error leaked: %s", body)
	}
	if !strings.Contains(body, "remote provider request failed") {
		t.Fatalf("fallback copy missing: %s", body)
	}
	if !strings.Contains(body, "secret missing or undecryptable") {
		t.Fatalf("whitelisted last_error should pass through: %s", body)
	}
	assertNoSecretMaterial(t, body, "sealed-dirty")
	assertNoSecretMaterial(t, body, "sealed-clean")
}

// 1c-B：同地址已进入任一 pool 库存时，其他 admin 再 import → 409；同 admin 重复仍走 400。
func TestAdminRemoteInventoryImportRejectsAddressImportedInAnotherPool(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	adminA := models.User{Email: "import-a@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminInventory}, Enabled: true, EmailVerified: true}
	adminB := models.User{Email: "import-b@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminInventory}, Enabled: true, EmailVerified: true}
	for _, u := range []*models.User{&adminA, &adminB} {
		if err := db.Create(u).Error; err != nil {
			t.Fatal(err)
		}
	}
	router := testRouter(t, db)
	loginA := perform(router, http.MethodPost, "/api/auth/login", map[string]any{"email": adminA.Email, "password": "password123"}, nil)
	if loginA.Code != http.StatusOK {
		t.Fatalf("admin A login = %d %s", loginA.Code, loginA.Body.String())
	}
	loginB := perform(router, http.MethodPost, "/api/auth/login", map[string]any{"email": adminB.Email, "password": "password123"}, nil)
	if loginB.Code != http.StatusOK {
		t.Fatalf("admin B login = %d %s", loginB.Code, loginB.Body.String())
	}
	headersA := sessionHeaders(loginA)
	headersB := sessionHeaders(loginB)
	createPoolA := perform(router, http.MethodPost, "/api/admin/remote-pools", map[string]any{"family": "gmail", "name": "pool-a"}, headersA)
	if createPoolA.Code != http.StatusCreated {
		t.Fatalf("create pool A = %d %s", createPoolA.Code, createPoolA.Body.String())
	}
	createPoolB := perform(router, http.MethodPost, "/api/admin/remote-pools", map[string]any{"family": "gmail", "name": "pool-b"}, headersB)
	if createPoolB.Code != http.StatusCreated {
		t.Fatalf("create pool B = %d %s", createPoolB.Code, createPoolB.Body.String())
	}
	var poolA, poolB struct {
		Data adminRemotePoolDTO `json:"data"`
	}
	if err := json.Unmarshal(createPoolA.Body.Bytes(), &poolA); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(createPoolB.Body.Bytes(), &poolB); err != nil {
		t.Fatal(err)
	}
	secret := "app-pass-secret"
	payloadA := map[string]any{
		"pool_id": poolA.Data.ID, "provider_kind": "gmail_imap",
		"address": "x@gmail.com", "secret": secret,
	}
	first := perform(router, http.MethodPost, "/api/admin/remote-inventory", payloadA, headersA)
	if first.Code != http.StatusCreated {
		t.Fatalf("admin A import = %d %s", first.Code, first.Body.String())
	}
	assertNoSecretMaterial(t, first.Body.String(), secret)

	// admin B 对同地址 import → 409 固定文案。
	payloadB := map[string]any{
		"pool_id": poolB.Data.ID, "provider_kind": "gmail_imap",
		"address": "x@gmail.com", "secret": secret,
	}
	cross := perform(router, http.MethodPost, "/api/admin/remote-inventory", payloadB, headersB)
	if cross.Code != http.StatusConflict || !strings.Contains(cross.Body.String(), "address already imported in another pool") {
		t.Fatalf("cross pool import = %d %s", cross.Code, cross.Body.String())
	}
	assertNoSecretMaterial(t, cross.Body.String(), secret)

	// 同 admin 重复地址仍走既有 400（owner+address 唯一索引由 httpTestDB 的 ensurer 安装）。
	dup := perform(router, http.MethodPost, "/api/admin/remote-inventory", payloadA, headersA)
	if dup.Code != http.StatusBadRequest || !strings.Contains(dup.Body.String(), "connection address already exists") {
		t.Fatalf("same admin duplicate = %d %s", dup.Code, dup.Body.String())
	}
	var count int64
	if err := db.Model(&models.RemoteConnection{}).Where("address = ?", "x@gmail.com").Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("inventory rows for address = %d, want 1", count)
	}
}

func TestAdminRemoteInventoryRecoverReadRequiresExplicitConfirmation(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "recover-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, AdminPermissions: models.AdminPermissions{models.AdminInventory}, Enabled: true, EmailVerified: true}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	user := models.User{Email: "renter@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	conn, a := seedAssignedPoolConnection(t, &Handler{DB: db}, &admin, &user, models.RemoteConnection{ProviderKind: "microsoft_graph", Address: "recover@example.test", Status: "healthy"}, 2)
	const revision = "3eb47e8b-b6ba-4319-867e-ef4fba034a5d"
	if err := db.Model(&conn).Updates(map[string]any{"cursor": "pool-read:" + revision, "inventory_status": models.RemotePoolInventoryReading}).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{"email": admin.Email, "password": "password123"}, nil)
	if login.Code != http.StatusOK {
		t.Fatalf("login=%d", login.Code)
	}
	headers := sessionHeaders(login)
	path := "/api/admin/remote-inventory/" + strconv.Itoa(int(conn.ID))
	returned := perform(router, http.MethodPost, path+"/return", map[string]any{"access_generation": a.Generation}, headers)
	if returned.Code != http.StatusOK || !strings.Contains(returned.Body.String(), `"read_revision":"`+revision+`"`) || strings.Contains(returned.Body.String(), "pool-read:") {
		t.Fatalf("unexpected return status=%d", returned.Code)
	}
	request := map[string]any{"read_revision": revision, "access_generation": a.Generation}
	release := func(body any, code int, state string) {
		t.Helper()
		w := perform(router, http.MethodPost, path+"/release", body, headers)
		if w.Code != code || (state != "" && !strings.Contains(w.Body.String(), `"inventory_status":"`+state+`"`)) {
			t.Errorf("status=%d want=%d state=%s", w.Code, code, state)
		}
	}
	ordinary := map[string]any{"access_generation": a.Generation}
	release(ordinary, http.StatusConflict, "")
	release(request, http.StatusBadRequest, "")
	request["confirmed_stopped"] = true
	release(request, http.StatusOK, models.RemotePoolInventoryQuarantine)
	release(request, http.StatusConflict, "")
	release(ordinary, http.StatusOK, models.RemotePoolInventoryAvailable)
}
