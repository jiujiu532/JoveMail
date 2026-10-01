package httpapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"jovemail/internal/models"

	"gorm.io/gorm"
)

func TestPublicPurchaseWholeOrderCompensatesOnSecondFailure(t *testing.T) {
	db := httpTestDB(t)
	user := publicTestUser(t, db, "public-user@example.test", models.UserRoleUser)
	handler, engine := publicTestHandler(t, db)
	headers := purchaseSessionHeaders(t, handler, user)

	var mu sync.Mutex
	creates := 0
	deletes := []string{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Query().Get("f") {
		case "get_email_address":
			mu.Lock()
			creates++
			n := creates
			mu.Unlock()
			if n >= 2 {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":"busy"}`))
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"email_addr": "user" + strconv.Itoa(n) + "@guerrillamail.com",
				"sid_token":  "sid-fixture",
			})
		case "forget_me":
			mu.Lock()
			deletes = append(deletes, r.URL.Query().Get("email_addr"))
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok"})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	setPublicSourceBaseURL(t, db, models.PublicSourceGuerrilla, srv.URL)

	resp := perform(engine, http.MethodPost, "/api/public-catalog/purchase", map[string]any{
		"source_id": models.PublicSourceGuerrilla, "count": 2, "ttl_hours": 1, "credential": "none",
	}, headers)
	if resp.Code != http.StatusServiceUnavailable {
		t.Fatalf("purchase = %d %s, want 503", resp.Code, resp.Body.String())
	}
	if !strings.Contains(resp.Body.String(), "source busy") {
		t.Fatalf("body = %s", resp.Body.String())
	}
	if countPublicMailboxes(t, db) != 0 {
		t.Fatalf("public mailbox leftover")
	}
	if countFirstPartyMailboxes(t, db) != 0 {
		t.Fatalf("first-party mailbox created")
	}
	mu.Lock()
	gotDeletes := append([]string{}, deletes...)
	mu.Unlock()
	if len(gotDeletes) == 0 {
		t.Fatalf("expected DeleteRemote compensation")
	}
}

func TestPublicPurchaseSucceedsWhenStorageFull(t *testing.T) {
	db := httpTestDB(t)
	user := publicTestUser(t, db, "public-user@example.test", models.UserRoleUser)
	seedFullStorage(t, db, &user)
	handler, engine := publicTestHandler(t, db)
	headers := purchaseSessionHeaders(t, handler, user)

	srv := guerrillaMock(t, nil)
	defer srv.Close()
	setPublicSourceBaseURL(t, db, models.PublicSourceGuerrilla, srv.URL)

	resp := perform(engine, http.MethodPost, "/api/public-catalog/purchase", map[string]any{
		"source_id": models.PublicSourceGuerrilla, "count": 1, "ttl_hours": 0, "credential": "none",
	}, headers)
	if resp.Code != http.StatusCreated {
		t.Fatalf("purchase = %d %s", resp.Code, resp.Body.String())
	}
	if countPublicMailboxes(t, db) != 1 {
		t.Fatalf("public mailbox rows = %d", countPublicMailboxes(t, db))
	}
}

func TestPublicPurchaseDoesNotConsumePublicMailboxDaily(t *testing.T) {
	db := httpTestDB(t)
	user := publicTestUser(t, db, "public-user@example.test", models.UserRoleUser)
	if err := db.Model(&user).Update("public_mailbox_today", 7).Error; err != nil {
		t.Fatal(err)
	}
	handler, engine := publicTestHandler(t, db)
	headers := purchaseSessionHeaders(t, handler, user)
	srv := guerrillaMock(t, nil)
	defer srv.Close()
	setPublicSourceBaseURL(t, db, models.PublicSourceGuerrilla, srv.URL)

	resp := perform(engine, http.MethodPost, "/api/public-catalog/purchase", map[string]any{
		"source_id": models.PublicSourceGuerrilla, "count": 1, "ttl_hours": 1, "credential": "none",
	}, headers)
	if resp.Code != http.StatusCreated {
		t.Fatalf("purchase = %d %s", resp.Code, resp.Body.String())
	}
	var reloaded models.User
	if err := db.First(&reloaded, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.PublicMailboxToday != 7 {
		t.Fatalf("PublicMailboxToday = %d, want 7", reloaded.PublicMailboxToday)
	}
}

func TestPublicPurchaseSiteCredentialDoesNotFallBackToUserKey(t *testing.T) {
	db := httpTestDB(t)
	admin := publicTestUser(t, db, "public-admin@example.test", models.UserRoleAdmin)
	user := publicTestUser(t, db, "public-user@example.test", models.UserRoleUser)
	handler, engine := publicTestHandler(t, db)
	userHeaders := purchaseSessionHeaders(t, handler, user)
	adminHeaders := purchaseSessionHeaders(t, handler, admin)

	seenUserKey := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-API-Key") == publicFixtureUserKey {
			seenUserKey = true
		}
		w.WriteHeader(http.StatusPaymentRequired)
		_, _ = w.Write([]byte(`{"error":"quota"}`))
	}))
	defer srv.Close()
	setPublicSourceBaseURL(t, db, models.PublicSourceGPTMail, srv.URL)

	patched := perform(engine, http.MethodPatch, "/api/admin/public-sources/gptmail", map[string]any{
		"credential_mode": models.PublicCredentialModeSiteOrUser,
		"site_secret":     publicFixtureSiteKey,
	}, adminHeaders)
	if patched.Code != http.StatusOK {
		t.Fatalf("admin patch = %d %s", patched.Code, patched.Body.String())
	}
	put := perform(engine, http.MethodPut, "/api/public-sources/gptmail/credential", map[string]any{
		"secret": publicFixtureUserKey,
	}, userHeaders)
	if put.Code != http.StatusOK {
		t.Fatalf("put credential = %d %s", put.Code, put.Body.String())
	}

	resp := perform(engine, http.MethodPost, "/api/public-catalog/purchase", map[string]any{
		"source_id": models.PublicSourceGPTMail, "count": 1, "ttl_hours": 1, "credential": "site",
	}, userHeaders)
	if resp.Code != http.StatusConflict {
		t.Fatalf("purchase = %d %s, want 409", resp.Code, resp.Body.String())
	}
	if !strings.Contains(resp.Body.String(), "source credential rejected") {
		t.Fatalf("body = %s", resp.Body.String())
	}
	if seenUserKey {
		t.Fatal("site purchase fell back to user secret")
	}
	if countPublicMailboxes(t, db) != 0 {
		t.Fatalf("leftover public mailbox")
	}
}

