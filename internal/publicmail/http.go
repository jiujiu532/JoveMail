package publicmail

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const maxResponseBody = 4 << 20

type doer interface {
	Do(*http.Request) (*http.Response, error)
}

func defaultHTTPClient() *http.Client {
	return &http.Client{Timeout: 25 * time.Second}
}

func resolveClient(c doer) doer {
	if c != nil {
		return c
	}
	return defaultHTTPClient()
}

func trimBase(s string) string {
	return strings.TrimRight(strings.TrimSpace(s), "/")
}

func apiKeyFor(cred Credential) string {
	switch strings.ToLower(strings.TrimSpace(cred.Origin)) {
	case OriginSite:
		return strings.TrimSpace(cred.Secret)
	case OriginUser:
		if s := strings.TrimSpace(cred.UserSecret); s != "" {
			return s
		}
		return strings.TrimSpace(cred.Secret)
	default:
		return strings.TrimSpace(cred.Secret)
	}
}

func doRequest(ctx context.Context, client doer, method, rawURL string, body []byte, header http.Header) (int, []byte, error) {
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, rawURL, reader)
	if err != nil {
		return 0, nil, ErrSourceRequestFailed
	}
	for key, values := range header {
		for _, value := range values {
			req.Header.Add(key, value)
		}
	}
	if body != nil && req.Header.Get("Content-Type") == "" {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := resolveClient(client).Do(req)
	if err != nil {
		return 0, nil, mapTransportError(err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBody))
	if err != nil {
		return resp.StatusCode, nil, ErrSourceBusy
	}
	if classErr := classifyHTTPStatus(resp.StatusCode, raw); classErr != nil {
		return resp.StatusCode, raw, classErr
	}
	return resp.StatusCode, raw, nil
}

func joinURL(base, path string) string {
	base = trimBase(base)
	if path == "" {
		return base
	}
	if strings.HasPrefix(path, "http://") || strings.HasPrefix(path, "https://") {
		return path
	}
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	return base + path
}

func withQuery(rawURL string, values url.Values) string {
	if len(values) == 0 {
		return rawURL
	}
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return rawURL
	}
	query := parsed.Query()
	for key, vals := range values {
		for _, val := range vals {
			query.Set(key, val)
		}
	}
	parsed.RawQuery = query.Encode()
	return parsed.String()
}

func decodeJSON(raw []byte, out any) error {
	if len(bytes.TrimSpace(raw)) == 0 {
		return nil
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return ErrSourceRequestFailed
	}
	return nil
}
