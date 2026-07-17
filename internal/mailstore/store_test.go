package mailstore

import (
	"path/filepath"
	"testing"
)

func TestStoreEMLAndAttachment(t *testing.T) {
	dir := t.TempDir()
	store, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	key, err := store.StoreEML("msg-1", []byte("From: a@b\r\n\r\nhello"))
	if err != nil {
		t.Fatal(err)
	}
	raw, err := store.Read(key)
	if err != nil || string(raw) != "From: a@b\r\n\r\nhello" {
		t.Fatalf("read eml: %v %q", err, raw)
	}
	attKey, err := store.StoreAttachment("msg-1", 1, "a.txt", []byte("x"))
	if err != nil {
		t.Fatal(err)
	}
	data, err := store.Read(attKey)
	if err != nil || string(data) != "x" {
		t.Fatalf("read att: %v %q", err, data)
	}
	if filepath.Ext(key) != ".eml" {
		t.Fatalf("key %s", key)
	}
}
