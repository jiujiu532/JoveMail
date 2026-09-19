package remotesync

import (
	"errors"
	"fmt"
	"strings"
	"testing"
)

func TestPublicErrorMessageSanitizesSecretsAndMapsReauth(t *testing.T) {
	public, status := ClassifyRemoteError(&GraphTokenError{Code: "invalid_grant", Description: "AADSTS70000 token=supersecret https://login.microsoft.com/x"})
	if status != "reauthorization_required" {
		t.Fatalf("status=%s", status)
	}
	if public != "reauthorization required" {
		t.Fatalf("public=%q", public)
	}
	if strings.Contains(public, "supersecret") || strings.Contains(public, "https://") {
		t.Fatalf("leaked provider detail: %q", public)
	}

	public = PublicErrorMessage(fmt.Errorf("dial tcp timeout connecting to https://imap.gmail.com with bearer abc.def.ghi"))
	if strings.Contains(public, "bearer") || strings.Contains(public, "https://") || strings.Contains(public, "abc.def") {
		t.Fatalf("leaked: %q", public)
	}
	if public == "" {
		t.Fatal("empty public message")
	}
	if PublicErrorMessage(nil) != "" {
		t.Fatal("nil should be empty")
	}
	public, status = ClassifyRemoteError(ErrProviderWriteForbidden)
	if public != "provider-side write is not allowed" || status != "error" {
		t.Fatalf("write-forbidden public=%q status=%s", public, status)
	}
	if !isReauthorizationError(errors.New("token revoked by user")) {
		t.Fatal("revoked should reauth")
	}
	if !isReauthorizationError(&GraphTokenError{Code: "AADSTS50076", Description: "due to a configuration change made by your administrator"}) {
		t.Fatal("generic AADSTS code should reauth")
	}
}

func TestPublicErrorTextOfAppliesResidualRules(t *testing.T) {
	long := strings.Repeat("x", 161)
	cases := []struct {
		name string
		in   string
		want string
	}{
		{"empty", "", ""},
		{"whitespace only", "   \n\t ", ""},
		{"url", "GET https://graph.microsoft.com/v1.0 failed", "remote provider request failed"},
		{"http url", "dial tcp http://imap.example.test", "remote provider request failed"},
		{"token", "auth failed token=supersecret", "remote provider request failed"},
		{"token uppercase", "Auth failed TOKEN=abc", "remote provider request failed"},
		{"bearer", "Bearer abc.def.ghi rejected", "remote provider request failed"},
		{"too long", long, "remote provider request failed"},
		{"whitelist passthrough", "imap requires oauth_refresh", "imap requires oauth_refresh"},
		{"whitelist passthrough 2", "secret missing or undecryptable", "secret missing or undecryptable"},
		{"short plain text", "sync failed", "sync failed"},
	}
	for _, tc := range cases {
		if got := PublicErrorTextOf(tc.in); got != tc.want {
			t.Fatalf("%s: PublicErrorTextOf(%q) = %q, want %q", tc.name, tc.in, got, tc.want)
		}
	}
}
