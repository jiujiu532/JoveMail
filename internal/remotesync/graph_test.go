package remotesync

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestGraphRefreshPreservesInvalidGrantCode(t *testing.T) {
	// Given: a token endpoint that returns an invalid_grant code without matching prose.
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusBadRequest)
		_, _ = writer.Write([]byte(`{"error":"invalid_grant","error_description":"credential changed"}`))
	}))
	defer server.Close()

	// When: refresh fails.
	_, err := (&GraphClient{HTTPClient: server.Client(), TokenURL: server.URL}).RefreshAccessToken(context.Background(), "client", "refresh", "scope")

	// Then: classification uses the OAuth code, not the description.
	if err == nil || !isReauthorizationError(err) {
		t.Fatalf("error = %v", err)
	}
}


func TestGraphDefaultScopeIsReadWrite(t *testing.T) {
	if DefaultGraphScope != "https://graph.microsoft.com/Mail.ReadWrite offline_access" {
		t.Fatalf("DefaultGraphScope=%q", DefaultGraphScope)
	}
	var gotScope string
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		_ = request.ParseForm()
		gotScope = request.Form.Get("scope")
		writer.WriteHeader(http.StatusOK)
		_, _ = writer.Write([]byte(`{"access_token":"a","refresh_token":"r"}`))
	}))
	defer server.Close()
	_, err := (&GraphClient{HTTPClient: server.Client(), TokenURL: server.URL}).RefreshAccessToken(context.Background(), "client", "refresh", "")
	if err != nil {
		t.Fatal(err)
	}
	if gotScope != DefaultGraphScope {
		t.Fatalf("scope=%q", gotScope)
	}
}

func TestGraphDeleteMessageTreatsNotFoundAsSuccess(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodDelete {
			t.Fatalf("method=%s", request.Method)
		}
		writer.WriteHeader(http.StatusNotFound)
		_, _ = writer.Write([]byte(`{"error":{"code":"ErrorItemNotFound"}}`))
	}))
	defer server.Close()
	client := &GraphClient{HTTPClient: server.Client()}
	// Point Graph host via custom transport by rewriting URL is hard; call DeleteMessage against real host would fail.
	// Use a thin wrapper: exercise DeleteMessage HTTP path with a custom client that always hits our server.
	// Replace client() by injecting HTTPClient and temporarily patching endpoint through a reverse proxy style:
	// Instead, unit-test GraphAPIError classification and a direct client against rewritten transport.
	transport := roundTripFunc(func(request *http.Request) (*http.Response, error) {
		request.URL.Scheme = "http"
		request.URL.Host = server.Listener.Addr().String()
		return http.DefaultTransport.RoundTrip(request)
	})
	client.HTTPClient = &http.Client{Transport: transport}
	if err := client.DeleteMessage(context.Background(), "token", "mid"); err != nil {
		t.Fatalf("delete: %v", err)
	}
}

func TestGraphDeleteMessageForbiddenIsGraphAPIError(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusForbidden)
		_, _ = writer.Write([]byte(`{"error":{"code":"ErrorAccessDenied"}}`))
	}))
	defer server.Close()
	transport := roundTripFunc(func(request *http.Request) (*http.Response, error) {
		request.URL.Scheme = "http"
		request.URL.Host = server.Listener.Addr().String()
		return http.DefaultTransport.RoundTrip(request)
	})
	client := &GraphClient{HTTPClient: &http.Client{Transport: transport}}
	err := client.DeleteMessage(context.Background(), "token", "mid")
	if err == nil {
		t.Fatal("expected error")
	}
	public, status := ClassifyRemoteError(err)
	if status != "reauthorization_required" || public != "reauthorization required for write access" {
		t.Fatalf("public=%q status=%q err=%v", public, status, err)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(request *http.Request) (*http.Response, error) {
	return f(request)
}

func TestParseGraphProviderMessageID(t *testing.T) {
	id, ok := parseGraphProviderMessageID("graph:9:AAMkAGI", 9)
	if !ok || id != "AAMkAGI" {
		t.Fatalf("id=%q ok=%v", id, ok)
	}
	id, ok = parseGraphProviderMessageID("AAMkBare", 1)
	if !ok || id != "AAMkBare" {
		t.Fatalf("bare id=%q ok=%v", id, ok)
	}
	if _, ok := parseGraphProviderMessageID("imap:1:d:s", 1); ok {
		t.Fatal("imap key should not parse as graph")
	}
}
