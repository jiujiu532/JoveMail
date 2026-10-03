package cdk

import (
	"strings"
	"testing"

	"jovemail/internal/auth"
)

func TestGeneratePrefixAndHash(t *testing.T) {
	restore := auth.SetHashCostForTesting(4)
	t.Cleanup(restore)

	plain, prefix, err := Generate()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(plain, CodePrefix) {
		t.Fatalf("plain missing cdk prefix")
	}
	if strings.HasPrefix(plain, "key-jovemail-") {
		t.Fatalf("plain must not use api key prefix")
	}
	if len(prefix) != PrefixLength {
		t.Fatalf("prefix length = %d, want %d", len(prefix), PrefixLength)
	}
	if !strings.HasPrefix(plain, prefix) {
		t.Fatalf("prefix is not a prefix of the generated code")
	}
	hash, err := auth.HashSecret(plain)
	if err != nil {
		t.Fatal(err)
	}
	if !auth.VerifySecret(hash, plain) {
		t.Fatal("hash did not verify")
	}
	if auth.VerifySecret(hash, prefix) {
		t.Fatal("prefix must not verify as the full secret")
	}
}
