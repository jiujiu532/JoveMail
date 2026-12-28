package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"jovemail/internal/models"
	"jovemail/internal/remotesync"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func TestDeleteRemoteMessageSelfBoundDoesNotCallGraph(t *testing.T) {
	handler, user, _ := newRemoteHandlerTest(t)
	conn := models.RemoteConnection{
		OwnerID: user.ID, ProviderKind: "microsoft_graph", Address: "self@outlook.com",
		SecretKind: "oauth_refresh", SecretCipher: "enc:refresh", ClientID: "client",
	}
	if err := handler.DB.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	ownerID := user.ID
	providerKey := "graph:" + strconv.FormatUint(uint64(conn.ID), 10) + ":mid-self"
	msg := models.Message{
		ID: "self-del-1", OwnerID: &ownerID, RemoteConnectionID: &conn.ID,
		Recipient: conn.Address, RecipientLocal: "self", RecipientDomain: "outlook.com", RootDomain: "outlook.com",
		FromAddress: "s@example.test", Subject: "s", ProviderMessageKey: providerKey,
	}
	if err := handler.DB.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	deleteCalls := 0
	handler.remoteSyncRunnerHook = func(runner *remotesync.Runner) {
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
	var msgCount, tombs int64
	handler.DB.Model(&models.Message{}).Where("id = ?", msg.ID).Count(&msgCount)
	handler.DB.Model(&models.RemoteMessageTombstone{}).
		Where("remote_connection_id = ? AND provider_message_key = ?", conn.ID, providerKey).
		Count(&tombs)
	if msgCount != 0 {
		t.Fatalf("local message count=%d", msgCount)
	}
	if tombs != 1 {
		t.Fatalf("tombstones=%d", tombs)
	}
}

func TestPullAllRemoteMessagesIgnoresTombstone(t *testing.T) {
	handler, user, _ := newRemoteHandlerTest(t)
	conn := models.RemoteConnection{
		OwnerID: user.ID, ProviderKind: "microsoft_graph", Address: "pull@outlook.com",
		SecretKind: "oauth_refresh", SecretCipher: "enc:refresh", ClientID: "client",
	}
	if err := handler.DB.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	providerKey := "graph:" + strconv.FormatUint(uint64(conn.ID), 10) + ":mid-pull"
	if err := handler.DB.Create(&models.RemoteMessageTombstone{
		RemoteConnectionID: conn.ID, ProviderMessageKey: providerKey,
	}).Error; err != nil {
		t.Fatal(err)
	}
	handler.remoteSyncRunnerHook = func(runner *remotesync.Runner) {
		runner.GraphTokenFunc = func(ctx context.Context, clientID, refreshToken, scope string) (remotesync.TokenRefreshResult, error) {
			return remotesync.TokenRefreshResult{AccessToken: "access"}, nil
		}
		runner.GraphListFunc = func(ctx context.Context, accessToken string, top int) ([]remotesync.GraphMessage, error) {
			var gm remotesync.GraphMessage
			gm.ID = "mid-pull"
			gm.Subject = "pulled"
			return []remotesync.GraphMessage{gm}, nil
		}
	}
	context, recorder := remoteContext(http.MethodPost, "/?family=outlook", nil, user)
	context.Params = gin.Params{{Key: "id", Value: strconv.FormatUint(uint64(conn.ID), 10)}}
	handler.pullAllRemoteMessages(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var envelope struct {
		Data struct {
			Imported int `json:"imported"`
		} `json:"data"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	if envelope.Data.Imported != 1 {
		t.Fatalf("imported=%d body=%s", envelope.Data.Imported, recorder.Body.String())
	}
	var tombs, msgs int64
	handler.DB.Model(&models.RemoteMessageTombstone{}).Where("remote_connection_id = ?", conn.ID).Count(&tombs)
	handler.DB.Model(&models.Message{}).Where("remote_connection_id = ? AND provider_message_key = ?", conn.ID, providerKey).Count(&msgs)
	if tombs != 0 {
		t.Fatalf("tombstone should be cleared, count=%d", tombs)
	}
	if msgs != 1 {
		t.Fatalf("imported rows=%d", msgs)
	}
}

func TestPullAllRemoteMessagesStopsOnStorageGate(t *testing.T) {
	for _, partial := range []bool{false, true} {
		name := "quota stop"
		if partial {
			name = "partial failure"
		}
		t.Run(name, func(t *testing.T) { testPullAllAfterFirstImport(t, partial) })
	}
}

func testPullAllAfterFirstImport(t *testing.T, partial bool) {
	handler, user, _ := newRemoteHandlerTest(t)
	conn := models.RemoteConnection{
		OwnerID: user.ID, ProviderKind: "microsoft_graph", Address: "gate@outlook.com",
		SecretKind: "oauth_refresh", SecretCipher: "enc:refresh", ClientID: "client",
	}
	if err := handler.DB.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	allowed := 1
	handler.remoteSyncRunnerHook = func(runner *remotesync.Runner) {
		runner.GraphTokenFunc = func(ctx context.Context, clientID, refreshToken, scope string) (remotesync.TokenRefreshResult, error) {
			return remotesync.TokenRefreshResult{AccessToken: "access"}, nil
		}
		runner.GraphListFunc = func(ctx context.Context, accessToken string, top int) ([]remotesync.GraphMessage, error) {
			var first, second remotesync.GraphMessage
			first.ID = "mid-1"
			first.Subject = "one"
			second.ID = "mid-2"
			second.Subject = "two"
			return []remotesync.GraphMessage{first, second}, nil
		}
		runner.StorageGate = func(*gorm.DB, uint, int64) error {
			if allowed <= 0 {
				if partial {
					return errors.New("private storage failure")
				}
				return remotesync.ErrStorageExhausted
			}
			allowed--
			return nil
		}
	}
	context, recorder := remoteContext(http.MethodPost, "/?family=outlook", nil, user)
	context.Params = gin.Params{{Key: "id", Value: strconv.FormatUint(uint64(conn.ID), 10)}}
	handler.pullAllRemoteMessages(context)
	var response struct {
		Success bool `json:"success"`
		Data    struct {
			Imported      int      `json:"imported"`
			Complete      *bool    `json:"complete"`
			Folders       []string `json:"folders"`
			StoppedReason string   `json:"stopped_reason"`
		} `json:"data"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if response.Data.Imported != 1 || response.Data.Complete == nil || *response.Data.Complete || response.Success == partial {
		t.Fatalf("progress mismatch: %+v", response.Data)
	}
	if partial {
		if recorder.Code != http.StatusBadRequest || response.Data.StoppedReason != "incomplete" || strings.Contains(recorder.Body.String(), "private storage failure") {
			t.Fatal("invalid partial failure response")
		}
	} else if recorder.Code != http.StatusOK || response.Data.StoppedReason != "storage_exhausted" || strings.Join(response.Data.Folders, ",") != "inbox,junk" {
		t.Fatal("invalid quota stop response")
	}
	var msgs int64
	handler.DB.Model(&models.Message{}).Where("remote_connection_id = ?", conn.ID).Count(&msgs)
	if msgs != 1 {
		t.Fatalf("kept rows=%d", msgs)
	}
}

func TestPullAllRemoteMessagesPoolAssigneeNotFound(t *testing.T) {
	handler, inventoryOwner, assignee := newRemoteHandlerTest(t)
	conn, _ := seedAssignedPoolConnection(t, handler, inventoryOwner, assignee, models.RemoteConnection{
		ProviderKind: "microsoft_graph",
		Address:      "pool-pull@outlook.com",
		SecretKind:   "oauth_refresh",
		SecretCipher: "enc:refresh",
		ClientID:     "client",
	}, 1)
	context, recorder := remoteContext(http.MethodPost, "/?family=outlook", nil, assignee)
	context.Params = gin.Params{{Key: "id", Value: strconv.FormatUint(uint64(conn.ID), 10)}}
	handler.pullAllRemoteMessages(context)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
}

func TestAdminRemoteMessageCopyOnlyDoesNotCallGraph(t *testing.T) {
	handler, inventoryOwner, assignee := newRemoteHandlerTest(t)
	admin := &models.User{Email: "admin-del@example.test", PasswordHash: "x", Role: models.UserRoleAdmin, IsRoot: true, Enabled: true}
	if err := handler.DB.Create(admin).Error; err != nil {
		t.Fatal(err)
	}
	conn, assignment := seedAssignedPoolConnection(t, handler, inventoryOwner, assignee, models.RemoteConnection{
		ProviderKind: "microsoft_graph",
		Address:      "pool-admin-del@outlook.com",
		SecretKind:   "oauth_refresh",
		SecretCipher: "enc:refresh",
		ClientID:     "client",
	}, 1)
	assigneeID := assignee.ID
	assignmentID := assignment.ID
	providerKey := "graph:" + strconv.FormatUint(uint64(conn.ID), 10) + ":admin-copy"
	msg := models.Message{
		ID: "admin-copy-1", OwnerID: &assigneeID, RemoteConnectionID: &conn.ID,
		RemoteAssignmentID: &assignmentID, AccessGeneration: assignment.Generation,
		Recipient: conn.Address, RecipientLocal: "pool", RecipientDomain: "outlook.com", RootDomain: "outlook.com",
		FromAddress: "s@example.test", Subject: "s", ProviderMessageKey: providerKey,
	}
	if err := handler.DB.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	deleteCalls := 0
	handler.remoteSyncRunnerHook = func(runner *remotesync.Runner) {
		runner.GraphDeleteFunc = func(ctx context.Context, accessToken, messageID string) error {
			deleteCalls++
			return nil
		}
	}
	req := httptest.NewRequestWithContext(context.Background(), http.MethodDelete, "/api/admin/remote-inventory/"+strconv.FormatUint(uint64(conn.ID), 10)+"/messages/"+msg.ID, bytes.NewReader([]byte(`{"delete_provider":false}`)))
	req.Header.Set("Content-Type", "application/json")
	recorder := serveMatchedRoute(http.MethodDelete, "/api/admin/remote-inventory/:id/messages/:message_id", admin, handler.deleteAdminRemoteInventoryMessage, req)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	if deleteCalls != 0 {
		t.Fatalf("GraphDeleteFunc calls=%d", deleteCalls)
	}
	if !strings.Contains(recorder.Body.String(), `"freed":true`) {
		t.Fatalf("body=%s", recorder.Body.String())
	}
	var msgCount, tombs int64
	handler.DB.Model(&models.Message{}).Where("id = ?", msg.ID).Count(&msgCount)
	handler.DB.Model(&models.RemoteMessageTombstone{}).
		Where("remote_connection_id = ? AND provider_message_key = ?", conn.ID, providerKey).
		Count(&tombs)
	if msgCount != 0 {
		t.Fatalf("local message count=%d", msgCount)
	}
	if tombs != 1 {
		t.Fatalf("tombstones=%d", tombs)
	}
}

func TestAdminRemoteMessageProviderFailureKeepsLocal(t *testing.T) {
	handler, inventoryOwner, assignee := newRemoteHandlerTest(t)
	admin := &models.User{Email: "admin-fail@example.test", PasswordHash: "x", Role: models.UserRoleAdmin, IsRoot: true, Enabled: true}
	if err := handler.DB.Create(admin).Error; err != nil {
		t.Fatal(err)
	}
	conn, assignment := seedAssignedPoolConnection(t, handler, inventoryOwner, assignee, models.RemoteConnection{
		ProviderKind: "microsoft_graph",
		Address:      "pool-admin-fail@outlook.com",
		SecretKind:   "oauth_refresh",
		SecretCipher: "enc:refresh",
		ClientID:     "client",
	}, 1)
	assigneeID := assignee.ID
	assignmentID := assignment.ID
	providerKey := "graph:" + strconv.FormatUint(uint64(conn.ID), 10) + ":admin-fail"
	msg := models.Message{
		ID: "admin-fail-1", OwnerID: &assigneeID, RemoteConnectionID: &conn.ID,
		RemoteAssignmentID: &assignmentID, AccessGeneration: assignment.Generation,
		Recipient: conn.Address, RecipientLocal: "pool", RecipientDomain: "outlook.com", RootDomain: "outlook.com",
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
			return &remotesync.GraphAPIError{StatusCode: http.StatusBadGateway, Body: "token=secret-value", Op: "graph delete"}
		}
	}
	req := httptest.NewRequestWithContext(context.Background(), http.MethodDelete, "/api/admin/remote-inventory/"+strconv.FormatUint(uint64(conn.ID), 10)+"/messages/"+msg.ID, bytes.NewReader([]byte(`{"delete_provider":true}`)))
	req.Header.Set("Content-Type", "application/json")
	recorder := serveMatchedRoute(http.MethodDelete, "/api/admin/remote-inventory/:id/messages/:message_id", admin, handler.deleteAdminRemoteInventoryMessage, req)
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	body := recorder.Body.String()
	if strings.Contains(body, "token=secret-value") || strings.Contains(body, "secret-value") {
		t.Fatalf("leaked provider detail: %s", body)
	}
	var msgCount int64
	handler.DB.Model(&models.Message{}).Where("id = ?", msg.ID).Count(&msgCount)
	if msgCount != 1 {
		t.Fatalf("local message should remain, count=%d", msgCount)
	}
}

func TestAdminRemoteMessageIMAPProviderDeleteRejected(t *testing.T) {
	handler, inventoryOwner, assignee := newRemoteHandlerTest(t)
	admin := &models.User{Email: "admin-imap@example.test", PasswordHash: "x", Role: models.UserRoleAdmin, IsRoot: true, Enabled: true}
	if err := handler.DB.Create(admin).Error; err != nil {
		t.Fatal(err)
	}
	conn, assignment := seedAssignedPoolConnection(t, handler, inventoryOwner, assignee, models.RemoteConnection{
		ProviderKind: "microsoft_imap",
		Address:      "pool-imap@outlook.com",
		SecretKind:   "oauth_refresh",
		SecretCipher: "enc:refresh",
		ClientID:     "client",
	}, 1)
	assigneeID := assignee.ID
	assignmentID := assignment.ID
	msg := models.Message{
		ID: "admin-imap-1", OwnerID: &assigneeID, RemoteConnectionID: &conn.ID,
		RemoteAssignmentID: &assignmentID, AccessGeneration: assignment.Generation,
		Recipient: conn.Address, RecipientLocal: "pool", RecipientDomain: "outlook.com", RootDomain: "outlook.com",
		FromAddress: "s@example.test", Subject: "s", ProviderMessageKey: "imap:1:d:s",
	}
	if err := handler.DB.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequestWithContext(context.Background(), http.MethodDelete, "/api/admin/remote-inventory/"+strconv.FormatUint(uint64(conn.ID), 10)+"/messages/"+msg.ID, bytes.NewReader([]byte(`{"delete_provider":true}`)))
	req.Header.Set("Content-Type", "application/json")
	recorder := serveMatchedRoute(http.MethodDelete, "/api/admin/remote-inventory/:id/messages/:message_id", admin, handler.deleteAdminRemoteInventoryMessage, req)
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	if !strings.Contains(recorder.Body.String(), "not supported") {
		t.Fatalf("body=%s", recorder.Body.String())
	}
	var msgCount int64
	handler.DB.Model(&models.Message{}).Where("id = ?", msg.ID).Count(&msgCount)
	if msgCount != 1 {
		t.Fatalf("local message should remain, count=%d", msgCount)
	}
}
func TestAdminRemoteInventoryMessagesListsAllGenerations(t *testing.T) {
	handler, inventoryOwner, assignee := newRemoteHandlerTest(t)
	admin := &models.User{Email: "admin-list@example.test", PasswordHash: "x", Role: models.UserRoleAdmin, IsRoot: true, Enabled: true}
	if err := handler.DB.Create(admin).Error; err != nil {
		t.Fatal(err)
	}
	conn, assignment := seedAssignedPoolConnection(t, handler, inventoryOwner, assignee, models.RemoteConnection{
		ProviderKind: "microsoft_graph",
		Address:      "pool-admin-list@outlook.com",
		SecretKind:   "oauth_refresh",
		SecretCipher: "enc:refresh",
		ClientID:     "client",
	}, 2)
	assigneeID := assignee.ID
	assignmentID := assignment.ID
	oldGen := uint(1)
	oldMsg := models.Message{
		ID: "admin-list-old", OwnerID: &assigneeID, RemoteConnectionID: &conn.ID,
		AccessGeneration: oldGen,
		Recipient:        conn.Address, RecipientLocal: "pool", RecipientDomain: "outlook.com", RootDomain: "outlook.com",
		FromAddress: "old@example.test", Subject: "old-gen",
		ProviderMessageKey: "graph:" + strconv.FormatUint(uint64(conn.ID), 10) + ":old",
	}
	currentMsg := models.Message{
		ID: "admin-list-current", OwnerID: &assigneeID, RemoteConnectionID: &conn.ID,
		RemoteAssignmentID: &assignmentID, AccessGeneration: assignment.Generation,
		Recipient: conn.Address, RecipientLocal: "pool", RecipientDomain: "outlook.com", RootDomain: "outlook.com",
		FromAddress: "now@example.test", Subject: "current-gen",
		ProviderMessageKey: "graph:" + strconv.FormatUint(uint64(conn.ID), 10) + ":current",
	}
	if err := handler.DB.Create(&oldMsg).Error; err != nil {
		t.Fatal(err)
	}
	if err := handler.DB.Create(&currentMsg).Error; err != nil {
		t.Fatal(err)
	}

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/admin/remote-inventory/"+strconv.FormatUint(uint64(conn.ID), 10)+"/messages?page=1&per_page=20", nil)
	recorder := serveMatchedRoute(http.MethodGet, "/api/admin/remote-inventory/:id/messages", admin, handler.listAdminRemoteInventoryMessages, req)
	if recorder.Code != http.StatusOK {
		t.Fatalf("admin list status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	body := recorder.Body.String()
	if !strings.Contains(body, "admin-list-old") || !strings.Contains(body, "admin-list-current") {
		t.Fatalf("admin list should include both generations: %s", body)
	}

	assigneeReq := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/admin/remote-inventory/"+strconv.FormatUint(uint64(conn.ID), 10)+"/messages", nil)
	recorder = serveMatchedRoute(http.MethodGet, "/api/admin/remote-inventory/:id/messages", assignee, handler.listAdminRemoteInventoryMessages, assigneeReq)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("assignee list status=%d body=%s", recorder.Code, recorder.Body.String())
	}
}
