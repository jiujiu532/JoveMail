package pgtest

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"jovemail/internal/batchreview"
	"jovemail/internal/db"
	"jovemail/internal/events"
	"jovemail/internal/jobs"
	"jovemail/internal/mailstore"
	"jovemail/internal/models"
	"jovemail/internal/remotesync"
	"jovemail/internal/spool"

	"github.com/google/uuid"
	"gorm.io/gorm"
)

type pgT17AtomicClock struct {
	unixNano atomic.Int64
}

func newPGT17AtomicClock(start time.Time) *pgT17AtomicClock {
	c := &pgT17AtomicClock{}
	c.unixNano.Store(start.UTC().UnixNano())
	return c
}

func (c *pgT17AtomicClock) Now() time.Time {
	return time.Unix(0, c.unixNano.Load()).UTC()
}

func (c *pgT17AtomicClock) Set(t time.Time) {
	c.unixNano.Store(t.UTC().UnixNano())
}

func (c *pgT17AtomicClock) Advance(d time.Duration) {
	c.unixNano.Add(int64(d))
}

func TestPostgresT17Migration000035DoubleAutoMigrateAndCheckSchemaReady(t *testing.T) {
	name := createTestDatabase(t)

	// 1. 空库未迁移时 CheckSchemaReady 必须 fail-closed 报错。
	emptyConn := connectPostgres(t, name)
	if _, err := db.CheckSchemaReady(emptyConn); err == nil || !strings.Contains(err.Error(), "schema_migrations") {
		t.Fatalf("PG empty DB CheckSchemaReady err = %v, want missing schema_migrations error", err)
	}

	// 2. 连续双次 AutoMigrate + RunMigrations + EnsureWorkerRuntimeSchema 必须完全幂等。
	var latestConn *gorm.DB
	for pass := 1; pass <= 2; pass++ {
		conn := connectPostgres(t, name)
		requirePG(t, db.AutoMigrate(conn))
		requirePG(t, db.RunMigrations(conn))
		requirePG(t, db.EnsureWorkerRuntimeSchema(conn))

		var ok bool
		requirePG(t, conn.Raw(`SELECT
			EXISTS (SELECT 1 FROM schema_migrations WHERE version = 35 AND name = 'external_worker_runtime')
			AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'storage_identities')
			AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'worker_role_states')
			AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'worker_instances')
			AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'runtime_events')
			AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'idx_worker_instances_status_heartbeat'::regclass AND indisvalid)
			AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'idx_runtime_events_created_id'::regclass AND indisvalid)`).Scan(&ok).Error)
		if !ok {
			t.Fatalf("pass %d: PG migration 000035 tables or indexes missing/invalid", pass)
		}

		states, err := db.LoadWorkerRoleStates(conn)
		requirePG(t, err)
		for _, role := range models.AllWorkerRoles() {
			st, exists := states[role]
			if !exists || st.Mode != models.WorkerModeLocal || st.ConfigEpoch != 1 {
				t.Fatalf("pass %d: unexpected seeded worker_role_state for %q: exists=%v state=%+v", pass, role, exists, st)
			}
		}
		latestConn = conn
	}

	// 3. 完整迁移后 CheckSchemaReady 通过并返回最高版本号；缺版本或超前版本均 fail-closed。
	expectedVer, err := db.ExpectedSchemaVersion(latestConn)
	requirePG(t, err)
	if expectedVer < 35 {
		t.Fatalf("PG ExpectedSchemaVersion = %d, want >= 35", expectedVer)
	}
	gotVer, err := db.CheckSchemaReady(latestConn)
	if err != nil || gotVer != expectedVer {
		t.Fatalf("PG CheckSchemaReady = (%d, %v), want (%d, nil)", gotVer, err, expectedVer)
	}

	requirePG(t, latestConn.Exec("DELETE FROM schema_migrations WHERE version = ?", expectedVer).Error)
	if _, err := db.CheckSchemaReady(latestConn); err == nil || !strings.Contains(err.Error(), "missing migrations") {
		t.Fatalf("PG CheckSchemaReady missing version err = %v, want missing migrations", err)
	}

	requirePG(t, latestConn.Exec("INSERT INTO schema_migrations (version, name) VALUES (?, ?)", expectedVer, "external_worker_runtime").Error)
	requirePG(t, latestConn.Exec("INSERT INTO schema_migrations (version, name) VALUES (?, ?)", expectedVer+10, "future_unrecognized_migration").Error)
	if _, err := db.CheckSchemaReady(latestConn); err == nil || !strings.Contains(err.Error(), "unknown migrations") {
		t.Fatalf("PG CheckSchemaReady ahead version err = %v, want unknown migrations", err)
	}
}

