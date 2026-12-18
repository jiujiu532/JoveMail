package remotesync

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
	"jovemail/internal/models"
)

// LiveQuery describes a live remote mailbox query against the provider.
type LiveQuery struct {
	Folder  string
	Q       string
	From    string
	Subject string
	Skip    int
	Top     int
	lease   *models.RemotePoolAssignment
}

// LiveMessage is a provider-agnostic live mail summary.
type LiveMessage struct {
	imapUID           uint32
	ProviderMessageID string    `json:"provider_message_id"`
	Subject           string    `json:"subject"`
	FromAddress       string    `json:"from_address"`
	FromName          string    `json:"from_name,omitempty"`
	Preview           string    `json:"preview"`
	ReceivedAt        time.Time `json:"received_at,omitempty"`
	IsRead            bool      `json:"is_read"`
	Folder            string    `json:"folder"`
	HasAttachments    bool      `json:"has_attachments"`
	BodyText          string    `json:"body_text,omitempty"`
	BodyHTML          string    `json:"body_html,omitempty"`
}

// LiveResult is the payload returned by ListLiveMessages.
type LiveResult struct {
	ConnectionID uint          `json:"connection_id"`
	Folder       string        `json:"folder"`
	Messages     []LiveMessage `json:"messages"`
	Source       string        `json:"source"` // graph | imap
}

func clampLiveTop(top int) int {
	if top <= 0 {
		return 25
	}
	if top > 50 {
		return 50
	}
	return top
}

// ListLiveMessages fetches messages live from the provider (not only local imports).
func (r *Runner) ListLiveMessages(ctx context.Context, connectionID, ownerID uint, query LiveQuery) (LiveResult, error) {
	access, err := r.accessContext(ctx, connectionID, ownerID)
	if err != nil {
		return LiveResult{}, err
	}
	// 本地参数错误不代表厂商读取失败，不应影响库存交接。
	if query.Skip < 0 || query.Skip > maxLiveSkip {
		return LiveResult{}, ErrLivePageLimit
	}
	return withProviderRead(ctx, r, access, func() (LiveResult, error) { return r.listLive(ctx, access, query) })
}

func (r *Runner) listLive(ctx context.Context, access *models.RemoteAccessContext, query LiveQuery) (LiveResult, error) {
	conn := *access.Connection
	extra := connectionConfig(&conn)
	query.Folder = models.NormalizeRemoteFolder(query.Folder)
	query.Top = clampLiveTop(query.Top)
	query.lease = access.Assignment

	capability, known := models.RemoteProviderCapabilityByKind(conn.ProviderKind)
	if !known || !capability.LiveImplemented {
		return LiveResult{}, UnsupportedProviderError(conn.ProviderKind)
	}
	if conn.ProviderKind == "microsoft_imap" && graphOnlyIMAPScopes(&conn, extra) {
		return LiveResult{}, fmt.Errorf("graph-only scopes cannot fallback to imap")
	}
	if r.LiveListFunc != nil {
		msgs, liveErr := r.LiveListFunc(ctx, &conn, query)
		if liveErr != nil {
			return LiveResult{}, liveErr
		}
		source := "imap"
		if conn.ProviderKind == "microsoft_graph" {
			source = "graph"
		}
		return liveListResult(access, query.Folder, source, msgs), nil
	}

	// 同 SyncConnection:Microsoft 系连接在锁内重新读取最新 secret_cipher 再解密,
	// 避免用到并发请求已轮换作废的旧 refresh token；gmail_imap/generic_imap 维持
	// 原有的锁外解密,不新增查询。
	isMicrosoft := conn.ProviderKind == "microsoft_graph" || conn.ProviderKind == "microsoft_imap"

	var plain string
	var err error
	if isMicrosoft {
		plain, err = r.decryptLatestSecret(ctx, &conn)
	} else {
		plain, err = openSecret(r.Secrets, conn.SecretCipher)
	}
	if err != nil || strings.TrimSpace(plain) == "" {
		return LiveResult{}, fmt.Errorf("secret unavailable")
	}

	switch conn.ProviderKind {
	case "microsoft_graph":
		msgs, err := r.liveGraph(ctx, &conn, plain, extra, query)
		if err != nil {
			return LiveResult{}, err
		}
		return liveListResult(access, query.Folder, "graph", msgs), nil
	case "microsoft_imap":
		msgs, err := r.liveMicrosoftIMAP(ctx, &conn, plain, extra, query)
		if err != nil {
			return LiveResult{}, err
		}
		return liveListResult(access, query.Folder, "imap", msgs), nil
	case "gmail_imap", "generic_imap":
		msgs, err := r.livePasswordIMAP(ctx, &conn, plain, extra, query)
		if err != nil {
			return LiveResult{}, err
		}
		return liveListResult(access, query.Folder, "imap", msgs), nil
	default:
		return LiveResult{}, UnsupportedProviderError(conn.ProviderKind)
	}
}

