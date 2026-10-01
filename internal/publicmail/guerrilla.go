package publicmail

import (
	"context"
	"net/http"
	"net/url"
	"strings"
)

const (
	defaultGuerrillaIP = "127.0.0.1"
	defaultGuerrillaUA = "JoveMail/1.0"
)

type guerrillaAdapter struct {
	base      string
	client    doer
	clientIP  string
	userAgent string
}

func newGuerrilla(opts AdapterOptions) *guerrillaAdapter {
	base := strings.TrimSpace(opts.BaseURL)
	if base == "" {
		base = defaultGuerrillaBase
	}
	ip := strings.TrimSpace(opts.ClientIP)
	if ip == "" {
		ip = defaultGuerrillaIP
	}
	ua := strings.TrimSpace(opts.UserAgent)
	if ua == "" {
		ua = defaultGuerrillaUA
	}
	return &guerrillaAdapter{base: base, client: opts.HTTPClient, clientIP: ip, userAgent: ua}
}

func (a *guerrillaAdapter) call(ctx context.Context, fn string, extra url.Values, sid string) (map[string]any, error) {
	values := url.Values{}
	values.Set("f", fn)
	values.Set("ip", a.clientIP)
	values.Set("agent", a.userAgent)
	if sid != "" {
		values.Set("sid_token", sid)
	}
	for key, vals := range extra {
		for _, val := range vals {
			values.Set(key, val)
		}
	}
	header := make(http.Header)
	header.Set("User-Agent", a.userAgent)
	_, raw, err := doRequest(ctx, a.client, http.MethodGet, withQuery(a.base, values), nil, header)
	if err != nil {
		return nil, err
	}
	obj, _, err := envelopeData(raw)
	if err != nil {
		return nil, err
	}
	return obj, nil
}

func (a *guerrillaAdapter) Create(ctx context.Context, cred Credential, n int) ([]CreatedBox, error) {
	if n <= 0 {
		return nil, ErrInvalidCreateCount
	}
	created := make([]CreatedBox, 0, n)
	for i := 0; i < n; i++ {
		obj, err := a.call(ctx, "get_email_address", nil, "")
		if err != nil {
			compensate(ctx, a, created, cred)
			return nil, err
		}
		address := pickStringCI(obj, "email_addr", "email")
		sid := pickStringCI(obj, "sid_token")
		if address == "" || sid == "" {
			compensate(ctx, a, created, cred)
			return nil, ErrSourceRequestFailed
		}
		created = append(created, CreatedBox{Address: address, Secret: sid})
	}
	return created, nil
}

func (a *guerrillaAdapter) Fetch(ctx context.Context, box CreatedBox, cred Credential) ([]RawMessage, error) {
	sid := strings.TrimSpace(box.Secret)
	if sid == "" {
		return nil, ErrSourceRequestFailed
	}
	obj, err := a.call(ctx, "check_email", url.Values{"seq": {"0"}}, sid)
	if err != nil {
		return nil, err
	}
	items := collectList(obj, nil, "list")
	out := make([]RawMessage, 0, len(items))
	for _, item := range items {
		msgObj := asObject(item)
		if msgObj == nil {
			continue
		}
		msg := messageFromObject(msgObj)
		if msg.ProviderKey == "" {
			continue
		}
		detail, derr := a.call(ctx, "fetch_email", url.Values{"email_id": {msg.ProviderKey}}, sid)
		if derr == nil {
			filled := messageFromObject(detail)
			if filled.Text != "" {
				msg.Text = filled.Text
			}
			if filled.HTML != "" {
				msg.HTML = filled.HTML
			}
			if filled.From != "" {
				msg.From = filled.From
			}
			if filled.Subject != "" {
				msg.Subject = filled.Subject
			}
			if len(filled.Raw) > 0 {
				msg.Raw = filled.Raw
			}
		}
		out = append(out, msg)
	}
	return out, nil
}

func (a *guerrillaAdapter) DeleteRemote(ctx context.Context, box CreatedBox, cred Credential) error {
	sid := strings.TrimSpace(box.Secret)
	if sid == "" {
		return nil
	}
	_, err := a.call(ctx, "forget_me", url.Values{"email_addr": {box.Address}}, sid)
	return err
}
