package remotesync

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/secret"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

// TestPersistRotatedRefreshTokenRetriesAndStoresPending 验证 #3：
// DB Update 持续失败时会重试，失败后把已 Seal 密文放入 pending，下次 decrypt 优先消费。
func TestPersistRotatedRefreshTokenRetriesAndStoresPending(t *testing.T) {
	dbName := fmt.Sprintf("file:rt-pending-%d?mode=memory&cache=shared", time.Now().UnixNano())
	db, err := gorm.Open(sqlite.Open(dbName), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&models.RemoteConnection{}, &models.Message{}); err != nil {
		t.Fatal(err)
	}
	cipher, err := secret.New("unit-test-secret-key")
	if err != nil {
		t.Fatal(err)
	}
	oldCipher, err := cipher.Seal("RT-old")
	if err != nil {
		t.Fatal(err)
	}
	conn := models.RemoteConnection{
		OwnerID: 11, ProviderKind: "microsoft_graph", Address: "rt@outlook.com",
		ClientID: "client-id", SecretCipher: oldCipher, SecretKind: "oauth_refresh",
	}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}

	var updateCalls int32
	runner := &Runner{
		DB: db, Secrets: cipher, RefreshLocks: NewRefreshCoordinator(),
		PersistUpdateFunc: func(ctx context.Context, c *models.RemoteConnection, ciphertext string) error {
			atomic.AddInt32(&updateCalls, 1)
			return errors.New("injected db write failure")
		},
		GraphTokenFunc: func(_ context.Context, _, refreshToken, _ string) (TokenRefreshResult, error) {
			return TokenRefreshResult{AccessToken: "access", RefreshToken: "RT-new"}, nil
		},
		GraphListFunc: func(context.Context, string, int) ([]graphMessage, error) { return nil, nil },
	}

	// When: sync 轮换 RT 但 DB 写失败。
	_, syncErr := runner.SyncConnection(context.Background(), conn.ID, conn.OwnerID)
	if syncErr == nil {
		t.Fatal("expected persist failure")
	}
	if n := atomic.LoadInt32(&updateCalls); n != 3 {
		t.Fatalf("expected 3 update attempts, got %d", n)
	}
	if pending := runner.getPendingRotated(conn.ID); pending == "" {
		t.Fatal("expected pending rotated ciphertext")
	}

	// And: DB 仍是旧 RT（未成功落库）。
	var stored models.RemoteConnection
	if err := db.First(&stored, conn.ID).Error; err != nil {
		t.Fatal(err)
	}
	plainOld, err := cipher.Open(stored.SecretCipher)
	if err != nil {
		t.Fatal(err)
	}
	if plainOld != "RT-old" {
		t.Fatalf("db token=%q want RT-old", plainOld)
	}

	// Then: 下次 refresh 前 decryptLatestSecret 消费 pending 得到 RT-new。
	// 模拟第二次 sync：DB 写恢复，token 函数应收到 pending 解出的 RT-new。
	var gotRefresh string
	atomic.StoreInt32(&updateCalls, 0)
	runner.PersistUpdateFunc = nil // 走真实 DB
	runner.GraphTokenFunc = func(_ context.Context, _, refreshToken, _ string) (TokenRefreshResult, error) {
		gotRefresh = refreshToken
		return TokenRefreshResult{AccessToken: "access-2", RefreshToken: "RT-final"}, nil
	}
	if _, err := runner.SyncConnection(context.Background(), conn.ID, conn.OwnerID); err != nil {
		t.Fatalf("second sync: %v", err)
	}
	if gotRefresh != "RT-new" {
		t.Fatalf("second refresh used %q, want RT-new from pending", gotRefresh)
	}
	if pending := runner.getPendingRotated(conn.ID); pending != "" {
		t.Fatal("pending should clear after successful persist")
	}
	if err := db.First(&stored, conn.ID).Error; err != nil {
		t.Fatal(err)
	}
	plainFinal, err := cipher.Open(stored.SecretCipher)
	if err != nil {
		t.Fatal(err)
	}
	if plainFinal != "RT-final" {
		t.Fatalf("stored=%q want RT-final", plainFinal)
	}
}

