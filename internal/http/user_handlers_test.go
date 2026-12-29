package httpapi

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/models"
	"jovemail/internal/quota"

	"gorm.io/gorm"
)

func TestPatchUserProfileUpdatesNicknameAndIgnoresAvatarURL(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	user := models.User{
		Email:         "profile@example.com",
		PasswordHash:  hash,
		EmailVerified: true,
		Role:          models.UserRoleUser,
		Enabled:       true,
		AvatarURL:     "https://example.com/old.png",
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email":    user.Email,
		"password": "password123",
	}, nil)
	if login.Code != http.StatusOK {
		t.Fatalf("login = %d: %s", login.Code, login.Body.String())
	}

	response := perform(router, http.MethodPatch, "/api/user/profile", map[string]any{
		"nickname":   "  Fresh Name  ",
		"avatar_url": "https://example.com/new.png",
	}, sessionHeaders(login))
	if response.Code != http.StatusOK {
		t.Fatalf("patch profile = %d: %s", response.Code, response.Body.String())
	}
	if strings.Contains(response.Body.String(), "new.png") {
		t.Fatalf("profile response accepted submitted avatar_url: %s", response.Body.String())
	}
	assertNoUserPrivateFields(t, response.Body.String())
	var payload testEnvelope[struct {
		User UserDTO `json:"user"`
	}]
	if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Data.User.Nickname != "Fresh Name" {
		t.Fatalf("response nickname = %q, want %q", payload.Data.User.Nickname, "Fresh Name")
	}
	var reloaded models.User
	if err := db.First(&reloaded, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.Nickname != "Fresh Name" {
		t.Fatalf("stored nickname = %q, want %q", reloaded.Nickname, "Fresh Name")
	}
	if reloaded.AvatarURL != "https://example.com/old.png" {
		t.Fatalf("stored avatar_url = %q, want old value unchanged", reloaded.AvatarURL)
	}
}

func TestUserResponsesUseSafeDTO(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	user := models.User{
		Email:         "safe-user@example.com",
		PasswordHash:  hash,
		Nickname:      "Safe User",
		EmailVerified: true,
		Role:          models.UserRoleUser,
		Enabled:       true,
		AvatarURL:     "https://example.com/private-avatar.png",
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email":    "admin@example.com",
		"password": "password123",
	}, nil)
	if login.Code != http.StatusOK {
		t.Fatalf("admin login = %d: %s", login.Code, login.Body.String())
	}
	headers := sessionHeaders(login)

	list := perform(router, http.MethodGet, "/api/admin/users?page=1&page_size=10", nil, headers)
	if list.Code != http.StatusOK {
		t.Fatalf("list users = %d: %s", list.Code, list.Body.String())
	}
	assertNoUserPrivateFields(t, list.Body.String())
	var listPayload testEnvelope[paginatedResponse[UserDTO]]
	if err := json.Unmarshal(list.Body.Bytes(), &listPayload); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, item := range listPayload.Data.Items {
		if item.ID == user.ID {
			found = true
			if item.Email != user.Email || item.Nickname != user.Nickname {
				t.Fatalf("listed user dto = %+v, want email/nickname from user", item)
			}
		}
	}
	if !found {
		t.Fatalf("list users missing test user: %+v", listPayload.Data.Items)
	}

	patch := perform(router, http.MethodPatch, "/api/admin/users/"+uintPath(user.ID), map[string]any{
		"nickname": "Updated Safe User",
	}, headers)
	if patch.Code != http.StatusOK {
		t.Fatalf("patch user = %d: %s", patch.Code, patch.Body.String())
	}
	assertNoUserPrivateFields(t, patch.Body.String())
	var patchPayload testEnvelope[UserDTO]
	if err := json.Unmarshal(patch.Body.Bytes(), &patchPayload); err != nil {
		t.Fatal(err)
	}
	if patchPayload.Data.Nickname != "Updated Safe User" {
		t.Fatalf("patched nickname = %q, want updated", patchPayload.Data.Nickname)
	}
}

func assertNoUserPrivateFields(t *testing.T, body string) {
	t.Helper()
	for _, forbidden := range []string{
		"avatar_url",
		"private-avatar.png",
		"password_hash",
		"passwordHash",
	} {
		if strings.Contains(body, forbidden) {
			t.Fatalf("user response exposed %q: %s", forbidden, body)
		}
	}
}

func TestPatchUserProfileRequiresLogin(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	router := testRouter(t, db)

	response := perform(router, http.MethodPatch, "/api/user/profile", map[string]any{
		"nickname": "No Session",
	}, nil)
	if response.Code != http.StatusUnauthorized {
		t.Fatalf("patch profile = %d, want %d: %s", response.Code, http.StatusUnauthorized, response.Body.String())
	}
}

