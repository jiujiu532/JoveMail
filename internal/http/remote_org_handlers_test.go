package httpapi

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"testing"

	"jovemail/internal/models"
	"jovemail/internal/remotesync"

	"github.com/gin-gonic/gin"
)

func TestRemoteGroupFamilyIsolationAndSetNull(t *testing.T) {
	handler, user, other := newRemoteHandlerTest(t)
	if err := handler.DB.AutoMigrate(&models.RemoteConnectionGroup{}, &models.RemoteConnectionTag{}, &models.RemoteConnectionTagJoin{}); err != nil {
		t.Fatal(err)
	}
	group := models.RemoteConnectionGroup{OwnerID: user.ID, Family: models.RemoteFamilyGmail, Name: "工作"}
	if err := handler.DB.Create(&group).Error; err != nil {
		t.Fatal(err)
	}
	connection := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "gmail_imap", Address: "a@gmail.com", GroupID: &group.ID}
	if err := handler.DB.Create(&connection).Error; err != nil {
		t.Fatal(err)
	}

	context, recorder := remoteContext(http.MethodGet, "/?family=gmail", nil, other)
	handler.listRemoteGroups(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d", recorder.Code)
	}
	var listEnvelope struct {
		Data []models.RemoteConnectionGroup `json:"data"`
	}
	_ = json.Unmarshal(recorder.Body.Bytes(), &listEnvelope)
	if len(listEnvelope.Data) != 0 {
		t.Fatalf("other user saw %d groups", len(listEnvelope.Data))
	}

	context, recorder = remoteContext(http.MethodDelete, "/", nil, user)
	context.Params = gin.Params{{Key: "id", Value: strconv.FormatUint(uint64(group.ID), 10)}}
	handler.deleteRemoteGroup(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete status = %d body=%s", recorder.Code, recorder.Body.String())
	}
	var reloaded models.RemoteConnection
	if err := handler.DB.First(&reloaded, connection.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reloaded.GroupID != nil {
		t.Fatalf("group_id = %v, want nil", reloaded.GroupID)
	}
}