func TestGraphList401IsReauthorizationRequired(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":{"code":"InvalidAuthenticationToken","message":"Lifetime expired"}}`))
	}))
	defer server.Close()
	transport := roundTripFunc(func(req *http.Request) (*http.Response, error) {
		req.URL.Scheme = "http"
		req.URL.Host = server.Listener.Addr().String()
		return http.DefaultTransport.RoundTrip(req)
	})
	client := &GraphClient{HTTPClient: &http.Client{Transport: transport}}
	_, err := client.ListMessagesQuery(context.Background(), "tok", GraphListQuery{Top: 5, Folder: "inbox"})
	if err == nil {
		t.Fatal("expected error")
	}
	var apiErr *GraphAPIError
	if !errors.As(err, &apiErr) {
		t.Fatalf("want GraphAPIError, got %T %v", err, err)
	}
	if apiErr.Op != "graph list" || apiErr.StatusCode != 401 {
		t.Fatalf("apiErr=%+v", apiErr)
	}
	public, status := ClassifyRemoteError(err)
	if status != "reauthorization_required" {
		t.Fatalf("status=%s public=%q", status, public)
	}
	if !isReauthorizationError(err) {
		t.Fatal("401 should be reauthorization")
	}
}

func TestGraphListBare403IsDegradedNotReauth(t *testing.T) {
	// 裸 403 无 write 关键词：不应 reauthorization_required（isWritePermissionError 需 write 词）。
	err := &GraphAPIError{StatusCode: http.StatusForbidden, Body: `{"error":{"code":"AccessDenied","message":"Forbidden"}}`, Op: "graph list"}
	if isReauthorizationError(err) {
		t.Fatal("bare 403 must not be reauthorization")
	}
	if isWritePermissionError(err) {
		t.Fatal("bare 403 without write keywords must not be write reauth")
	}
	public, status := ClassifyRemoteError(err)
	if status == "reauthorization_required" {
		t.Fatalf("status=%s public=%q", status, public)
	}
	if status != "degraded" {
		t.Fatalf("status=%s want degraded", status)
	}
}

func TestGraphReadPathsReturnGraphAPIError(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":{"code":"InvalidAuthenticationToken"}}`))
	}))
	defer server.Close()
	transport := roundTripFunc(func(req *http.Request) (*http.Response, error) {
		req.URL.Scheme = "http"
		req.URL.Host = server.Listener.Addr().String()
		return http.DefaultTransport.RoundTrip(req)
	})
	client := &GraphClient{HTTPClient: &http.Client{Transport: transport}}
	ctx := context.Background()

	cases := []struct {
		name string
		call func() error
		op   string
	}{
		{"attachments", func() error {
			_, err := client.ListMessageAttachments(ctx, "t", "mid")
			return err
		}, "graph attachments"},
		{"attachment", func() error {
			_, _, _, err := client.GetMessageAttachmentBytes(ctx, "t", "mid", "aid")
			return err
		}, "graph attachment"},
		{"mime", func() error {
			_, err := client.GetMessageMIME(ctx, "t", "mid")
			return err
		}, "graph mime"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := tc.call()
			var apiErr *GraphAPIError
			if !errors.As(err, &apiErr) || apiErr.Op != tc.op || apiErr.StatusCode != 401 {
				t.Fatalf("err=%v", err)
			}
			if !isReauthorizationError(err) {
				t.Fatal("expected reauth")
			}
		})
	}
}

