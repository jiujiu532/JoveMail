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

func TestResolvePlusAddressWithoutStoredAlias(t *testing.T) {
	// Given: only primary 123@outlook.com is imported from merchant.
	db, err := gorm.Open(sqlite.Open("file:plus-"+t.Name()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&RemoteConnection{}, &RemoteAlias{}); err != nil {
		t.Fatal(err)
	}
	ownerID := uint(3)
	conn := RemoteConnection{OwnerID: ownerID, ProviderKind: "microsoft_graph", Address: "123@outlook.com", Status: "healthy"}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}

	// When: API is called with a plus-address that was never stored as alias.
	result, err := ResolveOwnedRemoteConnectionDetailed(db, ownerID, "123+shop1@outlook.com")
	if err != nil {
		t.Fatal(err)
	}
	if result.Connection.ID != conn.ID {
		t.Fatalf("connection = %d", result.Connection.ID)
	}
	if !result.FallbackUsed || result.MatchedVia != "plus_fallback" {
		t.Fatalf("expected plus_fallback, got %#v", result)
	}
	if result.RequestedEmail != "123+shop1@outlook.com" || result.ResolvedEmail != "123@outlook.com" {
		t.Fatalf("emails: %#v", result)
	}

	nested, err := ResolveOwnedRemoteConnection(db, ownerID, "123+a+b@outlook.com")
	if err != nil || nested.ID != conn.ID {
		t.Fatalf("nested plus: %#v %v", nested, err)
	}
}

func TestBuildPlusAlias(t *testing.T) {
	got, err := BuildPlusAlias("123@outlook.com", "shop1")
	if err != nil || got != "123+shop1@outlook.com" {
		t.Fatalf("got %q %v", got, err)
	}
	got, err = BuildPlusAlias("123+old@outlook.com", "new")
	if err != nil || got != "123+new@outlook.com" {
		t.Fatalf("base strip: %q %v", got, err)
	}
	if !IsPlusVariantOf("123@outlook.com", "123+x@outlook.com") {
		t.Fatal("expected plus variant")
	}
}

func TestRemoteAliasCandidatesOrder(t *testing.T) {
	candidates := RemoteAliasCandidates("123+a+b@outlook.com")
	if len(candidates) < 3 || candidates[0] != "123+a+b@outlook.com" || candidates[len(candidates)-1] != "123@outlook.com" {
		t.Fatalf("candidates = %#v", candidates)
	}
}
