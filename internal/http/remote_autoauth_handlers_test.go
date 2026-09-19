package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"jovemail/internal/config"
	"jovemail/internal/models"
	"jovemail/internal/remotesync"

	"github.com/gin-gonic/gin"
)

func newAutoAuthHandlerTest(t *testing.T) (*Handler, *models.User, *models.User) {
	t.Helper()
	handler, user, other := newRemoteHandlerTest(t)
	if err := handler.DB.AutoMigrate(&models.RemoteAutoAuthJob{}, &models.RemoteAutoAuthItem{}, &models.AuditLog{}); err != nil {
		t.Fatal(err)
	}
	handler.Config.MicrosoftOAuthClientID = config.DefaultMicrosoftOAuthClientID
	handler.Config.MicrosoftOAuthRedirectURI = config.DefaultMicrosoftOAuthRedirectURI
	handler.autoAuthSkipRefreshTest = true
	handler.autoAuthExtractHook = func(ctx context.Context, email, password string, opts remotesync.ExtractGraphOptions) (remotesync.ExtractGraphTokenResult, error) {
		if password == "bad" {
			return remotesync.ExtractGraphTokenResult{}, remotesync.ClassifyAutoAuthError(fmt.Errorf("password incorrect"))
		}
		if opts.ProxyURL != "" && strings.Contains(opts.ProxyURL, "bad-proxy") {
			return remotesync.ExtractGraphTokenResult{}, remotesync.ClassifyAutoAuthError(fmt.Errorf("proxy dial failed"))
		}
		return remotesync.ExtractGraphTokenResult{
			RefreshToken: "rt-" + email,
			ClientID:     opts.ClientID,
		}, nil
	}
	return handler, user, other
}

func autoAuthJobParams(id uint) gin.Params {
	return gin.Params{{Key: "id", Value: strconv.FormatUint(uint64(id), 10)}}
}

func TestCreateRemoteAutoAuthJobRequiresOutlookFamily(t *testing.T) {
	handler, user, _ := newAutoAuthHandlerTest(t)
	body := []byte(`{"items":[{"email":"a@outlook.com","password":"p"}]}`)
	context, recorder := remoteContext(http.MethodPost, "/api/remote-connections/auto-auth-jobs?family=gmail", body, user)
	handler.createRemoteAutoAuthJob(context)
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	context2, recorder2 := remoteContext(http.MethodPost, "/api/remote-connections/auto-auth-jobs", body, user)
	handler.createRemoteAutoAuthJob(context2)
	if recorder2.Code != http.StatusBadRequest {
		t.Fatalf("missing family status=%d", recorder2.Code)
	}
}

func TestCreateRemoteAutoAuthJobRejectsOverLimit(t *testing.T) {
	handler, user, _ := newAutoAuthHandlerTest(t)
	items := make([]string, 0, 51)
	for i := 0; i < 51; i++ {
		items = append(items, fmt.Sprintf(`{"email":"u%d@outlook.com","password":"p"}`, i))
	}
	body := []byte(`{"items":[` + strings.Join(items, ",") + `]}`)
	context, recorder := remoteContext(http.MethodPost, "/api/remote-connections/auto-auth-jobs?family=outlook", body, user)
	handler.createRemoteAutoAuthJob(context)
	if recorder.Code != http.StatusBadRequest || !strings.Contains(recorder.Body.String(), "50") {
		t.Fatalf("status/body=%d %s", recorder.Code, recorder.Body.String())
	}
}

