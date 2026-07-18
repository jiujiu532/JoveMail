package models

import (
	"testing"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func TestResolveOwnedRemoteConnectionByPrimaryAndAlias(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:resolve-"+t.Name()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&RemoteConnection{}, &RemoteAlias{}); err != nil {
		t.Fatal(err)
	}
	ownerID := uint(7)
	conn := RemoteConnection{OwnerID: ownerID, ProviderKind: "gmail_imap", Address: "user@gmail.com", Status: "healthy"}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&RemoteAlias{RemoteConnectionID: conn.ID, OwnerID: ownerID, NormalizedAddress: "alias@example.com"}).Error; err != nil {
		t.Fatal(err)
	}

	byPrimary, err := ResolveOwnedRemoteConnection(db, ownerID, "user+tag@googlemail.com")
	if err != nil || byPrimary.ID != conn.ID {
		t.Fatalf("primary resolve failed: %#v %v", byPrimary, err)
	}
	byAlias, err := ResolveOwnedRemoteConnection(db, ownerID, "alias@example.com")
	if err != nil || byAlias.ID != conn.ID {
		t.Fatalf("alias resolve failed: %#v %v", byAlias, err)
	}
	if _, err := ResolveOwnedRemoteConnection(db, ownerID+1, "user@gmail.com"); err == nil {
		t.Fatal("expected missing for other owner")
	}
}

func TestNormalizeRemoteFolder(t *testing.T) {
	if NormalizeRemoteFolder("spam") != "junk" {
		t.Fatalf("spam -> junk")
	}
	if NormalizeRemoteFolder("") != "inbox" {
		t.Fatalf("default inbox")
	}
}
