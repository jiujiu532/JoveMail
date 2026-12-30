package pgtest

import (
	"sync"
	"testing"
	"time"

	"jovemail/internal/db"
	"jovemail/internal/domainpool"
	"jovemail/internal/models"

	"gorm.io/gorm"
)

// TestPostgresT12Migration000031IdempotentAndUpgrade 验证 000031 迁移在空库双次 AutoMigrate
// 与存量旧表升级补列场景下的双轨幂等与索引完备性。
func TestPostgresT12Migration000031IdempotentAndUpgrade(t *testing.T) {
	name := createTestDatabase(t)
	for pass := 1; pass <= 2; pass++ {
		conn := connectPostgres(t, name)
		requirePG(t, db.AutoMigrate(conn))

		var valid bool
		requirePG(t, conn.Raw(`SELECT
			EXISTS (SELECT 1 FROM schema_migrations WHERE version = 31 AND name = 'dns_change_set_context')
			AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name='dns_change_sets' AND column_name='zone_id' AND is_nullable='NO')
			AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name='dns_change_sets' AND column_name='preview_expires_at')
			AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name='dns_change_sets' AND column_name='confirm_token_hash' AND is_nullable='NO')
			AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name='dns_change_sets' AND column_name='error_message' AND is_nullable='NO')
			AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'idx_dns_change_sets_zone_id'::regclass AND indisvalid)
			AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'idx_dns_change_sets_user_created_id'::regclass AND indisvalid)
			AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'idx_dns_change_sets_user_provider_zone_status'::regclass AND indisvalid)
			AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'idx_donate_domain_ledgers_created_id'::regclass AND indisvalid)
			AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'idx_donate_domain_ledgers_status_created_id'::regclass AND indisvalid)
			AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'idx_domain_check_runs_started_id'::regclass AND indisvalid)
			AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'idx_domain_check_runs_status_started_id'::regclass AND indisvalid)`).Scan(&valid).Error)
		if !valid {
			t.Fatalf("pass %d: missing 000031 columns or query indexes", pass)
		}
		pool, err := conn.DB()
		requirePG(t, err)
		requirePG(t, pool.Close())
	}

	// 模拟存量表升级：移除 4 列与 31 号迁移记录，重跑 AutoMigrate 应幂等补列补索引并保留历史行。
	conn := connectPostgres(t, name)
	legacy := models.DNSChangeSet{
		ProviderAccountID: 1,
		ZoneName:          "legacy.example.test",
		Status:            "applied",
		Summary:           "legacy row",
		RequestedByUserID: 1,
	}
	requirePG(t, conn.Create(&legacy).Error)
	requirePG(t, conn.Exec(`
		ALTER TABLE dns_change_sets
		DROP COLUMN zone_id,
		DROP COLUMN preview_expires_at,
		DROP COLUMN confirm_token_hash,
		DROP COLUMN error_message
	`).Error)
	requirePG(t, conn.Exec(`DELETE FROM schema_migrations WHERE version = 31`).Error)
	requirePG(t, db.AutoMigrate(conn))

	var reloaded models.DNSChangeSet
	requirePG(t, conn.First(&reloaded, legacy.ID).Error)
	if reloaded.ZoneName != "legacy.example.test" || reloaded.ZoneID != "" || reloaded.ConfirmTokenHash != "" || reloaded.ErrorMessage != "" {
		t.Fatalf("unexpected upgraded legacy change set: %+v", reloaded)
	}
}

