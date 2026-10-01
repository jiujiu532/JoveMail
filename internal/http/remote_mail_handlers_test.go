package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/remotesync"

	"github.com/gin-gonic/gin"
)

func TestResolveRemoteMailByAliasAndRejectOtherOwner(t *testing.T) {
	handler, user, other := newRemoteHandlerTest(t)
	conn := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "gmail_imap", Address: "main@gmail.com", Status: "healthy"}
	if err := handler.DB.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	if err := handler.DB.Create(&models.RemoteAlias{RemoteConnectionID: conn.ID, OwnerID: user.ID, NormalizedAddress: "alias@example.com"}).Error; err != nil {
		t.Fatal(err)
	}

	// owner resolves alias
	context, recorder := remoteContext(http.MethodGet, "/api/remote-mail?email=alias@example.com", nil, user)
	resolved, detail, ok := handler.resolveRemoteConnectionForActor(context, user)
	if !ok || resolved.ID != conn.ID || detail == nil {
		t.Fatalf("expected resolve ok, got %#v status=%d", resolved, recorder.Code)
	}

	// other owner cannot resolve
	contextOther, _ := remoteContext(http.MethodGet, "/api/remote-mail?email=alias@example.com", nil, other)
	if _, _, ok := handler.resolveRemoteConnectionForActor(contextOther, other); ok {
		t.Fatal("other owner should not resolve")
	}
}

func TestRemoteMailMessageRequiresRemoteConnectionID(t *testing.T) {
	handler, user, _ := newRemoteHandlerTest(t)
	ownerID := user.ID
	conn := models.RemoteConnection{OwnerID: ownerID, ProviderKind: "gmail_imap", Address: "main@gmail.com", Status: "healthy"}
	if err := handler.DB.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	remoteMsg := models.Message{
		ID: "remote-1", OwnerID: &ownerID, RemoteConnectionID: &conn.ID,
		Recipient: conn.Address, RecipientLocal: "main", RecipientDomain: "gmail.com", RootDomain: "gmail.com",
		FromAddress: "a@b.c", Subject: "hi", ExpiresAt: time.Now().Add(time.Hour),
	}
	localMsg := models.Message{
		ID: "local-1", OwnerID: &ownerID,
		Recipient: "local@example.com", RecipientLocal: "local", RecipientDomain: "example.com", RootDomain: "example.com",
		FromAddress: "a@b.c", Subject: "local", ExpiresAt: time.Now().Add(time.Hour),
	}
	if err := handler.DB.Create(&remoteMsg).Error; err != nil {
		t.Fatal(err)
	}
	if err := handler.DB.Create(&localMsg).Error; err != nil {
		t.Fatal(err)
	}

	context, recorder := remoteContext(http.MethodGet, "/", nil, user)
	context.Params = gin.Params{{Key: "message_id", Value: remoteMsg.ID}}
	handler.getRemoteMailMessage(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("remote message status=%d body=%s", recorder.Code, recorder.Body.String())
	}

	context2, recorder2 := remoteContext(http.MethodGet, "/", nil, user)
	context2.Params = gin.Params{{Key: "message_id", Value: localMsg.ID}}
	handler.getRemoteMailMessage(context2)
	if recorder2.Code != http.StatusNotFound {
		t.Fatalf("local first-party message must not be exposed as remote-mail: %d", recorder2.Code)
	}
	_ = strconv.Itoa(int(conn.ID))
}

