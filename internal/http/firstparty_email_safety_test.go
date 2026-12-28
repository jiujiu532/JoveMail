package httpapi

import (
	"encoding/json"
	"errors"
	"net/http"
	"testing"
	"time"

	"jovemail/internal/models"

	"gorm.io/gorm"
)

func TestClearEmailsRejectsRecreatedMailbox(t *testing.T) {
	db := httpTestDB(t)
	user := createShareTestUser(t, db, "owner@example.test")
	d := createShareTestDomain(t, db, "shared.test", models.DomainModePublic, nil)
	old := createShareTestMailbox(t, db, user, d, "inbox@shared.test")
	router := testRouter(t, db)
	session := cookieHeaders(loginShareTestUser(t, router, user.Email).Result().Cookies())
	_, key := createScopedTestKey(t, router, session, models.APIKeyScope{Operations: []string{"clearEmails"}, AllResources: true})
	path := "/api/emails/clear?email=" + old.Email
	confirmed := path + "&mailbox_id=" + uintPath(old.ID)

	// 请求还在途中，同一用户已释放旧箱并重新申请了原地址。
	if err := db.Delete(&old).Error; err != nil {
		t.Fatal(err)
	}
	current := createShareTestMailbox(t, db, user, d, old.Email)
	if old.ID != 1 || current.ID != 2 {
		t.Fatalf("expected mailbox 1 -> 2, got %d -> %d", old.ID, current.ID)
	}
	msg := createShareTestMessage(t, db, "replacement", current.Email, d, false)
	scopeRequest(t, router, http.MethodDelete, confirmed, nil, session, 409)
	scopeRequest(t, router, http.MethodDelete, confirmed, nil, key, 409)
	scopeRequest(t, router, http.MethodDelete, path, nil, session, 409)
	scopeRequest(t, router, http.MethodDelete, path+"&mailbox_id=0", nil, key, 409)
	for _, invalid := range []string{"", "bad", "-1", "2&mailbox_id=1"} {
		scopeRequest(t, router, http.MethodDelete, path+"&mailbox_id="+invalid, nil, key, 400)
	}
	if err := db.First(&models.Message{}, "id = ?", msg.ID).Error; err != nil {
		t.Fatalf("new mail lost: %v", err)
	}
	scopeRequest(t, router, http.MethodDelete, path+"&mailbox_id="+uintPath(current.ID), nil, session, 200)
	if err := db.Unscoped().First(&models.Message{}, "id = ?", msg.ID).Error; !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("confirmed message not removed: %v", err)
	}
}

func TestClearEmailsPrivateCatchAllCannotFollowMailbox(t *testing.T) {
	db := httpTestDB(t)
	user := createShareTestUser(t, db, "owner@example.test")
	d := createShareTestDomain(t, db, "private.test", models.DomainModePrivate, &user.ID)
	const email = "catch@private.test"
	msg := createShareTestMessage(t, db, "catch-all", email, d, false)
	if err := db.Model(&msg).Update("owner_id", user.ID).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	session := cookieHeaders(loginShareTestUser(t, router, user.Email).Result().Cookies())
	const path = "/api/emails/clear?email=" + email + "&mailbox_id=0"
	scopeRequest(t, router, http.MethodDelete, path, nil, session, 200)
	if err := db.Unscoped().First(&models.Message{}, "id = ?", msg.ID).Error; !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("catch-all message not removed: %v", err)
	}
	createShareTestMailbox(t, db, user, d, email)
	fresh := createShareTestMessage(t, db, "new-box", email, d, false)
	scopeRequest(t, router, http.MethodDelete, path, nil, session, 409)
	if err := db.First(&models.Message{}, "id = ?", fresh.ID).Error; err != nil {
		t.Fatalf("new mailbox affected by catch-all clear: %v", err)
	}
}

type nextEmailTestResult struct {
	HasEmail bool              `json:"has_email"`
	Message  *MessageDetailDTO `json:"message"`
}

