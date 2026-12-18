package remotesync

import (
	"context"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"jovemail/internal/models"
)

func TestPullGraphBothFoldersAndShortPages(t *testing.T) {
	for _, size := range []int{51, 101} {
		t.Run(strconv.Itoa(size), func(t *testing.T) {
			r, c := graphFixture(t, func(req *http.Request) (*http.Response, error) {
				if strings.Contains(req.URL.Path, "junkemail") {
					return graphReply(200, map[string]any{"value": []graphMessage{{ID: "spam", HasAttachments: true}}})
				}
				start, _ := strconv.Atoi(req.URL.Query().Get("$skiptoken"))
				end := min(start+19, size)
				var rows []graphMessage
				for i := start; i < end; i++ {
					rows = append(rows, graphMessage{ID: strconv.Itoa(i), Subject: "same", BodyPreview: "preview"})
				}
				response := map[string]any{"value": rows}
				if end < size {
					response["@odata.nextLink"] = fmt.Sprintf("https://graph.microsoft.com%s?$skiptoken=%d", req.URL.Path, end)
				}
				return graphReply(200, response)
			})
			for _, expected := range []int{size + 1, 0} {
				result, err := r.PullAll(t.Context(), c.ID, c.OwnerID)
				if err != nil || result.Imported != expected {
					t.Fatalf("imported=%d want=%d err=%v", result.Imported, expected, err)
				}
			}
			var spam models.Message
			if err := r.DB.Where("provider_message_key = ?", fmt.Sprintf("graph:%d:spam", c.ID)).First(&spam).Error; err != nil || !strings.Contains(spam.HeadersJSON, "junk") || !strings.Contains(spam.HeadersJSON, "x-jovemail-has-attachments") {
				t.Fatalf("missing folder/attachment metadata: %v", err)
			}
		})
	}
}

func TestPullGraphPartialFailureResume(t *testing.T) {
	failed := true
	r, c := graphFixture(t, func(req *http.Request) (*http.Response, error) {
		id := "first"
		if strings.Contains(req.URL.Path, "junkemail") {
			if failed {
				return graphReply(500, "upstream detail")
			}
			id = "second"
		}
		return graphReply(200, map[string]any{"value": []graphMessage{{ID: id}}})
	})
	if res, err := r.PullAll(t.Context(), c.ID, c.OwnerID); err == nil || res.Imported != 1 {
		t.Fatalf("partial imported=%d err=%v", res.Imported, err)
	}
	failed = false
	if res, err := r.PullAll(t.Context(), c.ID, c.OwnerID); err != nil || res.Imported != 1 {
		t.Fatalf("resume imported=%d err=%v", res.Imported, err)
	}
}

func TestIMAPSameSubjectAndDateDistinctUID(t *testing.T) {
	db, cipher := newTombstoneSyncDB(t)
	sealed, err := cipher.Seal(t.Name())
	if err != nil {
		t.Fatal(err)
	}
	conn := models.RemoteConnection{OwnerID: 1, ProviderKind: "gmail_imap", Address: "imap@example.test", SecretCipher: sealed}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	r := Runner{DB: db, Secrets: cipher, IMAPFetchFunc: func(string, string, string, int) ([]IMAPMessage, error) {
		return []IMAPMessage{{UIDValidity: 1, UID: 1, Subject: "same", Date: "same"}, {UIDValidity: 1, UID: 2, Subject: "same", Date: "same"}}, nil
	}}
	res, err := r.SyncConnection(t.Context(), conn.ID, conn.OwnerID)
	if err != nil || res.Imported != 2 {
		t.Fatalf("got %d want 2 err=%v", res.Imported, err)
	}
	if res, err := r.PullAll(context.Background(), conn.ID, conn.OwnerID); err != nil || res.Imported != 0 {
		t.Fatalf("reimport=%d err=%v", res.Imported, err)
	}
}

func TestLeaseIMAPUsesOnlyInternalDate(t *testing.T) {
	r, c, a := leaseFixture(t)
	if err := r.DB.Model(&c).Updates(map[string]any{"provider_kind": "microsoft_imap", "secret_kind": "oauth_refresh"}).Error; err != nil {
		t.Fatal(err)
	}
	r.IMAPFetchFunc = func(string, string, string, int) ([]IMAPMessage, error) {
		display := a.AssignedAt.Format(time.RFC1123Z)
		return []IMAPMessage{{UIDValidity: 1, UID: 1, Date: display, Subject: "header-only"}, {UIDValidity: 1, UID: 2, Date: display, Subject: "old", InternalDate: a.AssignedAt.Add(-time.Second)}, {UIDValidity: 1, UID: 3, Date: "", Subject: "current", InternalDate: a.AssignedAt}, {UIDValidity: 1, UID: 4, Date: display, Subject: "end", InternalDate: *a.ExpiresAt}}, nil
	}
	res, err := r.SyncConnection(t.Context(), c.ID, a.UserID)
	if err != nil || res.Imported != 1 {
		t.Fatalf("got %d want 1 err=%v", res.Imported, err)
	}
	var m models.Message
	if err := r.DB.First(&m).Error; err != nil || m.Subject != "current" {
		t.Fatalf("IMAP receipt mismatch: %v", err)
	}
}
