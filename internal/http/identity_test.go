package httpapi

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/domain"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

func TestIdentityInstallCreatesOnlyOneRoot(t *testing.T) {
	db := httpTestDB(t)
	router := testRouter(t, db)
	input := map[string]any{
		"admin_email": "admin@example.com", "admin_password": "password123",
		"database_driver": "sqlite", "database_url": ":memory:",
		"mail_hostname": "mail.example.com", "expected_mx": "mail.example.com",
		"public_base_url": "http://localhost:3000", "business_timezone": "Asia/Shanghai",
	}
	if res := perform(router, http.MethodPost, "/api/install", input, nil); res.Code != http.StatusOK {
		t.Fatalf("install = %d", res.Code)
	}
	input["admin_email"] = "other@example.com"
	if res := perform(router, http.MethodPost, "/api/install", input, nil); res.Code != http.StatusConflict {
		t.Fatalf("repeat install = %d", res.Code)
	}
	me := perform(router, http.MethodGet, "/api/auth/me", nil, adminLoginHeaders(t, router))
	var reply struct {
		Data struct {
			User struct {
				IsRoot bool   `json:"is_root"`
				Role   string `json:"role"`
			} `json:"user"`
		} `json:"data"`
	}
	if err := json.Unmarshal(me.Body.Bytes(), &reply); err != nil || !reply.Data.User.IsRoot || reply.Data.User.Role != models.UserRoleAdmin {
		t.Fatalf("initial account has role %q, is_root=%v, status=%d", reply.Data.User.Role, reply.Data.User.IsRoot, me.Code)
	}
}

func TestIdentityNoImplicitAdminGrants(t *testing.T) {
	db := httpTestDB(t)
	admin := seedPatchUserTarget(t, db)
	if err := db.Model(&admin).Updates(map[string]any{"role": models.UserRoleAdmin, "email": "admin@example.com"}).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	headers := adminLoginHeaders(t, router)
	for _, path := range []string{"/api/admin/users", "/api/admin/registration-settings", "/api/admin/login-security", "/api/dns-providers"} {
		if res := perform(router, http.MethodGet, path, nil, headers); res.Code != http.StatusNotFound {
			t.Errorf("admin without grants %s = %d", path, res.Code)
		}
	}
}

func TestIdentityGrantsApplyOnlyToNamedActions(t *testing.T) {
	for _, tc := range []struct {
		permission string
		method     string
		path       string
	}{
		{models.AdminSupply, http.MethodPatch, "/api/admin/mail-planes"},
		{models.AdminInventory, http.MethodGet, "/api/admin/remote-inventory/:id/messages"},
		{models.AdminUsers, http.MethodPatch, "/api/admin/users/:id"},
		{models.AdminDNS, http.MethodGet, "/api/dns-providers"},
	} {
		manager := &models.User{Role: models.UserRoleAdmin, Enabled: true, AdminPermissions: models.AdminPermissions{tc.permission}}
		if !canManageRoute(manager, tc.method, tc.path) {
			t.Fatalf("missing %s grant for %s", tc.permission, tc.path)
		}
		for _, route := range []struct{ method, path string }{
			{http.MethodPost, "/api/admin/users"},
			{http.MethodDelete, "/api/admin/users/:id"},
			{http.MethodGet, "/api/admin/users/:id/api-keys"},
			{http.MethodGet, "/api/admin/registration-settings"},
			{http.MethodGet, "/api/admin/login-security"},
			{http.MethodGet, tc.path + "/unknown"},
		} {
			if canManageRoute(manager, route.method, route.path) {
				t.Fatalf("%s grant includes unexpected %s %s", tc.permission, route.method, route.path)
			}
		}
		manager.Enabled = false
		if canManageRoute(manager, tc.method, tc.path) {
			t.Fatalf("disabled manager retained %s", tc.permission)
		}
	}
}

