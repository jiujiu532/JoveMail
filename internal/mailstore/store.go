package mailstore

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// Store persists raw EML and attachment bytes under a root directory.
type Store struct {
	Root string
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

func (s *Store) resolve(key string) (string, error) {
	clean := filepath.Clean("/" + strings.TrimPrefix(filepath.ToSlash(key), "/"))
	rel := strings.TrimPrefix(clean, "/")
	full := filepath.Join(s.Root, filepath.FromSlash(rel))
	if !strings.HasPrefix(full, s.Root) {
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