func TestRemoteBatchImportPartialAndRedaction(t *testing.T) {
	handler, user, _ := newRemoteHandlerTest(t)
	body := []byte(`{"connections":[
		{"provider_kind":"gmail_imap","address":"ok@gmail.com","secret":"app-pass"},
		{"provider_kind":"microsoft_graph","address":"x@outlook.com","secret":"token"},
		{"provider_kind":"gmail_imap","address":"","secret":"x"}
	]}`)
	context, recorder := remoteContext(http.MethodPost, "/?family=gmail", body, user)
	handler.batchImportRemoteConnections(context)
	if recorder.Code != http.StatusCreated {
		t.Fatalf("status = %d body=%s", recorder.Code, recorder.Body.String())
	}
	payload := recorder.Body.String()
	if strings.Contains(payload, "app-pass") || strings.Contains(payload, "secret_cipher") {
		t.Fatalf("response leaked secret material: %s", payload)
	}
	var envelope struct {
		Data struct {
			Results []remoteBatchItemResult `json:"results"`
		} `json:"data"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	if len(envelope.Data.Results) != 3 {
		t.Fatalf("results = %d", len(envelope.Data.Results))
	}
	if envelope.Data.Results[0].Status != "created" {
		t.Fatalf("first = %+v", envelope.Data.Results[0])
	}
	var created models.RemoteConnection
	if err := handler.DB.Where("address = ?", "ok@gmail.com").First(&created).Error; err != nil {
		t.Fatal(err)
	}
	if created.AccessMode != models.RemoteAccessModeSelfBound {
		t.Fatalf("created access_mode = %q, want %q", created.AccessMode, models.RemoteAccessModeSelfBound)
	}
	if envelope.Data.Results[1].Status != "invalid" {
		t.Fatalf("second should reject cross-family: %+v", envelope.Data.Results[1])
	}
	if envelope.Data.Results[2].Status != "invalid" {
		t.Fatalf("third = %+v", envelope.Data.Results[2])
	}
}

func TestRemoteBulkDeleteFailClosed(t *testing.T) {
	handler, user, other := newRemoteHandlerTest(t)
	if err := handler.DB.AutoMigrate(
		&models.MessageAttachment{},
		&models.ExtractionResult{},
		&models.ShareLink{},
		&models.ShareLinkAccessLog{},
		&models.RemoteConnectionTagJoin{},
	); err != nil {
		t.Fatal(err)
	}
	mine := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "gmail_imap", Address: "mine@gmail.com"}
	theirs := models.RemoteConnection{OwnerID: other.ID, ProviderKind: "gmail_imap", Address: "theirs@gmail.com"}
	outlook := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "microsoft_graph", Address: "me@outlook.com"}
	if err := handler.DB.Create(&mine).Error; err != nil {
		t.Fatal(err)
	}
	if err := handler.DB.Create(&theirs).Error; err != nil {
		t.Fatal(err)
	}
	if err := handler.DB.Create(&outlook).Error; err != nil {
		t.Fatal(err)
	}
	body := []byte(`{"connection_ids":[` +
		strconv.FormatUint(uint64(mine.ID), 10) + `,` +
		strconv.FormatUint(uint64(theirs.ID), 10) + `,` +
		strconv.FormatUint(uint64(outlook.ID), 10) + `]}`)
	context, recorder := remoteContext(http.MethodPost, "/?family=gmail", body, user)
	handler.bulkDeleteRemoteConnections(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d body=%s", recorder.Code, recorder.Body.String())
	}
	var envelope struct {
		Data struct {
			Results []remoteBulkItemResult `json:"results"`
		} `json:"data"`
	}
	_ = json.Unmarshal(recorder.Body.Bytes(), &envelope)
	if len(envelope.Data.Results) != 3 {
		t.Fatalf("results = %d", len(envelope.Data.Results))
	}
	if envelope.Data.Results[0].Status != "deleted" {
		t.Fatalf("mine = %+v", envelope.Data.Results[0])
	}
	if envelope.Data.Results[1].Status != "not_found" {
		t.Fatalf("theirs = %+v", envelope.Data.Results[1])
	}
	if envelope.Data.Results[2].Status != "not_found" {
		t.Fatalf("outlook = %+v", envelope.Data.Results[2])
	}
	var theirsCount int64
	handler.DB.Model(&models.RemoteConnection{}).Where("id = ?", theirs.ID).Count(&theirsCount)
	if theirsCount != 1 {
		t.Fatalf("foreign connection deleted")
	}
}

func TestRemoteConnectionProxyURLSealedAndMasked(t *testing.T) {
	handler, user, _ := newRemoteHandlerTest(t)

	// Create with proxy URL containing password + {mail}.
	body := []byte(`{"provider_kind":"gmail_imap","address":"ops@gmail.com","secret":"app-pass","proxy_url":"http://{mail}:s3cret@proxy.example:8080"}`)
	context, recorder := remoteContext(http.MethodPost, "/?family=gmail", body, user)
	handler.createRemoteConnection(context)
	if recorder.Code != http.StatusCreated {
		t.Fatalf("create status = %d body=%s", recorder.Code, recorder.Body.String())
	}
	payload := recorder.Body.String()
	if strings.Contains(payload, "s3cret") || strings.Contains(payload, "proxy_url_cipher") {
		t.Fatalf("create response leaked proxy secret: %s", payload)
	}
	var createEnvelope struct {
		Data remoteConnectionDTO `json:"data"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &createEnvelope); err != nil {
		t.Fatal(err)
	}
	if !createEnvelope.Data.ProxyURLSet {
		t.Fatalf("proxy_url_set = false")
	}
	if createEnvelope.Data.AccessMode != models.RemoteAccessModeSelfBound {
		t.Fatalf("access_mode = %q, want %q", createEnvelope.Data.AccessMode, models.RemoteAccessModeSelfBound)
	}
	if createEnvelope.Data.ProxyURLDisplay == "" || strings.Contains(createEnvelope.Data.ProxyURLDisplay, "s3cret") {
		t.Fatalf("proxy_url_display = %q", createEnvelope.Data.ProxyURLDisplay)
	}

	var stored models.RemoteConnection
	if err := handler.DB.First(&stored, createEnvelope.Data.ID).Error; err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(stored.ProxyURLCipher) == "" {
		t.Fatal("proxy cipher not stored")
	}
	if strings.Contains(stored.ProxyURLCipher, "s3cret") && !strings.HasPrefix(stored.ProxyURLCipher, "enc:") && !strings.HasPrefix(stored.ProxyURLCipher, "v1:") {
		t.Fatalf("proxy stored as plaintext without seal prefix: %q", stored.ProxyURLCipher)
	}

	// Patch clear proxy.
	patchBody := []byte(`{"clear_proxy":true}`)
	context, recorder = remoteContext(http.MethodPatch, "/?family=gmail", patchBody, user)
	context.Params = gin.Params{{Key: "id", Value: strconv.FormatUint(uint64(stored.ID), 10)}}
	handler.patchRemoteConnectionMeta(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("patch status = %d body=%s", recorder.Code, recorder.Body.String())
	}
	if err := handler.DB.First(&stored, stored.ID).Error; err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(stored.ProxyURLCipher) != "" {
		t.Fatalf("proxy not cleared: %q", stored.ProxyURLCipher)
	}

	// Invalid proxy rejected.
	bad := []byte(`{"provider_kind":"gmail_imap","address":"bad@gmail.com","secret":"x","proxy_url":"ftp://proxy.example"}`)
	context, recorder = remoteContext(http.MethodPost, "/?family=gmail", bad, user)
	handler.createRemoteConnection(context)
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("invalid proxy status = %d body=%s", recorder.Code, recorder.Body.String())
	}
}

func TestManagedRemoteFamilyQueryRejectsRegisteredPresets(t *testing.T) {
	handler, user, _ := newRemoteHandlerTest(t)

	context, recorder := remoteContext(http.MethodGet, "/?family=icloud", nil, user)
	handler.listRemoteConnections(context)
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("icloud list status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	if !strings.Contains(recorder.Body.String(), "family must be gmail or outlook") {
		t.Fatalf("list body=%s", recorder.Body.String())
	}

	body := []byte(`{"provider_kind":"icloud_imap","address":"user@icloud.com","secret":"app-pass"}`)
	context, recorder = remoteContext(http.MethodPost, "/?family=icloud", body, user)
	handler.createRemoteConnection(context)
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("icloud create status=%d body=%s", recorder.Code, recorder.Body.String())
	}

	var count int64
	if err := handler.DB.Model(&models.RemoteConnection{}).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("unexpected connections created: %d", count)
	}
}

func TestCreateRemoteConnectionRejectsCrossFamilyPreset(t *testing.T) {
	handler, user, _ := newRemoteHandlerTest(t)
	body := []byte(`{"provider_kind":"icloud_imap","address":"user@icloud.com","secret":"app-pass"}`)
	context, recorder := remoteContext(http.MethodPost, "/?family=gmail", body, user)
	handler.createRemoteConnection(context)
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	if !strings.Contains(recorder.Body.String(), "provider_kind does not belong to requested family") {
		t.Fatalf("body=%s", recorder.Body.String())
	}
}
