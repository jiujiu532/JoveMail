package exportstore

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// 私有导出存储仅开放 snapshots 与 artifacts 两个隔离分区。
const (
	PurposeSnapshots = "snapshots"
	PurposeArtifacts = "artifacts"

	// StorageIdentityFilename 是存储在导出私有目录根目录的身份标识文件，
	// 由唯一 Server 初始化并登记到数据库，供独立 Worker 启动时 fail-closed 核验挂载卷一致性。
	StorageIdentityFilename = ".jovemail-storage-id"

	tempFilePrefix = ".tmp-"
	maxExtLength   = 24
)

var (
	ErrStoreNil               = errors.New("exportstore: nil store")
	ErrInvalidPurpose         = errors.New("exportstore: invalid purpose")
	ErrInvalidKey             = errors.New("exportstore: invalid object key")
	ErrInvalidExtension       = errors.New("exportstore: invalid extension")
	ErrPathEscape             = errors.New("exportstore: path escape detected")
	ErrMissingReferences      = errors.New("exportstore: missing referenced key set")
	ErrTempFileClosed         = errors.New("exportstore: temp file closed or committed")
	errInvalidStorageIdentity = errors.New("exportstore: invalid storage identity content")
)

// Store 管理与邮件正文、前端静态资源严格隔离的导出私有存储目录。
type Store struct {
	Root string
}

// TempFile 表示同目录独占创建的导出临时写入句柄，内置实时 SHA-256 摘要与字节计数。
type TempFile struct {
	store     *Store
	file      *os.File
	path      string
	purpose   string
	hasher    hash.Hash
	sizeBytes int64
	closed    bool
	committed bool
}

// New 初始化私有导出存储根目录并预建 snapshots / artifacts 分区目录。
func New(root string) (*Store, error) {
	root = strings.TrimSpace(root)
	if root == "" {
		root = "storage/exports"
	}
	abs, err := filepath.Abs(root)
	if err != nil {
		return nil, fmt.Errorf("exportstore resolve root: %w", err)
	}
	if err := os.MkdirAll(abs, 0o750); err != nil {
		return nil, fmt.Errorf("exportstore mkdir root: %w", err)
	}
	for _, dir := range []string{PurposeSnapshots, PurposeArtifacts} {
		if err := os.MkdirAll(filepath.Join(abs, dir), 0o750); err != nil {
			return nil, fmt.Errorf("exportstore mkdir %s: %w", dir, err)
		}
	}
	return &Store{Root: abs}, nil
}

// NewKey 生成带 16 字节密码学随机 hex 文件名的私有对象键，仅允许 snapshots / artifacts 分区。
func (s *Store) NewKey(purpose, ext string) (string, error) {
	if s == nil {
		return "", ErrStoreNil
	}
	dir, err := normalizePurpose(purpose)
	if err != nil {
		return "", err
	}
	cleanExt, err := normalizeExt(ext)
	if err != nil {
		return "", err
	}
	name, err := randomHex16()
	if err != nil {
		return "", err
	}
	return dir + "/" + name + cleanExt, nil
}

// CreateTemp 在指定分区子目录内以 O_CREATE|O_EXCL|O_RDWR、0600 独占创建临时写入文件。
func (s *Store) CreateTemp(purpose string) (*TempFile, error) {
	if s == nil {
		return nil, ErrStoreNil
	}
	dirName, err := normalizePurpose(purpose)
	if err != nil {
		return nil, err
	}
	dirPath := filepath.Join(s.Root, dirName)
	if err := os.MkdirAll(dirPath, 0o750); err != nil {
		return nil, fmt.Errorf("exportstore mkdir temp dir: %w", err)
	}
	randHex, err := randomHex16()
	if err != nil {
		return nil, err
	}
	tmpPath := filepath.Join(dirPath, tempFilePrefix+randHex)
	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600) //nolint:gosec // G304: 路径限定在已校验分区目录内且文件名由 crypto/rand 生成
	if err != nil {
		return nil, fmt.Errorf("exportstore create temp file: %w", err)
	}
	return &TempFile{
		store:   s,
		file:    f,
		path:    tmpPath,
		purpose: dirName,
		hasher:  sha256.New(),
	}, nil
}

