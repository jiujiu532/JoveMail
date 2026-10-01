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

// StorageGate is consulted before writing a local copy during PullAll.
// nil runner field or a nil error from the func allows the write.
type StorageGate func(connectionID uint) error

// ErrStorageExhausted stops PullAll without rolling back already imported rows.
var ErrStorageExhausted = errors.New("storage exhausted")

const pullAllStoppedStorage = "storage_exhausted"
const pullAllPageSize = 50

type remoteImportMode struct {
	IgnoreTombstone  bool
	ApplyStorageGate bool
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

	var extra extraConfig
	if strings.HasPrefix(strings.TrimSpace(conn.ScopesJSON), "{") {
		_ = json.Unmarshal([]byte(conn.ScopesJSON), &extra)
	}
	if extra.ClientID == "" {
		extra.ClientID = conn.ClientID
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

	mode := remoteImportMode{IgnoreTombstone: true, ApplyStorageGate: true}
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
	client, err := r.graphClientFor(conn)
	if err != nil {
		return PullAllResult{}, err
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
		return PullAllResult{}, err
	}
	if err := r.persistRotatedRefreshToken(ctx, conn, token.RefreshToken); err != nil {
		return PullAllResult{}, err
	}

	imported := 0
	skip := 0
	for {
		var list []graphMessage
		if r.GraphListFunc != nil {
			list, err = r.GraphListFunc(ctx, token.AccessToken, pullAllPageSize)
			if skip > 0 {
				list = nil
			}
		} else {
			list, err = client.ListMessagesQuery(ctx, token.AccessToken, GraphListQuery{Top: pullAllPageSize, Skip: skip, Folder: "inbox"})
		}
		if err != nil {
			return PullAllResult{Imported: imported}, err
		}
		if len(list) == 0 {
			break
		}
		for _, gm := range list {
			n, stopped, err := r.importGraphMessage(ctx, access, gm, mode)
			imported += n
			if err != nil {
				return PullAllResult{Imported: imported}, err
			}
			if stopped != "" {
				return PullAllResult{Imported: imported, StoppedReason: stopped}, nil
			}
		}
		if r.GraphListFunc != nil || len(list) < pullAllPageSize {
			break
		}
		skip += len(list)
	}
	return PullAllResult{Imported: imported}, nil
}

func (r *Runner) pullAllIMAP(ctx context.Context, access *models.RemoteAccessContext, password string, extra extraConfig, mode remoteImportMode) (int, string, error) {
	conn := access.Connection
	host, err := resolveIMAPHost(conn.ProviderKind, conn.Address, extra.IMAPHost)
	if err != nil {
		return 0, "", err
	}
	var list []IMAPMessage
	if r.IMAPFetchFunc != nil {
		list, err = r.IMAPFetchFunc(host, conn.Address, password, pullAllPageSize)
	} else {
		dialTLS, dialErr := r.imapDialTLSFor(conn)
		if dialErr != nil {
			return 0, "", dialErr
		}
		fetcher := &IMAPFetch{Host: host, Port: extra.IMAPPort, User: conn.Address, Pass: password, DialTLS: dialTLS}
		list, err = fetcher.FetchRecent(ctx, pullAllPageSize)
	}
	if err != nil {
		return 0, "", err
	}
	return r.importIMAPMessagesPull(ctx, access, reverseIMAP(list), mode)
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
	host, hostErr := resolveIMAPHost(conn.ProviderKind, conn.Address, extra.IMAPHost)
	if hostErr != nil {
		return 0, "", hostErr
	}
	var list []IMAPMessage
	if r.IMAPFetchFunc != nil {
		list, err = r.IMAPFetchFunc(host, conn.Address, token.AccessToken, pullAllPageSize)
	} else {
		dialTLS, dialErr := r.imapDialTLSFor(conn)
		if dialErr != nil {
			return 0, "", dialErr
		}
		fetcher := &IMAPFetch{Host: host, Port: extra.IMAPPort, User: conn.Address, AccessToken: token.AccessToken, DialTLS: dialTLS}
		list, err = fetcher.FetchRecent(ctx, pullAllPageSize)
	}
	if err != nil {
		return 0, "", err
	}
	return r.importIMAPMessagesPull(ctx, access, reverseIMAP(list), mode)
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
	providerMsgID := fmt.Sprintf("graph:%d:%s", conn.ID, gm.ID)
	if r.shouldSkipRemoteImport(ctx, access, providerMsgID, mode) {
		return 0, "", nil
	}
	if stopped, err := r.checkStorageGate(conn.ID, mode); err != nil || stopped != "" {
		return 0, stopped, err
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
		HeadersJSON:        fmt.Sprintf(`{"x-jovemail-provider-id":[%q],"x-jovemail-provider":["microsoft_graph"]}`, providerMsgID),
		Seen:               gm.IsRead,
		OccupiedBytes:      quota.OccupiedOf("", 0, bodyText, bodyHTML, 0),
		OccupiedBytesReady: true,
		ExpiresAt:          now.Add(72 * time.Hour),
	}
	if err := r.DB.WithContext(ctx).Create(&msg).Error; err != nil {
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
	providerMsgID := fmt.Sprintf("imap:%d:%s:%s", conn.ID, im.Date, im.Subject)
	if r.shouldSkipRemoteImport(ctx, access, providerMsgID, mode) {
		return 0, "", nil
	}
	if stopped, err := r.checkStorageGate(conn.ID, mode); err != nil || stopped != "" {
		return 0, stopped, err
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
		HeadersJSON:        fmt.Sprintf(`{"x-jovemail-provider-id":[%q],"x-jovemail-provider":[%q],"date":[%q]}`, providerMsgID, conn.ProviderKind, im.Date),
		OccupiedBytes:      quota.OccupiedOf("", 0, im.Body, "", 0),
		OccupiedBytesReady: true,
		ExpiresAt:          now.Add(72 * time.Hour),
	}
	if err := r.DB.WithContext(ctx).Create(&msg).Error; err != nil {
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

func (r *Runner) checkStorageGate(connectionID uint, mode remoteImportMode) (string, error) {
	if !mode.ApplyStorageGate || r == nil || r.StorageGate == nil {
		return "", nil
	}
	err := r.StorageGate(connectionID)
	if err == nil {
		return "", nil
	}
	// GateForConnection 直接返回 *quota.ErrQuotaExhausted；HTTP 包装层也会转成
	// ErrStorageExhausted。两种都是停写，不得走 syncFailure / LastError。
	if errors.Is(err, ErrStorageExhausted) || quota.IsQuotaExhausted(err) {
		return pullAllStoppedStorage, nil
	}
	return "", err
}

func (r *Runner) shouldSkipRemoteImport(ctx context.Context, access *models.RemoteAccessContext, providerMsgID string, mode remoteImportMode) bool {
	if r == nil || r.DB == nil || access == nil || access.Connection == nil {
		return true
	}
	conn := access.Connection
	_, _, generation := remoteMessageGrant(access)
	var count int64
	if err := r.DB.WithContext(ctx).Model(&models.Message{}).
		Where("remote_connection_id = ? AND provider_message_key = ? AND access_generation = ?", conn.ID, providerMsgID, generation).
		Count(&count).Error; err == nil && count > 0 {
		return true
	}
	if mode.IgnoreTombstone {
		return false
	}
	if !conn.IsSelfBoundAccess() {
		return false
	}
	var tombs int64
	if err := r.DB.WithContext(ctx).Model(&models.RemoteMessageTombstone{}).
		Where("remote_connection_id = ? AND provider_message_key = ?", conn.ID, providerMsgID).
		Count(&tombs).Error; err == nil && tombs > 0 {
		return true
	}
	return false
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
