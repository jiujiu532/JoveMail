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
	var conn models.RemoteConnection
	if err := r.DB.WithContext(ctx).Where("id = ? AND owner_id = ?", connectionID, ownerID).First(&conn).Error; err != nil {
		return LiveResult{}, err
	}
	plain, err := openSecret(r.Secrets, conn.SecretCipher)
	if err != nil || strings.TrimSpace(plain) == "" {
		return LiveResult{}, fmt.Errorf("secret unavailable")
	}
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

	if (conn.ProviderKind == "microsoft_graph" || conn.ProviderKind == "microsoft_imap") && r.RefreshLocks != nil {
		release := r.RefreshLocks.Lock(conn.ID)
		defer release()
	}

	switch conn.ProviderKind {
	case "microsoft_graph":
		msgs, err := r.liveGraph(ctx, &conn, plain, extra, query)
		if err != nil && shouldFallbackGraphToIMAP(err) {
			// Production fallback: Graph failed (non-auth) → try Outlook IMAP with same refresh token.
			fallback, err2 := r.liveMicrosoftIMAP(ctx, &conn, plain, extra, query)
			if err2 == nil {
				return LiveResult{ConnectionID: conn.ID, Folder: query.Folder, Messages: fallback, Source: "fallback_imap"}, nil
			}
			return LiveResult{}, fmt.Errorf("graph: %v; imap fallback: %w", err, err2)
		}
		if err != nil {
			return LiveResult{}, err
		}
		return LiveResult{ConnectionID: conn.ID, Folder: query.Folder, Messages: msgs, Source: "graph"}, nil
	case "microsoft_imap":
		msgs, err := r.liveMicrosoftIMAP(ctx, &conn, plain, extra, query)
		if err != nil {
			return LiveResult{}, err
		}
		return LiveResult{ConnectionID: conn.ID, Folder: query.Folder, Messages: msgs, Source: "imap"}, nil
	case "gmail_imap", "generic_imap":
		msgs, err := r.livePasswordIMAP(ctx, &conn, plain, extra, query)
		if err != nil {
			return LiveResult{}, err
		}
		return LiveResult{ConnectionID: conn.ID, Folder: query.Folder, Messages: msgs, Source: "imap"}, nil
	default:
		return LiveResult{}, fmt.Errorf("unsupported provider %s", conn.ProviderKind)
	}
}

// shouldFallbackGraphToIMAP returns true for transient/path failures, not credential revocation.
func shouldFallbackGraphToIMAP(err error) bool {
	if err == nil {
		return false
	}
	if isReauthorizationError(err) {
		return false
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "secret unavailable") || strings.Contains(msg, "client_id") {
		return false
	}
	return true
}