// Write 将字节写入临时文件并同步累积字节数与 SHA-256 摘要。
func (t *TempFile) Write(p []byte) (int, error) {
	if t == nil || t.file == nil || t.closed || t.committed {
		return 0, ErrTempFileClosed
	}
	n, err := t.file.Write(p)
	if n > 0 {
		t.sizeBytes += int64(n)
		_, _ = t.hasher.Write(p[:n])
	}
	return n, err
}

// SizeBytes 返回当前已写入临时文件的总字节数。
func (t *TempFile) SizeBytes() int64 {
	if t == nil {
		return 0
	}
	return t.sizeBytes
}

// SHA256 返回当前已写入内容的 SHA-256 十六进制摘要。
func (t *TempFile) SHA256() string {
	if t == nil || t.hasher == nil {
		return ""
	}
	return hex.EncodeToString(t.hasher.Sum(nil))
}

// Abort 关闭并删除未提交的临时文件；对已提交或已中止的句柄幂等安全。
func (t *TempFile) Abort() error {
	if t == nil || t.committed {
		return nil
	}
	var closeErr error
	if !t.closed && t.file != nil {
		closeErr = t.file.Close()
		t.closed = true
	}
	removeErr := os.Remove(t.path)
	if errors.Is(removeErr, os.ErrNotExist) {
		removeErr = nil
	}
	if closeErr != nil {
		return closeErr
	}
	return removeErr
}

// CommitTemp 对临时文件先执行 Sync 与 Close，再原子 Rename 至最终私有对象键。
func (s *Store) CommitTemp(tmp *TempFile, finalKey string) (sizeBytes int64, sha256Hex string, err error) {
	if s == nil {
		return 0, "", ErrStoreNil
	}
	if tmp == nil || tmp.file == nil || tmp.closed || tmp.committed {
		return 0, "", ErrTempFileClosed
	}
	if tmp.store != s {
		return 0, "", errors.New("exportstore: temp file belongs to another store")
	}
	dstPath, keyPurpose, err := s.resolve(finalKey)
	if err != nil {
		return 0, "", err
	}
	if keyPurpose != tmp.purpose {
		return 0, "", fmt.Errorf("%w: temp purpose %q does not match key purpose %q", ErrInvalidPurpose, tmp.purpose, keyPurpose)
	}
	if err := os.MkdirAll(filepath.Dir(dstPath), 0o750); err != nil {
		return 0, "", fmt.Errorf("exportstore mkdir target dir: %w", err)
	}

	syncErr := tmp.file.Sync()
	closeErr := tmp.file.Close()
	tmp.closed = true
	if syncErr != nil {
		_ = os.Remove(tmp.path)
		return 0, "", fmt.Errorf("exportstore sync temp file: %w", syncErr)
	}
	if closeErr != nil {
		_ = os.Remove(tmp.path)
		return 0, "", fmt.Errorf("exportstore close temp file: %w", closeErr)
	}
	if err := os.Rename(tmp.path, dstPath); err != nil {
		_ = os.Remove(tmp.path)
		return 0, "", fmt.Errorf("exportstore commit rename: %w", err)
	}
	tmp.committed = true
	return tmp.sizeBytes, hex.EncodeToString(tmp.hasher.Sum(nil)), nil
}

// Open 只读打开私有存储中的对象文件并返回其字节长度。
func (s *Store) Open(key string) (*os.File, int64, error) {
	if s == nil {
		return nil, 0, ErrStoreNil
	}
	fullPath, _, err := s.resolve(key)
	if err != nil {
		return nil, 0, err
	}
	f, err := os.Open(fullPath) //nolint:gosec // G304: 路径已通过 s.resolve 严格校验并限制在私有分区目录内
	if err != nil {
		return nil, 0, err
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, 0, err
	}
	if !info.Mode().IsRegular() {
		_ = f.Close()
		return nil, 0, fmt.Errorf("%w: not a regular file", ErrInvalidKey)
	}
	return f, info.Size(), nil
}

