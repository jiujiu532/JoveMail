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

// DefaultGraphScope is used when a connection has no explicit Graph scope.
// Mail.ReadWrite is required for provider-side message delete.
const DefaultGraphScope = "https://graph.microsoft.com/Mail.ReadWrite offline_access"

// GraphAPIError is a non-token Graph HTTP failure (list/delete/etc.).
type GraphAPIError struct {
	StatusCode int
	Body       string
	Op         string
}

func (e *GraphAPIError) Error() string {
	op := e.Op
	if op == "" {
		op = "graph"
	}
	if e.StatusCode > 0 {
		return fmt.Sprintf("%s status %d: %s", op, e.StatusCode, e.Body)
	}
	return fmt.Sprintf("%s failed: %s", op, e.Body)
}

type GraphClient struct {
	HTTPClient *http.Client
	TokenURL   string
}

type graphTokenResponse struct {
	AccessToken  string `json:"access_token"`
	RefreshToken string `json:"refresh_token"`
	Error        string `json:"error"`
	ErrorDesc    string `json:"error_description"`
}

type TokenRefreshResult struct {
	AccessToken  string
	RefreshToken string
}

type GraphTokenError struct {
	Code        string
	Description string
	StatusCode  int
}

func (e *GraphTokenError) Error() string {
	if e.Description != "" {
		return fmt.Sprintf("graph token %s: %s", e.Code, e.Description)
	}
	return fmt.Sprintf("graph token %s", e.Code)
}

type graphMessageList struct {
	Value []graphMessage `json:"value"`
}