func TestPublicMailboxWrongOwnerNotFound(t *testing.T) {
	db := httpTestDB(t)
	userA := publicTestUser(t, db, "public-a@example.test", models.UserRoleUser)
	userB := publicTestUser(t, db, "public-b@example.test", models.UserRoleUser)
	handler, engine := publicTestHandler(t, db)
	headersA := purchaseSessionHeaders(t, handler, userA)
	headersB := purchaseSessionHeaders(t, handler, userB)

	srv := guerrillaMock(t, nil)
	defer srv.Close()
	setPublicSourceBaseURL(t, db, models.PublicSourceGuerrilla, srv.URL)

	bought := perform(engine, http.MethodPost, "/api/public-catalog/purchase", map[string]any{
		"source_id": models.PublicSourceGuerrilla, "count": 1, "ttl_hours": 1, "credential": "none",
	}, headersA)
	if bought.Code != http.StatusCreated {
		t.Fatalf("purchase = %d %s", bought.Code, bought.Body.String())
	}
	var payload testEnvelope[publicPurchaseDTO]
	if err := json.Unmarshal(bought.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if len(payload.Data.Items) != 1 {
		t.Fatalf("items = %+v", payload.Data.Items)
	}
	id := strconv.FormatUint(uint64(payload.Data.Items[0].ID), 10)

	get := perform(engine, http.MethodGet, "/api/public-mail?mailbox_id="+id, nil, headersB)
	if get.Code != http.StatusNotFound || !strings.Contains(get.Body.String(), "not_found") {
		t.Fatalf("wrong owner list mail = %d %s", get.Code, get.Body.String())
	}
	del := perform(engine, http.MethodDelete, "/api/public-mailboxes/"+id, nil, headersB)
	if del.Code != http.StatusNotFound || !strings.Contains(del.Body.String(), "not_found") {
		t.Fatalf("wrong owner delete = %d %s", del.Code, del.Body.String())
	}
	if countPublicMailboxes(t, db) != 1 {
		t.Fatalf("owner A mailbox deleted")
	}
}

func seedFullStorage(t *testing.T, db *gorm.DB, user *models.User) {
	t.Helper()
	plan := models.Plan{Code: "free", Name: "Free", IsActive: true, QuotaJSON: `{"storage_bytes":50}`}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(user).Update("plan_id", plan.ID).Error; err != nil {
		t.Fatal(err)
	}
	user.PlanID = &plan.ID
	ownerID := user.ID
	if err := db.Create(&models.Message{
		ID:                 "seed-full-storage",
		Recipient:          "seed@example.test",
		RecipientLocal:     "seed",
		RecipientDomain:    "example.test",
		RootDomain:         "example.test",
		OwnerID:            &ownerID,
		FromAddress:        "from@example.test",
		Subject:            "seed",
		OccupiedBytes:      50,
		OccupiedBytesReady: true,
		ExpiresAt:          time.Now().Add(24 * time.Hour),
	}).Error; err != nil {
		t.Fatal(err)
	}
}
