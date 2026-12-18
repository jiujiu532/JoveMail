package remotesync

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/quota"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// StorageGate 在自绑副本写事务内按实际字节检查账号总占用。
type StorageGate func(tx *gorm.DB, ownerID uint, occupied int64) error

// ErrStorageExhausted stops PullAll without rolling back already imported rows.
var ErrStorageExhausted = errors.New("storage exhausted")

const pullAllStoppedStorage = "storage_exhausted"
const pullAllPageSize = 50

type remoteImportMode struct {
	Folder          string
	IgnoreTombstone bool
}

// PullAllResult is the local-import outcome of a full mailbox pull.
type PullAllResult struct {
	Imported      int
	StoppedReason string
}

// PullAll re-imports provider mail newest-first, ignoring tombstones.
// Self-bound owner only. Pool assignees are rejected by CanManage.
func (r *Runner) PullAll(ctx context.Context, connectionID, actorID uint) (PullAllResult, error) {
	access, err := r.accessContext(ctx, connectionID, actorID)
	if err != nil {
		return PullAllResult{}, err
	}
	if !access.CanManage() {
		return PullAllResult{}, gorm.ErrRecordNotFound
	}
	conn := *access.Connection
	access.Connection = &conn

	capability, known := models.RemoteProviderCapabilityByKind(conn.ProviderKind)
	if !known || !capability.SyncImplemented {
		return PullAllResult{}, UnsupportedProviderError(conn.ProviderKind)
	}

	extra := connectionConfig(&conn)
	if conn.ProviderKind == "microsoft_imap" && (conn.SecretKind != "oauth_refresh" || graphOnlyIMAPScopes(&conn, extra)) {
		return PullAllResult{}, ErrUnsupportedProvider
	}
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
		return PullAllResult{}, fmt.Errorf("secret unavailable")
	}

	mode := remoteImportMode{IgnoreTombstone: true}
	switch conn.ProviderKind {
	case "microsoft_graph":
		return r.pullAllGraph(ctx, access, plain, extra, mode)
	case "microsoft_imap":
		n, stopped, err := r.pullAllMicrosoftIMAP(ctx, access, plain, extra, mode)
		return PullAllResult{Imported: n, StoppedReason: stopped}, err
	case "gmail_imap", "generic_imap":
		n, stopped, err := r.pullAllIMAP(ctx, access, plain, extra, mode)
		return PullAllResult{Imported: n, StoppedReason: stopped}, err
	default:
		return PullAllResult{}, UnsupportedProviderError(conn.ProviderKind)
	}
}

func (r *Runner) pullAllGraph(ctx context.Context, access *models.RemoteAccessContext, refreshToken string, extra extraConfig, mode remoteImportMode) (PullAllResult, error) {
	conn := access.Connection
	client, token, err := r.graphAccess(ctx, conn, refreshToken, extra)
	if err != nil {
		return PullAllResult{}, err
	}
	var result PullAllResult
	visit := func(rows []graphMessage) (bool, error) {
		for _, gm := range rows {
			if err := ctx.Err(); err != nil {
				return true, err
			}
			n, stopped, err := r.importGraphMessage(ctx, access, gm, mode)
			result.Imported += n
			if err != nil || stopped != "" {
				result.StoppedReason = stopped
				return true, err
			}
		}
		return false, nil
	}
	if r.GraphListFunc != nil {
		list, err := r.GraphListFunc(ctx, token, pullAllPageSize)
		if err == nil {
			_, err = visit(list)
		}
		return result, err
	}
	for _, folder := range []string{"inbox", "junk"} {
		mode.Folder = folder
		err := client.walkMessages(ctx, token, GraphListQuery{Folder: folder, Top: pullAllPageSize}, visit)
		if err != nil || result.StoppedReason != "" {
			return result, err
		}
	}
	return result, nil
}

func (r *Runner) pullAllIMAP(ctx context.Context, access *models.RemoteAccessContext, password string, extra extraConfig, mode remoteImportMode) (int, string, error) {
	return r.pullIMAPFolders(ctx, access, password, "", extra, mode)
}

