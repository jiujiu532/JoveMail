package mailstore

import (
	"os"
	"path/filepath"
	"testing"
	"time"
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

func TestDeleteIsIdempotentAndRejectsEscape(t *testing.T) {
	dir := t.TempDir()
	store, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	key, err := store.StoreEML("del-1", []byte("raw"))
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Delete(key); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Read(key); !os.IsNotExist(err) {
		t.Fatalf("expected not exist after delete, got %v", err)
	}
	if err := store.Delete(key); err != nil {
		t.Fatalf("second delete should be idempotent: %v", err)
	}
	if err := store.Delete(""); err != nil {
		t.Fatalf("empty key delete: %v", err)
	}
	if err := store.Delete("../escape"); err == nil {
		t.Fatal("expected path escape error")
	}
}

func TestDeleteOrphansKeepsReferencedAndYoungObjects(t *testing.T) {
	dir := t.TempDir()
	store, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	keptKey, err := store.StoreEML("kept", []byte("keep"))
	if err != nil {
		t.Fatal(err)
	}
	orphanKey, err := store.StoreEML("orphan", []byte("drop"))
	if err != nil {
		t.Fatal(err)
	}
	youngKey, err := store.StoreAttachment("young", 1, "y.txt", []byte("y"))
	if err != nil {
		t.Fatal(err)
	}

	// Age orphan and kept files so minAge can apply; leave youngKey recent.
	old := time.Now().Add(-2 * time.Hour)
	for _, key := range []string{keptKey, orphanKey} {
		path, err := store.resolve(key)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, old, old); err != nil {
			t.Fatal(err)
		}
	}

	deleted, err := store.DeleteOrphans(time.Now().UTC(), time.Hour, map[string]struct{}{
		keptKey: {},
	})
	if err != nil {
		t.Fatal(err)
	}
	if deleted != 1 {
		t.Fatalf("deleted = %d, want 1", deleted)
	}
	if _, err := store.Read(keptKey); err != nil {
		t.Fatalf("referenced key was deleted: %v", err)
	}
	if _, err := store.Read(youngKey); err != nil {
		t.Fatalf("young unreferenced key was deleted: %v", err)
	}
	if _, err := store.Read(orphanKey); !os.IsNotExist(err) {
		t.Fatalf("orphan should be gone, got %v", err)
	}
}