func TestIdentityRetainedMailPreventsAccountAndDomainRemoval(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	owner := seedPatchUserTarget(t, db)
	d := models.Domain{Domain: "retained.test", Mode: models.DomainModePublic, Active: true, MXVerified: true}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	msg := models.Message{ID: "retained-message", OwnerID: &owner.ID, DomainID: &d.ID, Recipient: "held@retained.test", ExpiresAt: time.Now().Add(time.Hour)}
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Delete(&msg).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	root := adminLoginHeaders(t, router)
	for _, path := range []string{"/api/admin/users/" + uintPath(owner.ID), "/api/admin/domains/" + uintPath(d.ID)} {
		if res := perform(router, http.MethodDelete, path, nil, root); res.Code != http.StatusConflict {
			t.Errorf("%s with retained mail = %d, want conflict", path, res.Code)
		}
	}
	if err := db.Unscoped().First(&models.Message{}, "id = ?", msg.ID).Error; err != nil {
		t.Fatal("manager removed retained mail")
	}
}

func TestIdentityAccountRemovalKeepsTasksAndPendingCalls(t *testing.T) {
	for _, kind := range []string{"task", "pending_call", "cash", "calls", "pending_order", "manual_review", "late_payment", "pending_delivery"} {
		t.Run(kind, func(t *testing.T) {
			db := httpTestDB(t)
			createInstalledAdmin(t, db)
			owner := seedPatchUserTarget(t, db)
			var record any = &models.BatchTask{OwnerID: owner.ID, Name: "retained", Mode: "quick"}
			switch kind {
			case "pending_call":
				record = &models.APICallHold{ID: "unresolved", UserID: owner.ID, APIKeyID: 1, Source: "plan"}
			case "cash":
				record = &models.CreditLedger{UserID: owner.ID, Reason: models.CreditReasonManualAdjust, DeltaCents: 1}
			case "calls":
				record = &models.CreditLedger{UserID: owner.ID, Reason: models.CreditReasonManualAdjust, DeltaCalls: 1}
			case "pending_order":
				record = &models.Order{UserID: owner.ID, Status: models.OrderStatusPending, Provider: models.PaymentProviderEpay, ExpireAt: time.Now().Add(time.Hour)}
			case "manual_review":
				record = &models.Order{UserID: owner.ID, Status: models.OrderStatusManualReview, Provider: models.PaymentProviderManual}
			case "late_payment":
				record = &models.Order{UserID: owner.ID, Status: models.OrderStatusExpired, Provider: models.PaymentProviderEpay, ExpireAt: time.Now().Add(-29 * time.Hour)}
			case "pending_delivery":
				record = &models.WalletOperation{UserID: owner.ID, Status: "pending", Cents: -100}
			}
			if err := db.Create(record).Error; err != nil {
				t.Fatal(err)
			}
			router := testRouter(t, db)
			res := perform(router, http.MethodDelete, "/api/admin/users/"+uintPath(owner.ID), nil, adminLoginHeaders(t, router))
			if res.Code != http.StatusConflict {
				t.Fatalf("account with %s: status %d, want conflict", kind, res.Code)
			}
			if err := db.First(&models.User{}, owner.ID).Error; err != nil {
				t.Fatalf("account unavailable for later review: %v", err)
			}
		})
	}
}

func TestIdentityDomainMailboxCountUsesSiteDay(t *testing.T) {
	now := time.Now().Local()
	u := models.User{PublicMailboxToday: 2, DomainMailboxToday: 5, DomainMailboxDate: now.Format(time.DateOnly), DailyLimit: 99}
	if dto := userDTO(u); dto.DomainMailboxToday != 5 || dto.PublicMailboxToday != 2 {
		t.Fatalf("domain=%d, public=%d", dto.DomainMailboxToday, dto.PublicMailboxToday)
	}
	u.DomainMailboxDate = now.AddDate(0, 0, -1).Format(time.DateOnly)
	if dto := userDTO(u); dto.DomainMailboxToday != 0 {
		t.Fatalf("yesterday's usage carried over: %d", dto.DomainMailboxToday)
	}
}

