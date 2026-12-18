package db

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"jovemail/internal/config"
	"jovemail/internal/mailstore"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

// 只复制已经停写并关闭的测试站点，数据库和相对路径的邮件对象一起恢复到另一目录。
func TestSQLiteOfflineSiteRestore(t *testing.T) {
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	openSite := func(dir string) (*gorm.DB, *mailstore.Store) {
		t.Helper()
		db, err := Open(config.Config{DatabaseDriver: "sqlite", DatabaseURL: filepath.Join(dir, "site.db")})
		must(err)
		must(AutoMigrate(db))
		store, err := mailstore.New(filepath.Join(dir, "mail"))
		must(err)
		return db, store
	}
	source, restored := t.TempDir(), t.TempDir()
	now := time.Now().UTC().Truncate(time.Second)
	db, store := openSite(source)
	root := models.User{Email: "root@example.test", Enabled: true, IsRoot: true, Role: models.UserRoleAdmin}
	owner := models.User{Email: "owner@example.test", Enabled: true, Role: models.UserRoleAdmin,
		AdminPermissions: models.AdminPermissions{models.AdminInventory}}
	must(db.Create(&root).Error)
	must(db.Create(&owner).Error)
	domain := models.Domain{Domain: "restore.test", OwnerID: &owner.ID, Mode: models.DomainModePublic,
		PoolOrigin: "user", PoolMembership: models.PoolMembershipSuspended, DonatedAt: &now}
	must(db.Create(&domain).Error)
	box := models.Mailbox{OwnerID: owner.ID, Email: "box@restore.test", LocalPart: "box", Host: domain.Domain, DomainID: domain.ID}
	must(db.Create(&box).Error)
	raw, err := store.StoreEML("stored", []byte("Subject: stored\r\n\r\nbody"))
	must(err)
	msg := models.Message{ID: "stored", Recipient: box.Email, OwnerID: &owner.ID, MailboxID: &box.ID, DomainID: &domain.ID,
		RecipientDomain: domain.Domain, RootDomain: domain.Domain, RawStorageKey: raw, AcceptedAt: &now, ExpiresAt: now.Add(time.Hour)}
	must(db.Create(&msg).Error)
	must(models.RecordDeliveryEvidence(db, msg))
	blob := []byte("attachment")
	key, err := store.StoreAttachment(msg.ID, 1, "receipt.tmp", blob)
	must(err)
	att := models.MessageAttachment{ID: "receipt", MessageID: msg.ID, Sequence: 1, Filename: "receipt.tmp",
		StorageKey: key, SHA256: mailstore.SHA256Hex(blob), SizeBytes: int64(len(blob))}
	must(db.Create(&att).Error)
	queued, err := store.StoreEML("queued", []byte("Subject: queued\r\n\r\npending"))
	must(err)
	pending := models.InboundSpoolItem{MessageID: "queued", Recipient: box.Email, OwnerID: &owner.ID, MailboxID: &box.ID,
		DomainID: &domain.ID, RawStorageKey: queued, Retention: time.Hour, Status: models.SpoolStatusPending, CreatedAt: now}
	must(db.Create(&pending).Error)
	task := models.BatchTask{OwnerID: owner.ID, Name: "check", Mode: "quick", Status: "running", FirstStartedAt: &now, DurationMinutes: 10}
	must(db.Create(&task).Error)
	round := models.BatchRound{TaskID: task.ID, StartedAt: now, Deadline: now.Add(10 * time.Minute), CheckUntil: now.Add(12 * time.Minute), Status: "running"}
	must(db.Create(&round).Error)
	must(db.Create(&models.BatchTarget{TaskID: task.ID, RoundID: &round.ID, MailboxID: box.ID, Email: box.Email, EvidenceFrom: &now, Status: "waiting"}).Error)
	must(db.Create(&models.CreditLedger{UserID: owner.ID, RefID: "restore", Reason: "adjustment", DeltaCents: 103, DeltaCalls: 7}).Error)
	must(db.Create(&models.APICallHold{ID: "pending", UserID: owner.ID, Source: "wallet", Calls: 1}).Error)
	closeGormDB(t, db)
	must(os.CopyFS(restored, os.DirFS(source)))

	for pass := 1; pass <= 2; pass++ {
		db, store := openSite(restored)
		var users []models.User
		must(db.Order("id").Find(&users).Error)
		if len(users) != 2 || users[0].ID != root.ID || !users[0].IsSiteRoot() || users[1].IsSiteRoot() ||
			!users[1].HasAdminPermission(models.AdminInventory) || users[1].HasAdminPermission(models.AdminUsers) {
			t.Fatalf("restart %d: root or grants changed", pass)
		}
		var d models.Domain
		must(db.First(&d, domain.ID).Error)
		if d.PoolOrigin != "user" || d.PoolMembership != models.PoolMembershipSuspended || d.DonatedAt == nil || !d.DonatedAt.Equal(now) {
			t.Fatalf("restart %d: suspended donation changed", pass)
		}
		var m models.Message
		var a models.MessageAttachment
		var spool models.InboundSpoolItem
		must(db.Where("id = ? AND owner_id = ? AND mailbox_id = ?", msg.ID, owner.ID, box.ID).First(&m).Error)
		must(db.Where("message_id = ?", m.ID).First(&a).Error)
		must(db.Where("status = ? AND mailbox_id = ?", models.SpoolStatusPending, box.ID).First(&spool).Error)
		if m.AcceptedAt == nil || !m.AcceptedAt.Equal(now) || spool.Retention != time.Hour || spool.MessageID != pending.MessageID || a.SHA256 != att.SHA256 {
			t.Fatalf("restart %d: acceptance, spool or attachment metadata changed", pass)
		}
		for _, obj := range []struct{ key, content string }{{m.RawStorageKey, "Subject: stored\r\n\r\nbody"}, {a.StorageKey, string(blob)}, {spool.RawStorageKey, "Subject: queued\r\n\r\npending"}} {
			data, err := store.Read(obj.key)
			must(err)
			if string(data) != obj.content {
				t.Fatalf("restart %d: object mismatch for %s", pass, obj.key)
			}
		}
		var r models.BatchRound
		must(db.Where("task_id = ? AND ended_at IS NULL", task.ID).First(&r).Error)
		if r.ID != round.ID || !r.Deadline.Equal(round.Deadline) || !r.CheckUntil.Equal(round.CheckUntil) {
			t.Fatalf("restart %d: round or deadlines changed", pass)
		}
		var count int64
		for name, query := range map[string]*gorm.DB{
			"target":   db.Model(&models.BatchTarget{}).Where("round_id = ? AND mailbox_id = ? AND status = ?", r.ID, box.ID, "waiting"),
			"evidence": db.Model(&models.DeliveryEvidence{}).Where("message_id = ? AND mailbox_id = ? AND accepted_at = ?", m.ID, box.ID, now),
			"ledger":   db.Model(&models.CreditLedger{}).Where("user_id = ? AND delta_cents = 103 AND delta_calls = 7", owner.ID),
			"hold":     db.Model(&models.APICallHold{}).Where("user_id = ? AND id = ? AND calls = 1", owner.ID, "pending"),
		} {
			must(query.Count(&count).Error)
			if count != 1 {
				t.Fatalf("restart %d: %s count = %d", pass, name, count)
			}
		}
		closeGormDB(t, db)
	}
}
