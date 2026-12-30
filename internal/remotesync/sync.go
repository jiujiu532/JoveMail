package remotesync

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/secret"

	"gorm.io/gorm"
)

// Runner performs remote mailbox synchronization into local messages.
type Runner struct {
	DB           *gorm.DB
	Secrets      *secret.Cipher
	Graph        *GraphClient
	RefreshLocks *RefreshCoordinator
	IMAPDialTLS  func(network, addr string) (net.Conn, error)
	// For tests
	IMAPFetchFunc     func(host, user, pass string, limit int) ([]IMAPMessage, error)
	GraphListFunc     func(ctx context.Context, accessToken string, top int) ([]graphMessage, error)
	GraphTokenFunc    func(ctx context.Context, clientID, refreshToken, scope string) (TokenRefreshResult, error)
	GraphDeleteFunc   func(ctx context.Context, accessToken, messageID string) error
	GraphMarkReadFunc func(ctx context.Context, accessToken, messageID string) error
	// LiveListFunc 在 access/capability 检查之后短路 live HTTP，供 handler 测试注入。
	LiveListFunc func(ctx context.Context, conn *models.RemoteConnection, query LiveQuery) ([]LiveMessage, error)
	// PersistUpdateFunc 若设置则替代 DB Update 写 secret_cipher（测试注入失败）。
	PersistUpdateFunc func(ctx context.Context, conn *models.RemoteConnection, ciphertext string) error
	// StorageGate 在同步或全量拉取自绑邮件时于写事务内复核。
	StorageGate StorageGate

	// pendingRotated 存已 Seal 的轮换 RT 密文：DB 持久化重试仍失败时兜底，
	// 下次 decrypt 优先使用；读写须在 connection 的 RefreshLocks 持锁期间进行。
	pendingMu      sync.Mutex
	pendingRotated map[uint]string
}

type Result struct {
	ConnectionID  uint   `json:"connection_id"`
	Status        string `json:"status"`
	Imported      int    `json:"imported"`
	Message       string `json:"message"`
	Complete      bool   `json:"complete"`
	StoppedReason string `json:"stopped_reason,omitempty"`
}

type extraConfig struct {
	ClientID   string `json:"client_id"`
	IMAPHost   string `json:"imap_host"`
	IMAPPort   int    `json:"imap_port"`
	GraphScope string `json:"graph_scope"`
}

func (r *Runner) SyncConnection(ctx context.Context, connectionID uint, ownerID uint) (Result, error) {
	access, err := r.accessContext(ctx, connectionID, ownerID)
	if err != nil {
		return Result{}, err
	}
	return withProviderRead(ctx, r, access, func() (Result, error) { return r.syncWithAccess(ctx, access) })
}

