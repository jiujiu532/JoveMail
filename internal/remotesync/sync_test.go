package remotesync

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/secret"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func TestSyncGmailUsesIMAPFetchFunc(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:remotesync2?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&models.RemoteConnection{}, &models.Message{}, &models.RemoteMessageTombstone{}); err != nil {
		t.Fatal(err)
	}
	ciph, err := secret.New("unit-test-secret-key")
	if err != nil {
		t.Fatal(err)
	}
	sealed, _ := ciph.Seal("app-pass")
	conn := models.RemoteConnection{
		OwnerID: 7, ProviderKind: "gmail_imap", Address: "a@gmail.com", Status: "initial",
		SecretCipher: sealed, SecretKind: "app_password", CreatedAt: time.Now(), UpdatedAt: time.Now(),
	}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	runner := &Runner{
		DB: db, Secrets: ciph,
		IMAPFetchFunc: func(host, user, pass string, limit int) ([]IMAPMessage, error) {
			return []IMAPMessage{{UID: 1, UIDValidity: 1, From: "b@x.com", Subject: "Hello", Body: "world", Date: "Mon"}}, nil
		},
	}
	res, err := runner.SyncConnection(context.Background(), conn.ID, 7)
	if err != nil || res.Imported != 1 {
		t.Fatalf("%+v %v", res, err)
	}
}

func TestMicrosoftIMAPRejectsGraphOnlyScopes(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:remotesync3?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&models.RemoteConnection{}, &models.Message{}, &models.RemoteMessageTombstone{}); err != nil {
		t.Fatal(err)
	}
	ciph, err := secret.New("unit-test-secret-key")
	if err != nil {
		t.Fatal(err)
	}
	sealed, err := ciph.Seal("token")
	if err != nil {
		t.Fatal(err)
	}
	conn := models.RemoteConnection{
		OwnerID: 1, ProviderKind: "microsoft_imap", Address: "b@outlook.com",
		SecretCipher: sealed, SecretKind: "oauth_refresh", ScopesJSON: "Mail.Read offline_access",
	}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	imapCalls := 0
	runner := &Runner{
		DB: db, Secrets: ciph,
		IMAPFetchFunc: func(host, user, pass string, limit int) ([]IMAPMessage, error) {
			imapCalls++
			t.Fatalf("graph-only scopes must not open IMAP host=%s", host)
			return nil, nil
		},
	}
	res, err := runner.SyncConnection(context.Background(), conn.ID, 1)
	if err == nil {
		t.Fatal("expected rejection")
	}
	if !strings.Contains(err.Error(), "graph-only scopes") {
		t.Fatalf("err=%v", err)
	}
	if res.Status != "reauthorization_required" {
		t.Fatalf("status=%s", res.Status)
	}
	if imapCalls != 0 {
		t.Fatalf("IMAPFetchFunc calls=%d", imapCalls)
	}
	var stored models.RemoteConnection
	if err := db.First(&stored, conn.ID).Error; err != nil {
		t.Fatal(err)
	}
	if stored.Status != "reauthorization_required" {
		t.Fatalf("persisted status=%s last_error=%q", stored.Status, stored.LastError)
	}
	if stored.LastError != "graph-only scopes cannot fallback to imap" {
		t.Fatalf("persisted last_error=%q", stored.LastError)
	}
}

func TestGraphSyncImportsMessages(t *testing.T) {
	db, _ := gorm.Open(sqlite.Open("file:remotesync4?mode=memory&cache=shared"), &gorm.Config{})
	_ = db.AutoMigrate(&models.RemoteConnection{}, &models.Message{}, &models.RemoteMessageTombstone{})
	ciph, _ := secret.New("unit-test-secret-key")
	sealed, _ := ciph.Seal("refresh")
	conn := models.RemoteConnection{
		OwnerID: 2, ProviderKind: "microsoft_graph", Address: "u@outlook.com",
		SecretCipher: sealed, SecretKind: "oauth_refresh", ScopesJSON: "Mail.Read offline_access",
	}
	_ = db.Create(&conn).Error
	runner := &Runner{
		DB: db, Secrets: ciph,
		GraphTokenFunc: func(ctx context.Context, clientID, refreshToken, scope string) (TokenRefreshResult, error) {
			return TokenRefreshResult{AccessToken: "access"}, nil
		},
		GraphListFunc: func(ctx context.Context, accessToken string, top int) ([]graphMessage, error) {
			var gm graphMessage
			gm.ID = "mid-1"
			gm.Subject = "Graph Hi"
			gm.BodyPreview = "preview"
			gm.From = &struct {
				EmailAddress struct {
					Address string `json:"address"`
					Name    string `json:"name"`
				} `json:"emailAddress"`
			}{}
			gm.From.EmailAddress.Address = "s@x.com"
			return []graphMessage{gm}, nil
		},
	}
	res, err := runner.SyncConnection(context.Background(), conn.ID, 2)
	if err != nil || res.Imported != 1 {
		t.Fatalf("%+v %v", res, err)
	}
}

