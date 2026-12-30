package exportstore

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestExportStorePathTraversalAndKeyValidation(t *testing.T) {
	store, err := New(filepath.Join(t.TempDir(), "exports"))
	if err != nil {
		t.Fatalf("New store failed: %v", err)
	}

	snapKey1, err := store.NewKey(PurposeSnapshots, ".snap")
	if err != nil {
		t.Fatalf("NewKey snapshots: %v", err)
	}
	snapKey2, err := store.NewKey(PurposeSnapshots, ".snap")
	if err != nil {
		t.Fatalf("NewKey snapshots 2: %v", err)
	}
	if snapKey1 == snapKey2 {
		t.Fatalf("expected distinct random keys, got duplicate %q", snapKey1)
	}
	if !strings.HasPrefix(snapKey1, "snapshots/") || !strings.HasSuffix(snapKey1, ".snap") {
		t.Fatalf("unexpected snapshot key format: %q", snapKey1)
	}
	// 16 字节随机 hex = 32 个十六进制字符。
	baseHex := strings.TrimSuffix(strings.TrimPrefix(snapKey1, "snapshots/"), ".snap")
	if len(baseHex) != 32 {
		t.Fatalf("random hex length = %d, want 32 (%q)", len(baseHex), snapKey1)
	}

	artKey, err := store.NewKey(PurposeArtifacts, "xlsx")
	if err != nil {
		t.Fatalf("NewKey artifacts: %v", err)
	}
	if !strings.HasPrefix(artKey, "artifacts/") || !strings.HasSuffix(artKey, ".xlsx") {
		t.Fatalf("unexpected artifact key: %q", artKey)
	}

	// 非法 purpose 与非法扩展名必须被拒绝。
	for _, badPurpose := range []string{"", " ", "../etc", "temp", "mail", "snapshots/sub"} {
		if _, err := store.NewKey(badPurpose, ".csv"); err == nil {
			t.Fatalf("NewKey(%q, .csv) should fail", badPurpose)
		}
		if _, err := store.CreateTemp(badPurpose); err == nil {
			t.Fatalf("CreateTemp(%q) should fail", badPurpose)
		}
	}
	for _, badExt := range []string{"../evil", "/evil", `a\b`, "..", ".", ".csv/../../x", strings.Repeat("a", 30)} {
		if _, err := store.NewKey(PurposeArtifacts, badExt); err == nil {
			t.Fatalf("NewKey(artifacts, %q) should fail", badExt)
		}
	}

	// 防路径穿越、绝对路径、空键、反斜杠与未授权分区。
	badKeys := []string{
		"",
		"   ",
		"../secret.txt",
		"snapshots/../secret.txt",
		"snapshots/../../etc/passwd",
		"artifacts/./abc.csv",
		"/etc/passwd",
		"/snapshots/abc.snap",
		`snapshots\abc.snap`,
		`C:\Windows\win.ini`,
		"snapshots",
		"artifacts/",
		"other/abc.csv",
		"snapshots/abc\x00.snap",
	}
	for _, key := range badKeys {
		if _, _, err := store.Open(key); err == nil {
			t.Fatalf("Open(%q) should fail", key)
		}
		if _, err := store.Stat(key); err == nil {
			t.Fatalf("Stat(%q) should fail", key)
		}
		if err := store.Delete(key); err == nil {
			t.Fatalf("Delete(%q) should fail", key)
		}
	}
}

