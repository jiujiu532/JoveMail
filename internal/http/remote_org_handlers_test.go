package httpapi

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"testing"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	"jovemail/internal/models"
	"jovemail/internal/remotesync"
	"jovemail/internal/secret"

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

func TestSyncRemoteConnectionRejectsOtherOwner(t *testing.T) {
	handler, user, other := newRemoteHandlerTest(t)
	theirs := models.RemoteConnection{OwnerID: other.ID, ProviderKind: "gmail_imap", Address: "theirs@gmail.com", SecretCipher: "enc:app-pass"}
	if err := handler.DB.Create(&theirs).Error; err != nil {
		t.Fatal(err)
	}
	handler.remoteSyncRunnerHook = func(runner *remotesync.Runner) {
		runner.IMAPFetchFunc = func(host, userName, pass string, limit int) ([]remotesync.IMAPMessage, error) {
			t.Error("provider sync must not run for a foreign connection")
			return nil, fmt.Errorf("unexpected imap fetch")
		}
	}

	context, recorder := remoteContext(http.MethodPost, "/?family=gmail", nil, user)
	context.Params = gin.Params{{Key: "id", Value: strconv.FormatUint(uint64(theirs.ID), 10)}}
	handler.syncRemoteConnection(context)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("cross-owner sync status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	if !strings.Contains(recorder.Body.String(), "connection not found") {
		t.Fatalf("body=%s", recorder.Body.String())
	}
}

