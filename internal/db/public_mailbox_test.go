package db

import (
	"strings"
	"testing"

	"jovemail/internal/models"
)

func TestEnsurePublicSourceSettingsSeedsFiveSources(t *testing.T) {
	database := openSQLiteTestDB(t)
	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}

	var rows []models.PublicSourceSetting
	if err := database.Order("source_id").Find(&rows).Error; err != nil {
		t.Fatal(err)
	}
	if len(rows) != 5 {
		t.Fatalf("public sources = %d, want 5: %+v", len(rows), rows)
	}

	got := make(map[string]models.PublicSourceSetting, len(rows))
	for _, row := range rows {
		got[row.SourceID] = row
		lower := strings.ToLower(row.SourceID)
		if strings.Contains(lower, "duck") || strings.Contains(lower, "cloudflare") || strings.Contains(lower, "cf-temp") {
			t.Fatalf("catalog must not include %q", row.SourceID)
		}
		if !row.Enabled {
			t.Fatalf("source %s enabled=false, want default true", row.SourceID)
		}
		if row.SiteSecretCipher != "" {
			t.Fatalf("source %s leaked site secret in ensure seed", row.SourceID)
		}
	}
	for _, id := range models.AllPublicSourceIDs() {
		if _, ok := got[id]; !ok {
			t.Fatalf("missing source %s", id)
		}
	}
	wantNone := []string{models.PublicSourceGuerrilla, models.PublicSourceMailTM}
	for _, id := range wantNone {
		if got[id].CredentialMode != models.PublicCredentialModeNone {
			t.Fatalf("%s mode = %q, want none", id, got[id].CredentialMode)
		}
	}
	wantUserOnly := []string{models.PublicSourceGPTMail, models.PublicSourceYYDS, models.PublicSourceTempMailLol}
	for _, id := range wantUserOnly {
		if got[id].CredentialMode != models.PublicCredentialModeUserOnly {
			t.Fatalf("%s mode = %q, want user_only", id, got[id].CredentialMode)
		}
	}

	if err := EnsurePublicSourceSettings(database); err != nil {
		t.Fatal(err)
	}
	var again int64
	if err := database.Model(&models.PublicSourceSetting{}).Count(&again).Error; err != nil {
		t.Fatal(err)
	}
	if again != 5 {
		t.Fatalf("ensure is not idempotent: count=%d", again)
	}
}

func TestPublicMailboxCreateDoesNotInsertMailbox(t *testing.T) {
	database := openSQLiteTestDB(t)
	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}
	owner := models.User{Email: "public-owner@example.test", PasswordHash: "hash", Role: models.UserRoleUser, Enabled: true}
	if err := database.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	box := models.PublicMailbox{
		OwnerID:          owner.ID,
		SourceID:         models.PublicSourceGuerrilla,
		Address:          "temp@guerrillamail.com",
		CredentialOrigin: models.PublicCredentialOriginNone,
	}
	if err := database.Create(&box).Error; err != nil {
		t.Fatal(err)
	}
	if box.ID == 0 {
		t.Fatal("expected public mailbox id")
	}
	var mailboxes int64
	if err := database.Model(&models.Mailbox{}).Count(&mailboxes).Error; err != nil {
		t.Fatal(err)
	}
	if mailboxes != 0 {
		t.Fatalf("mailboxes = %d, want 0", mailboxes)
	}
	var stored models.PublicMailbox
	if err := database.First(&stored, box.ID).Error; err != nil {
		t.Fatal(err)
	}
	if stored.Address != box.Address || stored.OwnerID != owner.ID {
		t.Fatalf("stored public mailbox = %+v", stored)
	}

	settings, err := EnsureSystemMailPlaneSettings(database)
	if err != nil {
		t.Fatal(err)
	}
	if settings.PublicBuyMin != 1 || settings.PublicBuyMax != 20 {
		t.Fatalf("public buy range = %d-%d, want 1-20", settings.PublicBuyMin, settings.PublicBuyMax)
	}
	if settings.PublicTTLMinHours != 0 || settings.PublicTTLMaxHours != 72 {
		t.Fatalf("public ttl range = %d-%d, want 0-72", settings.PublicTTLMinHours, settings.PublicTTLMaxHours)
	}
}

func TestEnsurePublicSourceSettingsLeavesExistingMode(t *testing.T) {
	database := openSQLiteTestDB(t)
	if err := AutoMigrate(database); err != nil {
		t.Fatal(err)
	}
	if err := database.Model(&models.PublicSourceSetting{}).
		Where("source_id = ?", models.PublicSourceGPTMail).
		Update("credential_mode", models.PublicCredentialModeSiteOrUser).Error; err != nil {
		t.Fatal(err)
	}
	if err := EnsurePublicSourceSettings(database); err != nil {
		t.Fatal(err)
	}
	var row models.PublicSourceSetting
	if err := database.First(&row, "source_id = ?", models.PublicSourceGPTMail).Error; err != nil {
		t.Fatal(err)
	}
	if row.CredentialMode != models.PublicCredentialModeSiteOrUser {
		t.Fatalf("ensure overwrote credential_mode = %q", row.CredentialMode)
	}
}