func TestPostgresT17WorkerRoleModeEpochFencingAndLeaseInvalidation(t *testing.T) {
	conn := openPostgres(t)
	now := time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)

	// 1. local -> external：推进 config_epoch 到 2，允许新代次校验与角色选主租约。
	extState, err := db.SyncWorkerRoleMode(conn, models.WorkerRoleReview, models.WorkerModeExternal, now)
	requirePG(t, err)
	if extState.Mode != models.WorkerModeExternal || extState.ConfigEpoch != 2 {
		t.Fatalf("PG local->external state = %+v, want mode=external epoch=2", extState)
	}
	valid, err := db.VerifyWorkerRoleEpoch(conn, models.WorkerRoleReview, models.WorkerModeExternal, extState.ConfigEpoch)
	requirePG(t, err)
	if !valid {
		t.Fatal("PG VerifyWorkerRoleEpoch expected true for active external epoch")
	}

	fence, acquired, err := db.TryAcquireWorkerRoleLease(conn, models.WorkerRoleReview, "pg-review-ext-1", models.WorkerModeExternal, extState.ConfigEpoch, 30*time.Second, now)
	requirePG(t, err)
	if !acquired || fence < 1 {
		t.Fatalf("PG TryAcquireWorkerRoleLease = (%d, %v), want acquired with fence >= 1", fence, acquired)
	}

	// 同模式重复同步幂等不递增代次。
	sameState, err := db.SyncWorkerRoleMode(conn, models.WorkerRoleReview, models.WorkerModeExternal, now.Add(time.Second))
	requirePG(t, err)
	if sameState.ConfigEpoch != extState.ConfigEpoch {
		t.Fatalf("PG idempotent mode sync incremented epoch %d -> %d", extState.ConfigEpoch, sameState.ConfigEpoch)
	}

	// 2. external -> local 回退：推进 config_epoch 到 3，清空旧角色租约并递增 fence，旧代次立即失效。
	localState, err := db.SyncWorkerRoleMode(conn, models.WorkerRoleReview, models.WorkerModeLocal, now.Add(2*time.Second))
	requirePG(t, err)
	if localState.Mode != models.WorkerModeLocal || localState.ConfigEpoch != 3 ||
		localState.LeaseHolder != "" || localState.LeaseExpiresAt != nil || localState.LeaseFence <= fence {
		t.Fatalf("PG external->local fallback state unexpected: %+v (old fence=%d)", localState, fence)
	}

	validOld, err := db.VerifyWorkerRoleEpoch(conn, models.WorkerRoleReview, models.WorkerModeExternal, extState.ConfigEpoch)
	requirePG(t, err)
	if validOld {
		t.Fatal("PG old external epoch must fail VerifyWorkerRoleEpoch after fallback to local")
	}
	validLocal, err := db.VerifyWorkerRoleEpoch(conn, models.WorkerRoleReview, models.WorkerModeLocal, localState.ConfigEpoch)
	requirePG(t, err)
	if !validLocal {
		t.Fatal("PG current local epoch expected to pass VerifyWorkerRoleEpoch")
	}

	_, acquiredOld, err := db.TryAcquireWorkerRoleLease(conn, models.WorkerRoleReview, "pg-review-ext-1", models.WorkerModeExternal, extState.ConfigEpoch, 30*time.Second, now.Add(3*time.Second))
	requirePG(t, err)
	if acquiredOld {
		t.Fatal("PG stale external epoch must not acquire or renew role lease after fallback")
	}
}