func TestMicrosoftIMAPXOAUTH2UsesAccessToken(t *testing.T) {
	db, _ := gorm.Open(sqlite.Open("file:remotesync5?mode=memory&cache=shared"), &gorm.Config{})
	_ = db.AutoMigrate(&models.RemoteConnection{}, &models.Message{}, &models.RemoteMessageTombstone{})
	ciph, _ := secret.New("unit-test-secret-key")
	sealed, _ := ciph.Seal("refresh")
	conn := models.RemoteConnection{
		OwnerID: 3, ProviderKind: "microsoft_imap", Address: "u@outlook.com",
		SecretCipher: sealed, SecretKind: "oauth_refresh", ScopesJSON: "IMAP.AccessAsUser.All offline_access",
	}
	_ = db.Create(&conn).Error
	runner := &Runner{
		DB: db, Secrets: ciph,
		GraphTokenFunc: func(ctx context.Context, clientID, refreshToken, scope string) (TokenRefreshResult, error) {
			if !strings.Contains(strings.ToLower(scope), "imap") {
				t.Fatalf("scope %s", scope)
			}
			return TokenRefreshResult{AccessToken: "access-token"}, nil
		},
		IMAPFetchFunc: func(host, user, pass string, limit int) ([]IMAPMessage, error) {
			if pass != "access-token" {
				t.Fatalf("pass %s", pass)
			}
			return []IMAPMessage{{UID: 1, UIDValidity: 1, From: "a@b.com", Subject: "XOAUTH", Body: "ok", Date: "Tue"}}, nil
		},
	}
	res, err := runner.SyncConnection(context.Background(), conn.ID, 3)
	if err != nil || res.Imported != 1 {
		t.Fatalf("%+v %v", res, err)
	}
}

