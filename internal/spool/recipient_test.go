package spool

import (
	"errors"
	"testing"
	"time"

	"jovemail/internal/models"

	"gorm.io/gorm"
)

func TestProcessOneRechecksRecipientAfterAttachmentWrite(t *testing.T) {
	for _, change := range []string{"deleted and recreated", "new owner", "different domain", "renamed", "disabled owner", "expired mailbox", "expired retention", "lost lease"} {
		t.Run(change, func(t *testing.T) {
			p, store, item, notices := queuedMessage(t)
			now := item.CreatedAt.Add(20 * time.Minute)
			p.DB.NowFunc = func() time.Time { return now }
			p.Retention = 20*time.Minute + time.Second
			store.beforeWrite = func() {
				box := models.Mailbox{ID: *item.MailboxID}
				var err error
				switch change {
				case "deleted and recreated":
					if err := p.DB.Delete(&box).Error; err != nil {
						t.Fatal(err)
					}
					err = p.DB.Create(&models.Mailbox{Email: item.Recipient, DomainID: *item.DomainID, OwnerID: *item.OwnerID, LocalPart: "demo", Host: "example.test"}).Error
				case "new owner":
					err = p.DB.Model(&box).Update("owner_id", *item.OwnerID+1).Error
				case "different domain":
					err = p.DB.Model(&box).Update("domain_id", *item.DomainID+1).Error
				case "renamed":
					err = p.DB.Model(&box).Update("email", "other@example.test").Error
				case "disabled owner":
					err = p.DB.Model(&models.User{}).Where("id = ?", *item.OwnerID).Update("enabled", false).Error
				case "expired mailbox":
					err = p.DB.Model(&box).Update("expires_at", now).Error
				case "expired retention":
					now = now.Add(time.Second)
				case "lost lease":
					now = now.Add(claimLease)
				}
				if err != nil {
					t.Fatal(err)
				}
			}
			p.EnqueueWebhook = func(*gorm.DB, models.Message) error {
				t.Error("attempted webhook for a stale delivery")
				return nil
			}
			ok, err := p.ProcessOne(t.Context())
			if !ok || (change == "lost lease" && !errors.Is(err, errClaimLost)) || (change != "lost lease" && err != nil) {
				t.Fatalf("process = %v, %v", ok, err)
			}
			requireNoDelivery(t, p.DB, notices)
			if change == "disabled owner" {
				var held models.InboundSpoolItem
				if err := p.DB.First(&held, item.ID).Error; err != nil || held.Status != models.SpoolStatusPending || held.LockedAt != nil || held.NextAttemptAt == nil {
					t.Fatalf("suspension not preserved: %v", err)
				}
				store.beforeWrite = nil
				if err := p.DB.Model(&models.Mailbox{}).Where("id = ?", *item.MailboxID).Update("owner_id", *item.OwnerID+1).Error; err != nil {
					t.Fatal(err)
				}
				if err := p.DB.Model(&models.User{}).Where("id = ?", *item.OwnerID).Update("enabled", true).Error; err != nil {
					t.Fatal(err)
				}
				if ok, err := p.ProcessOne(t.Context()); !ok || err != nil {
					t.Fatalf("resume: %v %v", ok, err)
				}
				requireNoDelivery(t, p.DB, notices)
			}
			if change != "lost lease" {
				var done models.InboundSpoolItem
				if err := p.DB.First(&done, item.ID).Error; err != nil || done.Status != models.SpoolStatusCompleted || done.LockedAt != nil || done.NextAttemptAt != nil {
					t.Fatalf("stale job not completed: %s, %v", done.Status, err)
				}
			}
		})
	}
}

func TestProcessOneRejectsReassignedPrivateDomain(t *testing.T) {
	p, store, item, notices := queuedMessage(t)
	if err := p.DB.Delete(&models.Mailbox{}, *item.MailboxID).Error; err != nil {
		t.Fatal(err)
	}
	if err := p.DB.Model(&item).Update("mailbox_id", nil).Error; err != nil {
		t.Fatal(err)
	}
	d := p.DB.Model(&models.Domain{}).Where("id = ?", *item.DomainID)
	if err := d.Updates(map[string]any{"mode": models.DomainModePrivate, "owner_id": *item.OwnerID}).Error; err != nil {
		t.Fatal(err)
	}
	store.beforeWrite = func() {
		if err := d.Update("owner_id", *item.OwnerID+1).Error; err != nil {
			t.Fatal(err)
		}
	}
	if ok, err := p.ProcessOne(t.Context()); !ok || err != nil {
		t.Fatalf("process = %v, %v", ok, err)
	}
	requireNoDelivery(t, p.DB, notices)
}