func (r *Runner) pullAllMicrosoftIMAP(ctx context.Context, access *models.RemoteAccessContext, refreshToken string, extra extraConfig, mode remoteImportMode) (int, string, error) {
	conn := access.Connection
	client, err := r.graphClientFor(conn)
	if err != nil {
		return 0, "", err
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
		return 0, "", err
	}
	if err := r.persistRotatedRefreshToken(ctx, conn, token.RefreshToken); err != nil {
		return 0, "", err
	}
	return r.pullIMAPFolders(ctx, access, "", token.AccessToken, extra, mode)
}

func (r *Runner) pullIMAPFolders(ctx context.Context, access *models.RemoteAccessContext, password, token string, extra extraConfig, mode remoteImportMode) (int, string, error) {
	conn := access.Connection
	host, err := resolveIMAPHost(conn.ProviderKind, conn.Address, extra.IMAPHost)
	if err != nil {
		return 0, "", err
	}
	if r.IMAPFetchFunc != nil {
		if token != "" {
			password = token
		}
		list, err := r.IMAPFetchFunc(host, conn.Address, password, pullAllPageSize)
		if err != nil {
			return 0, "", err
		}
		return r.importIMAPMessagesPull(ctx, access, reverseIMAP(list), mode)
	}
	dial, err := r.imapDialTLSFor(conn)
	if err != nil {
		return 0, "", err
	}
	imported := 0
	var stopped string
	for _, folder := range []string{"inbox", "junk"} {
		mode.Folder = folder
		for _, name := range imapFolderCandidates(folder) {
			fetcher := IMAPFetch{Host: host, Port: extra.IMAPPort, User: conn.Address, Pass: password, AccessToken: token, DialTLS: dial, Folder: name}
			err = fetcher.walk(ctx, 0, func(rows []IMAPMessage) (bool, error) {
				n, reason, err := r.importIMAPMessagesPull(ctx, access, rows, mode)
				imported += n
				stopped = reason
				return reason != "" || err != nil, err
			})
			if err == nil || !isIgnorableIMAPFolderError(err) {
				break
			}
		}
		if folder == "junk" && isIgnorableIMAPFolderError(err) {
			return imported, "", nil
		}
		if err != nil || stopped != "" {
			return imported, stopped, err
		}
	}
	return imported, "", nil
}

func reverseIMAP(list []IMAPMessage) []IMAPMessage {
	out := make([]IMAPMessage, len(list))
	for i, item := range list {
		out[len(list)-1-i] = item
	}
	return out
}

func (r *Runner) importIMAPMessagesPull(ctx context.Context, access *models.RemoteAccessContext, list []IMAPMessage, mode remoteImportMode) (int, string, error) {
	imported := 0
	for _, im := range list {
		n, stopped, err := r.importIMAPMessage(ctx, access, im, mode)
		imported += n
		if err != nil {
			return imported, "", err
		}
		if stopped != "" {
			return imported, stopped, nil
		}
	}
	return imported, "", nil
}

func (r *Runner) importGraphMessage(ctx context.Context, access *models.RemoteAccessContext, gm graphMessage, mode remoteImportMode) (int, string, error) {
	conn := access.Connection
	received, _ := time.Parse(time.RFC3339Nano, gm.ReceivedDateTime)
	if conn.IsPoolAccess() && (!access.CanRead() || !access.Assignment.ContainsReceipt(received)) {
		return 0, "", nil
	}
	if strings.TrimSpace(gm.ID) == "" {
		return 0, "", ErrIncompletePage
	}
	providerMsgID := fmt.Sprintf("graph:%d:%s", conn.ID, gm.ID)
	if skip, err := r.shouldSkipRemoteImport(ctx, access, providerMsgID, mode); skip || err != nil {
		return 0, "", err
	}
	fromAddr, fromName := graphFrom(gm), graphFromName(gm)
	bodyText, bodyHTML := "", ""
	if gm.Body != nil {
		if strings.EqualFold(gm.Body.ContentType, "html") {
			bodyHTML = gm.Body.Content
		} else {
			bodyText = gm.Body.Content
		}
	}
	if bodyText == "" {
		bodyText = gm.BodyPreview
	}
	now := time.Now()
	ownerID, assignmentID, generation := remoteMessageGrant(access)
	msg := models.Message{
		ID:                 uuid.NewString(),
		Recipient:          conn.Address,
		RecipientLocal:     localPart(conn.Address),
		RecipientDomain:    domainPart(conn.Address),
		RootDomain:         domainPart(conn.Address),
		OwnerID:            &ownerID,
		RemoteConnectionID: &conn.ID,
		RemoteAssignmentID: assignmentID,
		AccessGeneration:   generation,
		ProviderMessageKey: providerMsgID,
		FromAddress:        fromAddr,
		FromName:           fromName,
		Subject:            gm.Subject,
		TextContent:        bodyText,
		HTMLContent:        bodyHTML,
		HeadersJSON:        remoteImportHeaders(conn, mode.folder(), providerMsgID, received, "", gm.HasAttachments, gm.Body == nil),
		Seen:               gm.IsRead,
		OccupiedBytes:      quota.OccupiedOf("", 0, bodyText, bodyHTML, 0),
		OccupiedBytesReady: true,
		ExpiresAt:          now.Add(72 * time.Hour),
	}
	if err := r.saveImportedMessage(ctx, access, &msg); err != nil {
		if errors.Is(err, ErrStorageExhausted) || quota.IsQuotaExhausted(err) {
			return 0, pullAllStoppedStorage, nil
		}
		if isUniqueViolation(err) {
			return 0, "", nil
		}
		return 0, "", err
	}
	if mode.IgnoreTombstone {
		_ = r.clearTombstone(ctx, conn.ID, providerMsgID)
	}
	return 1, "", nil
}

