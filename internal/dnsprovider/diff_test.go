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
