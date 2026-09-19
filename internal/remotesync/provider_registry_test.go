package remotesync

import (
	"context"
	"errors"
	"testing"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/secret"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func TestClassifyUnsupportedProviderUsesPublicError(t *testing.T) {
	public, status := ClassifyRemoteError(UnsupportedProviderError("icloud_imap"))
	if public != "provider is not supported" || status != "error" {
		t.Fatalf("public=%q status=%s", public, status)
	}
	if public != PublicErrorMessage(ErrUnsupportedProvider) {
		t.Fatalf("PublicErrorMessage=%q", PublicErrorMessage(ErrUnsupportedProvider))
	}
	if !errors.Is(UnsupportedProviderError("qq_imap"), ErrUnsupportedProvider) {
		t.Fatal("wrapped error should match ErrUnsupportedProvider")
	}
}

func TestDefaultIMAPHostUsesRegisteredPresetsNotGenericImap(t *testing.T) {
	if got := defaultIMAPHost("gmail_imap", "a@gmail.com"); got != "imap.gmail.com" {
		t.Fatalf("gmail host=%s", got)
	}
	if got := defaultIMAPHost("microsoft_imap", "a@outlook.com"); got != "outlook.office365.com" {
		t.Fatalf("microsoft host=%s", got)
	}
	if got := defaultIMAPHost("generic_imap", "user@example.com"); got != "imap.example.com" {
		t.Fatalf("generic host=%s", got)
	}
	if got := defaultIMAPHost("icloud_imap", "user@icloud.com"); got != "imap.mail.me.com" {
		t.Fatalf("icloud host=%s, must not use imap.icloud.com", got)
	}
	if got := defaultIMAPHost("linuxdo_imap", "member@linux.do"); got != "mail.linux.do" {
		t.Fatalf("linuxdo host=%s", got)
	}
	if got := defaultIMAPHost("aliyun_imap", "user@aliyun.com"); got != "imap.aliyun.com" {
		t.Fatalf("aliyun host=%s", got)
	}
}

func TestSyncAndLiveRejectUnimplementedProviderWithoutIMAPClient(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:"+t.Name()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&models.RemoteConnection{}, &models.Message{}); err != nil {
		t.Fatal(err)
	}
	cipher, err := secret.New("unit-test-secret-key")
	if err != nil {
		t.Fatal(err)
	}
	sealed, err := cipher.Seal("app-pass")
	if err != nil {
		t.Fatal(err)
	}
	conn := models.RemoteConnection{
		OwnerID: 9, ProviderKind: "icloud_imap", Address: "user@icloud.com", Status: "initial",
		SecretCipher: sealed, SecretKind: "app_password", CreatedAt: time.Now(), UpdatedAt: time.Now(),
	}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}

	imapCalls := 0
	runner := &Runner{
		DB: db, Secrets: cipher,
		IMAPFetchFunc: func(host, user, pass string, limit int) ([]IMAPMessage, error) {
			imapCalls++
			t.Fatalf("IMAP client must not run for unimplemented family; host=%s", host)
			return nil, nil
		},
	}

	res, syncErr := runner.SyncConnection(context.Background(), conn.ID, conn.OwnerID)
	if syncErr == nil {
		t.Fatal("expected unsupported sync error")
	}
	if !errors.Is(syncErr, ErrUnsupportedProvider) {
		t.Fatalf("sync err=%v", syncErr)
	}
	if res.Status != "error" || res.Message != "provider is not supported" {
		t.Fatalf("sync result=%+v", res)
	}

	_, liveErr := runner.ListLiveMessages(context.Background(), conn.ID, conn.OwnerID, LiveQuery{})
	if !errors.Is(liveErr, ErrUnsupportedProvider) {
		t.Fatalf("live err=%v", liveErr)
	}
	if PublicErrorMessage(liveErr) != "provider is not supported" {
		t.Fatalf("live public=%q", PublicErrorMessage(liveErr))
	}

	delErr := runner.DeleteProviderMessage(context.Background(), conn.ID, conn.OwnerID, "imap:1:x")
	if delErr == nil {
		t.Fatal("expected delete unsupported")
	}
	if errors.Is(delErr, ErrUnsupportedProvider) {
		t.Fatalf("IMAP preset should use delete-not-supported, got %v", delErr)
	}
	if imapCalls != 0 {
		t.Fatalf("IMAP client called %d times", imapCalls)
	}

	var stored models.RemoteConnection
	if err := db.First(&stored, conn.ID).Error; err != nil {
		t.Fatal(err)
	}
	if stored.Status != "error" || stored.LastError != "provider is not supported" {
		t.Fatalf("persisted status=%s last_error=%q", stored.Status, stored.LastError)
	}
}

func TestUnknownProviderKindDoesNotFallbackToGenericIMAP(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:"+t.Name()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&models.RemoteConnection{}, &models.Message{}); err != nil {
		t.Fatal(err)
	}
	cipher, err := secret.New("unit-test-secret-key")
	if err != nil {
		t.Fatal(err)
	}
	sealed, err := cipher.Seal("app-pass")
	if err != nil {
		t.Fatal(err)
	}
	conn := models.RemoteConnection{
		OwnerID: 3, ProviderKind: "custom_imap", Address: "user@example.com",
		SecretCipher: sealed, SecretKind: "app_password",
	}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	runner := &Runner{
		DB: db, Secrets: cipher,
		IMAPFetchFunc: func(host, user, pass string, limit int) ([]IMAPMessage, error) {
			t.Fatalf("unknown kind must not use generic IMAP host=%s", host)
			return nil, nil
		},
	}
	_, err = runner.SyncConnection(context.Background(), conn.ID, conn.OwnerID)
	if !errors.Is(err, ErrUnsupportedProvider) {
		t.Fatalf("err=%v", err)
	}
}
