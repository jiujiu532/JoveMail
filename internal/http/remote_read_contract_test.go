package httpapi

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"jovemail/internal/models"

	"github.com/gin-gonic/gin"
)

func TestRemoteImportedCapabilitiesAndPartialRead(t *testing.T) {
	h, user, other := newRemoteHandlerTest(t)
	c := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "gmail_imap", Address: "fixture@example.test"}
	foreign := models.RemoteConnection{OwnerID: other.ID, ProviderKind: "gmail_imap", Address: "other@example.test"}
	for _, item := range []*models.RemoteConnection{&c, &foreign} {
		if err := h.DB.Create(item).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, msg := range []models.Message{
		{ID: "a", RemoteConnectionID: &c.ID, OwnerID: &user.ID, HeadersJSON: `{"x-jovemail-folder":["inbox"],"x-jovemail-body":["preview"]}`},
		{ID: "b", RemoteConnectionID: &foreign.ID, OwnerID: &other.ID},
		{ID: "legacy", RemoteConnectionID: &c.ID, OwnerID: &user.ID},
	} {
		if err := h.DB.Create(&msg).Error; err != nil {
			t.Fatal(err)
		}
	}
	params := gin.Params{{Key: "id", Value: strconv.Itoa(int(c.ID))}}
	ctx, w := remoteContext(http.MethodPost, "/?family=gmail", []byte(`{"message_ids":["a","b","a","missing"]}`), user)
	ctx.Params = params
	h.bulkMarkRemoteMessagesRead(ctx)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"updated_ids":["a"]`) || !strings.Contains(w.Body.String(), `"failed_ids":["b","missing"]`) {
		t.Errorf("missing partial result: %s", w.Body.String())
	}
	var foreignMessage models.Message
	if err := h.DB.First(&foreignMessage, "id = ?", "b").Error; err != nil || foreignMessage.Seen {
		t.Fatal("foreign message changed")
	}
	for id, coverage := range map[string]string{"a": "preview", "legacy": "unknown"} {
		ctx, w := remoteContext(http.MethodGet, "/?family=gmail", nil, user)
		ctx.Params = append(params, gin.Param{Key: "message_id", Value: id})
		h.getRemoteMessage(ctx)
		var response struct {
			Data struct {
				Raw      *bool  `json:"raw_available"`
				Coverage string `json:"body_coverage"`
				Folder   string `json:"source_folder"`
			} `json:"data"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil {
			t.Fatal(err)
		}
		if w.Code != 200 || response.Data.Raw == nil || *response.Data.Raw || response.Data.Coverage != coverage || (id == "a" && response.Data.Folder != "inbox") {
			t.Errorf("wrong coverage for %s", id)
		}
	}
}

func TestRemoteCopyDownloadCapabilities(t *testing.T) {
	msg := models.Message{ID: "copy", RawStorageKey: "remote/raw.eml"}
	for _, store := range []bool{false, true} {
		attachments := attachmentMetadataDTOs([]models.MessageAttachment{
			{ID: "blob", MessageID: msg.ID, StorageKey: "remote/part"},
			{ID: "metadata", MessageID: msg.ID},
		})
		dto := remoteCopyDetail(msg, attachments, store)
		if dto.RawAvailable != store || len(dto.Attachments) != 2 || dto.Attachments[0].Downloadable != store || dto.Attachments[1].Downloadable {
			t.Errorf("incorrect remote download capabilities with store=%v", store)
		}
		for _, a := range dto.Attachments {
			if a.DownloadURL != "" {
				t.Errorf("unexpected first-party URL in remote copy with store=%v", store)
			}
		}
	}
}

func TestRemoteLeaseRejectsUnknownReceiptAndExpiredReads(t *testing.T) {
	h, owner, user := newRemoteHandlerTest(t)
	c, a := seedAssignedPoolConnection(t, h, owner, user, models.RemoteConnection{ProviderKind: "microsoft_graph", Address: "lease@example.test"}, 1)
	for _, id := range []string{"valid", "old", "missing", "unknown", "end", "multiple", "bad-time", "invalid-json"} {
		msg := models.Message{ID: id, RemoteConnectionID: &c.ID, OwnerID: &user.ID, RemoteAssignmentID: &a.ID, AccessGeneration: a.Generation}
		received := a.AssignedAt
		switch id {
		case "old":
			received = received.Add(-time.Second)
		case "end":
			received = received.Add(time.Hour)
		}
		msg.HeadersJSON = `{"x-jovemail-received-at":["` + received.UTC().Format(models.RemoteReceiptFormat) + `"]}`
		if id == "missing" {
			msg.HeadersJSON = ""
		}
		if id == "unknown" {
			msg.HeadersJSON = `{"x-jovemail-received-at":["unknown"]}`
		}
		switch id {
		case "invalid-json":
			msg.HeadersJSON = "{"
		case "multiple":
			msg.HeadersJSON = strings.Replace(msg.HeadersJSON, `"]`, `","unknown"]`, 1)
		case "bad-time":
			msg.HeadersJSON = `{"x-jovemail-received-at":["` + received.Add(time.Minute).UTC().Format(models.RemoteReceiptFormat)[:20] + `notanano0Z"]}`
		}
		if err := h.DB.Create(&msg).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := h.DB.Model(&a).Update("expires_at", a.AssignedAt.Add(time.Hour)).Error; err != nil {
		t.Fatal(err)
	}
	params := gin.Params{{Key: "id", Value: strconv.Itoa(int(c.ID))}}
	ctx, w := remoteContext(http.MethodGet, "/?family=outlook&page=1", nil, user)
	ctx.Params = params
	h.listRemoteMessages(ctx)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"total":1`) || !strings.Contains(w.Body.String(), `"id":"valid"`) {
		t.Fatalf("incorrect list: %s", w.Body.String())
	}
	if err := h.DB.Model(&a).Update("expires_at", time.Now().UTC().Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	for _, read := range []func(*gin.Context){h.listRemoteMessages, h.getRemoteMessage, h.getRemoteMailMessage, h.listRemoteLiveMessages, h.listRemoteLiveAttachments, h.downloadRemoteLiveMIME, h.downloadRemoteLiveAttachment, h.downloadRemoteMessageRaw, h.downloadRemoteMessageAttachment, h.downloadRemoteMessageAttachmentsZip, h.nextRemoteMail} {
		ctx, w := remoteContext(http.MethodGet, "/?family=outlook&email=lease@example.test", nil, user)
		ctx.Params = append(params, gin.Param{Key: "message_id", Value: "valid"})
		read(ctx)
		if w.Code != 404 {
			t.Errorf("expired read status=%d", w.Code)
		}
	}
}
