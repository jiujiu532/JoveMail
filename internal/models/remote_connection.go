package models

import (
	"fmt"
	"strings"
)

const (
	RemoteFamilyGmail   = "gmail"
	RemoteFamilyOutlook = "outlook"
	RemoteNoteMaxLen    = 1000
	RemoteBatchMaxItems = 50
	RemoteBulkMaxItems  = 50
	RemoteBulkSyncConcurrency = 3
)

func IsRemoteFamily(family string) bool {
	switch family {
	case RemoteFamilyGmail, RemoteFamilyOutlook:
		return true
	default:
		return false
	}
}

func ProviderKindsForFamily(family string) []string {
	switch family {
	case RemoteFamilyGmail:
		return []string{"gmail_imap", "generic_imap"}
	case RemoteFamilyOutlook:
		return []string{"microsoft_graph", "microsoft_imap"}
	default:
		return nil
	}
}

func NormalizeRemoteGroupName(name string) string {
	return strings.TrimSpace(name)
}

func NormalizeRemoteTagName(name string) string {
	return strings.TrimSpace(name)
}

func ClampRemoteNote(note string) string {
	note = strings.TrimSpace(note)
	if len(note) > RemoteNoteMaxLen {
		return note[:RemoteNoteMaxLen]
	}
	return note
}

func IsRemoteProviderKind(kind string) bool {
	switch kind {
	case "gmail_imap", "generic_imap", "microsoft_graph", "microsoft_imap":
		return true
	default:
		return false
	}
}

func RemoteProviderFamily(kind string) string {
	switch kind {
	case "gmail_imap", "generic_imap":
		return RemoteFamilyGmail
	case "microsoft_graph", "microsoft_imap":
		return RemoteFamilyOutlook
	default:
		return ""
	}
}

func NormalizeRemoteAlias(address string) (string, error) {
	normalized := strings.ToLower(strings.TrimSpace(address))
	local, domain, found := strings.Cut(normalized, "@")
	if !found || local == "" || domain == "" || strings.ContainsAny(local, " \t\r\n") || strings.ContainsAny(domain, " \t\r\n") {
		return "", fmt.Errorf("invalid alias address")
	}
	return local + "@" + domain, nil
}

// RemoteAliasCandidates builds lookup candidates for remote connection resolution.
// Mirrors outlookEmail build_email_query_candidates:
//  1. full address
//  2. progressive plus-address fallback (a+b+c@x → a+b@x → a@x)
//  3. gmail.com ↔ googlemail.com suffix equivalence
//
// Example: 123+shop@outlook.com also matches primary 123@outlook.com without storing an alias row.
func RemoteAliasCandidates(address string) []string {
	normalized, err := NormalizeRemoteAlias(address)
	if err != nil {
		return nil
	}
	local, domain, _ := strings.Cut(normalized, "@")
	locals := []string{local}
	// Progressive plus fallback: strip rightmost +segments one by one (upstream-compatible).
	if parts := strings.Split(local, "+"); len(parts) > 1 {
		base := make([]string, 0, len(parts))
		for _, part := range parts {
			if part != "" {
				base = append(base, part)
			}
		}
		for size := len(base) - 1; size >= 1; size-- {
			candidateLocal := strings.Join(base[:size], "+")
			if candidateLocal != "" && candidateLocal != local {
				locals = append(locals, candidateLocal)
			}
		}
	}
	domains := []string{domain}
	if domain == "gmail.com" {
		domains = append(domains, "googlemail.com")
	} else if domain == "googlemail.com" {
		domains = append(domains, "gmail.com")
	}
	candidates := make([]string, 0, len(locals)*len(domains))
	seen := make(map[string]struct{}, len(locals)*len(domains))
	for _, localCandidate := range locals {
		for _, domainCandidate := range domains {
			candidate := localCandidate + "@" + domainCandidate
			if _, ok := seen[candidate]; ok {
				continue
			}
			seen[candidate] = struct{}{}
			candidates = append(candidates, candidate)
		}
	}
	return candidates
}

// BuildPlusAlias builds primary-local+tag@domain from a primary address.
// tag is sanitized to a safe local-part fragment (no @, spaces, or extra +).
func BuildPlusAlias(primaryAddress, tag string) (string, error) {
	primary, err := NormalizeRemoteAlias(primaryAddress)
	if err != nil {
		return "", err
	}
	local, domain, _ := strings.Cut(primary, "@")
	// Use base local before any existing plus so generation is stable.
	if idx := strings.IndexByte(local, '+'); idx > 0 {
		local = local[:idx]
	}
	cleanTag := strings.TrimSpace(tag)
	cleanTag = strings.ReplaceAll(cleanTag, "@", "")
	cleanTag = strings.ReplaceAll(cleanTag, " ", "")
	cleanTag = strings.ReplaceAll(cleanTag, "+", "")
	if cleanTag == "" {
		return "", fmt.Errorf("tag required")
	}
	return local + "+" + cleanTag + "@" + domain, nil
}

// IsPlusVariantOf reports whether alias is a plus-address variant of primary
// (same domain, alias local starts with primaryBase+).
func IsPlusVariantOf(primaryAddress, aliasAddress string) bool {
	primary, err1 := NormalizeRemoteAlias(primaryAddress)
	alias, err2 := NormalizeRemoteAlias(aliasAddress)
	if err1 != nil || err2 != nil {
		return false
	}
	pLocal, pDomain, _ := strings.Cut(primary, "@")
	aLocal, aDomain, _ := strings.Cut(alias, "@")
	if pDomain != aDomain {
		// Gmail domain equivalence
		gmailPair := (pDomain == "gmail.com" && aDomain == "googlemail.com") ||
			(pDomain == "googlemail.com" && aDomain == "gmail.com")
		if !gmailPair {
			return false
		}
	}
	if idx := strings.IndexByte(pLocal, '+'); idx > 0 {
		pLocal = pLocal[:idx]
	}
	return aLocal == pLocal || strings.HasPrefix(aLocal, pLocal+"+")
}
