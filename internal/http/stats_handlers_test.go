package httpapi

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func TestStatsHeldDomainMailboxesIncludesEmptyAndExcludesExpiredAndForfeited(t *testing.T) {
	db := httpTestDB(t)
	user := models.User{Email: "reader@example.test", Role: models.UserRoleUser, Enabled: true, QuotaForfeitMailboxes: 3}
	other := models.User{Email: "owner@example.test", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&other).Error; err != nil {
		t.Fatal(err)
	}
	domain := models.Domain{Domain: "shared.test", OwnerID: &other.ID, Mode: models.DomainModePublic,
		PoolMembership: models.PoolMembershipIn, Active: true, MXVerified: true}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	past, future := time.Now().Add(-time.Hour), time.Now().Add(time.Hour)
	for i, name := range []string{"first", "second", "empty", "temporary", "expired", "other"} {
		box := models.Mailbox{OwnerID: user.ID, DomainID: domain.ID, LocalPart: name, Host: domain.Domain, Email: name + "@" + domain.Domain}
		switch name {
		case "temporary":
			box.ExpiresAt = &future
		case "expired":
			box.ExpiresAt = &past
		case "other":
			box.OwnerID = other.ID
		}
		if err := db.Create(&box).Error; err != nil {
			t.Fatal(err)
		}
		if i < 2 {
			message := models.Message{ID: name, OwnerID: &user.ID, MailboxID: &box.ID, Recipient: box.Email}
			if err := db.Create(&message).Error; err != nil {
				t.Fatal(err)
			}
		}
	}
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/stats", nil)
	c.Set(userContext, &user)
	(&Handler{DB: db}).stats(c)
	if recorder.Code != http.StatusOK {
		t.Fatalf("stats status = %d", recorder.Code)
	}
	assertStatsCounts(t, recorder.Body.Bytes(), map[string]int64{
		"messages": 2, "mailboxes": 2, "public_domains": 0, "held_domain_mailboxes": 4,
	})
}

func TestStatsHeldDomainMailboxesCountFailureIsNotZero(t *testing.T) {
	db := httpTestDB(t)
	if err := db.Callback().Query().Before("gorm:query").Register("test:mailbox-count", func(tx *gorm.DB) {
		if tx.Statement.Table == "mailboxes" {
			tx.AddError(errors.New("mailbox count failed"))
		}
	}); err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/stats", nil)
	c.Set(userContext, &models.User{ID: 1, Role: models.UserRoleUser, Enabled: true})
	(&Handler{DB: db}).stats(c)
	if recorder.Code != http.StatusInternalServerError || strings.Contains(recorder.Body.String(), "mailbox count failed") {
		t.Fatalf("expected redacted stats failure, got %d: %s", recorder.Code, recorder.Body.String())
	}
}