func (r *Runner) syncWithAccess(ctx context.Context, access *models.RemoteAccessContext) (Result, error) {
	conn := *access.Connection
	access.Connection = &conn
	var err error

	// 与批量刷新共享连接级数据库租约与 unknown_isolated 隔离保护；
	// 若外层 RefreshWorker 已在派发事务中预占租约则直接复用，由外层写回事务原子释放。
	if heldLease, hasHeld := ConnectionSyncLeaseFromContext(ctx); !hasHeld || heldLease.ConnectionID != conn.ID {
		if r.DB != nil && r.DB.Migrator().HasTable(&models.RemoteConnectionSyncLease{}) {
			lease, leaseErr := AcquireConnectionSyncLease(
				ctx,
				r.DB,
				conn.ID,
				"single-sync",
				nil,
				"",
				DefaultConnectionSyncLeaseTTL,
				time.Now().UTC(),
			)
			if leaseErr != nil {
				if errors.Is(leaseErr, ErrConnectionUnknownIsolated) {
					return Result{ConnectionID: conn.ID, Status: "degraded", Message: ErrConnectionUnknownIsolated.Error()}, ErrConnectionUnknownIsolated
				}
				if errors.Is(leaseErr, ErrConnectionSyncBusy) {
					return Result{ConnectionID: conn.ID, Status: "degraded", Message: ErrConnectionSyncBusy.Error()}, ErrConnectionSyncBusy
				}
				LogRemoteError("sync_lease", conn.ID, leaseErr)
				return Result{ConnectionID: conn.ID, Status: "degraded", Message: PublicErrorMessage(leaseErr)}, errors.New("remote provider request failed")
			}
			defer func() {
				cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
				defer cancel()
				_ = ReleaseConnectionSyncLease(cleanupCtx, r.DB, lease.ConnectionID, lease.Holder, lease.AttemptToken, lease.Fence)
			}()
		}
	}

	// 与密文无关的前置校验（provider_kind/scope）不涉及并发轮换,维持在加锁之前执行。
	if conn.ProviderKind == "microsoft_imap" {
		if conn.SecretKind != "oauth_refresh" {
			_ = r.mark(ctx, &conn, "reauthorization_required", "imap requires oauth_refresh")
			return Result{ConnectionID: conn.ID, Status: "reauthorization_required"}, fmt.Errorf("invalid secret kind for microsoft_imap")
		}
		if graphOnlyIMAPScopes(&conn, connectionConfig(&conn)) {
			_ = r.mark(ctx, &conn, "reauthorization_required", "graph-only scopes cannot fallback to imap")
			return Result{ConnectionID: conn.ID, Status: "reauthorization_required"}, fmt.Errorf("graph-only scopes")
		}
	}

	extra := connectionConfig(&conn)
	capability, known := models.RemoteProviderCapabilityByKind(conn.ProviderKind)
	if !known || !capability.SyncImplemented {
		err := UnsupportedProviderError(conn.ProviderKind)
		return r.syncFailure(ctx, &conn, 0, err)
	}

	// Microsoft 系连接会做 refresh token 轮换,必须在持锁状态下重新读取最新
	// secret_cipher 再解密,避免用锁外查出的陈旧快照去换取已被并发请求消费掉的
	// 旧 token（见 decryptLatestSecret 注释）。gmail_imap/generic_imap 不做轮换,
	// 维持原有的锁外解密,不新增查询、不加锁。
	isMicrosoft := conn.ProviderKind == "microsoft_graph" || conn.ProviderKind == "microsoft_imap"

	var plain string
	if isMicrosoft {
		plain, err = r.decryptLatestSecret(ctx, &conn)
	} else {
		plain, err = openSecret(r.Secrets, conn.SecretCipher)
	}
	if err != nil || strings.TrimSpace(plain) == "" {
		_ = r.mark(ctx, &conn, "reauthorization_required", "secret missing or undecryptable")
		return Result{ConnectionID: conn.ID, Status: "reauthorization_required", Message: "secret missing"}, fmt.Errorf("secret unavailable")
	}

	var imported int
	source := "imap"
	switch conn.ProviderKind {
	case "microsoft_graph":
		imported, err = r.syncGraph(ctx, access, plain, extra)
		source = "graph"
	case "microsoft_imap":
		imported, err = r.syncMicrosoftIMAP(ctx, access, plain, extra)
	case "gmail_imap", "generic_imap":
		imported, err = r.syncIMAP(ctx, access, plain, extra)
	default:
		return r.syncFailure(ctx, &conn, 0, UnsupportedProviderError(conn.ProviderKind))
	}
	// 本站停写不是厂商故障，保留上次连接状态、错误和完整同步时间。
	if errors.Is(err, ErrStorageExhausted) {
		return Result{ConnectionID: conn.ID, Status: conn.Status, Imported: imported, StoppedReason: pullAllStoppedStorage, Message: "local storage exhausted"}, nil
	}
	if err != nil {
		return r.syncFailure(ctx, &conn, imported, err)
	}
	_ = r.mark(ctx, &conn, "healthy", "")
	return Result{ConnectionID: conn.ID, Status: "healthy", Complete: true, Imported: imported, Message: fmt.Sprintf("imported %d messages via %s", imported, source)}, nil
}

