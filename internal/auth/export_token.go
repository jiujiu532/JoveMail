package auth

import (
	"crypto/rand"
	"encoding/base64"
	"sync"
	"time"
)

const DefaultExportTokenTTL = 5 * time.Minute

// ExportTokenStore holds one-time, user-bound tokens for sensitive exports.
// In-memory only; process restart invalidates outstanding tokens.
type ExportTokenStore struct {
	mu     sync.Mutex
	tokens map[string]exportTokenEntry
}

type exportTokenEntry struct {
	UserID    uint
	ExpiresAt time.Time
}

func NewExportTokenStore() *ExportTokenStore {
	return &ExportTokenStore{tokens: make(map[string]exportTokenEntry)}
}

// Issue creates a one-time token bound to userID with the given TTL.
func (s *ExportTokenStore) Issue(userID uint, ttl time.Duration) (string, time.Time, error) {
	if s == nil {
		s = NewExportTokenStore()
	}
	if userID == 0 {
		return "", time.Time{}, ErrSessionInvalid
	}
	if ttl <= 0 {
		ttl = DefaultExportTokenTTL
	}
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", time.Time{}, err
	}
	token := base64.RawURLEncoding.EncodeToString(raw)
	expiresAt := time.Now().UTC().Add(ttl)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.tokens == nil {
		s.tokens = make(map[string]exportTokenEntry)
	}
	s.purgeExpiredLocked(time.Now().UTC())
	s.tokens[token] = exportTokenEntry{UserID: userID, ExpiresAt: expiresAt}
	return token, expiresAt, nil
}

// Consume validates and removes a token for the given user. Returns false when
// missing, expired, or bound to a different user. Wrong-user attempts do not
// burn a still-valid token; expired entries are purged.
func (s *ExportTokenStore) Consume(token string, userID uint) bool {
	if s == nil || token == "" || userID == 0 {
		return false
	}
	now := time.Now().UTC()
	s.mu.Lock()
	defer s.mu.Unlock()
	entry, ok := s.tokens[token]
	if !ok {
		return false
	}
	if !entry.ExpiresAt.After(now) {
		delete(s.tokens, token)
		return false
	}
	if entry.UserID != userID {
		return false
	}
	delete(s.tokens, token)
	return true
}

func (s *ExportTokenStore) purgeExpiredLocked(now time.Time) {
	for token, entry := range s.tokens {
		if !entry.ExpiresAt.After(now) {
			delete(s.tokens, token)
		}
	}
}

// RevokeAllForUser invalidates outstanding export tokens for the user (e.g. after password reset).
func (s *ExportTokenStore) RevokeAllForUser(userID uint) {
	if s == nil || userID == 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for token, rec := range s.tokens {
		if rec.UserID == userID {
			delete(s.tokens, token)
		}
	}
}
