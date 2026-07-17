package remotesync

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type GraphClient struct {
	HTTPClient *http.Client
	TokenURL   string
}

type graphTokenResponse struct {
	AccessToken string `json:"access_token"`
	Error       string `json:"error"`
	ErrorDesc   string `json:"error_description"`
}

type graphMessageList struct {
	Value []graphMessage `json:"value"`
}

type graphMessage struct {
	ID               string `json:"id"`
	Subject          string `json:"subject"`
	BodyPreview      string `json:"bodyPreview"`
	From             *struct {
		EmailAddress struct {
			Address string `json:"address"`
			Name    string `json:"name"`
		} `json:"emailAddress"`
	} `json:"from"`
	ReceivedDateTime string `json:"receivedDateTime"`
	IsRead           bool   `json:"isRead"`
	Body             *struct {
		ContentType string `json:"contentType"`
		Content     string `json:"content"`
	} `json:"body"`
}

func (c *GraphClient) client() *http.Client {
	if c.HTTPClient != nil {
		return c.HTTPClient
	}
	return &http.Client{Timeout: 30 * time.Second}
}

func (c *GraphClient) tokenURL() string {
	if strings.TrimSpace(c.TokenURL) != "" {
		return c.TokenURL
	}
	return "https://login.microsoftonline.com/common/oauth2/v2.0/token"
}

func (c *GraphClient) RefreshAccessToken(ctx context.Context, clientID, refreshToken, scope string) (string, error) {
	if clientID == "" {
		clientID = "9e5f94bc-e8a4-4e73-b8be-63364c29d753" // public device-code style client often used by tools; overridable via ExtraJSON
	}
	if scope == "" {
		scope = "https://graph.microsoft.com/Mail.Read offline_access"
	}
	form := url.Values{}
	form.Set("client_id", clientID)
	form.Set("grant_type", "refresh_token")
	form.Set("refresh_token", refreshToken)
	form.Set("scope", scope)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.tokenURL(), strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := c.client().Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	var out graphTokenResponse
	_ = json.Unmarshal(raw, &out)
	if resp.StatusCode >= 300 || out.AccessToken == "" {
		if out.ErrorDesc != "" {
			return "", fmt.Errorf("graph token: %s", out.ErrorDesc)
		}
		return "", fmt.Errorf("graph token status %d: %s", resp.StatusCode, string(raw))
	}
	return out.AccessToken, nil
}

func (c *GraphClient) ListMessages(ctx context.Context, accessToken string, top int) ([]graphMessage, error) {
	if top <= 0 {
		top = 25
	}
	endpoint := fmt.Sprintf("https://graph.microsoft.com/v1.0/me/messages?$top=%d&$select=id,subject,bodyPreview,from,receivedDateTime,isRead,body&$orderby=receivedDateTime desc", top)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	resp, err := c.client().Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode >= 300 {
		return nil, fmt.Errorf("graph list status %d: %s", resp.StatusCode, string(raw))
	}
	var list graphMessageList
	if err := json.Unmarshal(raw, &list); err != nil {
		return nil, err
	}
	return list.Value, nil
}
