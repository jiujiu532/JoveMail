package remotesync

import (
	"errors"
	"log/slog"
	"net"
	"net/http"
	"strings"
)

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

// ClassifyRemoteError maps provider errors to a public message and connection status.
// Status is one of: reauthorization_required | degraded | error.
func ClassifyRemoteError(err error) (public string, status string) {
	if err == nil {
		return "", ""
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
		if apiErr.StatusCode == http.StatusForbidden || apiErr.StatusCode == http.StatusUnauthorized {
			return true
		}
		lower := strings.ToLower(apiErr.Body)
		if strings.Contains(lower, "accessdenied") ||
			strings.Contains(lower, "insufficientprivileges") ||
			strings.Contains(lower, "mail.readwrite") ||
			strings.Contains(lower, "erroraccessdenied") {
			return true
		}
	}
	lower := strings.ToLower(err.Error())
	return strings.Contains(lower, "accessdenied") ||
		strings.Contains(lower, "insufficientprivileges") ||
		strings.Contains(lower, "erroraccessdenied")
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

// LogRemoteError writes the full error for operators without returning it to clients.
func LogRemoteError(op string, connectionID uint, err error) {
	if err == nil {
		return
	}
	slog.Warn("remote operation failed", "op", op, "connection_id", connectionID, "error", err)
}
