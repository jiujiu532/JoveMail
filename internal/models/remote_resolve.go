package models

import (
	"fmt"
	"strings"

	"gorm.io/gorm"
)

// RemoteResolveResult describes how an input email was resolved to a connection.
type RemoteResolveResult struct {
	Connection         *RemoteConnection
	RequestedEmail     string // what the caller asked for
	ResolvedEmail      string // primary or stored alias that matched
	FallbackUsed       bool   // true when plus/gmail fallback was needed
	MatchedVia         string // primary | plus_fallback | stored_alias
}

// ResolveOwnedRemoteConnection finds a remote connection owned by ownerID that matches
// the given email as primary address or a local query alias (including plus-address and
// gmail/googlemail candidate expansion).
//
// Important: 123+shop@outlook.com resolves to primary 123@outlook.com WITHOUT requiring
// a stored alias row, because providers deliver plus-address mail into the primary mailbox.
func ResolveOwnedRemoteConnection(db *gorm.DB, ownerID uint, email string) (*RemoteConnection, error) {
	result, err := ResolveOwnedRemoteConnectionDetailed(db, ownerID, email)
	if err != nil {
		return nil, err
	}
	return result.Connection, nil
}

// ResolveOwnedRemoteConnectionDetailed is the same as ResolveOwnedRemoteConnection but
// returns how the match was made (for API transparency).
func ResolveOwnedRemoteConnectionDetailed(db *gorm.DB, ownerID uint, email string) (*RemoteResolveResult, error) {
	if db == nil {
		return nil, fmt.Errorf("db required")
	}
	requested, err := NormalizeRemoteAlias(email)
	if err != nil {
		return nil, fmt.Errorf("invalid email")
	}
	candidates := RemoteAliasCandidates(requested)
	if len(candidates) == 0 {
		return nil, fmt.Errorf("invalid email")
	}

	// Prefer exact primary match among candidates in candidate order (full address first, then plus fallbacks).
	for _, candidate := range candidates {
		var byPrimary RemoteConnection
		if err := db.Where("owner_id = ? AND LOWER(address) = ?", ownerID, candidate).
			Order("id asc").
			First(&byPrimary).Error; err == nil {
			via := "primary"
			fallback := candidate != requested
			if fallback {
				via = "plus_fallback"
			}
			return &RemoteResolveResult{
				Connection:     &byPrimary,
				RequestedEmail: requested,
				ResolvedEmail:  strings.ToLower(byPrimary.Address),
				FallbackUsed:   fallback,
				MatchedVia:     via,
			}, nil
		} else if err != gorm.ErrRecordNotFound {
			return nil, err
		}
	}

	for _, candidate := range candidates {
		var alias RemoteAlias
		if err := db.Where("owner_id = ? AND normalized_address = ?", ownerID, candidate).
			Order("id asc").
			First(&alias).Error; err != nil {
			if err == gorm.ErrRecordNotFound {
				continue
			}
			return nil, err
		}
		var byAlias RemoteConnection
		if err := db.Where("id = ? AND owner_id = ?", alias.RemoteConnectionID, ownerID).First(&byAlias).Error; err != nil {
			return nil, err
		}
		return &RemoteResolveResult{
			Connection:     &byAlias,
			RequestedEmail: requested,
			ResolvedEmail:  alias.NormalizedAddress,
			FallbackUsed:   candidate != requested || alias.NormalizedAddress != requested,
			MatchedVia:     "stored_alias",
		}, nil
	}
	return nil, gorm.ErrRecordNotFound
}

// NormalizeRemoteFolder maps user-facing folder names to a stable token.
func NormalizeRemoteFolder(folder string) string {
	switch strings.ToLower(strings.TrimSpace(folder)) {
	case "", "inbox", "in":
		return "inbox"
	case "junk", "spam", "junkemail":
		return "junk"
	case "deleted", "trash", "deleteditems":
		return "deleted"
	case "all", "allmail", "archive":
		return "all"
	default:
		return "inbox"
	}
}
