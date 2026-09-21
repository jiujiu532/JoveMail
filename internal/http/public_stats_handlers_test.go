package httpapi

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"jovemail/internal/models"
)

func TestPublicStatsAnonymousOK(t *testing.T) {
	db := httpTestDB(t)
	router := testRouter(t, db)

	resp := perform(router, http.MethodGet, "/api/public-stats", nil, nil)
	if resp.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", resp.Code, resp.Body.String())
	}
	if got := resp.Header().Get("Cache-Control"); got != "public, max-age=60" {
		t.Fatalf("Cache-Control = %q, want public, max-age=60", got)
	}

	data := decodePublicStats(t, resp.Body.Bytes())
	for _, key := range []string{"users", "domains", "verified_domains", "mailboxes", "messages", "api_calls_today"} {
		if _, ok := data[key]; !ok {
			t.Fatalf("missing field %s in %s", key, resp.Body.String())
		}
	}
	assertPublicStatsNeverFields(t, data)
}

func TestPublicStatsExcludesRemoteMessagesAndDisabledUsers(t *testing.T) {
	db := httpTestDB(t)
	enabled := models.User{Email: "enabled@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	disabled := models.User{Email: "disabled@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: false}
	if err := db.Create(&enabled).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&disabled).Error; err != nil {
		t.Fatal(err)
	}

	verified := models.Domain{Domain: "verified.test", Mode: models.DomainModePublic, OwnerID: &enabled.ID, Active: true, MXVerified: true}
	pending := models.Domain{Domain: "pending.test", Mode: models.DomainModePublic, OwnerID: &enabled.ID, Active: true, MXVerified: false}
	if err := db.Create(&verified).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&pending).Error; err != nil {
		t.Fatal(err)
	}
	mailbox := models.Mailbox{OwnerID: enabled.ID, Email: "box@verified.test", LocalPart: "box", Host: "verified.test", DomainID: verified.ID}
	if err := db.Create(&mailbox).Error; err != nil {
		t.Fatal(err)
	}

	firstParty := models.Message{
		ID: "public-first-party", OwnerID: &enabled.ID, MailboxID: &mailbox.ID, DomainID: &verified.ID,
		Recipient: mailbox.Email, RecipientLocal: mailbox.LocalPart, RecipientDomain: mailbox.Host, RootDomain: mailbox.Host,
		FromAddress: "sender@example.com", Subject: "first party",
	}
	if err := db.Create(&firstParty).Error; err != nil {
		t.Fatal(err)
	}
	connection := models.RemoteConnection{OwnerID: enabled.ID, ProviderKind: "gmail_imap", Address: "remote@gmail.com", Status: "healthy"}
	if err := db.Create(&connection).Error; err != nil {
		t.Fatal(err)
	}
	remote := models.Message{
		ID: "public-remote", OwnerID: &enabled.ID, RemoteConnectionID: &connection.ID,
		Recipient: connection.Address, RecipientLocal: "remote", RecipientDomain: "gmail.com", RootDomain: "gmail.com",
		FromAddress: "noreply@gmail.com", Subject: "remote import", ProviderMessageKey: "gmail:public-1",
	}
	if err := db.Create(&remote).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.APIUsageLog{Path: "/api/health", Method: http.MethodGet, IP: "127.0.0.1"}).Error; err != nil {
		t.Fatal(err)
	}

	router := testRouter(t, db)
	resp := perform(router, http.MethodGet, "/api/public-stats", nil, nil)
	if resp.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", resp.Code, resp.Body.String())
	}
	data := decodePublicStats(t, resp.Body.Bytes())
	assertPublicStatsNeverFields(t, data)
	assertStatsCounts(t, resp.Body.Bytes(), map[string]int64{
		"users":            1,
		"domains":          2,
		"verified_domains": 1,
		"mailboxes":        1,
		"messages":         1,
		"api_calls_today":  1,
	})
}

func TestPublicStatsMessagesUseDailyStatHistoryPlusTodayLive(t *testing.T) {
	db := httpTestDB(t)
	enabled := models.User{Email: "hist@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&enabled).Error; err != nil {
		t.Fatal(err)
	}
	verified := models.Domain{Domain: "hist.test", Mode: models.DomainModePublic, OwnerID: &enabled.ID, Active: true, MXVerified: true}
	if err := db.Create(&verified).Error; err != nil {
		t.Fatal(err)
	}
	mailbox := models.Mailbox{OwnerID: enabled.ID, Email: "box@hist.test", LocalPart: "box", Host: "hist.test", DomainID: verified.ID}
	if err := db.Create(&mailbox).Error; err != nil {
		t.Fatal(err)
	}
	todayLive := models.Message{
		ID: "public-today-live", OwnerID: &enabled.ID, MailboxID: &mailbox.ID, DomainID: &verified.ID,
		Recipient: mailbox.Email, RecipientLocal: mailbox.LocalPart, RecipientDomain: mailbox.Host, RootDomain: mailbox.Host,
		FromAddress: "sender@example.com", Subject: "today",
	}
	if err := db.Create(&todayLive).Error; err != nil {
		t.Fatal(err)
	}
	yesterday := startOfDay(time.Now()).AddDate(0, 0, -1).Format("2006-01-02")
	if err := db.Create(&models.MessageDailyStat{Day: yesterday, MessageCount: 7}).Error; err != nil {
		t.Fatal(err)
	}

	router := testRouter(t, db)
	resp := perform(router, http.MethodGet, "/api/public-stats", nil, nil)
	if resp.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", resp.Code, resp.Body.String())
	}
	assertStatsCounts(t, resp.Body.Bytes(), map[string]int64{
		"messages": 8,
	})
}

func decodePublicStats(t *testing.T, body []byte) map[string]json.RawMessage {
	t.Helper()
	var payload struct {
		Success bool                       `json:"success"`
		Data    map[string]json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		t.Fatal(err)
	}
	if !payload.Success {
		t.Fatalf("success=false in %s", string(body))
	}
	if payload.Data == nil {
		t.Fatalf("data missing in %s", string(body))
	}
	return payload.Data
}

func assertPublicStatsNeverFields(t *testing.T, data map[string]json.RawMessage) {
	t.Helper()
	never := []string{
		"disabled_users", "admin_users", "failed_domains", "pending_domains",
		"stale_domains", "expiring_domains", "expired_domains",
		"remote_messages", "remote_connections", "remote_connections_healthy",
		"api_keys", "active_api_keys", "growth", "domain_list", "expected_mx",
		"public_domains", "private_domains", "public_mailboxes", "private_mailboxes",
		"dev_mode", "enabled_users", "first_party_messages",
	}
	for _, key := range never {
		if _, ok := data[key]; ok {
			t.Fatalf("public-stats must not include %s", key)
		}
	}
}
