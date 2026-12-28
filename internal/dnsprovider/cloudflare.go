package dnsprovider

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type CloudflareClient struct {
	Creds      CredentialBundle
	HTTPClient *http.Client
	BaseURL    string
	// Token is legacy field for tests that set token directly.
	Token string
}

func NewCloudflareFromPlain(plain string) (*CloudflareClient, error) {
	creds, err := ParseCredentials(plain)
	if err != nil {
		return nil, err
	}
	switch creds.Kind {
	case "token", "api_key":
	default:
		if creds.Token != "" {
			creds.Kind = "token"
		} else if creds.APIKey != "" && creds.Email != "" {
			creds.Kind = "api_key"
		} else {
			return nil, fmt.Errorf("cloudflare credentials require token or api_key+email")
		}
	}
	return &CloudflareClient{Creds: creds}, nil
}

func (c *CloudflareClient) client() *http.Client {
	if c.HTTPClient != nil {
		return c.HTTPClient
	}
	return &http.Client{Timeout: 25 * time.Second}
}

func (c *CloudflareClient) base() string {
	if strings.TrimSpace(c.BaseURL) != "" {
		return strings.TrimRight(c.BaseURL, "/")
	}
	return "https://api.cloudflare.com/client/v4"
}

func (c *CloudflareClient) resolveCreds() CredentialBundle {
	if c.Creds.Kind != "" || c.Creds.Token != "" || c.Creds.APIKey != "" {
		return c.Creds
	}
	if c.Token != "" {
		return CredentialBundle{Kind: "token", Token: c.Token}
	}
	return c.Creds
}

func (c *CloudflareClient) auth(req *http.Request) error {
	creds := c.resolveCreds()
	switch creds.Kind {
	case "api_key":
		if creds.APIKey == "" || creds.Email == "" {
			return fmt.Errorf("cloudflare api_key auth requires api_key and email")
		}
		req.Header.Set("X-Auth-Key", creds.APIKey)
		req.Header.Set("X-Auth-Email", creds.Email)
		return nil
	default:
		token := creds.Token
		if token == "" {
			token = creds.APIKey
		}
		if token == "" {
			return fmt.Errorf("cloudflare token missing")
		}
		req.Header.Set("Authorization", "Bearer "+token)
		return nil
	}
}

