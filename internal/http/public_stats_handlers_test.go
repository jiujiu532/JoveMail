package httpapi

import (
	"encoding/json"
	"net/http"
	"strings"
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
	for _, key := range []string{
		"users", "domains", "verified_domains", "public_domains", "mailboxes", "messages",
		"api_calls_today", "hourly_mailboxes", "series_7d", "top_public_domains",
	} {
		if _, ok := data[key]; !ok {
			t.Fatalf("missing field %s in %s", key, resp.Body.String())
		}
	}
	assertPublicStatsNeverFields(t, data)
	assertPublicStatsSeriesShapes(t, data)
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
	assertPublicStatsSeriesShapes(t, data)
	assertStatsCounts(t, resp.Body.Bytes(), map[string]int64{
		"users":            1,
		"domains":          2,
		"verified_domains": 1,
		"public_domains":   2,
		"mailboxes":        1,
		"messages":         1,
		"api_calls_today":  1,
	})

	var series struct {
		Users     []int64 `json:"users"`
		Mailboxes []int64 `json:"mailboxes"`
		APICalls  []int64 `json:"api_calls"`
	}
	if err := json.Unmarshal(data["series_7d"], &series); err != nil {
		t.Fatal(err)
	}
	if series.Users[6] != 1 {
		t.Fatalf("series_7d.users today = %d, want 1 (enabled only)", series.Users[6])
	}
	if series.Mailboxes[6] != 1 {
		t.Fatalf("series_7d.mailboxes today = %d, want 1", series.Mailboxes[6])
	}
	if series.APICalls[6] != 1 {
		t.Fatalf("series_7d.api_calls today = %d, want 1", series.APICalls[6])
	}

	var hourly []int64
	if err := json.Unmarshal(data["hourly_mailboxes"], &hourly); err != nil {
		t.Fatal(err)
	}
	var hourlySum int64
	for _, n := range hourly {
		hourlySum += n
	}
	if hourlySum != 1 {
		t.Fatalf("hourly_mailboxes sum = %d, want 1", hourlySum)
	}
}

