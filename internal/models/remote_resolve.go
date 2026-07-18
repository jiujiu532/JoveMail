package models

import (
	"fmt"
	"strings"

	"gorm.io/gorm"
)

// ResolveOwnedRemoteConnection finds a remote connection owned by ownerID that matches
// the given email as primary address or a local query alias (including plus-address and
// gmail/googlemail candidate expansion).
func ResolveOwnedRemoteConnection(db *gorm.DB, ownerID uint, email string) (*RemoteConnection, error) {
	if db == nil {
		return nil, fmt.Errorf("db required")
	}
	candidates := RemoteAliasCandidates(email)
	if len(candidates) == 0 {
		return nil, fmt.Errorf("invalid email")
	}

	var byPrimary RemoteConnection
	if err := db.Where("owner_id = ? AND LOWER(address) IN ?", ownerID, candidates).
		Order("id asc").
		First(&byPrimary).Error; err == nil {
		return &byPrimary, nil
	} else if err != gorm.ErrRecordNotFound {
		return nil, err
	}

	var alias RemoteAlias
	if err := db.Where("owner_id = ? AND normalized_address IN ?", ownerID, candidates).
		Order("id asc").
		First(&alias).Error; err != nil {
		if err == gorm.ErrRecordNotFound {
			return nil, gorm.ErrRecordNotFound
		}
		return nil, err
	}
	var byAlias RemoteConnection
	if err := db.Where("id = ? AND owner_id = ?", alias.RemoteConnectionID, ownerID).First(&byAlias).Error; err != nil {
		return nil, err
	}
	return &byAlias, nil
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
