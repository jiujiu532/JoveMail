package mailstore

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// StorageIdentityFilename 是存储在私有邮件目录根目录的身份标识文件，
// 由唯一 Server 初始化并登记到数据库，供独立 Worker 启动时 fail-closed 核验挂载卷一致性。
const StorageIdentityFilename = ".jovemail-storage-id"

var errInvalidStorageIdentity = errors.New("mailstore invalid storage identity content")

// Store persists raw EML and attachment bytes under a root directory.
type Store struct {
	Root string
}

// ObjectInfo describes a regular file under the mailstore root.
type ObjectInfo struct {
	Key     string
	ModTime time.Time
	Size    int64
}

func New(root string) (*Store, error) {
	root = strings.TrimSpace(root)
	if root == "" {
		root = "storage/mail"
	}
	if err := os.MkdirAll(root, 0o750); err != nil {
		return nil, fmt.Errorf("mailstore mkdir: %w", err)
	}
	abs, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	return &Store{Root: abs}, nil
}

func (s *Store) StoreEML(messageID string, raw []byte) (key string, err error) {
	if s == nil {
		return "", fmt.Errorf("mailstore nil")
	}
	key = filepath.ToSlash(filepath.Join("eml", safeID(messageID)+".eml"))
	return key, s.write(key, raw)
}

func (s *Store) StoreAttachment(messageID string, sequence int, filename string, data []byte) (key string, err error) {
	if s == nil {
		return "", fmt.Errorf("mailstore nil")
	}
	base := strings.TrimSpace(filename)
	if base == "" {
		base = fmt.Sprintf("part-%d.bin", sequence)
	}
	base = filepath.Base(base)
	key = filepath.ToSlash(filepath.Join("attachments", safeID(messageID), fmt.Sprintf("%03d-%s", sequence, base)))
	return key, s.write(key, data)
}

func (s *Store) Read(key string) ([]byte, error) {
	if s == nil {
		return nil, fmt.Errorf("mailstore nil")
	}
	path, err := s.resolve(key)
	if err != nil {
		return nil, err
	}
	return os.ReadFile(path) //nolint:gosec // G304: 路径已通过 s.resolve 校验并限制在根目录内
}

// Delete removes a stored object by key. Missing objects are treated as success
// so cleanup remains idempotent after concurrent GC or retries.
func (s *Store) Delete(key string) error {
	if s == nil {
		return fmt.Errorf("mailstore nil")
	}
	key = strings.TrimSpace(key)
	if key == "" {
		return nil
	}
	path, err := s.resolve(key)
	if err != nil {
		return err
	}
	if err := os.Remove(path); err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	// Best-effort prune empty parent dirs under root (never remove Root).
	dir := filepath.Dir(path)
	for dir != s.Root && strings.HasPrefix(dir, s.Root) {
		if err := os.Remove(dir); err != nil {
			break
		}
		dir = filepath.Dir(dir)
	}
	return nil
}

// 正式文件名以处理后的消息 ID 或附件序号开头，永远不会占用这个前缀。
const writeTempPrefix = ".jovemail-write-"

// ListObjects 只排除专用写入文件。旧版的 .tmp 可能是正式附件，必须参加引用核对。
func (s *Store) ListObjects() ([]ObjectInfo, error) {
	return s.listObjects(func(name string) bool { return !strings.HasPrefix(name, writeTempPrefix) })
}

func (s *Store) listObjects(include func(name string) bool) ([]ObjectInfo, error) {
	if s == nil {
		return nil, fmt.Errorf("mailstore nil")
	}
	var out []ObjectInfo
	err := filepath.WalkDir(s.Root, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			if os.IsNotExist(walkErr) {
				return nil
			}
			return walkErr
		}
		if d.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(s.Root, path)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if rel == "." || strings.HasPrefix(rel, "../") {
			return nil
		}
		// 根目录存储卷身份标识文件受系统保护，严禁暴露在对象列表或被孤儿清理误删。
		if rel == StorageIdentityFilename {
			return nil
		}
		if include != nil && !include(d.Name()) {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			if os.IsNotExist(err) {
				return nil
			}
			return err
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		out = append(out, ObjectInfo{
			Key:     rel,
			ModTime: info.ModTime().UTC(),
			Size:    info.Size(),
		})
		return nil
	})
	if err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	return out, nil
}