func liveListResult(access *models.RemoteAccessContext, folder, source string, msgs []LiveMessage) LiveResult {
	connectionID := uint(0)
	if access != nil && access.Connection != nil {
		connectionID = access.Connection.ID
	}
	return LiveResult{
		ConnectionID: connectionID,
		Folder:       folder,
		Messages:     filterPoolLiveMessages(access, msgs),
		Source:       source,
	}
}

func filterPoolLiveMessages(access *models.RemoteAccessContext, msgs []LiveMessage) []LiveMessage {
	if access == nil || access.Connection == nil {
		return nil
	}
	if !access.Connection.IsPoolAccess() {
		return msgs
	}
	if access.Assignment == nil {
		return nil
	}
	out := make([]LiveMessage, 0, len(msgs))
	for _, msg := range msgs {
		if !access.Assignment.ContainsReceipt(msg.ReceivedAt) {
			continue
		}
		out = append(out, msg)
	}
	return out
}

func (r *Runner) requireManagedConnectionSecret(ctx context.Context, connectionID, actorID uint) (*models.RemoteConnection, extraConfig, error) {
	access, err := r.accessContext(ctx, connectionID, actorID)
	if err != nil {
		return nil, extraConfig{}, err
	}
	if !access.CanManage() {
		return nil, extraConfig{}, ErrProviderWriteForbidden
	}
	return access.Connection, connectionConfig(access.Connection), nil
}

// DeleteProviderMessage deletes a message on the remote provider when supported.
// microsoft_graph: Graph DELETE. IMAP providers return a clear unsupported error.
// Pool assignees can read mail but must not mutate provider-side state.
func (r *Runner) DeleteProviderMessage(ctx context.Context, connectionID, ownerID uint, providerMessageKey string) error {
	conn, extra, err := r.requireManagedConnectionSecret(ctx, connectionID, ownerID)
	if err != nil {
		return err
	}
	switch conn.ProviderKind {
	case "microsoft_graph":
		graphID, ok := parseGraphProviderMessageID(providerMessageKey, conn.ID)
		if !ok || graphID == "" {
			return fmt.Errorf("graph provider message id missing")
		}
		if r.RefreshLocks != nil {
			release := r.RefreshLocks.Lock(conn.ID)
			defer release()
		}
		plain, err := r.decryptLatestSecret(ctx, conn)
		if err != nil || strings.TrimSpace(plain) == "" {
			return fmt.Errorf("secret unavailable")
		}
		client, accessToken, err := r.graphAccess(ctx, conn, plain, extra)
		if err != nil {
			return err
		}
		if r.GraphDeleteFunc != nil {
			return r.GraphDeleteFunc(ctx, accessToken, graphID)
		}
		return client.DeleteMessage(ctx, accessToken, graphID)
	case "microsoft_imap", "gmail_imap", "generic_imap":
		return fmt.Errorf("provider-side delete is not supported for %s", conn.ProviderKind)
	default:
		if capability, ok := models.RemoteProviderCapabilityByKind(conn.ProviderKind); ok && capability.Transport == models.RemoteTransportIMAP {
			return fmt.Errorf("provider-side delete is not supported for %s", conn.ProviderKind)
		}
		return UnsupportedProviderError(conn.ProviderKind)
	}
}

// parseGraphProviderMessageID extracts the Graph message id from stored keys.
// Canonical form: graph:{connectionID}:{graphMessageID}
// Also accepts a bare Graph id when no colon-prefixed scheme is present.
func parseGraphProviderMessageID(key string, connectionID uint) (string, bool) {
	key = strings.TrimSpace(key)
	if key == "" {
		return "", false
	}
	lower := strings.ToLower(key)
	prefix := fmt.Sprintf("graph:%d:", connectionID)
	if strings.HasPrefix(lower, strings.ToLower(prefix)) {
		// Preserve original id casing after the known prefix length.
		return strings.TrimSpace(key[len(prefix):]), true
	}
	if strings.HasPrefix(lower, "graph:") {
		// graph:{id} without connection id, or mismatched connection — take last segment.
		parts := strings.SplitN(key, ":", 3)
		if len(parts) == 3 {
			return strings.TrimSpace(parts[2]), true
		}
		if len(parts) == 2 {
			return strings.TrimSpace(parts[1]), true
		}
	}
	if strings.HasPrefix(lower, "imap:") {
		return "", false
	}
	// Bare provider id from live list / headers.
	return key, true
}

