package httpapi

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"testing"

	"jovemail/internal/models"
	"jovemail/internal/quota"
)

func TestPublicFetchStopsOnStorageExhaustedWithoutNewMessage(t *testing.T) {
	db := httpTestDB(t)
	user := publicTestUser(t, db, "public-user@example.test", models.UserRoleUser)
	seedFullStorage(t, db, &user)
	handler, engine := publicTestHandler(t, db)
	headers := purchaseSessionHeaders(t, handler, user)

	srv := guerrillaMock(t, nil)
	defer srv.Close()
	setPublicSourceBaseURL(t, db, models.PublicSourceGuerrilla, srv.URL)

	bought := perform(engine, http.MethodPost, "/api/public-catalog/purchase", map[string]any{
		"source_id": models.PublicSourceGuerrilla, "count": 1, "ttl_hours": 1, "credential": "none",
	}, headers)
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
	id := payload.Data.Items[0].ID

	resp := perform(engine, http.MethodGet, "/api/public-mail?mailbox_id="+strconv.FormatUint(uint64(id), 10), nil, headers)
	if resp.Code != http.StatusTooManyRequests {
		t.Fatalf("list mail = %d %s, want 429", resp.Code, resp.Body.String())
	}
	var envelope struct {
		Code  string `json:"code"`
		Quota struct {
			Name string `json:"name"`
		} `json:"quota"`
		Error any `json:"error"`
	}
	if err := json.Unmarshal(resp.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	if envelope.Code != quotaExhaustedCode {
		t.Fatalf("code = %s", envelope.Code)
	}
	if envelope.Quota.Name != string(quota.DimStorageBytes) {
		t.Fatalf("quota.name = %s", envelope.Quota.Name)
	}

	var n int64
	if err := db.Model(&models.Message{}).Where("public_mailbox_id = ?", id).Count(&n).Error; err != nil {
		t.Fatal(err)
	}
	if n != 0 {
		t.Fatalf("public messages = %d, want 0", n)
	}
}

func TestPublicFetchPersistsThenLists(t *testing.T) {
	db := httpTestDB(t)
	user := publicTestUser(t, db, "public-user@example.test", models.UserRoleUser)
	handler, engine := publicTestHandler(t, db)
	headers := purchaseSessionHeaders(t, handler, user)

	srv := guerrillaMock(t, nil)
	defer srv.Close()
	setPublicSourceBaseURL(t, db, models.PublicSourceGuerrilla, srv.URL)

	bought := perform(engine, http.MethodPost, "/api/public-catalog/purchase", map[string]any{
		"source_id": models.PublicSourceGuerrilla, "count": 1, "ttl_hours": 1, "credential": "none",
	}, headers)
	if bought.Code != http.StatusCreated {
		t.Fatalf("purchase = %d %s", bought.Code, bought.Body.String())
	}
	var payload testEnvelope[publicPurchaseDTO]
	if err := json.Unmarshal(bought.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	id := payload.Data.Items[0].ID

	listed := perform(engine, http.MethodGet, "/api/public-mail?mailbox_id="+strconv.FormatUint(uint64(id), 10), nil, headers)
	if listed.Code != http.StatusOK {
		t.Fatalf("list mail = %d %s", listed.Code, listed.Body.String())
	}
	assertNoPublicLeak(t, listed.Body.String())
	if !strings.Contains(listed.Body.String(), "hi") {
		t.Fatalf("expected imported subject in %s", listed.Body.String())
	}

	next := perform(engine, http.MethodGet, "/api/public-mail/next?mailbox_id="+strconv.FormatUint(uint64(id), 10), nil, headers)
	if next.Code != http.StatusOK {
		t.Fatalf("next = %d %s", next.Code, next.Body.String())
	}
	if !strings.Contains(next.Body.String(), `"has_email":true`) {
		t.Fatalf("next body = %s", next.Body.String())
	}
}
