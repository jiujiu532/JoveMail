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

type SpaceshipClient struct {
	APIKey     string
	APISecret  string
	HTTPClient *http.Client
	BaseURL    string
}

func NewSpaceshipFromPlain(plain string) (*SpaceshipClient, error) {
	creds, err := ParseCredentials(plain)
	if err != nil {
		return nil, err
	}
	if creds.APIKey == "" || creds.APISecret == "" {
		// Legacy: single secret used for both (broken but keep reading).
		if creds.Token != "" {
			return &SpaceshipClient{APIKey: creds.Token, APISecret: creds.Token}, nil
		}
		return nil, fmt.Errorf("spaceship requires api_key and api_secret")
	}
	return &SpaceshipClient{APIKey: creds.APIKey, APISecret: creds.APISecret}, nil
}

func (c *SpaceshipClient) client() *http.Client {
	if c.HTTPClient != nil {
		return c.HTTPClient
	}
	return &http.Client{Timeout: 25 * time.Second}
}

func (c *SpaceshipClient) base() string {
	if strings.TrimSpace(c.BaseURL) != "" {
		return strings.TrimRight(c.BaseURL, "/")
	}
	return "https://spaceship.dev/api"
}

func (c *SpaceshipClient) do(ctx context.Context, method, path string, query map[string]string, body any) ([]byte, int, error) {
	var reader io.Reader
	if body != nil {
		payload, err := json.Marshal(body)
		if err != nil {
			return nil, 0, err
		}
		reader = bytes.NewReader(payload)
	}
	u := c.base() + path
	if len(query) > 0 {
		q := url.Values{}
		for k, v := range query {
			q.Set(k, v)
		}
		u += "?" + q.Encode()
	}
	req, err := http.NewRequestWithContext(ctx, method, u, reader)
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("X-API-Key", c.APIKey)
	req.Header.Set("X-API-Secret", c.APISecret)
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.client().Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	return raw, resp.StatusCode, nil
}

func (c *SpaceshipClient) Validate(ctx context.Context) (string, error) {
	raw, status, err := c.do(ctx, http.MethodGet, "/v1/domains", map[string]string{"take": "1", "skip": "0"}, nil)
	if err != nil {
		return "", err
	}
	if status >= 300 {
		return "", fmt.Errorf("spaceship status %d: %s", status, string(raw))
	}
	return "healthy", nil
}

func (c *SpaceshipClient) ListZones(ctx context.Context) ([]Zone, error) {
	raw, status, err := c.do(ctx, http.MethodGet, "/v1/domains", map[string]string{"take": "100", "skip": "0"}, nil)
	if err != nil {
		return nil, err
	}
	if status >= 300 {
		return nil, fmt.Errorf("spaceship status %d: %s", status, string(raw))
	}
	var payload struct {
		Items []struct {
			Name   string `json:"name"`
			Status string `json:"status"`
		} `json:"items"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil, err
	}
	zones := make([]Zone, 0, len(payload.Items))
	for _, item := range payload.Items {
		zones = append(zones, Zone{ID: item.Name, Name: item.Name, Status: item.Status})
	}
	return zones, nil
}

func (c *SpaceshipClient) ListRecords(ctx context.Context, zoneName string) ([]Record, error) {
	path := "/v1/dns/records/" + url.PathEscape(zoneName)
	raw, status, err := c.do(ctx, http.MethodGet, path, map[string]string{"take": "100", "skip": "0"}, nil)
	if err != nil {
		return nil, err
	}
	if status >= 300 {
		return nil, fmt.Errorf("spaceship status %d: %s", status, string(raw))
	}
	var payload struct {
		Items []struct {
			ID         string `json:"id"`
			Type       string `json:"type"`
			Name       string `json:"name"`
			Value      string `json:"value"`
			Address    string `json:"address"`
			CNAME      string `json:"cname"`
			Exchange   string `json:"exchange"`
			Target     string `json:"target"`
			TTL        int    `json:"ttl"`
			Priority   int    `json:"priority"`
			Preference int    `json:"preference"`
		} `json:"items"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil, err
	}
	items := make([]Record, 0, len(payload.Items))
	for _, item := range payload.Items {
		recType := strings.ToUpper(strings.TrimSpace(item.Type))
		content := spaceshipValue(recType, item.Value, item.Address, item.CNAME, item.Exchange, item.Target)
		prio := item.Priority
		if prio <= 0 {
			prio = item.Preference
		}
		name := spaceshipNameToFQDN(zoneName, item.Name)
		id := item.ID
		if id == "" {
			id = fmt.Sprintf("%s:%s:%s", recType, name, content)
		}
		items = append(items, Record{
			ID: id, Type: recType, Name: name, Content: content, TTL: item.TTL, Priority: prio,
		})
	}
	return items, nil
}

