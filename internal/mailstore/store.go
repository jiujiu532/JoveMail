package mailstore

import (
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
	if err := os.MkdirAll(root, 0o755); err != nil {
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
	return os.ReadFile(path)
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

// ListObjects walks the store root and returns regular files as storage keys.
// Temporary write artifacts (*.tmp) are skipped.
func (s *Store) ListObjects() ([]ObjectInfo, error) {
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
		if strings.HasSuffix(d.Name(), ".tmp") {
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

// DeleteOrphans removes unreferenced objects older than minAge.
// referenced must contain every storage key still held by Message, Attachment, or Spool.
func (s *Store) DeleteOrphans(now time.Time, minAge time.Duration, referenced map[string]struct{}) (int, error) {
	if s == nil {
		return 0, fmt.Errorf("mailstore nil")
	}
	if referenced == nil {
		referenced = map[string]struct{}{}
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	objects, err := s.ListObjects()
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
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// PruneStaleTempFiles removes crash-orphaned *.tmp write artifacts older than
// minAge. ListObjects intentionally skips *.tmp files (they may be in-flight
// writes), so this is the only reclamation path for a write() call that
// finished os.WriteFile(tmp, ...) but was killed before os.Rename(tmp, path)
// completed. The age window (not "is this file open") is what keeps this safe
// for genuinely in-flight writes: minAge should stay well above the time it
// takes write() to flush MAX_MESSAGE_BYTES/MAX_ATTACHMENT_BYTES worth of data.
func (s *Store) PruneStaleTempFiles(now time.Time, minAge time.Duration) (int, error) {
	if s == nil {
		return 0, fmt.Errorf("mailstore nil")
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	deleted := 0
	err := filepath.WalkDir(s.Root, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			if os.IsNotExist(walkErr) {
				return nil
			}
			return walkErr
		}
		if d.IsDir() || !strings.HasSuffix(d.Name(), ".tmp") {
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
		if minAge > 0 && now.Sub(info.ModTime().UTC()) < minAge {
			return nil
		}
		if err := os.Remove(path); err != nil {
			if os.IsNotExist(err) {
				return nil
			}
			return err
		}
		deleted++
		return nil
	})
	if err != nil && !os.IsNotExist(err) {
		return deleted, err
	}
	return deleted, nil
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
