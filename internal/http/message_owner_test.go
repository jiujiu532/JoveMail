package httpapi

import (
	"testing"

	"jovemail/internal/messagekit"
	"jovemail/internal/models"
)

func TestScopeInboxMessagesForOwnerExcludesRemoteMessages(t *testing.T) {
	db := httpTestDB(t)
	ownerID := uint(1)
	connectionID := uint(2)
	local := models.Message{ID: "local-message", OwnerID: &ownerID, Recipient: "owner@private.test"}
	remote := models.Message{ID: "remote-message", OwnerID: &ownerID, Recipient: "owner@private.test", RemoteConnectionID: &connectionID}
	if err := db.Create(&local).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&remote).Error; err != nil {
		t.Fatal(err)
	}

	var messages []models.Message
	handler := &Handler{DB: db}
	owner := messagekit.OwnerInfo{OwnerID: ownerID, Source: messagekit.OwnerSourcePrivateDomain}
	if err := handler.scopeInboxMessagesForOwner(db, local.Recipient, owner).Find(&messages).Error; err != nil {
		t.Fatal(err)
	}
	if len(messages) != 1 || messages[0].ID != local.ID {
		t.Fatalf("local inbox messages = %#v, want only %q", messages, local.ID)
	}
}

func TestScopeInboxMessagesForMailboxExcludesRemoteMessages(t *testing.T) {
	db := httpTestDB(t)
	ownerID := uint(1)
	mailbox := models.Mailbox{OwnerID: ownerID, Email: "owner@private.test"}
	if err := db.Create(&mailbox).Error; err != nil {
		t.Fatal(err)
	}
	connectionID := uint(2)
	local := models.Message{ID: "local-message", OwnerID: &ownerID, MailboxID: &mailbox.ID, Recipient: mailbox.Email}
	remote := models.Message{ID: "remote-message", OwnerID: &ownerID, MailboxID: &mailbox.ID, Recipient: mailbox.Email, RemoteConnectionID: &connectionID}
	if err := db.Create(&local).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&remote).Error; err != nil {
		t.Fatal(err)
	}

	var messages []models.Message
	handler := &Handler{DB: db}
	if err := handler.scopeInboxMessagesForMailbox(db, mailbox).Find(&messages).Error; err != nil {
		t.Fatal(err)
	}
	if len(messages) != 1 || messages[0].ID != local.ID {
		t.Fatalf("mailbox inbox messages = %#v, want only %q", messages, local.ID)
	}
}