func TestRemoteBulkSyncFailClosedMineTheirsWrongFamily(t *testing.T) {
	handler, user, other := newRemoteHandlerTest(t)
	mine := models.RemoteConnection{OwnerID: user.ID, ProviderKind: "gmail_imap", Address: "mine@gmail.com"}
	theirs := models.RemoteConnection{OwnerID: other.ID, ProviderKind: "gmail_imap", Address: "theirs@gmail.com", SecretCipher: "enc:app-pass"}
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
	handler.remoteSyncRunnerHook = func(runner *remotesync.Runner) {
		runner.IMAPFetchFunc = func(host, userName, pass string, limit int) ([]remotesync.IMAPMessage, error) {
			t.Error("provider sync must not run when secret is missing")
			return nil, fmt.Errorf("unexpected imap fetch")
		}
	}

	body := []byte(`{"connection_ids":[` +
		strconv.FormatUint(uint64(mine.ID), 10) + `,` +
		strconv.FormatUint(uint64(theirs.ID), 10) + `,` +
		strconv.FormatUint(uint64(outlook.ID), 10) + `]}`)
	context, recorder := remoteContext(http.MethodPost, "/?family=gmail", body, user)
	handler.bulkSyncRemoteConnections(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	results := decodeBulkResults(t, recorder.Body.Bytes())
	if len(results) != 3 {
		t.Fatalf("results=%d body=%s", len(results), recorder.Body.String())
	}
	if results[0].ConnectionID != mine.ID || results[0].Status == "not_found" {
		t.Fatalf("mine=%+v", results[0])
	}
	if results[0].Status != "reauthorization_required" {
		t.Fatalf("mine status=%q want reauthorization_required (no provider I/O)", results[0].Status)
	}
	if results[1].ConnectionID != theirs.ID || results[1].Status != "not_found" {
		t.Fatalf("theirs=%+v", results[1])
	}
	if results[2].ConnectionID != outlook.ID || results[2].Status != "not_found" {
		t.Fatalf("outlook=%+v", results[2])
	}
}

func TestPoolAssigneeManagementOperationsFailClosed(t *testing.T) {
	handler, inventoryOwner, assignee := newRemoteHandlerTest(t)
	if err := handler.DB.AutoMigrate(&models.ShareLink{}); err != nil {
		t.Fatal(err)
	}
	poolConn, _ := seedAssignedPoolConnection(t, handler, inventoryOwner, assignee, models.RemoteConnection{
		ProviderKind: "gmail_imap",
		Address:      "pool@gmail.com",
		SecretCipher: "enc:pool-secret",
		SecretKind:   "app_password",
		ClientID:     "must-not-leak",
		Note:         "inventory-only note",
		LastError:    "token=supersecret",
	}, 2)
	id := strconv.FormatUint(uint64(poolConn.ID), 10)
	handler.remoteSyncRunnerHook = func(runner *remotesync.Runner) {
		runner.IMAPFetchFunc = func(host, userName, pass string, limit int) ([]remotesync.IMAPMessage, error) {
			t.Error("provider sync must not run for pool inventory management")
			return nil, fmt.Errorf("unexpected imap fetch")
		}
	}

	context, recorder := remoteContext(http.MethodGet, "/?family=gmail", nil, assignee)
	context.Params = gin.Params{{Key: "id", Value: id}}
	handler.listRemoteMessages(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("assignee read status=%d body=%s", recorder.Code, recorder.Body.String())
	}

	context, recorder = remoteContext(http.MethodPost, "/?family=gmail", nil, assignee)
	context.Params = gin.Params{{Key: "id", Value: id}}
	handler.syncRemoteConnection(context)
	if recorder.Code != http.StatusNotFound || !strings.Contains(recorder.Body.String(), "connection not found") {
		t.Fatalf("sync status/body=%d %s", recorder.Code, recorder.Body.String())
	}

	context, recorder = remoteContext(http.MethodDelete, "/?family=gmail", nil, assignee)
	context.Params = gin.Params{{Key: "id", Value: id}}
	handler.deleteRemoteConnection(context)
	if recorder.Code != http.StatusNotFound || !strings.Contains(recorder.Body.String(), "connection not found") {
		t.Fatalf("delete status/body=%d %s", recorder.Code, recorder.Body.String())
	}

	context, recorder = remoteContext(http.MethodPatch, "/?family=gmail", []byte(`{"display_name":"hijack"}`), assignee)
	context.Params = gin.Params{{Key: "id", Value: id}}
	handler.patchRemoteConnectionMeta(context)
	if recorder.Code != http.StatusNotFound || !strings.Contains(recorder.Body.String(), "connection not found") {
		t.Fatalf("patch status/body=%d %s", recorder.Code, recorder.Body.String())
	}

	context, recorder = remoteContext(http.MethodPut, "/?family=gmail", []byte(`{"aliases":["alias@gmail.com"]}`), assignee)
	context.Params = gin.Params{{Key: "id", Value: id}}
	handler.replaceRemoteAliases(context)
	if recorder.Code != http.StatusNotFound || !strings.Contains(recorder.Body.String(), "connection not found") {
		t.Fatalf("aliases status/body=%d %s", recorder.Code, recorder.Body.String())
	}

	context, recorder = remoteContext(http.MethodGet, "/?family=gmail", nil, assignee)
	context.Params = gin.Params{{Key: "id", Value: id}}
	handler.listRemoteAliases(context)
	if recorder.Code != http.StatusNotFound || !strings.Contains(recorder.Body.String(), "connection not found") {
		t.Fatalf("aliases GET status/body=%d %s", recorder.Code, recorder.Body.String())
	}

	// 自绑 owner 对自己的连接仍可读别名列表。
	selfBound := models.RemoteConnection{OwnerID: assignee.ID, ProviderKind: "gmail_imap", Address: "own@gmail.com"}
	if err := handler.DB.Create(&selfBound).Error; err != nil {
		t.Fatal(err)
	}
	ownAlias := models.RemoteAlias{RemoteConnectionID: selfBound.ID, OwnerID: assignee.ID, NormalizedAddress: "own-alias@gmail.com"}
	if err := handler.DB.Create(&ownAlias).Error; err != nil {
		t.Fatal(err)
	}
	context, recorder = remoteContext(http.MethodGet, "/?family=gmail", nil, assignee)
	context.Params = gin.Params{{Key: "id", Value: strconv.FormatUint(uint64(selfBound.ID), 10)}}
	handler.listRemoteAliases(context)
	if recorder.Code != http.StatusOK || !strings.Contains(recorder.Body.String(), "own-alias@gmail.com") {
		t.Fatalf("self-bound aliases GET status/body=%d %s", recorder.Code, recorder.Body.String())
	}

	context, recorder = remoteContext(http.MethodPost, "/?family=gmail", []byte(`{"client_id":"x","refresh_token":"y"}`), assignee)
	context.Params = gin.Params{{Key: "id", Value: id}}
	handler.updateRemoteCredentials(context)
	if recorder.Code != http.StatusNotFound || !strings.Contains(recorder.Body.String(), "connection not found") {
		t.Fatalf("credentials status/body=%d %s", recorder.Code, recorder.Body.String())
	}

	bulkBody := []byte(`{"connection_ids":[` + id + `]}`)
	context, recorder = remoteContext(http.MethodPost, "/?family=gmail", bulkBody, assignee)
	handler.bulkSyncRemoteConnections(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("bulk sync status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	syncResults := decodeBulkResults(t, recorder.Body.Bytes())
	if len(syncResults) != 1 || syncResults[0].Status != "not_found" {
		t.Fatalf("bulk sync=%+v", syncResults)
	}

	context, recorder = remoteContext(http.MethodPost, "/?family=gmail", bulkBody, assignee)
	handler.bulkDeleteRemoteConnections(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("bulk delete status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	deleteResults := decodeBulkResults(t, recorder.Body.Bytes())
	if len(deleteResults) != 1 || deleteResults[0].Status != "not_found" {
		t.Fatalf("bulk delete=%+v", deleteResults)
	}
	var still models.RemoteConnection
	if err := handler.DB.First(&still, poolConn.ID).Error; err != nil {
		t.Fatalf("pool connection removed: %v", err)
	}

	shareBody := []byte(`{"resource_type":"remote_connection","remote_connection_id":` + id + `}`)
	context, recorder = remoteContext(http.MethodPost, "/", shareBody, assignee)
	handler.createShareLink(context)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("share status=%d body=%s", recorder.Code, recorder.Body.String())
	}

	password := "export-pass-123"
	hash, err := auth.HashSecret(password)
	if err != nil {
		t.Fatal(err)
	}
	assignee.PasswordHash = hash
	if err := handler.DB.Model(assignee).Update("password_hash", hash).Error; err != nil {
		t.Fatal(err)
	}
	context, recorder = remoteContext(http.MethodPost, "/", []byte(`{"login_password":"`+password+`"}`), assignee)
	handler.verifyRemoteExportPassword(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("verify status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var verifyEnv struct {
		Data struct {
			VerifyToken string `json:"verify_token"`
		} `json:"data"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &verifyEnv); err != nil {
		t.Fatal(err)
	}
	exportBody := []byte(fmt.Sprintf(`{"ids":[%s],"verify_token":%q}`, id, verifyEnv.Data.VerifyToken))
	context, recorder = remoteContext(http.MethodPost, "/?family=gmail", exportBody, assignee)
	handler.exportSelectedRemoteConnections(context)
	if recorder.Code != http.StatusBadRequest || !strings.Contains(recorder.Body.String(), "no exportable connections") {
		t.Fatalf("export status/body=%d %s", recorder.Code, recorder.Body.String())
	}
	if strings.Contains(recorder.Body.String(), "pool-secret") || strings.Contains(recorder.Body.String(), "enc:") {
		t.Fatalf("export leaked secret: %s", recorder.Body.String())
	}
}

func TestPoolAssigneeConnectionDTORedactsSecretsAndOwner(t *testing.T) {
	handler, inventoryOwner, assignee := newRemoteHandlerTest(t)
	poolConn, _ := seedAssignedPoolConnection(t, handler, inventoryOwner, assignee, models.RemoteConnection{
		ProviderKind:   "gmail_imap",
		Address:        "assigned@gmail.com",
		DisplayName:    "Assigned inbox",
		SecretCipher:   "enc:pool-secret",
		SecretKind:     "app_password",
		ClientID:       "must-not-leak",
		Note:           "inventory-only note",
		LastError:      "refresh failed token=supersecret",
		ProxyURLCipher: "enc:http://user:s3cret@proxy.example:8080",
		ScopesJSON:     "Mail.Read",
		Resource:       "https://graph.microsoft.com",
	}, 3)

	context, recorder := remoteContext(http.MethodGet, "/?family=gmail", nil, assignee)
	handler.listRemoteConnections(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("assignee list status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	payload := recorder.Body.String()
	for _, leak := range []string{
		"pool-secret", "secret_cipher", "proxy_url_cipher", "s3cret",
		"must-not-leak", "inventory-only note", "supersecret", "Mail.Read",
		"https://graph.microsoft.com",
	} {
		if strings.Contains(payload, leak) {
			t.Fatalf("assignee list leaked %q: %s", leak, payload)
		}
	}
	dtos := decodeRemoteConnectionDTOs(t, recorder.Body.Bytes())
	if len(dtos) != 1 {
		t.Fatalf("assignee list=%+v", dtos)
	}
	dto := dtos[0]
	if dto.ID != poolConn.ID || dto.AccessMode != models.RemoteAccessModePool || dto.Address != poolConn.Address {
		t.Fatalf("dto=%+v", dto)
	}
	if dto.OwnerID != 0 || dto.HasSecret || dto.ProxyURLSet || dto.Note != "" || dto.LastError != "" || dto.ClientID != "" || dto.SecretKind != "" || dto.ScopesJSON != "" || dto.Resource != "" {
		t.Fatalf("pool dto not redacted: %+v", dto)
	}

	context, recorder = remoteContext(http.MethodGet, "/?family=gmail", nil, inventoryOwner)
	handler.listRemoteConnections(context)
	if recorder.Code != http.StatusOK {
		t.Fatalf("inventory owner list status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	ownerDTOs := decodeRemoteConnectionDTOs(t, recorder.Body.Bytes())
	if len(ownerDTOs) != 0 {
		t.Fatalf("inventory owner list leaked pool rows: %+v", ownerDTOs)
	}
}

func decodeBulkResults(t *testing.T, body []byte) []remoteBulkItemResult {
	t.Helper()
	var envelope struct {
		Data struct {
			Results []remoteBulkItemResult `json:"results"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		t.Fatalf("decode bulk: %v body=%s", err, string(body))
	}
	return envelope.Data.Results
}

func decodeRemoteConnectionDTOs(t *testing.T, body []byte) []remoteConnectionDTO {
	t.Helper()
	var envelope struct {
		Data []remoteConnectionDTO `json:"data"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		t.Fatalf("decode connections: %v body=%s", err, string(body))
	}
	return envelope.Data
}

func TestOpenSecretBlocksEncPrefixOutsideDevMode(t *testing.T) {
	ciph, err := secret.New("open-secret-test-key-0123456789")
	if err != nil {
		t.Fatal(err)
	}
	sealed, err := ciph.Seal("real-secret")
	if err != nil {
		t.Fatal(err)
	}

	prodHandler := &Handler{Config: config.Config{DevMode: false}, Secrets: ciph}
	if got := prodHandler.openSecret(sealed); got != "real-secret" {
		t.Fatalf("prod openSecret(v1) = %q, want real-secret", got)
	}
	if got := prodHandler.openSecret("enc:should-be-blocked"); got != "" {
		t.Fatalf("prod openSecret(enc:) = %q, want empty", got)
	}

	devHandler := &Handler{Config: config.Config{DevMode: true}, Secrets: ciph}
	if got := devHandler.openSecret("enc:dev-allowed"); got != "dev-allowed" {
		t.Fatalf("dev openSecret(enc:) = %q, want dev-allowed", got)
	}
	if got := devHandler.openSecret(sealed); got != "real-secret" {
		t.Fatalf("dev openSecret(v1) = %q, want real-secret", got)
	}
}

func TestRemoteConnectionWriteSanitizesRawDBErrors(t *testing.T) {
	handler, user, _ := newRemoteHandlerTest(t)
	conn := models.RemoteConnection{
		OwnerID: user.ID, ProviderKind: "gmail_imap", Address: "existing@gmail.com", SecretCipher: "enc:pass",
	}
	if err := handler.DB.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}

	// 破坏 tag 关联表以模拟底层 DB 错误，验证不会向客户端泄露 SQL / 表名错误原文。
	if err := handler.DB.Migrator().DropTable(&models.RemoteConnectionTagJoin{}); err != nil {
		t.Fatal(err)
	}

	patchCtx, patchRec := remoteContext(http.MethodPatch, "/?family=gmail", []byte(`{"tag_ids":[1]}`), user)
	patchCtx.Params = gin.Params{{Key: "id", Value: strconv.FormatUint(uint64(conn.ID), 10)}}
	handler.patchRemoteConnectionMeta(patchCtx)
	if patchRec.Code != http.StatusBadRequest {
		t.Fatalf("patch status = %d body=%s", patchRec.Code, patchRec.Body.String())
	}
	if strings.Contains(strings.ToLower(patchRec.Body.String()), "no such table") || strings.Contains(patchRec.Body.String(), "remote_connection_tag_joins") {
		t.Fatalf("patchRemoteConnectionMeta leaked raw DB error: %s", patchRec.Body.String())
	}
	if !strings.Contains(patchRec.Body.String(), "failed to update remote connection") {
		t.Fatalf("patchRemoteConnectionMeta body = %s, want sanitized error", patchRec.Body.String())
	}

	// 通过 SQLite BEFORE INSERT 触发器模拟非唯一底层 DB 错误，验证 createRemoteConnection 与
	// batchImportRemoteConnections 均脱敏，不泄露触发器/SQL 错误原文。
	if err := handler.DB.Exec(`
CREATE TRIGGER fail_remote_connection_insert
BEFORE INSERT ON remote_connections
BEGIN
  SELECT RAISE(ABORT, 'simulated sqlite internal trigger failure');
END;`).Error; err != nil {
		t.Fatal(err)
	}
	createCtx, createRec := remoteContext(http.MethodPost, "/?family=gmail", []byte(`{"provider_kind":"gmail_imap","address":"new@gmail.com","secret":"app-pass"}`), user)
	handler.createRemoteConnection(createCtx)
	if createRec.Code != http.StatusBadRequest {
		t.Fatalf("create status = %d body=%s", createRec.Code, createRec.Body.String())
	}
	if strings.Contains(strings.ToLower(createRec.Body.String()), "simulated sqlite internal trigger failure") {
		t.Fatalf("createRemoteConnection leaked raw DB error: %s", createRec.Body.String())
	}
	if !strings.Contains(createRec.Body.String(), "failed to create remote connection") {
		t.Fatalf("createRemoteConnection body = %s, want sanitized error", createRec.Body.String())
	}

	batchCtx, batchRec := remoteContext(http.MethodPost, "/?family=gmail", []byte(`{"connections":[{"provider_kind":"gmail_imap","address":"batch@gmail.com","secret":"app-pass"}]}`), user)
	handler.batchImportRemoteConnections(batchCtx)
	if batchRec.Code != http.StatusCreated {
		t.Fatalf("batch status = %d body=%s", batchRec.Code, batchRec.Body.String())
	}
	if strings.Contains(strings.ToLower(batchRec.Body.String()), "simulated sqlite internal trigger failure") {
		t.Fatalf("batchImportRemoteConnections leaked raw DB error: %s", batchRec.Body.String())
	}
	if !strings.Contains(batchRec.Body.String(), "failed to create remote connection") {
		t.Fatalf("batchImportRemoteConnections body = %s, want sanitized error", batchRec.Body.String())
	}
}
