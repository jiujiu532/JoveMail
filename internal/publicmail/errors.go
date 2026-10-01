package publicmail

import (
	"context"
	"errors"
	"net"
	"net/http"
	"strings"
)

var (
	ErrCredentialRejected  = errors.New("source credential rejected")
	ErrCaptchaRequired     = errors.New("captcha required")
	ErrSourceBusy          = errors.New("source busy")
	ErrSourceRequestFailed = errors.New("source request failed")
	ErrUnsupportedSource   = errors.New("source is not supported")
	ErrInvalidCreateCount  = errors.New("invalid create count")
)

func PublicError(err error) string {
	if err == nil {
		return ""
	}
	switch {
	case errors.Is(err, ErrCredentialRejected):
		return "source credential rejected"
	case errors.Is(err, ErrCaptchaRequired):
		return "captcha required"
	case errors.Is(err, ErrSourceBusy):
		return "source busy"
	case errors.Is(err, ErrUnsupportedSource):
		return "source is not supported"
	case errors.Is(err, ErrInvalidCreateCount):
		return "source request failed"
	default:
		return "source request failed"
	}
}

func classifyHTTPStatus(status int, body []byte) error {
	if status >= 200 && status < 300 {
		return nil
	}
	if status == http.StatusUnauthorized || status == http.StatusPaymentRequired {
		return ErrCredentialRejected
	}
	if status == http.StatusForbidden && looksLikeCaptcha(body) {
		return ErrCaptchaRequired
	}
	if status == http.StatusRequestTimeout || status == http.StatusTooManyRequests || status >= 500 {
		return ErrSourceBusy
	}
	return ErrSourceRequestFailed
}

func looksLikeCaptcha(body []byte) bool {
	lower := strings.ToLower(string(body))
	return strings.Contains(lower, "captcha_required") || strings.Contains(lower, "captcha")
}

func mapTransportError(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return ErrSourceBusy
	}
	var netErr net.Error
	if errors.As(err, &netErr) {
		return ErrSourceBusy
	}
	lower := strings.ToLower(err.Error())
	for _, needle := range []string{"timeout", "connection reset", "connection refused", "i/o timeout", "tls handshake"} {
		if strings.Contains(lower, needle) {
			return ErrSourceBusy
		}
	}
	return ErrSourceRequestFailed
}
