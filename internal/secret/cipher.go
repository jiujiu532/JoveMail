package secret

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"strings"
)

var (
	ErrEmptyKey   = errors.New("secret: encryption key is empty")
	ErrBadPayload = errors.New("secret: invalid ciphertext")
)

// Cipher encrypts secrets at rest using AES-GCM.
// Key material is derived via SHA-256 from the configured secret string.
type Cipher struct {
	gcm                   cipher.AEAD
	rejectLegacyPlaintext bool
}

// SetRejectLegacyPlaintext 控制是否拒绝明文 "enc:" 前缀回退（生产环境应开启，覆盖 HTTP/remotesync/billing 全路径）。
func (c *Cipher) SetRejectLegacyPlaintext(reject bool) {
	if c == nil {
		return
	}
	c.rejectLegacyPlaintext = reject
}

func New(key string) (*Cipher, error) {
	key = strings.TrimSpace(key)
	if key == "" {
		return nil, ErrEmptyKey
	}
	sum := sha256.Sum256([]byte(key))
	block, err := aes.NewCipher(sum[:])
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &Cipher{gcm: gcm}, nil
}

// Seal encrypts plain text. Output format: v1:<base64(nonce|ciphertext)>.
func (c *Cipher) Seal(plain string) (string, error) {
	if c == nil || c.gcm == nil {
		return "", ErrEmptyKey
	}
	nonce := make([]byte, c.gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", err
	}
	out := c.gcm.Seal(nonce, nonce, []byte(plain), nil)
	return "v1:" + base64.RawURLEncoding.EncodeToString(out), nil
}

// Open decrypts a Seal payload. Also accepts legacy "enc:" prefix as plaintext for migration.
func (c *Cipher) Open(payload string) (string, error) {
	payload = strings.TrimSpace(payload)
	if payload == "" {
		return "", nil
	}
	if strings.HasPrefix(payload, "enc:") {
		if c != nil && c.rejectLegacyPlaintext {
			return "", ErrBadPayload
		}
		return strings.TrimPrefix(payload, "enc:"), nil
	}
	if c == nil || c.gcm == nil {
		return "", ErrEmptyKey
	}
	if !strings.HasPrefix(payload, "v1:") {
		return "", ErrBadPayload
	}
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(payload, "v1:"))
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrBadPayload, err)
	}
	nonceSize := c.gcm.NonceSize()
	if len(raw) < nonceSize {
		return "", ErrBadPayload
	}
	nonce, ct := raw[:nonceSize], raw[nonceSize:]
	plain, err := c.gcm.Open(nil, nonce, ct, nil)
	if err != nil {
		return "", err
	}
	return string(plain), nil
}

// SealOrLegacy seals with cipher when available, otherwise falls back to enc: prefix.
func SealOrLegacy(c *Cipher, plain string) string {
	if c != nil {
		if sealed, err := c.Seal(plain); err == nil {
			return sealed
		}
	}
	return "enc:" + strings.TrimSpace(plain)
}
