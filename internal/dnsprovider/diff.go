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
// Bucket key = type + normalized name; same-bucket records are matched by
// content (see DiffRecordsWithOptions for the full matching algorithm).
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

	// 按 Type|normalizeName(Name) 分桶：同一个桶内可能存在多条 current/desired 记录
	// （例如 Google Workspace/腾讯企业邮箱的双 MX 冗余配置），不能再坍缩成单值 map，
	// 否则同名多值记录会互相覆盖、静默丢失（历史 bug）。
	curBuckets := map[string][]Record{}
	desBuckets := map[string][]Record{}
	for _, r := range cur {
		k := bucketKey(r)
		curBuckets[k] = append(curBuckets[k], r)
	}
	for _, r := range des {
		k := bucketKey(r)
		desBuckets[k] = append(desBuckets[k], r)
	}

	keys := make(map[string]struct{}, len(curBuckets)+len(desBuckets))
	for k := range curBuckets {
		keys[k] = struct{}{}
	}
	for k := range desBuckets {
		keys[k] = struct{}{}
	}
	ordered := make([]string, 0, len(keys))
	for k := range keys {
		ordered = append(ordered, k)
	}
	sort.Strings(ordered)

	changes := make([]Change, 0)
	for _, key := range ordered {
		curList := curBuckets[key]
		desList := desBuckets[key]
		a, b := len(curList), len(desList)
		switch {
		case a == 0 && b >= 1:
			// 桶内只有 desired，current 缺失：全部产出 create。
			for _, after := range desList {
				af := after
				changes = append(changes, Change{Operation: "create", After: &af})
			}
		case a >= 1 && b == 0:
			// 桶内只有 current，desired 缺失：全部产出受 AllowDeletes 门控的 delete。
			if !opts.AllowDeletes {
				continue
			}
			for _, before := range curList {
				bf := before
				changes = append(changes, Change{Operation: "delete", Before: &bf})
			}
		case a == 1 && b == 1:
			// 单值对单值：原样复用历史直接配对逻辑,不引入二级匹配,零回归。
			before, after := curList[0], desList[0]
			if recordsEqual(before, after) {
				continue
			}
			// Preserve provider ID for updates.
			after.ID = before.ID
			bf := before
			af := after
			changes = append(changes, Change{Operation: "update", Before: &bf, After: &af})
		default:
			// 多值桶（a>1 或 b>1，且两侧均 >=1）：二级匹配三段流程。
			changes = append(changes, matchBucket(curList, desList, opts.AllowDeletes)...)
		}
	}
	return changes
}

// matchBucket 对同一个 bucketKey 桶内的多条 current/desired 记录做二级匹配。
// 分三段:
//  1. 精确匹配消费——复用 recordsEqual（已含 MX priority 0→10 折叠）,内容完全相同
//     的一对 current/desired 直接判为无变化,双方都标记为已消费,不产出 Change；
//  2. 剩余记录按 (Content 小写字典序, Priority, ID) 显式排序,得到确定性顺序——
//     绝不能依赖 map 遍历顺序（随机化）,否则同样的输入会产出不可复现的 Change 顺序；
//  3. 按排序后的下标位置配对产出 update；current 一侧多出的记录产出受 AllowDeletes
//     门控的 delete；desired 一侧多出的记录产出 create。
func matchBucket(curList []Record, desList []Record, allowDeletes bool) []Change {
	curConsumed := make([]bool, len(curList))
	desConsumed := make([]bool, len(desList))

	// 第 1 步:精确匹配消费。
	for i, c := range curList {
		if curConsumed[i] {
			continue
		}
		for j, d := range desList {
			if desConsumed[j] {
				continue
			}
			if recordsEqual(c, d) {
				curConsumed[i] = true
				desConsumed[j] = true
				break
			}
		}
	}

	// 第 2 步:剩余记录显式排序（Content 小写字典序 → Priority → ID),保证确定性。
	var leftoverCur, leftoverDes []Record
	for i, c := range curList {
		if !curConsumed[i] {
			leftoverCur = append(leftoverCur, c)
		}
	}
	for j, d := range desList {
		if !desConsumed[j] {
			leftoverDes = append(leftoverDes, d)
		}
	}
	sortRecordsForMatching(leftoverCur)
	sortRecordsForMatching(leftoverDes)

	// 第 3 步:按排序后的下标位置配对。
	changes := make([]Change, 0)
	n := len(leftoverCur)
	if len(leftoverDes) < n {
		n = len(leftoverDes)
	}
	for i := 0; i < n; i++ {
		before, after := leftoverCur[i], leftoverDes[i]
		after.ID = before.ID
		bf := before
		af := after
		changes = append(changes, Change{Operation: "update", Before: &bf, After: &af})
	}
	if allowDeletes {
		for i := n; i < len(leftoverCur); i++ {
			bf := leftoverCur[i]
			changes = append(changes, Change{Operation: "delete", Before: &bf})
		}
	}
	for i := n; i < len(leftoverDes); i++ {
		af := leftoverDes[i]
		changes = append(changes, Change{Operation: "create", After: &af})
	}
	return changes
}

// sortRecordsForMatching 按 (Content 小写字典序, Priority, ID) 升序排序,为桶内二级
// 匹配的剩余记录提供确定性顺序。这里必须显式排序,不能依赖 map 遍历顺序（Go map 遍历
// 顺序是随机化的),否则相同输入会产出不可复现的 Change 顺序，对 MX 一键替换这类高风险
// 操作而言是不可接受的。
func sortRecordsForMatching(records []Record) {
	sort.Slice(records, func(i, j int) bool {
		ci := strings.ToLower(records[i].Content)
		cj := strings.ToLower(records[j].Content)
		if ci != cj {
			return ci < cj
		}
		if records[i].Priority != records[j].Priority {
			return records[i].Priority < records[j].Priority
		}
		return records[i].ID < records[j].ID
	})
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

// bucketKey groups records by type + normalized name. Multiple current/desired
// records can share a bucket key (e.g. redundant MX records); DiffRecordsWithOptions
// performs a secondary content-based match within each bucket, so this is a
// grouping key, not a full identity key.
func bucketKey(r Record) string {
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