func TestIdentitySettledAccountKeepsAuditHistory(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	owner := seedPatchUserTarget(t, db)
	old := time.Now().Add(-31 * time.Hour).In(time.FixedZone("east", 8*60*60))
	for _, record := range []any{
		&models.Order{UserID: owner.ID, OrderNo: "expired", Status: models.OrderStatusExpired, Provider: models.PaymentProviderEpay, ExpireAt: old},
		&models.Order{UserID: owner.ID, OrderNo: "paid", Status: models.OrderStatusPaid, Provider: models.PaymentProviderManual},
		&models.CreditLedger{UserID: owner.ID, Reason: models.CreditReasonManualAdjust, RefID: "in", DeltaCents: 80},
		&models.CreditLedger{UserID: owner.ID, Reason: models.CreditReasonManualAdjust, RefID: "out", DeltaCents: -80},
	} {
		if err := db.Create(record).Error; err != nil {
			t.Fatal(err)
		}
	}
	router := testRouter(t, db)
	res := perform(router, http.MethodDelete, "/api/admin/users/"+uintPath(owner.ID), nil, adminLoginHeaders(t, router))
	if res.Code != http.StatusOK {
		t.Fatalf("settled account deletion = %d", res.Code)
	}
	for _, model := range []any{&models.Order{}, &models.CreditLedger{}} {
		var count int64
		if err := db.Model(model).Where("user_id = ?", owner.ID).Count(&count).Error; err != nil || count != 2 {
			t.Fatalf("lost %T history: count=%d, err=%v", model, count, err)
		}
	}
}

func TestIdentityRootCannotViewPersonalExtractions(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	owner := seedPatchUserTarget(t, db)
	msg := models.Message{ID: "personal-message", OwnerID: &owner.ID, Recipient: "private@example.test"}
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	res := perform(router, http.MethodGet, "/api/messages/"+msg.ID+"/extractions", nil, adminLoginHeaders(t, router))
	if res.Code != http.StatusNotFound {
		t.Fatalf("cross-account extractions = %d", res.Code)
	}
}

