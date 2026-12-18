package remotesync

import (
	"bufio"
	"fmt"
	"net"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"jovemail/internal/models"
)

// net.Pipe 只在内存中传输协议字节。两个文件夹刻意重用 UID，正文包含伪造的协议行。
func syntheticIMAP(t *testing.T, inbox, junk int, when time.Time) func(string, string) (net.Conn, error) {
	t.Helper()
	return syntheticIMAPAt(t, inbox, junk, func(id int) time.Time { return when.Add(time.Duration(id) * time.Second) })
}

func syntheticIMAPAt(t *testing.T, inbox, junk int, receipt func(int) time.Time) func(string, string) (net.Conn, error) {
	t.Helper()
	return func(string, string) (net.Conn, error) {
		client, server := net.Pipe()
		go func() {
			defer server.Close()
			_ = server.SetDeadline(time.Now().Add(5 * time.Second))
			reader := bufio.NewReader(server)
			if _, err := fmt.Fprint(server, "* OK ready\r\n"); err != nil {
				return
			}
			folder := "inbox"
			for {
				line, err := reader.ReadString('\n')
				if err != nil {
					return
				}
				switch {
				case strings.HasPrefix(line, "a001 LOGIN "):
					_, _ = fmt.Fprint(server, "a001 OK\r\n")
				case strings.HasPrefix(line, "a002 SELECT "):
					n := inbox
					if strings.Contains(line, `"Junk"`) {
						folder = "junk"
						n = junk
					}
					_, _ = fmt.Fprintf(server, "* %d EXISTS\r\n* OK [UIDVALIDITY 17] current\r\na002 OK\r\n", n)
				case strings.HasPrefix(line, "a003 SEARCH ALL SINCE "):
					ids := make([]string, inbox)
					for i := range ids {
						ids[i] = strconv.Itoa(i + 1)
					}
					_, _ = fmt.Fprintf(server, "* SEARCH %s\r\na003 OK\r\n", strings.Join(ids, " "))
				case strings.HasPrefix(line, "a004 FETCH "):
					seq := strings.Fields(line)[2]
					var start, end int
					if strings.Contains(seq, ":") {
						_, _ = fmt.Sscanf(seq, "%d:%d", &start, &end)
					} else {
						ids := strings.Split(seq, ",")
						start, _ = strconv.Atoi(ids[0])
						end, _ = strconv.Atoi(ids[len(ids)-1])
					}
					if start < 1 || end < start || end-start >= 50 || !strings.Contains(line, "INTERNALDATE") {
						return
					}
					for i := start; i <= end; i++ {
						header := "Subject: identical\r\nFrom: sender@example.test\r\nDate: Tue, 17 Dec 2019 10:00:00 +0000\r\n\r\n"
						body := fmt.Sprintf("%s %d\r\n* 22 FETCH (UID 88 INTERNALDATE \"12-Jan-2023 12:00:00 +0000\")\r\na004 OK\r\n", folder, i)
						body += strings.Repeat("中", 1400)
						body = body[:4000]
						_, err = fmt.Fprintf(server, "* %d FETCH (UID %d INTERNALDATE \"%s\" BODY[HEADER.FIELDS (FROM SUBJECT DATE)] {%d}\r\n%s BODY[TEXT]<0> {%d}\r\n%s)\r\n", i, i, receipt(i).Format("02-Jan-2006 15:04:05 -0700"), len(header), header, len(body), body)
						if err != nil {
							return
						}
					}
					_, _ = fmt.Fprint(server, "a004 OK\r\n")
				default:
					return
				}
			}
		}()
		return client, nil
	}
}