func TestDetectLoginFormFailureOrderAndNarrowInvalid(t *testing.T) {
	// risk 优先于裸 invalid session
	public, code, ok := detectLoginFormFailure(`Something went wrong: invalid session. Access blocked.`)
	if !ok || code != "risk_block" {
		t.Fatalf("risk page: public=%q code=%s ok=%v", public, code, ok)
	}
	// MFA 在 invalid 之前
	public, code, ok = detectLoginFormFailure(`Please complete two-step verification with authenticator`)
	if !ok || code != "mfa_required" {
		t.Fatalf("mfa: public=%q code=%s ok=%v", public, code, ok)
	}
	// 保留 password is incorrect
	public, code, ok = detectLoginFormFailure(`Your password is incorrect`)
	if !ok || code != "invalid_password" {
		t.Fatalf("password incorrect: public=%q code=%s ok=%v", public, code, ok)
	}
	// 裸 invalid 无 password/credential 等共现 → 不判 invalid_password
	public, code, ok = detectLoginFormFailure(`An invalid request occurred`)
	if ok && code == "invalid_password" {
		t.Fatalf("bare invalid should not be password: public=%q code=%s", public, code)
	}
	// wrong password 直接命中
	_, code, ok = detectLoginFormFailure(`wrong password try again`)
	if !ok || code != "invalid_password" {
		t.Fatalf("wrong password: code=%s ok=%v", code, ok)
	}
}

func TestLiveGraphFolderAllFailClosedOnPartialError(t *testing.T) {
	// 用自定义 GraphClient transport：inbox 成功、junk 失败 → 整体失败。
	var hits int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := atomic.AddInt32(&hits, 1)
		path := r.URL.Path
		if strings.Contains(path, "junkemail") {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"code":"InvalidAuthenticationToken"}}`))
			return
		}
		// inbox
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"value":[{"id":"1","subject":"hi","bodyPreview":"p","receivedDateTime":"2020-01-01T00:00:00Z"}]}`))
		_ = n
	}))
	defer server.Close()
	transport := roundTripFunc(func(req *http.Request) (*http.Response, error) {
		req.URL.Scheme = "http"
		req.URL.Host = server.Listener.Addr().String()
		return http.DefaultTransport.RoundTrip(req)
	})

	dbName := fmt.Sprintf("file:folder-all-%d?mode=memory&cache=shared", time.Now().UnixNano())
	db, err := gorm.Open(sqlite.Open(dbName), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&models.RemoteConnection{}); err != nil {
		t.Fatal(err)
	}
	cipher, err := secret.New("unit-test-secret-key")
	if err != nil {
		t.Fatal(err)
	}
	sealed, _ := cipher.Seal("refresh")
	conn := models.RemoteConnection{
		OwnerID: 5, ProviderKind: "microsoft_graph", Address: "u@outlook.com",
		SecretCipher: sealed, SecretKind: "oauth_refresh", ClientID: "c",
	}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	runner := &Runner{
		DB: db, Secrets: cipher, RefreshLocks: NewRefreshCoordinator(),
		Graph: &GraphClient{HTTPClient: &http.Client{Transport: transport}},
		GraphTokenFunc: func(context.Context, string, string, string) (TokenRefreshResult, error) {
			return TokenRefreshResult{AccessToken: "access"}, nil
		},
	}
	_, err = runner.ListLiveMessages(context.Background(), conn.ID, conn.OwnerID, LiveQuery{Folder: "all", Top: 10})
	if err == nil {
		t.Fatal("expected fail-closed when junk fails")
	}
	if !isReauthorizationError(err) {
		// junk returned 401 GraphAPIError
		public, status := ClassifyRemoteError(err)
		if status != "reauthorization_required" {
			t.Fatalf("err=%v public=%q status=%s", err, public, status)
		}
	}
}

func TestIsIgnorableIMAPFolderError(t *testing.T) {
	if !isIgnorableIMAPFolderError(errors.New("imap response: a002 NO Mailbox does not exist")) {
		t.Fatal("folder not found should be ignorable")
	}
	if isIgnorableIMAPFolderError(errors.New("login: AUTHENTICATIONFAILED")) {
		t.Fatal("auth must not be ignorable")
	}
	if isIgnorableIMAPFolderError(errors.New("i/o timeout")) {
		t.Fatal("timeout must not be ignorable")
	}
}

func TestFetchRecentHonorsCanceledContext(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	f := &IMAPFetch{Host: "127.0.0.1", Port: 1, User: "u", Pass: "p"}
	_, err := f.FetchRecent(ctx, 5)
	if err == nil {
		t.Fatal("expected canceled context error")
	}
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err=%v", err)
	}
}