func TestProcessOneRollbackAtMailboxDeadline(t *testing.T) {
	p, _, item, notices := queuedMessage(t)
	now := item.CreatedAt.Add(20 * time.Minute)
	deadline := now.Add(time.Second)
	p.DB.NowFunc = func() time.Time { return now }
	if err := p.DB.AutoMigrate(&models.WebhookDelivery{}); err != nil {
		t.Fatal(err)
	}
	if err := p.DB.Model(&models.Mailbox{}).Where("id = ?", *item.MailboxID).Update("expires_at", deadline).Error; err != nil {
		t.Fatal(err)
	}
	p.EnqueueWebhook = func(tx *gorm.DB, msg models.Message) error {
		if !msg.ExpiresAt.Equal(deadline) {
			t.Errorf("expiry = %v, want current mailbox deadline %v", msg.ExpiresAt, deadline)
		}
		now = deadline
		return tx.Create(&models.WebhookDelivery{ID: msg.ID, MessageID: msg.ID, OwnerID: *msg.OwnerID, EndpointID: 1, DedupKey: msg.ID, Status: "pending"}).Error
	}
	if ok, err := p.ProcessOne(t.Context()); !ok || err != nil {
		t.Fatalf("process = %v, %v", ok, err)
	}
	if !now.Equal(deadline) {
		t.Fatal("did not reach the simulated delay")
	}
	requireNoDelivery(t, p.DB, notices)
	var count int64
	if err := p.DB.Model(&models.WebhookDelivery{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("queued webhooks = %d, err = %v", count, err)
	}
}

type delayedCommit struct {
	gorm.Tx
	after func()
}

func (d delayedCommit) Commit() error {
	err := d.Tx.Commit()
	d.after()
	return err
}

func TestProcessOneSkipsNoticeWhenCommitCrossesDeadline(t *testing.T) {
	p, _, item, notices := queuedMessage(t)
	now := item.CreatedAt.Add(20 * time.Minute)
	p.DB.NowFunc = func() time.Time { return now }
	p.Retention = 20*time.Minute + time.Second
	p.EnqueueWebhook = func(tx *gorm.DB, _ models.Message) error {
		tx.Statement.ConnPool = &delayedCommit{Tx: tx.Statement.ConnPool.(gorm.Tx), after: func() { now = now.Add(time.Second) }}
		return nil
	}
	if ok, err := p.ProcessOne(t.Context()); !ok || err != nil {
		t.Fatalf("process = %v, %v", ok, err)
	}
	var msg models.Message
	if err := p.DB.First(&msg, "id = ?", item.MessageID).Error; err != nil || !msg.ExpiresAt.Equal(now) || len(notices) != 0 {
		t.Fatalf("expiry = %v, commit returned at %v, notices = %d, err = %v", msg.ExpiresAt, now, len(notices), err)
	}
}

func TestProcessOneDeliveryEvidenceFailureRollsBack(t *testing.T) {
	p, _, item, notices := queuedMessage(t)
	if err := p.DB.Exec(`CREATE TRIGGER reject_evidence BEFORE INSERT ON delivery_evidences BEGIN SELECT RAISE(FAIL, 'evidence rejected'); END`).Error; err != nil {
		t.Fatal(err)
	}
	if ok, err := p.ProcessOne(t.Context()); !ok || err == nil {
		t.Fatalf("expected failed write, got %v, %v", ok, err)
	}
	requireNoDelivery(t, p.DB, notices)
	var retry models.InboundSpoolItem
	if err := p.DB.First(&retry, item.ID).Error; err != nil || retry.Status != models.SpoolStatusPending || retry.NextAttemptAt == nil {
		t.Fatalf("retry = %s, %v", retry.Status, err)
	}
}