func TestExportStoreAtomicCommitSHA256AndIdempotentDelete(t *testing.T) {
	store, err := New(filepath.Join(t.TempDir(), "exports"))
	if err != nil {
		t.Fatalf("New store failed: %v", err)
	}

	tmp, err := store.CreateTemp(PurposeArtifacts)
	if err != nil {
		t.Fatalf("CreateTemp failed: %v", err)
	}
	defer func() { _ = tmp.Abort() }()

	part1 := []byte("header1,header2\n")
	part2 := []byte("0001,12.34\n")
	if _, err := tmp.Write(part1); err != nil {
		t.Fatalf("write part1: %v", err)
	}
	if _, err := tmp.Write(part2); err != nil {
		t.Fatalf("write part2: %v", err)
	}

	fullContent := append(append([]byte(nil), part1...), part2...)
	wantSum := sha256.Sum256(fullContent)
	wantHex := hex.EncodeToString(wantSum[:])
	if tmp.SizeBytes() != int64(len(fullContent)) || tmp.SHA256() != wantHex {
		t.Fatalf("temp metrics mismatch: size=%d sha=%s want size=%d sha=%s", tmp.SizeBytes(), tmp.SHA256(), len(fullContent), wantHex)
	}

	// 跨分区提交必须拒绝。
	wrongKey, err := store.NewKey(PurposeSnapshots, ".snap")
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.CommitTemp(tmp, wrongKey); !errors.Is(err, ErrInvalidPurpose) {
		t.Fatalf("cross-purpose CommitTemp err = %v, want ErrInvalidPurpose", err)
	}

	finalKey, err := store.NewKey(PurposeArtifacts, ".csv")
	if err != nil {
		t.Fatal(err)
	}
	sizeBytes, shaHex, err := store.CommitTemp(tmp, finalKey)
	if err != nil {
		t.Fatalf("CommitTemp failed: %v", err)
	}
	if sizeBytes != int64(len(fullContent)) || shaHex != wantHex {
		t.Fatalf("commit returned size=%d sha=%s, want size=%d sha=%s", sizeBytes, shaHex, len(fullContent), wantHex)
	}

	// 临时文件应当已被原子改名移除，不可二次提交。
	if _, err := os.Stat(tmp.path); !os.IsNotExist(err) {
		t.Fatalf("temp file %s should no longer exist after commit", tmp.path)
	}
	if _, _, err := store.CommitTemp(tmp, finalKey); !errors.Is(err, ErrTempFileClosed) {
		t.Fatalf("duplicate CommitTemp err = %v, want ErrTempFileClosed", err)
	}
	// 已提交句柄的 Abort 应安全无副作用。
	if err := tmp.Abort(); err != nil {
		t.Fatalf("Abort after commit should be no-op, got %v", err)
	}

	// Stat 与 Open 核对真实落盘字节与 SHA-256。
	statSize, err := store.Stat(finalKey)
	if err != nil || statSize != int64(len(fullContent)) {
		t.Fatalf("Stat(%q) = (%d, %v), want %d", finalKey, statSize, err, len(fullContent))
	}
	f, openSize, err := store.Open(finalKey)
	if err != nil {
		t.Fatalf("Open(%q) failed: %v", finalKey, err)
	}
	gotBytes, err := io.ReadAll(f)
	_ = f.Close()
	if err != nil {
		t.Fatalf("read opened object: %v", err)
	}
	if openSize != int64(len(fullContent)) || !bytes.Equal(gotBytes, fullContent) {
		t.Fatalf("opened content mismatch: size=%d content=%q", openSize, string(gotBytes))
	}

	// Abort 清理未提交临时文件。
	aborted, err := store.CreateTemp(PurposeSnapshots)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = aborted.Write([]byte("partial"))
	abortedPath := aborted.path
	if err := aborted.Abort(); err != nil {
		t.Fatalf("Abort failed: %v", err)
	}
	if _, err := os.Stat(abortedPath); !os.IsNotExist(err) {
		t.Fatalf("aborted temp file should be removed")
	}
	if err := aborted.Abort(); err != nil {
		t.Fatalf("second Abort should be idempotent, got %v", err)
	}

	// Delete 幂等删除。
	if err := store.Delete(finalKey); err != nil {
		t.Fatalf("Delete existing key failed: %v", err)
	}
	if err := store.Delete(finalKey); err != nil {
		t.Fatalf("Delete missing key should be idempotent, got %v", err)
	}
}