func TestUserOnboardingRequiresNewUserAndCanComplete(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	router := testRouter(t, db)

	adminLogin := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email":    "admin@example.com",
		"password": "password123",
	}, nil)
	if adminLogin.Code != http.StatusOK {
		t.Fatalf("admin login = %d: %s", adminLogin.Code, adminLogin.Body.String())
	}
	adminHeaders := sessionHeaders(adminLogin)
	settings := perform(router, http.MethodPatch, "/api/admin/quota-settings", map[string]any{
		"expected_version":                1,
		"enable_user_onboarding":          true,
		"require_public_domain_for_quota": true,
	}, adminHeaders)
	if settings.Code != http.StatusOK {
		t.Fatalf("patch quota settings = %d: %s", settings.Code, settings.Body.String())
	}

	created := perform(router, http.MethodPost, "/api/admin/users", map[string]any{
		"email":       "onboarding@example.com",
		"nickname":    "Onboarding",
		"password":    "password123",
		"role":        models.UserRoleUser,
		"daily_limit": 1000,
		"total_limit": 0,
	}, adminHeaders)
	if created.Code != http.StatusCreated {
		t.Fatalf("create user = %d: %s", created.Code, created.Body.String())
	}
	var createdPayload testEnvelope[UserDTO]
	if err := json.Unmarshal(created.Body.Bytes(), &createdPayload); err != nil {
		t.Fatal(err)
	}
	if !createdPayload.Data.OnboardingRequired {
		t.Fatalf("new user onboarding_required = false, want true: %+v", createdPayload.Data)
	}

	userLogin := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email":    "onboarding@example.com",
		"password": "password123",
	}, nil)
	if userLogin.Code != http.StatusOK {
		t.Fatalf("user login = %d: %s", userLogin.Code, userLogin.Body.String())
	}
	userHeaders := sessionHeaders(userLogin)
	status := perform(router, http.MethodGet, "/api/user/onboarding", nil, userHeaders)
	if status.Code != http.StatusOK {
		t.Fatalf("get onboarding = %d: %s", status.Code, status.Body.String())
	}
	var statusPayload testEnvelope[userOnboardingStatus]
	if err := json.Unmarshal(status.Body.Bytes(), &statusPayload); err != nil {
		t.Fatal(err)
	}
	if !statusPayload.Data.Enabled || !statusPayload.Data.Required || !statusPayload.Data.RequirePublicDomainForQuota {
		t.Fatalf("onboarding status = %+v, want enabled required require-domain", statusPayload.Data)
	}
	if statusPayload.Data.CanComplete || statusPayload.Data.NextStep != "domain" || statusPayload.Data.HasReadyPublicDomain || statusPayload.Data.HasMailbox || statusPayload.Data.HasAPIKey {
		t.Fatalf("initial onboarding progress = %+v, want blocked at domain", statusPayload.Data)
	}

	blockedComplete := perform(router, http.MethodPatch, "/api/user/onboarding", map[string]any{
		"completed": true,
	}, userHeaders)
	if blockedComplete.Code != http.StatusBadRequest {
		t.Fatalf("complete unfinished onboarding = %d, want %d: %s", blockedComplete.Code, http.StatusBadRequest, blockedComplete.Body.String())
	}

	ownerID := createdPayload.Data.ID
	domain := models.Domain{
		Domain:     "onboarding-public.test",
		Mode:       models.DomainModePublic,
		OwnerID:    &ownerID,
		Active:     true,
		MXVerified: true,
	}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.Mailbox{
		OwnerID:   ownerID,
		Email:     "first@onboarding-public.test",
		LocalPart: "first",
		Host:      "onboarding-public.test",
		DomainID:  domain.ID,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if _, _, err := (auth.APIKeyService{DB: db}).CreateFor(&ownerID, "onboarding-key", 20, 0, nil); err != nil {
		t.Fatal(err)
	}
	readyStatus := perform(router, http.MethodGet, "/api/user/onboarding", nil, userHeaders)
	if readyStatus.Code != http.StatusOK {
		t.Fatalf("get ready onboarding = %d: %s", readyStatus.Code, readyStatus.Body.String())
	}
	var readyPayload testEnvelope[userOnboardingStatus]
	if err := json.Unmarshal(readyStatus.Body.Bytes(), &readyPayload); err != nil {
		t.Fatal(err)
	}
	if !readyPayload.Data.CanComplete || readyPayload.Data.NextStep != "advanced" || !readyPayload.Data.HasReadyPublicDomain || !readyPayload.Data.HasMailbox {
		t.Fatalf("ready onboarding progress = %+v, want completable advanced", readyPayload.Data)
	}

	completed := perform(router, http.MethodPatch, "/api/user/onboarding", map[string]any{
		"completed": true,
	}, userHeaders)
	if completed.Code != http.StatusOK {
		t.Fatalf("complete onboarding = %d: %s", completed.Code, completed.Body.String())
	}
	var completedPayload testEnvelope[userOnboardingStatus]
	if err := json.Unmarshal(completed.Body.Bytes(), &completedPayload); err != nil {
		t.Fatal(err)
	}
	if !completedPayload.Data.Completed || completedPayload.Data.Required {
		t.Fatalf("completed onboarding status = %+v, want completed and not required", completedPayload.Data)
	}

	var reloaded models.User
	if err := db.First(&reloaded, createdPayload.Data.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.OnboardingRequired || reloaded.OnboardingCompletedAt == nil || reloaded.OnboardingSkippedAt != nil {
		t.Fatalf("stored onboarding fields = required:%t completed:%v skipped:%v", reloaded.OnboardingRequired, reloaded.OnboardingCompletedAt, reloaded.OnboardingSkippedAt)
	}
}

func TestAdminOnboardingCanBeRequiredWithoutAPIKey(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	router := testRouter(t, db)

	adminLogin := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email":    "admin@example.com",
		"password": "password123",
	}, nil)
	if adminLogin.Code != http.StatusOK {
		t.Fatalf("admin login = %d: %s", adminLogin.Code, adminLogin.Body.String())
	}
	adminHeaders := sessionHeaders(adminLogin)
	settings := perform(router, http.MethodPatch, "/api/admin/quota-settings", map[string]any{
		"expected_version":                1,
		"enable_user_onboarding":          true,
		"require_public_domain_for_quota": false,
	}, adminHeaders)
	if settings.Code != http.StatusOK {
		t.Fatalf("patch quota settings = %d: %s", settings.Code, settings.Body.String())
	}

	created := perform(router, http.MethodPost, "/api/admin/users", map[string]any{
		"email":       "onboarding-admin@example.com",
		"nickname":    "OnboardingAdmin",
		"password":    "password123",
		"role":        models.UserRoleUser,
		"daily_limit": 1000,
		"total_limit": 0,
	}, adminHeaders)
	if created.Code != http.StatusCreated {
		t.Fatalf("create admin = %d: %s", created.Code, created.Body.String())
	}
	var createdPayload testEnvelope[UserDTO]
	if err := json.Unmarshal(created.Body.Bytes(), &createdPayload); err != nil {
		t.Fatal(err)
	}
	if !createdPayload.Data.OnboardingRequired {
		t.Fatalf("new admin onboarding_required = false, want true: %+v", createdPayload.Data)
	}

	promote := perform(router, http.MethodPut, "/api/admin/users/"+uintPath(createdPayload.Data.ID)+"/authorization", map[string]any{
		"role":                    models.UserRoleAdmin,
		"admin_permissions":       []string{models.AdminOverview},
		"expected_authz_revision": createdPayload.Data.AuthzRevision,
	}, adminHeaders)
	if promote.Code != http.StatusOK {
		t.Fatalf("appoint admin = %d: %s", promote.Code, promote.Body.String())
	}
	newAdminLogin := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email":    "onboarding-admin@example.com",
		"password": "password123",
	}, nil)
	if newAdminLogin.Code != http.StatusOK {
		t.Fatalf("new admin login = %d: %s", newAdminLogin.Code, newAdminLogin.Body.String())
	}
	newAdminHeaders := sessionHeaders(newAdminLogin)
	status := perform(router, http.MethodGet, "/api/user/onboarding", nil, newAdminHeaders)
	if status.Code != http.StatusOK {
		t.Fatalf("get admin onboarding = %d: %s", status.Code, status.Body.String())
	}
	var statusPayload testEnvelope[userOnboardingStatus]
	if err := json.Unmarshal(status.Body.Bytes(), &statusPayload); err != nil {
		t.Fatal(err)
	}
	if !statusPayload.Data.Enabled || !statusPayload.Data.Required {
		t.Fatalf("admin onboarding status = %+v, want enabled required", statusPayload.Data)
	}
	if statusPayload.Data.CanComplete || statusPayload.Data.NextStep != "mailbox" {
		t.Fatalf("admin onboarding progress = %+v, want blocked at mailbox", statusPayload.Data)
	}

	ownerID := createdPayload.Data.ID
	domain := models.Domain{
		Domain:     "onboarding-admin.test",
		Mode:       models.DomainModePublic,
		OwnerID:    &ownerID,
		Active:     true,
		MXVerified: true,
	}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.Mailbox{
		OwnerID:   ownerID,
		Email:     "first@onboarding-admin.test",
		LocalPart: "first",
		Host:      "onboarding-admin.test",
		DomainID:  domain.ID,
	}).Error; err != nil {
		t.Fatal(err)
	}

	readyStatus := perform(router, http.MethodGet, "/api/user/onboarding", nil, newAdminHeaders)
	if readyStatus.Code != http.StatusOK {
		t.Fatalf("get ready admin onboarding = %d: %s", readyStatus.Code, readyStatus.Body.String())
	}
	var readyPayload testEnvelope[userOnboardingStatus]
	if err := json.Unmarshal(readyStatus.Body.Bytes(), &readyPayload); err != nil {
		t.Fatal(err)
	}
	if !readyPayload.Data.CanComplete || readyPayload.Data.NextStep != "advanced" || readyPayload.Data.HasAPIKey {
		t.Fatalf("ready admin onboarding = %+v, want completable without API key", readyPayload.Data)
	}

	completed := perform(router, http.MethodPatch, "/api/user/onboarding", map[string]any{
		"completed": true,
	}, newAdminHeaders)
	if completed.Code != http.StatusOK {
		t.Fatalf("complete admin onboarding = %d: %s", completed.Code, completed.Body.String())
	}
}