func TestIdentityDelegationAndRevocation(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	var root models.User
	if err := db.Where("is_root = ?", true).First(&root).Error; err != nil || !root.IsSiteRoot() {
		t.Fatal("missing site owner")
	}
	second := root
	second.ID, second.Email = 0, "duplicate@example.test"
	if err := db.Create(&second).Error; err == nil {
		t.Fatal("second site owner created")
	}
	if err := db.Model(&root).Update("enabled", false).Error; err == nil {
		t.Fatal("disabled site owner")
	}
	manager := seedPatchUserTarget(t, db)
	member := models.User{Email: "member@example.test", Role: models.UserRoleUser, Enabled: true, EmailVerified: true, PasswordHash: manager.PasswordHash}
	if err := db.Create(&member).Error; err != nil {
		t.Fatal(err)
	}
	h := &Handler{DB: db, Sessions: auth.NewSessionService("test-session", db)}
	router := testRouter(t, db)
	headers := purchaseSessionHeaders(t, h, manager)
	headers["Sec-Fetch-Site"] = "same-origin"
	headers[ConsoleContractHeader] = ConsoleContractVersion
	rootHeaders := adminLoginHeaders(t, router)
	patch := func(target uint, session map[string]string, request map[string]any, expected int) {
		t.Helper()
		res := perform(router, http.MethodPatch, "/api/admin/users/"+uintPath(target), request, session)
		if res.Code != expected {
			t.Fatalf("target %d PATCH returned %d, want %d: %s", target, res.Code, expected, res.Body.String())
		}
	}
	putAuthz := func(target uint, session map[string]string, request map[string]any, expected int) {
		t.Helper()
		res := perform(router, http.MethodPut, "/api/admin/users/"+uintPath(target)+"/authorization", request, session)
		if res.Code != expected {
			t.Fatalf("target %d PUT authorization returned %d, want %d: %s", target, res.Code, expected, res.Body.String())
		}
	}
	// 旧 PATCH 携带 role 或 admin_permissions 必须零副作用拒绝。
	patch(manager.ID, rootHeaders, map[string]any{"role": "admin", "admin_permissions": []string{"users", "feedback"}}, http.StatusBadRequest)
	var untouched models.User
	if err := db.First(&untouched, manager.ID).Error; err != nil || untouched.Role != models.UserRoleUser || len(untouched.AdminPermissions) != 0 {
		t.Fatalf("legacy PATCH mutated authorization: role=%q perms=%v err=%v", untouched.Role, untouched.AdminPermissions, err)
	}
	grant := map[string]any{"role": "admin", "admin_permissions": []string{"users", "feedback"}, "expected_authz_revision": 1}
	putAuthz(manager.ID, rootHeaders, grant, http.StatusOK)
	check := func(path string, want int) {
		t.Helper()
		if res := perform(router, http.MethodGet, path, nil, headers); res.Code != want {
			t.Fatalf("%s = %d, want %d", path, res.Code, want)
		}
	}
	check("/api/admin/feedback/tickets", http.StatusOK)
	check("/api/admin/registration-settings", http.StatusNotFound)
	check("/api/admin/login-security", http.StatusNotFound)
	check("/api/admin/remote-inventory", http.StatusNotFound)
	patch(root.ID, headers, map[string]any{"enabled": false}, http.StatusBadRequest)
	patch(manager.ID, headers, map[string]any{"enabled": false}, http.StatusBadRequest)
	putAuthz(member.ID, headers, grant, http.StatusNotFound)
	patch(member.ID, headers, map[string]any{"daily_limit": 0}, http.StatusBadRequest)
	patch(member.ID, headers, map[string]any{"enabled": false}, http.StatusOK)
	putAuthz(manager.ID, rootHeaders, map[string]any{"role": "admin", "admin_permissions": []string{"inventory", "invalid"}, "expected_authz_revision": 2}, http.StatusBadRequest)
	putAuthz(manager.ID, rootHeaders, map[string]any{"role": "admin", "admin_permissions": []string{"overview"}, "expected_authz_revision": 2}, http.StatusOK)
	check("/api/admin/feedback/tickets", http.StatusNotFound)
	check("/api/admin/stats", http.StatusOK)
	putAuthz(manager.ID, rootHeaders, map[string]any{"role": "user", "admin_permissions": []string{}, "expected_authz_revision": 3, "confirm_demote": true}, http.StatusOK)
	check("/api/admin/stats", http.StatusNotFound)
	var updated models.User
	if err := db.First(&updated, manager.ID).Error; err != nil || updated.IsRoot || updated.Role != models.UserRoleUser || len(updated.AdminPermissions) != 0 || updated.AuthzRevision != 4 {
		t.Fatalf("revocation did not remove permissions or advance revision: %+v", updated)
	}
}

func TestIdentityMailboxReadsRequireBothMailboxAndOwner(t *testing.T) {
	db := httpTestDB(t)
	user := seedPatchUserTarget(t, db)
	box := models.Mailbox{OwnerID: user.ID, Email: "member@retained.test", LocalPart: "member", Host: "retained.test"}
	if err := db.Create(&box).Error; err != nil {
		t.Fatal(err)
	}
	otherID := user.ID + 1
	rows := []models.Message{
		{ID: "current", OwnerID: &user.ID, MailboxID: &box.ID, Recipient: box.Email},
		{ID: "previous", OwnerID: &otherID, MailboxID: &box.ID, Recipient: box.Email},
		{ID: "unknown", MailboxID: &box.ID, Recipient: box.Email},
	}
	if err := db.Create(&rows).Error; err != nil {
		t.Fatal(err)
	}
	h := Handler{DB: db}
	owner := messageOwnerInfo{OwnerID: user.ID, MailboxID: &box.ID}
	for _, query := range []*gorm.DB{
		h.scopeInboxMessagesForMailbox(db.Model(&models.Message{}), box),
		h.scopeInboxMessagesForOwner(db.Model(&models.Message{}), box.Email, owner),
	} {
		var ids []string
		if err := query.Pluck("id", &ids).Error; err != nil || len(ids) != 1 || ids[0] != "current" {
			t.Fatalf("mailbox scope returned %v, error %v", ids, err)
		}
	}
	stats, err := mailboxMessageStats(db, user.ID, []models.Mailbox{box})
	if err != nil || stats[box.ID].MessageCount != 1 {
		t.Fatalf("mailbox stats included mail for a different owner, error %v", err)
	}
	h.Sessions = auth.NewSessionService("test-session", db)
	headers := purchaseSessionHeaders(t, &h, user)
	headers["Sec-Fetch-Site"] = "same-origin"
	res := perform(testRouter(t, db), http.MethodDelete, "/api/mailboxes/"+uintPath(box.ID), nil, headers)
	if res.Code != http.StatusOK {
		t.Fatalf("delete own mailbox = %d", res.Code)
	}
	if err := db.First(&models.Message{}, "id = ?", "previous").Error; err != nil {
		t.Fatal("mailbox removal deleted mail belonging to another owner")
	}
}

