package remotesync

import (
	"context"
	"strings"
	"testing"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/secret"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func TestSyncGmailUsesIMAPFetchFunc(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:remotesync2?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&models.RemoteConnection{}, &models.Message{}); err != nil {
		t.Fatal(err)
	}
	ciph, err := secret.New("unit-test-secret-key")
	if err != nil {
		t.Fatal(err)
	}
	sealed, _ := ciph.Seal("app-pass")
	conn := models.RemoteConnection{
		OwnerID: 7, ProviderKind: "gmail_imap", Address: "a@gmail.com", Status: "initial",
		SecretCipher: sealed, SecretKind: "app_password", CreatedAt: time.Now(), UpdatedAt: time.Now(),
	}
	if err := db.Create(&conn).Error; err != nil {
		t.Fatal(err)
	}
	runner := &Runner{
		DB: db, Secrets: ciph,
		IMAPFetchFunc: func(host, user, pass string, limit int) ([]IMAPMessage, error) {
			return []IMAPMessage{{From: "b@x.com", Subject: "Hello", Body: "world", Date: "Mon"}}, nil
		},
	}
	res, err := runner.SyncConnection(context.Background(), conn.ID, 7)
	if err != nil || res.Imported != 1 {
		t.Fatalf("%+v %v", res, err)
	}
}

func TestMicrosoftIMAPRejectsGraphOnlyScopes(t *testing.T) {
	db, _ := gorm.Open(sqlite.Open("file:remotesync3?mode=memory&cache=shared"), &gorm.Config{})
	_ = db.AutoMigrate(&models.RemoteConnection{}, &models.Message{})
	ciph, _ := secret.New("unit-test-secret-key")
	sealed, _ := ciph.Seal("token")
	conn := models.RemoteConnection{
		OwnerID: 1, ProviderKind: "microsoft_imap", Address: "b@outlook.com",
		SecretCipher: sealed, SecretKind: "oauth_refresh", ScopesJSON: "Mail.Read offline_access",
	}
	_ = db.Create(&conn).Error
	runner := &Runner{DB: db, Secrets: ciph}
	if _, err := runner.SyncConnection(context.Background(), conn.ID, 1); err == nil {
		t.Fatal("expected rejection")
	}
}

func TestGraphSyncImportsMessages(t *testing.T) {
	db, _ := gorm.Open(sqlite.Open("file:remotesync4?mode=memory&cache=shared"), &gorm.Config{})
	_ = db.AutoMigrate(&models.RemoteConnection{}, &models.Message{})
	ciph, _ := secret.New("unit-test-secret-key")
	sealed, _ := ciph.Seal("refresh")
	conn := models.RemoteConnection{
		OwnerID: 2, ProviderKind: "microsoft_graph", Address: "u@outlook.com",
		SecretCipher: sealed, SecretKind: "oauth_refresh", ScopesJSON: "Mail.Read offline_access",
	}
	_ = db.Create(&conn).Error
	runner := &Runner{
		DB: db, Secrets: ciph,
		GraphTokenFunc: func(ctx context.Context, clientID, refreshToken, scope string) (TokenRefreshResult, error) {
			return TokenRefreshResult{AccessToken: "access"}, nil
		},
		GraphListFunc: func(ctx context.Context, accessToken string, top int) ([]graphMessage, error) {
			var gm graphMessage
			gm.ID = "mid-1"
			gm.Subject = "Graph Hi"
			gm.BodyPreview = "preview"
			gm.From = &struct {
				EmailAddress struct {
					Address string `json:"address"`
					Name    string `json:"name"`
				} `json:"emailAddress"`
			}{}
			gm.From.EmailAddress.Address = "s@x.com"
			return []graphMessage{gm}, nil
		},
	}
	res, err := runner.SyncConnection(context.Background(), conn.ID, 2)
	if err != nil || res.Imported != 1 {
		t.Fatalf("%+v %v", res, err)
	}
}

func TestMicrosoftIMAPXOAUTH2UsesAccessToken(t *testing.T) {
	db, _ := gorm.Open(sqlite.Open("file:remotesync5?mode=memory&cache=shared"), &gorm.Config{})
	_ = db.AutoMigrate(&models.RemoteConnection{}, &models.Message{})
	ciph, _ := secret.New("unit-test-secret-key")
	sealed, _ := ciph.Seal("refresh")
	conn := models.RemoteConnection{
		OwnerID: 3, ProviderKind: "microsoft_imap", Address: "u@outlook.com",
		SecretCipher: sealed, SecretKind: "oauth_refresh", ScopesJSON: "IMAP.AccessAsUser.All offline_access",
	}
	_ = db.Create(&conn).Error
	runner := &Runner{
		DB: db, Secrets: ciph,
		GraphTokenFunc: func(ctx context.Context, clientID, refreshToken, scope string) (TokenRefreshResult, error) {
			if !strings.Contains(strings.ToLower(scope), "imap") {
				t.Fatalf("scope %s", scope)
			}
			return TokenRefreshResult{AccessToken: "access-token"}, nil
		},
		IMAPFetchFunc: func(host, user, pass string, limit int) ([]IMAPMessage, error) {
			if pass != "access-token" {
				t.Fatalf("pass %s", pass)
			}
			return []IMAPMessage{{From: "a@b.com", Subject: "XOAUTH", Body: "ok", Date: "Tue"}}, nil
		},
	}
	res, err := runner.SyncConnection(context.Background(), conn.ID, 3)
	if err != nil || res.Imported != 1 {
		t.Fatalf("%+v %v", res, err)
	}
}

func TestGraphSyncPersistsRotatedRefreshToken(t *testing.T) {
	// Given: a Microsoft Graph connection whose token refresh rotates its refresh token.
	db, err := gorm.Open(sqlite.Open("file:remotesync-rotation?mode=memory&cache=shared"), &gorm.Config{})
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
	oldCiphertext, err := cipher.Seal("old-refresh")
	if err != nil {
		t.Fatal(err)
	}
	connection := models.RemoteConnection{OwnerID: 4, ProviderKind: "microsoft_graph", Address: "user@outlook.com", ClientID: "client-id", SecretCipher: oldCiphertext, SecretKind: "oauth_refresh"}
	if err := db.Create(&connection).Error; err != nil {
		t.Fatal(err)
	}
	runner := &Runner{
		DB: db, Secrets: cipher,
		GraphTokenFunc: func(_ context.Context, clientID, refreshToken, _ string) (TokenRefreshResult, error) {
			if clientID != "client-id" || refreshToken != "old-refresh" {
				t.Fatalf("refresh inputs = %q, %q", clientID, refreshToken)
			}
			return TokenRefreshResult{AccessToken: "access", RefreshToken: "rotated-refresh"}, nil
		},
		GraphListFunc: func(context.Context, string, int) ([]graphMessage, error) { return nil, nil },
	}

	// When: the connection synchronizes.
	if _, err := runner.SyncConnection(context.Background(), connection.ID, connection.OwnerID); err != nil {
		t.Fatal(err)
	}

	// Then: the replacement refresh token is encrypted and persisted.
	var stored models.RemoteConnection
	if err := db.First(&stored, connection.ID).Error; err != nil {
		t.Fatal(err)
	}
	plain, err := cipher.Open(stored.SecretCipher)
	if err != nil {
		t.Fatal(err)
	}
	if plain != "rotated-refresh" {
		t.Fatalf("stored refresh token = %q", plain)
	}
}