type graphMessage struct {
	ID             string `json:"id"`
	Subject        string `json:"subject"`
	BodyPreview    string `json:"bodyPreview"`
	HasAttachments bool   `json:"hasAttachments"`
	From           *struct {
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

// GraphMessage is the exported Graph list item so tests can inject GraphListFunc.
type GraphMessage = graphMessage

// GraphListQuery describes Graph message list options.
type GraphListQuery struct {
	Folder  string
	Q       string
	From    string
	Subject string
	Skip    int
	Top     int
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

func (c *GraphClient) RefreshAccessToken(ctx context.Context, clientID, refreshToken, scope string) (TokenRefreshResult, error) {
	if strings.TrimSpace(clientID) == "" {
		return TokenRefreshResult{}, fmt.Errorf("microsoft client_id is required")
	}
	if scope == "" {
		scope = DefaultGraphScope
	}
	form := url.Values{}
	form.Set("client_id", clientID)
	form.Set("grant_type", "refresh_token")
	form.Set("refresh_token", refreshToken)
	form.Set("scope", scope)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.tokenURL(), strings.NewReader(form.Encode()))
	if err != nil {
		return TokenRefreshResult{}, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := c.client().Do(req)
	if err != nil {
		return TokenRefreshResult{}, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	var out graphTokenResponse
	_ = json.Unmarshal(raw, &out)
	if resp.StatusCode >= 300 || out.AccessToken == "" {
		if out.Error != "" {
			return TokenRefreshResult{}, &GraphTokenError{Code: out.Error, Description: out.ErrorDesc, StatusCode: resp.StatusCode}
		}
		return TokenRefreshResult{}, fmt.Errorf("graph token status %d: %s", resp.StatusCode, string(raw))
	}
	return TokenRefreshResult{AccessToken: out.AccessToken, RefreshToken: out.RefreshToken}, nil
}

func (c *GraphClient) ListMessages(ctx context.Context, accessToken string, top int) ([]graphMessage, error) {
	return c.ListMessagesQuery(ctx, accessToken, GraphListQuery{Top: top, Folder: "inbox"})
}

func graphFolderPath(folder string) string {
	switch strings.ToLower(strings.TrimSpace(folder)) {
	case "junk", "spam":
		return "/me/mailFolders('junkemail')/messages"
	case "deleted", "trash":
		return "/me/mailFolders('deleteditems')/messages"
	case "all", "archive":
		return "/me/messages"
	default:
		return "/me/mailFolders('inbox')/messages"
	}
}

func (c *GraphClient) ListMessagesQuery(ctx context.Context, accessToken string, query GraphListQuery) ([]graphMessage, error) {
	top := query.Top
	if top <= 0 {
		top = 25
	}
	if top > 50 {
		top = 50
	}
	skip := query.Skip
	if skip < 0 {
		skip = 0
	}
	params := url.Values{}
	params.Set("$top", fmt.Sprintf("%d", top))
	if skip > 0 {
		params.Set("$skip", fmt.Sprintf("%d", skip))
	}
	params.Set("$select", "id,subject,bodyPreview,from,receivedDateTime,isRead,body,hasAttachments")
	params.Set("$orderby", "receivedDateTime desc")

	// Prefer $search when a free-text keyword is provided; otherwise build $filter.
	if q := strings.TrimSpace(query.Q); q != "" {
		params.Set("$search", fmt.Sprintf("%q", q))
		params.Del("$orderby") // Graph disallows $orderby with $search
	} else {
		var filters []string
		if subject := strings.TrimSpace(query.Subject); subject != "" {
			filters = append(filters, fmt.Sprintf("contains(subject,'%s')", escapeOData(subject)))
		}
		if from := strings.TrimSpace(query.From); from != "" {
			filters = append(filters, fmt.Sprintf("contains(from/emailAddress/address,'%s')", escapeOData(from)))
		}
		if len(filters) > 0 {
			params.Set("$filter", strings.Join(filters, " and "))
		}
	}

	endpoint := "https://graph.microsoft.com/v1.0" + graphFolderPath(query.Folder) + "?" + params.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	if params.Get("$search") != "" {
		req.Header.Set("ConsistencyLevel", "eventual")
	}
	resp, err := c.client().Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode >= 300 {
		return nil, &GraphAPIError{StatusCode: resp.StatusCode, Body: string(raw), Op: "graph list"}
	}
	var list graphMessageList
	if err := json.Unmarshal(raw, &list); err != nil {
		return nil, err
	}
	return list.Value, nil
}

func escapeOData(value string) string {
	return strings.ReplaceAll(value, "'", "''")
}

type graphAttachmentList struct {
	Value []GraphAttachment `json:"value"`
}

// GraphAttachment is metadata for a Microsoft Graph message attachment.
type GraphAttachment struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	ContentType string `json:"contentType"`
	Size        int64  `json:"size"`
	IsInline    bool   `json:"isInline"`
	ODataType   string `json:"@odata.type"`
}

// ListMessageAttachments lists Graph file attachments for a message.
func (c *GraphClient) ListMessageAttachments(ctx context.Context, accessToken, messageID string) ([]GraphAttachment, error) {
	endpoint := fmt.Sprintf("https://graph.microsoft.com/v1.0/me/messages/%s/attachments?$select=id,name,contentType,size,isInline", url.PathEscape(messageID))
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
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode >= 300 {
		return nil, &GraphAPIError{StatusCode: resp.StatusCode, Body: string(raw), Op: "graph attachments"}
	}
	var list graphAttachmentList
	if err := json.Unmarshal(raw, &list); err != nil {
		return nil, err
	}
	return list.Value, nil
}

// GetMessageAttachmentBytes downloads one Graph attachment payload (raw content).
func (c *GraphClient) GetMessageAttachmentBytes(ctx context.Context, accessToken, messageID, attachmentID string) ([]byte, string, string, error) {
	endpoint := fmt.Sprintf("https://graph.microsoft.com/v1.0/me/messages/%s/attachments/%s/$value", url.PathEscape(messageID), url.PathEscape(attachmentID))
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, "", "", err
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	resp, err := c.client().Do(req)
	if err != nil {
		return nil, "", "", err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if resp.StatusCode >= 300 {
		return nil, "", "", &GraphAPIError{StatusCode: resp.StatusCode, Body: string(raw), Op: "graph attachment"}
	}
	contentType := resp.Header.Get("Content-Type")
	filename := resp.Header.Get("Content-Disposition")
	return raw, contentType, filename, nil
}

// MarkMessageRead sets isRead=true on a Graph message.
func (c *GraphClient) MarkMessageRead(ctx context.Context, accessToken, messageID string) error {
	endpoint := fmt.Sprintf("https://graph.microsoft.com/v1.0/me/messages/%s", url.PathEscape(messageID))
	body := strings.NewReader(`{"isRead":true}`)
	req, err := http.NewRequestWithContext(ctx, http.MethodPatch, endpoint, body)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.client().Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode >= 300 {
		return &GraphAPIError{StatusCode: resp.StatusCode, Body: string(raw), Op: "graph mark-read"}
	}
	return nil
}

// DeleteMessage permanently deletes a message via Microsoft Graph.
// HTTP 404 is treated as success (already gone on the provider).
func (c *GraphClient) DeleteMessage(ctx context.Context, accessToken, messageID string) error {
	messageID = strings.TrimSpace(messageID)
	if messageID == "" {
		return fmt.Errorf("graph message id is required")
	}
	endpoint := fmt.Sprintf("https://graph.microsoft.com/v1.0/me/messages/%s", url.PathEscape(messageID))
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, endpoint, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	resp, err := c.client().Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode == http.StatusNotFound {
		return nil
	}
	if resp.StatusCode >= 300 {
		return &GraphAPIError{StatusCode: resp.StatusCode, Body: string(raw), Op: "graph delete"}
	}
	return nil
}

// GetMessageMIME downloads the full MIME (.eml) for a Graph message.
func (c *GraphClient) GetMessageMIME(ctx context.Context, accessToken, messageID string) ([]byte, error) {
	endpoint := fmt.Sprintf("https://graph.microsoft.com/v1.0/me/messages/%s/$value", url.PathEscape(messageID))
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
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 12<<20))
	if resp.StatusCode >= 300 {
		return nil, &GraphAPIError{StatusCode: resp.StatusCode, Body: string(raw), Op: "graph mime"}
	}
	return raw, nil
}
