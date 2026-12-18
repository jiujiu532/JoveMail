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

func TestStoreAttachmentDoesNotOverwriteTmpNamedNeighbor(t *testing.T) {
	store, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	// 逆序写入，旧版的临时路径会与前一个正式文件重名。
	names := []string{"report.tmp.tmp", "report.tmp", "report"}
	for _, name := range names {
		if _, err := store.StoreAttachment("msg", 1, name, []byte(name)); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range names {
		data, err := store.Read("attachments/msg/001-" + name)
		if err != nil || string(data) != name {
			t.Errorf("read %s after adjacent write: %q, %v", name, data, err)
		}
	}
}

func TestFailedPublishOnlyRemovesOwnTemp(t *testing.T) {
	store, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	key, err := store.StoreAttachment("msg", 1, "report.tmp", []byte("keep"))
	if err != nil {
		t.Fatal(err)
	}
	// 用目录占住正式路径，强制同目录改名失败。
	dir := filepath.Join(store.Root, "attachments", "msg")
	if err := os.Mkdir(filepath.Join(dir, "001-report"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := store.StoreAttachment("msg", 1, "report", []byte("new")); err == nil {
		t.Fatal("expected rename to fail")
	}
	if data, err := store.Read(key); err != nil || string(data) != "keep" {
		t.Fatalf("neighbor changed after failed publish: %q, %v", data, err)
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 2 {
		t.Fatalf("unexpected files after failed publish: %v, %v", entries, err)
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

func TestPruneStaleTempFilesKeepsPublishedAttachments(t *testing.T) {
	store, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	want := map[string]string{}
	for i, name := range []string{"report.tmp", "report.tmp.tmp", "report.txt", "report.tmp"} {
		data := []byte{0, byte(i), 0xff}
		key, err := store.StoreAttachment("msg", i+1, name, data)
		if err != nil {
			t.Fatal(err)
		}
		want[key] = SHA256Hex(data)
		if i < 3 {
			old := now.Add(-2 * time.Hour)
			if err := os.Chtimes(filepath.Join(store.Root, key), old, old); err != nil {
				t.Fatal(err)
			}
		}
	}
	objects, err := store.ListObjects()
	if err != nil || len(objects) != 4 || len(want) != 4 {
		t.Errorf("expected four distinct published attachments, got %v, %v", objects, err)
	}
	if n, err := store.PruneStaleTempFiles(now, time.Hour); err != nil || n != 0 {
		t.Errorf("pruned %d published attachments, err = %v", n, err)
	}
	for key, sum := range want {
		data, err := store.Read(key)
		if err != nil || SHA256Hex(data) != sum {
			t.Errorf("attachment %s missing or changed: %v", key, err)
		}
	}
}

func writeInterruptedTemp(t *testing.T, dir string, modified time.Time) string {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	f, err := createWriteTemp(dir)
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.WriteString("half-written")
	if closeErr := f.Close(); closeErr != nil {
		t.Fatal(closeErr)
	}
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Dir(f.Name()) != dir {
		t.Fatalf("temp file outside destination directory: %s", f.Name())
	}
	if err := os.Chtimes(f.Name(), modified, modified); err != nil {
		t.Fatal(err)
	}
	return f.Name()
}

func TestPruneStaleTempFilesRemovesOldTmp(t *testing.T) {
	store, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	minAge := time.Hour
	tmpPath := writeInterruptedTemp(t, filepath.Join(store.Root, "eml"), now.Add(-2*time.Hour))
	if objects, err := store.ListObjects(); err != nil || len(objects) != 0 {
		t.Fatalf("temp file exposed as a published object: %+v, %v", objects, err)
	}
	if n, err := store.DeleteOrphans(now, minAge, nil); err == nil || n != 0 {
		t.Fatalf("absent reference set: deleted = %d, err = %v", n, err)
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
	store, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	dir := filepath.Join(store.Root, "attachments", "msg")
	tmpPath := writeInterruptedTemp(t, dir, now.Add(-time.Minute))
	stale := writeInterruptedTemp(t, dir, now.Add(-2*time.Hour))
	// 即使遇到专用前缀，已知引用也必须优先于年龄。
	ref := "attachments/msg/" + filepath.Base(stale)
	if n, err := store.DeleteOrphans(now, time.Hour, map[string]struct{}{ref: {}}); err != nil || n != 0 {
		t.Fatalf("referenced write artifact: deleted = %d, err = %v", n, err)
	}
	if data, err := store.Read(ref); err != nil || string(data) != "half-written" {
		t.Fatalf("referenced write artifact missing or changed: %v", err)
	}
	if n, err := store.DeleteOrphans(now, time.Hour, map[string]struct{}{}); err != nil || n != 1 {
		t.Fatalf("orphan cleanup of interrupted writes: deleted = %d, err = %v", n, err)
	}
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatalf("stale tmp file should be gone: %v", err)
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
