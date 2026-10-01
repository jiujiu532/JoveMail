package publicmail

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

const (
	fixtureSiteKey = "test-key"
	fixtureYYDSKey = "AC-test"
	fixtureLolKey  = "tempmail.test.fixture"
	fixtureUserKey = "user-secret-must-not-be-sent"
)

func TestGPTMailCreateFetch(t *testing.T) {
	var mu sync.Mutex
	cleared := []string{}
	creates := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-API-Key") != fixtureSiteKey {
			t.Errorf("gptmail key=%q", r.Header.Get("X-API-Key"))
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/generate-email":
			creates++
			writeJSON(w, map[string]any{"success": true, "data": map[string]any{"email": "box@gptmail.test"}})
		case r.Method == http.MethodGet && r.URL.Path == "/api/emails":
			if r.URL.Query().Get("email") != "box@gptmail.test" {
				t.Errorf("email query=%q", r.URL.Query().Get("email"))
			}
			writeJSON(w, map[string]any{
				"success": true,
				"data": map[string]any{
					"emails": []any{
						map[string]any{
							"id":           "m1",
							"from_address": "noreply@example.test",
							"subject":      "code",
							"text_content": "hello 123456",
							"html_content": "<p>hello</p>",
						},
					},
				},
			})
		case r.Method == http.MethodDelete && r.URL.Path == "/api/emails/clear":
			mu.Lock()
			cleared = append(cleared, r.URL.Query().Get("email"))
			mu.Unlock()
			writeJSON(w, map[string]any{"success": true})
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	ad, err := AdapterForWithOptions(SourceGPTMail, AdapterOptions{BaseURL: srv.URL, HTTPClient: srv.Client()})
	if err != nil {
		t.Fatal(err)
	}
	boxes, err := ad.Create(context.Background(), siteCred(), 1)
	if err != nil || len(boxes) != 1 || boxes[0].Address != "box@gptmail.test" {
		t.Fatalf("create %+v %v", boxes, err)
	}
	msgs, err := ad.Fetch(context.Background(), boxes[0], siteCred())
	if err != nil || len(msgs) != 1 {
		t.Fatalf("fetch %+v %v", msgs, err)
	}
	if msgs[0].ProviderKey != "m1" || msgs[0].From != "noreply@example.test" || msgs[0].Subject != "code" {
		t.Fatalf("msg %+v", msgs[0])
	}
	if creates != 1 {
		t.Fatalf("creates=%d", creates)
	}
	_ = cleared
}

