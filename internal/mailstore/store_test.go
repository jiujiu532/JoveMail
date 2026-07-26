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

func TestPruneStaleTempFilesRemovesOldTmp(t *testing.T) {
	dir := t.TempDir()
	store, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	minAge := time.Hour
	tmpPath := filepath.Join(store.Root, "eml", "crash-orphan.eml.tmp")
	if err := os.MkdirAll(filepath.Dir(tmpPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(tmpPath, []byte("half-written"), 0o644); err != nil {
		t.Fatal(err)
	}
	old := now.Add(-2 * time.Hour)
	if err := os.Chtimes(tmpPath, old, old); err != nil {
		t.Fatal(err)
	}

	// Before reclamation: prove the existing GC surfaces cannot see this file.
	objects, err := store.ListObjects()
	if err != nil {
		t.Fatal(err)
	}
	for _, obj := range objects {
		if obj.Key == "eml/crash-orphan.eml.tmp" {
			t.Fatalf("ListObjects should skip .tmp files, found %+v", obj)
		}
	}
	deletedByOrphanGC, err := store.DeleteOrphans(now, minAge, nil)
	if err != nil {
		t.Fatal(err)
	}
	if deletedByOrphanGC != 0 {
		t.Fatalf("DeleteOrphans should not touch .tmp files, deleted = %d", deletedByOrphanGC)
	}
	if _, err := os.Stat(tmpPath); err != nil {
		t.Fatalf("tmp file should still exist before PruneStaleTempFiles: %v", err)
	}

	deleted, err := store.PruneStaleTempFiles(now, minAge)
	if err != nil {
		t.Fatal(err)
	}
	if deleted != 1 {
		t.Fatalf("deleted = %d, want 1", deleted)
	}
	if _, err := os.Stat(tmpPath); !os.IsNotExist(err) {
		t.Fatalf("expected tmp file to be removed, stat err = %v", err)
	}
}

func TestPruneStaleTempFilesKeepsFreshTmp(t *testing.T) {
	dir := t.TempDir()
	store, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	tmpPath := filepath.Join(store.Root, "eml", "in-flight.eml.tmp")
	if err := os.MkdirAll(filepath.Dir(tmpPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(tmpPath, []byte("still writing"), 0o644); err != nil {
		t.Fatal(err)
	}
	fresh := now.Add(-time.Minute)
	if err := os.Chtimes(tmpPath, fresh, fresh); err != nil {
		t.Fatal(err)
	}

	deleted, err := store.PruneStaleTempFiles(now, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if deleted != 0 {
		t.Fatalf("deleted = %d, want 0 for fresh tmp file", deleted)
	}
	if _, err := os.Stat(tmpPath); err != nil {
		t.Fatalf("fresh tmp file should still exist: %v", err)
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
