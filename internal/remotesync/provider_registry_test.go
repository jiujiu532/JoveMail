package remotesync

import (
	"context"
	"errors"
	"strings"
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
	got, err := defaultIMAPHost("gmail_imap", "a@gmail.com")
	if err != nil || got != "imap.gmail.com" {
		t.Fatalf("gmail host=%s err=%v", got, err)
	}
	got, err = defaultIMAPHost("microsoft_imap", "a@outlook.com")
	if err != nil || got != "outlook.office365.com" {
		t.Fatalf("microsoft host=%s err=%v", got, err)
	}
	got, err = defaultIMAPHost("generic_imap", "user@example.com")
	if err != nil || got != "imap.example.com" {
		t.Fatalf("generic host=%s err=%v", got, err)
	}

	for _, tc := range []struct {
		kind    string
		address string
	}{
		{"icloud_imap", "user@icloud.com"},
		{"linuxdo_imap", "member@linux.do"},
		{"aliyun_imap", "user@aliyun.com"},
	} {
		got, err = defaultIMAPHost(tc.kind, tc.address)
		if got != "" {
			t.Fatalf("%s host=%q, unimplemented must fail closed not return DefaultIMAPHost", tc.kind, got)
		}
		if !errors.Is(err, ErrUnsupportedProvider) {
			t.Fatalf("%s err=%v", tc.kind, err)
		}
	}
}

func TestDefaultIMAPHostFailClosedForUnknownAndUnimplemented(t *testing.T) {
	host, err := defaultIMAPHost("not_a_provider", "user@example.com")
	if host != "" {
		t.Fatalf("unknown host=%q", host)
	}
	if err == nil {
		t.Fatal("unknown kind must fail closed")
	}
	if !errors.Is(err, ErrUnsupportedProvider) {
		t.Fatalf("unknown err=%v", err)
	}
	if strings.Contains(host, "imap.example.com") || strings.Contains(err.Error(), "imap.example.com") {
		t.Fatalf("unknown kind synthesized generic host: host=%q err=%v", host, err)
	}

	const extra = "imap.custom.test"
	for _, cap := range models.RemoteProviderCatalog() {
		if cap.SyncImplemented || cap.LiveImplemented {
			continue
		}
		t.Run(cap.Kind, func(t *testing.T) {
			host, err := defaultIMAPHost(cap.Kind, "user@example.com")
			if host != "" {
				t.Fatalf("host=%q, want empty", host)
			}
			if !errors.Is(err, ErrUnsupportedProvider) {
				t.Fatalf("err=%v", err)
			}
			host, err = resolveIMAPHost(cap.Kind, "user@example.com", extra)
			if host != "" {
				t.Fatalf("extra host bypass host=%q", host)
			}
			if !errors.Is(err, ErrUnsupportedProvider) {
				t.Fatalf("extra host err=%v", err)
			}
			if host == extra {
				t.Fatal("extra host must not bypass unimplemented kind")
			}
		})
	}
}

func TestDefaultIMAPHostPreservesImplementedIMAP(t *testing.T) {
	cases := []struct {
		kind, address, want string
	}{
		{"gmail_imap", "a@gmail.com", "imap.gmail.com"},
		{"microsoft_imap", "a@outlook.com", "outlook.office365.com"},
		{"generic_imap", "ops@corp.example", "imap.corp.example"},
		{"generic_imap", "user@outlook.com", "outlook.office365.com"},
		{"generic_imap", "user@hotmail.com", "outlook.office365.com"},
		{"generic_imap", "user@live.com", "outlook.office365.com"},
	}
	for _, tc := range cases {
		got, err := defaultIMAPHost(tc.kind, tc.address)
		if err != nil {
			t.Fatalf("%s %s err=%v", tc.kind, tc.address, err)
		}
		if got != tc.want {
			t.Fatalf("%s %s host=%s want=%s", tc.kind, tc.address, got, tc.want)
		}
	}

	got, err := resolveIMAPHost("generic_imap", "ops@corp.example", "imap.custom.test")
	if err != nil {
		t.Fatalf("generic extra host err=%v", err)
	}
	if got != "imap.custom.test" {
		t.Fatalf("generic extra host=%s", got)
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
