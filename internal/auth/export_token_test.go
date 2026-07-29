package auth

import (
	"testing"
	"time"
)

func TestExportTokenIssueConsumeOnce(t *testing.T) {
	store := NewExportTokenStore()
	token, expiresAt, err := store.Issue(7, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if token == "" {
		t.Fatal("empty token")
	}
	if !expiresAt.After(time.Now()) {
		t.Fatalf("expiresAt=%v", expiresAt)
	}
	if !store.Consume(token, 7) {
		t.Fatal("first consume should succeed")
	}
	if store.Consume(token, 7) {
		t.Fatal("second consume must fail (one-time)")
	}
}

func TestExportTokenRejectsWrongUserAndExpired(t *testing.T) {
	store := NewExportTokenStore()
	token, _, err := store.Issue(3, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if store.Consume(token, 9) {
		t.Fatal("wrong user must fail")
	}
	// Wrong-user attempt must not burn a still-valid token.
	if !store.Consume(token, 3) {
		t.Fatal("owner should still consume after wrong-user attempt")
	}

	token, _, err = store.Issue(3, 15*time.Millisecond)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(30 * time.Millisecond)
	if store.Consume(token, 3) {
		t.Fatal("expired token must fail")
	}
}