func TestPostgresT17DualSpoolProcessorsSkipLockedZeroDuplicate(t *testing.T) {
	now := time.Date(2026, 12, 30, 10, 0, 0, 0, time.UTC)
	clk := newPGT17AtomicClock(now)
	baseConn := openPostgres(t)
	conn := baseConn.Session(&gorm.Session{NowFunc: clk.Now})

	root := models.User{
		Email:         "pg-t17-spool-root@example.test",
		PasswordHash:  "x",
		Role:          models.UserRoleAdmin,
		IsRoot:        true,
		Enabled:       true,
		EmailVerified: true,
	}
	requirePG(t, conn.Create(&root).Error)
	cal, _, err := db.ConfirmSiteCalendar(conn, "Asia/Shanghai", &root.ID, models.SiteCalendarSourceInstall, now)
	requirePG(t, err)

	dom := models.Domain{
		Domain:         "t17spool.test",
		Mode:           models.DomainModePublic,
		Active:         true,
		MXVerified:     true,
		PoolMembership: models.PoolMembershipIn,
	}
	requirePG(t, conn.Create(&dom).Error)
	box := models.Mailbox{
		OwnerID:   root.ID,
		DomainID:  dom.ID,
		Host:      dom.Domain,
		LocalPart: "inbox",
		Email:     "inbox@" + dom.Domain,
	}
	requirePG(t, conn.Create(&box).Error)

	store, err := mailstore.New(t.TempDir())
	requirePG(t, err)

	enqueueSpoolMail := func(subject string) models.InboundSpoolItem {
		t.Helper()
		msgID := uuid.NewString()
		raw := fmt.Sprintf("From: sender@example.test\r\nTo: %s\r\nSubject: %s\r\nMessage-ID: <%s@example.test>\r\n\r\nHello %s\r\n",
			box.Email, subject, msgID, subject)
		rawKey, storeErr := store.StoreEML(msgID, []byte(raw))
		requirePG(t, storeErr)
		item := models.InboundSpoolItem{
			MessageID:     msgID,
			Recipient:     box.Email,
			OwnerID:       &root.ID,
			DomainID:      &dom.ID,
			MailboxID:     &box.ID,
			RawStorageKey: rawKey,
			Status:        models.SpoolStatusPending,
			MaxAttempts:   8,
			CreatedAt:     now.Add(-time.Minute),
		}
		requirePG(t, conn.Create(&item).Error)
		return item
	}

	singleItem := enqueueSpoolMail("PG-Single-SkipLocked")

	var onMsgCount atomic.Int32
	pA := &spool.Processor{
		DB:        conn.Session(&gorm.Session{NewDB: true, NowFunc: clk.Now}),
		Store:     store,
		Calendar:  cal,
		Retention: 24 * time.Hour,
		WorkerID:  "pg-spool-worker-a",
		OnMessage: func(string, events.MessageEvent) {
			onMsgCount.Add(1)
		},
	}
	pB := &spool.Processor{
		DB:        conn.Session(&gorm.Session{NewDB: true, NowFunc: clk.Now}),
		Store:     store,
		Calendar:  cal,
		Retention: 24 * time.Hour,
		WorkerID:  "pg-spool-worker-b",
		OnMessage: func(string, events.MessageEvent) {
			onMsgCount.Add(1)
		},
	}

	// 1. 单封邮件双 Processor 并发抢单：PG16 FOR UPDATE SKIP LOCKED 保证恰好 1 路胜出、精确物化 1 条 Message。
	barrier := make(chan struct{})
	var wg sync.WaitGroup
	var procA, procB bool
	var errA, errB error
	wg.Add(2)
	go func() {
		defer wg.Done()
		<-barrier
		procA, errA = pA.ProcessOne(t.Context())
	}()
	go func() {
		defer wg.Done()
		<-barrier
		procB, errB = pB.ProcessOne(t.Context())
	}()
	close(barrier)
	wg.Wait()

	requirePG(t, errA)
	requirePG(t, errB)
	if procA == procB {
		t.Fatalf("PG dual spool ProcessOne expected exactly 1 winner, got procA=%v procB=%v", procA, procB)
	}
	if onMsgCount.Load() != 1 {
		t.Fatalf("PG OnMessage count = %d, want 1", onMsgCount.Load())
	}

	var singleMsgCount int64
	requirePG(t, conn.Model(&models.Message{}).Count(&singleMsgCount).Error)
	if singleMsgCount != 1 {
		t.Fatalf("PG messages count after dual claim = %d, want 1", singleMsgCount)
	}
	var refreshedItem models.InboundSpoolItem
	requirePG(t, conn.First(&refreshedItem, singleItem.ID).Error)
	if refreshedItem.Status != models.SpoolStatusCompleted || refreshedItem.AttemptCount != 1 || refreshedItem.LockedBy != "" {
		t.Fatalf("PG spool item state unexpected: %+v", refreshedItem)
	}

	// 2. 再投递 8 封邮件由双 Processor 并发竞争消费至队列清空：精确物化 9 条 Message，零重复零错误。
	const extraCount = 8
	for i := 0; i < extraCount; i++ {
		enqueueSpoolMail(fmt.Sprintf("PG-Batch-SkipLocked-%02d", i))
	}
	batchBarrier := make(chan struct{})
	var batchWG sync.WaitGroup
	batchErrs := make([]error, 2)
	for idx, proc := range []*spool.Processor{pA, pB} {
		batchWG.Add(1)
		go func(i int, p *spool.Processor) {
			defer batchWG.Done()
			<-batchBarrier
			for {
				worked, pErr := p.ProcessOne(t.Context())
				if pErr != nil {
					batchErrs[i] = pErr
					return
				}
				if !worked {
					return
				}
			}
		}(idx, proc)
	}
	close(batchBarrier)
	batchWG.Wait()

	for i, bErr := range batchErrs {
		if bErr != nil {
			t.Fatalf("PG spool batch worker %d error: %v", i, bErr)
		}
	}
	var totalMsgs int64
	requirePG(t, conn.Model(&models.Message{}).Count(&totalMsgs).Error)
	if totalMsgs != 1+extraCount {
		t.Fatalf("PG total materialized messages = %d, want %d", totalMsgs, 1+extraCount)
	}
	if int(onMsgCount.Load()) != 1+extraCount {
		t.Fatalf("PG total OnMessage callbacks = %d, want %d", onMsgCount.Load(), 1+extraCount)
	}
}

