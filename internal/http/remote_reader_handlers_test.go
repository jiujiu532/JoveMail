package httpapi

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"jovemail/internal/config"
	"jovemail/internal/models"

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
	if err := db.AutoMigrate(&models.User{}, &models.RemoteConnection{}, &models.RemoteAlias{}, &models.Message{}); err != nil {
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
	return &Handler{Config: config.Config{DevMode: true}, DB: db}, first, second
}

func remoteContext(method, path string, body []byte, user *models.User) (*gin.Context, *httptest.ResponseRecorder) {
	gin.SetMode(gin.ReleaseMode)
	recorder := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(recorder)
	context.Request = httptest.NewRequest(method, path, bytes.NewReader(body))
	context.Request.Header.Set("Content-Type", "application/json")
	context.Set(userContext, user)
	return context, recorder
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
	context, recorder := remoteContext(http.MethodGet, "/", nil, user)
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
	context, recorder := remoteContext(http.MethodPut, "/", []byte(`{"aliases":["duplicate@example.test"]}`), user)
	context.Params = gin.Params{{Key: "id", Value: strconv.FormatUint(uint64(second.ID), 10)}}
	handler.replaceRemoteAliases(context)

	// Then: the unique alias contract remains observable as conflict.
	if recorder.Code != http.StatusConflict || !strings.Contains(recorder.Body.String(), "alias conflicts") {
		t.Fatalf("status/body = %d %s", recorder.Code, recorder.Body.String())
	}
}
