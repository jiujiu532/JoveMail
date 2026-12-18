package httpapi

import (
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/models"
)

func TestInboxEqualTimestampAcrossPages(t *testing.T) {
	db := httpTestDB(t)
	owner := models.User{Email: "page-owner@example.test", Role: models.UserRoleUser, Enabled: true, DailyLimit: 1000}
	domain := models.Domain{Domain: "stable.test", Mode: models.DomainModePublic, Active: true, MXVerified: true, WildcardEnabled: true, PoolMembership: models.PoolMembershipIn, PoolOrigin: models.PoolOriginSite}
	for _, v := range []any{&owner, &domain} {
		if err := db.Create(v).Error; err != nil {
			t.Fatal(err)
		}
	}
	box := models.Mailbox{Email: "alpha@stable.test", OwnerID: owner.ID, LocalPart: "alpha", Host: domain.Domain, DomainID: domain.ID}
	if err := db.Create(&box).Error; err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	// 故意打乱插入顺序，同一时刻的记录仍须按唯一 ID 固定排序。
	for _, id := range []string{"c", "a", "d", "b"} {
		mail := models.Message{ID: id, Recipient: box.Email, RecipientLocal: box.LocalPart, RecipientDomain: box.Host, RootDomain: box.Host, DomainID: &domain.ID, MailboxID: &box.ID, OwnerID: &owner.ID, Subject: "equal time", CreatedAt: now, ExpiresAt: now.Add(time.Hour)}
		if err := db.Create(&mail).Error; err != nil {
			t.Fatal(err)
		}
	}
	_, key, err := (auth.APIKeyService{DB: db}).CreateFor(&owner.ID, "paged reader", 20, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	for page, want := range []string{"dc", "ba"} {
		url := fmt.Sprintf("/api/emails?email=%s&page=%d&per_page=2", box.Email, page+1)
		rec := perform(router, http.MethodGet, url, nil, map[string]string{"X-API-Key": key})
		var reply struct {
			Data paginatedResponse[messageSummary] `json:"data"`
		}
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &reply) != nil {
			t.Fatalf("list failed: %d", rec.Code)
		}
		got := ""
		for _, msg := range reply.Data.Items {
			got += msg.ID
		}
		if got != want {
			t.Fatalf("page %d: got %q, want %q", page+1, got, want)
		}
	}
}