func (r *Runner) importIMAPMessage(ctx context.Context, access *models.RemoteAccessContext, im IMAPMessage, mode remoteImportMode) (int, string, error) {
	conn := access.Connection
	if conn.IsPoolAccess() && (!access.CanRead() || !access.Assignment.ContainsReceipt(im.InternalDate)) {
		return 0, "", nil
	}
	if im.UID == 0 || im.UIDValidity == 0 {
		return 0, "", ErrIncompletePage
	}
	providerMsgID := fmt.Sprintf("imap:%d:%s:%d:%d", conn.ID, mode.folder(), im.UIDValidity, im.UID)
	if skip, err := r.shouldSkipRemoteImport(ctx, access, providerMsgID, mode); skip || err != nil {
		return 0, "", err
	}
	now := time.Now()
	ownerID, assignmentID, generation := remoteMessageGrant(access)
	msg := models.Message{
		ID:                 uuid.NewString(),
		Recipient:          conn.Address,
		RecipientLocal:     localPart(conn.Address),
		RecipientDomain:    domainPart(conn.Address),
		RootDomain:         domainPart(conn.Address),
		OwnerID:            &ownerID,
		RemoteConnectionID: &conn.ID,
		RemoteAssignmentID: assignmentID,
		AccessGeneration:   generation,
		ProviderMessageKey: providerMsgID,
		FromAddress:        normalizeFrom(im.From),
		Subject:            im.Subject,
		TextContent:        im.Body,
		HeadersJSON:        remoteImportHeaders(conn, mode.folder(), providerMsgID, im.InternalDate, im.Date, false, true),
		OccupiedBytes:      quota.OccupiedOf("", 0, im.Body, "", 0),
		OccupiedBytesReady: true,
		ExpiresAt:          now.Add(72 * time.Hour),
	}
	if err := r.saveImportedMessage(ctx, access, &msg); err != nil {
		if errors.Is(err, ErrStorageExhausted) || quota.IsQuotaExhausted(err) {
			return 0, pullAllStoppedStorage, nil
		}
		if isUniqueViolation(err) {
			return 0, "", nil
		}
		return 0, "", err
	}
	if mode.IgnoreTombstone {
		_ = r.clearTombstone(ctx, conn.ID, providerMsgID)
	}
	return 1, "", nil
}

func (r *Runner) shouldSkipRemoteImport(ctx context.Context, access *models.RemoteAccessContext, providerMsgID string, mode remoteImportMode) (bool, error) {
	if r == nil || r.DB == nil || access == nil || access.Connection == nil {
		return true, nil
	}
	conn := access.Connection
	_, _, generation := remoteMessageGrant(access)
	var count int64
	if err := r.DB.WithContext(ctx).Model(&models.Message{}).
		Where("remote_connection_id = ? AND provider_message_key = ? AND access_generation = ?", conn.ID, providerMsgID, generation).
		Count(&count).Error; err != nil {
		return false, err
	} else if count > 0 {
		return true, nil
	}
	if mode.IgnoreTombstone {
		return false, nil
	}
	if !conn.IsSelfBoundAccess() {
		return false, nil
	}
	var tombs int64
	if err := r.DB.WithContext(ctx).Model(&models.RemoteMessageTombstone{}).
		Where("remote_connection_id = ? AND provider_message_key = ?", conn.ID, providerMsgID).
		Count(&tombs).Error; err != nil {
		return false, err
	} else if tombs > 0 {
		return true, nil
	}
	return false, nil
}