func (c *SpaceshipClient) ListMXRecords(ctx context.Context, zoneName string) ([]Record, error) {
	all, err := c.ListRecords(ctx, zoneName)
	if err != nil {
		return nil, err
	}
	out := make([]Record, 0)
	for _, r := range all {
		if r.Type == "MX" {
			out = append(out, r)
		}
	}
	return out, nil
}

func (c *SpaceshipClient) ApplyChanges(ctx context.Context, zoneName string, changes []Change) error {
	path := "/v1/dns/records/" + url.PathEscape(zoneName)
	saveItems := make([]map[string]any, 0)
	deleteItems := make([]map[string]any, 0)
	for _, change := range changes {
		switch change.Operation {
		case "create", "update":
			if change.After == nil {
				continue
			}
			saveItems = append(saveItems, spaceshipPayload(zoneName, *change.After, change.Before))
		case "delete":
			if change.Before == nil {
				continue
			}
			deleteItems = append(deleteItems, spaceshipPayload(zoneName, *change.Before, nil))
		}
	}
	if len(saveItems) > 0 {
		raw, status, err := c.do(ctx, http.MethodPut, path, nil, map[string]any{"force": false, "items": saveItems})
		if err != nil {
			return err
		}
		if status >= 300 {
			return fmt.Errorf("spaceship save status %d: %s", status, string(raw))
		}
	}
	if len(deleteItems) > 0 {
		raw, status, err := c.do(ctx, http.MethodDelete, path, nil, deleteItems)
		if err != nil {
			return err
		}
		if status >= 300 {
			return fmt.Errorf("spaceship delete status %d: %s", status, string(raw))
		}
	}
	return nil
}

func (c *SpaceshipClient) ApplyRecord(ctx context.Context, zone, recordType, name, content string) error {
	return c.ApplyMXRecord(ctx, zone, name, content, 10)
}

func (c *SpaceshipClient) ApplyMXRecord(ctx context.Context, zone, recordName, mxTarget string, priority int) error {
	if priority <= 0 {
		priority = 10
	}
	rec := Record{Type: "MX", Name: recordName, Content: mxTarget, Priority: priority, TTL: 300}
	return c.ApplyChanges(ctx, zone, []Change{{Operation: "create", After: &rec}})
}

func spaceshipPayload(zoneName string, record Record, before *Record) map[string]any {
	payload := map[string]any{
		"type": strings.ToUpper(record.Type),
		"name": spaceshipNameToRelative(zoneName, record.Name),
	}
	if record.TTL > 0 {
		payload["ttl"] = record.TTL
	} else {
		payload["ttl"] = 300
	}
	switch strings.ToUpper(record.Type) {
	case "A", "AAAA":
		payload["address"] = record.Content
	case "CNAME":
		payload["cname"] = record.Content
	case "MX":
		payload["exchange"] = record.Content
		payload["preference"] = mxWritePriority(record, before)
	default:
		payload["value"] = record.Content
	}
	return payload
}

func spaceshipNameToFQDN(zoneName, recordName string) string {
	zone := normalizeName(zoneName)
	name := normalizeName(recordName)
	switch {
	case zone == "":
		return name
	case name == "" || name == "@":
		return zone
	case name == zone || strings.HasSuffix(name, "."+zone):
		return name
	default:
		return name + "." + zone
	}
}

func spaceshipNameToRelative(zoneName, recordName string) string {
	zone := normalizeName(zoneName)
	name := normalizeName(recordName)
	switch {
	case zone == "":
		if name == "" {
			return "@"
		}
		return name
	case name == "" || name == "@" || name == zone:
		return "@"
	case strings.HasSuffix(name, "."+zone):
		host := strings.TrimSuffix(name, "."+zone)
		if host == "" {
			return "@"
		}
		return host
	default:
		return name
	}
}

func spaceshipValue(recType, value, address, cname, exchange, target string) string {
	switch recType {
	case "A", "AAAA":
		if strings.TrimSpace(address) != "" {
			return strings.TrimSpace(address)
		}
	case "CNAME":
		if strings.TrimSpace(cname) != "" {
			return strings.TrimSpace(cname)
		}
	case "MX":
		if strings.TrimSpace(exchange) != "" {
			return strings.TrimSpace(exchange)
		}
	}
	if strings.TrimSpace(target) != "" {
		return strings.TrimSpace(target)
	}
	return strings.TrimSpace(value)
}
