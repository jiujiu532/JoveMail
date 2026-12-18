package remotesync

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"jovemail/internal/models"
)

// 全部请求在 RoundTripper 内结束，不监听端口，不访问上游。
func graphFixture(t *testing.T, roundTrip roundTripFunc) (*Runner, models.RemoteConnection) {
	t.Helper()
	db, cipher := newTombstoneSyncDB(t)
	sealed, err := cipher.Seal(t.Name())
	if err != nil {
		t.Fatal(err)
	}
	conn := models.RemoteConnection{OwnerID: 42, ProviderKind: "microsoft_graph", Address: "fixture@example.test", SecretCipher: sealed, Status: "healthy"}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	return &Runner{DB: db, Secrets: cipher, Graph: &GraphClient{HTTPClient: &http.Client{Transport: roundTrip}},
		GraphTokenFunc: func(context.Context, string, string, string) (TokenRefreshResult, error) {
			return TokenRefreshResult{}, nil
		},
	}, conn
}

func graphReply(code int, value any) (*http.Response, error) {
	body, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	return &http.Response{StatusCode: code, Body: io.NopCloser(strings.NewReader(string(body)))}, nil
}

func TestLiveGraphMergedPages(t *testing.T) {
	for _, tc := range []struct {
		name             string
		inbox, junk, top int
		tied             bool
	}{
		{"interleaved", 25, 25, 25, false}, {"deep", 101, 51, 17, false}, {"empty", 0, 51, 10, false}, {"ties", 73, 61, 15, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			base := time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)
			folders := map[string][]graphMessage{"inbox": {}, "junk": {}}
			var want []string
			for i := 0; i < max(tc.inbox, tc.junk); i++ {
				for j, folder := range []string{"inbox", "junk"} {
					if i >= []int{tc.inbox, tc.junk}[j] {
						continue
					}
					id := fmt.Sprintf("%s-%03d", folder, i)
					at := base.Add(-time.Duration(2*i+j) * time.Minute)
					if tc.tied {
						at = base
					}
					folders[folder] = append(folders[folder], graphMessage{ID: id, ReceivedDateTime: at.Format(time.RFC3339)})
					want = append(want, id)
				}
			}
			if tc.tied {
				slices.Sort(want)
				slices.Reverse(folders["inbox"])
				slices.Reverse(folders["junk"])
			}
			r, conn := graphFixture(t, func(req *http.Request) (*http.Response, error) {
				folder := "inbox"
				if strings.Contains(req.URL.Path, "junkemail") {
					folder = "junk"
				}
				q := req.URL.Query()
				if q.Get("$filter") == "" {
					t.Fatal("dropped filter")
				}
				top, _ := strconv.Atoi(q.Get("$top"))
				skip, _ := strconv.Atoi(q.Get("$skip"))
				if top < 1 || top > 50 {
					t.Fatalf("top=%d", top)
				}
				rows := folders[folder]
				return graphReply(200, map[string]any{"value": rows[min(skip, len(rows)):min(skip+top, len(rows))]})
			})
			var got []string
			for skip := 0; skip <= len(want)+tc.top; skip += tc.top {
				result, err := r.ListLiveMessages(t.Context(), conn.ID, conn.OwnerID, LiveQuery{Folder: "all", Subject: "example", Top: tc.top, Skip: skip})
				if err != nil {
					t.Fatal(PublicErrorMessage(err))
				}
				if len(result.Messages) > tc.top {
					t.Fatalf("page size=%d", len(result.Messages))
				}
				got = append(got, liveIDs(result.Messages)...)
				if len(result.Messages) < tc.top {
					break
				}
			}
			if !slices.Equal(got, want) {
				t.Fatalf("merged %d/%d, first ids %v", len(got), len(want), got[:min(4, len(got))])
			}
		})
	}
}

