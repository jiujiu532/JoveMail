package smtpserver

import (
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"jovemail/internal/auth"
	"jovemail/internal/config"
	httpapi "jovemail/internal/http"
	"jovemail/internal/localday"
	"jovemail/internal/mailstore"
	"jovemail/internal/models"
	"jovemail/internal/spool"
)

func TestAcceptedAttachmentsSurviveWorkerPolicyChange(t *testing.T) {
	for _, tc := range []struct {
		name, content string
		workerLimit   int64
	}{
		{"empty.tmp", "", 16},
		{"accepted.txt", "sample", 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			session, db := newSMTPTestSession(t, config.Config{MaxMessageBytes: 4096, MaxAttachmentBytes: 16})
			if err := db.AutoMigrate(&models.InboundSpoolItem{}, &models.ExtractorRule{}, &models.ExtractionResult{}); err != nil {
				t.Fatal(err)
			}
			store, err := mailstore.New(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			session.service.MailStore = store
			raw := "From: sender@example.test\r\nSubject: file\r\nMIME-Version: 1.0\r\n" +
				"Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nbody\r\n" +
				"--b\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=" + tc.name + "\r\n\r\n" + tc.content + "\r\n--b--\r\n"
			if err := session.Data(strings.NewReader(raw)); err != nil {
				t.Fatal(err)
			}
			worker := spool.Processor{DB: db, Store: store, MaxMessageBytes: 4096, MaxAttachmentBytes: tc.workerLimit}
			if ok, err := worker.ProcessOne(t.Context()); !ok || err != nil {
				t.Fatalf("process = %v, %v", ok, err)
			}
			var att models.MessageAttachment
			if err := db.First(&att).Error; err != nil || att.StorageKey == "" || att.Filename != tc.name || att.SizeBytes != int64(len(tc.content)) || att.SHA256 != fmt.Sprintf("%x", sha256.Sum256([]byte(tc.content))) {
				t.Fatalf("incomplete attachment: key = %q, size = %d, err = %v", att.StorageKey, att.SizeBytes, err)
			}
			// 直接调用已注册的下载路由，使用隔离的内存会话，不启动监听器。
			sessions := auth.NewSessionService("")
			cookie, err := sessions.Create(session.recipients[0].OwnerID, models.UserRoleUser, time.Hour)
			if err != nil {
				t.Fatal(err)
			}
			handler := &httpapi.Handler{DB: db, Resolver: session.service.Resolver, Sessions: sessions, MailStore: store}
			handler.SetCalendar(localday.SystemLocal())
			router := httpapi.NewRouter(handler)
			req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/email/"+att.MessageID+"/attachments/"+att.ID, nil)
			req.AddCookie(&http.Cookie{Name: "jovemail_session", Value: cookie})
			resp := httptest.NewRecorder()
			router.ServeHTTP(resp, req)
			if resp.Code != http.StatusOK || !strings.Contains(resp.Header().Get("Content-Disposition"), tc.name) || resp.Body.String() != tc.content {
				t.Fatalf("download status = %d, bytes = %d", resp.Code, resp.Body.Len())
			}
		})
	}
}

func TestDeliveryEvidenceAndTimestamps(t *testing.T) {
	for _, mode := range []string{"spool", "sync"} {
		t.Run(mode, func(t *testing.T) {
			session, db := newSMTPTestSession(t, config.Config{MaxMessageBytes: 4096, MessageRetention: 4 * time.Hour})
			if err := db.AutoMigrate(&models.InboundSpoolItem{}, &models.ExtractorRule{}, &models.ExtractionResult{}); err != nil {
				t.Fatal(err)
			}
			now := time.Now().In(time.FixedZone("test", 8*3600))
			db.NowFunc = func() time.Time { return now }
			expires := now.Add(time.Hour)
			recipient := session.recipients[0]
			if err := db.Model(&models.Mailbox{}).Where("id = ?", *recipient.MailboxID).Update("expires_at", expires).Error; err != nil {
				t.Fatal(err)
			}
			store := &batchStore{raw: make(map[string][]byte)}
			if mode == "spool" {
				session.service.MailStore = store
			}
			if err := session.Data(strings.NewReader("From: sender@example.test\r\nSubject: sample\r\nMessage-ID: <sample@example.test>\r\n\r\nbody\r\n")); err != nil {
				t.Fatal(err)
			}
			checkUTC := func(field string, got, want time.Time) {
				t.Helper()
				if _, offset := got.Zone(); offset != 0 || !got.Equal(want) {
					t.Errorf("%s = %v, want %v", field, got, want.UTC())
				}
			}
			if mode == "spool" {
				worker := spool.Processor{DB: db, Store: store}
				if ok, err := worker.ProcessOne(t.Context()); !ok || err != nil {
					t.Fatalf("process = %v, %v", ok, err)
				}
				var item models.InboundSpoolItem
				if err := db.First(&item).Error; err != nil || item.MailboxExpiresAt == nil {
					t.Fatalf("missing spool snapshot: %v", err)
				}
				checkUTC("spool.created_at", item.CreatedAt, now)
				checkUTC("spool.updated_at", item.UpdatedAt, now)
				checkUTC("spool.mailbox_expires_at", *item.MailboxExpiresAt, expires)
			}
			var msg models.Message
			if err := db.First(&msg).Error; err != nil || msg.AcceptedAt == nil {
				t.Fatalf("missing message: %v", err)
			}
			checkUTC("created_at", msg.CreatedAt, now)
			checkUTC("accepted_at", *msg.AcceptedAt, now)
			checkUTC("expires_at", msg.ExpiresAt, expires)
			var evidence models.DeliveryEvidence
			if err := db.Where("message_id = ?", msg.ID).First(&evidence).Error; err != nil || evidence.OwnerID != recipient.OwnerID || evidence.MailboxID != *recipient.MailboxID || evidence.Fingerprint == "" {
				t.Fatalf("missing delivery evidence: %v", err)
			}
			checkUTC("evidence.accepted_at", evidence.AcceptedAt, now)
		})
	}
}
