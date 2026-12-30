package remotesync

import (
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"strings"
)

var (
	ErrLivePageLimit  = errors.New("live mail pagination limit reached")
	ErrIncompletePage = errors.New("remote mail results are incomplete")
)

// ErrUnsupportedProvider is returned when a registered or unknown provider has no runtime client.
var ErrUnsupportedProvider = errors.New("provider is not supported")

// ErrProviderWriteForbidden is returned when an actor can read a remote connection
// (for example a pool assignee) but must not change provider-side state.
var ErrProviderWriteForbidden = errors.New("provider-side write is not allowed")

func UnsupportedProviderError(kind string) error {
	kind = strings.TrimSpace(kind)
	if kind == "" {
		return ErrUnsupportedProvider
	}
	return fmt.Errorf("%w: %s", ErrUnsupportedProvider, kind)
}

// PublicErrorMessage returns a short, non-sensitive message suitable for HTTP
// responses, LastError persistence, and refresh logs. Full provider detail stays
// in structured server logs only.
func PublicErrorMessage(err error) string {
	if err == nil {
		return ""
	}
	public, _ := ClassifyRemoteError(err)
	return public
}

// PublicErrorTextOf applies ClassifyRemoteError's residual rules to an already
// persisted text (e.g. historical last_error rows). Fixed public copy such as
// "imap requires oauth_refresh" passes through; texts that look like they carry
// URLs, tokens, or raw provider prose are replaced with the generic fallback.
func PublicErrorTextOf(text string) string {
	msg := strings.TrimSpace(text)
	if msg == "" {
		return ""
	}
	lower := strings.ToLower(msg)
	if strings.Contains(lower, "http://") || strings.Contains(lower, "https://") ||
		strings.Contains(lower, "token") || strings.Contains(lower, "bearer ") ||
		len(msg) > 160 {
		return "remote provider request failed"
	}
	return msg
}

// ClassifyRemoteError maps provider errors to a public message and connection status.
// Status is one of: reauthorization_required | degraded | error.
func ClassifyRemoteError(err error) (public string, status string) {
	if err == nil {
		return "", ""
	}
	if errors.Is(err, ErrConnectionUnknownIsolated) {
		return ErrConnectionUnknownIsolated.Error(), "degraded"
	}
	if errors.Is(err, ErrConnectionSyncBusy) {
		return ErrConnectionSyncBusy.Error(), "degraded"
	}
	if errors.Is(err, ErrLivePageLimit) {
		return ErrLivePageLimit.Error(), "error"
	}
	if errors.Is(err, ErrIncompletePage) {
		return ErrIncompletePage.Error(), "degraded"
	}
	if errors.Is(err, ErrUnsupportedProvider) {
		return "provider is not supported", "error"
	}
	if errors.Is(err, ErrProviderWriteForbidden) {
		return "provider-side write is not allowed", "error"
	}
	if isWritePermissionError(err) {
		return "reauthorization required for write access", "reauthorization_required"
	}
	if isReauthorizationError(err) {
		return "reauthorization required", "reauthorization_required"
	}
	if isTransientNetworkError(err) {
		return "remote provider temporarily unavailable", "degraded"
	}
	// Log once at call sites; here keep a stable short default.
	msg := strings.TrimSpace(err.Error())
	lower := strings.ToLower(msg)
	// Drop obvious secret/url fragments from any residual classification path.
	if strings.Contains(lower, "http://") || strings.Contains(lower, "https://") ||
		strings.Contains(lower, "token") || strings.Contains(lower, "bearer ") ||
		len(msg) > 160 {
		return "remote provider request failed", "degraded"
	}
	// Still prefer generic message over provider prose for external surfaces.
	return "remote provider request failed", "degraded"
}

func isWritePermissionError(err error) bool {
	if err == nil {
		return false
	}
	var apiErr *GraphAPIError
	if errors.As(err, &apiErr) {
		// 401 is usually token/session, not missing Mail.ReadWrite consent.
		if apiErr.StatusCode == http.StatusUnauthorized {
			return false
		}
		lower := strings.ToLower(apiErr.Body)
		// Only treat explicit privilege/scope denials as write reauth; bare 403 is too broad.
		if strings.Contains(lower, "mail.readwrite") ||
			strings.Contains(lower, "insufficientprivileges") ||
			strings.Contains(lower, "erroraccessdenied") ||
			(apiErr.StatusCode == http.StatusForbidden && strings.Contains(lower, "accessdenied") &&
				(strings.Contains(lower, "write") || strings.Contains(lower, "delete") || strings.Contains(lower, "mailbox"))) {
			return true
		}
		return false
	}
	lower := strings.ToLower(err.Error())
	return strings.Contains(lower, "mail.readwrite") ||
		strings.Contains(lower, "insufficientprivileges")
}

func isTransientNetworkError(err error) bool {
	if err == nil {
		return false
	}
	var netErr net.Error
	if errors.As(err, &netErr) {
		return true
	}
	lower := strings.ToLower(err.Error())
	for _, needle := range []string{"timeout", "temporarily unavailable", "connection reset", "connection refused", "i/o timeout", "tls handshake"} {
		if strings.Contains(lower, needle) {
			return true
		}
	}
	return false
}

// 远端错误可能混有凭据、请求地址或正文，日志也只保留公开分类。
func LogRemoteError(op string, connectionID uint, err error) {
	if err == nil {
		return
	}
	slog.Warn("remote operation failed", "op", op, "connection_id", connectionID, "error", PublicErrorMessage(err))
}
