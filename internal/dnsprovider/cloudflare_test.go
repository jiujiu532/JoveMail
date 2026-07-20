package dnsprovider

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestCloudflareListZonesAndDiffApply(t *testing.T) {
	var putPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/zones":
			_, _ = w.Write([]byte(`{"success":true,"result":[{"id":"z1","name":"example.com","status":"active"}]}`))
		case r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/dns_records"):
			_, _ = w.Write([]byte(`{"success":true,"result":[{"id":"rec1","type":"MX","name":"@","content":"old.mail","priority":10,"ttl":300}]}`))
		case r.Method == http.MethodPut:
			putPath = r.URL.Path
			raw, _ := io.ReadAll(r.Body)
			var body map[string]any
			_ = json.Unmarshal(raw, &body)
			if body["content"] != "mail.example.com" {
				t.Fatalf("body %s", string(raw))
			}
			_, _ = w.Write([]byte(`{"success":true,"result":{}}`))
		case r.Method == http.MethodDelete:
			_, _ = w.Write([]byte(`{"success":true,"result":{}}`))
		default:
			t.Fatalf("unexpected %s %s", r.Method, r.URL.Path)
		}
	}))
	defer srv.Close()

	client, err := NewCloudflareFromPlain(EncodeCloudflareToken("tok"))
	if err != nil {
		t.Fatal(err)
	}
	client.BaseURL = srv.URL
	client.HTTPClient = srv.Client()

	zones, err := client.ListZones(context.Background())
	if err != nil || len(zones) != 1 {
		t.Fatalf("zones %v %v", zones, err)
	}

	current, err := client.ListRecords(context.Background(), "z1")
	if err != nil {
		t.Fatal(err)
	}
	desired := JoveMailMXDesired("example.com", "mail.example.com", 10)
	changes := DiffRecords(current, desired, "example.com")
	if len(changes) != 1 || changes[0].Operation != "update" {
		t.Fatalf("changes %+v", changes)
	}
	if err := client.ApplyChanges(context.Background(), "z1", changes); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(putPath, "/dns_records/rec1") {
		t.Fatalf("put path %s", putPath)
	}
}

func TestCloudflareAPIKeyAuthHeader(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Auth-Key") != "key" || r.Header.Get("X-Auth-Email") != "a@b.com" {
			t.Fatalf("headers key=%q email=%q", r.Header.Get("X-Auth-Key"), r.Header.Get("X-Auth-Email"))
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"success":true,"result":[]}`))
	}))
	defer srv.Close()
	client, err := NewCloudflareFromPlain(EncodeCloudflareAPIKey("key", "a@b.com"))
	if err != nil {
		t.Fatal(err)
	}
	client.BaseURL = srv.URL
	client.HTTPClient = srv.Client()
	if _, err := client.ListZones(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestSpaceshipListAndApplyChanges(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-API-Key") != "k" || r.Header.Get("X-API-Secret") != "s" {
			t.Fatalf("creds")
		}
		switch {
		case strings.Contains(r.URL.Path, "/v1/domains"):
			_, _ = w.Write([]byte(`{"items":[{"name":"example.com","status":"active"}]}`))
		case r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/v1/dns/records/"):
			_, _ = w.Write([]byte(`{"items":[]}`))
		case r.Method == http.MethodPut:
			_, _ = w.Write([]byte(`{}`))
		default:
			t.Fatalf("path %s", r.URL.Path)
		}
	}))
	defer srv.Close()
	client, err := NewSpaceshipFromPlain(EncodeSpaceship("k", "s"))
	if err != nil {
		t.Fatal(err)
	}
	client.BaseURL = srv.URL
	client.HTTPClient = srv.Client()
	zones, err := client.ListZones(context.Background())
	if err != nil || len(zones) != 1 {
		t.Fatalf("%v %v", zones, err)
	}
	desired := JoveMailMXDesired("example.com", "mail.example.com", 10)
	changes := DiffRecords(nil, desired, "example.com")
	if err := client.ApplyChanges(context.Background(), "example.com", changes); err != nil {
		t.Fatal(err)
	}
}

func TestDiffRecordsDelete(t *testing.T) {
	current := []Record{{Type: "MX", Name: "@", Content: "old.mail", Priority: 10}}
	desired := []Record{}
	// Deletes require explicit AllowDeletes; default DiffRecords is upsert-only.
	if changes := DiffRecords(current, desired, "example.com"); len(changes) != 0 {
		t.Fatalf("default must not delete: %+v", changes)
	}
	changes := DiffRecordsWithOptions(current, desired, "example.com", DiffOptions{AllowDeletes: true})
	if len(changes) != 1 || changes[0].Operation != "delete" {
		t.Fatalf("%+v", changes)
	}
}
