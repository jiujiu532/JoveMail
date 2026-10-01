package publicmail

import (
	"errors"
	"net/http"
	"strings"
	"testing"
)

func TestPublicErrorStablePhrases(t *testing.T) {
	cases := []struct {
		err  error
		want string
	}{
		{nil, ""},
		{ErrCredentialRejected, "source credential rejected"},
		{ErrCaptchaRequired, "captcha required"},
		{ErrSourceBusy, "source busy"},
		{ErrUnsupportedSource, "source is not supported"},
		{ErrSourceRequestFailed, "source request failed"},
		{errors.New("dial tcp 10.0.0.1:443: secret=supersecret https://evil.test"), "source request failed"},
	}
	for _, tc := range cases {
		got := PublicError(tc.err)
		if got != tc.want {
			t.Fatalf("PublicError(%v)=%q want %q", tc.err, got, tc.want)
		}
		if tc.err != nil {
			for _, needle := range []string{"supersecret", "https://", "10.0.0.1"} {
				if strings.Contains(got, needle) {
					t.Fatalf("leaked provider detail: %q", got)
				}
			}
		}
	}
}

func TestClassifyHTTPStatus(t *testing.T) {
	if err := classifyHTTPStatus(http.StatusPaymentRequired, []byte(`quota`)); !errors.Is(err, ErrCredentialRejected) {
		t.Fatalf("402: %v", err)
	}
	if err := classifyHTTPStatus(http.StatusUnauthorized, nil); !errors.Is(err, ErrCredentialRejected) {
		t.Fatalf("401: %v", err)
	}
	if err := classifyHTTPStatus(http.StatusForbidden, []byte(`{"error":"captcha_required"}`)); !errors.Is(err, ErrCaptchaRequired) {
		t.Fatalf("captcha: %v", err)
	}
	if err := classifyHTTPStatus(http.StatusInternalServerError, nil); !errors.Is(err, ErrSourceBusy) {
		t.Fatalf("500: %v", err)
	}
}

func TestAdapterForUnknown(t *testing.T) {
	if _, err := AdapterFor("duckmail"); !errors.Is(err, ErrUnsupportedSource) {
		t.Fatalf("duckmail: %v", err)
	}
	if _, err := AdapterFor("cloudflare"); !errors.Is(err, ErrUnsupportedSource) {
		t.Fatalf("cloudflare: %v", err)
	}
	if _, err := AdapterFor(""); !errors.Is(err, ErrUnsupportedSource) {
		t.Fatalf("empty: %v", err)
	}
	for _, id := range []string{SourceGPTMail, SourceYYDS, SourceMailTM, SourceGuerrilla, SourceTempMailLol} {
		ad, err := AdapterFor(id)
		if err != nil || ad == nil {
			t.Fatalf("%s: %v", id, err)
		}
	}
}