func TestCreateRemoteAutoAuthJobSucceedsAndOmitsSecrets(t *testing.T) {
	handler, user, other := newAutoAuthHandlerTest(t)
	body := []byte(`{"items":[{"email":"User@Outlook.com","password":"good-pass","proxy_url":"socks5://proxy.example:1080"}],"concurrency":2}`)
	context, recorder := remoteContext(http.MethodPost, "/api/remote-connections/auto-auth-jobs?family=outlook", body, user)
	handler.createRemoteAutoAuthJob(context)
	if recorder.Code != http.StatusCreated {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	raw := recorder.Body.String()
	if strings.Contains(raw, "good-pass") || strings.Contains(raw, "password_cipher") || strings.Contains(raw, "rt-user@outlook.com") {
		t.Fatalf("secret leak: %s", raw)
	}
	if !strings.Contains(raw, config.DefaultMicrosoftOAuthClientID) {
		t.Fatalf("expected default client_id: %s", raw)
	}

	deadline := time.Now().Add(3 * time.Second)
	var job models.RemoteAutoAuthJob
	for time.Now().Before(deadline) {
		_ = handler.DB.First(&job, "owner_id = ?", user.ID).Error
		if job.Status == "completed" || job.Status == "failed" || job.Status == "stopped" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if job.Status != "completed" || job.Succeeded != 1 {
		t.Fatalf("job=%+v", job)
	}
	var item models.RemoteAutoAuthItem
	if err := handler.DB.First(&item, "job_id = ?", job.ID).Error; err != nil {
		t.Fatal(err)
	}
	if item.Status != "succeeded" || item.PasswordCipher != "" || item.RemoteConnectionID == nil {
		t.Fatalf("item=%+v", item)
	}
	var conn models.RemoteConnection
	if err := handler.DB.First(&conn, *item.RemoteConnectionID).Error; err != nil {
		t.Fatal(err)
	}
	if conn.Address != "user@outlook.com" || conn.ProviderKind != "microsoft_graph" || conn.ClientID != config.DefaultMicrosoftOAuthClientID {
		t.Fatalf("conn=%+v", conn)
	}
	if conn.SecretCipher == "" {
		t.Fatalf("missing sealed secret")
	}

	contextGet, recorderGet := remoteContext(http.MethodGet, "/api/remote-connections/auto-auth-jobs/"+strconv.FormatUint(uint64(job.ID), 10)+"?family=outlook", nil, other)
	contextGet.Params = autoAuthJobParams(job.ID)
	handler.getRemoteAutoAuthJob(contextGet)
	if recorderGet.Code != http.StatusNotFound {
		t.Fatalf("other owner get status=%d", recorderGet.Code)
	}

	var logs []models.AuditLog
	_ = handler.DB.Where("action = ?", "remote.auto_auth").Find(&logs).Error
	if len(logs) == 0 {
		t.Fatal("expected audit")
	}
	if strings.Contains(logs[0].Metadata, "good-pass") {
		t.Fatalf("audit leaked password: %+v", logs[0])
	}
}

func TestCreateRemoteAutoAuthJobFailedItemPublicError(t *testing.T) {
	handler, user, _ := newAutoAuthHandlerTest(t)
	body := []byte(`{"items":[{"email":"bad@outlook.com","password":"bad"}]}`)
	context, recorder := remoteContext(http.MethodPost, "/api/remote-connections/auto-auth-jobs?family=outlook", body, user)
	handler.createRemoteAutoAuthJob(context)
	if recorder.Code != http.StatusCreated {
		t.Fatalf("status=%d %s", recorder.Code, recorder.Body.String())
	}
	var job models.RemoteAutoAuthJob
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		_ = handler.DB.First(&job, "owner_id = ?", user.ID).Error
		if job.Status == "completed" || job.Status == "failed" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	var item models.RemoteAutoAuthItem
	_ = handler.DB.First(&item, "job_id = ?", job.ID).Error
	if item.Status != "failed" || item.PublicError == "" {
		t.Fatalf("item=%+v", item)
	}
	if strings.Contains(item.PublicError, "bad@") || strings.Contains(item.PublicError, "password incorrect") && strings.Contains(item.PublicError, "https://") {
		t.Fatalf("public error too raw: %q", item.PublicError)
	}
	if item.PasswordCipher != "" {
		t.Fatalf("password cipher should be cleared: %q", item.PasswordCipher)
	}

	contextGet, recorderGet := remoteContext(http.MethodGet, "/api/remote-connections/auto-auth-jobs/"+strconv.FormatUint(uint64(job.ID), 10)+"?family=outlook", nil, user)
	contextGet.Params = autoAuthJobParams(job.ID)
	handler.getRemoteAutoAuthJob(contextGet)
	if recorderGet.Code != http.StatusOK {
		t.Fatalf("get status=%d", recorderGet.Code)
	}
	if strings.Contains(recorderGet.Body.String(), "password_cipher") {
		t.Fatalf("leaked: %s", recorderGet.Body.String())
	}
}

func TestStopRemoteAutoAuthJobOwnerAndFamily(t *testing.T) {
	handler, user, other := newAutoAuthHandlerTest(t)
	handler.autoAuthExtractHook = func(ctx context.Context, email, password string, opts remotesync.ExtractGraphOptions) (remotesync.ExtractGraphTokenResult, error) {
		time.Sleep(200 * time.Millisecond)
		return remotesync.ExtractGraphTokenResult{RefreshToken: "rt", ClientID: opts.ClientID}, nil
	}
	items := make([]string, 0, 5)
	for i := 0; i < 5; i++ {
		items = append(items, fmt.Sprintf(`{"email":"s%d@outlook.com","password":"p"}`, i))
	}
	body := []byte(`{"items":[` + strings.Join(items, ",") + `],"concurrency":1}`)
	context, recorder := remoteContext(http.MethodPost, "/api/remote-connections/auto-auth-jobs?family=outlook", body, user)
	handler.createRemoteAutoAuthJob(context)
	if recorder.Code != http.StatusCreated {
		t.Fatalf("create=%d %s", recorder.Code, recorder.Body.String())
	}
	var env struct {
		Data struct {
			ID uint `json:"id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &env); err != nil {
		t.Fatal(err)
	}
	c1, r1 := remoteContext(http.MethodPost, "/stop?family=gmail", nil, user)
	c1.Params = autoAuthJobParams(env.Data.ID)
	handler.stopRemoteAutoAuthJob(c1)
	if r1.Code != http.StatusBadRequest {
		t.Fatalf("wrong family stop=%d", r1.Code)
	}
	c2, r2 := remoteContext(http.MethodPost, "/stop?family=outlook", nil, other)
	c2.Params = autoAuthJobParams(env.Data.ID)
	handler.stopRemoteAutoAuthJob(c2)
	if r2.Code != http.StatusNotFound {
		t.Fatalf("other stop=%d", r2.Code)
	}
	c3, r3 := remoteContext(http.MethodPost, "/stop?family=outlook", nil, user)
	c3.Params = autoAuthJobParams(env.Data.ID)
	handler.stopRemoteAutoAuthJob(c3)
	if r3.Code != http.StatusOK {
		t.Fatalf("stop=%d %s", r3.Code, r3.Body.String())
	}
}

func TestUpsertAutoAuthConnectionPreservesExistingProxy(t *testing.T) {
	handler, user, _ := newAutoAuthHandlerTest(t)
	existingProxy, err := handler.sealProxyURL("socks5://keep.example:1080")
	if err != nil {
		t.Fatal(err)
	}
	conn := models.RemoteConnection{
		OwnerID:        user.ID,
		ProviderKind:   "microsoft_graph",
		Address:        "keep@outlook.com",
		Status:         "ready",
		SecretCipher:   "enc:old",
		SecretKind:     "oauth_refresh",
		ClientID:       "old-client",
		ProxyURLCipher: existingProxy,
	}
	if err := handler.DB.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	id, err := handler.upsertAutoAuthConnection(user.ID, "keep@outlook.com", "new-client", "new-refresh", "")
	if err != nil {
		t.Fatal(err)
	}
	if id != conn.ID {
		t.Fatalf("id=%d want %d", id, conn.ID)
	}
	var got models.RemoteConnection
	if err := handler.DB.First(&got, conn.ID).Error; err != nil {
		t.Fatal(err)
	}
	if got.ProxyURLCipher != existingProxy {
		t.Fatalf("proxy wiped: %q", got.ProxyURLCipher)
	}
	if got.ClientID != "new-client" || got.SecretCipher == "" || got.SecretCipher == "enc:old" {
		t.Fatalf("credentials not updated: %+v", got)
	}
}

func TestUpsertAutoAuthConnectionRejectsPoolInventory(t *testing.T) {
	handler, inventoryOwner, assignee := newAutoAuthHandlerTest(t)
	conn, _ := seedAssignedPoolConnection(t, handler, inventoryOwner, assignee, models.RemoteConnection{
		ProviderKind: "microsoft_graph",
		Address:      "pool-keep@outlook.com",
		Status:       "ready",
		SecretCipher: "enc:pool-inventory-secret",
		SecretKind:   "oauth_refresh",
		ClientID:     "inventory-client",
	}, 2)
	id, err := handler.upsertAutoAuthConnection(inventoryOwner.ID, "pool-keep@outlook.com", "hijack-client", "hijack-refresh", "")
	if err == nil {
		t.Fatal("expected pool inventory conflict")
	}
	if id != 0 {
		t.Fatalf("id=%d, want 0", id)
	}
	aa, ok := err.(*remotesync.AutoAuthError)
	if !ok || aa.Code != "conflict" {
		t.Fatalf("err=%v type=%T", err, err)
	}
	if !strings.Contains(err.Error(), "pool inventory") {
		t.Fatalf("err=%v", err)
	}
	var got models.RemoteConnection
	if dbErr := handler.DB.First(&got, conn.ID).Error; dbErr != nil {
		t.Fatal(dbErr)
	}
	if got.SecretCipher != "enc:pool-inventory-secret" {
		t.Fatalf("pool secret overwritten: %q", got.SecretCipher)
	}
	if got.ClientID != "inventory-client" || got.AccessMode != models.RemoteAccessModePool {
		t.Fatalf("pool row mutated: %+v", got)
	}
}

func TestUpsertAutoAuthConnectionCreatesSelfBound(t *testing.T) {
	handler, user, _ := newAutoAuthHandlerTest(t)
	id, err := handler.upsertAutoAuthConnection(user.ID, "fresh@outlook.com", "client", "refresh-token", "")
	if err != nil {
		t.Fatal(err)
	}
	var got models.RemoteConnection
	if err := handler.DB.First(&got, id).Error; err != nil {
		t.Fatal(err)
	}
	if got.AccessMode != models.RemoteAccessModeSelfBound || got.ProviderKind != "microsoft_graph" {
		t.Fatalf("created row = %+v", got)
	}
	if got.SecretCipher == "" || got.SecretCipher == "refresh-token" {
		t.Fatalf("secret not sealed: %q", got.SecretCipher)
	}
}

func TestCreateRemoteAutoAuthJobAllFailedMarksJobFailed(t *testing.T) {
	handler, user, _ := newAutoAuthHandlerTest(t)
	body := []byte(`{"items":[{"email":"bad@outlook.com","password":"bad"}]}`)
	context, recorder := remoteContext(http.MethodPost, "/api/remote-connections/auto-auth-jobs?family=outlook", body, user)
	handler.createRemoteAutoAuthJob(context)
	if recorder.Code != http.StatusCreated {
		t.Fatalf("status=%d %s", recorder.Code, recorder.Body.String())
	}
	var job models.RemoteAutoAuthJob
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		_ = handler.DB.First(&job, "owner_id = ?", user.ID).Error
		if job.Status == "failed" || job.Status == "completed" || job.Status == "stopped" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if job.Status != "failed" || job.Failed != 1 || job.Succeeded != 0 {
		t.Fatalf("job=%+v", job)
	}
}