func TestPatchUserProfileRejectsInvalidNicknames(t *testing.T) {
	cases := []struct {
		name     string
		nickname string
	}{
		{name: "blank", nickname: "   "},
		{name: "too long", nickname: strings.Repeat("a", maxNicknameRunes+1)},
		{name: "control char", nickname: "bad\nname"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			db := httpTestDB(t)
			createInstalledAdmin(t, db)
			hash, err := auth.HashSecret("password123")
			if err != nil {
				t.Fatal(err)
			}
			user := models.User{
				Email:         "profile-invalid@example.com",
				PasswordHash:  hash,
				Nickname:      "Original",
				EmailVerified: true,
				Role:          models.UserRoleUser,
				Enabled:       true,
			}
			if err := db.Create(&user).Error; err != nil {
				t.Fatal(err)
			}
			router := testRouter(t, db)
			login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
				"email":    user.Email,
				"password": "password123",
			}, nil)
			if login.Code != http.StatusOK {
				t.Fatalf("login = %d: %s", login.Code, login.Body.String())
			}

			response := perform(router, http.MethodPatch, "/api/user/profile", map[string]any{
				"nickname": tc.nickname,
			}, sessionHeaders(login))
			if response.Code != http.StatusBadRequest {
				t.Fatalf("patch profile = %d, want %d: %s", response.Code, http.StatusBadRequest, response.Body.String())
			}
			var reloaded models.User
			if err := db.First(&reloaded, user.ID).Error; err != nil {
				t.Fatal(err)
			}
			if reloaded.Nickname != "Original" {
				t.Fatalf("nickname changed to %q after invalid patch", reloaded.Nickname)
			}
		})
	}
}