func (r *Runner) graphAccess(ctx context.Context, conn *models.RemoteConnection, refreshToken string, extra extraConfig) (*GraphClient, string, error) {
	client := r.Graph
	if client == nil {
		client = &GraphClient{}
	}
	scope := extra.GraphScope
	if scope == "" && conn.ScopesJSON != "" && !strings.HasPrefix(strings.TrimSpace(conn.ScopesJSON), "{") {
		scope = conn.ScopesJSON
	}
	var token TokenRefreshResult
	var err error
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

func (r *Runner) loadConnectionSecret(ctx context.Context, connectionID, ownerID uint) (*models.RemoteConnection, string, extraConfig, error) {
	var conn models.RemoteConnection
	if err := r.DB.WithContext(ctx).Where("id = ? AND owner_id = ?", connectionID, ownerID).First(&conn).Error; err != nil {
		return nil, "", extraConfig{}, err
	}
	plain, err := openSecret(r.Secrets, conn.SecretCipher)
	if err != nil || strings.TrimSpace(plain) == "" {
		return nil, "", extraConfig{}, fmt.Errorf("secret unavailable")
	}
	var extra extraConfig
	if strings.HasPrefix(strings.TrimSpace(conn.ScopesJSON), "{") {
		_ = json.Unmarshal([]byte(conn.ScopesJSON), &extra)
	}
	if extra.ClientID == "" {
		extra.ClientID = conn.ClientID
	}
	if (conn.ProviderKind == "microsoft_graph" || conn.ProviderKind == "microsoft_imap") && r.RefreshLocks != nil {
		// caller should hold lock for multi-step ops; single refresh is still serialized here if Lock used by outer
	}
	return &conn, plain, extra, nil
}

func (r *Runner) liveGraph(ctx context.Context, conn *models.RemoteConnection, refreshToken string, extra extraConfig, query LiveQuery) ([]LiveMessage, error) {
	client, accessToken, err := r.graphAccess(ctx, conn, refreshToken, extra)
	if err != nil {
		return nil, err
	}
	// folder=all: merge inbox + junk like outlookEmail external/emails.
	if query.Folder == "all" {
		inbox, err1 := client.ListMessagesQuery(ctx, accessToken, GraphListQuery{
			Folder: "inbox", Q: query.Q, From: query.From, Subject: query.Subject, Skip: query.Skip, Top: query.Top,
		})
		junk, err2 := client.ListMessagesQuery(ctx, accessToken, GraphListQuery{
			Folder: "junk", Q: query.Q, From: query.From, Subject: query.Subject, Skip: query.Skip, Top: query.Top,
		})
		if err1 != nil && err2 != nil {
			return nil, err1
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
	conn, plain, extra, err := r.loadConnectionSecret(ctx, connectionID, ownerID)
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
	client, accessToken, err := r.graphAccess(ctx, conn, plain, extra)
	if err != nil {
		return nil, err
	}
	return client.ListMessageAttachments(ctx, accessToken, providerMessageID)
}

// DownloadLiveAttachment downloads one Graph attachment by provider ids.
func (r *Runner) DownloadLiveAttachment(ctx context.Context, connectionID, ownerID uint, providerMessageID, attachmentID string) ([]byte, string, string, error) {
	conn, plain, extra, err := r.loadConnectionSecret(ctx, connectionID, ownerID)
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
	client, accessToken, err := r.graphAccess(ctx, conn, plain, extra)
	if err != nil {
		return nil, "", "", err
	}
	return client.GetMessageAttachmentBytes(ctx, accessToken, providerMessageID, attachmentID)
}

// DownloadLiveMIME downloads Graph message MIME (.eml).
func (r *Runner) DownloadLiveMIME(ctx context.Context, connectionID, ownerID uint, providerMessageID string) ([]byte, error) {
	conn, plain, extra, err := r.loadConnectionSecret(ctx, connectionID, ownerID)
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
	client, accessToken, err := r.graphAccess(ctx, conn, plain, extra)
	if err != nil {
		return nil, err
	}
	return client.GetMessageMIME(ctx, accessToken, providerMessageID)
}

// MarkLiveMessageRead marks a Graph live message as read.
func (r *Runner) MarkLiveMessageRead(ctx context.Context, connectionID, ownerID uint, providerMessageID string) error {
	conn, plain, extra, err := r.loadConnectionSecret(ctx, connectionID, ownerID)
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
	client, accessToken, err := r.graphAccess(ctx, conn, plain, extra)
	if err != nil {
		return err
	}
	return client.MarkMessageRead(ctx, accessToken, providerMessageID)
}

func (r *Runner) liveMicrosoftIMAP(ctx context.Context, conn *models.RemoteConnection, refreshToken string, extra extraConfig, query LiveQuery) ([]LiveMessage, error) {
	client := r.Graph
	if client == nil {
		client = &GraphClient{}
	}
	scope := "https://outlook.office.com/IMAP.AccessAsUser.All offline_access"
	if extra.GraphScope != "" {
		scope = extra.GraphScope
	} else if conn.ScopesJSON != "" && !strings.HasPrefix(strings.TrimSpace(conn.ScopesJSON), "{") {
		scope = conn.ScopesJSON
	}
	var token TokenRefreshResult
	var err error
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
	host := extra.IMAPHost
	if host == "" {
		host = "outlook.office365.com"
	}
	return r.fetchIMAPLive(host, extra.IMAPPort, conn.Address, "", token.AccessToken, query)
}

func (r *Runner) livePasswordIMAP(ctx context.Context, conn *models.RemoteConnection, password string, extra extraConfig, query LiveQuery) ([]LiveMessage, error) {
	_ = ctx
	host := extra.IMAPHost
	if host == "" {
		host = defaultIMAPHost(conn.ProviderKind, conn.Address)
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
	return r.fetchIMAPLive(host, extra.IMAPPort, conn.Address, password, "", query)
}

func (r *Runner) fetchIMAPLive(host string, port int, user, pass, accessToken string, query LiveQuery) ([]LiveMessage, error) {
	// folder=all: merge inbox + junk candidates (best-effort).
	folders := []string{query.Folder}
	if models.NormalizeRemoteFolder(query.Folder) == "all" {
		folders = []string{"inbox", "junk"}
	}
	var merged []LiveMessage
	var lastErr error
	for _, folder := range folders {
		var list []IMAPMessage
		var err error
		for _, name := range imapFolderCandidates(folder) {
			fetcher := &IMAPFetch{
				Host: host, Port: port, User: user, Pass: pass, AccessToken: accessToken,
				Folder: name, Subject: query.Subject, From: query.From, Keyword: query.Q,
			}
			list, err = fetcher.FetchRecent(query.Top + query.Skip)
			if err == nil {
				lastErr = nil
				break
			}
			lastErr = err
		}
		if lastErr != nil {
			continue
		}
		for _, im := range list {
			merged = append(merged, liveFromIMAP(im, models.NormalizeRemoteFolder(folder)))
		}
	}
	if len(merged) == 0 && lastErr != nil {
		return nil, lastErr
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