func (r *Runner) graphAccess(ctx context.Context, conn *models.RemoteConnection, refreshToken string, extra extraConfig) (*GraphClient, string, error) {
	client, err := r.graphClientFor(conn)
	if err != nil {
		return nil, "", err
	}
	scope := extra.GraphScope
	if scope == "" && conn.ScopesJSON != "" && !strings.HasPrefix(strings.TrimSpace(conn.ScopesJSON), "{") {
		scope = conn.ScopesJSON
	}
	if strings.TrimSpace(scope) == "" {
		scope = DefaultGraphScope
	}
	var token TokenRefreshResult
	if r.GraphTokenFunc != nil {
		token, err = r.GraphTokenFunc(ctx, extra.ClientID, refreshToken, scope)
	} else {
		token, err = client.RefreshAccessToken(ctx, extra.ClientID, refreshToken, scope)
	}
	if err != nil {
		return nil, "", err
	}
	if err := r.persistRotatedRefreshToken(ctx, conn, token.RefreshToken); err != nil {
		return nil, "", err
	}
	return client, token.AccessToken, nil
}

func connectionConfig(conn *models.RemoteConnection) extraConfig {
	var extra extraConfig
	if strings.HasPrefix(strings.TrimSpace(conn.ScopesJSON), "{") {
		_ = json.Unmarshal([]byte(conn.ScopesJSON), &extra)
	}
	if extra.ClientID == "" {
		extra.ClientID = conn.ClientID
	}
	return extra
}

func sortLiveByReceivedDesc(messages []LiveMessage) {
	slices.SortFunc(messages, func(a, b LiveMessage) int {
		if cmp := b.ReceivedAt.Compare(a.ReceivedAt); cmp != 0 {
			return cmp
		}
		if cmp := strings.Compare(a.Folder, b.Folder); cmp != 0 {
			return cmp
		}
		// IMAP 分批从大 UID 向前读取，同一秒必须沿用该次序，扩大窗口才不会重排旧页。
		if order := cmp.Compare(b.imapUID, a.imapUID); order != 0 {
			return order
		}
		return strings.Compare(a.ProviderMessageID, b.ProviderMessageID)
	})
}

func livePage(messages []LiveMessage, query LiveQuery) []LiveMessage {
	sortLiveByReceivedDesc(messages)
	if query.Skip >= len(messages) {
		return []LiveMessage{}
	}
	return messages[query.Skip:min(len(messages), query.Skip+query.Top)]
}

// 同一封信的附件清单、附件下载、原文读取均先由 Graph 核实收件时间和 ID。
func readGraphMessage[T any](ctx context.Context, r *Runner, connectionID, actorID uint, id string, read func(*GraphClient, string) (T, error)) (T, error) {
	var zero T
	access, err := r.accessContext(ctx, connectionID, actorID)
	if err != nil {
		return zero, err
	}
	conn := access.Connection
	if conn.ProviderKind != "microsoft_graph" {
		return zero, ErrUnsupportedProvider
	}
	if strings.TrimSpace(id) == "" || id == "." || id == ".." {
		return zero, gorm.ErrRecordNotFound
	}
	return withProviderRead(ctx, r, access, func() (T, error) {
		plain, err := r.decryptLatestSecret(ctx, conn)
		if err != nil || strings.TrimSpace(plain) == "" {
			return zero, fmt.Errorf("secret unavailable")
		}
		client, token, err := r.graphAccess(ctx, conn, plain, connectionConfig(conn))
		if err != nil {
			return zero, err
		}
		if conn.IsPoolAccess() {
			receipt, err := client.messageReceipt(ctx, token, id)
			if err != nil {
				return zero, err
			}
			if !access.CanRead() || !access.Assignment.ContainsReceipt(receipt) {
				return zero, gorm.ErrRecordNotFound
			}
		}
		return read(client, token)
	})
}

func (r *Runner) ListLiveAttachments(ctx context.Context, connectionID, ownerID uint, providerMessageID string) ([]GraphAttachment, error) {
	return readGraphMessage(ctx, r, connectionID, ownerID, providerMessageID, func(c *GraphClient, token string) ([]GraphAttachment, error) {
		return c.ListMessageAttachments(ctx, token, providerMessageID)
	})
}