func TestNextEmailRetriesAfterAttachmentReadFailure(t *testing.T) {
	db := httpTestDB(t)
	user := createShareTestUser(t, db, "owner@example.test")
	d := createShareTestDomain(t, db, "shared.test", models.DomainModePublic, nil)
	box := createShareTestMailbox(t, db, user, d, "inbox@shared.test")
	msg := createShareTestMessage(t, db, "retry", box.Email, d, false)
	attachment := models.MessageAttachment{ID: "part-1", MessageID: msg.ID, Sequence: 1, Filename: "report.txt"}
	if err := db.Create(&attachment).Error; err != nil {
		t.Fatal(err)
	}
	router := testRouter(t, db)
	session := cookieHeaders(loginShareTestUser(t, router, user.Email).Result().Cookies())
	_, key := createScopedTestKey(t, router, session, models.APIKeyScope{Operations: []string{"nextEmail"}, MailboxIDs: []uint{box.ID}})
	path := "/api/emails/next?email=" + box.Email
	failOnce := true
	if err := db.Callback().Query().Before("gorm:query").Register("test:fail_attachment_read", func(tx *gorm.DB) {
		if failOnce && tx.Statement.Table == "message_attachments" {
			failOnce = false
			tx.AddError(errors.New("attachment read unavailable"))
		}
	}); err != nil {
		t.Fatal(err)
	}
	scopeRequest(t, router, http.MethodGet, path, nil, key, 500)
	var stored models.Message
	if err := db.First(&stored, "id = ?", msg.ID).Error; err != nil || stored.Seen {
		t.Fatalf("failed read consumed message: seen=%v err=%v", stored.Seen, err)
	}
	next := func() nextEmailTestResult {
		return decodeShareEnvelope[nextEmailTestResult](t, scopeRequest(t, router, http.MethodGet, path, nil, key, 200)).Data
	}
	retry := next()
	if !retry.HasEmail || retry.Message == nil || retry.Message.ID != msg.ID || !retry.Message.Seen ||
		len(retry.Message.Attachments) != 1 || retry.Message.Attachments[0].ID != attachment.ID {
		t.Fatal("retry did not return the original message with its attachment")
	}
	if empty := next(); empty.HasEmail || empty.Message != nil {
		t.Fatal("message was claimed twice")
	}
}