func remoteMessageGrant(access *models.RemoteAccessContext) (ownerID uint, assignmentID *uint, generation uint) {
	if access == nil || access.Connection == nil {
		return 0, nil, 0
	}
	ownerID = access.ActorID
	if access.Connection.IsPoolAccess() {
		assignmentID = access.AssignmentID
		generation = access.Generation
	}
	return
}

func (r *Runner) accessContext(ctx context.Context, connectionID, actorID uint) (*models.RemoteAccessContext, error) {
	if r == nil || r.DB == nil || connectionID == 0 || actorID == 0 {
		return nil, gorm.ErrRecordNotFound
	}
	var conn models.RemoteConnection
	if err := r.DB.WithContext(ctx).Where("id = ?", connectionID).First(&conn).Error; err != nil {
		return nil, err
	}
	return models.AccessContextForConnection(r.DB.WithContext(ctx), actorID, &conn)
}

func (r *Runner) syncGraph(ctx context.Context, access *models.RemoteAccessContext, refreshToken string, extra extraConfig) (int, error) {
	conn := access.Connection
	client, token, err := r.graphAccess(ctx, conn, refreshToken, extra)
	if err != nil {
		return 0, err
	}
	var list []graphMessage
	if r.GraphListFunc != nil {
		list, err = r.GraphListFunc(ctx, token, 25)
	} else {
		list, err = client.ListMessages(ctx, token, 25)
	}
	if err != nil {
		return 0, err
	}
	imported := 0
	mode := remoteImportMode{}
	for _, gm := range list {
		n, stopped, err := r.importGraphMessage(ctx, access, gm, mode)
		imported += n
		if stopped == pullAllStoppedStorage {
			return imported, ErrStorageExhausted
		}
		if err != nil {
			return imported, err
		}
	}
	return imported, nil
}

func (r *Runner) syncIMAP(ctx context.Context, access *models.RemoteAccessContext, password string, extra extraConfig) (int, error) {
	conn := access.Connection
	host, err := resolveIMAPHost(conn.ProviderKind, conn.Address, extra.IMAPHost)
	if err != nil {
		return 0, err
	}
	var list []IMAPMessage
	if r.IMAPFetchFunc != nil {
		list, err = r.IMAPFetchFunc(host, conn.Address, password, 20)
	} else {
		dialTLS, dialErr := r.imapDialTLSFor(conn)
		if dialErr != nil {
			return 0, dialErr
		}
		fetcher := &IMAPFetch{Host: host, Port: extra.IMAPPort, User: conn.Address, Pass: password, DialTLS: dialTLS}
		list, err = fetcher.FetchRecent(ctx, 20)
	}
	if err != nil {
		return 0, err
	}
	return r.importIMAPMessages(ctx, access, list)
}

func (r *Runner) syncMicrosoftIMAP(ctx context.Context, access *models.RemoteAccessContext, refreshToken string, extra extraConfig) (int, error) {
	conn := access.Connection
	client, err := r.graphClientFor(conn)
	if err != nil {
		return 0, err
	}
	// Exchange refresh token for access token with IMAP scope.
	scope := "https://outlook.office.com/IMAP.AccessAsUser.All offline_access"
	if extra.GraphScope != "" {
		scope = extra.GraphScope
	} else if conn.ScopesJSON != "" && !strings.HasPrefix(strings.TrimSpace(conn.ScopesJSON), "{") {
		scope = conn.ScopesJSON
	}
	var token TokenRefreshResult
	if r.GraphTokenFunc != nil {
		token, err = r.GraphTokenFunc(ctx, extra.ClientID, refreshToken, scope)
	} else {
		// Token endpoint for consumers often works with login.microsoftonline.com/common
		token, err = client.RefreshAccessToken(ctx, extra.ClientID, refreshToken, scope)
	}
	if err != nil {
		return 0, err
	}
	if err := r.persistRotatedRefreshToken(ctx, conn, token.RefreshToken); err != nil {
		return 0, err
	}
	host, hostErr := resolveIMAPHost(conn.ProviderKind, conn.Address, extra.IMAPHost)
	if hostErr != nil {
		return 0, hostErr
	}
	var list []IMAPMessage
	if r.IMAPFetchFunc != nil {
		// test hook still uses password path; encode access as pass for tests
		list, err = r.IMAPFetchFunc(host, conn.Address, token.AccessToken, 20)
	} else {
		dialTLS, dialErr := r.imapDialTLSFor(conn)
		if dialErr != nil {
			return 0, dialErr
		}
		fetcher := &IMAPFetch{Host: host, Port: extra.IMAPPort, User: conn.Address, AccessToken: token.AccessToken, DialTLS: dialTLS}
		list, err = fetcher.FetchRecent(ctx, 20)
	}
	if err != nil {
		return 0, err
	}
	return r.importIMAPMessages(ctx, access, list)
}