func TestPatchUserDisableRevokesPoolAssignmentsInSameTransaction(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	user := models.User{
		Email: "pool-disable@example.test", PasswordHash: hash, EmailVerified: true,
		Role: models.UserRoleUser, Enabled: true,
	}
	other := models.User{
		Email: "pool-keep@example.test", PasswordHash: hash, EmailVerified: true,
		Role: models.UserRoleUser, Enabled: true,
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&other).Error; err != nil {
		t.Fatal(err)
	}
	pool := models.RemotePool{Family: models.RemoteFamilyGmail, Name: "gmail-pool", Enabled: true}
	if err := db.Create(&pool).Error; err != nil {
		t.Fatal(err)
	}
	userConn := seedUserPoolAssignment(t, db, pool, user.ID, "disable-user@gmail.com")
	otherConn := seedUserPoolAssignment(t, db, pool, other.ID, "keep-user@gmail.com")

	router := testRouter(t, db)
	login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email": "admin@example.com", "password": "password123",
	}, nil)
	if login.Code != http.StatusOK {
		t.Fatalf("admin login = %d: %s", login.Code, login.Body.String())
	}
	response := perform(router, http.MethodPatch, "/api/admin/users/"+uintPath(user.ID), map[string]any{
		"enabled": false,
	}, sessionHeaders(login))
	if response.Code != http.StatusOK {
		t.Fatalf("disable user = %d: %s", response.Code, response.Body.String())
	}

	var reloaded models.User
	if err := db.First(&reloaded, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.Enabled {
		t.Fatal("user remained enabled")
	}
	assertAssignmentRevoked(t, db, userConn.ID, user.ID, "user_disabled")
	assertAssignmentActive(t, db, otherConn.ID, other.ID)
}

func TestDeleteUserRevokesPoolAssignmentsWithoutDeletingInventory(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	user := models.User{
		Email: "pool-delete@example.test", PasswordHash: hash, EmailVerified: true,
		Role: models.UserRoleUser, Enabled: true,
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	pool := models.RemotePool{Family: models.RemoteFamilyGmail, Name: "gmail-pool", Enabled: true}
	if err := db.Create(&pool).Error; err != nil {
		t.Fatal(err)
	}
	conn := seedUserPoolAssignment(t, db, pool, user.ID, "delete-user@gmail.com")

	router := testRouter(t, db)
	login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email": "admin@example.com", "password": "password123",
	}, nil)
	if login.Code != http.StatusOK {
		t.Fatalf("admin login = %d: %s", login.Code, login.Body.String())
	}
	response := perform(router, http.MethodDelete, "/api/admin/users/"+uintPath(user.ID), nil, sessionHeaders(login))
	if response.Code != http.StatusOK {
		t.Fatalf("delete user = %d: %s", response.Code, response.Body.String())
	}

	if err := db.First(&models.User{}, user.ID).Error; err == nil {
		t.Fatal("user row still present after delete")
	}
	var inventory models.RemoteConnection
	if err := db.First(&inventory, conn.ID).Error; err != nil {
		t.Fatalf("pool inventory was deleted: %v", err)
	}
	if inventory.InventoryStatus != models.RemotePoolInventoryQuarantine {
		t.Fatalf("inventory status = %q, want quarantine", inventory.InventoryStatus)
	}
	if inventory.OwnerID != conn.OwnerID || inventory.OwnerID == user.ID {
		t.Fatalf("inventory OwnerID=%d, want unchanged inventory owner %d, not assignee %d", inventory.OwnerID, conn.OwnerID, user.ID)
	}
	assertAssignmentRevoked(t, db, conn.ID, user.ID, "user_deleted")
}

func seedUserPoolAssignment(t *testing.T, db *gorm.DB, pool models.RemotePool, userID uint, address string) models.RemoteConnection {
	t.Helper()
	poolID := pool.ID
	conn := models.RemoteConnection{
		OwnerID: 1, ProviderKind: "gmail_imap", Address: address,
		AccessMode: models.RemoteAccessModePool, PoolID: &poolID,
		InventoryStatus: models.RemotePoolInventoryAssigned, AccessGeneration: 1, Status: "ready",
	}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	if err := db.Create(&models.RemotePoolAssignment{
		PoolID: pool.ID, RemoteConnectionID: conn.ID, UserID: userID,
		Status: models.RemoteAssignmentStatusActive, Generation: 1, AssignedAt: now,
	}).Error; err != nil {
		t.Fatal(err)
	}
	return conn
}

func assertAssignmentRevoked(t *testing.T, db *gorm.DB, connectionID, userID uint, reason string) {
	t.Helper()
	var assignment models.RemotePoolAssignment
	if err := db.Where("remote_connection_id = ? AND user_id = ?", connectionID, userID).First(&assignment).Error; err != nil {
		t.Fatal(err)
	}
	if assignment.Status != models.RemoteAssignmentStatusRevoked {
		t.Fatalf("assignment status = %q, want revoked", assignment.Status)
	}
	if assignment.RevokeReason != reason || assignment.ReturnedAt == nil {
		t.Fatalf("assignment revoke fields = reason=%q returned_at=%v, want reason=%q", assignment.RevokeReason, assignment.ReturnedAt, reason)
	}
	var conn models.RemoteConnection
	if err := db.First(&conn, connectionID).Error; err != nil {
		t.Fatal(err)
	}
	if conn.InventoryStatus != models.RemotePoolInventoryQuarantine {
		t.Fatalf("inventory status = %q, want quarantine", conn.InventoryStatus)
	}
}

