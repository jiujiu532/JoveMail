package pgtest

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"jovemail/internal/db"
	"jovemail/internal/mailstore"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

// 在另一个空库恢复，原信和附件单独复制。仅把自动生成的数据库名传给客户端。
func TestPostgresOfflineSiteRestore(t *testing.T) {
	source := createTestDatabase(t)
	conn := connectPostgres(t, source)
	requirePG(t, db.AutoMigrate(conn))
	base := t.TempDir()
	store, err := mailstore.New(filepath.Join(base, "mail"))
	requirePG(t, err)
	now := time.Now().UTC().Truncate(time.Microsecond)
	root := models.User{Email: "root@example.test", Role: models.UserRoleAdmin, IsRoot: true, Enabled: true}
	owner := models.User{Email: "owner@example.test", Role: models.UserRoleAdmin, Enabled: true, AdminPermissions: models.AdminPermissions{models.AdminInventory}}
	requirePG(t, conn.Create(&root).Error)
	requirePG(t, conn.Create(&owner).Error)
	rootID := root.ID
	_, _, err = db.ConfirmSiteCalendar(conn, "Asia/Shanghai", &rootID, models.SiteCalendarSourceInstall, now)
	requirePG(t, err)
	domain := models.Domain{Domain: "recover.test", OwnerID: &owner.ID, Mode: models.DomainModePublic, PoolOrigin: models.PoolOriginUser, PoolMembership: models.PoolMembershipSuspended, DonatedAt: &now}
	requirePG(t, conn.Create(&domain).Error)
	box := models.Mailbox{OwnerID: owner.ID, DomainID: domain.ID, Email: "box@recover.test", LocalPart: "box", Host: domain.Domain}
	requirePG(t, conn.Create(&box).Error)
	const raw = "Subject: saved\r\n\r\nmail body"
	const pending = "Subject: queued\r\n\r\nqueued body"
	const file = "attachment bytes"
	key, err := store.StoreEML("saved", []byte(raw))
	requirePG(t, err)
	msg := models.Message{ID: "saved", OwnerID: &owner.ID, DomainID: &domain.ID, MailboxID: &box.ID, Recipient: box.Email, RootDomain: domain.Domain, RecipientDomain: domain.Domain, RawStorageKey: key, AcceptedAt: &now, ExpiresAt: now.Add(time.Hour)}
	requirePG(t, conn.Create(&msg).Error)
	requirePG(t, models.RecordDeliveryEvidence(conn, msg))
	blob, err := store.StoreAttachment(msg.ID, 1, "receipt.tmp", []byte(file))
	requirePG(t, err)
	att := models.MessageAttachment{ID: "receipt", MessageID: msg.ID, Sequence: 1, Filename: "receipt.tmp", StorageKey: blob, SizeBytes: int64(len(file)), SHA256: mailstore.SHA256Hex([]byte(file))}
	requirePG(t, conn.Create(&att).Error)
	queued, err := store.StoreEML("queued", []byte(pending))
	requirePG(t, err)
	requirePG(t, conn.Create(&models.InboundSpoolItem{MessageID: "queued", Recipient: box.Email, OwnerID: &owner.ID, MailboxID: &box.ID, DomainID: &domain.ID, RawStorageKey: queued, ReservedBytes: int64(len(pending)), Retention: time.Hour, Status: models.SpoolStatusPending, CreatedAt: now}).Error)
	task := models.BatchTask{
		OwnerID: owner.ID, Name: "restore", Mode: "quick", Status: "running", Revision: 1,
		Sender: "sender@example.test", Subject: "queued", Contains: "body",
		FirstStartedAt: &now, DurationMinutes: 10,
	}
	requirePG(t, conn.Create(&task).Error)
	round := models.BatchRound{TaskID: task.ID, StartedAt: now, Deadline: now.Add(10 * time.Minute), CheckUntil: now.Add(12 * time.Minute), Status: "running"}
	requirePG(t, conn.Create(&round).Error)
	requirePG(t, conn.Create(&models.BatchTarget{TaskID: task.ID, RoundID: &round.ID, MailboxID: box.ID, Email: box.Email, EvidenceFrom: &now, Status: "waiting"}).Error)
	requirePG(t, conn.Create(&models.CreditLedger{UserID: owner.ID, Reason: "adjustment", RefID: "restore", DeltaCents: 103, DeltaCalls: 7}).Error)
	requirePG(t, conn.Create(&models.APICallHold{ID: "pending", UserID: owner.ID, Source: "wallet", Calls: 1}).Error)

	// 先校验源库默认值，再逐阶段对比原行，避免迁移补种掩盖恢复缺失。
	defaults := []struct {
		code    string
		monthly int64
		quota   string
	}{
		{models.PlanCodeFree, 0, db.FreePlanQuotaJSON},
		{models.PlanCodePlus, 990, db.PlusPlanQuotaJSON},
		{models.PlanCodePro, 2990, db.ProPlanQuotaJSON},
		{models.PlanCodeMax, 9990, db.MaxPlanQuotaJSON},
	}
	var sourcePlans []models.Plan
	checkState := func(c *gorm.DB, stage string) {
		t.Helper()
		cal, calRow, calErr := db.LoadSiteCalendar(c)
		if calErr != nil || cal == nil || calRow == nil || cal.Name() != "Asia/Shanghai" || calRow.Source != models.SiteCalendarSourceInstall || !calRow.ConfirmedAt.Equal(now) {
			t.Fatalf("%s: site_calendar mismatch: cal=%v row=%+v err=%v", stage, cal, calRow, calErr)
		}
		var got models.BatchTask
		if err := c.First(&got, task.ID).Error; err != nil {
			t.Fatalf("%s: read batch task: %v", stage, err)
		}
		if got.ID != task.ID || got.OwnerID != task.OwnerID || got.Name != task.Name || got.Mode != task.Mode ||
			got.Status != task.Status || got.Revision != task.Revision || got.DurationMinutes != task.DurationMinutes ||
			got.Sender != task.Sender || got.Subject != task.Subject || got.Contains != task.Contains ||
			got.FirstStartedAt == nil || !got.FirstStartedAt.Equal(now) {
			t.Fatalf("%s: batch task %d changed", stage, task.ID)
		}
		var plans []models.Plan
		if err := c.Order("sort_order, code").Find(&plans).Error; err != nil {
			t.Fatalf("%s: read plans: %v", stage, err)
		}
		if len(plans) != len(defaults) {
			t.Fatalf("%s: got %d plans, want %d", stage, len(plans), len(defaults))
		}
		for i, want := range defaults {
			p := plans[i]
			if p.ID == 0 || p.Code != want.code || !p.IsActive || !p.Listed || p.Featured != (p.Code == models.PlanCodePro) ||
				p.PriceMonthlyCents != want.monthly || p.PriceQuarterlyCents != 0 || p.PriceYearlyCents != 0 ||
				p.QuotaJSON != want.quota || p.Tier != 0 || p.DomainFreeMonthly != 0 || p.RentalDiscountBPS != 0 {
				t.Fatalf("%s: unexpected defaults for %s plan", stage, want.code)
			}
			if sourcePlans != nil {
				gotPlan := p
				wantPlan := sourcePlans[i]
				sameBenefit := (gotPlan.CurrentBenefitID == nil && wantPlan.CurrentBenefitID == nil) ||
					(gotPlan.CurrentBenefitID != nil && wantPlan.CurrentBenefitID != nil && *gotPlan.CurrentBenefitID == *wantPlan.CurrentBenefitID)
				gotPlan.CurrentBenefitID = nil
				wantPlan.CurrentBenefitID = nil
				if !sameBenefit || gotPlan != wantPlan {
					t.Fatalf("%s: %s plan differs from source", stage, want.code)
				}
			}
		}
		if sourcePlans == nil {
			sourcePlans = plans
		}
	}
	checkState(conn, "source")
	pool, err := conn.DB()
	requirePG(t, err)
	requirePG(t, pool.Close())

	dest := createTestDatabase(t)
	dump := filepath.Join(base, "site.dump")
	client := func(tool, name string, args ...string) {
		t.Helper()
		flags := []string{"--no-password", "--host=127.0.0.1", "--port=" + os.Getenv("JOVEMAIL_TEST_PG_PORT"), "--username=jm_test", "--dbname=" + name}
		// 让客户端通过完整程序路径定位自身，子进程无需继承 PATH。
		bin, err := exec.LookPath(tool)
		requirePG(t, err)
		cmd := exec.CommandContext(t.Context(), bin, append(flags, args...)...)
		// 只传口令文件路径和必要环境，防止外部 PGHOSTADDR、PGSERVICE 等改变连接目标。
		cmd.Env = []string{
			"PGPASSFILE=" + os.Getenv("PGPASSFILE"),
			"PGSSLMODE=disable", "PGGSSENCMODE=disable", "PGCONNECT_TIMEOUT=5",
			"TEMP=" + base, "TMP=" + base, "TMPDIR=" + base,
		}
		if root := os.Getenv("SystemRoot"); root != "" {
			cmd.Env = append(cmd.Env, "SystemRoot="+root)
		}
		cmd.Stderr = os.Stderr
		requirePG(t, cmd.Run())
	}
	client("pg_dump", source, "--format=custom", "--file="+dump)
	client("pg_restore", dest, "--exit-on-error", "--single-transaction", "--no-owner", dump)
	copyDir := filepath.Join(base, "restored")
	requirePG(t, os.CopyFS(copyDir, os.DirFS(filepath.Join(base, "mail"))))
	restored, err := mailstore.New(copyDir)
	requirePG(t, err)
	for pass := 1; pass <= 2; pass++ {
		c := connectPostgres(t, dest)
		if pass == 1 {
			checkState(c, "restored before migration")
		}
		requirePG(t, db.AutoMigrate(c))
		checkState(c, fmt.Sprintf("restored after migration %d", pass))
		var users []models.User
		requirePG(t, c.Order("id").Find(&users).Error)
		if len(users) != 2 || !users[0].IsSiteRoot() || users[1].IsSiteRoot() || !users[1].HasAdminPermission(models.AdminInventory) || users[1].HasAdminPermission(models.AdminUsers) {
			t.Fatalf("pass %d: unexpected grants", pass)
		}
		var d models.Domain
		var m models.Message
		var a models.MessageAttachment
		var q models.InboundSpoolItem
		requirePG(t, c.First(&d, domain.ID).Error)
		requirePG(t, c.First(&models.Mailbox{}, "id = ? AND owner_id = ? AND domain_id = ? AND email = ?", box.ID, owner.ID, d.ID, box.Email).Error)
		requirePG(t, c.First(&m, "id = ? AND mailbox_id = ?", msg.ID, box.ID).Error)
		requirePG(t, c.First(&a, "message_id = ?", m.ID).Error)
		requirePG(t, c.First(&q, "message_id = ? AND status = ?", "queued", models.SpoolStatusPending).Error)
		if d.PoolOrigin != domain.PoolOrigin || d.PoolMembership != domain.PoolMembership || d.DonatedAt == nil || !d.DonatedAt.Equal(now) || m.AcceptedAt == nil || !m.AcceptedAt.Equal(now) || a.SHA256 != att.SHA256 || q.ReservedBytes != int64(len(pending)) || q.Retention != time.Hour {
			t.Fatalf("pass %d: restored metadata changed", pass)
		}
		for _, item := range []struct{ key, want string }{{m.RawStorageKey, raw}, {q.RawStorageKey, pending}, {a.StorageKey, file}} {
			content, err := restored.Read(item.key)
			requirePG(t, err)
			if string(content) != item.want {
				t.Fatalf("pass %d: restored object mismatch", pass)
			}
		}
		requirePG(t, c.First(&models.BatchRound{}, "task_id = ? AND deadline = ? AND check_until = ? AND ended_at IS NULL", task.ID, round.Deadline, round.CheckUntil).Error)
		requirePG(t, c.First(&models.BatchTarget{}, "round_id = ? AND mailbox_id = ? AND status = ?", round.ID, box.ID, "waiting").Error)
		requirePG(t, c.First(&models.DeliveryEvidence{}, "message_id = ? AND accepted_at = ?", m.ID, now).Error)
		requirePG(t, c.First(&models.CreditLedger{}, "user_id = ? AND delta_cents = ? AND delta_calls = ?", owner.ID, 103, 7).Error)
		requirePG(t, c.First(&models.APICallHold{}, "user_id = ? AND id = ? AND calls = ? AND source = ? AND cents = ?", owner.ID, "pending", 1, "wallet", 0).Error)
		pool, err := c.DB()
		requirePG(t, err)
		requirePG(t, pool.Close())
	}
}
