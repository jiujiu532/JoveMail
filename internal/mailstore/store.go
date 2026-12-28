package mailstore

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"
)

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
		rel, err := filepath.Rel(s.Root, path)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if rel == "." || strings.HasPrefix(rel, "../") {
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