func assertAssignmentActive(t *testing.T, db *gorm.DB, connectionID, userID uint) {
	var assignment models.RemotePoolAssignment
	if err := db.Where("remote_connection_id = ? AND user_id = ?", connectionID, userID).First(&assignment).Error; err != nil {
		t.Fatal(err)
	}
	if assignment.Status != models.RemoteAssignmentStatusActive || assignment.ReturnedAt != nil {
		t.Fatalf("unrelated assignment mutated: %+v", assignment)
	}
	var conn models.RemoteConnection
	if err := db.First(&conn, connectionID).Error; err != nil {
		t.Fatal(err)
	}
	if conn.InventoryStatus != models.RemotePoolInventoryAssigned {
		t.Fatalf("unrelated inventory = %q, want assigned", conn.InventoryStatus)
	}
}

func seedPatchUserTarget(t *testing.T, db *gorm.DB) models.User {
	t.Helper()
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	user := models.User{
		Email: "plan-target@example.test", PasswordHash: hash, EmailVerified: true,
		Role: models.UserRoleUser, Enabled: true,
	}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	return user
}

func adminLoginHeaders(t *testing.T, router http.Handler) map[string]string {
	t.Helper()
	login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email":    "admin@example.com",
		"password": "password123",
	}, nil)
	if login.Code != http.StatusOK {
		t.Fatalf("admin login = %d: %s", login.Code, login.Body.String())
	}
	return sessionHeaders(login)
}

func seedPlanForUsers(t *testing.T, db *gorm.DB, code string, quotaJSON string) models.Plan {
	t.Helper()
	plan := models.Plan{Code: code, Name: code, IsActive: true, QuotaJSON: quotaJSON}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	return plan
}

