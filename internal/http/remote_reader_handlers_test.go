package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	jovedb "jovemail/internal/db"
	"jovemail/internal/models"
	"jovemail/internal/remotesync"

	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func newRemoteHandlerTest(t *testing.T) (*Handler, *models.User, *models.User) {
	t.Helper()
	db, err := gorm.Open(sqlite.Open("file:"+t.Name()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := sqlDB.Close(); err != nil {
			t.Error(err)
		}
	})
	if err := db.AutoMigrate(
		&models.User{},
		&models.RemotePool{},
		&models.RemoteConnection{},
		&models.RemotePoolAssignment{},
		&models.RemoteAlias{},
		&models.Message{},
		&models.MessageAttachment{},
		&models.ExtractionResult{},
		&models.ShareLink{},
		&models.ShareLinkAccessLog{},
		&models.RemoteLiveMailClaim{},
		&models.RemoteMessageTombstone{},
		&models.AuditLog{},
		// quota 包 fail-closed：配额解析依赖的表必须存在。
		&models.Plan{},
		&models.PlanBenefitVersion{},
		&models.CDKIssueSpec{},
		&models.RootAssignment{},
		&models.MembershipGrant{},
		&models.MembershipSchedule{},
		&models.MembershipRevocation{},
		&models.UserQuotaOverride{},
		&models.SystemQuotaSettings{},
	); err != nil {
		t.Fatal(err)
	}
	// 与 httpTestDB / 生产 schema 对齐：唯一索引必须经 post-ensurer 安装。
	if err := jovedb.EnsureRemoteSafetySchema(db); err != nil {
		t.Fatal(err)
	}
	if err := jovedb.EnsureRemotePoolSchema(db); err != nil {
		t.Fatal(err)
	}
	first := &models.User{Email: "first@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	second := &models.User{Email: "second@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(first).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(second).Error; err != nil {
		t.Fatal(err)
	}
	return &Handler{Config: config.Config{DevMode: true}, DB: db, ExportTokens: auth.NewExportTokenStore()}, first, second
}

func remoteContext(method, path string, body []byte, user *models.User) (*gin.Context, *httptest.ResponseRecorder) {
	gin.SetMode(gin.ReleaseMode)
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequestWithContext(context.Background(), method, path, bytes.NewReader(body))
	c.Request.Header.Set("Content-Type", "application/json")
	c.Set(userContext, user)
	return c, recorder
}

func seedAssignedPoolConnection(t *testing.T, h *Handler, inventoryOwner, assignee *models.User, conn models.RemoteConnection, generation uint) (models.RemoteConnection, models.RemotePoolAssignment) {
	t.Helper()
	family := models.RemoteProviderFamily(conn.ProviderKind)
	if family == "" {
		family = models.RemoteFamilyGmail
	}
	pool := models.RemotePool{Family: family, Name: "pool-" + t.Name(), Enabled: true}
	if err := h.DB.Create(&pool).Error; err != nil {
		t.Fatal(err)
	}
	if generation == 0 {
		generation = 1
	}
	conn.OwnerID = inventoryOwner.ID
	conn.AccessMode = models.RemoteAccessModePool
	conn.PoolID = &pool.ID
	conn.InventoryStatus = models.RemotePoolInventoryAssigned
	conn.AccessGeneration = generation
	if err := h.DB.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	end := time.Now().Add(time.Hour)
	assignment := models.RemotePoolAssignment{
		ExpiresAt:          &end,
		PoolID:             pool.ID,
		RemoteConnectionID: conn.ID,
		UserID:             assignee.ID,
		Status:             models.RemoteAssignmentStatusActive,
		Generation:         generation,
		AssignedAt:         time.Now(),
	}
	if err := h.DB.Create(&assignment).Error; err != nil {
		t.Fatal(err)
	}
	return conn, assignment
}

func TestPoolAssigneeConnectionListIncludesLeaseExpiry(t *testing.T) {
	handler, inventoryOwner, assignee := newRemoteHandlerTest(t)
	conn, assignment := seedAssignedPoolConnection(t, handler, inventoryOwner, assignee, models.RemoteConnection{
		ProviderKind: "microsoft_graph",
		Address:      "leased@outlook.com",
		SecretKind:   "oauth_refresh",
		SecretCipher: "enc:refresh-secret",
		ClientID:     "client",
	}, 1)
	expires := time.Now().UTC().Add(3 * time.Hour).Truncate(time.Second)
	if err := handler.DB.Model(&assignment).Update("expires_at", expires).Error; err != nil {
		t.Fatal(err)
	}

	context, recorder := remoteContext(http.MethodGet, "/?family=outlook", nil, assignee)
	handler.listRemoteConnections(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	body := recorder.Body.String()
	if strings.Contains(body, "enc:refresh-secret") || strings.Contains(body, `"owner_id"`) {
		t.Fatalf("pool list leaked owner/secret: %s", body)
	}
	var envelope struct {
		Data []remoteConnectionDTO `json:"data"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	if len(envelope.Data) != 1 {
		t.Fatalf("got %d connections, body=%s", len(envelope.Data), body)
	}
	item := envelope.Data[0]
	if item.ID != conn.ID {
		t.Fatalf("id=%d want %d", item.ID, conn.ID)
	}
	if item.ExpiresAt == nil {
		t.Fatalf("expires_at missing: %s", body)
	}
	if item.ExpiresAt.Unix() != expires.Unix() {
		t.Fatalf("expires_at=%v want %v", item.ExpiresAt, expires)
	}
}

func TestPoolConnectionListRechecksLeaseAfterLookup(t *testing.T) {
	for _, scenario := range []string{"returned", "other user", "new generation"} {
		t.Run(scenario, func(t *testing.T) {
			h, owner, user := newRemoteHandlerTest(t)
			_, original := seedAssignedPoolConnection(t, h, owner, user, models.RemoteConnection{
				ProviderKind: "microsoft_graph", Address: "rented@example.test",
			}, 1)
			mine := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "microsoft_graph", Address: "own@example.test"}
			if err := h.DB.Create(&mine).Error; err != nil {
				t.Fatal(err)
			}
			// 模拟读取连接与补取租约之间发生归还或交接。
			read := false
			if err := h.DB.Callback().Query().After("gorm:query").Register("test:lease_change", func(tx *gorm.DB) {
				rows, ok := tx.Statement.Dest.(*[]models.RemotePoolAssignment)
				if !ok || len(*rows) != 1 {
					return
				}
				read = true
				switch scenario {
				case "returned":
					*rows = nil
				case "other user":
					(*rows)[0].UserID = owner.ID
				case "new generation":
					(*rows)[0].Generation++
				}
			}); err != nil {
				t.Fatal(err)
			}
			ctx, recorder := remoteContext(http.MethodGet, "/?family=outlook", nil, user)
			h.listRemoteConnections(ctx)
			var result testEnvelope[[]remoteConnectionDTO]
			if err := json.Unmarshal(recorder.Body.Bytes(), &result); err != nil || recorder.Code != http.StatusOK || !read {
				t.Fatalf("list connections: status=%d read=%v err=%v", recorder.Code, read, err)
			}
			if len(result.Data) != 1 || result.Data[0].ID != mine.ID || result.Data[0].ExpiresAt != nil {
				t.Errorf("only self-bound connection should remain, got %d rows", len(result.Data))
			}

			read = false
			ctx, recorder = remoteContext(http.MethodGet, "/api/remote-mail/accounts?family=outlook", nil, nil)
			ctx.Set(apiKeyUserContext, user)
			ctx.Set(apiKeyContext, &models.APIKey{OwnerID: &user.ID, Scope: models.APIKeyScope{
				ConnectionIDs: []uint{mine.ID}, AssignmentIDs: []uint{original.ID},
			}})
			h.listRemoteMailAccounts(ctx)
			var accounts testEnvelope[struct {
				Accounts []remoteConnectionDTO `json:"accounts"`
				Total    int                   `json:"total"`
			}]
			if err := json.Unmarshal(recorder.Body.Bytes(), &accounts); err != nil || recorder.Code != http.StatusOK || !read {
				t.Fatalf("list delegated accounts: status=%d read=%v err=%v", recorder.Code, read, err)
			}
			if accounts.Data.Total != 1 || len(accounts.Data.Accounts) != 1 || accounts.Data.Accounts[0].ID != mine.ID {
				t.Errorf("unexpected delegated accounts: total=%d rows=%d", accounts.Data.Total, len(accounts.Data.Accounts))
			}
		})
	}
}

func TestRemoteReaderRejectsWrongConnectionMessage(t *testing.T) {
	// Given: one owner's two connections and a message attached to only the first.
	handler, user, _ := newRemoteHandlerTest(t)
	first := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "gmail_imap", Address: "first@gmail.com"}
	second := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "gmail_imap", Address: "second@gmail.com"}
	if err := handler.DB.Create(&first).Error; err != nil {
		t.Fatal(err)
	}
	if err := handler.DB.Create(&second).Error; err != nil {
		t.Fatal(err)
	}
	ownerID := user.ID
	message := models.Message{ID: "remote-message", OwnerID: &ownerID, RemoteConnectionID: &first.ID, Recipient: first.Address, RecipientLocal: "first", RecipientDomain: "gmail.com", RootDomain: "gmail.com", FromAddress: "sender@example.test", Subject: "subject"}
	if err := handler.DB.Create(&message).Error; err != nil {
		t.Fatal(err)
	}

	// When: the owner asks for it through the other connection.
	context, recorder := remoteContext(http.MethodGet, "/?family=gmail", nil, user)
	context.Params = gin.Params{{Key: "id", Value: "2"}, {Key: "message_id", Value: message.ID}}
	context.Params[0].Value = "" + strconv.FormatUint(uint64(second.ID), 10)
	handler.getRemoteMessage(context)

	// Then: the FK guard denies access.
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("status = %d", recorder.Code)
	}
}

func TestRemoteConnectionFamilyResponsesAndCreateGuard(t *testing.T) {
	// Given: one Gmail and one Outlook connection for the same user.
	handler, user, _ := newRemoteHandlerTest(t)
	connections := []models.RemoteConnection{
		{OwnerID: user.ID, ProviderKind: "gmail_imap", Address: "gmail@example.test", SecretCipher: "never-return-this"},
		{OwnerID: user.ID, ProviderKind: "microsoft_graph", Address: "outlook@example.test", SecretCipher: "never-return-this-either"},
	}
	if err := handler.DB.Create(&connections).Error; err != nil {
		t.Fatal(err)
	}

	// When: the Gmail family list is requested.
	context, recorder := remoteContext(http.MethodGet, "/?family=gmail", nil, user)
	handler.listRemoteConnections(context)

	// Then: it returns only Gmail records and omits credentials.
	body := recorder.Body.String()
	if recorder.Code != http.StatusOK || !strings.Contains(body, "gmail_imap") || strings.Contains(body, "microsoft_graph") || strings.Contains(body, "never-return-this") {
		t.Fatalf("list status/body = %d %s", recorder.Code, body)
	}

	// When: a Gmail family create request supplies an Outlook provider kind.
	context, recorder = remoteContext(http.MethodPost, "/?family=gmail", []byte(`{"provider_kind":"microsoft_graph","address":"new@example.test","secret":"refresh"}`), user)
	handler.createRemoteConnection(context)

	// Then: the family mismatch is rejected.
	if recorder.Code != http.StatusBadRequest || !strings.Contains(recorder.Body.String(), "does not belong") {
		t.Fatalf("create status/body = %d %s", recorder.Code, recorder.Body.String())
	}
}

func TestReplaceRemoteAliasesRejectsExistingAlias(t *testing.T) {
	// Given: two connections and an alias owned by the first connection.
	handler, user, _ := newRemoteHandlerTest(t)
	first := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "gmail_imap", Address: "first@example.test"}
	second := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "gmail_imap", Address: "second@example.test"}
	if err := handler.DB.Create(&first).Error; err != nil {
		t.Fatal(err)
	}
	if err := handler.DB.Create(&second).Error; err != nil {
		t.Fatal(err)
	}
	if err := handler.DB.Create(&models.RemoteAlias{OwnerID: user.ID, RemoteConnectionID: first.ID, NormalizedAddress: "duplicate@example.test"}).Error; err != nil {
		t.Fatal(err)
	}

	// When: the second connection attempts to replace aliases with that value.
	context, recorder := remoteContext(http.MethodPut, "/?family=gmail", []byte(`{"aliases":["duplicate@example.test"]}`), user)
	context.Params = gin.Params{{Key: "id", Value: strconv.FormatUint(uint64(second.ID), 10)}}
	handler.replaceRemoteAliases(context)

	// Then: the unique alias contract remains observable as conflict.
	if recorder.Code != http.StatusConflict || !strings.Contains(recorder.Body.String(), "alias conflicts") {
		t.Fatalf("status/body = %d %s", recorder.Code, recorder.Body.String())
	}
}

func TestReplaceRemoteAliasesAllowsSameAliasAcrossOwners(t *testing.T) {
	// Given: owner A already uses an alias that owner B wants to claim.
	handler, firstUser, secondUser := newRemoteHandlerTest(t)
	firstConn := models.RemoteConnection{OwnerID: firstUser.ID, ProviderKind: "gmail_imap", Address: "owner-a@example.test"}
	secondConn := models.RemoteConnection{OwnerID: secondUser.ID, ProviderKind: "gmail_imap", Address: "owner-b@example.test"}
	if err := handler.DB.Create(&firstConn).Error; err != nil {
		t.Fatal(err)
	}
	if err := handler.DB.Create(&secondConn).Error; err != nil {
		t.Fatal(err)
	}
	if err := handler.DB.Create(&models.RemoteAlias{OwnerID: firstUser.ID, RemoteConnectionID: firstConn.ID, NormalizedAddress: "shared-alias@example.test"}).Error; err != nil {
		t.Fatal(err)
	}

	// When: owner B replaces aliases with the same normalized address.
	context, recorder := remoteContext(http.MethodPut, "/?family=gmail", []byte(`{"aliases":["shared-alias@example.test"]}`), secondUser)
	context.Params = gin.Params{{Key: "id", Value: strconv.FormatUint(uint64(secondConn.ID), 10)}}
	handler.replaceRemoteAliases(context)

	// Then: cross-owner reuse succeeds under owner-scoped uniqueness.
	if recorder.Code != http.StatusCreated {
		t.Fatalf("status/body = %d %s", recorder.Code, recorder.Body.String())
	}
	var count int64
	if err := handler.DB.Model(&models.RemoteAlias{}).Where("normalized_address = ?", "shared-alias@example.test").Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 2 {
		t.Fatalf("alias rows = %d, want 2 (one per owner)", count)
	}
}

func TestReplaceRemoteAliasesRejectsPrimaryAddressOfSameOwner(t *testing.T) {
	// Given: two same-owner connections; second tries to alias the first primary.
	handler, user, _ := newRemoteHandlerTest(t)
	first := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "gmail_imap", Address: "primary-a@example.test"}
	second := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "gmail_imap", Address: "primary-b@example.test"}
	if err := handler.DB.Create(&first).Error; err != nil {
		t.Fatal(err)
	}
	if err := handler.DB.Create(&second).Error; err != nil {
		t.Fatal(err)
	}

	// When: second connection claims the first primary as alias.
	context, recorder := remoteContext(http.MethodPut, "/?family=gmail", []byte(`{"aliases":["primary-a@example.test"]}`), user)
	context.Params = gin.Params{{Key: "id", Value: strconv.FormatUint(uint64(second.ID), 10)}}
	handler.replaceRemoteAliases(context)

	// Then: same-owner primary conflict stays 409.
	if recorder.Code != http.StatusConflict || !strings.Contains(recorder.Body.String(), "alias conflicts") {
		t.Fatalf("status/body = %d %s", recorder.Code, recorder.Body.String())
	}
}

func TestListRemoteLiveMessagesSanitizesProviderErrors(t *testing.T) {
	// Given: an owned Outlook connection and a runner that fails with sensitive provider text.
	handler, user, _ := newRemoteHandlerTest(t)
	conn := models.RemoteConnection{
		OwnerID:      user.ID,
		ProviderKind: "microsoft_graph",
		Address:      "user@outlook.com",
		Status:       "healthy",
		// openSecret without Cipher returns the payload as-is (non-v1 plaintext).
		SecretCipher: "refresh-plain",
		SecretKind:   "oauth_refresh",
		ClientID:     "client-id",
	}
	if err := handler.DB.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}

	rawProviderErr := fmt.Errorf(
		"graph list failed: Authorization: bearer abc.def.ghi token=supersecret https://graph.microsoft.com/v1.0/me/messages",
	)
	handler.remoteSyncRunnerHook = func(runner *remotesync.Runner) {
		runner.GraphTokenFunc = func(ctx context.Context, clientID, refreshToken, scope string) (remotesync.TokenRefreshResult, error) {
			return remotesync.TokenRefreshResult{}, rawProviderErr
		}
	}

	// When: live messages are requested for that connection.
	context, recorder := remoteContext(http.MethodGet, "/?family=outlook&folder=inbox&top=10", nil, user)
	context.Params = gin.Params{{Key: "id", Value: strconv.FormatUint(uint64(conn.ID), 10)}}
	handler.listRemoteLiveMessages(context)

	// Then: status stays BadRequest and the body only exposes the public sanitizer message.
	body := recorder.Body.String()
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("status = %d body=%s", recorder.Code, body)
	}
	wantPublic := remotesync.PublicErrorMessage(rawProviderErr)
	if wantPublic == "" {
		t.Fatal("sanitizer returned empty public message")
	}
	if !strings.Contains(body, wantPublic) {
		t.Fatalf("expected public message %q in body %s", wantPublic, body)
	}
	for _, leak := range []string{"bearer", "abc.def.ghi", "supersecret", "https://graph.microsoft.com", "token=supersecret"} {
		if strings.Contains(strings.ToLower(body), strings.ToLower(leak)) {
			t.Fatalf("response leaked provider fragment %q: %s", leak, body)
		}
	}
	if wantPublic != "remote provider request failed" {
		t.Fatalf("expected stable sanitizer message, got %q", wantPublic)
	}
}

func TestOwnedRemoteConnectionFamilyIsolation(t *testing.T) {
	handler, user, _ := newRemoteHandlerTest(t)
	gmail := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "gmail_imap", Address: "g@example.test"}
	if err := handler.DB.Create(&gmail).Error; err != nil {
		t.Fatal(err)
	}
	id := strconv.FormatUint(uint64(gmail.ID), 10)

	// 缺 family → 400
	context, recorder := remoteContext(http.MethodGet, "/", nil, user)
	context.Params = gin.Params{{Key: "id", Value: id}}
	handler.listRemoteMessages(context)
	if recorder.Code != http.StatusBadRequest || !strings.Contains(recorder.Body.String(), "family") {
		t.Fatalf("missing family status/body=%d %s", recorder.Code, recorder.Body.String())
	}

	// 错 family + 有效 id → 404
	context, recorder = remoteContext(http.MethodGet, "/?family=outlook", nil, user)
	context.Params = gin.Params{{Key: "id", Value: id}}
	handler.listRemoteMessages(context)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("wrong family status/body=%d %s", recorder.Code, recorder.Body.String())
	}

	// delete/sync 同样隔离
	context, recorder = remoteContext(http.MethodDelete, "/?family=outlook", nil, user)
	context.Params = gin.Params{{Key: "id", Value: id}}
	handler.deleteRemoteConnection(context)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("delete wrong family status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	context, recorder = remoteContext(http.MethodPost, "/?family=outlook", nil, user)
	context.Params = gin.Params{{Key: "id", Value: id}}
	handler.syncRemoteConnection(context)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("sync wrong family status=%d body=%s", recorder.Code, recorder.Body.String())
	}

	// 正确 family 可列
	context, recorder = remoteContext(http.MethodGet, "/?family=gmail", nil, user)
	context.Params = gin.Params{{Key: "id", Value: id}}
	handler.listRemoteMessages(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("right family status/body=%d %s", recorder.Code, recorder.Body.String())
	}
}

func TestReplaceRemoteAliasesDBFailureReturns500(t *testing.T) {
	handler, user, _ := newRemoteHandlerTest(t)
	conn := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "gmail_imap", Address: "first@example.test"}
	if err := handler.DB.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	// 保留 connection 查询可用，但破坏 aliases 表，使事务内 Delete/Create 失败。
	if err := handler.DB.Migrator().DropTable(&models.RemoteAlias{}); err != nil {
		t.Fatal(err)
	}

	context, recorder := remoteContext(http.MethodPut, "/?family=gmail", []byte(`{"aliases":["alias@example.test"]}`), user)
	context.Params = gin.Params{{Key: "id", Value: strconv.FormatUint(uint64(conn.ID), 10)}}
	handler.replaceRemoteAliases(context)
	// 5xx 经 fail()/中间件可能脱敏为 Internal Server Error；关键是 500 非 409 且不泄漏 SQL。
	if recorder.Code == http.StatusConflict {
		t.Fatalf("DB failure must not masquerade as 409: %s", recorder.Body.String())
	}
	if recorder.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 on alias table failure, got %d body=%s", recorder.Code, recorder.Body.String())
	}
	body := strings.ToLower(recorder.Body.String())
	if strings.Contains(body, "sql") || strings.Contains(body, "no such table") || strings.Contains(body, "sqlite") {
		t.Fatalf("must not leak SQL error: %s", recorder.Body.String())
	}
}