func TestBulkMarkRemoteMessagesRead(t *testing.T) {
	handler, user, _ := newRemoteHandlerTest(t)
	ownerID := user.ID
	conn := models.RemoteConnection{OwnerID: ownerID, ProviderKind: "gmail_imap", Address: "main@gmail.com", Status: "healthy"}
	if err := handler.DB.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	msg := models.Message{
		ID: "m1", OwnerID: &ownerID, RemoteConnectionID: &conn.ID, Seen: false,
		Recipient: conn.Address, RecipientLocal: "main", RecipientDomain: "gmail.com", RootDomain: "gmail.com",
		FromAddress: "a@b.c", Subject: "hi", ExpiresAt: time.Now().Add(time.Hour),
	}
	if err := handler.DB.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	context, recorder := remoteContext(http.MethodPost, "/?family=gmail", []byte(`{"message_ids":["m1"]}`), user)
	context.Params = gin.Params{{Key: "id", Value: strconv.FormatUint(uint64(conn.ID), 10)}}
	handler.bulkMarkRemoteMessagesRead(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var refreshed models.Message
	if err := handler.DB.First(&refreshed, "id = ?", "m1").Error; err != nil || !refreshed.Seen {
		t.Fatalf("expected seen: %#v %v", refreshed, err)
	}
}

// silence unused import if gin used only for Params
var _ = httptest.NewRecorder

func TestNextRemoteMailImportedCASNoDuplicate(t *testing.T) {
	handler, user, _ := newRemoteHandlerTest(t)
	ownerID := user.ID
	conn := models.RemoteConnection{OwnerID: ownerID, ProviderKind: "gmail_imap", Address: "main@gmail.com", Status: "healthy"}
	if err := handler.DB.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	msg := models.Message{
		ID: "imported-unread-1", OwnerID: &ownerID, RemoteConnectionID: &conn.ID, Seen: false,
		Recipient: conn.Address, RecipientLocal: "main", RecipientDomain: "gmail.com", RootDomain: "gmail.com",
		FromAddress: "a@b.c", Subject: "hi", ExpiresAt: time.Now().Add(time.Hour),
	}
	if err := handler.DB.Create(&msg).Error; err != nil {
		t.Fatal(err)
	}
	// live 不应被触达：token 失败则 next 会 400；CAS 成功路径应直接返回 imported。
	handler.remoteSyncRunnerHook = func(runner *remotesync.Runner) {
		runner.GraphTokenFunc = func(ctx context.Context, clientID, refreshToken, scope string) (remotesync.TokenRefreshResult, error) {
			return remotesync.TokenRefreshResult{}, fmt.Errorf("live should not run after imported claim")
		}
	}

	var (
		wg       sync.WaitGroup
		mu       sync.Mutex
		hasTrue  int
		hasFalse int
		codes    []int
	)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			context, recorder := remoteContext(http.MethodGet, "/api/remote-mail/next?email=main@gmail.com", nil, user)
			handler.nextRemoteMail(context)
			mu.Lock()
			defer mu.Unlock()
			codes = append(codes, recorder.Code)
			var env struct {
				Data struct {
					HasEmail bool   `json:"has_email"`
					Source   string `json:"source"`
				} `json:"data"`
			}
			_ = json.Unmarshal(recorder.Body.Bytes(), &env)
			if env.Data.HasEmail {
				hasTrue++
				if env.Data.Source != "imported" {
					t.Errorf("expected imported source, got %q body=%s", env.Data.Source, recorder.Body.String())
				}
			} else {
				hasFalse++
			}
		}()
	}
	wg.Wait()
	if hasTrue != 1 {
		t.Fatalf("expected exactly one has_email=true, got true=%d false=%d codes=%v", hasTrue, hasFalse, codes)
	}
	var refreshed models.Message
	if err := handler.DB.First(&refreshed, "id = ?", msg.ID).Error; err != nil || !refreshed.Seen {
		t.Fatalf("message should be claimed seen: %#v %v", refreshed, err)
	}
}