// persistRotatedRefreshToken 将 IdP 轮换后的 refresh token 密封并写库。
// Seal 成功后对 DB Update 做短退避重试；全部失败则写入进程内 pending（密文），
// 打 critical 日志（仅 connection id，禁止 token 明文/密文），仍 fail-closed。
func (r *Runner) persistRotatedRefreshToken(ctx context.Context, conn *models.RemoteConnection, replacement string) error {
	if strings.TrimSpace(replacement) == "" {
		return nil
	}
	if r.Secrets == nil {
		return fmt.Errorf("cipher required to persist rotated refresh token")
	}
	ciphertext, err := r.Secrets.Seal(replacement)
	if err != nil {
		return fmt.Errorf("encrypt rotated refresh token: %w", err)
	}
	// 仅在 DB 成功后再回写 conn.SecretCipher，避免 syncFailure/mark 把未落库的密文 Save 进去。

	backoffs := []time.Duration{0, 100 * time.Millisecond, 300 * time.Millisecond}
	var lastErr error
	for i, wait := range backoffs {
		if wait > 0 {
			timer := time.NewTimer(wait)
			select {
			case <-ctx.Done():
				timer.Stop()
				lastErr = ctx.Err()
				r.storePendingRotated(conn.ID, ciphertext)
				slog.Error("critical: failed to persist rotated refresh token after retries",
					"connection_id", conn.ID, "error", PublicErrorMessage(lastErr), "attempts", i)
				return lastErr
			case <-timer.C:
			}
		}
		if r.PersistUpdateFunc != nil {
			lastErr = r.PersistUpdateFunc(ctx, conn, ciphertext)
		} else {
			q := r.DB.WithContext(ctx).Model(conn)
			if conn.IsPoolAccess() {
				q = q.Where("access_mode = ? AND access_generation = ? AND COALESCE(cursor, '') = ?", models.RemoteAccessModePool, conn.AccessGeneration, conn.Cursor)
			}
			result := q.Update("secret_cipher", ciphertext)
			lastErr = result.Error
			if lastErr == nil && result.RowsAffected != 1 {
				return gorm.ErrRecordNotFound
			}
		}
		if lastErr == nil {
			conn.SecretCipher = ciphertext
			r.clearPendingRotated(conn.ID)
			return nil
		}
	}
	// 进程内兜底：已 Seal 密文，供下次 decryptLatestSecret 优先使用。
	r.storePendingRotated(conn.ID, ciphertext)
	slog.Error("critical: failed to persist rotated refresh token after retries",
		"connection_id", conn.ID, "error", PublicErrorMessage(lastErr), "attempts", len(backoffs))
	return lastErr
}

func (r *Runner) storePendingRotated(connectionID uint, ciphertext string) {
	if connectionID == 0 || strings.TrimSpace(ciphertext) == "" {
		return
	}
	r.pendingMu.Lock()
	defer r.pendingMu.Unlock()
	if r.pendingRotated == nil {
		r.pendingRotated = make(map[uint]string)
	}
	r.pendingRotated[connectionID] = ciphertext
}

func (r *Runner) clearPendingRotated(connectionID uint) {
	r.pendingMu.Lock()
	defer r.pendingMu.Unlock()
	if r.pendingRotated == nil {
		return
	}
	delete(r.pendingRotated, connectionID)
}

