package remotesync

import (
	"jovemail/internal/models"
	"jovemail/internal/quota"
	"strings"
	"testing"
)

func TestSyncStorageStopsAtActualBytes(t *testing.T) {
	db, ciph := newTombstoneSyncDB(t)
	check := func(e error) {
		t.Helper()
		if e != nil {
			t.Fatal(e)
		}
	}
	check(db.AutoMigrate(&models.User{}, &models.Plan{}, &models.UserQuotaOverride{}, &models.SystemQuotaSettings{}, &models.InboundSpoolItem{}))
	u := models.User{Email: "storage@example.test", Role: models.UserRoleUser, Enabled: true}
	check(db.Create(&u).Error)
	check(db.Create(&models.Plan{Code: "free", Name: "Free", IsActive: true, QuotaJSON: `{"storage_bytes":10}`}).Error)
	sealed, e := ciph.Seal(t.Name())
	check(e)
	c := models.RemoteConnection{OwnerID: u.ID, ProviderKind: "gmail_imap", Address: u.Email, SecretKind: "app_password", SecretCipher: sealed, AccessMode: models.RemoteAccessModeSelfBound, Status: "healthy"}
	check(db.Create(&c).Error)
	r := &Runner{DB: db, Secrets: ciph, StorageGate: quota.CheckStorageWrite, IMAPFetchFunc: func(_, _, _ string, _ int) ([]IMAPMessage, error) {
		return []IMAPMessage{{UIDValidity: 1, UID: 1, Body: strings.Repeat("x", 64)}}, nil
	}}
	res, e := r.SyncConnection(t.Context(), c.ID, u.ID)
	check(e)
	eff, e := quota.ResolveDimension(db, u.ID, quota.DimStorageBytes)
	check(e)
	if res.Imported != 0 || eff.Used != 0 || res.Complete || res.StoppedReason != pullAllStoppedStorage {
		t.Fatalf("accepted 64 > 10: imported=%d used=%d", res.Imported, eff.Used)
	}
	check(db.First(&c, c.ID).Error)
	if c.Status != "healthy" || c.LastError != "" {
		t.Fatal("quota changed provider health")
	}
}
