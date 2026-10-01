package publicmail

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"net/http"
	"strings"
)

type hydraAdapter struct {
	base   string
	client doer
}

func newMailTM(opts AdapterOptions) *hydraAdapter {
	base := trimBase(opts.BaseURL)
	if base == "" {
		base = defaultMailTMBase
	}
	return &hydraAdapter{base: base, client: opts.HTTPClient}
}

func (a *hydraAdapter) jsonHeaders(token string) http.Header {
	h := make(http.Header)
	h.Set("Content-Type", "application/json")
	h.Set("Accept", "application/json")
	if token != "" {
		h.Set("Authorization", "Bearer "+token)
	}
	return h
}

func (a *hydraAdapter) Create(ctx context.Context, cred Credential, n int) ([]CreatedBox, error) {
	if n <= 0 {
		return nil, ErrInvalidCreateCount
	}
	domain, err := a.firstDomain(ctx)
	if err != nil {
		return nil, err
	}
	created := make([]CreatedBox, 0, n)
	for i := 0; i < n; i++ {
		local, err := randomToken(8)
		if err != nil {
			compensate(ctx, a, created, cred)
			return nil, ErrSourceRequestFailed
		}
		password, err := randomToken(12)
		if err != nil {
			compensate(ctx, a, created, cred)
			return nil, ErrSourceRequestFailed
		}
		address := strings.ToLower(local + "@" + domain)
		body := encodeJSON(map[string]string{
			"address":  address,
			"password": password,
		})
		status, raw, err := doRequest(ctx, a.client, http.MethodPost, joinURL(a.base, "/accounts"), body, a.jsonHeaders(""))
		if err != nil {
			compensate(ctx, a, created, cred)
			return nil, err
		}
		if status != http.StatusOK && status != http.StatusCreated {
			compensate(ctx, a, created, cred)
			return nil, ErrSourceRequestFailed
		}
		obj, _, err := envelopeData(raw)
		if err != nil {
			compensate(ctx, a, created, cred)
			return nil, err
		}
		id := pickStringCI(obj, "id")
		if returned := pickStringCI(obj, "address"); returned != "" {
			address = returned
		}
		created = append(created, CreatedBox{
			Address:  address,
			Secret:   password,
			MetaJSON: metaJSON(map[string]string{"id": id}),
		})
	}
	return created, nil
}

func (a *hydraAdapter) firstDomain(ctx context.Context) (string, error) {
	_, raw, err := doRequest(ctx, a.client, http.MethodGet, joinURL(a.base, "/domains"), nil, a.jsonHeaders(""))
	if err != nil {
		return "", err
	}
	var top any
	if err := decodeJSON(raw, &top); err != nil {
		return "", err
	}
	members := hydraMembers(top)
	for _, item := range members {
		obj := asObject(item)
		if obj == nil {
			continue
		}
		if active, ok := lookupIgnoreCase(obj, "isActive", "is_active").(bool); ok && !active {
			continue
		}
		if domain := pickStringCI(obj, "domain"); domain != "" {
			return domain, nil
		}
	}
	return "", ErrSourceRequestFailed
}

func hydraMembers(top any) []any {
	switch typed := top.(type) {
	case []any:
		return typed
	case map[string]any:
		if members := asArray(lookupIgnoreCase(typed, "hydra:member", "member")); members != nil {
			return members
		}
		if items := asArray(lookupIgnoreCase(typed, "items")); items != nil {
			return items
		}
	}
	return nil
}

func (a *hydraAdapter) token(ctx context.Context, box CreatedBox) (string, error) {
	password := strings.TrimSpace(box.Secret)
	if password == "" {
		return "", ErrCredentialRejected
	}
	body := encodeJSON(map[string]string{
		"address":  box.Address,
		"password": password,
	})
	_, raw, err := doRequest(ctx, a.client, http.MethodPost, joinURL(a.base, "/token"), body, a.jsonHeaders(""))
	if err != nil {
		return "", err
	}
	obj, _, err := envelopeData(raw)
	if err != nil {
		return "", err
	}
	token := pickStringCI(obj, "token")
	if token == "" {
		return "", ErrSourceRequestFailed
	}
	return token, nil
}

func (a *hydraAdapter) Fetch(ctx context.Context, box CreatedBox, cred Credential) ([]RawMessage, error) {
	token, err := a.token(ctx, box)
	if err != nil {
		return nil, err
	}
	_, raw, err := doRequest(ctx, a.client, http.MethodGet, joinURL(a.base, "/messages"), nil, a.jsonHeaders(token))
	if err != nil {
		return nil, err
	}
	var top any
	if err := decodeJSON(raw, &top); err != nil {
		return nil, err
	}
	items := hydraMembers(top)
	out := make([]RawMessage, 0, len(items))
	for _, item := range items {
		msgObj := asObject(item)
		if msgObj == nil {
			continue
		}
		msg := messageFromObject(msgObj)
		id := msg.ProviderKey
		if id != "" {
			if detail, derr := a.fetchDetail(ctx, token, id); derr == nil {
				if detail.Text != "" {
					msg.Text = detail.Text
				}
				if detail.HTML != "" {
					msg.HTML = detail.HTML
				}
				if len(detail.Raw) > 0 {
					msg.Raw = detail.Raw
				}
				if msg.From == "" {
					msg.From = detail.From
				}
				if msg.Subject == "" {
					msg.Subject = detail.Subject
				}
			}
		}
		out = append(out, msg)
	}
	return out, nil
}

func (a *hydraAdapter) fetchDetail(ctx context.Context, token, id string) (RawMessage, error) {
	_, raw, err := doRequest(ctx, a.client, http.MethodGet, joinURL(a.base, "/messages/"+id), nil, a.jsonHeaders(token))
	if err != nil {
		return RawMessage{}, err
	}
	obj, _, err := envelopeData(raw)
	if err != nil {
		return RawMessage{}, err
	}
	return messageFromObject(obj), nil
}

func (a *hydraAdapter) DeleteRemote(ctx context.Context, box CreatedBox, cred Credential) error {
	id := metaValue(box.MetaJSON, "id")
	if id == "" {
		return nil
	}
	token, err := a.token(ctx, box)
	if err != nil {
		return err
	}
	_, _, err = doRequest(ctx, a.client, http.MethodDelete, joinURL(a.base, "/accounts/"+id), nil, a.jsonHeaders(token))
	return err
}

func randomToken(n int) (string, error) {
	buf := make([]byte, n)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf)[:n], nil
}
