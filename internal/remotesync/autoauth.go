package remotesync

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"regexp"
	"strings"
	"time"
)

// Default Microsoft consumer authority for password-driven Graph token extract.
const DefaultGraphExtractAuthority = "consumers"

// ExtractGraphTokenResult is the non-secret outcome of a successful login hop chain.
// RefreshToken must never be logged or returned in HTTP/OpenAPI surfaces.
type ExtractGraphTokenResult struct {
	RefreshToken string
	ClientID     string
}

// ExtractGraphOptions configures the multi-hop Microsoft login → authorization_code → token flow.
// This is NOT ROPC: it posts the login form then exchanges the captured code.
type ExtractGraphOptions struct {
	ClientID    string
	RedirectURI string
	Scope       string
	Authority   string
	ProxyURL    string // expanded proxy URL; empty = direct
	HTTPClient  *http.Client
	// AuthorizeURL / TokenURL override production endpoints (tests / fixtures).
	AuthorizeURL string
	TokenURL     string
	Timeout      time.Duration
}

// AutoAuthError is a classified, non-sensitive failure suitable for PublicError / item status.
type AutoAuthError struct {
	// Code is a stable machine key (invalid_password, mfa_required, risk_block, consent_failed, stuck, token_exchange, network, internal).
	Code string
	// Public is the short user-facing message (no secrets, no raw provider prose dumps).
	Public string
}

func (e *AutoAuthError) Error() string {
	if e == nil {
		return ""
	}
	if e.Public != "" {
		return e.Public
	}
	return "auto-auth failed"
}

func newAutoAuthError(code, public string) *AutoAuthError {
	return &AutoAuthError{Code: code, Public: strings.TrimSpace(public)}
}

// NewAutoAuthError builds a public auto-auth error for HTTP/job callers.
func NewAutoAuthError(code, public string) *AutoAuthError {
	return newAutoAuthError(code, public)
}

var (
	rePPFTName     = regexp.MustCompile(`(?is)name=["']PPFT["'][^>]*value=["']([^"']+)["']`)
	rePPFTValue    = regexp.MustCompile(`(?is)value=["']([^"']+)["'][^>]*name=["']PPFT["']`)
	reSFTTag       = regexp.MustCompile(`(?is)sFTTag.*?value=\\?"([^"\\]+)`)
	reURLPost      = regexp.MustCompile(`(?is)"urlPost"\s*:\s*"([^"]+)"`)
	reSCtx         = regexp.MustCompile(`(?is)"sCtx"\s*:\s*"([^"]+)"`)
	reFormAction   = regexp.MustCompile(`(?is)<form[^>]*action=["']([^"']+)["']`)
	reHiddenInput  = regexp.MustCompile(`(?is)<input[^>]*name=["']([^"']*)["'][^>]*value=["']([^"']*)["']`)
	reHiddenInput2 = regexp.MustCompile(`(?is)<input[^>]*value=["']([^"']*)["'][^>]*name=["']([^"']*)["']`)
	rePasswdField  = regexp.MustCompile(`(?is)name=["']passwd["']`)
	reServerData   = regexp.MustCompile(`(?is)ServerData\s*=\s*(\{.*?\});`)
	reFormBlock    = regexp.MustCompile(`(?is)<form[^>]*action=["']([^"']+)["'][^>]*>(.*?)</form>`)
)

