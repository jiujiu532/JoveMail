package publicmail

import (
	"context"
	"net/http"
	"strings"
)

type tempmailAdapter struct {
	base   string
	client doer
}

func newTempMailLol(opts AdapterOptions) *tempmailAdapter {
	base := trimBase(opts.BaseURL)
	if base == "" {
		base = defaultTempMailLolBase
	}
	return &tempmailAdapter{base: base, client: opts.HTTPClient}
}

func (a *tempmailAdapter) headers(cred Credential) http.Header {
	h := make(http.Header)
	h.Set("Content-Type", "application/json")
	if key := apiKeyFor(cred); key != "" {
		h.Set("Authorization", "Bearer "+key)
	}
	return h
}

func (a *tempmailAdapter) Create(ctx context.Context, cred Credential, n int) ([]CreatedBox, error) {
	if n <= 0 {
		return nil, ErrInvalidCreateCount
	}
	created := make([]CreatedBox, 0, n)
	for i := 0; i < n; i++ {
		_, raw, err := doRequest(ctx, a.client, http.MethodPost, joinURL(a.base, "/v3/inboxes"), []byte("{}"), a.headers(cred))
		if err != nil {
			compensate(ctx, a, created, cred)
			return nil, err
		}
		obj, _, err := envelopeData(raw)
		if err != nil {
			compensate(ctx, a, created, cred)
			return nil, err
		}
		address := pickStringCI(obj, "address", "email")
		token := pickStringCI(obj, "token")
		if address == "" || token == "" {
			compensate(ctx, a, created, cred)
			return nil, ErrSourceRequestFailed
		}
		created = append(created, CreatedBox{Address: address, Secret: token})
	}
	return created, nil
}

func (a *tempmailAdapter) Fetch(ctx context.Context, box CreatedBox, cred Credential) ([]RawMessage, error) {
	token := strings.TrimSpace(box.Secret)
	if token == "" {
		return nil, ErrSourceRequestFailed
	}
	_, raw, err := doRequest(ctx, a.client, http.MethodGet, joinURL(a.base, "/v3/inboxes/"+token+"/emails"), nil, a.headers(cred))
	if err != nil {
		return nil, err
	}
	obj, extra, err := envelopeData(raw)
	if err != nil {
		return nil, err
	}
	items := collectList(obj, extra, "emails", "messages", "items")
	out := make([]RawMessage, 0, len(items))
	for _, item := range items {
		msgObj := asObject(item)
		if msgObj == nil {
			continue
		}
		out = append(out, messageFromObject(msgObj))
	}
	return out, nil
}

func (a *tempmailAdapter) DeleteRemote(ctx context.Context, box CreatedBox, cred Credential) error {
	token := strings.TrimSpace(box.Secret)
	if token == "" {
		return nil
	}
	_, _, err := doRequest(ctx, a.client, http.MethodDelete, joinURL(a.base, "/v3/inboxes/"+token), nil, a.headers(cred))
	if err != nil {
		return err
	}
	return nil
}