func waitAuditLogged(t *testing.T, db *gorm.DB, action string) []models.AuditLog {
	t.Helper()
	var logs []models.AuditLog
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if err := db.Where("action = ?", action).Find(&logs).Error; err != nil {
			t.Fatal(err)
		}
		if len(logs) > 0 {
			return logs
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("audit action %q not recorded", action)
	return nil
}

func TestPatchUserAssignsAndClearsPlan(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	user := seedPatchUserTarget(t, db)
	plus := seedPlanForUsers(t, db, "plus", `{"mailboxes_total":100}`)
	router := testRouter(t, db)
	headers := adminLoginHeaders(t, router)

	expires := time.Now().Add(48 * time.Hour).UTC().Format(time.RFC3339)
	assign := perform(router, http.MethodPatch, "/api/admin/users/"+uintPath(user.ID), map[string]any{
		"plan_id":         plus.ID,
		"plan_expires_at": expires,
	}, headers)
	if assign.Code != http.StatusOK {
		t.Fatalf("assign plan = %d: %s", assign.Code, assign.Body.String())
	}
	var assigned testEnvelope[UserDTO]
	if err := json.Unmarshal(assign.Body.Bytes(), &assigned); err != nil {
		t.Fatal(err)
	}
	if assigned.Data.PlanID == nil || *assigned.Data.PlanID != plus.ID {
		t.Fatalf("plan_id = %v, want %d", assigned.Data.PlanID, plus.ID)
	}
	if assigned.Data.PlanExpiresAt == nil {
		t.Fatal("plan_expires_at missing after assign")
	}
	var reloaded models.User
	if err := db.First(&reloaded, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.PlanID == nil || *reloaded.PlanID != plus.ID {
		t.Fatalf("stored plan_id = %v, want %d", reloaded.PlanID, plus.ID)
	}

	// plan_id=0 清空指派，同时清掉到期时间。
	clear := perform(router, http.MethodPatch, "/api/admin/users/"+uintPath(user.ID), map[string]any{
		"plan_id": 0,
	}, headers)
	if clear.Code != http.StatusOK {
		t.Fatalf("clear plan = %d: %s", clear.Code, clear.Body.String())
	}
	var cleared testEnvelope[UserDTO]
	if err := json.Unmarshal(clear.Body.Bytes(), &cleared); err != nil {
		t.Fatal(err)
	}
	if cleared.Data.PlanID != nil || cleared.Data.PlanExpiresAt != nil {
		t.Fatalf("cleared plan = %v / %v, want both nil", cleared.Data.PlanID, cleared.Data.PlanExpiresAt)
	}
	waitAuditLogged(t, db, "user.plan_assign")
}

func TestPatchUserReassignResetsStaleExpiry(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	user := seedPatchUserTarget(t, db)
	plus := seedPlanForUsers(t, db, "plus", `{"mailboxes_total":100}`)
	maxPlan := seedPlanForUsers(t, db, "max", `{"mailboxes_total":10000}`)
	router := testRouter(t, db)
	headers := adminLoginHeaders(t, router)

	// 预置：指派 plus 且带一个已过去的过期时间（旧档遗留脏数据）。
	stale := time.Now().Add(-48 * time.Hour).UTC().Format(time.RFC3339)
	seed := perform(router, http.MethodPatch, "/api/admin/users/"+uintPath(user.ID), map[string]any{
		"plan_id":         plus.ID,
		"plan_expires_at": stale,
	}, headers)
	if seed.Code != http.StatusOK {
		t.Fatalf("seed assign = %d: %s", seed.Code, seed.Body.String())
	}

	// 改派 max 且不带 plan_expires_at：旧到期必须被清空（否则 resolve 按已过期回落 free）。
	reassign := perform(router, http.MethodPatch, "/api/admin/users/"+uintPath(user.ID), map[string]any{
		"plan_id": maxPlan.ID,
	}, headers)
	if reassign.Code != http.StatusOK {
		t.Fatalf("reassign = %d: %s", reassign.Code, reassign.Body.String())
	}
	var reloaded models.User
	if err := db.First(&reloaded, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.PlanID == nil || *reloaded.PlanID != maxPlan.ID {
		t.Fatalf("plan_id = %v, want %d", reloaded.PlanID, maxPlan.ID)
	}
	if reloaded.PlanExpiresAt != nil {
		t.Fatalf("plan_expires_at = %v, want nil after reassign without explicit expiry", reloaded.PlanExpiresAt)
	}

	// 同请求显式带 plan_expires_at 仍然生效。
	future := time.Now().Add(72 * time.Hour).UTC().Format(time.RFC3339)
	withExpiry := perform(router, http.MethodPatch, "/api/admin/users/"+uintPath(user.ID), map[string]any{
		"plan_id":         plus.ID,
		"plan_expires_at": future,
	}, headers)
	if withExpiry.Code != http.StatusOK {
		t.Fatalf("assign with expiry = %d: %s", withExpiry.Code, withExpiry.Body.String())
	}
	var reloaded2 models.User
	if err := db.First(&reloaded2, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded2.PlanExpiresAt == nil || reloaded2.PlanExpiresAt.Before(time.Now()) {
		t.Fatalf("plan_expires_at = %v, want explicit future value", reloaded2.PlanExpiresAt)
	}
}

func TestPatchUserRejectsUnknownPlan(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	user := seedPatchUserTarget(t, db)
	router := testRouter(t, db)
	headers := adminLoginHeaders(t, router)

	response := perform(router, http.MethodPatch, "/api/admin/users/"+uintPath(user.ID), map[string]any{
		"plan_id": 9999,
	}, headers)
	if response.Code != http.StatusBadRequest {
		t.Fatalf("unknown plan = %d, want %d: %s", response.Code, http.StatusBadRequest, response.Body.String())
	}
	var reloaded models.User
	if err := db.First(&reloaded, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.PlanID != nil {
		t.Fatalf("plan_id = %v, want untouched", reloaded.PlanID)
	}
}

func TestPatchUserQuotaOverridesFullReplace(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	user := seedPatchUserTarget(t, db)
	seedPlanForUsers(t, db, models.PlanCodeFree, `{"mailboxes_total":10}`)
	if err := db.Create(&models.UserQuotaOverride{
		UserID: user.ID, Dimension: "domains", Limit: 5,
	}).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	headers := adminLoginHeaders(t, router)

	// 全量替换：domains 被删掉，换成 mailboxes_total + webhooks。
	replace := perform(router, http.MethodPatch, "/api/admin/users/"+uintPath(user.ID), map[string]any{
		"quota_overrides": []map[string]any{
			{"dimension": "mailboxes_total", "limit": 0, "note": "unlimited"},
			{"dimension": "webhooks", "limit": 7},
		},
	}, headers)
	if replace.Code != http.StatusOK {
		t.Fatalf("replace overrides = %d: %s", replace.Code, replace.Body.String())
	}
	var replaced testEnvelope[UserDTO]
	if err := json.Unmarshal(replace.Body.Bytes(), &replaced); err != nil {
		t.Fatal(err)
	}
	if len(replaced.Data.QuotaOverrides) != 2 {
		t.Fatalf("quota_overrides = %+v, want 2 entries", replaced.Data.QuotaOverrides)
	}
	var stored []models.UserQuotaOverride
	if err := db.Where("user_id = ?", user.ID).Order("dimension").Find(&stored).Error; err != nil {
		t.Fatal(err)
	}
	if len(stored) != 2 {
		t.Fatalf("stored overrides = %+v, want 2 rows", stored)
	}
	if stored[0].Dimension != "mailboxes_total" || stored[0].Limit != 0 {
		t.Fatalf("mailboxes_total override = %+v, want limit 0 (unlimited)", stored[0])
	}
	if stored[1].Dimension != "webhooks" || stored[1].Limit != 7 {
		t.Fatalf("webhooks override = %+v, want limit 7", stored[1])
	}

	// 空数组清空。
	clear := perform(router, http.MethodPatch, "/api/admin/users/"+uintPath(user.ID), map[string]any{
		"quota_overrides": []map[string]any{},
	}, headers)
	if clear.Code != http.StatusOK {
		t.Fatalf("clear overrides = %d: %s", clear.Code, clear.Body.String())
	}
	var count int64
	if err := db.Model(&models.UserQuotaOverride{}).Where("user_id = ?", user.ID).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("overrides after clear = %d, want 0", count)
	}

	// 字段缺省不动现有覆盖。
	if err := db.Create(&models.UserQuotaOverride{UserID: user.ID, Dimension: "domains", Limit: 5}).Error; err != nil {
		t.Fatal(err)
	}
	untouched := perform(router, http.MethodPatch, "/api/admin/users/"+uintPath(user.ID), map[string]any{
		"enabled": true,
	}, headers)
	if untouched.Code != http.StatusOK {
		t.Fatalf("patch without overrides = %d: %s", untouched.Code, untouched.Body.String())
	}
	if err := db.Model(&models.UserQuotaOverride{}).Where("user_id = ?", user.ID).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("overrides after omitted field = %d, want 1 (untouched)", count)
	}
}

func TestPatchUserPurchaseOverridesApplyToQuoteAndDelivery(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	user := seedPatchUserTarget(t, db)
	plan := seedPlanForUsers(t, db, models.PlanCodeFree, `{"domain_mailbox_batch":5,"advanced_lease_batch":5}`)
	if err := db.Model(&plan).Update("domain_free_monthly", 10).Error; err != nil {
		t.Fatal(err)
	}
	public := models.Domain{Domain: "batch.test", Active: true, MXVerified: true, Mode: models.DomainModePublic, PoolMembership: models.PoolMembershipIn, PoolOrigin: models.PoolOriginSite}
	private := models.Domain{Domain: "mine.test", Active: true, MXVerified: true, Mode: models.DomainModePrivate, OwnerID: &user.ID}
	for _, row := range []any{&public, &private, &models.SystemBillingSettings{ID: 1, DomainUnitCents: 25, OutlookUnitCents: 50}} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	enableFamilySale(t, db, models.RemoteFamilyOutlook, 24)
	router := testRouter(t, db)
	admin := adminLoginHeaders(t, router)
	patch := func(dim string, monthly int) int {
		return perform(router, http.MethodPatch, "/api/admin/users/"+uintPath(user.ID), map[string]any{
			"quota_overrides": []map[string]any{
				{"dimension": dim, "limit": 1},
				{"dimension": "advanced_lease_batch", "limit": 1},
				{"dimension": "domain_free_monthly", "limit": monthly},
			},
		}, admin).Code
	}
	if status := patch("domain_mailbox_batch", 0); status != http.StatusOK {
		t.Fatalf("valid overrides rejected: %d", status)
	}
	if status := patch("public_mailbox_daily", 20); status != http.StatusBadRequest {
		t.Fatalf("retired source override accepted: %d", status)
	}
	h, wallet := walletHTTP(t, db)
	session := purchaseSessionHeaders(t, h, user)
	session["Sec-Fetch-Site"] = "same-origin"
	for _, domain := range []string{private.Domain, public.Domain} {
		for _, path := range []string{"/api/billing/domain-quote", "/api/domain-catalog/purchase"} {
			got := perform(wallet, http.MethodPost, path, map[string]any{
				"terms_version": domainTermsVersion, "domain": domain, "count": 2, "payment_mode": "combined",
			}, session)
			assertQuotaExhausted(t, got, "domain_mailbox_batch")
		}
	}
	_, rentals := purchaseTestHandler(t, db)
	got := perform(rentals, http.MethodPost, "/api/advanced-catalog/purchase", map[string]any{
		"terms_version": inventoryTermsVersion, "family": "outlook", "count": 2,
		"request_id": "batch-cap", "expected_cents": 100, "expected_hours": 24,
	}, session)
	assertQuotaExhausted(t, got, "advanced_lease_batch")
	if countAssignments(t, db) != 0 || countFirstPartyMailboxes(t, db) != 0 {
		t.Fatal("over-limit request delivered mailboxes")
	}
	if err := db.First(&user, user.ID).Error; err != nil || user.DomainMailboxToday != 0 || user.AdvancedLeaseToday != 0 {
		t.Fatalf("over-limit request consumed daily quota: %v", err)
	}
	for _, row := range []any{&models.WalletOperation{}, &models.CreditLedger{}} {
		var count int64
		if err := db.Model(row).Where("user_id = ?", user.ID).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("over-limit request left %d %T rows: %v", count, row, err)
		}
	}
	for _, free := range []int{0, 2} {
		if free > 0 && patch("domain_mailbox_batch", free) != http.StatusOK {
			t.Fatal("unable to increase monthly allowance")
		}
		quote := perform(wallet, http.MethodPost, "/api/billing/domain-quote", map[string]any{"domain": public.Domain, "count": 1, "payment_mode": "combined"}, session)
		if quote.Code != http.StatusOK || decodeEnvelope(t, quote.Body.Bytes())["free_remaining"] != float64(free) {
			t.Fatalf("monthly allowance %d: %s", free, quote.Body.String())
		}
	}
}

func TestRootBatchExemptionKeepsSiteLimitsAndPrice(t *testing.T) {
	db := httpTestDB(t)
	root := billingSeedAccount(t, db, "root-batch@example.test", models.UserRoleAdmin)
	seedPlanForUsers(t, db, models.PlanCodeFree, `{"domain_mailbox_batch":1,"advanced_lease_batch":1}`)
	domain := models.Domain{Domain: "batch.test", Active: true, MXVerified: true, Mode: models.DomainModePublic, PoolMembership: models.PoolMembershipIn, PoolOrigin: models.PoolOriginSite}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.SystemBillingSettings{ID: 1, DomainUnitCents: 25, OutlookUnitCents: 50}).Error; err != nil {
		t.Fatal(err)
	}
	enableFamilySale(t, db, models.RemoteFamilyOutlook, 24)
	if err := db.Model(&models.SystemMailPlaneSettings{}).Where("id = 1").Updates(map[string]any{"domain_buy_max": 2, "advanced_buy_max": 2}).Error; err != nil {
		t.Fatal(err)
	}
	h, wallet := walletHTTP(t, db)
	session := purchaseSessionHeaders(t, h, root)
	session["Sec-Fetch-Site"] = "same-origin"
	order := map[string]any{"domain": domain.Domain, "count": 2, "payment_mode": "balance"}
	quote := perform(wallet, http.MethodPost, "/api/billing/domain-quote", order, session)
	if quote.Code != http.StatusOK || decodeEnvelope(t, quote.Body.Bytes())["amount_cents"] != float64(50) {
		t.Fatalf("root quote: %s", quote.Body.String())
	}
	order["count"] = 3
	for _, path := range []string{"/api/billing/domain-quote", "/api/domain-catalog/purchase"} {
		if got := perform(wallet, http.MethodPost, path, order, session); got.Code != http.StatusConflict || !strings.Contains(got.Body.String(), "count is outside") && !strings.Contains(got.Body.String(), "domain purchase unavailable") {
			t.Fatalf("site batch limit at %s: %s", path, got.Body.String())
		}
	}
	_, rentals := purchaseTestHandler(t, db)
	got := perform(rentals, http.MethodPost, "/api/advanced-catalog/purchase", map[string]any{"family": "outlook", "count": 3}, session)
	if got.Code != http.StatusConflict || !strings.Contains(got.Body.String(), "count is outside") {
		t.Fatalf("site rental limit: %s", got.Body.String())
	}
}

func TestPatchUserRejectsInvalidOverrideDimension(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	user := seedPatchUserTarget(t, db)
	router := testRouter(t, db)
	headers := adminLoginHeaders(t, router)

	response := perform(router, http.MethodPatch, "/api/admin/users/"+uintPath(user.ID), map[string]any{
		"quota_overrides": []map[string]any{
			{"dimension": "not_a_dimension", "limit": 5},
		},
	}, headers)
	if response.Code != http.StatusBadRequest {
		t.Fatalf("invalid dimension = %d, want %d: %s", response.Code, http.StatusBadRequest, response.Body.String())
	}
	var count int64
	if err := db.Model(&models.UserQuotaOverride{}).Where("user_id = ?", user.ID).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("overrides after rejected patch = %d, want 0 (rolled back)", count)
	}
}

