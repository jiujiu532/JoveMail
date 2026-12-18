package cli

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestMailClearPinsConfirmedMailbox(t *testing.T) {
	requests := make(chan string, 8)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests <- r.Method + " " + r.URL.RequestURI()
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"success":true,"data":{"cleared":true}}`)
	}))
	defer server.Close()
	run := func(args ...string) int {
		var stdout, stderr bytes.Buffer
		flags := []string{"--base-url", server.URL, "--api-key", t.Name(), "mail", "clear", "mail@example.test"}
		return Execute(context.Background(), append(flags, args...), Runner{Stdout: &stdout, Stderr: &stderr, ConfigPath: defaultConfigPathFromDir(t.TempDir()), HTTPClient: server.Client()})
	}
	for _, args := range [][]string{{"--mailbox-id", "42"}, {"--yes", "--mailbox-id", "-1"}, {"--yes", "--mailbox-id", "bad"}, {"--yes", "--mailbox-id", "9223372036854775808"}, {"--yes", "--mailbox-id=0", "--mailbox-id=2"}, {"--yes", "--mailbox-id=1", "--mailbox-id=2"}} {
		if run(args...) == ExitOK || len(requests) > 0 {
			t.Fatalf("unsafe clear: %v", args)
		}
	}
	for _, tc := range []struct {
		args   []string
		suffix string
	}{
		{[]string{"--mailbox-id", "42", "--yes"}, "&mailbox_id=42"},
		{[]string{"--yes", "--mailbox-id=0"}, "&mailbox_id=0"},
		{[]string{"--yes"}, ""},
	} {
		if rc := run(tc.args...); rc != ExitOK || len(requests) != 1 {
			t.Fatalf("clear exit=%d requests=%d", rc, len(requests))
		}
		if got := <-requests; got != "DELETE /api/emails/clear?email=mail%40example.test"+tc.suffix {
			t.Fatalf("unexpected clear: %s", got)
		}
	}
}