func (r *Runner) getPendingRotated(connectionID uint) string {
	r.pendingMu.Lock()
	defer r.pendingMu.Unlock()
	if r.pendingRotated == nil {
		return ""
	}
	return r.pendingRotated[connectionID]
}

func (r *Runner) syncFailure(ctx context.Context, conn *models.RemoteConnection, imported int, err error) (Result, error) {
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return Result{}, err
	}
	public, status := ClassifyRemoteError(err)
	LogRemoteError("sync", conn.ID, err)
	_ = r.mark(ctx, conn, status, public)
	result := Result{ConnectionID: conn.ID, Status: status, Message: public, Imported: imported}
	if imported > 0 {
		result.StoppedReason = "incomplete"
	}
	return result, err
}

func isReauthorizationError(err error) bool {
	if err == nil {
		return false
	}
	var tokenError *GraphTokenError
	if errors.As(err, &tokenError) {
		code := strings.ToLower(strings.TrimSpace(tokenError.Code))
		desc := strings.ToLower(tokenError.Description)
		if code == "invalid_grant" || strings.HasPrefix(code, "aadsts") {
			return true
		}
		if strings.Contains(desc, "invalid_grant") || strings.Contains(desc, "aadsts") {
			return true
		}
	}
	// Graph 业务读路径 401 / 明确 token 失效码 → 需重授权；裸 403 不算。
	var apiErr *GraphAPIError
	if errors.As(err, &apiErr) {
		if apiErr.StatusCode == http.StatusUnauthorized {
			return true
		}
		body := strings.ToLower(apiErr.Body)
		if strings.Contains(body, "invalidauthenticationtoken") ||
			strings.Contains(body, "lifetimevalidation") ||
			strings.Contains(body, "expiredtoken") {
			return true
		}
		return false
	}
	lower := strings.ToLower(err.Error())
	return strings.Contains(lower, "revoked") ||
		strings.Contains(lower, "invalid_grant") ||
		strings.Contains(lower, "aadsts") ||
		strings.Contains(lower, "reauthorization")
}

func (r *Runner) importIMAPMessages(ctx context.Context, access *models.RemoteAccessContext, list []IMAPMessage) (int, error) {
	n, stopped, err := r.importIMAPMessagesPull(ctx, access, list, remoteImportMode{})
	if stopped == pullAllStoppedStorage {
		return n, ErrStorageExhausted
	}
	return n, err
}

func isUniqueViolation(err error) bool {
	if err == nil {
		return false
	}
	message := strings.ToLower(err.Error())
	return strings.Contains(message, "unique") || strings.Contains(message, "duplicate")
}

func graphFrom(gm graphMessage) string {
	if gm.From == nil {
		return "unknown@localhost"
	}
	addr := strings.ToLower(strings.TrimSpace(gm.From.EmailAddress.Address))
	if addr == "" {
		return "unknown@localhost"
	}
	return addr
}

func graphFromName(gm graphMessage) string {
	if gm.From == nil {
		return ""
	}
	return gm.From.EmailAddress.Name
}

func normalizeFrom(from string) string {
	from = strings.TrimSpace(from)
	if from == "" {
		return "unknown@localhost"
	}
	// crude extract email
	if i := strings.LastIndex(from, "<"); i >= 0 {
		if j := strings.LastIndex(from, ">"); j > i {
			return strings.ToLower(strings.TrimSpace(from[i+1 : j]))
		}
	}
	return strings.ToLower(from)
}

func (r *Runner) mark(ctx context.Context, conn *models.RemoteConnection, status, lastErr string) error {
	now := time.Now()
	conn.Status = status
	conn.LastError = lastErr
	conn.LastSyncAt = &now
	query := r.DB.WithContext(ctx).Model(&models.RemoteConnection{}).Where("id = ?", conn.ID)
	if conn.IsPoolAccess() {
		query = query.Where("access_mode = ? AND access_generation = ? AND inventory_status = ? AND cursor = ?", models.RemoteAccessModePool, conn.AccessGeneration, models.RemotePoolInventoryReading, conn.Cursor)
	}
	return query.Updates(map[string]any{"status": status, "last_error": lastErr, "last_sync_at": now}).Error
}