func (r *Runner) clearTombstone(ctx context.Context, connectionID uint, providerMsgID string) error {
	if r == nil || r.DB == nil || connectionID == 0 || strings.TrimSpace(providerMsgID) == "" {
		return nil
	}
	return r.DB.WithContext(ctx).
		Where("remote_connection_id = ? AND provider_message_key = ?", connectionID, providerMsgID).
		Delete(&models.RemoteMessageTombstone{}).Error
}

// UpsertMessageTombstone records a local-copy delete so auto-sync will not reimport it.
func UpsertMessageTombstone(db *gorm.DB, connectionID uint, providerMsgID string) error {
	providerMsgID = strings.TrimSpace(providerMsgID)
	if db == nil || connectionID == 0 || providerMsgID == "" {
		return nil
	}
	row := models.RemoteMessageTombstone{
		RemoteConnectionID: connectionID,
		ProviderMessageKey: providerMsgID,
		CreatedAt:          time.Now(),
	}
	return db.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "remote_connection_id"}, {Name: "provider_message_key"}},
		DoNothing: true,
	}).Create(&row).Error
}

// DeleteProviderMessageAsOperator deletes on Graph for pool inventory (admin path).
// It does not require CanManage; callers must already be authorized as operators.
func (r *Runner) DeleteProviderMessageAsOperator(ctx context.Context, connectionID uint, providerMessageKey string) error {
	if r == nil || r.DB == nil || connectionID == 0 {
		return gorm.ErrRecordNotFound
	}
	var conn models.RemoteConnection
	if err := r.DB.WithContext(ctx).First(&conn, "id = ?", connectionID).Error; err != nil {
		return err
	}
	if !conn.IsPoolAccess() {
		return gorm.ErrRecordNotFound
	}
	if conn.ProviderKind != "microsoft_graph" {
		return fmt.Errorf("provider-side delete is not supported for %s", conn.ProviderKind)
	}
	graphID, ok := parseGraphProviderMessageID(providerMessageKey, conn.ID)
	if !ok || graphID == "" {
		return fmt.Errorf("graph provider message id missing")
	}
	var extra extraConfig
	if strings.HasPrefix(strings.TrimSpace(conn.ScopesJSON), "{") {
		_ = json.Unmarshal([]byte(conn.ScopesJSON), &extra)
	}
	if extra.ClientID == "" {
		extra.ClientID = conn.ClientID
	}
	if r.RefreshLocks != nil {
		release := r.RefreshLocks.Lock(conn.ID)
		defer release()
	}
	plain, err := r.decryptLatestSecret(ctx, &conn)
	if err != nil || strings.TrimSpace(plain) == "" {
		return fmt.Errorf("secret unavailable")
	}
	client, accessToken, err := r.graphAccess(ctx, &conn, plain, extra)
	if err != nil {
		return err
	}
	if r.GraphDeleteFunc != nil {
		return r.GraphDeleteFunc(ctx, accessToken, graphID)
	}
	return client.DeleteMessage(ctx, accessToken, graphID)
}

func (m remoteImportMode) folder() string {
	if m.Folder == "" {
		return "inbox"
	}
	return m.Folder
}

// 仅保存远程副本事实，不能把本地入库时间或发件人的 Date 当成租期依据。
func remoteImportHeaders(conn *models.RemoteConnection, folder, id string, received time.Time, date string, attachments, preview bool) string {
	h := map[string][]string{"x-jovemail-provider-id": {id}, "x-jovemail-provider": {conn.ProviderKind}, "x-jovemail-folder": {folder}}
	if !received.IsZero() {
		h[models.RemoteReceiptHeader] = []string{received.UTC().Format(models.RemoteReceiptFormat)}
	}
	if date != "" {
		h["date"] = []string{date}
	}
	if preview {
		h["x-jovemail-body"] = []string{"preview"}
	} else {
		h["x-jovemail-body"] = []string{"provider_body"}
	}
	if attachments {
		h["x-jovemail-has-attachments"] = []string{"true"}
	}
	raw, _ := json.Marshal(h)
	return string(raw)
}
