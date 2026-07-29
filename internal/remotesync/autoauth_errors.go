package remotesync

import (
	"errors"
	"log/slog"
	"net"
	"strings"
)

// ClassifyAutoAuthError maps extract/login failures to a public AutoAuthError.
// Never returns err.Error() verbatim for external surfaces.
func ClassifyAutoAuthError(err error) *AutoAuthError {
	if err == nil {
		return nil
	}
	var aa *AutoAuthError
	if errors.As(err, &aa) && aa != nil {
		// Ensure public text is sanitized even if constructed carelessly.
		aa.Public = sanitizeAutoAuthPublic(aa.Public, aa.Code)
		if aa.Public == "" {
			aa.Public = defaultAutoAuthPublic(aa.Code)
		}
		return aa
	}
	if isTransientNetworkError(err) {
		return newAutoAuthError("network", "remote login temporarily unavailable")
	}
	var netErr net.Error
	if errors.As(err, &netErr) {
		return newAutoAuthError("network", "remote login temporarily unavailable")
	}
	lower := strings.ToLower(err.Error())
	switch {
	case strings.Contains(lower, "mfa") || strings.Contains(lower, "two-factor") ||
		strings.Contains(lower, "interactive") || strings.Contains(lower, "proofs"):
		return newAutoAuthError("mfa_required", "interactive verification or MFA is required")
	case strings.Contains(lower, "sealed password") || strings.Contains(lower, "secret unavailable") ||
		strings.Contains(lower, "cipher"):
		return newAutoAuthError("internal", "secret unavailable")
	case strings.Contains(lower, "incorrect") || strings.Contains(lower, "invalid_grant") ||
		strings.Contains(lower, "credential") || strings.Contains(lower, "passwd"):
		return newAutoAuthError("invalid_password", "password incorrect or account not found")
	case strings.Contains(lower, "consent"):
		return newAutoAuthError("consent_failed", "consent page could not be completed")
	case strings.Contains(lower, "proxy"):
		return newAutoAuthError("network", "proxy configuration is invalid")
	default:
		return newAutoAuthError("internal", "auto-auth failed")
	}
}

// PublicAutoAuthMessage returns a short public message for item.PublicError.
func PublicAutoAuthMessage(err error) string {
	if err == nil {
		return ""
	}
	aa := ClassifyAutoAuthError(err)
	if aa == nil {
		return "auto-auth failed"
	}
	return aa.Public
}

func sanitizeAutoAuthPublic(msg, code string) string {
	msg = strings.TrimSpace(msg)
	if msg == "" {
		return defaultAutoAuthPublic(code)
	}
	lower := strings.ToLower(msg)
	if strings.Contains(lower, "http://") || strings.Contains(lower, "https://") ||
		strings.Contains(lower, "token") || strings.Contains(lower, "bearer ") ||
		strings.Contains(lower, "passwd") || strings.Contains(lower, "password=") ||
		len(msg) > 160 {
		return defaultAutoAuthPublic(code)
	}
	return msg
}

func defaultAutoAuthPublic(code string) string {
	switch code {
	case "invalid_password":
		return "password incorrect or account not found"
	case "conflict":
		return "a remote connection already uses this address"
	case "mfa_required":
		return "interactive verification or MFA is required"
	case "risk_block":
		return "account locked or risk control blocked login"
	case "consent_failed":
		return "consent page could not be completed"
	case "token_exchange":
		return "token exchange failed"
	case "stuck":
		return "authorization flow stalled before code capture"
	case "network":
		return "remote login temporarily unavailable"
	default:
		return "auto-auth failed"
	}
}

// LogAutoAuthError writes operator detail without echoing secrets to clients.
func LogAutoAuthError(op string, jobID, itemID uint, email string, err error) {
	if err == nil {
		return
	}
	aa := ClassifyAutoAuthError(err)
	code := "internal"
	public := "auto-auth failed"
	if aa != nil {
		if aa.Code != "" {
			code = aa.Code
		}
		if aa.Public != "" {
			public = aa.Public
		}
	}
	// Never log raw err.Error() (may contain URLs / provider dumps); only classified public fields.
	slog.Warn("auto-auth item failed",
		"op", op,
		"job_id", jobID,
		"item_id", itemID,
		"email", maskEmail(email),
		"code", code,
		"error", public,
	)
}

func maskEmail(email string) string {
	email = strings.TrimSpace(email)
	local, domain, ok := strings.Cut(email, "@")
	if !ok || domain == "" {
		return "***"
	}
	if len(local) <= 1 {
		return "*@" + domain
	}
	return string(local[0]) + "***@" + domain
}