func openSecret(c *secret.Cipher, payload string) (string, error) {
	if c != nil {
		return c.Open(payload)
	}
	if strings.HasPrefix(payload, "enc:") {
		return strings.TrimPrefix(payload, "enc:"), nil
	}
	if strings.HasPrefix(payload, "v1:") {
		return "", fmt.Errorf("cipher required for v1 secrets")
	}
	return payload, nil
}

// decryptLatestSecret 在调用方已持有 RefreshLocks 锁的前提下,针对该连接重新查询
// 一次最新的 secret_cipher 列并解密,回填到 conn.SecretCipher。
//
// 背景:conn 本身是锁外 First(&conn) 查出的快照,即使把 openSecret 调用挪到 Lock()
// 之后,它解密的仍是这份旧密文——必须重新读一次 DB 才能拿到其它并发请求可能已经
// 轮换过的最新密文,否则锁只是"序列化了用旧 token 犯错的顺序",起不到防护作用。
// 只对 microsoft_graph/microsoft_imap 调用:这两种 provider 会在换取新 access
// token 时轮换并回写 refresh token（persistRotatedRefreshToken),secret_cipher
// 才可能在两次并发请求之间发生变化。
//
// 若 persist 重试仍失败留下了 pending 密文，优先使用 pending（IdP 已作废旧 RT）。
func (r *Runner) decryptLatestSecret(ctx context.Context, conn *models.RemoteConnection) (string, error) {
	if pending := r.getPendingRotated(conn.ID); pending != "" {
		conn.SecretCipher = pending
		return openSecret(r.Secrets, pending)
	}
	var latest models.RemoteConnection
	if err := r.DB.WithContext(ctx).Select("id", "secret_cipher").
		First(&latest, "id = ?", conn.ID).Error; err != nil {
		return "", err
	}
	conn.SecretCipher = latest.SecretCipher
	return openSecret(r.Secrets, conn.SecretCipher)
}

func localPart(addr string) string {
	at := strings.LastIndex(addr, "@")
	if at <= 0 {
		return addr
	}
	return addr[:at]
}

func domainPart(addr string) string {
	at := strings.LastIndex(addr, "@")
	if at < 0 || at == len(addr)-1 {
		return "localhost"
	}
	return addr[at+1:]
}

// graphClientFor returns a GraphClient that uses the connection's outbound proxy
// for token refresh and Graph HTTP. Test hooks keep r.Graph when set.
func (r *Runner) graphClientFor(conn *models.RemoteConnection) (*GraphClient, error) {
	if r.Graph != nil {
		return r.Graph, nil
	}
	client := &GraphClient{}
	httpClient, err := r.httpClientForConnection(conn)
	if err != nil {
		return nil, err
	}
	client.HTTPClient = httpClient
	return client, nil
}

func (r *Runner) httpClientForConnection(conn *models.RemoteConnection) (*http.Client, error) {
	expanded, err := r.expandedProxyURL(conn)
	if err != nil {
		return nil, err
	}
	return HTTPClientForProxy(expanded, 30*time.Second)
}

func (r *Runner) imapDialTLSFor(conn *models.RemoteConnection) (func(network, addr string) (net.Conn, error), error) {
	if r.IMAPDialTLS != nil {
		return r.IMAPDialTLS, nil
	}
	expanded, err := r.expandedProxyURL(conn)
	if err != nil {
		return nil, err
	}
	return DialTLSForProxy(expanded, 25*time.Second)
}

func (r *Runner) expandedProxyURL(conn *models.RemoteConnection) (string, error) {
	if conn == nil || strings.TrimSpace(conn.ProxyURLCipher) == "" {
		return "", nil
	}
	raw, err := OpenProxyURL(r.Secrets, conn.ProxyURLCipher)
	if err != nil {
		return "", fmt.Errorf("proxy secret unavailable")
	}
	return ExpandProxyURL(raw, conn.Address)
}
