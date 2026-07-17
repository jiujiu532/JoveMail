package secret

import "testing"

func TestSealOpenRoundTrip(t *testing.T) {
	c, err := New("test-secret-key-at-least-16")
	if err != nil {
		t.Fatal(err)
	}
	sealed, err := c.Seal("refresh-token-xyz")
	if err != nil {
		t.Fatal(err)
	}
	if sealed == "refresh-token-xyz" || sealed[:3] != "v1:" {
		t.Fatalf("sealed = %q", sealed)
	}
	plain, err := c.Open(sealed)
	if err != nil || plain != "refresh-token-xyz" {
		t.Fatalf("open = %q %v", plain, err)
	}
}

func TestOpenLegacyEncPrefix(t *testing.T) {
	c, err := New("test-secret-key-at-least-16")
	if err != nil {
		t.Fatal(err)
	}
	plain, err := c.Open("enc:legacy-secret")
	if err != nil || plain != "legacy-secret" {
		t.Fatalf("%q %v", plain, err)
	}
}