// ExtractGraphRefreshToken walks Microsoft authorize → login form → code capture → token exchange.
// All hops use the same HTTP client (proxy fixed for the whole chain; no mid-flight failover).
func ExtractGraphRefreshToken(ctx context.Context, email, password string, opts ExtractGraphOptions) (ExtractGraphTokenResult, error) {
	email = strings.TrimSpace(email)
	password = strings.TrimSpace(password)
	if email == "" || password == "" {
		return ExtractGraphTokenResult{}, newAutoAuthError("invalid_password", "email and password are required")
	}
	clientID := strings.TrimSpace(opts.ClientID)
	if clientID == "" {
		return ExtractGraphTokenResult{}, newAutoAuthError("internal", "client_id is required")
	}
	redirectURI := strings.TrimSpace(opts.RedirectURI)
	if redirectURI == "" {
		redirectURI = "http://localhost:8080"
	}
	scope := strings.TrimSpace(opts.Scope)
	if scope == "" {
		scope = DefaultGraphScope
	}
	authority := strings.TrimSpace(opts.Authority)
	if authority == "" {
		authority = DefaultGraphExtractAuthority
	}
	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = 45 * time.Second
	}

	client := opts.HTTPClient
	if client == nil {
		built, err := HTTPClientForProxy(opts.ProxyURL, timeout)
		if err != nil {
			return ExtractGraphTokenResult{}, newAutoAuthError("network", "proxy configuration is invalid")
		}
		client = built
	}
	// Cookie jar is required across authorize → login → consent hops.
	if client.Jar == nil {
		jar, err := cookiejar.New(nil)
		if err != nil {
			return ExtractGraphTokenResult{}, newAutoAuthError("internal", "failed to initialize session")
		}
		// Clone shallowly so callers' clients are not mutated unexpectedly.
		clone := *client
		clone.Jar = jar
		client = &clone
	}
	// Manual redirect control: we must intercept localhost code capture without dialing it.
	if client.CheckRedirect == nil {
		clone := *client
		clone.CheckRedirect = func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		}
		client = &clone
	}
	if client.Timeout == 0 {
		clone := *client
		clone.Timeout = timeout
		client = &clone
	}

	authorizeURL := strings.TrimSpace(opts.AuthorizeURL)
	if authorizeURL == "" {
		authorizeURL = buildGraphAuthorizeURL(clientID, redirectURI, scope, authority)
	}
	tokenURL := strings.TrimSpace(opts.TokenURL)
	if tokenURL == "" {
		tokenURL = fmt.Sprintf("https://login.microsoftonline.com/%s/oauth2/v2.0/token", authority)
	}

	// 1) Load authorize page (follow redirects manually until HTML login form).
	resp, body, finalURL, err := autoAuthGet(ctx, client, authorizeURL)
	if err != nil {
		return ExtractGraphTokenResult{}, ClassifyAutoAuthError(err)
	}
	_ = resp

	flowToken := extractFlowToken(body)
	if flowToken == "" {
		return ExtractGraphTokenResult{}, newAutoAuthError("stuck", "unable to extract login flow token")
	}
	postURL := extractURLPost(body)
	if postURL == "" {
		postURL = "https://login.live.com/ppsecure/post.srf"
	}
	postURL = absoluteFormAction(postURL, finalURL)
	ctxValue := extractSCtx(body)

	// 2) Submit credentials.
	form := url.Values{}
	form.Set("login", email)
	form.Set("loginfmt", email)
	form.Set("passwd", password)
	form.Set("PPFT", flowToken)
	form.Set("ctx", ctxValue)
	form.Set("type", "11")
	form.Set("LoginOptions", "3")
	form.Set("i13", "0")
	form.Set("CookieDisclosure", "0")
	form.Set("IsFidoSupported", "0")
	form.Set("isSignupPost", "0")
	form.Set("i19", "16393")

	resp, body, finalURL, err = autoAuthPost(ctx, client, postURL, form)
	if err != nil {
		return ExtractGraphTokenResult{}, ClassifyAutoAuthError(err)
	}

	// Detect stay-on-login failures before hop loop.
	if resp != nil && resp.StatusCode == http.StatusOK && strings.Contains(finalURL, "ppsecure/post.srf") {
		if public, code, ok := detectLoginFormFailure(body); ok {
			return ExtractGraphTokenResult{}, newAutoAuthError(code, public)
		}
	}

	// Intermediate auto-submit pages (DoSubmit / fmHF).
	for i := 0; i < 5; i++ {
		if (strings.Contains(body, "DoSubmit") || (strings.Contains(body, "fmHF") && strings.Contains(body, "onload"))) && strings.Contains(body, "action=") {
			action := firstSubmatch(reFormAction, body)
			if action == "" {
				break
			}
			action = absoluteFormAction(htmlUnescape(action), finalURL)
			hidden := extractHiddenInputs(body)
			resp, body, finalURL, err = autoAuthPost(ctx, client, action, hidden)
			if err != nil {
				return ExtractGraphTokenResult{}, ClassifyAutoAuthError(err)
			}
			continue
		}
		break
	}

	// 3) Follow redirects / consent / proofs until code captured.
	authCode := ""
	for hop := 0; hop < 15; hop++ {
		// Drain redirect chain; stop when Location points at redirect_uri (localhost capture).
		for resp != nil && isRedirectStatus(resp.StatusCode) {
			loc := resp.Header.Get("Location")
			if loc == "" {
				break
			}
			loc = resolveURL(finalURL, loc)
			if isRedirectURICapture(loc, redirectURI) {
				code, errDesc := parseOAuthRedirect(loc)
				if errDesc != "" {
					return ExtractGraphTokenResult{}, ClassifyAutoAuthError(newAutoAuthError("token_exchange", "oauth redirect error"))
				}
				if code != "" {
					authCode = code
					break
				}
			}
			resp, body, finalURL, err = autoAuthGet(ctx, client, loc)
			if err != nil {
				return ExtractGraphTokenResult{}, ClassifyAutoAuthError(err)
			}
		}
		if authCode != "" {
			break
		}
		if isRedirectURICapture(finalURL, redirectURI) {
			code, errDesc := parseOAuthRedirect(finalURL)
			if errDesc != "" {
				return ExtractGraphTokenResult{}, newAutoAuthError("token_exchange", "oauth authorization was denied")
			}
			if code != "" {
				authCode = code
				break
			}
		}

		lowerURL := strings.ToLower(finalURL)
		// MFA / interactive proof pages.
		if strings.Contains(lowerURL, "proofs/") || strings.Contains(lowerURL, "sas/") ||
			strings.Contains(lowerURL, "identity/confirm") || strings.Contains(lowerURL, "interrupt/passkey") {
			// Try skip on proofs/Add; otherwise require interactive MFA.
			if strings.Contains(lowerURL, "proofs/add") {
				if formMatch := reFormBlock.FindStringSubmatch(body); len(formMatch) == 3 {
					action := absoluteFormAction(htmlUnescape(formMatch[1]), finalURL)
					hidden := extractHiddenInputs(formMatch[2])
					hidden.Set("action", "Skip")
					resp, body, finalURL, err = autoAuthPost(ctx, client, action, hidden)
					if err != nil {
						return ExtractGraphTokenResult{}, ClassifyAutoAuthError(err)
					}
					continue
				}
			}
			return ExtractGraphTokenResult{}, newAutoAuthError("mfa_required", "interactive verification or MFA is required")
		}

		// Consent pages.
		if strings.Contains(finalURL, "Consent/Update") || strings.Contains(finalURL, "Consent/update") ||
			strings.Contains(lowerURL, "consent") {
			if sdMatch := reServerData.FindStringSubmatch(body); len(sdMatch) == 2 {
				var sd map[string]any
				if json.Unmarshal([]byte(sdMatch[1]), &sd) == nil {
					consent := url.Values{}
					consent.Set("ucaction", "Yes")
					consent.Set("client_id", stringFromAny(sd["sClientId"]))
					consent.Set("scope", stringFromAny(sd["sRawInputScopes"]))
					consent.Set("cscope", stringFromAny(sd["sRawInputGrantedScopes"]))
					consent.Set("canary", stringFromAny(sd["sCanary"]))
					resp, body, finalURL, err = autoAuthPost(ctx, client, finalURL, consent)
					if err != nil {
						return ExtractGraphTokenResult{}, ClassifyAutoAuthError(err)
					}
					continue
				}
			}
			if formMatch := reFormBlock.FindStringSubmatch(body); len(formMatch) == 3 {
				action := absoluteFormAction(htmlUnescape(formMatch[1]), finalURL)
				hidden := extractHiddenInputs(formMatch[2])
				if strings.Contains(strings.ToLower(action), "consent") || strings.Contains(lowerURL, "consent") {
					hidden.Set("ucaccept", "Yes")
				}
				resp, body, finalURL, err = autoAuthPost(ctx, client, action, hidden)
				if err != nil {
					return ExtractGraphTokenResult{}, ClassifyAutoAuthError(err)
				}
				continue
			}
			return ExtractGraphTokenResult{}, newAutoAuthError("consent_failed", "consent page could not be completed")
		}

		// Generic auto form.
		if formMatch := reFormBlock.FindStringSubmatch(body); len(formMatch) == 3 {
			action := absoluteFormAction(htmlUnescape(formMatch[1]), finalURL)
			hidden := extractHiddenInputs(formMatch[2])
			if strings.Contains(strings.ToLower(action), "consent") {
				hidden.Set("ucaccept", "Yes")
			}
			resp, body, finalURL, err = autoAuthPost(ctx, client, action, hidden)
			if err != nil {
				return ExtractGraphTokenResult{}, ClassifyAutoAuthError(err)
			}
			continue
		}

		// Still on password form → credential failure.
		if rePasswdField.MatchString(body) {
			public, code, _ := detectLoginFormFailure(body)
			if public == "" {
				public = "login credentials were rejected"
				code = "invalid_password"
			}
			return ExtractGraphTokenResult{}, newAutoAuthError(code, public)
		}

		return ExtractGraphTokenResult{}, newAutoAuthError("stuck", "authorization flow stalled before code capture")
	}

	if authCode == "" {
		return ExtractGraphTokenResult{}, newAutoAuthError("stuck", "authorization code was not captured")
	}

	// 4) Exchange code for tokens.
	tokenForm := url.Values{}
	tokenForm.Set("client_id", clientID)
	tokenForm.Set("grant_type", "authorization_code")
	tokenForm.Set("code", authCode)
	tokenForm.Set("redirect_uri", redirectURI)
	tokenForm.Set("scope", scope)

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, tokenURL, strings.NewReader(tokenForm.Encode()))
	if err != nil {
		return ExtractGraphTokenResult{}, newAutoAuthError("internal", "failed to build token request")
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("User-Agent", autoAuthUserAgent)
	tokenResp, err := client.Do(req)
	if err != nil {
		return ExtractGraphTokenResult{}, ClassifyAutoAuthError(err)
	}
	defer tokenResp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(tokenResp.Body, 1<<20))
	var out graphTokenResponse
	_ = json.Unmarshal(raw, &out)
	if tokenResp.StatusCode >= 300 || out.AccessToken == "" {
		return ExtractGraphTokenResult{}, newAutoAuthError("token_exchange", "token exchange failed")
	}
	refresh := strings.TrimSpace(out.RefreshToken)
	if refresh == "" {
		return ExtractGraphTokenResult{}, newAutoAuthError("token_exchange", "refresh token missing from token response")
	}
	return ExtractGraphTokenResult{RefreshToken: refresh, ClientID: clientID}, nil
}

const autoAuthUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36"

func buildGraphAuthorizeURL(clientID, redirectURI, scope, authority string) string {
	q := url.Values{}
	q.Set("client_id", clientID)
	q.Set("response_type", "code")
	q.Set("redirect_uri", redirectURI)
	q.Set("scope", scope)
	q.Set("response_mode", "query")
	return fmt.Sprintf("https://login.microsoftonline.com/%s/oauth2/v2.0/authorize?%s", authority, q.Encode())
}

func autoAuthGet(ctx context.Context, client *http.Client, rawURL string) (*http.Response, string, string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, "", "", err
	}
	req.Header.Set("User-Agent", autoAuthUserAgent)
	resp, err := client.Do(req)
	if err != nil {
		return nil, "", "", err
	}
	body, finalURL, err := readAutoAuthBody(resp)
	return resp, body, finalURL, err
}

func autoAuthPost(ctx context.Context, client *http.Client, rawURL string, form url.Values) (*http.Response, string, string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, rawURL, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, "", "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("User-Agent", autoAuthUserAgent)
	resp, err := client.Do(req)
	if err != nil {
		return nil, "", "", err
	}
	body, finalURL, err := readAutoAuthBody(resp)
	return resp, body, finalURL, err
}

func readAutoAuthBody(resp *http.Response) (string, string, error) {
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if err != nil {
		return "", "", err
	}
	finalURL := ""
	if resp.Request != nil && resp.Request.URL != nil {
		finalURL = resp.Request.URL.String()
	}
	return string(raw), finalURL, nil
}

