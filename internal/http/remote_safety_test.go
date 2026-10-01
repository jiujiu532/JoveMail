package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"jovemail/internal/config"
	"jovemail/internal/mailstore"
	"jovemail/internal/models"
	"jovemail/internal/remotesync"

	"github.com/gin-gonic/gin"
)

func TestRemoteDeleteConnectionCleansDependentsAndBlobs(t *testing.T) {
	handler, user, other := newRemoteHandlerTest(t)
	if err := handler.DB.AutoMigrate(
		&models.MessageAttachment{},
		&models.ExtractionResult{},
		&models.ShareLink{},
		&models.ShareLinkAccessLog{},
		&models.RemoteConnectionTag{},
		&models.RemoteConnectionTagJoin{},
	); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	store, err := mailstore.New(root)
	if err != nil {
		t.Fatal(err)
	}
	handler.MailStore = store

	mine := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "gmail_imap", Address: "mine@gmail.com"}
	theirs := models.RemoteConnection{OwnerID: other.ID, ProviderKind: "gmail_imap", Address: "theirs@gmail.com"}
	if err := handler.DB.Create(&mine).Error; err != nil {
		t.Fatal(err)
	}
	if err := handler.DB.Create(&theirs).Error; err != nil {
		t.Fatal(err)
	}
	ownerID := user.ID
	otherOwner := other.ID
	rawKey, err := store.StoreEML("remote-msg-1", []byte("raw-eml"))
	if err != nil {
		t.Fatal(err)
	}
	attKey, err := store.StoreAttachment("remote-msg-1", 1, "a.bin", []byte("att-bytes"))
	if err != nil {
		t.Fatal(err)
	}
	otherKey, err := store.StoreEML("remote-msg-other", []byte("other"))
	if err != nil {
		t.Fatal(err)
	}

	msg := models.Message{
		ID: "remote-msg-1", OwnerID: &ownerID, RemoteConnectionID: &mine.ID,
		Recipient: mine.Address, RecipientLocal: "mine", RecipientDomain: "gmail.com", RootDomain: "gmail.com",
		FromAddress: "s@example.test", Subject: "hi", RawStorageKey: rawKey,
	}
	otherMsg := models.Message{
		ID: "remote-msg-other", OwnerID: &otherOwner, RemoteConnectionID: &theirs.ID,
		Recipient: theirs.Address, RecipientLocal: "theirs", RecipientDomain: "gmail.com", RootDomain: "gmail.com",
		FromAddress: "s@example.test", Subject: "hi", RawStorageKey: otherKey,
	}
	if err := handler.DB.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	if err := handler.DB.Create(&otherMsg).Error; err != nil {
		t.Fatal(err)
	}
	if err := handler.DB.Create(&models.MessageAttachment{ID: "att-1", MessageID: msg.ID, Sequence: 1, Filename: "a.bin", SizeBytes: 1, StorageKey: attKey}).Error; err != nil {
		t.Fatal(err)
	}
	if err := handler.DB.Create(&models.ExtractionResult{MessageID: msg.ID, RuleID: 1, RuleName: "r", Label: "l", SourceField: "subject", Value: "v"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := handler.DB.Create(&models.RemoteAlias{OwnerID: user.ID, RemoteConnectionID: mine.ID, NormalizedAddress: "alias@gmail.com"}).Error; err != nil {
		t.Fatal(err)
	}
	connID := mine.ID
	if err := handler.DB.Create(&models.ShareLink{OwnerID: user.ID, TokenHash: "th", TokenPrefix: "tp", ResourceType: models.ShareResourceTypeRemoteConnection, RemoteConnectionID: &connID}).Error; err != nil {
		t.Fatal(err)
	}

	if err := handler.deleteOwnedRemoteConnection(user.ID, &mine); err != nil {
		t.Fatalf("delete: %v", err)
	}

	var msgCount, attCount, extractCount, aliasCount, shareCount, connCount int64
	handler.DB.Model(&models.Message{}).Where("id = ?", msg.ID).Count(&msgCount)
	handler.DB.Model(&models.MessageAttachment{}).Where("message_id = ?", msg.ID).Count(&attCount)
	handler.DB.Model(&models.ExtractionResult{}).Where("message_id = ?", msg.ID).Count(&extractCount)
	handler.DB.Model(&models.RemoteAlias{}).Where("remote_connection_id = ?", connID).Count(&aliasCount)
	handler.DB.Unscoped().Model(&models.ShareLink{}).Where("remote_connection_id = ?", connID).Count(&shareCount)
	handler.DB.Model(&models.RemoteConnection{}).Where("id = ?", connID).Count(&connCount)
	if msgCount != 0 || attCount != 0 || extractCount != 0 || aliasCount != 0 || shareCount != 0 || connCount != 0 {
		t.Fatalf("leftover rows msg=%d att=%d extract=%d alias=%d share=%d conn=%d", msgCount, attCount, extractCount, aliasCount, shareCount, connCount)
	}
	var otherMsgCount, otherConn int64
	handler.DB.Model(&models.Message{}).Where("id = ?", otherMsg.ID).Count(&otherMsgCount)
	handler.DB.Model(&models.RemoteConnection{}).Where("id = ?", theirs.ID).Count(&otherConn)
	if otherMsgCount != 1 || otherConn != 1 {
		t.Fatalf("other owner data affected msg=%d conn=%d", otherMsgCount, otherConn)
	}
	if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(rawKey))); !os.IsNotExist(err) {
		t.Fatalf("raw blob still present: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(attKey))); !os.IsNotExist(err) {
		t.Fatalf("att blob still present: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(otherKey))); err != nil {
		t.Fatalf("other owner blob missing: %v", err)
	}
}

func TestRemoteDeleteMessageCleansDependents(t *testing.T) {
	handler, user, _ := newRemoteHandlerTest(t)
	if err := handler.DB.AutoMigrate(
		&models.MessageAttachment{},
		&models.ExtractionResult{},
		&models.ShareLink{},
		&models.ShareLinkAccessLog{},
	); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	store, err := mailstore.New(root)
	if err != nil {
		t.Fatal(err)
	}
	handler.MailStore = store
	conn := models.RemoteConnection{
		OwnerID: user.ID, ProviderKind: "microsoft_graph", Address: "a@outlook.com",
		SecretKind: "oauth_refresh", SecretCipher: "enc:refresh", ClientID: "client",
	}
	if err := handler.DB.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	ownerID := user.ID
	rawKey, err := store.StoreEML("m1", []byte("raw"))
	if err != nil {
		t.Fatal(err)
	}
	providerKey := "graph:" + strconv.FormatUint(uint64(conn.ID), 10) + ":graph-msg-1"
	msg := models.Message{
		ID: "m1", OwnerID: &ownerID, RemoteConnectionID: &conn.ID,
		Recipient: conn.Address, RecipientLocal: "a", RecipientDomain: "outlook.com", RootDomain: "outlook.com",
		FromAddress: "s@example.test", Subject: "s", RawStorageKey: rawKey, ProviderMessageKey: providerKey,
	}
	if err := handler.DB.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	if err := handler.DB.Create(&models.ExtractionResult{MessageID: msg.ID, RuleID: 1, RuleName: "r", Label: "l", SourceField: "subject", Value: "v"}).Error; err != nil {
		t.Fatal(err)
	}
	deleteCalls := 0
	handler.remoteSyncRunnerHook = func(runner *remotesync.Runner) {
		runner.GraphTokenFunc = func(ctx context.Context, clientID, refreshToken, scope string) (remotesync.TokenRefreshResult, error) {
			return remotesync.TokenRefreshResult{AccessToken: "access"}, nil
		}
		runner.GraphDeleteFunc = func(ctx context.Context, accessToken, messageID string) error {
			deleteCalls++
			return nil
		}
	}
	context, recorder := remoteContext(http.MethodDelete, "/?family=outlook", nil, user)
	context.Params = gin.Params{
		{Key: "id", Value: strconv.FormatUint(uint64(conn.ID), 10)},
		{Key: "message_id", Value: msg.ID},
	}
	handler.deleteRemoteMessage(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	if deleteCalls != 0 {
		t.Fatalf("GraphDeleteFunc calls=%d", deleteCalls)
	}
	var msgCount, extractCount int64
	handler.DB.Unscoped().Model(&models.Message{}).Where("id = ?", msg.ID).Count(&msgCount)
	handler.DB.Model(&models.ExtractionResult{}).Where("message_id = ?", msg.ID).Count(&extractCount)
	if msgCount != 0 || extractCount != 0 {
		t.Fatalf("msg=%d extract=%d", msgCount, extractCount)
	}
	var tombs int64
	handler.DB.Model(&models.RemoteMessageTombstone{}).
		Where("remote_connection_id = ? AND provider_message_key = ?", conn.ID, providerKey).
		Count(&tombs)
	if tombs != 1 {
		t.Fatalf("tombstones=%d", tombs)
	}
}

func TestRemoteDeleteMessageIMAPUnsupported(t *testing.T) {
	handler, user, _ := newRemoteHandlerTest(t)
	conn := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "gmail_imap", Address: "a@gmail.com"}
	if err := handler.DB.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	ownerID := user.ID
	msg := models.Message{
		ID: "m-imap", OwnerID: &ownerID, RemoteConnectionID: &conn.ID,
		Recipient: conn.Address, RecipientLocal: "a", RecipientDomain: "gmail.com", RootDomain: "gmail.com",
		FromAddress: "s@example.test", Subject: "s", ProviderMessageKey: "imap:1:d:s",
	}
	if err := handler.DB.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	context, recorder := remoteContext(http.MethodDelete, "/?family=gmail", nil, user)
	context.Params = gin.Params{
		{Key: "id", Value: strconv.FormatUint(uint64(conn.ID), 10)},
		{Key: "message_id", Value: msg.ID},
	}
	handler.deleteRemoteMessage(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var msgCount int64
	handler.DB.Model(&models.Message{}).Where("id = ?", msg.ID).Count(&msgCount)
	if msgCount != 0 {
		t.Fatalf("local message should be deleted, count=%d", msgCount)
	}
}

func TestRemoteDeleteMessageWritePermissionPublicError(t *testing.T) {
	handler, user, _ := newRemoteHandlerTest(t)
	conn := models.RemoteConnection{
		OwnerID: user.ID, ProviderKind: "microsoft_graph", Address: "a@outlook.com",
		SecretKind: "oauth_refresh", SecretCipher: "enc:refresh", ClientID: "client",
	}
	if err := handler.DB.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	ownerID := user.ID
	providerKey := "graph:" + strconv.FormatUint(uint64(conn.ID), 10) + ":g1"
	msg := models.Message{
		ID: "m-write", OwnerID: &ownerID, RemoteConnectionID: &conn.ID,
		Recipient: conn.Address, RecipientLocal: "a", RecipientDomain: "outlook.com", RootDomain: "outlook.com",
		FromAddress: "s@example.test", Subject: "s", ProviderMessageKey: providerKey,
	}
	if err := handler.DB.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	handler.remoteSyncRunnerHook = func(runner *remotesync.Runner) {
		runner.GraphTokenFunc = func(ctx context.Context, clientID, refreshToken, scope string) (remotesync.TokenRefreshResult, error) {
			return remotesync.TokenRefreshResult{AccessToken: "access"}, nil
		}
		runner.GraphDeleteFunc = func(ctx context.Context, accessToken, messageID string) error {
			return &remotesync.GraphAPIError{
				StatusCode: http.StatusForbidden,
				Body:       `{"error":{"code":"ErrorAccessDenied","message":"Access is denied. Check credentials and try again."}}`,
				Op:         "graph delete",
			}
		}
	}
	context, recorder := remoteContext(http.MethodDelete, "/?family=outlook", nil, user)
	context.Params = gin.Params{
		{Key: "id", Value: strconv.FormatUint(uint64(conn.ID), 10)},
		{Key: "message_id", Value: msg.ID},
	}
	handler.deleteRemoteMessage(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	body := recorder.Body.String()
	if strings.Contains(strings.ToLower(body), "access is denied") || strings.Contains(body, "ErrorAccessDenied") {
		t.Fatalf("leaked provider detail: %s", body)
	}
	var msgCount int64
	handler.DB.Model(&models.Message{}).Where("id = ?", msg.ID).Count(&msgCount)
	if msgCount != 0 {
		t.Fatalf("local message should be deleted, count=%d", msgCount)
	}
}

func TestRemoteBatchRejectsOverLimitAndDuplicateAddress(t *testing.T) {
	handler, user, _ := newRemoteHandlerTest(t)
	items := make([]string, models.RemoteBatchMaxItems+1)
	for i := range items {
		items[i] = fmt.Sprintf(`{"provider_kind":"gmail_imap","address":"u%d@gmail.com","secret":"x"}`, i)
	}
	body := []byte(`{"connections":[` + strings.Join(items, ",") + `]}`)
	context, recorder := remoteContext(http.MethodPost, "/?family=gmail", body, user)
	handler.batchImportRemoteConnections(context)
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("over limit status=%d body=%s", recorder.Code, recorder.Body.String())
	}

	context, recorder = remoteContext(http.MethodPost, "/", []byte(`{"connections":[{"provider_kind":"gmail_imap","address":"a@gmail.com","secret":"x"}]}`), user)
	handler.batchImportRemoteConnections(context)
	if recorder.Code != http.StatusBadRequest || !strings.Contains(recorder.Body.String(), "family") {
		t.Fatalf("missing family status/body=%d %s", recorder.Code, recorder.Body.String())
	}

	body = []byte(`{"connections":[
		{"provider_kind":"gmail_imap","address":"dup@gmail.com","secret":"x"},
		{"provider_kind":"gmail_imap","address":"dup@gmail.com","secret":"y"}
	]}`)
	context, recorder = remoteContext(http.MethodPost, "/?family=gmail", body, user)
	handler.batchImportRemoteConnections(context)
	if recorder.Code != http.StatusCreated {
		t.Fatalf("dup batch status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var envelope struct {
		Data struct {
			Results []remoteBatchItemResult `json:"results"`
		} `json:"data"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	if len(envelope.Data.Results) != 2 || envelope.Data.Results[0].Status != "created" || envelope.Data.Results[1].Status != "invalid" {
		t.Fatalf("results=%+v", envelope.Data.Results)
	}
}

func TestOutlookCreateFillsDefaultClientID(t *testing.T) {
	handler, user, _ := newRemoteHandlerTest(t)
	// Empty client_id must fill config/default App ID; existing connections are never rewritten here.
	context, recorder := remoteContext(http.MethodPost, "/?family=outlook", []byte(`{"provider_kind":"microsoft_graph","address":"x@outlook.com","secret":"rt"}`), user)
	handler.createRemoteConnection(context)
	if recorder.Code != http.StatusCreated {
		t.Fatalf("status/body=%d %s", recorder.Code, recorder.Body.String())
	}
	body := recorder.Body.String()
	if !strings.Contains(body, config.DefaultMicrosoftOAuthClientID) {
		t.Fatalf("expected default client_id in body: %s", body)
	}
	if strings.Contains(body, `"rt"`) {
		t.Fatalf("leaked secret: %s", body)
	}
}

func TestUpdateRemoteCredentialsReturnsDTO(t *testing.T) {
	handler, user, _ := newRemoteHandlerTest(t)
	conn := models.RemoteConnection{
		OwnerID: user.ID, ProviderKind: "microsoft_graph", Address: "x@outlook.com",
		ClientID: "old", SecretCipher: "enc:old", Status: "degraded", LastError: "old",
	}
	if err := handler.DB.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	// newRemoteHandlerTest enables DevMode, so sealSecret uses enc: fallback.
	body := []byte(`{"client_id":"new-client","refresh_token":"refresh-token"}`)
	context, recorder := remoteContext(http.MethodPut, "/?family=outlook", body, user)
	context.Params = gin.Params{{Key: "id", Value: strconv.FormatUint(uint64(conn.ID), 10)}}
	handler.updateRemoteCredentials(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	payload := recorder.Body.String()
	if strings.Contains(payload, "secret_cipher") || strings.Contains(payload, "refresh-token") {
		t.Fatalf("leaked secret: %s", payload)
	}
	if !strings.Contains(payload, "new-client") {
		t.Fatalf("missing client_id dto: %s", payload)
	}
}

func assertNoSecretLeak(t *testing.T, body string) {
	t.Helper()
	lower := strings.ToLower(body)
	if strings.Contains(body, "enc:refresh") || strings.Contains(lower, "secret_cipher") || strings.Contains(lower, "refresh-token") || strings.Contains(body, "enc:") {
		t.Fatalf("leaked secret: %s", body)
	}
}

func TestPoolAssigneeDeleteRemoteMessageDoesNotCallGraph(t *testing.T) {
	handler, inventoryOwner, assignee := newRemoteHandlerTest(t)
	conn, assignment := seedAssignedPoolConnection(t, handler, inventoryOwner, assignee, models.RemoteConnection{
		ProviderKind: "microsoft_graph",
		Address:      "pool@outlook.com",
		SecretKind:   "oauth_refresh",
		SecretCipher: "enc:refresh",
		ClientID:     "client",
	}, 1)
	assigneeID := assignee.ID
	assignmentID := assignment.ID
	providerKey := "graph:" + strconv.FormatUint(uint64(conn.ID), 10) + ":graph-msg-1"
	msg := models.Message{
		ID: "pool-del-1", OwnerID: &assigneeID, RemoteConnectionID: &conn.ID,
		RemoteAssignmentID: &assignmentID, AccessGeneration: assignment.Generation,
		Recipient: conn.Address, RecipientLocal: "pool", RecipientDomain: "outlook.com", RootDomain: "outlook.com",
		FromAddress: "s@example.test", Subject: "s", ProviderMessageKey: providerKey,
	}
	if err := handler.DB.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	deleteCalls := 0
	handler.remoteSyncRunnerHook = func(runner *remotesync.Runner) {
		runner.GraphTokenFunc = func(ctx context.Context, clientID, refreshToken, scope string) (remotesync.TokenRefreshResult, error) {
			return remotesync.TokenRefreshResult{AccessToken: "access"}, nil
		}
		runner.GraphDeleteFunc = func(ctx context.Context, accessToken, messageID string) error {
			deleteCalls++
			return nil
		}
	}
	context, recorder := remoteContext(http.MethodDelete, "/?family=outlook", nil, assignee)
	context.Params = gin.Params{
		{Key: "id", Value: strconv.FormatUint(uint64(conn.ID), 10)},
		{Key: "message_id", Value: msg.ID},
	}
	handler.deleteRemoteMessage(context)
	if recorder.Code != http.StatusForbidden {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	body := recorder.Body.String()
	if !strings.Contains(body, "provider-side write is not allowed") {
		t.Fatalf("body=%s", body)
	}
	assertNoSecretLeak(t, body)
	if deleteCalls != 0 {
		t.Fatalf("GraphDeleteFunc calls=%d", deleteCalls)
	}
	var msgCount int64
	handler.DB.Model(&models.Message{}).Where("id = ?", msg.ID).Count(&msgCount)
	if msgCount != 1 {
		t.Fatalf("local message should remain, count=%d", msgCount)
	}
}

func TestPoolAssigneeMarkRemoteLiveMessageReadForbidden(t *testing.T) {
	handler, inventoryOwner, assignee := newRemoteHandlerTest(t)
	conn, _ := seedAssignedPoolConnection(t, handler, inventoryOwner, assignee, models.RemoteConnection{
		ProviderKind: "microsoft_graph",
		Address:      "pool-mark@outlook.com",
		SecretKind:   "oauth_refresh",
		SecretCipher: "enc:refresh",
		ClientID:     "client",
	}, 1)
	markCalls := 0
	handler.remoteSyncRunnerHook = func(runner *remotesync.Runner) {
		runner.GraphTokenFunc = func(ctx context.Context, clientID, refreshToken, scope string) (remotesync.TokenRefreshResult, error) {
			return remotesync.TokenRefreshResult{AccessToken: "access"}, nil
		}
		runner.GraphMarkReadFunc = func(ctx context.Context, accessToken, messageID string) error {
			markCalls++
			return nil
		}
	}
	context, recorder := remoteContext(http.MethodPost, "/?family=outlook", nil, assignee)
	context.Params = gin.Params{
		{Key: "id", Value: strconv.FormatUint(uint64(conn.ID), 10)},
		{Key: "provider_message_id", Value: "live-1"},
	}
	handler.markRemoteLiveMessageRead(context)
	if recorder.Code != http.StatusForbidden {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	body := recorder.Body.String()
	if !strings.Contains(body, "provider-side write is not allowed") {
		t.Fatalf("body=%s", body)
	}
	assertNoSecretLeak(t, body)
	if markCalls != 0 {
		t.Fatalf("GraphMarkReadFunc calls=%d", markCalls)
	}
}

func TestSelfBoundMarkRemoteLiveMessageReadCallsGraph(t *testing.T) {
	handler, user, _ := newRemoteHandlerTest(t)
	conn := models.RemoteConnection{
		OwnerID: user.ID, ProviderKind: "microsoft_graph", Address: "self-mark@outlook.com",
		SecretKind: "oauth_refresh", SecretCipher: "enc:refresh", ClientID: "client",
	}
	if err := handler.DB.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	markCalls := 0
	handler.remoteSyncRunnerHook = func(runner *remotesync.Runner) {
		runner.GraphTokenFunc = func(ctx context.Context, clientID, refreshToken, scope string) (remotesync.TokenRefreshResult, error) {
			return remotesync.TokenRefreshResult{AccessToken: "access"}, nil
		}
		runner.GraphMarkReadFunc = func(ctx context.Context, accessToken, messageID string) error {
			markCalls++
			return nil
		}
	}
	context, recorder := remoteContext(http.MethodPost, "/?family=outlook", nil, user)
	context.Params = gin.Params{
		{Key: "id", Value: strconv.FormatUint(uint64(conn.ID), 10)},
		{Key: "provider_message_id", Value: "live-self"},
	}
	handler.markRemoteLiveMessageRead(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	assertNoSecretLeak(t, recorder.Body.String())
	if markCalls != 1 {
		t.Fatalf("GraphMarkReadFunc calls=%d", markCalls)
	}
}