// 回归缺陷 #6：GET /api/stats 的 messages/mailboxes 计数不得把远程（Gmail/Outlook）
// 导入邮件计入首方统计口径，违反 CLAUDE.md「两个邮件平面永不混用」的铁律。
func TestStatsExcludesRemoteMessages(t *testing.T) {
	db := httpTestDB(t)
	user := models.User{Email: "owner@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	ownerID := user.ID
	connectionID := uint(7)
	local := models.Message{ID: "local-message", OwnerID: &ownerID, Recipient: "local@example.test"}
	remote := models.Message{ID: "remote-message", OwnerID: &ownerID, Recipient: "remote@gmail.com", RemoteConnectionID: &connectionID}
	if err := db.Create(&local).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&remote).Error; err != nil {
		t.Fatal(err)
	}

	handler := &Handler{DB: db}
	gin.SetMode(gin.ReleaseMode)
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/stats", nil)
	c.Set(userContext, &user)

	handler.stats(c)

	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var envelope struct {
		Data struct {
			Messages  int64 `json:"messages"`
			Mailboxes int64 `json:"mailboxes"`
		} `json:"data"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	assertStatsCounts(t, recorder.Body.Bytes(), map[string]int64{"held_domain_mailboxes": 0})
	if envelope.Data.Messages != 1 {
		t.Fatalf("messages = %d, want 1 (remote-imported message must be excluded)", envelope.Data.Messages)
	}
	if envelope.Data.Mailboxes != 1 {
		t.Fatalf("mailboxes = %d, want 1 (remote recipient must be excluded)", envelope.Data.Mailboxes)
	}
}

// H6：域名 message_count 只统计第一方消息，remote 导入邮件不得混入。
func TestDomainMessageCountsExcludeRemoteMessages(t *testing.T) {
	db := httpTestDB(t)
	user := models.User{Email: "domain-counts@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	domain := models.Domain{Domain: "example.test", Mode: models.DomainModePublic, OwnerID: &user.ID, Active: true, MXVerified: true}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	ownerID := user.ID
	for i := 0; i < 3; i++ {
		firstParty := models.Message{
			ID: "first-party-" + strconv.Itoa(i), OwnerID: &ownerID,
			Recipient: "user@example.test", RecipientLocal: "user", RecipientDomain: "example.test", RootDomain: "example.test",
			FromAddress: "sender@example.com", Subject: "first party",
		}
		if err := db.Create(&firstParty).Error; err != nil {
			t.Fatal(err)
		}
	}
	connection := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "gmail_imap", Address: "user@example.test", Status: "healthy"}
	if err := db.Create(&connection).Error; err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		remote := models.Message{
			ID: "remote-import-" + strconv.Itoa(i), OwnerID: &ownerID, RemoteConnectionID: &connection.ID,
			Recipient: "user@example.test", RecipientLocal: "user", RecipientDomain: "example.test", RootDomain: "example.test",
			FromAddress: "sender@example.com", Subject: "remote import", ProviderMessageKey: "gmail:key-" + strconv.Itoa(i),
		}
		if err := db.Create(&remote).Error; err != nil {
			t.Fatal(err)
		}
	}

	if got := messageCountsByDomain(db, []models.Domain{domain})["example.test"]; got != 3 {
		t.Fatalf("messageCountsByDomain = %d, want 3 (remote excluded)", got)
	}

	handler := &Handler{DB: db}
	gin.SetMode(gin.ReleaseMode)
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/domains", nil)
	c.Set(userContext, &user)
	handler.listDomains(c)
	if recorder.Code != http.StatusOK {
		t.Fatalf("domains status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	payload := recorder.Body.String()
	if !strings.Contains(payload, `"message_count":3`) {
		t.Fatalf("domains DTO message_count should be 3: %s", payload)
	}
	if strings.Contains(payload, `"message_count":5`) {
		t.Fatalf("domains DTO counted remote messages: %s", payload)
	}
}

func TestAdminStatsSplitFirstPartyAndRemotePlanes(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "admin-planes@example.com", PasswordHash: hash, Role: models.UserRoleAdmin, Enabled: true}
	other := models.User{Email: "other-planes@example.com", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&other).Error; err != nil {
		t.Fatal(err)
	}

	adminDomain := models.Domain{Domain: "admin-planes.test", Mode: models.DomainModePublic, OwnerID: &admin.ID, Active: true, MXVerified: true}
	otherDomain := models.Domain{Domain: "other-planes.test", Mode: models.DomainModePublic, OwnerID: &other.ID, Active: true, MXVerified: true}
	if err := db.Create(&adminDomain).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&otherDomain).Error; err != nil {
		t.Fatal(err)
	}
	adminMailbox := models.Mailbox{OwnerID: admin.ID, Email: "mine@admin-planes.test", LocalPart: "mine", Host: "admin-planes.test", DomainID: adminDomain.ID}
	otherMailbox := models.Mailbox{OwnerID: other.ID, Email: "theirs@other-planes.test", LocalPart: "theirs", Host: "other-planes.test", DomainID: otherDomain.ID}
	if err := db.Create(&adminMailbox).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&otherMailbox).Error; err != nil {
		t.Fatal(err)
	}

	adminMessage := models.Message{
		ID: "admin-plane-message", OwnerID: &admin.ID, MailboxID: &adminMailbox.ID, DomainID: &adminDomain.ID,
		Recipient: adminMailbox.Email, RecipientLocal: adminMailbox.LocalPart, RecipientDomain: adminMailbox.Host, RootDomain: adminMailbox.Host,
		FromAddress: "sender@example.com", Subject: "admin first-party",
	}
	otherMessage := models.Message{
		ID: "other-plane-message", OwnerID: &other.ID, MailboxID: &otherMailbox.ID, DomainID: &otherDomain.ID,
		Recipient: otherMailbox.Email, RecipientLocal: otherMailbox.LocalPart, RecipientDomain: otherMailbox.Host, RootDomain: otherMailbox.Host,
		FromAddress: "sender@example.com", Subject: "other first-party",
	}
	if err := db.Create(&adminMessage).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&otherMessage).Error; err != nil {
		t.Fatal(err)
	}

	adminConn := models.RemoteConnection{OwnerID: admin.ID, ProviderKind: "gmail_imap", Address: "admin@gmail.com", Status: "healthy"}
	otherHealthy := models.RemoteConnection{OwnerID: other.ID, ProviderKind: "microsoft_graph", Address: "other@outlook.com", Status: "healthy"}
	otherDegraded := models.RemoteConnection{OwnerID: other.ID, ProviderKind: "gmail_imap", Address: "other-degraded@gmail.com", Status: "degraded"}
	otherReauth := models.RemoteConnection{OwnerID: other.ID, ProviderKind: "gmail_imap", Address: "other-reauth@gmail.com", Status: "reauthorization_required"}
	otherInitial := models.RemoteConnection{OwnerID: other.ID, ProviderKind: "microsoft_graph", Address: "other-initial@outlook.com", Status: "initial"}
	for _, conn := range []*models.RemoteConnection{&adminConn, &otherHealthy, &otherDegraded, &otherReauth, &otherInitial} {
		if err := db.Create(conn).Error; err != nil {
			t.Fatal(err)
		}
	}

	adminRemote := models.Message{
		ID: "admin-remote-message", OwnerID: &admin.ID, RemoteConnectionID: &adminConn.ID,
		Recipient: adminConn.Address, RecipientLocal: "admin", RecipientDomain: "gmail.com", RootDomain: "gmail.com",
		FromAddress: "noreply@gmail.com", Subject: "admin remote", ProviderMessageKey: "gmail:admin-1",
	}
	otherRemoteA := models.Message{
		ID: "other-remote-a", OwnerID: &other.ID, RemoteConnectionID: &otherHealthy.ID,
		Recipient: otherHealthy.Address, RecipientLocal: "other", RecipientDomain: "outlook.com", RootDomain: "outlook.com",
		FromAddress: "noreply@outlook.com", Subject: "other remote a", ProviderMessageKey: "graph:other-1",
	}
	otherRemoteB := models.Message{
		ID: "other-remote-b", OwnerID: &other.ID, RemoteConnectionID: &otherDegraded.ID,
		Recipient: otherDegraded.Address, RecipientLocal: "other-degraded", RecipientDomain: "gmail.com", RootDomain: "gmail.com",
		FromAddress: "noreply@gmail.com", Subject: "other remote b", ProviderMessageKey: "gmail:other-2",
	}
	for _, msg := range []models.Message{adminRemote, otherRemoteA, otherRemoteB} {
		if err := db.Create(&msg).Error; err != nil {
			t.Fatal(err)
		}
	}

	router := testRouter(t, db)
	login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email":    admin.Email,
		"password": "password123",
	}, nil)
	if login.Code != http.StatusOK {
		t.Fatalf("admin login = %d: %s", login.Code, login.Body.String())
	}
	headers := sessionHeaders(login)

	regularStats := perform(router, http.MethodGet, "/api/stats", nil, headers)
	if regularStats.Code != http.StatusOK {
		t.Fatalf("admin regular stats = %d: %s", regularStats.Code, regularStats.Body.String())
	}
	assertStatsCounts(t, regularStats.Body.Bytes(), map[string]int64{
		"messages":  1,
		"mailboxes": 1,
		"domains":   1,
	})

	globalStats := perform(router, http.MethodGet, "/api/admin/stats", nil, headers)
	if globalStats.Code != http.StatusOK {
		t.Fatalf("admin global stats = %d: %s", globalStats.Code, globalStats.Body.String())
	}
	assertStatsCounts(t, globalStats.Body.Bytes(), map[string]int64{
		"messages":                                    2,
		"first_party_messages":                        2,
		"remote_messages":                             3,
		"remote_connections":                          5,
		"remote_connections_healthy":                  2,
		"remote_connections_degraded":                 1,
		"remote_connections_reauthorization_required": 1,
		"remote_connections_initial":                  1,
		"mailboxes":                                   2,
		"users":                                       2,
	})

	globalSeries := perform(router, http.MethodGet, "/api/admin/stats/timeseries?days=2", nil, headers)
	if globalSeries.Code != http.StatusOK {
		t.Fatalf("admin global stats timeseries = %d: %s", globalSeries.Code, globalSeries.Body.String())
	}
	assertTimeseriesLastValues(t, globalSeries.Body.Bytes(), 2, 2, 0)

	otherLogin := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email":    other.Email,
		"password": "password123",
	}, nil)
	if otherLogin.Code != http.StatusOK {
		t.Fatalf("user login = %d: %s", otherLogin.Code, otherLogin.Body.String())
	}
	otherHeaders := sessionHeaders(otherLogin)
	userStats := perform(router, http.MethodGet, "/api/stats", nil, otherHeaders)
	if userStats.Code != http.StatusOK {
		t.Fatalf("user stats = %d: %s", userStats.Code, userStats.Body.String())
	}
	assertStatsCounts(t, userStats.Body.Bytes(), map[string]int64{
		"messages":  1,
		"mailboxes": 1,
		"domains":   1,
	})
	userAdmin := perform(router, http.MethodGet, "/api/admin/stats", nil, otherHeaders)
	if userAdmin.Code != http.StatusNotFound {
		t.Fatalf("regular user admin stats = %d, want 404: %s", userAdmin.Code, userAdmin.Body.String())
	}
}

func TestAdminStatsSeparatesPublicMailboxMessages(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "admin-public-plane@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, Enabled: true}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	owner := models.User{Email: "owner-public-plane@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	domain := models.Domain{Domain: "admin-public-plane.test", Mode: models.DomainModePublic, OwnerID: &owner.ID, Active: true, MXVerified: true}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	mailbox := models.Mailbox{OwnerID: owner.ID, Email: "box@admin-public-plane.test", LocalPart: "box", Host: "admin-public-plane.test", DomainID: domain.ID}
	if err := db.Create(&mailbox).Error; err != nil {
		t.Fatal(err)
	}
	firstParty := models.Message{
		ID: "admin-public-first-party", OwnerID: &owner.ID, MailboxID: &mailbox.ID, DomainID: &domain.ID,
		Recipient: mailbox.Email, RecipientLocal: mailbox.LocalPart, RecipientDomain: mailbox.Host, RootDomain: mailbox.Host,
		FromAddress: "sender@example.com", Subject: "first party",
	}
	if err := db.Create(&firstParty).Error; err != nil {
		t.Fatal(err)
	}
	connection := models.RemoteConnection{OwnerID: owner.ID, ProviderKind: "gmail_imap", Address: "remote@gmail.com", Status: "healthy"}
	if err := db.Create(&connection).Error; err != nil {
		t.Fatal(err)
	}
	remote := models.Message{
		ID: "admin-public-remote", OwnerID: &owner.ID, RemoteConnectionID: &connection.ID,
		Recipient: connection.Address, RecipientLocal: "remote", RecipientDomain: "gmail.com", RootDomain: "gmail.com",
		FromAddress: "noreply@gmail.com", Subject: "remote import", ProviderMessageKey: "gmail:admin-public-1",
	}
	if err := db.Create(&remote).Error; err != nil {
		t.Fatal(err)
	}
	publicBox := models.PublicMailbox{
		OwnerID: owner.ID, SourceID: models.PublicSourceGuerrilla, Address: "temp@guerrillamail.com",
		CredentialOrigin: models.PublicCredentialOriginNone,
	}
	if err := db.Create(&publicBox).Error; err != nil {
		t.Fatal(err)
	}
	publicMsg := models.Message{
		ID: "admin-public-plane", OwnerID: &owner.ID, PublicMailboxID: &publicBox.ID,
		Recipient: publicBox.Address, RecipientLocal: "temp", RecipientDomain: "guerrillamail.com", RootDomain: "guerrillamail.com",
		FromAddress: "noreply@example.com", Subject: "public fetch",
	}
	if err := db.Create(&publicMsg).Error; err != nil {
		t.Fatal(err)
	}

	router := testRouter(t, db)
	login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email":    admin.Email,
		"password": "password123",
	}, nil)
	if login.Code != http.StatusOK {
		t.Fatalf("admin login = %d: %s", login.Code, login.Body.String())
	}
	headers := sessionHeaders(login)
	globalStats := perform(router, http.MethodGet, "/api/admin/stats", nil, headers)
	if globalStats.Code != http.StatusOK {
		t.Fatalf("admin global stats = %d: %s", globalStats.Code, globalStats.Body.String())
	}
	assertStatsCounts(t, globalStats.Body.Bytes(), map[string]int64{
		"messages":             1,
		"first_party_messages": 1,
		"remote_messages":      1,
		"public_messages":      1,
	})
}

func TestStatsTimeseriesDateRangeAndValidation(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "series-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, Enabled: true}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	user := models.User{Email: "series-user@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}

	today := startOfDay(time.Now())
	dayBefore := today.AddDate(0, 0, -4)
	dayOne := today.AddDate(0, 0, -3)
	dayTwo := today.AddDate(0, 0, -2)
	dayThree := today.AddDate(0, 0, -1)

	d0 := models.Domain{Domain: "before.test", Mode: models.DomainModePrivate, OwnerID: &user.ID, Active: true, MXVerified: true, CreatedAt: dayBefore.Add(2 * time.Hour)}
	d1 := models.Domain{Domain: "dayone.test", Mode: models.DomainModePrivate, OwnerID: &user.ID, Active: true, MXVerified: true, CreatedAt: dayOne.Add(3 * time.Hour)}
	d3 := models.Domain{Domain: "daythree.test", Mode: models.DomainModePrivate, OwnerID: &user.ID, Active: true, MXVerified: true, CreatedAt: dayThree.Add(4 * time.Hour)}
	for _, dom := range []*models.Domain{&d0, &d1, &d3} {
		if err := db.Create(dom).Error; err != nil {
			t.Fatal(err)
		}
	}

	ownerID := user.ID
	msgs := []models.Message{
		{ID: "ts-msg-1", OwnerID: &ownerID, Recipient: "a@dayone.test", CreatedAt: dayOne.Add(time.Hour)},
		{ID: "ts-msg-2", OwnerID: &ownerID, Recipient: "b@dayone.test", CreatedAt: dayOne.Add(2 * time.Hour)},
		{ID: "ts-msg-3", OwnerID: &ownerID, Recipient: "c@daythree.test", CreatedAt: dayThree.Add(5 * time.Hour)},
	}
	for _, msg := range msgs {
		if err := db.Create(&msg).Error; err != nil {
			t.Fatal(err)
		}
	}

	usage := models.APIUsageLog{UserID: &ownerID, Path: "/api/emails", Method: "GET", IP: "127.0.0.1", UserAgent: "test-agent", CreatedAt: dayTwo.Add(6 * time.Hour)}
	if err := db.Create(&usage).Error; err != nil {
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
	headers := sessionHeaders(login)

	type seriesPayload struct {
		Data struct {
			Days     []string `json:"days"`
			Messages []int64  `json:"messages"`
			Domains  []int64  `json:"domains"`
			APICalls []int64  `json:"api_calls"`
		} `json:"data"`
	}

	// 1. start + end 精确多日区间
	startStr := dayOne.Format("2006-01-02")
	endStr := dayThree.Format("2006-01-02")
	resp := perform(router, http.MethodGet, "/api/stats/timeseries?start="+startStr+"&end="+endStr, nil, headers)
	if resp.Code != http.StatusOK {
		t.Fatalf("range status = %d: %s", resp.Code, resp.Body.String())
	}
	var parsed seriesPayload
	if err := json.Unmarshal(resp.Body.Bytes(), &parsed); err != nil {
		t.Fatal(err)
	}
	wantDays := []string{startStr, dayTwo.Format("2006-01-02"), endStr}
	if len(parsed.Data.Days) != 3 || parsed.Data.Days[0] != wantDays[0] || parsed.Data.Days[1] != wantDays[1] || parsed.Data.Days[2] != wantDays[2] {
		t.Fatalf("days = %v, want %v", parsed.Data.Days, wantDays)
	}
	if parsed.Data.Messages[0] != 2 || parsed.Data.Messages[1] != 0 || parsed.Data.Messages[2] != 1 {
		t.Fatalf("messages = %v, want [2 0 1]", parsed.Data.Messages)
	}
	if parsed.Data.Domains[0] != 2 || parsed.Data.Domains[1] != 2 || parsed.Data.Domains[2] != 3 {
		t.Fatalf("domains = %v, want [2 2 3]", parsed.Data.Domains)
	}
	if parsed.Data.APICalls[0] != 0 || parsed.Data.APICalls[1] != 1 || parsed.Data.APICalls[2] != 0 {
		t.Fatalf("api_calls = %v, want [0 1 0]", parsed.Data.APICalls)
	}

	// 2. 单日区间
	single := perform(router, http.MethodGet, "/api/stats/timeseries?start="+startStr+"&end="+startStr, nil, headers)
	if single.Code != http.StatusOK {
		t.Fatalf("single day status = %d: %s", single.Code, single.Body.String())
	}
	var singleParsed seriesPayload
	if err := json.Unmarshal(single.Body.Bytes(), &singleParsed); err != nil {
		t.Fatal(err)
	}
	if len(singleParsed.Data.Days) != 1 || singleParsed.Data.Days[0] != startStr || singleParsed.Data.Messages[0] != 2 {
		t.Fatalf("single day = %+v", singleParsed.Data)
	}

	// 3. start > end 返回 400
	reversed := perform(router, http.MethodGet, "/api/stats/timeseries?start="+endStr+"&end="+startStr, nil, headers)
	if reversed.Code != http.StatusBadRequest {
		t.Fatalf("start > end status = %d, want 400: %s", reversed.Code, reversed.Body.String())
	}

	// 4. 非法日期格式与超长区间返回 400（直接调 handler 避免测试限流误伤）
	directHandler := &Handler{DB: db}
	for _, query := range []string{"start=2026-99-99&end=" + endStr, "start=" + startStr + "&end=bad-date", "start=2024-01-01&end=2026-01-01"} {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodGet, "/api/stats/timeseries?"+query, nil)
		c.Set(userContext, &user)
		directHandler.statsTimeseries(c)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("query %q status = %d, want 400: %s", query, rec.Code, rec.Body.String())
		}
	}

	// 4b. 仅传 start（省略 end 默认今天）与仅传 end（省略 start 默认回推 30 天）
	onlyStartRec := httptest.NewRecorder()
	cStart, _ := gin.CreateTestContext(onlyStartRec)
	cStart.Request = httptest.NewRequest(http.MethodGet, "/api/stats/timeseries?start="+dayThree.Format("2006-01-02"), nil)
	cStart.Set(userContext, &user)
	directHandler.statsTimeseries(cStart)
	if onlyStartRec.Code != http.StatusOK {
		t.Fatalf("only start status = %d: %s", onlyStartRec.Code, onlyStartRec.Body.String())
	}
	var onlyStartParsed seriesPayload
	if err := json.Unmarshal(onlyStartRec.Body.Bytes(), &onlyStartParsed); err != nil {
		t.Fatal(err)
	}
	if len(onlyStartParsed.Data.Days) != 2 || onlyStartParsed.Data.Days[0] != dayThree.Format("2006-01-02") || onlyStartParsed.Data.Days[1] != today.Format("2006-01-02") {
		t.Fatalf("only start days = %v, want 2 days ending today", onlyStartParsed.Data.Days)
	}

	onlyEndRec := httptest.NewRecorder()
	cEnd, _ := gin.CreateTestContext(onlyEndRec)
	cEnd.Request = httptest.NewRequest(http.MethodGet, "/api/stats/timeseries?end="+endStr, nil)
	cEnd.Set(userContext, &user)
	directHandler.statsTimeseries(cEnd)
	if onlyEndRec.Code != http.StatusOK {
		t.Fatalf("only end status = %d: %s", onlyEndRec.Code, onlyEndRec.Body.String())
	}
	var onlyEndParsed seriesPayload
	if err := json.Unmarshal(onlyEndRec.Body.Bytes(), &onlyEndParsed); err != nil {
		t.Fatal(err)
	}
	if len(onlyEndParsed.Data.Days) != 30 || onlyEndParsed.Data.Days[29] != endStr {
		t.Fatalf("only end days len=%d last=%s, want 30 ending %s", len(onlyEndParsed.Data.Days), onlyEndParsed.Data.Days[len(onlyEndParsed.Data.Days)-1], endStr)
	}

	// 5. 向下兼容 days 参数
	legacy := perform(router, http.MethodGet, "/api/stats/timeseries?days=5", nil, headers)
	if legacy.Code != http.StatusOK {
		t.Fatalf("legacy days status = %d: %s", legacy.Code, legacy.Body.String())
	}
	var legacyParsed seriesPayload
	if err := json.Unmarshal(legacy.Body.Bytes(), &legacyParsed); err != nil {
		t.Fatal(err)
	}
	if len(legacyParsed.Data.Days) != 5 || legacyParsed.Data.Days[4] != today.Format("2006-01-02") {
		t.Fatalf("legacy days = %v, want 5 days ending %s", legacyParsed.Data.Days, today.Format("2006-01-02"))
	}
}

func TestAdminStatsTimeseriesDateRangeAndValidation(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	today := startOfDay(time.Now())
	dayA := today.AddDate(0, 0, -5)
	dayB := today.AddDate(0, 0, -4)
	dayC := today.AddDate(0, 0, -3)

	admin := models.User{Email: "admin-ts@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, Enabled: true, CreatedAt: dayA.Add(time.Hour)}
	member := models.User{Email: "member-ts@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true, CreatedAt: dayC.Add(time.Hour)}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&member).Error; err != nil {
		t.Fatal(err)
	}

	dom := models.Domain{Domain: "admin-ts.test", Mode: models.DomainModePublic, OwnerID: &admin.ID, Active: true, MXVerified: true, CreatedAt: dayB.Add(2 * time.Hour)}
	if err := db.Create(&dom).Error; err != nil {
		t.Fatal(err)
	}
	box := models.Mailbox{OwnerID: member.ID, DomainID: dom.ID, LocalPart: "ops", Host: dom.Domain, Email: "ops@" + dom.Domain, CreatedAt: dayB.Add(3 * time.Hour)}
	if err := db.Create(&box).Error; err != nil {
		t.Fatal(err)
	}
	msg := models.Message{
		ID: "admin-ts-msg-1", OwnerID: &member.ID, MailboxID: &box.ID, DomainID: &dom.ID,
		Recipient: box.Email, RecipientLocal: box.LocalPart, RecipientDomain: box.Host, RootDomain: box.Host,
		FromAddress: "sender@example.com", Subject: "range test", CreatedAt: dayC.Add(4 * time.Hour),
	}
	if err := db.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}

	// 构造远程连接与公共代取邮箱邮件，验证按天分平面统计且不污染首方邮件计数
	remoteConn := models.RemoteConnection{OwnerID: member.ID, ProviderKind: "gmail_imap", Address: "range-remote@gmail.com", Status: "healthy"}
	if err := db.Create(&remoteConn).Error; err != nil {
		t.Fatal(err)
	}
	publicBox := models.PublicMailbox{
		OwnerID: member.ID, SourceID: models.PublicSourceGuerrilla, Address: "range-public@guerrillamail.com",
		CredentialOrigin: models.PublicCredentialOriginNone,
	}
	if err := db.Create(&publicBox).Error; err != nil {
		t.Fatal(err)
	}
	dayBeforeWindow := dayA.AddDate(0, 0, -1)
	extraMessages := []models.Message{
		// 区间外记录不得计入自定义窗口
		{
			ID: "admin-ts-remote-before", OwnerID: &member.ID, RemoteConnectionID: &remoteConn.ID,
			Recipient: remoteConn.Address, RecipientLocal: "range-remote", RecipientDomain: "gmail.com", RootDomain: "gmail.com",
			FromAddress: "noreply@gmail.com", Subject: "remote before", ProviderMessageKey: "gmail:ts-before",
			CreatedAt: dayBeforeWindow.Add(2 * time.Hour),
		},
		{
			ID: "admin-ts-remote-a1", OwnerID: &member.ID, RemoteConnectionID: &remoteConn.ID,
			Recipient: remoteConn.Address, RecipientLocal: "range-remote", RecipientDomain: "gmail.com", RootDomain: "gmail.com",
			FromAddress: "noreply@gmail.com", Subject: "remote dayA", ProviderMessageKey: "gmail:ts-a1",
			CreatedAt: dayA.Add(2 * time.Hour),
		},
		{
			ID: "admin-ts-remote-c1", OwnerID: &member.ID, RemoteConnectionID: &remoteConn.ID,
			Recipient: remoteConn.Address, RecipientLocal: "range-remote", RecipientDomain: "gmail.com", RootDomain: "gmail.com",
			FromAddress: "noreply@gmail.com", Subject: "remote dayC-1", ProviderMessageKey: "gmail:ts-c1",
			CreatedAt: dayC.Add(2 * time.Hour),
		},
		{
			ID: "admin-ts-remote-c2", OwnerID: &member.ID, RemoteConnectionID: &remoteConn.ID,
			Recipient: remoteConn.Address, RecipientLocal: "range-remote", RecipientDomain: "gmail.com", RootDomain: "gmail.com",
			FromAddress: "noreply@gmail.com", Subject: "remote dayC-2", ProviderMessageKey: "gmail:ts-c2",
			CreatedAt: dayC.Add(6 * time.Hour),
		},
		{
			ID: "admin-ts-public-b1", OwnerID: &member.ID, PublicMailboxID: &publicBox.ID,
			Recipient: publicBox.Address, RecipientLocal: "range-public", RecipientDomain: "guerrillamail.com", RootDomain: "guerrillamail.com",
			FromAddress: "noreply@example.com", Subject: "public dayB",
			CreatedAt: dayB.Add(5 * time.Hour),
		},
		{
			ID: "admin-ts-public-c1", OwnerID: &member.ID, PublicMailboxID: &publicBox.ID,
			Recipient: publicBox.Address, RecipientLocal: "range-public", RecipientDomain: "guerrillamail.com", RootDomain: "guerrillamail.com",
			FromAddress: "noreply@example.com", Subject: "public dayC",
			CreatedAt: dayC.Add(7 * time.Hour),
		},
	}
	for _, extra := range extraMessages {
		if err := db.Create(&extra).Error; err != nil {
			t.Fatal(err)
		}
	}

	router := testRouter(t, db)
	login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email":    admin.Email,
		"password": "password123",
	}, nil)
	if login.Code != http.StatusOK {
		t.Fatalf("admin login = %d: %s", login.Code, login.Body.String())
	}
	headers := sessionHeaders(login)

	type adminSeriesPayload struct {
		Data struct {
			Days              []string `json:"days"`
			NewMessages       []int64  `json:"new_messages"`
			NewRemoteMessages []int64  `json:"new_remote_messages"`
			NewPublicMessages []int64  `json:"new_public_messages"`
			NewMailboxes      []int64  `json:"new_mailboxes"`
			NewDomains        []int64  `json:"new_domains"`
			NewUsers          []int64  `json:"new_users"`
		} `json:"data"`
	}

	startStr := dayA.Format("2006-01-02")
	endStr := dayC.Format("2006-01-02")
	resp := perform(router, http.MethodGet, "/api/admin/stats/timeseries?start="+startStr+"&end="+endStr, nil, headers)
	if resp.Code != http.StatusOK {
		t.Fatalf("admin range status = %d: %s", resp.Code, resp.Body.String())
	}
	var parsed adminSeriesPayload
	if err := json.Unmarshal(resp.Body.Bytes(), &parsed); err != nil {
		t.Fatal(err)
	}
	if len(parsed.Data.Days) != 3 || parsed.Data.Days[0] != startStr || parsed.Data.Days[2] != endStr {
		t.Fatalf("admin days = %v, want [%s .. %s]", parsed.Data.Days, startStr, endStr)
	}
	if parsed.Data.NewUsers[0] != 1 || parsed.Data.NewUsers[1] != 0 || parsed.Data.NewUsers[2] != 1 {
		t.Fatalf("new_users = %v, want [1 0 1]", parsed.Data.NewUsers)
	}
	if parsed.Data.NewDomains[0] != 0 || parsed.Data.NewDomains[1] != 1 || parsed.Data.NewDomains[2] != 0 {
		t.Fatalf("new_domains = %v, want [0 1 0]", parsed.Data.NewDomains)
	}
	if parsed.Data.NewMailboxes[0] != 0 || parsed.Data.NewMailboxes[1] != 1 || parsed.Data.NewMailboxes[2] != 0 {
		t.Fatalf("new_mailboxes = %v, want [0 1 0]", parsed.Data.NewMailboxes)
	}
	if parsed.Data.NewMessages[0] != 0 || parsed.Data.NewMessages[1] != 0 || parsed.Data.NewMessages[2] != 1 {
		t.Fatalf("new_messages = %v, want [0 0 1]", parsed.Data.NewMessages)
	}
	if len(parsed.Data.NewRemoteMessages) != 3 || parsed.Data.NewRemoteMessages[0] != 1 || parsed.Data.NewRemoteMessages[1] != 0 || parsed.Data.NewRemoteMessages[2] != 2 {
		t.Fatalf("new_remote_messages = %v, want [1 0 2]", parsed.Data.NewRemoteMessages)
	}
	if len(parsed.Data.NewPublicMessages) != 3 || parsed.Data.NewPublicMessages[0] != 0 || parsed.Data.NewPublicMessages[1] != 1 || parsed.Data.NewPublicMessages[2] != 1 {
		t.Fatalf("new_public_messages = %v, want [0 1 1]", parsed.Data.NewPublicMessages)
	}

	// 单日区间
	single := perform(router, http.MethodGet, "/api/admin/stats/timeseries?start="+endStr+"&end="+endStr, nil, headers)
	if single.Code != http.StatusOK {
		t.Fatalf("admin single day status = %d: %s", single.Code, single.Body.String())
	}
	var singleParsed adminSeriesPayload
	if err := json.Unmarshal(single.Body.Bytes(), &singleParsed); err != nil {
		t.Fatal(err)
	}
	if len(singleParsed.Data.Days) != 1 || singleParsed.Data.NewMessages[0] != 1 ||
		len(singleParsed.Data.NewRemoteMessages) != 1 || singleParsed.Data.NewRemoteMessages[0] != 2 ||
		len(singleParsed.Data.NewPublicMessages) != 1 || singleParsed.Data.NewPublicMessages[0] != 1 {
		t.Fatalf("admin single day = %+v", singleParsed.Data)
	}

	// 校验 400（直接调 handler 避免测试限流误伤）
	directHandler := &Handler{DB: db}
	for _, query := range []string{"start=" + endStr + "&end=" + startStr, "start=invalid", "end=2026-02-30", "start=2024-01-01&end=2026-01-01"} {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodGet, "/api/admin/stats/timeseries?"+query, nil)
		c.Set(userContext, &admin)
		directHandler.adminStatsTimeseries(c)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("admin query %q status = %d, want 400: %s", query, rec.Code, rec.Body.String())
		}
	}

	// 兼容旧 days 参数
	legacy := perform(router, http.MethodGet, "/api/admin/stats/timeseries?days=7", nil, headers)
	if legacy.Code != http.StatusOK {
		t.Fatalf("admin legacy days status = %d: %s", legacy.Code, legacy.Body.String())
	}
	var legacyParsed adminSeriesPayload
	if err := json.Unmarshal(legacy.Body.Bytes(), &legacyParsed); err != nil {
		t.Fatal(err)
	}
	if len(legacyParsed.Data.Days) != 7 || len(legacyParsed.Data.NewRemoteMessages) != 7 || len(legacyParsed.Data.NewPublicMessages) != 7 {
		t.Fatalf("admin legacy lens = days:%d remote:%d public:%d, want 7",
			len(legacyParsed.Data.Days), len(legacyParsed.Data.NewRemoteMessages), len(legacyParsed.Data.NewPublicMessages))
	}
}

func TestListRecentEmailsFirstPartyScope(t *testing.T) {
	db := httpTestDB(t)
	hash, err := auth.HashSecret("password123")
	if err != nil {
		t.Fatal(err)
	}
	admin := models.User{Email: "recent-admin@example.test", PasswordHash: hash, Role: models.UserRoleAdmin, Enabled: true}
	owner := models.User{Email: "recent-owner@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true}
	other := models.User{Email: "recent-other@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&other).Error; err != nil {
		t.Fatal(err)
	}
	ownerID := owner.ID
	otherID := other.ID
	remoteConnID := uint(99)
	publicBoxID := uint(88)
	now := time.Now().UTC()

	fixtures := []models.Message{
		{ID: "rec-1", OwnerID: &ownerID, Recipient: "a@own.test", FromAddress: "noreply@github.com", Subject: "Older first-party", TextContent: "Your code is 111222", CreatedAt: now.Add(-10 * time.Minute)},
		{ID: "rec-2", OwnerID: &ownerID, Recipient: "b@own.test", FromAddress: "security@linear.app", Subject: "Newest first-party", TextContent: "Verification code: 654321", CreatedAt: now.Add(-1 * time.Minute)},
		{ID: "rec-remote", OwnerID: &ownerID, RemoteConnectionID: &remoteConnID, Recipient: "me@outlook.com", FromAddress: "x@outlook.com", Subject: "Remote must be excluded", CreatedAt: now},
		{ID: "rec-public", OwnerID: &ownerID, PublicMailboxID: &publicBoxID, Recipient: "tmp@guerrilla.test", FromAddress: "x@guerrilla.test", Subject: "Public must be excluded", CreatedAt: now},
		{ID: "rec-other", OwnerID: &otherID, Recipient: "x@other.test", FromAddress: "x@other.test", Subject: "Other user excluded", CreatedAt: now},
	}
	for _, msg := range fixtures {
		if err := db.Create(&msg).Error; err != nil {
			t.Fatal(err)
		}
	}

	router := testRouter(t, db)
	unauth := perform(router, http.MethodGet, "/api/emails/recent", nil, nil)
	if unauth.Code != http.StatusUnauthorized {
		t.Fatalf("unauth status = %d, want 401", unauth.Code)
	}

	login := perform(router, http.MethodPost, "/api/auth/login", map[string]any{
		"email":    owner.Email,
		"password": "password123",
	}, nil)
	if login.Code != http.StatusOK {
		t.Fatalf("login = %d: %s", login.Code, login.Body.String())
	}
	headers := sessionHeaders(login)

	resp := perform(router, http.MethodGet, "/api/emails/recent?limit=5", nil, headers)
	if resp.Code != http.StatusOK {
		t.Fatalf("recent status = %d: %s", resp.Code, resp.Body.String())
	}
	var payload struct {
		Data struct {
			Items []struct {
				ID               string `json:"id"`
				Recipient        string `json:"recipient"`
				Subject          string `json:"subject"`
				VerificationCode string `json:"verification_code"`
			} `json:"items"`
			Total int64 `json:"total"`
		} `json:"data"`
	}
	if err := json.Unmarshal(resp.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Data.Total != 2 || len(payload.Data.Items) != 2 {
		t.Fatalf("got total=%d items=%+v, want 2 first-party items", payload.Data.Total, payload.Data.Items)
	}
	if payload.Data.Items[0].ID != "rec-2" || payload.Data.Items[0].VerificationCode != "654321" {
		t.Fatalf("first item = %+v, want rec-2 newest first with code 654321", payload.Data.Items[0])
	}
	if payload.Data.Items[1].ID != "rec-1" {
		t.Fatalf("second item = %+v, want rec-1", payload.Data.Items[1])
	}
}