func (c *CloudflareClient) doJSON(ctx context.Context, method, path string, body any, out any) error {
	var reader io.Reader
	if body != nil {
		payload, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(payload)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base()+path, reader)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if err := c.auth(req); err != nil {
		return err
	}
	resp, err := c.client().Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode >= 300 {
		return fmt.Errorf("cloudflare status %d: %s", resp.StatusCode, string(raw))
	}
	var envelope struct {
		Success bool            `json:"success"`
		Errors  json.RawMessage `json:"errors"`
		Result  json.RawMessage `json:"result"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return err
	}
	if !envelope.Success {
		return fmt.Errorf("cloudflare unsuccessful: %s", string(raw))
	}
	if out != nil && len(envelope.Result) > 0 {
		return json.Unmarshal(envelope.Result, out)
	}
	return nil
}

func (c *CloudflareClient) Validate(ctx context.Context) (string, error) {
	path := "/user/tokens/verify"
	if c.resolveCreds().Kind == "api_key" {
		path = "/user"
	}
	if err := c.doJSON(ctx, http.MethodGet, path, nil, nil); err != nil {
		return "", err
	}
	return "healthy", nil
}

func (c *CloudflareClient) ListZones(ctx context.Context) ([]Zone, error) {
	var result []struct {
		ID     string `json:"id"`
		Name   string `json:"name"`
		Status string `json:"status"`
	}
	if err := c.doJSON(ctx, http.MethodGet, "/zones?page=1&per_page=100", nil, &result); err != nil {
		return nil, err
	}
	zones := make([]Zone, 0, len(result))
	for _, item := range result {
		zones = append(zones, Zone{ID: item.ID, Name: item.Name, Status: item.Status})
	}
	return zones, nil
}

func (c *CloudflareClient) ListRecords(ctx context.Context, zoneID string) ([]Record, error) {
	path := fmt.Sprintf("/zones/%s/dns_records?page=1&per_page=100", url.PathEscape(zoneID))
	var result []struct {
		ID       string `json:"id"`
		Type     string `json:"type"`
		Name     string `json:"name"`
		Content  string `json:"content"`
		TTL      int    `json:"ttl"`
		Priority int    `json:"priority"`
		Proxied  bool   `json:"proxied"`
	}
	if err := c.doJSON(ctx, http.MethodGet, path, nil, &result); err != nil {
		return nil, err
	}
	records := make([]Record, 0, len(result))
	for _, item := range result {
		records = append(records, Record{
			ID: item.ID, Type: item.Type, Name: item.Name, Content: item.Content,
			TTL: item.TTL, Priority: item.Priority, Proxied: item.Proxied,
		})
	}
	return records, nil
}

func (c *CloudflareClient) ListMXRecords(ctx context.Context, zoneID string) ([]Record, error) {
	all, err := c.ListRecords(ctx, zoneID)
	if err != nil {
		return nil, err
	}
	out := make([]Record, 0)
	for _, r := range all {
		if strings.EqualFold(r.Type, "MX") {
			out = append(out, r)
		}
	}
	return out, nil
}

func (c *CloudflareClient) ApplyChanges(ctx context.Context, zoneID string, changes []Change) error {
	for _, change := range changes {
		switch change.Operation {
		case "create":
			if change.After == nil {
				continue
			}
			if err := c.doJSON(ctx, http.MethodPost, fmt.Sprintf("/zones/%s/dns_records", url.PathEscape(zoneID)), cloudflarePayload(*change.After, change.Before), nil); err != nil {
				return err
			}
		case "update":
			if change.After == nil {
				continue
			}
			id := ""
			if change.Before != nil {
				id = change.Before.ID
			}
			if id == "" {
				id = change.After.ID
			}
			if id == "" {
				if err := c.doJSON(ctx, http.MethodPost, fmt.Sprintf("/zones/%s/dns_records", url.PathEscape(zoneID)), cloudflarePayload(*change.After, change.Before), nil); err != nil {
					return err
				}
				continue
			}
			path := fmt.Sprintf("/zones/%s/dns_records/%s", url.PathEscape(zoneID), url.PathEscape(id))
			if err := c.doJSON(ctx, http.MethodPut, path, cloudflarePayload(*change.After, change.Before), nil); err != nil {
				return err
			}
		case "delete":
			if change.Before == nil || change.Before.ID == "" {
				continue
			}
			path := fmt.Sprintf("/zones/%s/dns_records/%s", url.PathEscape(zoneID), url.PathEscape(change.Before.ID))
			if err := c.doJSON(ctx, http.MethodDelete, path, nil, nil); err != nil {
				return err
			}
		}
	}
	return nil
}

func (c *CloudflareClient) ApplyMXRecord(ctx context.Context, zoneID, recordName, mxTarget string, priority int) error {
	if priority <= 0 {
		priority = 10
	}
	existing, err := c.ListMXRecords(ctx, zoneID)
	if err != nil {
		return err
	}
	desired := Record{Type: "MX", Name: recordName, Content: mxTarget, Priority: priority, TTL: 300}
	var before *Record
	for i := range existing {
		if recordsEqual(existing[i], desired) || recordNameEquals(existing[i].Name, recordName) {
			before = &existing[i]
			break
		}
	}
	if before != nil {
		desired.ID = before.ID
		return c.ApplyChanges(ctx, zoneID, []Change{{Operation: "update", Before: before, After: &desired}})
	}
	return c.ApplyChanges(ctx, zoneID, []Change{{Operation: "create", After: &desired}})
}

func cloudflarePayload(r Record, before *Record) map[string]any {
	ttl := r.TTL
	if ttl <= 0 {
		ttl = 300
	}
	payload := map[string]any{
		"type":    strings.ToUpper(r.Type),
		"name":    r.Name,
		"content": r.Content,
		"ttl":     ttl,
	}
	if strings.EqualFold(r.Type, "MX") {
		payload["priority"] = mxWritePriority(r, before)
	}
	if r.Proxied {
		payload["proxied"] = true
	}
	return payload
}

func recordNameEquals(a, b string) bool {
	return normalizeName(a) == normalizeName(b)
}
