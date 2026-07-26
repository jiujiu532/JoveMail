package dnsprovider

import (
	"strings"
	"testing"
)

func TestDiffRecordsDefaultNoDeletes(t *testing.T) {
	current := []Record{
		{Type: "A", Name: "@", Content: "1.2.3.4", ID: "a1"},
		{Type: "MX", Name: "@", Content: "old.mail", Priority: 10, ID: "m1"},
		{Type: "TXT", Name: "@", Content: "v=spf1", ID: "t1"},
	}
	desired := []Record{
		{Type: "MX", Name: "@", Content: "mail.example.test", Priority: 10},
	}
	changes := DiffRecords(current, desired, "example.test")
	for _, ch := range changes {
		if ch.Operation == "delete" {
			t.Fatalf("default diff must not delete: %+v", ch)
		}
	}
	// Desired MX not equal to old → update; other current types ignored for delete.
	if CountDeletes(changes) != 0 {
		t.Fatalf("deletes=%d", CountDeletes(changes))
	}
}

func TestDiffRecordsAllowDeletesCustom(t *testing.T) {
	current := []Record{
		{Type: "A", Name: "@", Content: "1.2.3.4", ID: "a1"},
		{Type: "MX", Name: "@", Content: "old.mail", Priority: 10, ID: "m1"},
	}
	desired := []Record{
		{Type: "MX", Name: "@", Content: "mail.example.test", Priority: 10},
	}
	changes := DiffRecordsWithOptions(current, desired, "example.test", DiffOptions{AllowDeletes: true})
	var sawADelete, sawMXUpdate bool
	for _, ch := range changes {
		if ch.Operation == "delete" && ch.Before != nil && ch.Before.Type == "A" {
			sawADelete = true
		}
		if ch.Operation == "update" && ch.After != nil && ch.After.Type == "MX" {
			sawMXUpdate = true
		}
	}
	if !sawADelete {
		t.Fatalf("expected A delete when allow_deletes: %+v", changes)
	}
	if !sawMXUpdate {
		t.Fatalf("expected MX update: %+v", changes)
	}
}

func TestDiffRecordsReplaceMXOnlyDeletesMX(t *testing.T) {
	current := []Record{
		{Type: "A", Name: "@", Content: "1.2.3.4", ID: "a1"},
		{Type: "MX", Name: "@", Content: "old.mail", Priority: 10, ID: "m1"},
		{Type: "MX", Name: "mail", Content: "other.mail", Priority: 20, ID: "m2"},
		{Type: "TXT", Name: "@", Content: "v=spf1", ID: "t1"},
	}
	desired := []Record{
		{Type: "MX", Name: "@", Content: "mail.example.test", Priority: 10},
	}
	changes := DiffRecordsWithOptions(current, desired, "example.test", DiffOptions{
		AllowDeletes:         true,
		RestrictCurrentTypes: []string{"MX"},
	})
	for _, ch := range changes {
		if ch.Operation == "delete" {
			if ch.Before == nil || !strings.EqualFold(ch.Before.Type, "MX") {
				t.Fatalf("replace_mx must only delete MX: %+v", ch)
			}
		}
		if ch.Operation == "delete" && ch.Before != nil && ch.Before.Type == "A" {
			t.Fatalf("must not delete A")
		}
	}
	// old apex MX should update (same identity type|@), mail MX should delete
	var sawMailDelete, sawApexUpdate, sawADelete bool
	for _, ch := range changes {
		if ch.Operation == "delete" && ch.Before != nil && ch.Before.Name == "mail" {
			sawMailDelete = true
		}
		if ch.Operation == "update" && ch.After != nil && ch.After.Type == "MX" && ch.After.Name == "@" {
			sawApexUpdate = true
		}
		if ch.Operation == "delete" && ch.Before != nil && ch.Before.Type == "A" {
			sawADelete = true
		}
	}
	if !sawMailDelete {
		t.Fatalf("expected mail MX delete: %+v", changes)
	}
	if !sawApexUpdate {
		t.Fatalf("expected apex MX update: %+v", changes)
	}
	if sawADelete {
		t.Fatalf("A must not be deleted")
	}
}

func TestDiffRecordsUpsertOnlyWhenAllowDeletesFalseWithRestrict(t *testing.T) {
	current := []Record{
		{Type: "MX", Name: "@", Content: "old.mail", Priority: 10, ID: "m1"},
		{Type: "MX", Name: "mail", Content: "other.mail", Priority: 20, ID: "m2"},
	}
	desired := []Record{
		{Type: "MX", Name: "@", Content: "mail.example.test", Priority: 10},
	}
	changes := DiffRecordsWithOptions(current, desired, "example.test", DiffOptions{
		AllowDeletes:         false,
		RestrictCurrentTypes: []string{"MX"},
	})
	if CountDeletes(changes) != 0 {
		t.Fatalf("no deletes expected: %+v", changes)
	}
}