func TestYYDSCreateFetch(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-API-Key") != fixtureYYDSKey && r.Header.Get("Authorization") == "" {
			t.Errorf("yyds auth missing key=%q auth=%q", r.Header.Get("X-API-Key"), r.Header.Get("Authorization"))
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/accounts":
			writeJSON(w, map[string]any{
				"success": true,
				"data": map[string]any{
					"id":        "inbox-1",
					"address":   "box@yyds.test",
					"tempToken": "yyds-temp-token",
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/messages":
			if r.Header.Get("Authorization") != "Bearer yyds-temp-token" {
				t.Errorf("fetch auth=%q", r.Header.Get("Authorization"))
			}
			writeJSON(w, map[string]any{
				"success": true,
				"data": map[string]any{
					"messages": []any{
						map[string]any{"id": "msg-1", "from": "a@b.test", "subject": "otp", "text": "42"},
					},
				},
			})
		case r.Method == http.MethodDelete && r.URL.Path == "/accounts/inbox-1":
			writeJSON(w, map[string]any{"success": true})
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	ad, err := AdapterForWithOptions(SourceYYDS, AdapterOptions{BaseURL: srv.URL, HTTPClient: srv.Client()})
	if err != nil {
		t.Fatal(err)
	}
	boxes, err := ad.Create(context.Background(), Credential{Origin: OriginSite, Secret: fixtureYYDSKey, UserSecret: fixtureUserKey}, 1)
	if err != nil || len(boxes) != 1 {
		t.Fatalf("create %+v %v", boxes, err)
	}
	if boxes[0].Address != "box@yyds.test" || boxes[0].Secret != "yyds-temp-token" {
		t.Fatalf("box %+v", boxes[0])
	}
	if metaValue(boxes[0].MetaJSON, "id") != "inbox-1" {
		t.Fatalf("meta %s", boxes[0].MetaJSON)
	}
	msgs, err := ad.Fetch(context.Background(), boxes[0], Credential{Origin: OriginSite, Secret: fixtureYYDSKey})
	if err != nil || len(msgs) != 1 || msgs[0].ProviderKey != "msg-1" {
		t.Fatalf("fetch %+v %v", msgs, err)
	}
}

func TestMailTMCreateFetch(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/domains":
			writeJSON(w, map[string]any{
				"hydra:member": []any{
					map[string]any{"id": "d1", "domain": "mail.tm", "isActive": true},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/accounts":
			var body map[string]string
			_ = json.NewDecoder(r.Body).Decode(&body)
			if !strings.HasSuffix(body["address"], "@mail.tm") || body["password"] == "" {
				t.Errorf("account body %+v", body)
			}
			w.WriteHeader(http.StatusCreated)
			writeJSON(w, map[string]any{"id": "acc-1", "address": body["address"]})
		case r.Method == http.MethodPost && r.URL.Path == "/token":
			writeJSON(w, map[string]any{"token": "hydra-jwt"})
		case r.Method == http.MethodGet && r.URL.Path == "/messages":
			if r.Header.Get("Authorization") != "Bearer hydra-jwt" {
				t.Errorf("list auth=%q", r.Header.Get("Authorization"))
			}
			writeJSON(w, map[string]any{
				"hydra:member": []any{
					map[string]any{
						"id":      "hm1",
						"from":    map[string]any{"address": "bot@example.test"},
						"subject": "welcome",
						"intro":   "hi",
					},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/messages/hm1":
			writeJSON(w, map[string]any{
				"id":      "hm1",
				"from":    map[string]any{"address": "bot@example.test"},
				"subject": "welcome",
				"text":    "full body",
				"html":    []any{"<p>full</p>"},
			})
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	ad, err := AdapterForWithOptions(SourceMailTM, AdapterOptions{BaseURL: srv.URL, HTTPClient: srv.Client()})
	if err != nil {
		t.Fatal(err)
	}
	boxes, err := ad.Create(context.Background(), Credential{Origin: OriginNone}, 1)
	if err != nil || len(boxes) != 1 {
		t.Fatalf("create %+v %v", boxes, err)
	}
	if !strings.HasSuffix(boxes[0].Address, "@mail.tm") || boxes[0].Secret == "" {
		t.Fatalf("box %+v", boxes[0])
	}
	msgs, err := ad.Fetch(context.Background(), boxes[0], Credential{Origin: OriginNone})
	if err != nil || len(msgs) != 1 {
		t.Fatalf("fetch %+v %v", msgs, err)
	}
	if msgs[0].From != "bot@example.test" || msgs[0].Text != "full body" || msgs[0].HTML != "<p>full</p>" {
		t.Fatalf("msg %+v", msgs[0])
	}
}

func TestGuerrillaCreateFetch(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("ip") == "" || r.URL.Query().Get("agent") == "" {
			t.Errorf("missing ip/agent %s", r.URL.RawQuery)
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Query().Get("f") {
		case "get_email_address":
			writeJSON(w, map[string]any{"email_addr": "user@guerrillamail.com", "sid_token": "sid-test"})
		case "check_email":
			if r.URL.Query().Get("sid_token") != "sid-test" {
				t.Errorf("sid=%q", r.URL.Query().Get("sid_token"))
			}
			writeJSON(w, map[string]any{
				"list": []any{
					map[string]any{"mail_id": "9", "mail_from": "a@b.test", "mail_subject": "hi"},
				},
			})
		case "fetch_email":
			writeJSON(w, map[string]any{
				"mail_id":      "9",
				"mail_from":    "a@b.test",
				"mail_subject": "hi",
				"mail_body":    "<b>body</b>",
			})
		default:
			t.Errorf("unexpected f=%s", r.URL.Query().Get("f"))
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	ad, err := AdapterForWithOptions(SourceGuerrilla, AdapterOptions{BaseURL: srv.URL, HTTPClient: srv.Client()})
	if err != nil {
		t.Fatal(err)
	}
	boxes, err := ad.Create(context.Background(), Credential{Origin: OriginNone}, 1)
	if err != nil || len(boxes) != 1 || boxes[0].Secret != "sid-test" {
		t.Fatalf("create %+v %v", boxes, err)
	}
	msgs, err := ad.Fetch(context.Background(), boxes[0], Credential{Origin: OriginNone})
	if err != nil || len(msgs) != 1 || msgs[0].ProviderKey != "9" {
		t.Fatalf("fetch %+v %v", msgs, err)
	}
	if msgs[0].HTML != "<b>body</b>" && msgs[0].Text != "<b>body</b>" {
		t.Fatalf("body %+v", msgs[0])
	}
}

func TestTempMailLolCreateFetch(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+fixtureLolKey {
			t.Errorf("auth=%q", r.Header.Get("Authorization"))
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v3/inboxes":
			writeJSON(w, map[string]any{"address": "box@tempmail.test", "token": "inbox-token"})
		case r.Method == http.MethodGet && r.URL.Path == "/v3/inboxes/inbox-token/emails":
			writeJSON(w, map[string]any{
				"emails": []any{
					map[string]any{"id": "e1", "from": "z@example.test", "subject": "s", "text": "t", "html": "<p>h</p>"},
				},
			})
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	ad, err := AdapterForWithOptions(SourceTempMailLol, AdapterOptions{BaseURL: srv.URL, HTTPClient: srv.Client()})
	if err != nil {
		t.Fatal(err)
	}
	boxes, err := ad.Create(context.Background(), Credential{Origin: OriginSite, Secret: fixtureLolKey, UserSecret: fixtureUserKey}, 1)
	if err != nil || len(boxes) != 1 || boxes[0].Secret != "inbox-token" {
		t.Fatalf("create %+v %v", boxes, err)
	}
	msgs, err := ad.Fetch(context.Background(), boxes[0], Credential{Origin: OriginSite, Secret: fixtureLolKey})
	if err != nil || len(msgs) != 1 || msgs[0].ProviderKey != "e1" {
		t.Fatalf("fetch %+v %v", msgs, err)
	}
}

func TestCreateAllOrNothingCompensates(t *testing.T) {
	t.Run("gptmail", func(t *testing.T) {
		var mu sync.Mutex
		creates, deletes := 0, []string{}
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodPost && r.URL.Path == "/api/generate-email":
				mu.Lock()
				creates++
				n := creates
				mu.Unlock()
				if n == 1 {
					writeJSON(w, map[string]any{"success": true, "data": map[string]any{"email": "one@gptmail.test"}})
					return
				}
				w.WriteHeader(http.StatusInternalServerError)
				writeJSON(w, map[string]any{"error": "busy"})
			case r.Method == http.MethodDelete && r.URL.Path == "/api/emails/clear":
				mu.Lock()
				deletes = append(deletes, r.URL.Query().Get("email"))
				mu.Unlock()
				writeJSON(w, map[string]any{"success": true})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()
		ad, _ := AdapterForWithOptions(SourceGPTMail, AdapterOptions{BaseURL: srv.URL, HTTPClient: srv.Client()})
		boxes, err := ad.Create(context.Background(), siteCred(), 2)
		if !errors.Is(err, ErrSourceBusy) {
			t.Fatalf("err=%v", err)
		}
		if len(boxes) != 0 {
			t.Fatalf("leftover %+v", boxes)
		}
		if len(deletes) != 1 || deletes[0] != "one@gptmail.test" {
			t.Fatalf("deletes %+v", deletes)
		}
	})

	t.Run("yyds", func(t *testing.T) {
		var mu sync.Mutex
		creates, deletes := 0, []string{}
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodPost && r.URL.Path == "/accounts":
				mu.Lock()
				creates++
				n := creates
				mu.Unlock()
				if n == 1 {
					writeJSON(w, map[string]any{"data": map[string]any{"id": "id-1", "address": "one@yyds.test", "tempToken": "tok-1"}})
					return
				}
				w.WriteHeader(http.StatusBadGateway)
				io.WriteString(w, `{"error":"busy"}`)
			case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/accounts/"):
				mu.Lock()
				deletes = append(deletes, strings.TrimPrefix(r.URL.Path, "/accounts/"))
				mu.Unlock()
				writeJSON(w, map[string]any{"success": true})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()
		ad, _ := AdapterForWithOptions(SourceYYDS, AdapterOptions{BaseURL: srv.URL, HTTPClient: srv.Client()})
		boxes, err := ad.Create(context.Background(), Credential{Origin: OriginSite, Secret: fixtureYYDSKey}, 2)
		if !errors.Is(err, ErrSourceBusy) {
			t.Fatalf("err=%v", err)
		}
		if len(boxes) != 0 {
			t.Fatalf("leftover %+v", boxes)
		}
		if len(deletes) != 1 || deletes[0] != "id-1" {
			t.Fatalf("deletes %+v", deletes)
		}
	})

	t.Run("mailtm", func(t *testing.T) {
		var mu sync.Mutex
		creates, deletes := 0, []string{}
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.URL.Path == "/domains":
				writeJSON(w, map[string]any{"hydra:member": []any{map[string]any{"domain": "mail.tm", "isActive": true}}})
			case r.Method == http.MethodPost && r.URL.Path == "/accounts":
				mu.Lock()
				creates++
				n := creates
				mu.Unlock()
				if n == 1 {
					w.WriteHeader(http.StatusCreated)
					writeJSON(w, map[string]any{"id": "acc-ok", "address": "one@mail.tm"})
					return
				}
				w.WriteHeader(http.StatusInternalServerError)
				io.WriteString(w, `{"error":"busy"}`)
			case r.Method == http.MethodPost && r.URL.Path == "/token":
				writeJSON(w, map[string]any{"token": "hydra-jwt"})
			case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/accounts/"):
				mu.Lock()
				deletes = append(deletes, strings.TrimPrefix(r.URL.Path, "/accounts/"))
				mu.Unlock()
				w.WriteHeader(http.StatusNoContent)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()
		ad, _ := AdapterForWithOptions(SourceMailTM, AdapterOptions{BaseURL: srv.URL, HTTPClient: srv.Client()})
		boxes, err := ad.Create(context.Background(), Credential{Origin: OriginNone}, 2)
		if !errors.Is(err, ErrSourceBusy) {
			t.Fatalf("err=%v", err)
		}
		if len(boxes) != 0 {
			t.Fatalf("leftover %+v", boxes)
		}
		if len(deletes) != 1 || deletes[0] != "acc-ok" {
			t.Fatalf("deletes %+v", deletes)
		}
	})

	t.Run("guerrilla", func(t *testing.T) {
		var mu sync.Mutex
		creates, forgets := 0, 0
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Query().Get("f") {
			case "get_email_address":
				mu.Lock()
				creates++
				n := creates
				mu.Unlock()
				if n == 1 {
					writeJSON(w, map[string]any{"email_addr": "one@guerrillamail.com", "sid_token": "sid-1"})
					return
				}
				w.WriteHeader(http.StatusInternalServerError)
				io.WriteString(w, `{"error":"busy"}`)
			case "forget_me":
				mu.Lock()
				forgets++
				mu.Unlock()
				if r.URL.Query().Get("sid_token") != "sid-1" {
					t.Errorf("forget sid=%q", r.URL.Query().Get("sid_token"))
				}
				writeJSON(w, map[string]any{"success": true})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()
		ad, _ := AdapterForWithOptions(SourceGuerrilla, AdapterOptions{BaseURL: srv.URL, HTTPClient: srv.Client()})
		boxes, err := ad.Create(context.Background(), Credential{Origin: OriginNone}, 2)
		if !errors.Is(err, ErrSourceBusy) {
			t.Fatalf("err=%v", err)
		}
		if len(boxes) != 0 {
			t.Fatalf("leftover %+v", boxes)
		}
		if forgets != 1 {
			t.Fatalf("forgets=%d", forgets)
		}
	})

	t.Run("tempmaillol", func(t *testing.T) {
		var mu sync.Mutex
		creates, deletes := 0, []string{}
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodPost && r.URL.Path == "/v3/inboxes":
				mu.Lock()
				creates++
				n := creates
				mu.Unlock()
				if n == 1 {
					writeJSON(w, map[string]any{"address": "one@tempmail.test", "token": "tok-1"})
					return
				}
				w.WriteHeader(http.StatusInternalServerError)
				io.WriteString(w, `{"error":"busy"}`)
			case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/v3/inboxes/"):
				mu.Lock()
				deletes = append(deletes, strings.TrimPrefix(r.URL.Path, "/v3/inboxes/"))
				mu.Unlock()
				w.WriteHeader(http.StatusNoContent)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()
		ad, _ := AdapterForWithOptions(SourceTempMailLol, AdapterOptions{BaseURL: srv.URL, HTTPClient: srv.Client()})
		boxes, err := ad.Create(context.Background(), Credential{Origin: OriginSite, Secret: fixtureLolKey}, 2)
		if !errors.Is(err, ErrSourceBusy) {
			t.Fatalf("err=%v", err)
		}
		if len(boxes) != 0 {
			t.Fatalf("leftover %+v", boxes)
		}
		if len(deletes) != 1 || deletes[0] != "tok-1" {
			t.Fatalf("deletes %+v", deletes)
		}
	})
}

func TestSiteCredentialRejectedDoesNotUseUserSecret(t *testing.T) {
	t.Run("gptmail-402", func(t *testing.T) {
		var keys []string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			keys = append(keys, r.Header.Get("X-API-Key"))
			w.WriteHeader(http.StatusPaymentRequired)
			io.WriteString(w, `{"error":"quota"}`)
		}))
		defer srv.Close()
		ad, _ := AdapterForWithOptions(SourceGPTMail, AdapterOptions{BaseURL: srv.URL, HTTPClient: srv.Client()})
		boxes, err := ad.Create(context.Background(), Credential{Origin: OriginSite, Secret: fixtureSiteKey, UserSecret: fixtureUserKey}, 1)
		if !errors.Is(err, ErrCredentialRejected) {
			t.Fatalf("err=%v", err)
		}
		if len(boxes) != 0 {
			t.Fatalf("leftover %+v", boxes)
		}
		if len(keys) != 1 || keys[0] != fixtureSiteKey {
			t.Fatalf("keys %+v", keys)
		}
		for _, k := range keys {
			if k == fixtureUserKey {
				t.Fatal("user secret leaked onto wire")
			}
		}
	})

	t.Run("yyds-401", func(t *testing.T) {
		var keys []string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			keys = append(keys, r.Header.Get("X-API-Key"))
			if auth := r.Header.Get("Authorization"); strings.Contains(auth, fixtureUserKey) {
				t.Errorf("user secret in Authorization %q", auth)
			}
			w.WriteHeader(http.StatusUnauthorized)
			io.WriteString(w, `{"error":"invalid_key"}`)
		}))
		defer srv.Close()
		ad, _ := AdapterForWithOptions(SourceYYDS, AdapterOptions{BaseURL: srv.URL, HTTPClient: srv.Client()})
		boxes, err := ad.Create(context.Background(), Credential{Origin: OriginSite, Secret: fixtureYYDSKey, UserSecret: fixtureUserKey}, 1)
		if !errors.Is(err, ErrCredentialRejected) {
			t.Fatalf("err=%v", err)
		}
		if len(boxes) != 0 {
			t.Fatalf("leftover %+v", boxes)
		}
		if len(keys) != 1 || keys[0] != fixtureYYDSKey {
			t.Fatalf("keys %+v", keys)
		}
	})

	t.Run("tempmaillol-401", func(t *testing.T) {
		var auths []string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			auths = append(auths, r.Header.Get("Authorization"))
			w.WriteHeader(http.StatusUnauthorized)
			io.WriteString(w, `{"error":"invalid"}`)
		}))
		defer srv.Close()
		ad, _ := AdapterForWithOptions(SourceTempMailLol, AdapterOptions{BaseURL: srv.URL, HTTPClient: srv.Client()})
		boxes, err := ad.Create(context.Background(), Credential{Origin: OriginSite, Secret: fixtureLolKey, UserSecret: fixtureUserKey}, 1)
		if !errors.Is(err, ErrCredentialRejected) {
			t.Fatalf("err=%v", err)
		}
		if len(boxes) != 0 {
			t.Fatalf("leftover %+v", boxes)
		}
		if len(auths) != 1 || auths[0] != "Bearer "+fixtureLolKey {
			t.Fatalf("auths %+v", auths)
		}
		for _, a := range auths {
			if strings.Contains(a, fixtureUserKey) {
				t.Fatal("user secret leaked onto wire")
			}
		}
	})
}

func TestTempMailLolCaptchaIsConfigError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		io.WriteString(w, `{"error":"captcha_required"}`)
	}))
	defer srv.Close()
	ad, _ := AdapterForWithOptions(SourceTempMailLol, AdapterOptions{BaseURL: srv.URL, HTTPClient: srv.Client()})
	boxes, err := ad.Create(context.Background(), Credential{Origin: OriginSite, Secret: fixtureLolKey, UserSecret: fixtureUserKey}, 1)
	if !errors.Is(err, ErrCaptchaRequired) {
		t.Fatalf("err=%v", err)
	}
	if len(boxes) != 0 {
		t.Fatalf("leftover %+v", boxes)
	}
}

func siteCred() Credential {
	return Credential{Origin: OriginSite, Secret: fixtureSiteKey, UserSecret: fixtureUserKey}
}

func writeJSON(w http.ResponseWriter, v any) {
	_ = json.NewEncoder(w).Encode(v)
}
