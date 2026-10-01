package remotesync

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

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
}

// LiveMessage is a provider-agnostic live mail summary.
type LiveMessage struct {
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

func clampLiveSkip(skip int) int {
	if skip < 0 {
		return 0
	}
	if skip > 1000 {
		return 1000
	}
	return skip
}

// ListLiveMessages fetches messages live from the provider (not only local imports).
func (r *Runner) ListLiveMessages(ctx context.Context, connectionID, ownerID uint, query LiveQuery) (LiveResult, error) {
	access, err := r.accessContext(ctx, connectionID, ownerID)
	if err != nil {
		return LiveResult{}, err
	}
	conn := *access.Connection
	var extra extraConfig
	if strings.HasPrefix(strings.TrimSpace(conn.ScopesJSON), "{") {
		_ = json.Unmarshal([]byte(conn.ScopesJSON), &extra)
	}
	if extra.ClientID == "" {
		extra.ClientID = conn.ClientID
	}
	query.Folder = models.NormalizeRemoteFolder(query.Folder)
	query.Top = clampLiveTop(query.Top)
	query.Skip = clampLiveSkip(query.Skip)

	capability, known := models.RemoteProviderCapabilityByKind(conn.ProviderKind)
	if !known || !capability.LiveImplemented {
		return LiveResult{}, UnsupportedProviderError(conn.ProviderKind)
	}
	if conn.ProviderKind == "microsoft_imap" &&
		conn.ScopesJSON != "" &&
		!strings.HasPrefix(strings.TrimSpace(conn.ScopesJSON), "{") &&
		!strings.Contains(strings.ToLower(conn.ScopesJSON), "imap") {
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
	if isMicrosoft && r.RefreshLocks != nil {
		release := r.RefreshLocks.Lock(conn.ID)
		defer release()
	}

	var plain string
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
	if access == nil || access.Connection == nil || !access.Connection.IsPoolAccess() || access.Assignment == nil {
		return msgs
	}
	assignedAt := access.Assignment.AssignedAt
	out := make([]LiveMessage, 0, len(msgs))
	for _, msg := range msgs {
		if msg.ReceivedAt.IsZero() || msg.ReceivedAt.Before(assignedAt) {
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
	return r.loadConnectionSecret(ctx, connectionID, actorID)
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

// loadConnectionSecret 只查连接与解析 extra 配置,不做解密。解密动作交给调用方
// 在（视 provider 而定的）加锁之后再调用 decryptLatestSecret,避免锁外读取到即将
// 被并发请求轮换作废的旧 refresh token 快照。
func (r *Runner) loadConnectionSecret(ctx context.Context, connectionID, ownerID uint) (*models.RemoteConnection, extraConfig, error) {
	access, err := r.accessContext(ctx, connectionID, ownerID)
	if err != nil {
		return nil, extraConfig{}, err
	}
	conn := access.Connection
	var extra extraConfig
	if strings.HasPrefix(strings.TrimSpace(conn.ScopesJSON), "{") {
		_ = json.Unmarshal([]byte(conn.ScopesJSON), &extra)
	}
	if extra.ClientID == "" {
		extra.ClientID = conn.ClientID
	}
	return conn, extra, nil
}

func (r *Runner) liveGraph(ctx context.Context, conn *models.RemoteConnection, refreshToken string, extra extraConfig, query LiveQuery) ([]LiveMessage, error) {
	client, accessToken, err := r.graphAccess(ctx, conn, refreshToken, extra)
	if err != nil {
		return nil, err
	}
	// folder=all: merge inbox + junk；任一文件夹失败则 fail-closed（避免半结果当成功）。
	if query.Folder == "all" {
		inbox, err1 := client.ListMessagesQuery(ctx, accessToken, GraphListQuery{
			Folder: "inbox", Q: query.Q, From: query.From, Subject: query.Subject, Skip: query.Skip, Top: query.Top,
		})
		if err1 != nil {
			return nil, err1
		}
		junk, err2 := client.ListMessagesQuery(ctx, accessToken, GraphListQuery{
			Folder: "junk", Q: query.Q, From: query.From, Subject: query.Subject, Skip: query.Skip, Top: query.Top,
		})
		if err2 != nil {
			return nil, err2
		}
		out := make([]LiveMessage, 0, len(inbox)+len(junk))
		for _, gm := range inbox {
			out = append(out, liveFromGraph(gm, "inbox"))
		}
		for _, gm := range junk {
			out = append(out, liveFromGraph(gm, "junk"))
		}
		sortLiveByReceivedDesc(out)
		if len(out) > query.Top {
			out = out[:query.Top]
		}
		return out, nil
	}
	list, err := client.ListMessagesQuery(ctx, accessToken, GraphListQuery{
		Folder:  query.Folder,
		Q:       query.Q,
		From:    query.From,
		Subject: query.Subject,
		Skip:    query.Skip,
		Top:     query.Top,
	})
	if err != nil {
		return nil, err
	}
	out := make([]LiveMessage, 0, len(list))
	for _, gm := range list {
		out = append(out, liveFromGraph(gm, query.Folder))
	}
	return out, nil
}

func sortLiveByReceivedDesc(messages []LiveMessage) {
	for i := 0; i < len(messages); i++ {
		for j := i + 1; j < len(messages); j++ {
			if messages[j].ReceivedAt.After(messages[i].ReceivedAt) {
				messages[i], messages[j] = messages[j], messages[i]
			}
		}
	}
}

// ListLiveAttachments lists Graph attachments for a live provider message id.
func (r *Runner) ListLiveAttachments(ctx context.Context, connectionID, ownerID uint, providerMessageID string) ([]GraphAttachment, error) {
	conn, extra, err := r.loadConnectionSecret(ctx, connectionID, ownerID)
	if err != nil {
		return nil, err
	}
	if conn.ProviderKind != "microsoft_graph" {
		return nil, fmt.Errorf("live attachments currently require microsoft_graph")
	}
	if r.RefreshLocks != nil {
		release := r.RefreshLocks.Lock(conn.ID)
		defer release()
	}
	plain, err := r.decryptLatestSecret(ctx, conn)
	if err != nil || strings.TrimSpace(plain) == "" {
		return nil, fmt.Errorf("secret unavailable")
	}
	client, accessToken, err := r.graphAccess(ctx, conn, plain, extra)
	if err != nil {
		return nil, err
	}
	return client.ListMessageAttachments(ctx, accessToken, providerMessageID)
}

// DownloadLiveAttachment downloads one Graph attachment by provider ids.
func (r *Runner) DownloadLiveAttachment(ctx context.Context, connectionID, ownerID uint, providerMessageID, attachmentID string) ([]byte, string, string, error) {
	conn, extra, err := r.loadConnectionSecret(ctx, connectionID, ownerID)
	if err != nil {
		return nil, "", "", err
	}
	if conn.ProviderKind != "microsoft_graph" {
		return nil, "", "", fmt.Errorf("live attachments currently require microsoft_graph")
	}
	if r.RefreshLocks != nil {
		release := r.RefreshLocks.Lock(conn.ID)
		defer release()
	}
	plain, err := r.decryptLatestSecret(ctx, conn)
	if err != nil || strings.TrimSpace(plain) == "" {
		return nil, "", "", fmt.Errorf("secret unavailable")
	}
	client, accessToken, err := r.graphAccess(ctx, conn, plain, extra)
	if err != nil {
		return nil, "", "", err
	}
	return client.GetMessageAttachmentBytes(ctx, accessToken, providerMessageID, attachmentID)
}

// DownloadLiveMIME downloads Graph message MIME (.eml).
func (r *Runner) DownloadLiveMIME(ctx context.Context, connectionID, ownerID uint, providerMessageID string) ([]byte, error) {
	conn, extra, err := r.loadConnectionSecret(ctx, connectionID, ownerID)
	if err != nil {
		return nil, err
	}
	if conn.ProviderKind != "microsoft_graph" {
		return nil, fmt.Errorf("live raw mime currently require microsoft_graph")
	}
	if r.RefreshLocks != nil {
		release := r.RefreshLocks.Lock(conn.ID)
		defer release()
	}
	plain, err := r.decryptLatestSecret(ctx, conn)
	if err != nil || strings.TrimSpace(plain) == "" {
		return nil, fmt.Errorf("secret unavailable")
	}
	client, accessToken, err := r.graphAccess(ctx, conn, plain, extra)
	if err != nil {
		return nil, err
	}
	return client.GetMessageMIME(ctx, accessToken, providerMessageID)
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
		// test hook: only recent inbox, ignore advanced filters
		list, err := r.IMAPFetchFunc(host, conn.Address, password, query.Top)
		if err != nil {
			return nil, err
		}
		out := make([]LiveMessage, 0, len(list))
		for _, im := range list {
			out = append(out, liveFromIMAP(im, query.Folder))
		}
		return out, nil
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
	var firstErr error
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
			list, err = fetcher.FetchRecent(ctx, query.Top+query.Skip)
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
					continue
				}
			}
			if firstErr == nil {
				firstErr = err
			}
			// folder=all 任一非可忽略失败 → 立即返回
			return nil, err
		}
		for _, im := range list {
			merged = append(merged, liveFromIMAP(im, models.NormalizeRemoteFolder(folder)))
		}
	}
	if firstErr != nil && len(merged) == 0 {
		return nil, firstErr
	}
	sortLiveByReceivedDesc(merged)
	if query.Skip > 0 && query.Skip < len(merged) {
		merged = merged[query.Skip:]
	} else if query.Skip >= len(merged) {
		merged = nil
	}
	if len(merged) > query.Top {
		merged = merged[:query.Top]
	}
	return merged, nil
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
	received, _ := time.Parse(time.RFC1123Z, im.Date)
	if received.IsZero() {
		received, _ = time.Parse(time.RFC1123, im.Date)
	}
	return LiveMessage{
		ProviderMessageID: fmt.Sprintf("imap-uid-%d", im.UID),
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
