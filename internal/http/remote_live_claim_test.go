package httpapi

import (
	"encoding/json"
	"net/http"
	"sync"
	"testing"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/remotesync"
)

func TestNextRemoteMailLiveClaimNoDuplicateAndExpiry(t *testing.T) {
	handler, user, _ := newRemoteHandlerTest(t)
	if err := handler.DB.AutoMigrate(&models.RemoteLiveMailClaim{}); err != nil {
		t.Fatal(err)
	}
	ownerID := user.ID
	conn := models.RemoteConnection{OwnerID: ownerID, ProviderKind: "gmail_imap", Address: "main@gmail.com", Status: "healthy", SecretCipher: "test-secret", SecretKind: "app_password"}
	if err := handler.DB.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	handler.remoteSyncRunnerHook = func(runner *remotesync.Runner) {
		runner.IMAPFetchFunc = func(host, userName, pass string, limit int) ([]remotesync.IMAPMessage, error) {
			return []remotesync.IMAPMessage{
				{UID: 101, From: "a@b.c", Subject: "first", Date: "Mon, 1 Jan 2026 00:00:00 +0000", Body: "one"},
				{UID: 102, From: "a@b.c", Subject: "second", Date: "Mon, 1 Jan 2026 01:00:00 +0000", Body: "two"},
			}, nil
		}
	}

	// 连续两次 next：不应返回同一封 live 邮件。
	context1, recorder1 := remoteContext(http.MethodGet, "/api/remote-mail/next?email=main@gmail.com", nil, user)
	handler.nextRemoteMail(context1)
	if recorder1.Code != http.StatusOK {
		t.Fatalf("first next status=%d body=%s", recorder1.Code, recorder1.Body.String())
	}
	var env1 struct {
		Data struct {
			HasEmail bool   `json:"has_email"`
			Source   string `json:"source"`
			Message  struct {
				ProviderMessageID string `json:"provider_message_id"`
			} `json:"message"`
		} `json:"data"`
	}
	if err := json.Unmarshal(recorder1.Body.Bytes(), &env1); err != nil {
		t.Fatal(err)
	}
	if !env1.Data.HasEmail || env1.Data.Source != "live" || env1.Data.Message.ProviderMessageID == "" {
		t.Fatalf("first live claim unexpected: %#v body=%s", env1.Data, recorder1.Body.String())
	}
	firstID := env1.Data.Message.ProviderMessageID

	context2, recorder2 := remoteContext(http.MethodGet, "/api/remote-mail/next?email=main@gmail.com", nil, user)
	handler.nextRemoteMail(context2)
	if recorder2.Code != http.StatusOK {
		t.Fatalf("second next status=%d body=%s", recorder2.Code, recorder2.Body.String())
	}
	var env2 struct {
		Data struct {
			HasEmail bool   `json:"has_email"`
			Source   string `json:"source"`
			Message  struct {
				ProviderMessageID string `json:"provider_message_id"`
			} `json:"message"`
		} `json:"data"`
	}
	if err := json.Unmarshal(recorder2.Body.Bytes(), &env2); err != nil {
		t.Fatal(err)
	}
	if !env2.Data.HasEmail || env2.Data.Source != "live" {
		t.Fatalf("second should claim another live mail: %#v body=%s", env2.Data, recorder2.Body.String())
	}
	if env2.Data.Message.ProviderMessageID == firstID {
		t.Fatalf("second next returned same provider_message_id %q", firstID)
	}

	// 第三次：两封都已 claim → has_email=false
	context3, recorder3 := remoteContext(http.MethodGet, "/api/remote-mail/next?email=main@gmail.com", nil, user)
	handler.nextRemoteMail(context3)
	var env3 struct {
		Data struct {
			HasEmail bool `json:"has_email"`
		} `json:"data"`
	}
	_ = json.Unmarshal(recorder3.Body.Bytes(), &env3)
	if env3.Data.HasEmail {
		t.Fatalf("third next should be empty after both claimed: %s", recorder3.Body.String())
	}

	// 过期后可重新交付
	if err := handler.DB.Model(&models.RemoteLiveMailClaim{}).
		Where("remote_connection_id = ? AND provider_message_id = ?", conn.ID, firstID).
		Update("expires_at", time.Now().Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	context4, recorder4 := remoteContext(http.MethodGet, "/api/remote-mail/next?email=main@gmail.com", nil, user)
	handler.nextRemoteMail(context4)
	var env4 struct {
		Data struct {
			HasEmail bool `json:"has_email"`
			Message  struct {
				ProviderMessageID string `json:"provider_message_id"`
			} `json:"message"`
		} `json:"data"`
	}
	_ = json.Unmarshal(recorder4.Body.Bytes(), &env4)
	if !env4.Data.HasEmail || env4.Data.Message.ProviderMessageID != firstID {
		t.Fatalf("expired claim should redeliver first mail: %#v body=%s", env4.Data, recorder4.Body.String())
	}
}

func TestNextRemoteMailLiveClaimConcurrentOnlyOneWins(t *testing.T) {
	handler, user, _ := newRemoteHandlerTest(t)
	if err := handler.DB.AutoMigrate(&models.RemoteLiveMailClaim{}); err != nil {
		t.Fatal(err)
	}
	ownerID := user.ID
	conn := models.RemoteConnection{OwnerID: ownerID, ProviderKind: "gmail_imap", Address: "main@gmail.com", Status: "healthy", SecretCipher: "test-secret", SecretKind: "app_password"}
	if err := handler.DB.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	handler.remoteSyncRunnerHook = func(runner *remotesync.Runner) {
		runner.IMAPFetchFunc = func(host, userName, pass string, limit int) ([]remotesync.IMAPMessage, error) {
			return []remotesync.IMAPMessage{
				{UID: 201, From: "a@b.c", Subject: "only", Date: "Mon, 1 Jan 2026 00:00:00 +0000", Body: "one"},
			}, nil
		}
	}

	var (
		wg      sync.WaitGroup
		mu      sync.Mutex
		hasTrue int
		ids     []string
	)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			context, recorder := remoteContext(http.MethodGet, "/api/remote-mail/next?email=main@gmail.com", nil, user)
			handler.nextRemoteMail(context)
			var env struct {
				Data struct {
					HasEmail bool `json:"has_email"`
					Message  struct {
						ProviderMessageID string `json:"provider_message_id"`
					} `json:"message"`
				} `json:"data"`
			}
			_ = json.Unmarshal(recorder.Body.Bytes(), &env)
			mu.Lock()
			defer mu.Unlock()
			if env.Data.HasEmail {
				hasTrue++
				ids = append(ids, env.Data.Message.ProviderMessageID)
			}
		}()
	}
	wg.Wait()
	if hasTrue != 1 {
		t.Fatalf("expected exactly one concurrent live claim, got %d ids=%v", hasTrue, ids)
	}
}