func TestPostgresT17DualBatchReviewRoleLeaseFailoverAndOptimisticLock(t *testing.T) {
	now := time.Date(2026, 12, 30, 11, 0, 0, 0, time.UTC)
	clk := newPGT17AtomicClock(now)
	baseConn := openPostgres(t)
	conn := baseConn.Session(&gorm.Session{NowFunc: clk.Now})

	owner := models.User{
		Email:         "pg-t17-review-owner@example.test",
		PasswordHash:  "x",
		Role:          models.UserRoleUser,
		Enabled:       true,
		EmailVerified: true,
	}
	requirePG(t, conn.Create(&owner).Error)
	dom := models.Domain{
		Domain:         "t17review.test",
		Mode:           models.DomainModePublic,
		Active:         true,
		MXVerified:     true,
		PoolMembership: models.PoolMembershipIn,
	}
	requirePG(t, conn.Create(&dom).Error)
	box := models.Mailbox{
		OwnerID:   owner.ID,
		DomainID:  dom.ID,
		Host:      dom.Domain,
		LocalPart: "verify",
		Email:     "verify@" + dom.Domain,
	}
	requirePG(t, conn.Create(&box).Error)

	state, err := db.SyncWorkerRoleMode(conn, models.WorkerRoleReview, models.WorkerModeExternal, now)
	requirePG(t, err)
	if state.ConfigEpoch != 2 {
		t.Fatalf("PG review external epoch = %d, want 2", state.ConfigEpoch)
	}

	deliverMail := func(received time.Time, id, subject string) {
		t.Helper()
		msg := models.Message{
			ID:              id,
			Recipient:       box.Email,
			RootDomain:      box.Host,
			RecipientDomain: box.Host,
			RecipientLocal:  box.LocalPart,
			MailboxID:       &box.ID,
			OwnerID:         &owner.ID,
			DomainID:        &dom.ID,
			FromAddress:     "orders@example.test",
			Subject:         subject,
			TextContent:     "body " + subject,
			AcceptedAt:      &received,
			CreatedAt:       received.Add(time.Second),
			ExpiresAt:       received.Add(24 * time.Hour),
		}
		requirePG(t, conn.Create(&msg).Error)
		requirePG(t, models.RecordDeliveryEvidence(conn, msg))
	}

	baseSvc := batchreview.Service{DB: conn, Grace: time.Minute}
	taskID, err := baseSvc.Create(owner.ID, batchreview.CreateInput{
		Name:            "pg-t17-failover",
		Mode:            "quick",
		DurationMinutes: 5,
		Targets:         []batchreview.TargetInput{{Email: box.Email, Expected: "PG-PASS-1"}},
	}, now)
	requirePG(t, err)
	requirePG(t, baseSvc.Start(owner.ID, taskID, batchreview.StartInput{}, now))

	nodeA := batchreview.NewService(batchreview.Service{
		DB:           baseConn.Session(&gorm.Session{NewDB: true, NowFunc: clk.Now}),
		Grace:        time.Minute,
		InstanceID:   "pg-review-node-a",
		RoleMode:     models.WorkerModeExternal,
		RoleEpoch:    state.ConfigEpoch,
		UseRoleLease: true,
		LeaseTTL:     15 * time.Second,
	})
	nodeB := batchreview.NewService(batchreview.Service{
		DB:           baseConn.Session(&gorm.Session{NewDB: true, NowFunc: clk.Now}),
		Grace:        time.Minute,
		InstanceID:   "pg-review-node-b",
		RoleMode:     models.WorkerModeExternal,
		RoleEpoch:    state.ConfigEpoch,
		UseRoleLease: true,
		LeaseTTL:     15 * time.Second,
	})

	// 1. 双节点并发抢占 review 角色级选主租约：恰好 1 个节点成为 leader 执行扫描。
	clk.Set(now.Add(time.Second))
	barrier := make(chan struct{})
	var wg sync.WaitGroup
	var ranA, ranB bool
	var errA, errB error
	wg.Add(2)
	go func() {
		defer wg.Done()
		<-barrier
		ranA, errA = nodeA.RunOnce(t.Context())
	}()
	go func() {
		defer wg.Done()
		<-barrier
		ranB, errB = nodeB.RunOnce(t.Context())
	}()
	close(barrier)
	wg.Wait()

	requirePG(t, errA)
	requirePG(t, errB)
	if ranA == ranB {
		t.Fatalf("PG dual review expected exactly 1 leader, got ranA=%v ranB=%v", ranA, ranB)
	}

	standby := nodeB
	standbyID := "pg-review-node-b"
	if ranB {
		standby = nodeA
		standbyID = "pg-review-node-a"
	}

	// 2. 租约有效期内 standby 跳过扫描。
	clk.Set(now.Add(5 * time.Second))
	ranBeforeExpiry, err := standby.RunOnce(t.Context())
	requirePG(t, err)
	if ranBeforeExpiry {
		t.Fatal("PG standby review node must not run while leader lease is valid")
	}

	// 3. 租约过期后 standby 自动交接并完成批量核对任务。
	deliverMail(now.Add(10*time.Second), "pg-msg-pass-1", "Code PG-PASS-1")
	clk.Set(now.Add(20 * time.Second))
	ranAfterExpiry, err := standby.RunOnce(t.Context())
	requirePG(t, err)
	if !ranAfterExpiry {
		t.Fatal("PG standby review node expected to take over after lease expiry")
	}

	var roleRow models.WorkerRoleState
	requirePG(t, conn.Where("role = ?", models.WorkerRoleReview).First(&roleRow).Error)
	if roleRow.LeaseHolder != standbyID || roleRow.LeaseFence < 2 {
		t.Fatalf("PG review role lease after failover unexpected: %+v (want holder=%s fence>=2)", roleRow, standbyID)
	}
	detail, err := baseSvc.Detail(owner.ID, taskID, clk.Now(), false)
	requirePG(t, err)
	if detail.Status != "completed" || detail.Confirmed != 1 {
		t.Fatalf("PG review task after failover unexpected: %+v", detail)
	}

	// 4. 并发修订乐观锁防旧写：产生歧义待人工更正项，双路同旧 Revision 并发更正仅 1 胜 1 冲突，后续旧写再被拒。
	optStart := now.Add(time.Hour)
	clk.Set(optStart)
	optTaskID, err := baseSvc.Create(owner.ID, batchreview.CreateInput{
		Name:            "pg-t17-optimistic-lock",
		Mode:            "precise",
		DurationMinutes: 1,
		Targets:         []batchreview.TargetInput{{Email: box.Email}},
	}, optStart)
	requirePG(t, err)
	requirePG(t, baseSvc.Start(owner.ID, optTaskID, batchreview.StartInput{}, optStart))
	deliverMail(optStart.Add(2*time.Second), "pg-cand-1", "Order Alpha")
	deliverMail(optStart.Add(3*time.Second), "pg-cand-2", "Order Beta")
	requirePG(t, baseSvc.Refresh(owner.ID, optTaskID, optStart.Add(3*time.Minute)))

	optDetail, err := baseSvc.Detail(owner.ID, optTaskID, optStart.Add(3*time.Minute), false)
	requirePG(t, err)
	if len(optDetail.Targets) != 1 || optDetail.Targets[0].Status != "review" {
		t.Fatalf("PG expected review target for optimistic lock test, got %+v", optDetail.Targets)
	}
	targetID := optDetail.Targets[0].ID
	staleRev := optDetail.Targets[0].Revision

	corrBarrier := make(chan struct{})
	var corrWG sync.WaitGroup
	corrErrs := make([]error, 2)
	cands := []string{"pg-cand-1", "pg-cand-2"}
	for i := 0; i < 2; i++ {
		corrWG.Add(1)
		go func(idx int) {
			defer corrWG.Done()
			svc := batchreview.Service{
				DB:    baseConn.Session(&gorm.Session{NewDB: true, NowFunc: clk.Now}),
				Grace: time.Minute,
			}
			<-corrBarrier
			corrErrs[idx] = svc.Correct(owner.ID, optTaskID, batchreview.CorrectionInput{
				TargetID:  targetID,
				Revision:  staleRev,
				MessageID: cands[idx],
				Reason:    fmt.Sprintf("concurrent-correct-%d", idx),
			}, optStart.Add(4*time.Minute))
		}(i)
	}
	close(corrBarrier)
	corrWG.Wait()

	var okCount, conflictCount int
	var winningCand string
	for i, cErr := range corrErrs {
		switch {
		case cErr == nil:
			okCount++
			winningCand = cands[i]
		case errors.Is(cErr, batchreview.ErrConflict):
			conflictCount++
		default:
			t.Fatalf("PG concurrent correction %d unexpected error: %v", i, cErr)
		}
	}
	if okCount != 1 || conflictCount != 1 {
		t.Fatalf("PG concurrent correction outcomes ok=%d conflict=%d, want 1 and 1 (errs=%v)", okCount, conflictCount, corrErrs)
	}

	// 再次携带过期旧 Revision 尝试覆盖已更正结果：必须返回 ErrConflict，且保留原胜出记录。
	lateErr := baseSvc.Correct(owner.ID, optTaskID, batchreview.CorrectionInput{
		TargetID:  targetID,
		Revision:  staleRev,
		MessageID: "pg-cand-2",
		Reason:    "late-stale-write",
	}, optStart.Add(5*time.Minute))
	if !errors.Is(lateErr, batchreview.ErrConflict) {
		t.Fatalf("PG late stale correction err = %v, want ErrConflict", lateErr)
	}
	var persistedTarget models.BatchTarget
	requirePG(t, conn.First(&persistedTarget, targetID).Error)
	if persistedTarget.MessageID != winningCand || persistedTarget.Status != "confirmed" {
		t.Fatalf("PG corrected target overwritten: got %+v, want message_id=%s status=confirmed", persistedTarget, winningCand)
	}
}