func (r *Runner) DownloadLiveAttachment(ctx context.Context, connectionID, ownerID uint, providerMessageID, attachmentID string) ([]byte, string, string, error) {
	type attachment struct {
		data                  []byte
		contentType, filename string
	}
	if strings.TrimSpace(attachmentID) == "" || attachmentID == "." || attachmentID == ".." {
		return nil, "", "", gorm.ErrRecordNotFound
	}
	a, err := readGraphMessage(ctx, r, connectionID, ownerID, providerMessageID, func(c *GraphClient, token string) (attachment, error) {
		data, typ, name, err := c.GetMessageAttachmentBytes(ctx, token, providerMessageID, attachmentID)
		return attachment{data, typ, name}, err
	})
	return a.data, a.contentType, a.filename, err
}

func (r *Runner) DownloadLiveMIME(ctx context.Context, connectionID, ownerID uint, providerMessageID string) ([]byte, error) {
	return readGraphMessage(ctx, r, connectionID, ownerID, providerMessageID, func(c *GraphClient, token string) ([]byte, error) {
		return c.GetMessageMIME(ctx, token, providerMessageID)
	})
}

// MarkLiveMessageRead marks a Graph live message as read.
// Pool assignees can claim/read live mail but must not change provider read state.
func (r *Runner) MarkLiveMessageRead(ctx context.Context, connectionID, ownerID uint, providerMessageID string) error {
	conn, extra, err := r.requireManagedConnectionSecret(ctx, connectionID, ownerID)
	if err != nil {
		return err
	}
	if conn.ProviderKind != "microsoft_graph" {
		return fmt.Errorf("live mark-read currently requires microsoft_graph")
	}
	if r.RefreshLocks != nil {
		release := r.RefreshLocks.Lock(conn.ID)
		defer release()
	}
	plain, err := r.decryptLatestSecret(ctx, conn)
	if err != nil || strings.TrimSpace(plain) == "" {
		return fmt.Errorf("secret unavailable")
	}
	client, accessToken, err := r.graphAccess(ctx, conn, plain, extra)
	if err != nil {
		return err
	}
	if r.GraphMarkReadFunc != nil {
		return r.GraphMarkReadFunc(ctx, accessToken, providerMessageID)
	}
	return client.MarkMessageRead(ctx, accessToken, providerMessageID)
}

func (r *Runner) liveMicrosoftIMAP(ctx context.Context, conn *models.RemoteConnection, refreshToken string, extra extraConfig, query LiveQuery) ([]LiveMessage, error) {
	client, err := r.graphClientFor(conn)
	if err != nil {
		return nil, err
	}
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
		token, err = client.RefreshAccessToken(ctx, extra.ClientID, refreshToken, scope)
	}
	if err != nil {
		return nil, err
	}
	if err := r.persistRotatedRefreshToken(ctx, conn, token.RefreshToken); err != nil {
		return nil, err
	}
	host, hostErr := resolveIMAPHost(conn.ProviderKind, conn.Address, extra.IMAPHost)
	if hostErr != nil {
		return nil, hostErr
	}
	return r.fetchIMAPLive(ctx, conn, host, extra.IMAPPort, conn.Address, "", token.AccessToken, query)
}

func (r *Runner) livePasswordIMAP(ctx context.Context, conn *models.RemoteConnection, password string, extra extraConfig, query LiveQuery) ([]LiveMessage, error) {
	host, err := resolveIMAPHost(conn.ProviderKind, conn.Address, extra.IMAPHost)
	if err != nil {
		return nil, err
	}
	if r.IMAPFetchFunc != nil {
		list, err := r.IMAPFetchFunc(host, conn.Address, password, query.Skip+query.Top)
		if err != nil {
			return nil, err
		}
		out := make([]LiveMessage, 0, len(list))
		for _, im := range list {
			if query.lease == nil || query.lease.ContainsReceipt(im.InternalDate) {
				out = append(out, liveFromIMAP(im, query.Folder))
			}
		}
		return livePage(out, query), nil
	}
	return r.fetchIMAPLive(ctx, conn, host, extra.IMAPPort, conn.Address, password, "", query)
}

