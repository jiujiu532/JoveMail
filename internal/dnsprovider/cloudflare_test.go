package dnsprovider

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestCloudflareApplyMXRecord(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			t.Fatalf("method %s", r.Method)
		}
		if r.Header.Get("Authorization") != "Bearer tok" {
			t.Fatalf("auth %q", r.Header.Get("Authorization"))
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"success":true}`))
	}))
	defer srv.Close()

	client := &CloudflareClient{Token: "tok", BaseURL: srv.URL, HTTPClient: srv.Client()}
	if err := client.ApplyMXRecord(context.Background(), "zone1", "@", "mail.example.com", 10); err != nil {
		t.Fatal(err)
	}
}

func TestSpaceshipApplyRecord(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-API-Key") != "k" {
			t.Fatalf("key")
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()
	client := &SpaceshipClient{APIKey: "k", APISecret: "s", BaseURL: srv.URL, HTTPClient: srv.Client()}
	if err := client.ApplyRecord(context.Background(), "example.com", "MX", "@", "mail.example.com"); err != nil {
		t.Fatal(err)
	}
}