func TestNextEmailClaimContention(t *testing.T) {
	for _, tc := range []struct {
		name       string
		messages   int
		lostClaims int
		wantStatus int
	}{
		{"sixth message available", 6, 5, http.StatusOK},
		{"still unread after retry limit", 7, 6, http.StatusConflict},
		{"last message taken at retry limit", 6, 6, http.StatusOK},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := httpTestDB(t)
			user := createShareTestUser(t, db, "owner@example.test")
			d := createShareTestDomain(t, db, "shared.test", models.DomainModePublic, nil)
			box := createShareTestMailbox(t, db, user, d, "inbox@shared.test")
			for i := 1; i <= tc.messages; i++ {
				createShareTestMessage(t, db, uintPath(uint(i)), box.Email, d, false)
			}
			// 同址的远程副本不能被领取，也不能让空箱误报冲突。
			remote := createShareTestMessage(t, db, "remote", box.Email, d, false)
			if err := db.Model(&remote).Update("remote_connection_id", 1).Error; err != nil {
				t.Fatal(err)
			}
			router := testRouter(t, db)
			session := cookieHeaders(loginShareTestUser(t, router, user.Email).Result().Cookies())
			keyID, key := createScopedTestKey(t, router, session, models.APIKeyScope{Operations: []string{"nextEmail"}, MailboxIDs: []uint{box.ID}})
			path := "/api/emails/next?email=" + box.Email

			// 每次读取候选后让另一个领取者先写入，稳定触发真实的条件更新冲突。
			lost := 0
			if err := db.Callback().Query().After("gorm:query").Register("test:claim_candidate", func(tx *gorm.DB) {
				msg, ok := tx.Statement.Dest.(*models.Message)
				if !ok || tx.RowsAffected != 1 || lost >= tc.lostClaims {
					return
				}
				if err := db.Model(&models.Message{}).Where("id = ?", msg.ID).UpdateColumn("seen", true).Error; err != nil {
					t.Fatal(err)
				}
				lost++
			}); err != nil {
				t.Fatal(err)
			}
			body := scopeRequest(t, router, http.MethodGet, path, nil, key, tc.wantStatus)
			if lost != tc.lostClaims {
				t.Fatalf("lost %d claims, want %d", lost, tc.lostClaims)
			}
			if tc.wantStatus == http.StatusConflict {
				var conflict envelope
				if err := json.Unmarshal(body, &conflict); err != nil {
					t.Fatal(err)
				}
				if conflict.Success || conflict.Data != nil || conflict.Error != "email claim conflict, please retry" {
					t.Fatal("expected a retryable claim conflict without message data")
				}
				assertMeterState(t, db, &models.APIKey{ID: keyID, OwnerID: &user.ID}, 0, 0)
				body = scopeRequest(t, router, http.MethodGet, path, nil, key, http.StatusOK)
			}
			if tc.messages > tc.lostClaims {
				got := decodeShareEnvelope[nextEmailTestResult](t, body).Data
				if !got.HasEmail || got.Message == nil || got.Message.ID != "1" || !got.Message.Seen {
					t.Fatalf("expected remaining message 1 after %d lost claims, has_email=%v", lost, got.HasEmail)
				}
				body = scopeRequest(t, router, http.MethodGet, path, nil, key, http.StatusOK)
			}
			if empty := decodeShareEnvelope[nextEmailTestResult](t, body).Data; empty.HasEmail || empty.Message != nil {
				t.Fatal("expected no more eligible unread messages")
			}
		})
	}
}

func TestNextEmailConcurrentClaimIsUnique(t *testing.T) {
	db := httpTestDB(t)
	user := createShareTestUser(t, db, "owner@example.test")
	d := createShareTestDomain(t, db, "shared.test", models.DomainModePublic, nil)
	box := createShareTestMailbox(t, db, user, d, "inbox@shared.test")
	msg := createShareTestMessage(t, db, "contended", box.Email, d, false)
	router := testRouter(t, db)
	session := cookieHeaders(loginShareTestUser(t, router, user.Email).Result().Cookies())
	// 两个请求均已读到同一封未读信和附件，再放行条件更新。
	ready := make(chan struct{}, 2)
	release := make(chan struct{})
	if err := db.Callback().Query().After("gorm:query").Register("test:wait_for_both_claims", func(tx *gorm.DB) {
		if tx.Statement.Table == "message_attachments" {
			ready <- struct{}{}
			<-release
		}
	}); err != nil {
		t.Fatal(err)
	}
	results := make(chan string, 2)
	for range 2 {
		go func() {
			res := perform(router, http.MethodGet, "/api/emails/next?email="+box.Email, nil, session)
			var response shareEnvelope[nextEmailTestResult]
			if res.Code != http.StatusOK || json.Unmarshal(res.Body.Bytes(), &response) != nil {
				results <- "failed"
			} else if response.Data.HasEmail && response.Data.Message != nil && response.Data.Message.ID == msg.ID {
				results <- "claimed"
			} else if !response.Data.HasEmail && response.Data.Message == nil {
				results <- "empty"
			} else {
				results <- "invalid"
			}
		}()
	}
	for range 2 {
		select {
		case <-ready:
		case <-time.After(5 * time.Second):
			close(release)
			t.Fatal("requests did not reach the claim barrier")
		}
	}
	close(release)
	first, second := <-results, <-results
	if (first != "claimed" || second != "empty") && (first != "empty" || second != "claimed") {
		t.Fatalf("claim outcomes: %s, %s", first, second)
	}
}