func TestGraphSyncPersistsRotatedRefreshToken(t *testing.T) {
	// Given: a Microsoft Graph connection whose token refresh rotates its refresh token.
	db, err := gorm.Open(sqlite.Open("file:remotesync-rotation?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&models.RemoteConnection{}, &models.Message{}, &models.RemoteMessageTombstone{}); err != nil {
		t.Fatal(err)
	}
	cipher, err := secret.New("unit-test-secret-key")
	if err != nil {
		t.Fatal(err)
	}
	oldCiphertext, err := cipher.Seal("old-refresh")
	if err != nil {
		t.Fatal(err)
	}
	connection := models.RemoteConnection{OwnerID: 4, ProviderKind: "microsoft_graph", Address: "user@outlook.com", ClientID: "client-id", SecretCipher: oldCiphertext, SecretKind: "oauth_refresh"}
	if err := db.Create(&connection).Error; err != nil {
		t.Fatal(err)
	}
	runner := &Runner{
		DB: db, Secrets: cipher,
		GraphTokenFunc: func(_ context.Context, clientID, refreshToken, _ string) (TokenRefreshResult, error) {
			if clientID != "client-id" || refreshToken != "old-refresh" {
				t.Fatalf("refresh inputs = %q, %q", clientID, refreshToken)
			}
			return TokenRefreshResult{AccessToken: "access", RefreshToken: "rotated-refresh"}, nil
		},
		GraphListFunc: func(context.Context, string, int) ([]graphMessage, error) { return nil, nil },
	}

	// When: the connection synchronizes.
	if _, err := runner.SyncConnection(context.Background(), connection.ID, connection.OwnerID); err != nil {
		t.Fatal(err)
	}

	// Then: the replacement refresh token is encrypted and persisted.
	var stored models.RemoteConnection
	if err := db.First(&stored, connection.ID).Error; err != nil {
		t.Fatal(err)
	}
	plain, err := cipher.Open(stored.SecretCipher)
	if err != nil {
		t.Fatal(err)
	}
	if plain != "rotated-refresh" {
		t.Fatalf("stored refresh token = %q", plain)
	}
}

// TestSyncConnectionUsesRotatedRefreshTokenUnderConcurrency 复现缺陷 #5:
// refresh token 若在 RefreshLocks.Lock 之前就被读出解密,并发的第二个请求会拿着
// 已被第一个请求消费掉的陈旧 token 去换取新 access token,被 Microsoft 判定为
// invalid_grant,连接被误标 reauthorization_required。
//
// 用一个共享的启动屏障让两个 goroutine 尽量同时调用 SyncConnection,并在
// GraphTokenFunc 的第一次调用里注入短暂 sleep 模拟真实网络往返,从而确定性地把
// "第二个请求的查库+解密"动作推到"第一个请求已完成轮换并写库"之前发生的竞态窗口
// 里——RefreshLocks 本身仍然会序列化两次 GraphTokenFunc 调用（同一 connection ID
// 不会并发调用 Microsoft),这里断言的是第二次调用收到的 refreshToken 参数是否为
// 第一次轮换后的最新值,而不是并发读取时的陈旧快照。
func TestSyncConnectionUsesRotatedRefreshTokenUnderConcurrency(t *testing.T) {
	// Given: 一个 microsoft_graph 连接,SecretCipher 初始 seal 为 "RT1"。
	// DB 名带唯一后缀,避免 -count=N 重跑时命中同一个共享内存库残留的旧行。
	dbName := fmt.Sprintf("file:remotesync-concurrent-refresh-%d?mode=memory&cache=shared", time.Now().UnixNano())
	db, err := gorm.Open(sqlite.Open(dbName), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&models.RemoteConnection{}, &models.Message{}, &models.RemoteMessageTombstone{}); err != nil {
		t.Fatal(err)
	}
	cipher, err := secret.New("unit-test-secret-key")
	if err != nil {
		t.Fatal(err)
	}
	sealedRT1, err := cipher.Seal("RT1")
	if err != nil {
		t.Fatal(err)
	}
	connection := models.RemoteConnection{
		OwnerID: 9, ProviderKind: "microsoft_graph", Address: "concurrent@outlook.com",
		ClientID: "client-id", SecretCipher: sealedRT1, SecretKind: "oauth_refresh",
	}
	if err := db.Create(&connection).Error; err != nil {
		t.Fatal(err)
	}

	var callCount int32
	var mu sync.Mutex
	receivedTokens := make([]string, 0, 2)
	var staleSecondCallToken string

	runner := &Runner{
		DB:           db,
		Secrets:      cipher,
		RefreshLocks: NewRefreshCoordinator(),
		GraphTokenFunc: func(_ context.Context, _, refreshToken, _ string) (TokenRefreshResult, error) {
			n := atomic.AddInt32(&callCount, 1)
			mu.Lock()
			receivedTokens = append(receivedTokens, refreshToken)
			mu.Unlock()
			if n == 1 {
				// 模拟真实网络往返延迟,扩大"锁外读取陈旧 secret"缺陷的竞态窗口。
				time.Sleep(80 * time.Millisecond)
				return TokenRefreshResult{AccessToken: "access-1", RefreshToken: "RT2"}, nil
			}
			if refreshToken != "RT2" {
				mu.Lock()
				staleSecondCallToken = refreshToken
				mu.Unlock()
			}
			return TokenRefreshResult{AccessToken: "access-2", RefreshToken: "RT3"}, nil
		},
		GraphListFunc: func(context.Context, string, int) ([]graphMessage, error) { return nil, nil },
	}

	// When: two goroutines call SyncConnection for the same connection at nearly the same time.
	start := make(chan struct{})
	var wg sync.WaitGroup
	results := make([]Result, 2)
	errs := make([]error, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			results[idx], errs[idx] = runner.SyncConnection(context.Background(), connection.ID, connection.OwnerID)
		}(i)
	}
	close(start)
	wg.Wait()

	// Then: neither call fails or gets misclassified as reauthorization_required.
	for i, callErr := range errs {
		if callErr != nil {
			t.Fatalf("goroutine %d: unexpected error: %v", i, callErr)
		}
		if results[i].Status == "reauthorization_required" {
			t.Fatalf("goroutine %d: unexpected reauthorization_required, message=%q", i, results[i].Message)
		}
	}

	mu.Lock()
	defer mu.Unlock()
	if len(receivedTokens) != 2 {
		t.Fatalf("expected 2 GraphTokenFunc calls, got %d (%v)", len(receivedTokens), receivedTokens)
	}
	if receivedTokens[0] != "RT1" {
		t.Fatalf("first call token = %q, want RT1", receivedTokens[0])
	}
	if staleSecondCallToken != "" {
		t.Fatalf("second call received stale token %q, want RT2 (rotated by the first call)", staleSecondCallToken)
	}
	if receivedTokens[1] != "RT2" {
		t.Fatalf("second call token = %q, want RT2 (rotated by the first call)", receivedTokens[1])
	}

	// And: the persisted secret reflects the last rotation ("RT3"), not an intermediate value.
	var stored models.RemoteConnection
	if err := db.First(&stored, connection.ID).Error; err != nil {
		t.Fatal(err)
	}
	plain, err := cipher.Open(stored.SecretCipher)
	if err != nil {
		t.Fatal(err)
	}
	if plain != "RT3" {
		t.Fatalf("stored refresh token = %q, want RT3", plain)
	}
}