func TestNextRemoteMailPoolAssigneeClaimsWithoutMarkRead(t *testing.T) {
	handler, inventoryOwner, assignee := newRemoteHandlerTest(t)
	conn, assignment := seedAssignedPoolConnection(t, handler, inventoryOwner, assignee, models.RemoteConnection{
		ProviderKind: "microsoft_graph",
		Address:      "pool-next@outlook.com",
		SecretKind:   "oauth_refresh",
		SecretCipher: "enc:refresh",
		ClientID:     "client",
		Status:       "healthy",
	}, 2)
	markCalls := 0
	handler.remoteSyncRunnerHook = func(runner *remotesync.Runner) {
		runner.LiveListFunc = func(ctx context.Context, liveConn *models.RemoteConnection, query remotesync.LiveQuery) ([]remotesync.LiveMessage, error) {
			return []remotesync.LiveMessage{{
				ProviderMessageID: "live-1",
				Subject:           "unread",
				FromAddress:       "a@b.c",
				IsRead:            false,
				ReceivedAt:        assignment.AssignedAt.Add(time.Minute),
			}}, nil
		}
		runner.GraphMarkReadFunc = func(ctx context.Context, accessToken, messageID string) error {
			markCalls++
			return nil
		}
		runner.GraphTokenFunc = func(ctx context.Context, clientID, refreshToken, scope string) (remotesync.TokenRefreshResult, error) {
			return remotesync.TokenRefreshResult{AccessToken: "access"}, nil
		}
	}
	context, recorder := remoteContext(http.MethodGet, "/api/remote-mail/next?email=pool-next@outlook.com", nil, assignee)
	handler.nextRemoteMail(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	body := recorder.Body.String()
	if strings.Contains(body, "enc:refresh") || strings.Contains(strings.ToLower(body), "secret_cipher") {
		t.Fatalf("leaked secret: %s", body)
	}
	var env struct {
		Data struct {
			HasEmail bool   `json:"has_email"`
			Source   string `json:"source"`
			Message  struct {
				ProviderMessageID string `json:"provider_message_id"`
			} `json:"message"`
		} `json:"data"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &env); err != nil {
		t.Fatal(err)
	}
	if !env.Data.HasEmail || env.Data.Source != "live" || env.Data.Message.ProviderMessageID != "live-1" {
		t.Fatalf("unexpected next payload: %#v body=%s", env.Data, body)
	}
	if markCalls != 0 {
		t.Fatalf("GraphMarkReadFunc calls=%d", markCalls)
	}
	var claimCount int64
	handler.DB.Model(&models.RemoteLiveMailClaim{}).
		Where("remote_connection_id = ? AND provider_message_id = ? AND access_generation = ?", conn.ID, "live-1", assignment.Generation).
		Count(&claimCount)
	if claimCount != 1 {
		t.Fatalf("expected live claim for generation %d, count=%d", assignment.Generation, claimCount)
	}
}

func TestNextRemoteMailSelfBoundStillMarkReads(t *testing.T) {
	handler, user, _ := newRemoteHandlerTest(t)
	conn := models.RemoteConnection{
		OwnerID: user.ID, ProviderKind: "microsoft_graph", Address: "self-next@outlook.com",
		SecretKind: "oauth_refresh", SecretCipher: "enc:refresh", ClientID: "client", Status: "healthy",
	}
	if err := handler.DB.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	markCalls := 0
	handler.remoteSyncRunnerHook = func(runner *remotesync.Runner) {
		runner.LiveListFunc = func(ctx context.Context, liveConn *models.RemoteConnection, query remotesync.LiveQuery) ([]remotesync.LiveMessage, error) {
			return []remotesync.LiveMessage{{
				ProviderMessageID: "live-self",
				Subject:           "unread",
				FromAddress:       "a@b.c",
				IsRead:            false,
			}}, nil
		}
		runner.GraphMarkReadFunc = func(ctx context.Context, accessToken, messageID string) error {
			markCalls++
			return nil
		}
		runner.GraphTokenFunc = func(ctx context.Context, clientID, refreshToken, scope string) (remotesync.TokenRefreshResult, error) {
			return remotesync.TokenRefreshResult{AccessToken: "access"}, nil
		}
	}
	context, recorder := remoteContext(http.MethodGet, "/api/remote-mail/next?email=self-next@outlook.com", nil, user)
	handler.nextRemoteMail(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	body := recorder.Body.String()
	if strings.Contains(body, "enc:refresh") || strings.Contains(strings.ToLower(body), "secret_cipher") {
		t.Fatalf("leaked secret: %s", body)
	}
	var env struct {
		Data struct {
			HasEmail bool   `json:"has_email"`
			Source   string `json:"source"`
			Message  struct {
				ProviderMessageID string `json:"provider_message_id"`
			} `json:"message"`
		} `json:"data"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &env); err != nil {
		t.Fatal(err)
	}
	if !env.Data.HasEmail || env.Data.Source != "live" || env.Data.Message.ProviderMessageID != "live-self" {
		t.Fatalf("unexpected next payload: %#v body=%s", env.Data, body)
	}
	if markCalls != 1 {
		t.Fatalf("GraphMarkReadFunc calls=%d", markCalls)
	}
}