func extractFlowToken(html string) string {
	if m := reSFTTag.FindStringSubmatch(html); len(m) == 2 {
		return htmlUnescape(m[1])
	}
	if m := rePPFTName.FindStringSubmatch(html); len(m) == 2 {
		return htmlUnescape(m[1])
	}
	if m := rePPFTValue.FindStringSubmatch(html); len(m) == 2 {
		return htmlUnescape(m[1])
	}
	return ""
}

func extractURLPost(html string) string {
	m := reURLPost.FindStringSubmatch(html)
	if len(m) != 2 {
		return ""
	}
	// Microsoft embeds & as \u0026 (sometimes double-escaped) inside login page JSON.
	out := htmlUnescape(m[1])
	out = strings.ReplaceAll(out, `\u0026`, "&")
	out = strings.ReplaceAll(out, `\\u0026`, "&")
	return out
}

func extractSCtx(html string) string {
	m := reSCtx.FindStringSubmatch(html)
	if len(m) != 2 {
		return ""
	}
	return htmlUnescape(m[1])
}

func extractHiddenInputs(html string) url.Values {
	out := url.Values{}
	for _, m := range reHiddenInput.FindAllStringSubmatch(html, -1) {
		if len(m) == 3 && m[1] != "" {
			out.Set(m[1], htmlUnescape(m[2]))
		}
	}
	for _, m := range reHiddenInput2.FindAllStringSubmatch(html, -1) {
		if len(m) == 3 && m[2] != "" {
			if out.Get(m[2]) == "" {
				out.Set(m[2], htmlUnescape(m[1]))
			}
		}
	}
	return out
}