func TestGraphClientUsesConnectionProxy(t *testing.T) {
	// Given: sealed proxy URL on connection; no test Graph hook so graphClientFor builds HTTP client.
	db, err := gorm.Open(sqlite.Open("file:remotesync-proxy?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&models.RemoteConnection{}, &models.Message{}, &models.RemoteMessageTombstone{}); err != nil {
		t.Fatal(err)
	}
	ciph, err := secret.New("unit-test-secret-key")
	if err != nil {
		t.Fatal(err)
	}
	proxyCipher, err := ciph.Seal("http://user:pass@proxy.example:8080")
	if err != nil {
		t.Fatal(err)
	}
	secretCipher, _ := ciph.Seal("refresh")
	conn := models.RemoteConnection{
		OwnerID: 9, ProviderKind: "microsoft_graph", Address: "u@outlook.com",
		SecretCipher: secretCipher, SecretKind: "oauth_refresh", ClientID: "cid",
		ProxyURLCipher: proxyCipher,
	}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	runner := &Runner{DB: db, Secrets: ciph}
	client, err := runner.graphClientFor(&conn)
	if err != nil {
		t.Fatal(err)
	}
	if client.HTTPClient == nil {
		t.Fatal("expected proxied HTTP client")
	}
	transport, ok := client.HTTPClient.Transport.(*http.Transport)
	if !ok || transport.Proxy == nil {
		t.Fatal("expected http.Transport with Proxy")
	}
	req, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, "https://graph.microsoft.com", nil)
	proxyURL, err := transport.Proxy(req)
	if err != nil || proxyURL == nil {
		t.Fatalf("proxy resolve err=%v url=%v", err, proxyURL)
	}
	if proxyURL.Host != "proxy.example:8080" {
		t.Fatalf("proxy host = %q", proxyURL.Host)
	}
	// password must be present for actual dial (not leaked via MaskProxyURL path)
	if pass, ok := proxyURL.User.Password(); !ok || pass != "pass" {
		t.Fatalf("proxy password missing")
	}
}

func TestExpandedProxyURLSubstitutesMail(t *testing.T) {
	ciph, err := secret.New("unit-test-secret-key")
	if err != nil {
		t.Fatal(err)
	}
	sealed, _ := ciph.Seal("socks5://{mail}:pw@127.0.0.1:1080")
	runner := &Runner{Secrets: ciph}
	conn := &models.RemoteConnection{Address: "a@b.com", ProxyURLCipher: sealed}
	got, err := runner.expandedProxyURL(conn)
	if err != nil {
		t.Fatal(err)
	}
	if got != "socks5://a%40b.com:pw@127.0.0.1:1080" {
		t.Fatalf("got %q", got)
	}
}