// TestPostgresDNSChangeSetConcurrentAtomicClaim 验证在 PostgreSQL 实库下并发抢占同一 previewed
// DNS 变更集时，最多仅有 1 个事务能将状态原子推进为 applying。
func TestPostgresDNSChangeSetConcurrentAtomicClaim(t *testing.T) {
	conn := openPostgres(t)
	expires := time.Now().UTC().Add(15 * time.Minute)
	cs := models.DNSChangeSet{
		ProviderAccountID: 7,
		ZoneID:            "cf-zone-pg-1",
		ZoneName:          "pg-race.example.test",
		Status:            "previewed",
		Summary:           "update 1",
		RequestedByUserID: 9,
		PreviewExpiresAt:  &expires,
		ConfirmTokenHash:  "deadbeef0123456789abcdef0123456789abcdef0123456789abcdef01234567",
	}
	requirePG(t, conn.Create(&cs).Error)

	const workers = 6
	var wg sync.WaitGroup
	start := make(chan struct{})
	claimedCh := make(chan bool, workers)
	errCh := make(chan error, workers)

	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			var won bool
			err := conn.Transaction(func(tx *gorm.DB) error {
				res := tx.Model(&models.DNSChangeSet{}).
					Where("id = ? AND requested_by_user_id = ? AND status = ? AND confirm_token_hash = ?", cs.ID, cs.RequestedByUserID, "previewed", cs.ConfirmTokenHash).
					Update("status", "applying")
				if res.Error != nil {
					return res.Error
				}
				won = res.RowsAffected == 1
				return nil
			})
			if err != nil {
				errCh <- err
				return
			}
			claimedCh <- won
		}()
	}
	close(start)
	wg.Wait()
	close(claimedCh)
	close(errCh)

	for err := range errCh {
		requirePG(t, err)
	}
	wins := 0
	for won := range claimedCh {
		if won {
			wins++
		}
	}
	if wins != 1 {
		t.Fatalf("concurrent atomic claim wins = %d, want exactly 1", wins)
	}
}

// TestPostgresDonateThresholdUnblockTransaction 验证在 PostgreSQL 实库下按当前 exit_limit
// 复核解封事务：达标用户一次性清除全部有效违规，未达标用户原样保留违规且返回 ErrDonateNotBlocked。
func TestPostgresDonateThresholdUnblockTransaction(t *testing.T) {
	conn := openPostgres(t)
	now := time.Now().UTC()
	if _, err := domainpool.LoadSettings(conn); err != nil {
		t.Fatal(err)
	}

	userA := models.User{Email: "pg-donor-a@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	userB := models.User{Email: "pg-donor-b@example.test", PasswordHash: "x", Role: models.UserRoleUser, Enabled: true}
	requirePG(t, conn.Create(&userA).Error)
	requirePG(t, conn.Create(&userB).Error)

	for i := 1; i <= 3; i++ {
		l := models.DonateDomainLedger{
			UserID: userA.ID, Domain: "pg-a-" + string(rune('0'+i)) + ".com",
			Stage: models.DonateStageJunior, Status: models.DonateLedgerExitedUser, EligibleFrom: now,
		}
		requirePG(t, conn.Create(&l).Error)
		requirePG(t, conn.Create(&models.DonateViolation{
			UserID: userA.ID, LedgerID: l.ID, Reason: models.DonateLedgerExitedUser, ExpiresAt: now.Add(24 * time.Hour),
		}).Error)
	}
	lb := models.DonateDomainLedger{
		UserID: userB.ID, Domain: "pg-b-1.com",
		Stage: models.DonateStageJunior, Status: models.DonateLedgerExitedUser, EligibleFrom: now,
	}
	requirePG(t, conn.Create(&lb).Error)
	requirePG(t, conn.Create(&models.DonateViolation{
		UserID: userB.ID, LedgerID: lb.ID, Reason: models.DonateLedgerExitedUser, ExpiresAt: now.Add(24 * time.Hour),
	}).Error)

	// 用户 B 仅 1 次违规 < 阈值 3：绝不清除，返回 ErrDonateNotBlocked。
	errB := conn.Transaction(func(tx *gorm.DB) error {
		_, err := domainpool.ReleaseViolationsIfBlocked(tx, userB.ID, 99, now)
		return err
	})
	if errB != domainpool.ErrDonateNotBlocked {
		t.Fatalf("user B unblock err = %v, want ErrDonateNotBlocked", errB)
	}

	// 用户 A 达阈值 3：一次性清除全部 3 次有效违规。
	var outA domainpool.UnblockOutcome
	requirePG(t, conn.Transaction(func(tx *gorm.DB) error {
		var err error
		outA, err = domainpool.ReleaseViolationsIfBlocked(tx, userA.ID, 99, now)
		return err
	}))
	if outA.Released != 3 || outA.ExitLimit != 3 {
		t.Fatalf("user A unblock outcome = %+v, want Released=3 ExitLimit=3", outA)
	}

	counts, err := domainpool.ActiveViolationCountsByUser(conn, []uint{userA.ID, userB.ID}, now)
	requirePG(t, err)
	if counts[userA.ID] != 0 || counts[userB.ID] != 1 {
		t.Fatalf("active violation counts after unblock = %+v, want A=0 B=1", counts)
	}
}
