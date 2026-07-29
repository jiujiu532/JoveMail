package remotesync

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// fmt is used by TestClassifyAutoAuthErrorNeverEchoesSecrets.

func TestExtractGraphRefreshTokenHappyPath(t *testing.T) {
	var sawProxyStyleClient bool
	mux := http.NewServeMux()
	mux.HandleFunc("/authorize", func(w http.ResponseWriter, r *http.Request) {
		sawProxyStyleClient = r.Header.Get("User-Agent") != ""
		w.Header().Set("Content-Type", "text/html")
		_, _ = io.WriteString(w, `
<html><body>
<script>var x={"urlPost":"/post","sCtx":"ctx-value"}</script>
<input type="hidden" name="PPFT" value="ppft-token-1"/>
</body></html>`)
	})
	mux.HandleFunc("/post", func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		if r.Form.Get("login") == "" || r.Form.Get("passwd") == "" || r.Form.Get("PPFT") != "ppft-token-1" {
			http.Error(w, "bad form", http.StatusBadRequest)
			return
		}
		// Capture code via redirect_uri (localhost style).
		http.Redirect(w, r, "http://localhost:8080/?code=auth-code-xyz", http.StatusFound)
	})
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		if r.Form.Get("code") != "auth-code-xyz" || r.Form.Get("grant_type") != "authorization_code" {
			http.Error(w, `{"error":"invalid_grant"}`, http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"access_token":"at-1","refresh_token":"rt-from-fixture"}`)
	})
	ts := httptest.NewServer(mux)
	defer ts.Close()

	result, err := ExtractGraphRefreshToken(context.Background(), "user@outlook.com", "secret-pass", ExtractGraphOptions{
		ClientID:     "client-abc",
		RedirectURI:  "http://localhost:8080",
		Scope:        DefaultGraphScope,
		AuthorizeURL: ts.URL + "/authorize",
		TokenURL:     ts.URL + "/token",
		HTTPClient:   ts.Client(),
	})
	if err != nil {
		t.Fatalf("extract: %v", err)
	}
	if result.RefreshToken != "rt-from-fixture" || result.ClientID != "client-abc" {
		t.Fatalf("result=%+v", result)
	}
	if !sawProxyStyleClient {
		t.Fatal("expected user-agent on authorize hop")
	}
}

func TestExtractGraphRefreshTokenInvalidPassword(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/authorize", func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, `<input name="PPFT" value="t1"/><script>"urlPost":"/post"</script>`)
	})
	mux.HandleFunc("/post", func(w http.ResponseWriter, r *http.Request) {
		// Stay on post.srf style URL with password field + incorrect marker.
		w.Header().Set("Content-Type", "text/html")
		_, _ = io.WriteString(w, `<html><body>Your password is incorrect<input name="passwd" type="password"/></body></html>`)
	})
	ts := httptest.NewServer(mux)
	defer ts.Close()

	// Force finalURL path to contain ppsecure/post.srf via redirect from authorize? simpler: rewrite post to full path.
	// Our detectLoginFormFailure works even without post.srf when passwd field present after submit.
	_, err := ExtractGraphRefreshToken(context.Background(), "user@outlook.com", "bad", ExtractGraphOptions{
		ClientID:     "c",
		RedirectURI:  "http://localhost:8080",
		AuthorizeURL: ts.URL + "/authorize",
		TokenURL:     ts.URL + "/token",
		HTTPClient:   ts.Client(),
	})
	if err == nil {
		t.Fatal("expected error")
	}
	aa := ClassifyAutoAuthError(err)
	if aa.Code != "invalid_password" {
		t.Fatalf("code=%s public=%s", aa.Code, aa.Public)
	}
	if strings.Contains(aa.Public, "bad") || strings.Contains(strings.ToLower(aa.Public), "secret") {
		t.Fatalf("leaked: %q", aa.Public)
	}
}

func TestExtractGraphRefreshTokenUsesProxyClient(t *testing.T) {
	// Ensure HTTPClientForProxy is used when ProxyURL set and HTTPClient nil —
	// invalid proxy must fail closed with public network error (no dial).
	_, err := ExtractGraphRefreshToken(context.Background(), "a@b.com", "p", ExtractGraphOptions{
		ClientID: "c",
		ProxyURL: "not-a-url",
	})
	if err == nil {
		t.Fatal("expected proxy error")
	}
	public := PublicAutoAuthMessage(err)
	if public == "" || strings.Contains(public, "not-a-url") {
		t.Fatalf("public=%q", public)
	}
}

func TestClassifyAutoAuthErrorNeverEchoesSecrets(t *testing.T) {
	err := fmt.Errorf("token=supersecret https://login.microsoft.com/x bearer abc.def")
	public := PublicAutoAuthMessage(err)
	if strings.Contains(public, "supersecret") || strings.Contains(public, "https://") || strings.Contains(public, "bearer") {
		t.Fatalf("leaked: %q", public)
	}
	if PublicAutoAuthMessage(nil) != "" {
		t.Fatal("nil")
	}
	aa := ClassifyAutoAuthError(newAutoAuthError("mfa_required", "interactive verification or MFA is required"))
	if aa.Code != "mfa_required" {
		t.Fatalf("%+v", aa)
	}
}

func TestMaskEmail(t *testing.T) {
	if got := maskEmail("alice@outlook.com"); got != "a***@outlook.com" {
		t.Fatalf("got=%s", got)
	}
}