func TestPostgresT17RefreshDualRecovererWaitingWorkerFenceStopAndExportIsolation(t *testing.T) {
	conn := openPostgres(t)
	now := time.Now().UTC()
	expired := now.Add(-30 * time.Second)
	started := now.Add(-5 * time.Minute)

	owner := models.User{
		Email:         "pg-t17-refresh-owner@example.test",
		PasswordHash:  "x",
		Role:          models.UserRoleAdmin,
		IsRoot:        true,
		Enabled:       true,
		EmailVerified: true,
	}
	requirePG(t, conn.Create(&owner).Error)

	// 1. 预置一条已开始运行中的 ExportJob，验证刷新恢复路径绝不触碰或回队已开始导出。
	startedExport := models.ExportJob{
		Scope:              models.ExportScopeAdmin,
		InitiatorID:        owner.ID,
		Dataset:            models.ExportResourceAdminOrders,
		RequestID:          "pg-t17-started-export",
		RequestFingerprint: "fp-t17-export",
		AcceptedAt:         started,
		QueuedAt:           started,
		ScopeMode:          models.ExportScopeModeMatching,
		Format:             models.ExportFormatCSV,
		ColumnsJSON:        `["order_no"]`,
		Status:             models.ExportStatusRunning,
		GenerationStarted:  true,
		Revision:           3,
		LeaseOwner:         "pg-dead-export-worker",
		LeaseFence:         1,
		LeaseExpiresAt:     &expired,
		StartedAt:          &started,
	}
	requirePG(t, conn.Create(&startedExport).Error)

	// 2. 预置失租运行中的 RemoteRefreshJob（1 条在途 running + 3 条 not_started）。
	conns := make([]models.RemoteConnection, 4)
	for i := range conns {
		conns[i] = models.RemoteConnection{
			OwnerID:      owner.ID,
			AccessMode:   models.RemoteAccessModeSelfBound,
			ProviderKind: "microsoft_graph",
			Address:      fmt.Sprintf("pg-t17-rec-%02d@outlook.com", i),
			DisplayName:  fmt.Sprintf("PG-T17-Rec-%02d", i),
			Status:       "healthy",
		}
	}
	requirePG(t, conn.CreateInBatches(&conns, 50).Error)

	expiredJob := models.RemoteRefreshJob{
		OwnerID:           owner.ID,
		Family:            models.RemoteFamilyOutlook,
		Status:            "running",
		Total:             4,
		HasPersistedItems: true,
		LeaseOwner:        "pg-dead-refresh-worker-1",
		LeaseFence:        3,
		LeaseExpiresAt:    &expired,
		Revision:          5,
		Concurrency:       10,
		StartedAt:         &started,
	}
	requirePG(t, conn.Create(&expiredJob).Error)

	inFlightItem := models.RemoteRefreshJobItem{
		JobID:        expiredJob.ID,
		OwnerID:      owner.ID,
		Family:       models.RemoteFamilyOutlook,
		ConnectionID: conns[0].ID,
		Address:      conns[0].Address,
		Ordinal:      1,
		State:        models.RemoteRefreshItemRunning,
		AttemptToken: "pg-t17-dead-att-0",
		AttemptFence: 3,
		StartedAt:    &started,
	}
	requirePG(t, conn.Create(&inFlightItem).Error)

	pendingConnIDs := make(map[uint]bool, 3)
	for i := 1; i < 4; i++ {
		pendingConnIDs[conns[i].ID] = true
		item := models.RemoteRefreshJobItem{
			JobID:        expiredJob.ID,
			OwnerID:      owner.ID,
			Family:       models.RemoteFamilyOutlook,
			ConnectionID: conns[i].ID,
			Address:      conns[i].Address,
			Ordinal:      i + 1,
			State:        models.RemoteRefreshItemNotStarted,
		}
		requirePG(t, conn.Create(&item).Error)
	}

	// 3. 双恢复者并发抢占失租刷新作业（按外置 waiting_worker 模式回队）。
	barrier := make(chan struct{})
	var wg sync.WaitGroup
	wins := make([]int, 2)
	errs := make([]error, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-barrier
			wins[idx], errs[idx] = jobs.RecoverExpiredRefreshJobsWithRequeueStatus(
				t.Context(),
				conn.Session(&gorm.Session{NewDB: true}),
				now,
				5*time.Minute,
				"waiting_worker",
			)
		}(i)
	}
	close(barrier)
	wg.Wait()

	for i, rErr := range errs {
		if rErr != nil {
			t.Fatalf("PG recoverer %d failed: %v", i, rErr)
		}
	}
	if wins[0]+wins[1] != 1 {
		t.Fatalf("PG dual recoverer expected total recovered=1, got wins=%v", wins)
	}

	var recoveredJob models.RemoteRefreshJob
	requirePG(t, conn.First(&recoveredJob, expiredJob.ID).Error)
	if recoveredJob.Status != "waiting_worker" || recoveredJob.LeaseFence != 4 || recoveredJob.LeaseOwner != "" ||
		recoveredJob.LeaseExpiresAt != nil || recoveredJob.Revision != 6 ||
		recoveredJob.Unknown != 1 || recoveredJob.Failed != 0 || recoveredJob.AvailableAt == nil {
		t.Fatalf("PG waiting_worker recovered job unexpected: %+v", recoveredJob)
	}

	var recoveredInFlight models.RemoteRefreshJobItem
	requirePG(t, conn.First(&recoveredInFlight, inFlightItem.ID).Error)
	if recoveredInFlight.State != models.RemoteRefreshItemUnknown {
		t.Fatalf("PG in-flight item state = %q, want unknown", recoveredInFlight.State)
	}
	var connLease models.RemoteConnectionSyncLease
	requirePG(t, conn.Where("connection_id = ?", conns[0].ID).First(&connLease).Error)
	if connLease.State != models.RemoteSyncLeaseUnknownIsolated || !connLease.LeaseExpiresAt.After(now) {
		t.Fatalf("PG expected unknown_isolated lease for conn %d, got %+v", conns[0].ID, connLease)
	}

	// 4. 确认刷新恢复路径绝未触碰已开始运行的 ExportJob。
	var untouchedExport models.ExportJob
	requirePG(t, conn.First(&untouchedExport, startedExport.ID).Error)
	if untouchedExport.Status != models.ExportStatusRunning || !untouchedExport.GenerationStarted ||
		untouchedExport.LeaseOwner != "pg-dead-export-worker" || untouchedExport.LeaseFence != 1 ||
		untouchedExport.Revision != 3 || untouchedExport.AvailableAt != nil {
		t.Fatalf("PG refresh recovery unexpectedly mutated started ExportJob: %+v", untouchedExport)
	}

	// 5. 验证过期旧 lease_fence / attempt_fence 写回被条件更新严格拒绝，且旧代次 Worker 绝不领单。
	staleItemRes := conn.Model(&models.RemoteRefreshJobItem{}).
		Where("id = ? AND job_id = ? AND state = ? AND attempt_token = ? AND attempt_fence = ?",
			inFlightItem.ID, expiredJob.ID, models.RemoteRefreshItemRunning, inFlightItem.AttemptToken, int64(3)).
		Updates(map[string]any{"state": models.RemoteRefreshItemSucceeded})
	requirePG(t, staleItemRes.Error)
	if staleItemRes.RowsAffected != 0 {
		t.Fatalf("PG stale attempt_fence writeback unexpectedly affected %d rows", staleItemRes.RowsAffected)
	}
	staleJobRes := conn.Model(&models.RemoteRefreshJob{}).
		Where("id = ? AND status = ? AND lease_owner = ? AND lease_fence = ?",
			expiredJob.ID, "running", "pg-dead-refresh-worker-1", int64(3)).
		Updates(map[string]any{"succeeded": gorm.Expr("succeeded + 1")})
	requirePG(t, staleJobRes.Error)
	if staleJobRes.RowsAffected != 0 {
		t.Fatalf("PG stale lease_fence job writeback unexpectedly affected %d rows", staleJobRes.RowsAffected)
	}

	var staleWorkerSynced atomic.Int32
	staleWorker := jobs.NewRefreshWorker(jobs.RefreshWorkerConfig{
		DB:                conn,
		InstanceID:        "pg-stale-epoch-worker",
		WaitingWorkerMode: true,
		CheckEpoch:        func() bool { return false },
		SyncFunc: func(_ context.Context, connID, _ uint) (remotesync.Result, error) {
			staleWorkerSynced.Add(1)
			return remotesync.Result{ConnectionID: connID, Status: "healthy", Complete: true}, nil
		},
	})
	staleWorked, err := staleWorker.RunOnce(t.Context())
	requirePG(t, err)
	if staleWorked || staleWorkerSynced.Load() != 0 {
		t.Fatalf("PG stale epoch worker unexpectedly ran: worked=%v synced=%d", staleWorked, staleWorkerSynced.Load())
	}

	// 6. 停止先提交的失租刷新任务：直接收尾为 stopped、剩余项全标 canceled 且不再派发。
	stopConns := make([]models.RemoteConnection, 3)
	for i := range stopConns {
		stopConns[i] = models.RemoteConnection{
			OwnerID:      owner.ID,
			AccessMode:   models.RemoteAccessModeSelfBound,
			ProviderKind: "microsoft_graph",
			Address:      fmt.Sprintf("pg-t17-stop-%02d@outlook.com", i),
			DisplayName:  fmt.Sprintf("PG-T17-Stop-%02d", i),
			Status:       "healthy",
		}
	}
	requirePG(t, conn.CreateInBatches(&stopConns, 50).Error)

	stoppingJob := models.RemoteRefreshJob{
		OwnerID:           owner.ID,
		Family:            models.RemoteFamilyOutlook,
		Status:            "running",
		StopRequested:     true,
		Total:             3,
		HasPersistedItems: true,
		LeaseOwner:        "pg-dead-refresh-worker-2",
		LeaseFence:        2,
		LeaseExpiresAt:    &expired,
		Revision:          4,
		Concurrency:       5,
		StartedAt:         &started,
	}
	requirePG(t, conn.Create(&stoppingJob).Error)

	stopItems := []models.RemoteRefreshJobItem{
		{
			JobID: stoppingJob.ID, OwnerID: owner.ID, Family: models.RemoteFamilyOutlook,
			ConnectionID: stopConns[0].ID, Address: stopConns[0].Address, Ordinal: 1,
			State: models.RemoteRefreshItemRunning, AttemptToken: "pg-t17-stop-att-0", AttemptFence: 2, StartedAt: &started,
		},
		{
			JobID: stoppingJob.ID, OwnerID: owner.ID, Family: models.RemoteFamilyOutlook,
			ConnectionID: stopConns[1].ID, Address: stopConns[1].Address, Ordinal: 2,
			State: models.RemoteRefreshItemNotStarted,
		},
		{
			JobID: stoppingJob.ID, OwnerID: owner.ID, Family: models.RemoteFamilyOutlook,
			ConnectionID: stopConns[2].ID, Address: stopConns[2].Address, Ordinal: 3,
			State: models.RemoteRefreshItemNotStarted,
		},
	}
	requirePG(t, conn.CreateInBatches(&stopItems, 50).Error)

	recStopped, err := jobs.RecoverExpiredRefreshJobsWithRequeueStatus(t.Context(), conn, now, 5*time.Minute, "waiting_worker")
	requirePG(t, err)
	if recStopped != 1 {
		t.Fatalf("PG stop_requested recovery count = %d, want 1", recStopped)
	}
	var finalizedStop models.RemoteRefreshJob
	requirePG(t, conn.First(&finalizedStop, stoppingJob.ID).Error)
	if finalizedStop.Status != "stopped" || finalizedStop.ReasonCode != jobs.ReasonCodeStoppedByUser ||
		finalizedStop.FinishedAt == nil || finalizedStop.AvailableAt != nil || finalizedStop.Unknown != 1 {
		t.Fatalf("PG stop_requested job unexpected: %+v", finalizedStop)
	}
	var canceledCount int64
	requirePG(t, conn.Model(&models.RemoteRefreshJobItem{}).
		Where("job_id = ? AND state = ?", stoppingJob.ID, models.RemoteRefreshItemCanceled).
		Count(&canceledCount).Error)
	if canceledCount != 2 {
		t.Fatalf("PG stop_requested canceled items = %d, want 2", canceledCount)
	}

	// 7. 正常外部 RefreshWorker 上线：仅领取回队为 waiting_worker 的 3 条未开始项，绝不重跑 unknown 项或已停止作业。
	var execMu sync.Mutex
	executed := make(map[uint]int, 3)
	healthyWorker := jobs.NewRefreshWorker(jobs.RefreshWorkerConfig{
		DB:                conn,
		InstanceID:        "pg-t17-healthy-refresh-worker",
		WaitingWorkerMode: true,
		CheckEpoch:        func() bool { return true },
		SyncFunc: func(_ context.Context, connID, _ uint) (remotesync.Result, error) {
			execMu.Lock()
			executed[connID]++
			execMu.Unlock()
			return remotesync.Result{ConnectionID: connID, Status: "healthy", Complete: true}, nil
		},
	})
	worked1, err := healthyWorker.RunOnce(t.Context())
	requirePG(t, err)
	if !worked1 {
		t.Fatal("PG healthy worker expected to claim waiting_worker job")
	}
	worked2, err := healthyWorker.RunOnce(t.Context())
	requirePG(t, err)
	if worked2 {
		t.Fatal("PG healthy worker unexpectedly claimed stopped job")
	}
	if len(executed) != 3 {
		t.Fatalf("PG resumed executed count = %d, want 3 (map=%v)", len(executed), executed)
	}
	for connID := range pendingConnIDs {
		if executed[connID] != 1 {
			t.Fatalf("PG pending conn %d executed %d times, want 1", connID, executed[connID])
		}
	}
	if executed[conns[0].ID] != 0 {
		t.Fatalf("PG unknown conn %d must not be re-executed, got %d", conns[0].ID, executed[conns[0].ID])
	}
}
