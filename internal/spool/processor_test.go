package spool

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"jovemail/internal/mailstore"
	"jovemail/internal/models"

	"github.com/glebarez/sqlite"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

func TestProcessOneMaterializesMessage(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:spoolproc?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&models.Domain{}, &models.InboundSpoolItem{}, &models.Message{}, &models.MessageAttachment{}, &models.MessageDailyStat{}, &models.ExtractorRule{}, &models.ExtractionResult{}); err != nil {
		t.Fatal(err)
	}
	store, err := mailstore.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	deliveryID := uuid.NewString()
	raw := []byte("From: a@b.test\r\nTo: demo@example.test\r\nSubject: hi\r\n" +
		"MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n" +
		"--b\r\nContent-Type: text/plain\r\n\r\nbody\r\n" +
		"--b\r\nContent-Type: text/plain; name=a.txt\r\nContent-Disposition: attachment; filename=a.txt\r\n\r\nsecret\r\n" +
		"--b--\r\n")
	key, err := store.StoreEML(deliveryID, raw)
	if err != nil {
		t.Fatal(err)
	}
	item := models.InboundSpoolItem{
		MessageID:     deliveryID,
		Recipient:     "demo@example.test",
		RawStorageKey: key,
		Status:        models.SpoolStatusPending,
		MaxAttempts:   8,
	}
	seedRecipient(t, db, &item)
	if err := db.Create(&item).Error; err != nil {
		t.Fatal(err)
	}
	p := &Processor{DB: db, Store: store, Retention: time.Hour, MaxMessageBytes: 1 << 20}
	ok, err := p.ProcessOne(context.Background())
	if err != nil || !ok {
		t.Fatalf("process: %v ok=%v", err, ok)
	}
	var msg models.Message
	if err := db.First(&msg, "id = ?", deliveryID).Error; err != nil {
		t.Fatal(err)
	}
	if msg.Subject != "hi" || msg.RawStorageKey == "" {
		t.Fatalf("%+v", msg)
	}
	var att models.MessageAttachment
	if err := db.First(&att, "message_id = ?", msg.ID).Error; err != nil {
		t.Fatal(err)
	}
	if att.StorageKey == "" || att.Filename != "a.txt" {
		t.Fatalf("attachment %+v", att)
	}
	data, err := store.Read(att.StorageKey)
	if err != nil || string(data) != "secret" {
		t.Fatalf("attachment bytes %q %v", data, err)
	}
	var done models.InboundSpoolItem
	if err := db.First(&done, item.ID).Error; err != nil {
		t.Fatal(err)
	}
	if done.Status != models.SpoolStatusCompleted {
		t.Fatalf("status %s", done.Status)
	}
}

func TestProcessOneUsesDomainRootDomainForSubdomainRecipient(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:spoolroot?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&models.Domain{}, &models.InboundSpoolItem{}, &models.Message{}, &models.MessageAttachment{}, &models.MessageDailyStat{}, &models.ExtractorRule{}, &models.ExtractionResult{}); err != nil {
		t.Fatal(err)
	}
	owner := models.User{Email: "owner@example.test", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	domain := models.Domain{Domain: "example.test", OwnerID: &owner.ID, Mode: models.DomainModePrivate, Active: true, MXVerified: true, WildcardEnabled: true}
	if err := db.Create(&domain).Error; err != nil {
		t.Fatal(err)
	}
	store, err := mailstore.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	deliveryID := uuid.NewString()
	raw := []byte("From: a@b.test\r\nTo: demo@sub.example.test\r\nSubject: sub\r\n\r\nbody\r\n")
	key, err := store.StoreEML(deliveryID, raw)
	if err != nil {
		t.Fatal(err)
	}
	item := models.InboundSpoolItem{
		MessageID:     deliveryID,
		Recipient:     "demo@sub.example.test",
		OwnerID:       &owner.ID,
		DomainID:      &domain.ID,
		RawStorageKey: key,
		Status:        models.SpoolStatusPending,
		MaxAttempts:   8,
	}
	if err := db.Create(&item).Error; err != nil {
		t.Fatal(err)
	}
	p := &Processor{DB: db, Store: store, Retention: time.Hour, MaxMessageBytes: 1 << 20}
	ok, err := p.ProcessOne(context.Background())
	if err != nil || !ok {
		t.Fatalf("process: %v ok=%v", err, ok)
	}
	var msg models.Message
	if err := db.First(&msg, "id = ?", deliveryID).Error; err != nil {
		t.Fatal(err)
	}
	if msg.RecipientDomain != "sub.example.test" {
		t.Fatalf("recipient domain = %q", msg.RecipientDomain)
	}
	if msg.RootDomain != "example.test" {
		t.Fatalf("root domain = %q, want example.test", msg.RootDomain)
	}
}

func TestProcessOneConcurrentClaimMaterializesOnce(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:spoolcas?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&models.Domain{}, &models.InboundSpoolItem{}, &models.Message{}, &models.MessageAttachment{}, &models.MessageDailyStat{}, &models.ExtractorRule{}, &models.ExtractionResult{}); err != nil {
		t.Fatal(err)
	}
	store, err := mailstore.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	deliveryID := uuid.NewString()
	raw := []byte("From: a@b.test\r\nTo: demo@example.test\r\nSubject: once\r\n\r\nbody\r\n")
	key, err := store.StoreEML(deliveryID, raw)
	if err != nil {
		t.Fatal(err)
	}
	item := models.InboundSpoolItem{
		MessageID:     deliveryID,
		Recipient:     "demo@example.test",
		RawStorageKey: key,
		Status:        models.SpoolStatusPending,
		MaxAttempts:   8,
	}
	seedRecipient(t, db, &item)
	if err := db.Create(&item).Error; err != nil {
		t.Fatal(err)
	}

	var wg sync.WaitGroup
	var success int32
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			p := &Processor{
				DB:              db,
				Store:           store,
				Retention:       time.Hour,
				MaxMessageBytes: 1 << 20,
				WorkerID:        "worker-" + string(rune('a'+i)),
			}
			ok, err := p.ProcessOne(context.Background())
			if err != nil {
				return
			}
			if ok {
				atomic.AddInt32(&success, 1)
			}
		}(i)
	}
	wg.Wait()
	if success != 1 {
		t.Fatalf("successful claims = %d, want 1", success)
	}
	var count int64
	if err := db.Model(&models.Message{}).Where("id = ?", deliveryID).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("messages = %d, want 1", count)
	}
	var done models.InboundSpoolItem
	if err := db.First(&done, item.ID).Error; err != nil {
		t.Fatal(err)
	}
	if done.Status != models.SpoolStatusCompleted || done.AttemptCount != 1 {
		t.Fatalf("spool item = %+v", done)
	}
}