// Stat 返回私有存储对象的字节长度。
func (s *Store) Stat(key string) (int64, error) {
	if s == nil {
		return 0, ErrStoreNil
	}
	fullPath, _, err := s.resolve(key)
	if err != nil {
		return 0, err
	}
	info, err := os.Stat(fullPath)
	if err != nil {
		return 0, err
	}
	if !info.Mode().IsRegular() {
		return 0, fmt.Errorf("%w: not a regular file", ErrInvalidKey)
	}
	return info.Size(), nil
}

// Delete 按对象键幂等删除私有对象，目标不存在时返回 nil。
func (s *Store) Delete(key string) error {
	if s == nil {
		return ErrStoreNil
	}
	fullPath, _, err := s.resolve(key)
	if err != nil {
		return err
	}
	if err := os.Remove(fullPath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	return nil
}

// DeleteOrphans 仅扫描 snapshots/ 与 artifacts/（含残留 .tmp-* 文件），
// 严格保护 referenced 集合中的对象及修改时间距 now 不满 minAge 的文件。
func (s *Store) DeleteOrphans(now time.Time, minAge time.Duration, referenced map[string]struct{}) (deleted int, errs []error) {
	if s == nil {
		return 0, []error{ErrStoreNil}
	}
	if referenced == nil {
		return 0, []error{ErrMissingReferences}
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}

	for _, purpose := range []string{PurposeSnapshots, PurposeArtifacts} {
		n, purposeErrs := s.deleteOrphansInPurpose(purpose, now, minAge, referenced)
		deleted += n
		errs = append(errs, purposeErrs...)
	}
	return deleted, errs
}

// deleteOrphansInPurpose 使用 Go 1.25 os.OpenRoot 在单分区目录边界内安全遍历并删除孤儿文件，
// 从根源杜绝符号链接 TOCTOU 越界（gosec G122）。
func (s *Store) deleteOrphansInPurpose(purpose string, now time.Time, minAge time.Duration, referenced map[string]struct{}) (deleted int, errs []error) {
	subRoot := filepath.Join(s.Root, purpose)
	root, openErr := os.OpenRoot(subRoot)
	if openErr != nil {
		if errors.Is(openErr, os.ErrNotExist) {
			return 0, nil
		}
		return 0, []error{openErr}
	}
	defer func() { _ = root.Close() }()

	walkErr := fs.WalkDir(root.FS(), ".", func(relPath string, d fs.DirEntry, err error) error {
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			errs = append(errs, err)
			return nil
		}
		if d.IsDir() || relPath == "." {
			return nil
		}
		info, statErr := root.Lstat(relPath)
		if statErr != nil {
			if errors.Is(statErr, os.ErrNotExist) {
				return nil
			}
			errs = append(errs, statErr)
			return nil
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		key := purpose + "/" + filepath.ToSlash(relPath)
		if _, ok := referenced[key]; ok {
			return nil
		}
		if minAge > 0 && now.Sub(info.ModTime()) < minAge {
			return nil
		}
		if rmErr := root.Remove(relPath); rmErr != nil {
			if !errors.Is(rmErr, os.ErrNotExist) {
				errs = append(errs, rmErr)
			}
			return nil
		}
		deleted++
		return nil
	})
	if walkErr != nil && !errors.Is(walkErr, os.ErrNotExist) {
		errs = append(errs, walkErr)
	}
	return deleted, errs
}

func (s *Store) resolve(key string) (fullPath string, purpose string, err error) {
	trimmed := strings.TrimSpace(key)
	if trimmed == "" || key != trimmed {
		return "", "", ErrInvalidKey
	}
	if strings.ContainsRune(key, 0) || strings.ContainsRune(key, '\\') {
		return "", "", ErrPathEscape
	}
	if strings.HasPrefix(key, "/") || filepath.IsAbs(key) || filepath.VolumeName(key) != "" {
		return "", "", ErrPathEscape
	}
	parts := strings.Split(key, "/")
	if len(parts) < 2 {
		return "", "", ErrInvalidKey
	}
	for _, part := range parts {
		if part == "" || part == "." || part == ".." {
			return "", "", ErrPathEscape
		}
	}
	if parts[0] != PurposeSnapshots && parts[0] != PurposeArtifacts {
		return "", "", ErrInvalidPurpose
	}

	joined := filepath.Join(s.Root, filepath.FromSlash(key))
	rel, err := filepath.Rel(s.Root, joined)
	if err != nil {
		return "", "", ErrPathEscape
	}
	relSlash := filepath.ToSlash(rel)
	if relSlash == "." || relSlash == ".." || strings.HasPrefix(relSlash, "../") {
		return "", "", ErrPathEscape
	}
	return joined, parts[0], nil
}

func normalizePurpose(purpose string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(purpose)) {
	case PurposeSnapshots, "snapshot":
		return PurposeSnapshots, nil
	case PurposeArtifacts, "artifact":
		return PurposeArtifacts, nil
	default:
		return "", fmt.Errorf("%w: %q", ErrInvalidPurpose, purpose)
	}
}

