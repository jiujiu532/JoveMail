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
