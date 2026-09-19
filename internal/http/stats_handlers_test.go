package httpapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"jovemail/internal/auth"
	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
)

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
	if envelope.Data.Messages != 1 {
		t.Fatalf("messages = %d, want 1 (remote-imported message must be excluded)", envelope.Data.Messages)
	}
	if envelope.Data.Mailboxes != 1 {
		t.Fatalf("mailboxes = %d, want 1 (remote recipient must be excluded)", envelope.Data.Mailboxes)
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
	if userAdmin.Code != http.StatusForbidden {
		t.Fatalf("regular user admin stats = %d, want 403: %s", userAdmin.Code, userAdmin.Body.String())
	}
}