func normalizeExt(ext string) (string, error) {
	ext = strings.TrimSpace(ext)
	if ext == "" {
		return "", nil
	}
	if !strings.HasPrefix(ext, ".") {
		ext = "." + ext
	}
	if ext == "." || len(ext) > maxExtLength || strings.Contains(ext, "..") {
		return "", fmt.Errorf("%w: %q", ErrInvalidExtension, ext)
	}
	for i := 0; i < len(ext); i++ {
		b := ext[i]
		valid := (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '.' || b == '-' || b == '_'
		if !valid {
			return "", fmt.Errorf("%w: %q", ErrInvalidExtension, ext)
		}
	}
	return ext, nil
}

func randomHex16() (string, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", fmt.Errorf("exportstore random bytes: %w", err)
	}
	return hex.EncodeToString(raw[:]), nil
}

// EnsureStorageIdentity 幂等确保导出存储根目录存在合法的存储卷身份文件并返回其 ID。
// 仅应由唯一 Server 在启动期调用；并发初始化时若最终文件已被抢先创建则回读既有合法值。
func (s *Store) EnsureStorageIdentity() (string, error) {
	if s == nil || strings.TrimSpace(s.Root) == "" {
		return "", ErrStoreNil
	}
	if err := os.MkdirAll(s.Root, 0o750); err != nil {
		return "", fmt.Errorf("exportstore mkdir root: %w", err)
	}
	root, err := os.OpenRoot(s.Root)
	if err != nil {
		return "", fmt.Errorf("exportstore open root: %w", err)
	}
	defer func() { _ = root.Close() }()

	existing, readErr := readStorageIdentity(root)
	if readErr == nil {
		return existing, nil
	}
	missing := errors.Is(readErr, os.ErrNotExist)
	if !missing && !errors.Is(readErr, errInvalidStorageIdentity) {
		return "", fmt.Errorf("exportstore read storage identity: %w", readErr)
	}

	id, err := randomHex16()
	if err != nil {
		return "", err
	}
	suffix, err := randomHex16()
	if err != nil {
		return "", err
	}
	tmpName := tempFilePrefix + "id-" + suffix
	f, err := root.OpenFile(tmpName, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
	if err != nil {
		return "", fmt.Errorf("exportstore create storage identity temp: %w", err)
	}
	_, writeErr := f.Write([]byte(id + "\n"))
	syncErr := f.Sync()
	closeErr := f.Close()
	if writeErr != nil {
		_ = root.Remove(tmpName)
		return "", fmt.Errorf("exportstore write storage identity temp: %w", writeErr)
	}
	if syncErr != nil {
		_ = root.Remove(tmpName)
		return "", fmt.Errorf("exportstore sync storage identity temp: %w", syncErr)
	}
	if closeErr != nil {
		_ = root.Remove(tmpName)
		return "", fmt.Errorf("exportstore close storage identity temp: %w", closeErr)
	}

	if missing {
		// 优先使用硬链接实现原子“不存在才发布”，并发抢先创建时回读既有合法值，杜绝互相覆盖。
		if linkErr := root.Link(tmpName, StorageIdentityFilename); linkErr == nil {
			_ = root.Remove(tmpName)
			return id, nil
		} else if errors.Is(linkErr, os.ErrExist) {
			_ = root.Remove(tmpName)
			reread, rereadErr := readStorageIdentity(root)
			if rereadErr != nil {
				return "", fmt.Errorf("exportstore reread storage identity after race: %w", rereadErr)
			}
			return reread, nil
		}
		if reread, rereadErr := readStorageIdentity(root); rereadErr == nil {
			_ = root.Remove(tmpName)
			return reread, nil
		}
	}

	if renameErr := root.Rename(tmpName, StorageIdentityFilename); renameErr != nil {
		_ = root.Remove(tmpName)
		if reread, rereadErr := readStorageIdentity(root); rereadErr == nil {
			return reread, nil
		}
		return "", fmt.Errorf("exportstore publish storage identity: %w", renameErr)
	}
	return id, nil
}

// VerifyStorageIdentity 严格以 fail-closed 方式核验导出存储卷身份文件与数据库登记值完全一致。
func (s *Store) VerifyStorageIdentity(expectedID string) error {
	if s == nil || strings.TrimSpace(s.Root) == "" {
		return ErrStoreNil
	}
	expected := strings.TrimSpace(expectedID)
	if !isValidStorageIdentity(expected) {
		return fmt.Errorf("exportstore expected storage identity is empty or invalid")
	}
	root, err := os.OpenRoot(s.Root)
	if err != nil {
		return fmt.Errorf("exportstore open root: %w", err)
	}
	defer func() { _ = root.Close() }()

	actual, err := readStorageIdentity(root)
	if err != nil {
		return fmt.Errorf("exportstore verify storage identity: %w", err)
	}
	if actual != expected {
		return fmt.Errorf("exportstore storage identity mismatch: mount does not match server volume")
	}
	return nil
}

// ProbeWritable 通过在存储根目录内独占创建 1 字节临时探针、Sync、Close 后删除，核验真实写权限。
func (s *Store) ProbeWritable() error {
	if s == nil || strings.TrimSpace(s.Root) == "" {
		return ErrStoreNil
	}
	root, err := os.OpenRoot(s.Root)
	if err != nil {
		return fmt.Errorf("exportstore open root for probe: %w", err)
	}
	defer func() { _ = root.Close() }()

	suffix, err := randomHex16()
	if err != nil {
		return err
	}
	probeName := tempFilePrefix + "probe-" + suffix
	f, err := root.OpenFile(probeName, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
	if err != nil {
		return fmt.Errorf("exportstore probe create: %w", err)
	}
	_, writeErr := f.Write([]byte("1"))
	syncErr := f.Sync()
	closeErr := f.Close()
	removeErr := root.Remove(probeName)
	if writeErr != nil {
		return fmt.Errorf("exportstore probe write: %w", writeErr)
	}
	if syncErr != nil {
		return fmt.Errorf("exportstore probe sync: %w", syncErr)
	}
	if closeErr != nil {
		return fmt.Errorf("exportstore probe close: %w", closeErr)
	}
	if removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
		return fmt.Errorf("exportstore probe cleanup: %w", removeErr)
	}
	return nil
}

func readStorageIdentity(root *os.Root) (string, error) {
	data, err := root.ReadFile(StorageIdentityFilename)
	if err != nil {
		return "", err
	}
	id := strings.TrimSpace(string(data))
	if !isValidStorageIdentity(id) {
		return "", errInvalidStorageIdentity
	}
	return id, nil
}

func isValidStorageIdentity(id string) bool {
	if len(id) < 16 || len(id) > 64 {
		return false
	}
	for i := 0; i < len(id); i++ {
		b := id[i]
		valid := (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_' || b == '-'
		if !valid {
			return false
		}
	}
	return true
}