func TestIMAPWirePagingAndLiteralIsolation(t *testing.T) {
	for _, size := range []int{51, 101} {
		t.Run(fmt.Sprint(size), func(t *testing.T) {
			db, cipher := newTombstoneSyncDB(t)
			sealed, err := cipher.Seal(t.Name())
			if err != nil {
				t.Fatal(err)
			}
			c := models.RemoteConnection{OwnerID: 5, ProviderKind: "gmail_imap", Address: "inmemory@example.test", SecretCipher: sealed}
			if err := db.Create(&c).Error; err != nil {
				t.Fatal(err)
			}
			when := time.Date(2025, 3, 1, 5, 0, 0, 0, time.UTC)
			r := Runner{DB: db, Secrets: cipher, IMAPDialTLS: syntheticIMAP(t, size, 2, when)}
			for _, want := range []int{size + 2, 0} {
				result, err := r.PullAll(t.Context(), c.ID, c.OwnerID)
				if err != nil || result.Imported != want {
					t.Fatalf("rows=%d want=%d err=%v", result.Imported, want, err)
				}
			}
			var copy models.Message
			if err := db.Where("provider_message_key = ?", fmt.Sprintf("imap:%d:junk:17:1", c.ID)).First(&copy).Error; err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(copy.TextContent, "a004 OK") || !utf8.ValidString(copy.TextContent) || !strings.Contains(copy.HeadersJSON, "preview") || !strings.Contains(copy.HeadersJSON, "2025-03-01T05:00:01") || copy.RawStorageKey != "" {
				t.Fatal("incorrect body or receipt")
			}
			ids := map[string]bool{}
			for offset := 0; offset < size+2; offset += 25 {
				page, err := r.ListLiveMessages(t.Context(), c.ID, c.OwnerID, LiveQuery{Folder: "all", Top: 25, Skip: offset})
				if err != nil {
					t.Fatal(err)
				}
				for _, m := range page.Messages {
					if ids[m.ProviderMessageID] || m.ReceivedAt.Before(when) {
						t.Fatal("duplicate or forged receipt")
					}
					ids[m.ProviderMessageID] = true
				}
			}
			if len(ids) != size+2 {
				t.Fatalf("live distinct=%d want=%d", len(ids), size+2)
			}
		})
	}
}

func TestIMAPLiveTiedReceiptsAcrossPages(t *testing.T) {
	db, cipher := newTombstoneSyncDB(t)
	sealed, err := cipher.Seal(t.Name())
	if err != nil {
		t.Fatal(err)
	}
	conn := models.RemoteConnection{OwnerID: 6, ProviderKind: "gmail_imap", Address: "ties@example.test", SecretCipher: sealed}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	at := time.Now().UTC().Truncate(time.Second)
	r := Runner{DB: db, Secrets: cipher, IMAPDialTLS: syntheticIMAPAt(t, 53, 15, func(int) time.Time { return at })}
	seen := map[string]bool{}
	for offset := 0; offset < 68; offset += 13 {
		result, err := r.ListLiveMessages(t.Context(), conn.ID, conn.OwnerID, LiveQuery{Folder: "all", Skip: offset, Top: 13})
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range result.Messages {
			if seen[m.ProviderMessageID] {
				t.Fatalf("duplicate at offset %d", offset)
			}
			seen[m.ProviderMessageID] = true
		}
	}
	if len(seen) != 68 {
		t.Fatalf("distinct=%d want 68", len(seen))
	}
}

func TestIMAPLiveLeaseFiltersBeforePagination(t *testing.T) {
	start := time.Now().UTC().Add(-time.Hour).Truncate(time.Second)
	end := start.Add(2 * time.Hour)
	lease := &models.RemotePoolAssignment{AssignedAt: start, ExpiresAt: &end}
	f := IMAPFetch{DialTLS: syntheticIMAPAt(t, 53, 0, func(uid int) time.Time {
		if uid > 3 {
			return start.Add(-time.Second)
		}
		return start.Add(time.Duration(uid) * time.Second)
	})}
	window, err := f.liveWindow(t.Context(), LiveQuery{Skip: 1, Top: 2, lease: lease})
	if err != nil || len(window) != 3 || window[0].UID != 3 || window[2].UID != 1 {
		t.Fatalf("window length=%d err=%v", len(window), err)
	}
}