func TestIdentityDisabledDomainAndExpiredMailbox(t *testing.T) {
	db := httpTestDB(t)
	createInstalledAdmin(t, db)
	owner := seedPatchUserTarget(t, db)
	d := models.Domain{Domain: "paused.test", Mode: models.DomainModePrivate, OwnerID: &owner.ID, Active: true, MXVerified: true}
	if err := db.Create(&d).Error; err != nil {
		t.Fatal(err)
	}
	mailbox := models.Mailbox{Email: "test@paused.test", OwnerID: owner.ID, DomainID: d.ID, Host: d.Domain, LocalPart: "test"}
	if err := db.Create(&mailbox).Error; err != nil {
		t.Fatal(err)
	}
	msg := models.Message{ID: "paused-personal", OwnerID: &owner.ID, MailboxID: &mailbox.ID, DomainID: &d.ID, Recipient: mailbox.Email, Subject: "saved mail", ExpiresAt: time.Now().Add(time.Hour)}
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&d).Update("active", false).Error; err != nil {
		t.Fatal(err)
	}
	h := &Handler{DB: db, Resolver: domain.Resolver{DB: db}, Sessions: auth.NewSessionService("test-session", db)}
	router := testRouter(t, db)
	root := adminLoginHeaders(t, router)
	user := purchaseSessionHeaders(t, h, owner)
	if res := perform(router, http.MethodDelete, "/api/admin/domains/"+uintPath(d.ID), nil, root); res.Code != http.StatusConflict {
		t.Fatalf("admin deletion = %d", res.Code)
	}
	if _, err := h.Resolver.ResolveDomain(mailbox.Email); err == nil {
		t.Fatal("inactive domain accepts new mail")
	}
	if res := perform(router, http.MethodGet, "/api/email/"+msg.ID, nil, user); res.Code != http.StatusOK {
		t.Fatalf("stored mail = %d", res.Code)
	}
	original, exists, err := h.messageOwnerForRecipient(mailbox.Email, &d)
	if err != nil || !exists || !h.sameInboxSubscription(mailbox.Email, original) {
		t.Fatal("current owner lost subscription")
	}
	if err := db.Model(&mailbox).Update("expires_at", time.Now()).Error; err != nil {
		t.Fatal(err)
	}
	if h.sameInboxSubscription(mailbox.Email, original) {
		t.Fatal("expired subscription retained")
	}
	for _, path := range []string{"/api/email/" + msg.ID, "/api/messages/" + msg.ID + "/extractions", "/api/emails?email=" + mailbox.Email} {
		res := perform(router, http.MethodGet, path, nil, user)
		if res.Code != http.StatusForbidden && res.Code != http.StatusNotFound {
			t.Errorf("expired %s = %d", path, res.Code)
		}
	}
	if err := db.First(&models.Message{}, "id = ?", msg.ID).Error; err != nil {
		t.Fatalf("access check changed stored message: %v", err)
	}
}