func TestLiveGraphStopsOnFailedFolderAndTooDeep(t *testing.T) {
	calls := 0
	r, conn := graphFixture(t, func(req *http.Request) (*http.Response, error) {
		calls++
		if strings.Contains(req.URL.Path, "junkemail") {
			return graphReply(503, map[string]string{"error": "private upstream details"})
		}
		return graphReply(200, map[string]any{"value": []graphMessage{{ID: "inbox"}}})
	})
	res, err := r.ListLiveMessages(t.Context(), conn.ID, conn.OwnerID, LiveQuery{Folder: "all"})
	if err == nil || len(res.Messages) != 0 || strings.Contains(PublicErrorMessage(err), "private") {
		t.Fatal("partial folder error was not sanitized")
	}
	calls = 0
	_, err = r.ListLiveMessages(t.Context(), conn.ID, conn.OwnerID, LiveQuery{Folder: "inbox", Skip: 1001})
	if err == nil || calls != 0 {
		t.Fatalf("over-limit skip reached provider %d times", calls)
	}
}

func TestIMAPFolderIdentityAndUTF8(t *testing.T) {
	m := IMAPMessage{UID: 7, Body: strings.Repeat("x", 239) + "中文"}
	a, b := liveFromIMAP(m, "inbox"), liveFromIMAP(m, "junk")
	if a.ProviderMessageID == b.ProviderMessageID {
		t.Error("same UID in two folders collapsed")
	}
	if strings.ToValidUTF8(a.Preview, "") != a.Preview {
		t.Error("preview splits UTF-8")
	}
}

func TestLiveGraphSearchAndFolderContinuation(t *testing.T) {
	calls := 0
	r, c := graphFixture(t, func(req *http.Request) (*http.Response, error) {
		calls++
		q := req.URL.Query()
		if req.Header.Get("ConsistencyLevel") != "eventual" || q.Get("$orderby") != "" || q.Get("$skip") != "" {
			t.Fatal("invalid search request")
		}
		if q.Get("$skiptoken") == "second" {
			return graphReply(200, map[string]any{"value": []graphMessage{{ID: "recent", ReceivedDateTime: "2025-01-03T00:00:00Z"}}})
		}
		if q.Get("$search") != `"test"` {
			t.Fatal("search keyword missing")
		}
		if strings.Contains(req.URL.Path, "junkemail") {
			return graphReply(200, map[string]any{"value": []graphMessage{{ID: "middle", ReceivedDateTime: "2025-01-02T00:00:00Z"}}})
		}
		return graphReply(200, map[string]any{
			"value":           []graphMessage{{ID: "first", ReceivedDateTime: "2025-01-01T00:00:00Z"}},
			"@odata.nextLink": "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skiptoken=second",
		})
	})
	result, err := r.ListLiveMessages(t.Context(), c.ID, c.OwnerID, LiveQuery{Folder: "all", Q: "test", Skip: 1, Top: 1})
	if err != nil || calls != 3 || !slices.Equal(liveIDs(result.Messages), []string{"middle"}) {
		t.Fatalf("search calls=%d err=%v ids=%v", calls, err, liveIDs(result.Messages))
	}
}

func TestGraphContinuationRejectsInvalidTargetsAndCycles(t *testing.T) {
	for _, tc := range []struct {
		name  string
		link  string
		calls int
	}{
		{"wrong-folder", "https://graph.microsoft.com/v1.0/me/mailFolders/junkemail/messages?$skip=1", 1},
		{"wrong-host", "https://other.example.test/v1.0/me/mailFolders('inbox')/messages?$skip=1", 1},
		{"loop", "", 3},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			r, c := graphFixture(t, func(req *http.Request) (*http.Response, error) {
				calls++
				if calls > tc.calls {
					t.Fatal("invalid continuation requested")
				}
				next := tc.link
				if next == "" {
					next = fmt.Sprintf("https://graph.microsoft.com%s?$skiptoken=%d", req.URL.Path, calls%2)
				}
				return graphReply(200, map[string]any{"value": []graphMessage{{ID: strconv.Itoa(calls)}}, "@odata.nextLink": next})
			})
			result, err := r.ListLiveMessages(t.Context(), c.ID, c.OwnerID, LiveQuery{Folder: "inbox"})
			if !errors.Is(err, ErrIncompletePage) || calls != tc.calls || len(result.Messages) != 0 {
				t.Fatalf("calls=%d err=%v", calls, err)
			}
		})
	}
}
