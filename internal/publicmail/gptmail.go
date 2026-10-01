package publicmail

import (
	"context"
	"net/http"
	"net/url"
	"strings"
)

type gptmailAdapter struct {
	base   string
	client doer
}

func newGPTMail(opts AdapterOptions) *gptmailAdapter {
	base := trimBase(opts.BaseURL)
	if base == "" {
		base = defaultGPTMailBase
	}
	return &gptmailAdapter{base: base, client: opts.HTTPClient}
}

func (a *gptmailAdapter) headers(cred Credential) http.Header {
	h := make(http.Header)
	h.Set("Content-Type", "application/json")
	if key := apiKeyFor(cred); key != "" {
		h.Set("X-API-Key", key)
	}
	return h
}

func (a *gptmailAdapter) Create(ctx context.Context, cred Credential, n int) ([]CreatedBox, error) {
	if n <= 0 {
		return nil, ErrInvalidCreateCount
	}
	created := make([]CreatedBox, 0, n)
	for i := 0; i < n; i++ {
		_, raw, err := doRequest(ctx, a.client, http.MethodPost, joinURL(a.base, "/api/generate-email"), []byte("{}"), a.headers(cred))
		if err != nil {
			compensate(ctx, a, created, cred)
			return nil, err
		}
		obj, _, err := envelopeData(raw)
		if err != nil {
			compensate(ctx, a, created, cred)
			return nil, err
		}
		address := pickStringCI(obj, "email", "address")
		if address == "" {
			compensate(ctx, a, created, cred)
			return nil, ErrSourceRequestFailed
		}
		created = append(created, CreatedBox{Address: address})
	}
	return created, nil
}

func (a *gptmailAdapter) Fetch(ctx context.Context, box CreatedBox, cred Credential) ([]RawMessage, error) {
	if strings.TrimSpace(box.Address) == "" {
		return nil, ErrSourceRequestFailed
	}
	endpoint := withQuery(joinURL(a.base, "/api/emails"), url.Values{"email": {box.Address}})
	_, raw, err := doRequest(ctx, a.client, http.MethodGet, endpoint, nil, a.headers(cred))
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
		msg := messageFromObject(msgObj)
		if msg.ProviderKey == "" && msg.Subject == "" && msg.From == "" {
			continue
		}
		if msg.Text == "" && msg.HTML == "" && msg.ProviderKey != "" {
			detail, derr := a.fetchDetail(ctx, msg.ProviderKey, cred)
			if derr == nil {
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

func (a *gptmailAdapter) fetchDetail(ctx context.Context, id string, cred Credential) (RawMessage, error) {
	_, raw, err := doRequest(ctx, a.client, http.MethodGet, joinURL(a.base, "/api/email/"+id), nil, a.headers(cred))
	if err != nil {
		return RawMessage{}, err
	}
	obj, _, err := envelopeData(raw)
	if err != nil {
		return RawMessage{}, err
	}
	return messageFromObject(obj), nil
}

func (a *gptmailAdapter) DeleteRemote(ctx context.Context, box CreatedBox, cred Credential) error {
	if strings.TrimSpace(box.Address) == "" {
		return nil
	}
	endpoint := withQuery(joinURL(a.base, "/api/emails/clear"), url.Values{"email": {box.Address}})
	_, _, err := doRequest(ctx, a.client, http.MethodDelete, endpoint, nil, a.headers(cred))
	return err
}