// DeleteOrphans 用同一份完整引用集核对正式文件、旧版歧义键和新写入残片。
func (s *Store) DeleteOrphans(now time.Time, minAge time.Duration, referenced map[string]struct{}) (int, error) {
	if referenced == nil {
		return 0, fmt.Errorf("mailstore missing references")
	}
	return s.prune(now, minAge, referenced, nil)
}

// PruneStaleTempFiles 单独执行时只能处理专用写入文件，不能按扩展名识别旧残片。
func (s *Store) PruneStaleTempFiles(now time.Time, minAge time.Duration) (int, error) {
	return s.prune(now, minAge, nil, func(name string) bool { return strings.HasPrefix(name, writeTempPrefix) })
}

func (s *Store) prune(now time.Time, minAge time.Duration, referenced map[string]struct{}, include func(string) bool) (int, error) {
	if now.IsZero() {
		now = time.Now().UTC()
	}
	objects, err := s.listObjects(include)
	if err != nil {
		return 0, err
	}
	deleted := 0
	for _, obj := range objects {
		if _, ok := referenced[obj.Key]; ok {
			continue
		}
		if minAge > 0 && now.Sub(obj.ModTime) < minAge {
			continue
		}
		if err := s.Delete(obj.Key); err != nil {
			return deleted, err
		}
		deleted++
	}
	return deleted, nil
}

func (s *Store) write(key string, data []byte) error {
	path, err := s.resolve(key)
	if err != nil {
		return err
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return err
	}
	// 与目标同目录，独占创建并沿用正式文件的权限和 umask。失败时仅清理自己的临时文件。
	tmp, err := createWriteTemp(dir)
	if err != nil {
		return err
	}
	_, err = tmp.Write(data)
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Rename(tmp.Name(), path)
	}
	if err != nil {
		_ = os.Remove(tmp.Name())
	}
	return err
}

func createWriteTemp(dir string) (*os.File, error) {
	return os.OpenFile(filepath.Join(dir, writeTempPrefix+rand.Text()), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600) //nolint:gosec // G304: dir 已由 s.resolve 限制在存储根目录内，临时文件名由 crypto/rand 生成
}

func (s *Store) resolve(key string) (string, error) {
	slashKey := filepath.ToSlash(strings.TrimSpace(key))
	slashKey = strings.TrimPrefix(slashKey, "/")
	if slashKey == "" || slashKey == "." {
		return "", fmt.Errorf("mailstore empty key")
	}
	for _, part := range strings.Split(slashKey, "/") {
		if part == ".." {
			return "", fmt.Errorf("mailstore path escape")
		}
	}
	clean := filepath.Clean("/" + slashKey)
	rel := strings.TrimPrefix(clean, "/")
	if rel == "" || rel == "." {
		return "", fmt.Errorf("mailstore empty key")
	}
	full := filepath.Join(s.Root, filepath.FromSlash(rel))
	if !strings.HasPrefix(full, s.Root+string(os.PathSeparator)) && full != s.Root {
		return "", fmt.Errorf("mailstore path escape")
	}
	return full, nil
}