func TestExportStoreDeleteOrphansProtectsReferencedAndFresh(t *testing.T) {
	store, err := New(filepath.Join(t.TempDir(), "exports"))
	if err != nil {
		t.Fatalf("New store failed: %v", err)
	}

	now := time.Now().UTC()
	oldTime := now.Add(-2 * time.Hour)
	freshTime := now.Add(-5 * time.Minute)
	minAge := 30 * time.Minute

	writeCommitted := func(purpose, ext string, modTime time.Time) string {
		t.Helper()
		tmp, err := store.CreateTemp(purpose)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := tmp.Write([]byte("payload-" + purpose)); err != nil {
			t.Fatal(err)
		}
		key, err := store.NewKey(purpose, ext)
		if err != nil {
			t.Fatal(err)
		}
		if _, _, err := store.CommitTemp(tmp, key); err != nil {
			t.Fatal(err)
		}
		fullPath, _, err := store.resolve(key)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(fullPath, modTime, modTime); err != nil {
			t.Fatal(err)
		}
		return key
	}

	createOrphanTemp := func(purpose string, modTime time.Time) string {
		t.Helper()
		tmp, err := store.CreateTemp(purpose)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = tmp.Write([]byte("dangling-temp"))
		_ = tmp.file.Close()
		tmp.closed = true
		if err := os.Chtimes(tmp.path, modTime, modTime); err != nil {
			t.Fatal(err)
		}
		return tmp.path
	}

	// 1. 已引用的老文件（必须保护）
	refSnap := writeCommitted(PurposeSnapshots, ".snap", oldTime)
	refArt := writeCommitted(PurposeArtifacts, ".xlsx", oldTime)

	// 2. 未引用但未满宽限期的新文件及新临时文件（必须保护）
	freshSnap := writeCommitted(PurposeSnapshots, ".snap", freshTime)
	freshTmpPath := createOrphanTemp(PurposeArtifacts, freshTime)

	// 3. 未引用且已超宽限期的孤儿文件与残留 .tmp-*（应当删除）
	orphanSnap := writeCommitted(PurposeSnapshots, ".snap", oldTime)
	orphanArt := writeCommitted(PurposeArtifacts, ".csv", oldTime)
	orphanTmpPath := createOrphanTemp(PurposeSnapshots, oldTime)

	// 4. 放在根目录（非 snapshots/artifacts 分区）的文件，清理器绝不可误删。
	outsideFile := filepath.Join(store.Root, "README.txt")
	if err := os.WriteFile(outsideFile, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(outsideFile, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}

	// fail-closed：未传入 referenced 集合时必须拒绝且零删除。
	if deleted, errs := store.DeleteOrphans(now, minAge, nil); deleted != 0 || len(errs) == 0 || !errors.Is(errs[0], ErrMissingReferences) {
		t.Fatalf("nil referenced should fail-closed, got deleted=%d errs=%v", deleted, errs)
	}

	referenced := map[string]struct{}{
		refSnap: {},
		refArt:  {},
	}
	deleted, errs := store.DeleteOrphans(now, minAge, referenced)
	if len(errs) != 0 {
		t.Fatalf("DeleteOrphans returned unexpected errs: %v", errs)
	}
	if deleted != 3 {
		t.Fatalf("deleted = %d, want 3", deleted)
	}

	// 核对保留集。
	for _, keptKey := range []string{refSnap, refArt, freshSnap} {
		if _, err := store.Stat(keptKey); err != nil {
			t.Fatalf("expected %q to be preserved, stat err=%v", keptKey, err)
		}
	}
	if _, err := os.Stat(freshTmpPath); err != nil {
		t.Fatalf("expected fresh temp file to be preserved: %v", err)
	}
	if _, err := os.Stat(outsideFile); err != nil {
		t.Fatalf("expected root-level file outside snapshots/artifacts to be preserved: %v", err)
	}

	// 核对已删除集。
	for _, removedKey := range []string{orphanSnap, orphanArt} {
		if _, err := store.Stat(removedKey); !os.IsNotExist(err) {
			t.Fatalf("expected orphan %q to be removed, stat err=%v", removedKey, err)
		}
	}
	if _, err := os.Stat(orphanTmpPath); !os.IsNotExist(err) {
		t.Fatalf("expected old orphan temp file to be removed, stat err=%v", err)
	}
}

func TestExportStoreStorageIdentityProbeAndOrphanProtection(t *testing.T) {
	store, err := New(filepath.Join(t.TempDir(), "exports"))
	if err != nil {
		t.Fatalf("New store failed: %v", err)
	}

	// 未初始化前 VerifyStorageIdentity 必须 fail-closed 且不自动建文件。
	if err := store.VerifyStorageIdentity("1234567890abcdef1234567890abcdef"); err == nil {
		t.Fatal("expected VerifyStorageIdentity to fail when identity file is missing")
	}
	idPath := filepath.Join(store.Root, StorageIdentityFilename)
	if _, err := os.Stat(idPath); !os.IsNotExist(err) {
		t.Fatalf("VerifyStorageIdentity must not create identity file, stat err=%v", err)
	}

	// 并发调用 EnsureStorageIdentity 应幂等返回完全一致的 32 位 hex ID。
	const workers = 8
	ids := make([]string, workers)
	errs := make([]error, workers)
	var wg sync.WaitGroup
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		go func(idx int) {
			defer wg.Done()
			ids[idx], errs[idx] = store.EnsureStorageIdentity()
		}(i)
	}
	wg.Wait()

	id := ids[0]
	if len(id) != 32 {
		t.Fatalf("storage identity = %q (len=%d), want 32-char hex", id, len(id))
	}
	for i := 0; i < workers; i++ {
		if errs[i] != nil {
			t.Fatalf("concurrent EnsureStorageIdentity[%d] failed: %v", i, errs[i])
		}
		if ids[i] != id {
			t.Fatalf("concurrent EnsureStorageIdentity[%d] = %q, want %q", i, ids[i], id)
		}
	}

	// 再次调用应保持持久化幂等。
	id2, err := store.EnsureStorageIdentity()
	if err != nil || id2 != id {
		t.Fatalf("second EnsureStorageIdentity = (%q, %v), want %q", id2, err, id)
	}

	// VerifyStorageIdentity：匹配通过，空值/非法值/错配均 fail-closed。
	if err := store.VerifyStorageIdentity(id); err != nil {
		t.Fatalf("VerifyStorageIdentity with matching id failed: %v", err)
	}
	for _, badExpected := range []string{"", "   ", "too-short", strings.Repeat("f", 65), "bad$value$12345678", strings.Repeat("0", 32)} {
		if err := store.VerifyStorageIdentity(badExpected); err == nil {
			t.Fatalf("VerifyStorageIdentity(%q) should fail", badExpected)
		}
	}

	// ProbeWritable 应通过且不遗留探针临时文件。
	if err := store.ProbeWritable(); err != nil {
		t.Fatalf("ProbeWritable failed: %v", err)
	}
	entries, err := os.ReadDir(store.Root)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), tempFilePrefix) {
			t.Fatalf("leftover probe/temp file found: %s", entry.Name())
		}
	}

	// 在 minAge=0 且 referenced={} 时，孤儿导出产物会被清理，但根目录 .jovemail-storage-id 必须绝对保留。
	old := time.Now().UTC().Add(-48 * time.Hour)
	if err := os.Chtimes(idPath, old, old); err != nil {
		t.Fatal(err)
	}
	tmp, err := store.CreateTemp(PurposeArtifacts)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tmp.Write([]byte("orphan-artifact")); err != nil {
		t.Fatal(err)
	}
	orphanKey, err := store.NewKey(PurposeArtifacts, ".csv")
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.CommitTemp(tmp, orphanKey); err != nil {
		t.Fatal(err)
	}

	deleted, delErrs := store.DeleteOrphans(time.Now().UTC(), 0, map[string]struct{}{})
	if len(delErrs) != 0 {
		t.Fatalf("DeleteOrphans returned errs: %v", delErrs)
	}
	if deleted != 1 {
		t.Fatalf("DeleteOrphans deleted = %d, want 1", deleted)
	}
	if _, err := store.Stat(orphanKey); !os.IsNotExist(err) {
		t.Fatalf("expected orphan artifact deleted, err=%v", err)
	}
	if err := store.VerifyStorageIdentity(id); err != nil {
		t.Fatalf("storage identity file must survive DeleteOrphans(minAge=0, referenced={}): %v", err)
	}
}