func detectLoginFormFailure(html string) (public, code string, ok bool) {
	lower := strings.ToLower(html)
	// 顺序：risk → MFA → 收窄后的 invalid，避免 "invalid session" 等风控页被误判为密码错。
	switch {
	case strings.Contains(lower, "suspicious") || strings.Contains(lower, "unusual") || strings.Contains(lower, "blocked") ||
		strings.Contains(lower, "locked") || strings.Contains(lower, "disabled"):
		return "account locked or risk control blocked login", "risk_block", true
	case strings.Contains(lower, "verify") || strings.Contains(lower, "verification") || strings.Contains(lower, "two-step") ||
		strings.Contains(lower, "two step") || strings.Contains(lower, "mfa") || strings.Contains(lower, "authenticator"):
		return "interactive verification or MFA is required", "mfa_required", true
	case strings.Contains(lower, "wrong password") ||
		strings.Contains(lower, "doesn't exist") || strings.Contains(lower, "account not found") ||
		// "password is incorrect" 等：incorrect/invalid 须与 password/credential/account/email/username 共现。
		((strings.Contains(lower, "incorrect") || strings.Contains(lower, "invalid")) &&
			(strings.Contains(lower, "password") || strings.Contains(lower, "credential") ||
				strings.Contains(lower, "account") || strings.Contains(lower, "email") ||
				strings.Contains(lower, "username"))):
		return "password incorrect or account not found", "invalid_password", true
	}
	if rePasswdField.MatchString(html) {
		return "login credentials were rejected", "invalid_password", true
	}
	return "", "", false
}

func isRedirectStatus(code int) bool {
	return code == 301 || code == 302 || code == 303 || code == 307 || code == 308
}

func isRedirectURICapture(loc, redirectURI string) bool {
	loc = strings.TrimSpace(loc)
	if loc == "" {
		return false
	}
	// Production default captures on localhost; also match configured redirect host.
	if strings.Contains(strings.ToLower(loc), "localhost") || strings.Contains(strings.ToLower(loc), "127.0.0.1") {
		return true
	}
	if redirectURI == "" {
		return false
	}
	base, err := url.Parse(redirectURI)
	if err != nil {
		return false
	}
	u, err := url.Parse(loc)
	if err != nil {
		return false
	}
	return strings.EqualFold(u.Scheme, base.Scheme) && strings.EqualFold(u.Host, base.Host)
}

func parseOAuthRedirect(loc string) (code, errDesc string) {
	u, err := url.Parse(loc)
	if err != nil {
		return "", ""
	}
	q := u.Query()
	if e := strings.TrimSpace(q.Get("error")); e != "" {
		desc := strings.TrimSpace(q.Get("error_description"))
		if desc == "" {
			desc = e
		}
		return "", desc
	}
	return strings.TrimSpace(q.Get("code")), ""
}

func absoluteFormAction(action, currentURL string) string {
	action = strings.TrimSpace(strings.ReplaceAll(action, "&amp;", "&"))
	if action == "" {
		return currentURL
	}
	if strings.HasPrefix(action, "http://") || strings.HasPrefix(action, "https://") {
		return action
	}
	return resolveURL(currentURL, action)
}

func resolveURL(baseRaw, refRaw string) string {
	base, err := url.Parse(baseRaw)
	if err != nil || base.Scheme == "" {
		return refRaw
	}
	ref, err := url.Parse(refRaw)
	if err != nil {
		return refRaw
	}
	return base.ResolveReference(ref).String()
}

func htmlUnescape(s string) string {
	replacer := strings.NewReplacer(
		"&amp;", "&",
		"&lt;", "<",
		"&gt;", ">",
		"&quot;", `"`,
		"&#39;", "'",
		`&`, "&",
	)
	return replacer.Replace(s)
}

func firstSubmatch(re *regexp.Regexp, s string) string {
	m := re.FindStringSubmatch(s)
	if len(m) < 2 {
		return ""
	}
	return m[1]
}

func stringFromAny(v any) string {
	switch t := v.(type) {
	case string:
		return t
	case fmt.Stringer:
		return t.String()
	default:
		if v == nil {
			return ""
		}
		return fmt.Sprint(v)
	}
}
