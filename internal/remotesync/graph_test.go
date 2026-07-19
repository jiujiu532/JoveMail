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