func TestPublicStatsExcludesPublicMailboxMessages(t *testing.T) {
	db := httpTestDB(t)
	enabled := models.User{Email: "public-plane@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&enabled).Error; err != nil {
		t.Fatal(err)
	}
	verified := models.Domain{Domain: "public-plane.test", Mode: models.DomainModePublic, OwnerID: &enabled.ID, Active: true, MXVerified: true}
	if err := db.Create(&verified).Error; err != nil {
		t.Fatal(err)
	}
	mailbox := models.Mailbox{OwnerID: enabled.ID, Email: "box@public-plane.test", LocalPart: "box", Host: "public-plane.test", DomainID: verified.ID}
	if err := db.Create(&mailbox).Error; err != nil {
		t.Fatal(err)
	}
	firstParty := models.Message{
		ID: "public-stats-first-party", OwnerID: &enabled.ID, MailboxID: &mailbox.ID, DomainID: &verified.ID,
		Recipient: mailbox.Email, RecipientLocal: mailbox.LocalPart, RecipientDomain: mailbox.Host, RootDomain: mailbox.Host,
		FromAddress: "sender@example.com", Subject: "first party",
	}
	if err := db.Create(&firstParty).Error; err != nil {
		t.Fatal(err)
	}
	publicBox := models.PublicMailbox{
		OwnerID: enabled.ID, SourceID: models.PublicSourceGuerrilla, Address: "temp@guerrillamail.com",
		CredentialOrigin: models.PublicCredentialOriginNone,
	}
	if err := db.Create(&publicBox).Error; err != nil {
		t.Fatal(err)
	}
	publicMsg := models.Message{
		ID: "public-stats-public-plane", OwnerID: &enabled.ID, PublicMailboxID: &publicBox.ID,
		Recipient: publicBox.Address, RecipientLocal: "temp", RecipientDomain: "guerrillamail.com", RootDomain: "guerrillamail.com",
		FromAddress: "noreply@example.com", Subject: "public fetch",
	}
	if err := db.Create(&publicMsg).Error; err != nil {
		t.Fatal(err)
	}

	router := testRouter(t, db)
	resp := perform(router, http.MethodGet, "/api/public-stats", nil, nil)
	if resp.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", resp.Code, resp.Body.String())
	}
	assertStatsCounts(t, resp.Body.Bytes(), map[string]int64{
		"messages":  1,
		"mailboxes": 1,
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

func TestPublicStatsMasksPublicDomainRankingAndSeriesLengths(t *testing.T) {
	db := httpTestDB(t)
	owner := models.User{Email: "rank@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	publicA := models.Domain{Domain: "example.com", Mode: models.DomainModePublic, OwnerID: &owner.ID, Active: true, MXVerified: true}
	publicB := models.Domain{Domain: "007mail.org", Mode: models.DomainModePublic, OwnerID: &owner.ID, Active: true, MXVerified: false}
	private := models.Domain{Domain: "secret.internal", Mode: models.DomainModePrivate, OwnerID: &owner.ID, Active: true, MXVerified: true}
	if err := db.Create(&publicA).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&publicB).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&private).Error; err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 3; i++ {
		box := models.Mailbox{
			OwnerID:   owner.ID,
			Email:     "a" + string(rune('0'+i)) + "@example.com",
			LocalPart: "a" + string(rune('0'+i)),
			Host:      "example.com",
			DomainID:  publicA.ID,
		}
		if err := db.Create(&box).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Create(&models.Mailbox{
		OwnerID: owner.ID, Email: "one@007mail.org", LocalPart: "one", Host: "007mail.org", DomainID: publicB.ID,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.Mailbox{
		OwnerID: owner.ID, Email: "hidden@secret.internal", LocalPart: "hidden", Host: "secret.internal", DomainID: private.ID,
	}).Error; err != nil {
		t.Fatal(err)
	}

	router := testRouter(t, db)
	resp := perform(router, http.MethodGet, "/api/public-stats", nil, nil)
	if resp.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", resp.Code, resp.Body.String())
	}
	data := decodePublicStats(t, resp.Body.Bytes())
	assertPublicStatsNeverFields(t, data)
	assertPublicStatsSeriesShapes(t, data)
	assertStatsCounts(t, resp.Body.Bytes(), map[string]int64{
		"public_domains": 2,
		"domains":        3,
		"mailboxes":      5,
	})

	var ranking []struct {
		Label string `json:"label"`
		Total int64  `json:"total"`
		Today int64  `json:"today"`
	}
	if err := json.Unmarshal(data["top_public_domains"], &ranking); err != nil {
		t.Fatal(err)
	}
	if len(ranking) != 2 {
		t.Fatalf("ranking len=%d, want 2 (public only) in %s", len(ranking), resp.Body.String())
	}
	rawForbidden := []string{"example.com", "007mail.org", "secret.internal"}
	for _, row := range ranking {
		if !strings.Contains(row.Label, "***") {
			t.Fatalf("ranking label %q missing ***", row.Label)
		}
		for _, raw := range rawForbidden {
			if strings.Contains(row.Label, raw) {
				t.Fatalf("ranking label %q leaked raw domain %q", row.Label, raw)
			}
		}
	}
	if ranking[0].Label != "exa***.com" || ranking[0].Total != 3 {
		t.Fatalf("top rank = %+v, want exa***.com total=3", ranking[0])
	}
	if ranking[1].Label != "007***.org" || ranking[1].Total != 1 {
		t.Fatalf("second rank = %+v, want 007***.org total=1", ranking[1])
	}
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
		"private_domains", "public_mailboxes", "private_mailboxes",
		"dev_mode", "enabled_users", "first_party_messages",
	}
	for _, key := range never {
		if _, ok := data[key]; ok {
			t.Fatalf("public-stats must not include %s", key)
		}
	}
}

func assertPublicStatsSeriesShapes(t *testing.T, data map[string]json.RawMessage) {
	t.Helper()
	var hourly []int64
	if err := json.Unmarshal(data["hourly_mailboxes"], &hourly); err != nil {
		t.Fatalf("hourly_mailboxes: %v", err)
	}
	if len(hourly) != 24 {
		t.Fatalf("hourly_mailboxes len=%d, want 24", len(hourly))
	}
	var series struct {
		Days      []string `json:"days"`
		Mailboxes []int64  `json:"mailboxes"`
		APICalls  []int64  `json:"api_calls"`
		Users     []int64  `json:"users"`
	}
	if err := json.Unmarshal(data["series_7d"], &series); err != nil {
		t.Fatalf("series_7d: %v", err)
	}
	if len(series.Days) != 7 {
		t.Fatalf("series_7d.days len=%d, want 7", len(series.Days))
	}
	if len(series.Mailboxes) != 7 || len(series.APICalls) != 7 || len(series.Users) != 7 {
		t.Fatalf("series_7d arrays must all be length 7: %+v", series)
	}
	today := startOfDay(time.Now())
	if got, want := series.Days[0], today.AddDate(0, 0, -6).Format("2006-01-02"); got != want {
		t.Fatalf("series_7d.days[0] = %s, want %s", got, want)
	}
	if got, want := series.Days[6], today.Format("2006-01-02"); got != want {
		t.Fatalf("series_7d.days[6] = %s, want %s", got, want)
	}
}