func (r *Runner) fetchIMAPLive(ctx context.Context, conn *models.RemoteConnection, host string, port int, user, pass, accessToken string, query LiveQuery) ([]LiveMessage, error) {
	// folder=all: 合并 inbox + junk；任一逻辑文件夹失败则 fail-closed（可忽略明确 folder-not-found）。
	folders := []string{query.Folder}
	if models.NormalizeRemoteFolder(query.Folder) == "all" {
		folders = []string{"inbox", "junk"}
	}
	dialTLS, dialErr := r.imapDialTLSFor(conn)
	if dialErr != nil {
		return nil, dialErr
	}
	var merged []LiveMessage
	var missing error
	found := false
	for _, folder := range folders {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		var list []IMAPMessage
		var err error
		for _, name := range imapFolderCandidates(folder) {
			fetcher := &IMAPFetch{
				Host: host, Port: port, User: user, Pass: pass, AccessToken: accessToken,
				Folder: name, Subject: query.Subject, From: query.From, Keyword: query.Q,
				DialTLS: dialTLS,
			}
			list, err = fetcher.liveWindow(ctx, query)
			if err == nil {
				break
			}
			// 候选文件夹名不存在时继续试下一个；其它错误（鉴权/网络）立即 fail-closed。
			if isIgnorableIMAPFolderError(err) {
				continue
			}
			break
		}
		if err != nil {
			if isIgnorableIMAPFolderError(err) {
				// 该逻辑文件夹所有候选均不存在：folder=all 时忽略此侧，单 folder 仍返回错误。
				if models.NormalizeRemoteFolder(query.Folder) == "all" {
					missing = err
					continue
				}
			}
			return nil, err
		}
		found = true
		for _, im := range list {
			merged = append(merged, liveFromIMAP(im, folder))
		}
	}
	if !found {
		return nil, missing
	}
	return livePage(merged, query), nil
}

// isIgnorableIMAPFolderError 仅放行明确的 folder-not-found；401/reauth/网络必须 fail-closed。
func isIgnorableIMAPFolderError(err error) bool {
	if err == nil {
		return false
	}
	lower := strings.ToLower(err.Error())
	// 鉴权/网络类绝不可忽略
	for _, needle := range []string{"auth", "login", "xoauth", "invalid_grant", "reauthorization", "timeout", "connection refused", "connection reset", "tls", "i/o timeout", "401", "unauthorized"} {
		if strings.Contains(lower, needle) {
			return false
		}
	}
	return strings.Contains(lower, "not found") ||
		strings.Contains(lower, "doesn't exist") ||
		strings.Contains(lower, "does not exist") ||
		strings.Contains(lower, "unknown mailbox") ||
		strings.Contains(lower, "no such mailbox") ||
		strings.Contains(lower, "nonexistent")
}

func liveFromGraph(gm graphMessage, folder string) LiveMessage {
	received, _ := time.Parse(time.RFC3339, gm.ReceivedDateTime)
	preview := gm.BodyPreview
	bodyText, bodyHTML := "", ""
	if gm.Body != nil {
		if strings.EqualFold(gm.Body.ContentType, "html") {
			bodyHTML = gm.Body.Content
		} else {
			bodyText = gm.Body.Content
		}
	}
	if preview == "" {
		preview = bodyText
	}
	return LiveMessage{
		ProviderMessageID: gm.ID,
		Subject:           gm.Subject,
		FromAddress:       graphFrom(gm),
		FromName:          graphFromName(gm),
		Preview:           preview,
		ReceivedAt:        received,
		IsRead:            gm.IsRead,
		Folder:            folder,
		HasAttachments:    gm.HasAttachments,
		BodyText:          bodyText,
		BodyHTML:          bodyHTML,
	}
}

func liveFromIMAP(im IMAPMessage, folder string) LiveMessage {
	received := im.InternalDate
	return LiveMessage{
		imapUID:           im.UID,
		ProviderMessageID: fmt.Sprintf("imap-%s-%d-%d", folder, im.UIDValidity, im.UID),
		Subject:           im.Subject,
		FromAddress:       im.From,
		Preview:           truncatePreview(im.Body, 240),
		ReceivedAt:        received,
		IsRead:            false,
		Folder:            folder,
		HasAttachments:    false,
		BodyText:          im.Body,
	}
}

func truncatePreview(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

func imapFolderName(folder string) string {
	cands := imapFolderCandidates(folder)
	if len(cands) == 0 {
		return "INBOX"
	}
	return cands[0]
}

// imapFolderCandidates returns alternate SELECT names for common providers.
func imapFolderCandidates(folder string) []string {
	switch models.NormalizeRemoteFolder(folder) {
	case "junk":
		return []string{"Junk", "Junk Email", "JunkEmail", "[Gmail]/Spam", "Spam"}
	case "deleted":
		return []string{"Deleted", "Deleted Items", "Trash", "[Gmail]/Trash"}
	case "all":
		return []string{"INBOX", "[Gmail]/All Mail"}
	default:
		return []string{"INBOX"}
	}
}

func graphOnlyIMAPScopes(conn *models.RemoteConnection, extra extraConfig) bool {
	scopes := strings.TrimSpace(conn.ScopesJSON)
	if strings.HasPrefix(scopes, "{") {
		scopes = strings.TrimSpace(extra.GraphScope)
	}
	return scopes != "" && !strings.Contains(strings.ToLower(scopes), "imap")
}
