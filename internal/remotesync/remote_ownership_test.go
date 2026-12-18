package remotesync

import (
	"context"
	"testing"

	"jovemail/internal/models"
	"jovemail/internal/secret"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func TestSyncGmailImportsMessageOwnedByConnection(t *testing.T) {
	// Given: an owner-scoped Gmail connection.
	db, err := gorm.Open(sqlite.Open("file:remote-ownership?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&models.RemoteConnection{}, &models.Message{}, &models.RemoteMessageTombstone{}); err != nil {
		t.Fatal(err)
	}
	cipher, err := secret.New("unit-test-secret-key")
	if err != nil {
		t.Fatal(err)
	}
	ciphertext, err := cipher.Seal("app-password")
	if err != nil {
		t.Fatal(err)
	}
	connection := models.RemoteConnection{OwnerID: 17, ProviderKind: "gmail_imap", Address: "owner@gmail.com", SecretCipher: ciphertext, SecretKind: "app_password"}
	if err := db.Create(&connection).Error; err != nil {
		t.Fatal(err)
	}
	runner := &Runner{DB: db, Secrets: cipher, IMAPFetchFunc: func(_, _, _ string, _ int) ([]IMAPMessage, error) {
		return []IMAPMessage{{UID: 1, UIDValidity: 1, From: "sender@example.test", Subject: "owned", Date: "today"}}, nil
	}}

	// When: the connection is synchronized.
	if _, err := runner.SyncConnection(context.Background(), connection.ID, connection.OwnerID); err != nil {
		t.Fatal(err)
	}

	// Then: the imported message is tied to that connection.
	var message models.Message
	if err := db.First(&message).Error; err != nil {
		t.Fatal(err)
	}
	if message.RemoteConnectionID == nil || *message.RemoteConnectionID != connection.ID {
		t.Fatalf("remote connection id = %v, want %d", message.RemoteConnectionID, connection.ID)
	}
}