// TestDiffRecordsMultipleCurrentMXReplaceMX 复现 Google Workspace 双 MX 场景：
// 同 Type+Name 的多条 current 记录曾经因 identityKey 坍缩而互相覆盖，导致「一键替换
// MX」时旧记录既不 update 也不 delete、静默残留在服务商侧。修复后必须覆盖两条旧 MX
// 记录的每一条（一条 update、一条 delete），不遗漏。
func TestDiffRecordsMultipleCurrentMXReplaceMX(t *testing.T) {
	current := []Record{
		{Type: "MX", Name: "@", Content: "aspmx.l.google.com", Priority: 1, ID: "m1"},
		{Type: "MX", Name: "@", Content: "alt1.aspmx.l.google.com", Priority: 5, ID: "m2"},
	}
	desired := []Record{
		{Type: "MX", Name: "@", Content: "mail.example.test", Priority: 10},
	}
	changes := DiffRecordsWithOptions(current, desired, "example.test", DiffOptions{
		AllowDeletes:         true,
		RestrictCurrentTypes: []string{"MX"},
	})
	if CountDeletes(changes) != 1 {
		t.Fatalf("expected 1 delete, got %d: %+v", CountDeletes(changes), changes)
	}
	if len(changes) != 2 {
		t.Fatalf("expected exactly 2 changes (1 update + 1 delete), got %d: %+v", len(changes), changes)
	}
	seenBefore := map[string]bool{}
	var sawCreate bool
	for _, ch := range changes {
		if ch.Operation == "create" {
			sawCreate = true
		}
		if ch.Before != nil {
			seenBefore[ch.Before.Content] = true
		}
	}
	if sawCreate {
		t.Fatalf("unexpected create: %+v", changes)
	}
	want := map[string]bool{"aspmx.l.google.com": true, "alt1.aspmx.l.google.com": true}
	if len(seenBefore) != len(want) {
		t.Fatalf("expected both old MX records covered, got %+v", seenBefore)
	}
	for k := range want {
		if !seenBefore[k] {
			t.Fatalf("old MX record %q missing from changes: %+v", k, changes)
		}
	}
}

// TestDiffRecordsMultipleCurrentMXPreviewNoDeletes 是 AllowDeletes:false 变体：
// 默认预览不产出 delete，但仍应产出 1 条 update，且不能因为改成分桶匹配而丢失/重复
// 记录。注意：此用例在修复前的旧实现下可能"巧合通过"（坍缩后 curMap/desMap 各剩 1
// 条，CountDeletes==0 与 len(changes)==1 恰好为真，但原因是错的），因此它不是复现测
// 试，只是修复后的行为锁定测试。
func TestDiffRecordsMultipleCurrentMXPreviewNoDeletes(t *testing.T) {
	current := []Record{
		{Type: "MX", Name: "@", Content: "aspmx.l.google.com", Priority: 1, ID: "m1"},
		{Type: "MX", Name: "@", Content: "alt1.aspmx.l.google.com", Priority: 5, ID: "m2"},
	}
	desired := []Record{
		{Type: "MX", Name: "@", Content: "mail.example.test", Priority: 10},
	}
	changes := DiffRecordsWithOptions(current, desired, "example.test", DiffOptions{
		AllowDeletes:         false,
		RestrictCurrentTypes: []string{"MX"},
	})
	if CountDeletes(changes) != 0 {
		t.Fatalf("no deletes expected in preview: %+v", changes)
	}
	if len(changes) != 1 {
		t.Fatalf("expected exactly 1 update, got %d: %+v", len(changes), changes)
	}
	if changes[0].Operation != "update" {
		t.Fatalf("expected update, got %+v", changes[0])
	}
}

// TestDiffRecordsSingleValueContentChangeAlwaysUpdates 是单值记录（1 对 1 桶）的回归
// 用例：Content 变化必须原地产出 update，且不受 AllowDeletes 门控——这是本次分桶改动
// 必须逐字节保留的既有安全语义,防止后续实现把单值路径误导流进二级匹配逻辑。
func TestDiffRecordsSingleValueContentChangeAlwaysUpdates(t *testing.T) {
	current := []Record{
		{Type: "CNAME", Name: "www", Content: "old-target.example.test", ID: "c1"},
	}
	desired := []Record{
		{Type: "CNAME", Name: "www", Content: "new-target.example.test"},
	}
	changes := DiffRecordsWithOptions(current, desired, "example.test", DiffOptions{})
	if len(changes) != 1 {
		t.Fatalf("expected exactly 1 change, got %d: %+v", len(changes), changes)
	}
	if changes[0].Operation != "update" {
		t.Fatalf("expected update without AllowDeletes, got %+v", changes[0])
	}
}
