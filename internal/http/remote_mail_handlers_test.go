package httpapi

import (
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"jovemail/internal/models"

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
	// nextRemoteMail will try live fetch without secrets; resolve path is enough via resolve helper
	resolved, ok := handler.resolveRemoteConnectionForActor(context, user)
	if !ok || resolved.ID != conn.ID {
		t.Fatalf("expected resolve ok, got %#v status=%d", resolved, recorder.Code)
	}

	// other owner cannot resolve
	contextOther, _ := remoteContext(http.MethodGet, "/api/remote-mail?email=alias@example.com", nil, other)
	if _, ok := handler.resolveRemoteConnectionForActor(contextOther, other); ok {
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
	context, recorder := remoteContext(http.MethodPost, "/", []byte(`{"message_ids":["m1"]}`), user)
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
