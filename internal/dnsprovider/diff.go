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
			changes = append(changes, updateRecord(before, after))
		default:
			// 同名多值按内容和 TTL 分步匹配。
			changes = append(changes, matchBucket(curList, desList, opts.AllowDeletes)...)
		}
	}
	return changes
}

// matchBucket 对同一个 bucketKey 桶内的多条 current/desired 记录做二级匹配。
// 先匹配完全相同的记录，再原位更新仅 TTL 不同的记录。剩余项按确定顺序配对，
// 多出的现有记录仅在显式允许时删除，缺少的目标记录按原策略创建。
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

	// 第 2 步:同内容记录优先配对。TTL 是记录属性，不应让一条只改 TTL
	// 的记录与同名的另一条 MX 交叉配对。
	changes := make([]Change, 0)
	for i, c := range curList {
		if curConsumed[i] {
			continue
		}
		for j, d := range desList {
			if desConsumed[j] || !recordsSameIdentity(c, d) {
				continue
			}
			curConsumed[i] = true
			desConsumed[j] = true
			changes = append(changes, updateRecord(c, d))
			break
		}
	}

	// 第 3 步:剩余记录显式排序（Content 小写字典序 → Priority → ID),保证确定性。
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

	// 第 4 步:按排序后的下标位置配对。
	n := len(leftoverCur)
	if len(leftoverDes) < n {
		n = len(leftoverDes)
	}
	for i := 0; i < n; i++ {
		changes = append(changes, updateRecord(leftoverCur[i], leftoverDes[i]))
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

func recordsSameIdentity(a, b Record) bool {
	if strings.ToUpper(a.Type) != strings.ToUpper(b.Type) || normalizeName(a.Name) != normalizeName(b.Name) {
		return false
	}
	if !strings.EqualFold(strings.TrimSuffix(a.Content, "."), strings.TrimSuffix(b.Content, ".")) {
		return false
	}
	if strings.EqualFold(a.Type, "MX") {
		ap, bp := a.Priority, b.Priority
		if ap <= 0 {
			ap = 10
		}
		if bp <= 0 {
			bp = 10
		}
		return ap == bp
	}
	return true
}

func recordsEqual(a, b Record) bool {
	if !recordsSameIdentity(a, b) {
		return false
	}
	// 省略 TTL 时不触发更新。正值包含 Cloudflare 的自动 TTL（1）。
	return b.TTL <= 0 || a.TTL == b.TTL
}

func updateRecord(before, after Record) Change {
	after.ID = before.ID
	if after.TTL <= 0 {
		after.TTL = before.TTL
	}
	// 仅改 TTL 时保留服务商返回的其他属性，特别是代理状态和原始记录内容。
	if recordsSameIdentity(before, after) {
		ttl := after.TTL
		after = before
		after.TTL = ttl
	}
	return Change{Operation: "update", Before: &before, After: &after}
}

// 服务商返回的 MX 优先级 0 是有效值。仅改 TTL 时原样写回，新记录仍默认 10。
func mxWritePriority(r Record, before *Record) int {
	if r.Priority > 0 {
		return r.Priority
	}
	if before != nil && r.Priority == 0 && before.Priority == 0 && r.TTL != before.TTL && recordsSameIdentity(*before, r) {
		return 0
	}
	return 10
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