func TestPatchUserRejectsNegativeOverrideLimit(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	user := seedPatchUserTarget(t, db)
	router := testRouter(t, db)
	headers := adminLoginHeaders(t, router)

	response := perform(router, http.MethodPatch, "/api/admin/users/"+uintPath(user.ID), map[string]any{
		"quota_overrides": []map[string]any{
			{"dimension": "domains", "limit": -3},
		},
	}, headers)
	if response.Code != http.StatusBadRequest {
		t.Fatalf("negative limit = %d, want %d: %s", response.Code, http.StatusBadRequest, response.Body.String())
	}
}

// TestPatchUserPreservesConcurrencyCounters 断言 F9：patchUser 只回写业务可变列，
// 并发消费累积的计数列（used_today/total_used/month_used/public_mailbox_* 等）
// 不被请求开始时的旧快照覆盖。
func TestPatchUserPreservesConcurrencyCounters(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	user := seedPatchUserTarget(t, db)
	seedPlanForUsers(t, db, "plus", `{"mailboxes_total":100}`)

	lastUsed := time.Now()
	if err := db.Model(&models.User{}).Where("id = ?", user.ID).Updates(map[string]any{
		"used_today":              7,
		"total_used":              123,
		"month_used":              55,
		"month_key":               quota.MonthKey(time.Now()),
		"last_used_at":            &lastUsed,
		"public_mailbox_created":  9,
		"public_mailbox_today":    3,
		"public_mailbox_date":     time.Now().Format("2006-01-02"),
		"private_mailbox_created": 4,
	}).Error; err != nil {
		t.Fatal(err)
	}

	router := testRouter(t, db)
	headers := adminLoginHeaders(t, router)
	plus := models.Plan{}
	if err := db.First(&plus, "code = ?", "plus").Error; err != nil {
		t.Fatal(err)
	}
	response := perform(router, http.MethodPatch, "/api/admin/users/"+uintPath(user.ID), map[string]any{
		"nickname": "Renamed",
		"plan_id":  plus.ID,
	}, headers)
	if response.Code != http.StatusOK {
		t.Fatalf("patch user = %d: %s", response.Code, response.Body.String())
	}

	var reloaded models.User
	if err := db.First(&reloaded, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.Nickname != "Renamed" {
		t.Fatalf("nickname = %q, want Renamed", reloaded.Nickname)
	}
	if reloaded.PlanID == nil || *reloaded.PlanID != plus.ID {
		t.Fatalf("plan_id = %v, want %d", reloaded.PlanID, plus.ID)
	}
	if reloaded.UsedToday != 7 || reloaded.TotalUsed != 123 || reloaded.MonthUsed != 55 {
		t.Fatalf("counters overwritten: used_today=%d total_used=%d month_used=%d, want 7/123/55", reloaded.UsedToday, reloaded.TotalUsed, reloaded.MonthUsed)
	}
	if reloaded.PublicMailboxCreated != 9 || reloaded.PublicMailboxToday != 3 || reloaded.PrivateMailboxCreated != 4 {
		t.Fatalf("mailbox counters overwritten: public=%d/%d private=%d, want 9/3/4", reloaded.PublicMailboxCreated, reloaded.PublicMailboxToday, reloaded.PrivateMailboxCreated)
	}
	if reloaded.LastUsedAt == nil || reloaded.MonthKey != quota.MonthKey(time.Now()) {
		t.Fatalf("last_used_at/month_key overwritten: %v / %q", reloaded.LastUsedAt, reloaded.MonthKey)
	}
}

func TestPatchUserPlanRequiresAdmin(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	target := models.User{
		Email: "plain-user@example.test", PasswordHash: hash, EmailVerified: true,
		Role: models.UserRoleUser, Enabled: true,
	}
	if err := db.Create(&target).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	userLogin := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email":    target.Email,
		"password": "password123",
	}, nil)
	if userLogin.Code != http.StatusOK {
		t.Fatalf("user login = %d: %s", userLogin.Code, userLogin.Body.String())
	}

	response := perform(router, http.MethodPatch, "/api/admin/users/"+uintPath(target.ID), map[string]any{
		"plan_id": 1,
	}, sessionHeaders(userLogin))
	if response.Code != http.StatusNotFound {
		t.Fatalf("non-admin patch = %d, want %d: %s", response.Code, http.StatusNotFound, response.Body.String())
	}
}
