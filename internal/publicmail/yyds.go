package publicmail

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
)

type yydsAdapter struct {
	base   string
	client doer
}

func newYYDS(opts AdapterOptions) *yydsAdapter {
	base := trimBase(opts.BaseURL)
	if base == "" {
		base = defaultYYDSBase
	}
	return &yydsAdapter{base: base, client: opts.HTTPClient}
}

func (a *yydsAdapter) headers(cred Credential, box CreatedBox) http.Header {
	h := make(http.Header)
	h.Set("Content-Type", "application/json")
	if token := strings.TrimSpace(box.Secret); token != "" {
		h.Set("Authorization", "Bearer "+token)
		return h
	}
	if key := apiKeyFor(cred); key != "" {
		h.Set("X-API-Key", key)
	}
	return h
}

func (a *yydsAdapter) Create(ctx context.Context, cred Credential, n int) ([]CreatedBox, error) {
	if n <= 0 {
		return nil, ErrInvalidCreateCount
	}
	created := make([]CreatedBox, 0, n)
	for i := 0; i < n; i++ {
		_, raw, err := doRequest(ctx, a.client, http.MethodPost, joinURL(a.base, "/accounts"), []byte("{}"), a.headers(cred, CreatedBox{}))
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
		if address == "" {
			compensate(ctx, a, created, cred)
			return nil, ErrSourceRequestFailed
		}
		id := pickStringCI(obj, "id", "inboxId", "inbox_id")
		secret := pickStringCI(obj, "tempToken", "temp_token", "token")
		created = append(created, CreatedBox{
			Address:  address,
			Secret:   secret,
			MetaJSON: metaJSON(map[string]string{"id": id}),
		})
	}
	return created, nil
}

func (a *yydsAdapter) Fetch(ctx context.Context, box CreatedBox, cred Credential) ([]RawMessage, error) {
	if strings.TrimSpace(box.Address) == "" {
		return nil, ErrSourceRequestFailed
	}
	endpoint := withQuery(joinURL(a.base, "/messages"), url.Values{"address": {box.Address}})
	_, raw, err := doRequest(ctx, a.client, http.MethodGet, endpoint, nil, a.headers(cred, box))
	if err != nil {
		return nil, err
	}
	obj, extra, err := envelopeData(raw)
	if err != nil {
		return nil, err
	}
	items := collectList(obj, extra, "messages", "items", "emails")
	if items == nil {
		if nested := asObject(lookupIgnoreCase(obj, "messages")); nested != nil {
			items = collectList(nested, nil, "items", "data")
		}
	}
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

func (a *yydsAdapter) DeleteRemote(ctx context.Context, box CreatedBox, cred Credential) error {
	id := metaValue(box.MetaJSON, "id")
	if id == "" {
		return nil
	}
	_, _, err := doRequest(ctx, a.client, http.MethodDelete, joinURL(a.base, "/accounts/"+id), nil, a.headers(cred, box))
	return err
}

func encodeJSON(v any) []byte {
	raw, err := json.Marshal(v)
	if err != nil {
		return []byte("{}")
	}
	return raw
}