func safeID(id string) string {
	id = strings.TrimSpace(id)
	if id == "" {
		sum := sha256.Sum256([]byte("empty"))
		return hex.EncodeToString(sum[:8])
	}
	var b strings.Builder
	for _, r := range id {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	return b.String()
}

func SHA256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// EnsureStorageIdentity 幂等确保邮件存储根目录存在合法的存储卷身份文件并返回其 ID。
// 仅应由唯一 Server 在启动期调用；并发初始化时若最终文件已被抢先创建则回读既有合法值。
func (s *Store) EnsureStorageIdentity() (string, error) {
	if s == nil || strings.TrimSpace(s.Root) == "" {
		return "", fmt.Errorf("mailstore root is not configured")
	}
	if err := os.MkdirAll(s.Root, 0o750); err != nil {
		return "", fmt.Errorf("mailstore mkdir root: %w", err)
	}
	root, err := os.OpenRoot(s.Root)
	if err != nil {
		return "", fmt.Errorf("mailstore open root: %w", err)
	}
	defer func() { _ = root.Close() }()

	existing, readErr := readStorageIdentity(root)
	if readErr == nil {
		return existing, nil
	}
	missing := errors.Is(readErr, os.ErrNotExist)
	if !missing && !errors.Is(readErr, errInvalidStorageIdentity) {
		return "", fmt.Errorf("mailstore read storage identity: %w", readErr)
	}

	id, err := randomHex16()
	if err != nil {
		return "", err
	}
	suffix, err := randomHex16()
	if err != nil {
		return "", err
	}
	tmpName := writeTempPrefix + "id-" + suffix
	f, err := root.OpenFile(tmpName, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
	if err != nil {
		return "", fmt.Errorf("mailstore create storage identity temp: %w", err)
	}
	_, writeErr := f.Write([]byte(id + "\n"))
	syncErr := f.Sync()
	closeErr := f.Close()
	if writeErr != nil {
		_ = root.Remove(tmpName)
		return "", fmt.Errorf("mailstore write storage identity temp: %w", writeErr)
	}
	if syncErr != nil {
		_ = root.Remove(tmpName)
		return "", fmt.Errorf("mailstore sync storage identity temp: %w", syncErr)
	}
	if closeErr != nil {
		_ = root.Remove(tmpName)
		return "", fmt.Errorf("mailstore close storage identity temp: %w", closeErr)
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
				return "", fmt.Errorf("mailstore reread storage identity after race: %w", rereadErr)
			}
			return reread, nil
		}
		// 文件系统不支持硬链接时先复核是否已有合法文件，再退回原子 Rename。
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
		return "", fmt.Errorf("mailstore publish storage identity: %w", renameErr)
	}
	return id, nil
}

// VerifyStorageIdentity 严格以 fail-closed 方式核验邮件存储卷身份文件与数据库登记值完全一致。
func (s *Store) VerifyStorageIdentity(expectedID string) error {
	if s == nil || strings.TrimSpace(s.Root) == "" {
		return fmt.Errorf("mailstore root is not configured")
	}
	expected := strings.TrimSpace(expectedID)
	if !isValidStorageIdentity(expected) {
		return fmt.Errorf("mailstore expected storage identity is empty or invalid")
	}
	root, err := os.OpenRoot(s.Root)
	if err != nil {
		return fmt.Errorf("mailstore open root: %w", err)
	}
	defer func() { _ = root.Close() }()

	actual, err := readStorageIdentity(root)
	if err != nil {
		return fmt.Errorf("mailstore verify storage identity: %w", err)
	}
	if actual != expected {
		return fmt.Errorf("mailstore storage identity mismatch: mount does not match server volume")
	}
	return nil
}

// ProbeWritable 通过在存储根目录内独占创建 1 字节临时探针、Sync、Close 后删除，核验真实写权限。
func (s *Store) ProbeWritable() error {
	if s == nil || strings.TrimSpace(s.Root) == "" {
		return fmt.Errorf("mailstore root is not configured")
	}
	root, err := os.OpenRoot(s.Root)
	if err != nil {
		return fmt.Errorf("mailstore open root for probe: %w", err)
	}
	defer func() { _ = root.Close() }()

	suffix, err := randomHex16()
	if err != nil {
		return err
	}
	probeName := writeTempPrefix + "probe-" + suffix
	f, err := root.OpenFile(probeName, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
	if err != nil {
		return fmt.Errorf("mailstore probe create: %w", err)
	}
	_, writeErr := f.Write([]byte("1"))
	syncErr := f.Sync()
	closeErr := f.Close()
	removeErr := root.Remove(probeName)
	if writeErr != nil {
		return fmt.Errorf("mailstore probe write: %w", writeErr)
	}
	if syncErr != nil {
		return fmt.Errorf("mailstore probe sync: %w", syncErr)
	}
	if closeErr != nil {
		return fmt.Errorf("mailstore probe close: %w", closeErr)
	}
	if removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
		return fmt.Errorf("mailstore probe cleanup: %w", removeErr)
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

func randomHex16() (string, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", fmt.Errorf("mailstore random bytes: %w", err)
	}
	return hex.EncodeToString(raw[:]), nil
}
