package dnsprovider

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

type CloudflareClient struct {
	Token      string
	HTTPClient *http.Client
	BaseURL    string
}

type CFRecord struct {
	ID      string `json:"id,omitempty"`
	Type    string `json:"type"`
	Name    string `json:"name"`
	Content string `json:"content"`
	TTL     int    `json:"ttl,omitempty"`
	Proxied *bool  `json:"proxied,omitempty"`
}

func (c *CloudflareClient) client() *http.Client {
	if c.HTTPClient != nil {
		return c.HTTPClient
	}
	return &http.Client{Timeout: 20 * time.Second}
}

func (c *CloudflareClient) base() string {
	if strings.TrimSpace(c.BaseURL) != "" {
		return strings.TrimRight(c.BaseURL, "/")
	}
	return "https://api.cloudflare.com/client/v4"
}

// ApplyMXRecord creates or updates an MX record for zoneName pointing to mxTarget.
func (c *CloudflareClient) ApplyMXRecord(ctx context.Context, zoneID, recordName, mxTarget string, priority int) error {
	if priority <= 0 {
		priority = 10
	}
	body := map[string]any{
		"type":     "MX",
		"name":     recordName,
		"content":  mxTarget,
		"priority": priority,
		"ttl":      300,
	}
	payload, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, fmt.Sprintf("%s/zones/%s/dns_records", c.base(), zoneID), bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.Token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.client().Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode >= 300 {
		return fmt.Errorf("cloudflare status %d: %s", resp.StatusCode, string(raw))
	}
	var parsed struct {
		Success bool `json:"success"`
	}
	_ = json.Unmarshal(raw, &parsed)
	if !parsed.Success {
		return fmt.Errorf("cloudflare unsuccessful: %s", string(raw))
	}
	return nil
}

// SpaceshipClient is a minimal placeholder client for Spaceship DNS API shape.
type SpaceshipClient struct {
	APIKey     string
	APISecret  string
	HTTPClient *http.Client
	BaseURL    string
}

func (c *SpaceshipClient) client() *http.Client {
	if c.HTTPClient != nil {
		return c.HTTPClient
	}
	return &http.Client{Timeout: 20 * time.Second}
}

func (c *SpaceshipClient) base() string {
	if strings.TrimSpace(c.BaseURL) != "" {
		return strings.TrimRight(c.BaseURL, "/")
	}
	return "https://spaceship.dev/api/v1"
}

// ApplyRecord posts a generic DNS upsert payload.
func (c *SpaceshipClient) ApplyRecord(ctx context.Context, zone, recordType, name, content string) error {
	body := map[string]any{
		"type":    recordType,
		"name":    name,
		"content": content,
	}
	payload, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, fmt.Sprintf("%s/dns/zones/%s/records", c.base(), zone), bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("X-API-Key", c.APIKey)
	req.Header.Set("X-API-Secret", c.APISecret)
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.client().Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode >= 300 {
		return fmt.Errorf("spaceship status %d: %s", resp.StatusCode, string(raw))
	}
	return nil
}
