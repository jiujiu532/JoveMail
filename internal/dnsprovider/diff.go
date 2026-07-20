package dnsprovider

import (
	"fmt"
	"sort"
	"strings"
)

// DiffOptions controls whether delete operations are emitted and which current
// record types participate in the comparison.
type DiffOptions struct {
	// AllowDeletes includes delete ops for current records missing from desired.
	// Default false: only create/update.
	AllowDeletes bool
	// RestrictCurrentTypes, when non-empty, filters current records to these types
	// (case-insensitive) before diffing. Used by replace_mx to only consider MX.
	RestrictCurrentTypes []string
}

// DiffRecords compares current provider records with desired records and
// returns create/update operations. Deletes are omitted unless opts.AllowDeletes.
// Identity key = type + normalized name.
func DiffRecords(current []Record, desired []Record, zoneName string) []Change {
	return DiffRecordsWithOptions(current, desired, zoneName, DiffOptions{})
}

// DiffRecordsWithOptions is DiffRecords with explicit delete/type policy.
func DiffRecordsWithOptions(current []Record, desired []Record, zoneName string, opts DiffOptions) []Change {
	if len(opts.RestrictCurrentTypes) > 0 {
		allowed := make(map[string]struct{}, len(opts.RestrictCurrentTypes))
		for _, t := range opts.RestrictCurrentTypes {
			allowed[strings.ToUpper(strings.TrimSpace(t))] = struct{}{}
		}
		filtered := make([]Record, 0, len(current))
		for _, r := range current {
			if _, ok := allowed[strings.ToUpper(strings.TrimSpace(r.Type))]; ok {
				filtered = append(filtered, r)
			}
		}
		current = filtered
	}

	cur := normalizeList(current, zoneName)
	des := normalizeList(desired, zoneName)

	curMap := map[string]Record{}
	desMap := map[string]Record{}
	for _, r := range cur {
		curMap[identityKey(r)] = r
	}
	for _, r := range des {
		desMap[identityKey(r)] = r
	}

	keys := make(map[string]struct{}, len(curMap)+len(desMap))
	for k := range curMap {
		keys[k] = struct{}{}
	}
	for k := range desMap {
		keys[k] = struct{}{}
	}
	ordered := make([]string, 0, len(keys))
	for k := range keys {
		ordered = append(ordered, k)
	}
	sort.Strings(ordered)

	changes := make([]Change, 0)
	for _, key := range ordered {
		before, hasBefore := curMap[key]
		after, hasAfter := desMap[key]
		switch {
		case hasBefore && hasAfter:
			if recordsEqual(before, after) {
				continue
			}
			// Preserve provider ID for updates.
			after.ID = before.ID
			b := before
			a := after
			changes = append(changes, Change{Operation: "update", Before: &b, After: &a})
		case !hasBefore && hasAfter:
			a := after
			changes = append(changes, Change{Operation: "create", After: &a})
		case hasBefore && !hasAfter:
			if !opts.AllowDeletes {
				continue
			}
			b := before
			changes = append(changes, Change{Operation: "delete", Before: &b})
		}
	}
	return changes
}

func SummarizeChanges(changes []Change) string {
	if len(changes) == 0 {
		return "无变更"
	}
	var create, update, del int
	for _, c := range changes {
		switch c.Operation {
		case "create":
			create++
		case "update":
			update++
		case "delete":
			del++
		}
	}
	return fmt.Sprintf("create %d · update %d · delete %d", create, update, del)
}

func CountDeletes(changes []Change) int {
	n := 0
	for _, c := range changes {
		if c.Operation == "delete" {
			n++
		}
	}
	return n
}

func identityKey(r Record) string {
	return strings.ToUpper(r.Type) + "|" + normalizeName(r.Name)
}

func normalizeList(records []Record, zoneName string) []Record {
	out := make([]Record, 0, len(records))
	for _, r := range records {
		n := r
		n.Type = strings.ToUpper(strings.TrimSpace(n.Type))
		n.Name = normalizeName(n.Name)
		n.Content = strings.TrimSpace(n.Content)
		if n.Type == "" || n.Name == "" || n.Content == "" {
			continue
		}
		// Collapse apex aliases to @
		z := normalizeName(zoneName)
		if z != "" && (n.Name == z) {
			n.Name = "@"
		}
		out = append(out, n)
	}
	return out
}

func normalizeName(name string) string {
	n := strings.Trim(strings.ToLower(strings.TrimSpace(name)), ".")
	if n == "" {
		return "@"
	}
	return n
}

func recordsEqual(a, b Record) bool {
	if strings.ToUpper(a.Type) != strings.ToUpper(b.Type) {
		return false
	}
	if normalizeName(a.Name) != normalizeName(b.Name) {
		return false
	}
	if !strings.EqualFold(strings.TrimSuffix(a.Content, "."), strings.TrimSuffix(b.Content, ".")) {
		return false
	}
	if a.Type == "MX" && a.Priority != b.Priority {
		// Treat 0 as default 10 for comparison only when both zero-ish.
		ap, bp := a.Priority, b.Priority
		if ap <= 0 {
			ap = 10
		}
		if bp <= 0 {
			bp = 10
		}
		if ap != bp {
			return false
		}
	}
	return true
}

// JoveMailMXDesired builds default MX desired set for a zone.
func JoveMailMXDesired(zoneName, mxHost string, priority int) []Record {
	if priority <= 0 {
		priority = 10
	}
	host := strings.TrimSpace(mxHost)
	if host == "" {
		host = "mail." + strings.Trim(zoneName, ".")
	}
	return []Record{
		{Type: "MX", Name: "@", Content: host, Priority: priority, TTL: 300},
	}
}
