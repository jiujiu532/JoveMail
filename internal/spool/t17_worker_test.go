package spool

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	appdb "jovemail/internal/db"
	"jovemail/internal/events"
	"jovemail/internal/mailstore"
	"jovemail/internal/models"

	"github.com/glebarez/sqlite"
	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

func openT17SpoolTestDB(t *testing.T, multiConn bool) *gorm.DB {
	t.Helper()
	dsn := ":memory:"
	if multiConn {
		dbPath := filepath.Join(t.TempDir(), "spool-t17.db")
		dsn = fmt.Sprintf("file:%s?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)", filepath.ToSlash(dbPath))
	}
	db, err := gorm.Open(sqlite.Open(dsn), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	pool, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	if multiConn {
		pool.SetMaxOpenConns(4)
	} else {
		pool.SetMaxOpenConns(1)
	}
	t.Cleanup(func() { _ = pool.Close() })

	if err := db.AutoMigrate(
		&models.User{},
		&models.Domain{},
		&models.Mailbox{},
		&models.InboundSpoolItem{},
		&models.Message{},
		&models.MessageAttachment{},
		&models.MessageDailyStat{},
		&models.DeliveryEvidence{},
		&models.ExtractorRule{},
		&models.ExtractionResult{},
		&models.WorkerRoleState{},
	); err != nil {
		t.Fatal(err)
	}
	if err := appdb.EnsureWorkerRuntimeSchema(db); err != nil {
		t.Fatal(err)
	}
	return db
}

func seedSpoolItemForRecipient(t *testing.T, db *gorm.DB, owner models.User, dom models.Domain, box models.Mailbox, rawKey string) models.InboundSpoolItem {
	t.Helper()
	item := models.InboundSpoolItem{
		MessageID:     uuid.NewString(),
		Recipient:     box.Email,
		OwnerID:       &owner.ID,
		DomainID:      &dom.ID,
		MailboxID:     &box.ID,
		RawStorageKey: rawKey,
		Status:        models.SpoolStatusPending,
		MaxAttempts:   8,
		CreatedAt:     time.Now().UTC().Add(-10 * time.Minute),
	}
	if err := db.Create(&item).Error; err != nil {
		t.Fatal(err)
	}
	return item
}

func TestT17SpoolCheckEpochRejectsClaimAndLateCommit(t *testing.T) {
	t.Run("stale_epoch_before_claim_skips_item", func(t *testing.T) {
		db := openT17SpoolTestDB(t, false)
		now := time.Now().UTC()
		state, err := appdb.SyncWorkerRoleMode(db, models.WorkerRoleInbound, models.WorkerModeExternal, now)
		if err != nil {
			t.Fatal(err)
		}
		// 模拟唯一 Server 将 inbound 职责切回 local，config_epoch 递增令外部节点失效。
		if _, err := appdb.SyncWorkerRoleMode(db, models.WorkerRoleInbound, models.WorkerModeLocal, now.Add(time.Second)); err != nil {
			t.Fatal(err)
		}

		item := models.InboundSpoolItem{
			MessageID:     uuid.NewString(),
			Recipient:     "demo@example.test",
			RawStorageKey: "eml/epoch-skip.eml",
			Status:        models.SpoolStatusPending,
			CreatedAt:     now.Add(-5 * time.Minute),
		}
		seedRecipient(t, db, &item)
		if err := db.Create(&item).Error; err != nil {
			t.Fatal(err)
		}

		var onMsgCalled atomic.Int32
		p := &Processor{
			DB:        db,
			Store:     &memoryMail{writes: make(map[string]int)},
			Retention: time.Hour,
			WorkerID:  "inbound-ext-stale",
			CheckEpoch: func() bool {
				ok, verifyErr := appdb.VerifyWorkerRoleEpoch(db, models.WorkerRoleInbound, models.WorkerModeExternal, state.ConfigEpoch)
				return verifyErr == nil && ok
			},
			OnMessage: func(string, events.MessageEvent) {
				onMsgCalled.Add(1)
			},
		}

		processed, err := p.ProcessOne(t.Context())
		if err != nil || processed {
			t.Fatalf("stale epoch should skip claim: processed=%v err=%v", processed, err)
		}
		if onMsgCalled.Load() != 0 {
			t.Fatalf("OnMessage called %d times, want 0", onMsgCalled.Load())
		}
		var got models.InboundSpoolItem
		if err := db.First(&got, item.ID).Error; err != nil {
			t.Fatal(err)
		}
		if got.Status != models.SpoolStatusPending || got.AttemptCount != 0 || got.LockedBy != "" {
			t.Fatalf("spool item should remain untouched: %+v", got)
		}
		var msgCount int64
		if err := db.Model(&models.Message{}).Count(&msgCount).Error; err != nil {
			t.Fatal(err)
		}
		if msgCount != 0 {
			t.Fatalf("expected 0 messages, got %d", msgCount)
		}
	})

	t.Run("epoch_invalidated_mid_materialize_blocks_commit", func(t *testing.T) {
		db := openT17SpoolTestDB(t, false)
		now := time.Now().UTC()
		state, err := appdb.SyncWorkerRoleMode(db, models.WorkerRoleInbound, models.WorkerModeExternal, now)
		if err != nil {
			t.Fatal(err)
		}

		item := models.InboundSpoolItem{
			MessageID:     uuid.NewString(),
			Recipient:     "demo@example.test",
			RawStorageKey: "eml/epoch-mid.eml",
			Status:        models.SpoolStatusPending,
			CreatedAt:     now.Add(-5 * time.Minute),
		}
		seedRecipient(t, db, &item)
		if err := db.Create(&item).Error; err != nil {
			t.Fatal(err)
		}

		store := &memoryMail{
			writes: make(map[string]int),
			beforeRead: func() error {
				// 领单后、提交前发生回退一体，外部节点代次失效。
				_, syncErr := appdb.SyncWorkerRoleMode(db, models.WorkerRoleInbound, models.WorkerModeLocal, now.Add(2*time.Second))
				return syncErr
			},
		}
		hub := events.NewHub()
		notices, cancel := hub.Subscribe(item.Recipient)
		t.Cleanup(cancel)

		var onMsgCalled atomic.Int32
		p := &Processor{
			DB:        db,
			Store:     store,
			Hub:       hub,
			Retention: time.Hour,
			WorkerID:  "inbound-ext-mid",
			CheckEpoch: func() bool {
				ok, verifyErr := appdb.VerifyWorkerRoleEpoch(db, models.WorkerRoleInbound, models.WorkerModeExternal, state.ConfigEpoch)
				return verifyErr == nil && ok
			},
			OnMessage: func(string, events.MessageEvent) {
				onMsgCalled.Add(1)
			},
		}

		processed, err := p.ProcessOne(t.Context())
		if !processed || !errors.Is(err, errClaimLost) {
			t.Fatalf("expected (true, errClaimLost) after mid-flight epoch bump, got (%v, %v)", processed, err)
		}
		if onMsgCalled.Load() != 0 {
			t.Fatalf("OnMessage must not fire on aborted commit, got %d", onMsgCalled.Load())
		}
		requireNoDelivery(t, db, notices)
	})

	t.Run("tx_epoch_check_blocks_claim_and_late_commit_even_when_memory_flag_still_true", func(t *testing.T) {
		db := openT17SpoolTestDB(t, false)
		now := time.Now().UTC()
		extState, err := appdb.SyncWorkerRoleMode(db, models.WorkerRoleInbound, models.WorkerModeExternal, now)
		if err != nil {
			t.Fatal(err)
		}

		// 1. 内存 CheckEpoch 尚未收到心跳刷新仍返回 true，但库中已回退 local：CheckEpochTx 在领单事务内原子拒绝抢单。
		if _, err := appdb.SyncWorkerRoleMode(db, models.WorkerRoleInbound, models.WorkerModeLocal, now.Add(time.Second)); err != nil {
			t.Fatal(err)
		}
		item1 := models.InboundSpoolItem{
			MessageID:     uuid.NewString(),
			Recipient:     "txclaim@example.test",
			RawStorageKey: "eml/tx-claim.eml",
			Status:        models.SpoolStatusPending,
			CreatedAt:     now.Add(-5 * time.Minute),
		}
		seedRecipient(t, db, &item1)
		if err := db.Create(&item1).Error; err != nil {
			t.Fatal(err)
		}
		pClaim := &Processor{
			DB:         db,
			Store:      &memoryMail{writes: make(map[string]int)},
			Retention:  time.Hour,
			WorkerID:   "inbound-ext-tx-claim",
			CheckEpoch: func() bool { return true },
			CheckEpochTx: func(tx *gorm.DB) (bool, error) {
				return appdb.VerifyWorkerRoleEpochTx(tx, models.WorkerRoleInbound, models.WorkerModeExternal, extState.ConfigEpoch)
			},
		}
		if processed, procErr := pClaim.ProcessOne(t.Context()); procErr != nil || processed {
			t.Fatalf("CheckEpochTx stale claim expected (false, nil), got (%v, %v)", processed, procErr)
		}
		var got1 models.InboundSpoolItem
		if err := db.First(&got1, item1.ID).Error; err != nil {
			t.Fatal(err)
		}
		if got1.Status != models.SpoolStatusPending || got1.AttemptCount != 0 || got1.LockedBy != "" {
			t.Fatalf("item1 must stay untouched on CheckEpochTx rejection: %+v", got1)
		}

		// 2. 再次切回 external 获取新代次，领单后于读取期间切回 local（内存标志仍 true）：materialize 事务内原子回滚拒提交。
		extState2, err := appdb.SyncWorkerRoleMode(db, models.WorkerRoleInbound, models.WorkerModeExternal, now.Add(2*time.Second))
		if err != nil {
			t.Fatal(err)
		}
		hub := events.NewHub()
		notices, cancel := hub.Subscribe(item1.Recipient)
		t.Cleanup(cancel)
		var onMsgCalled atomic.Int32
		pCommit := &Processor{
			DB: db,
			Store: &memoryMail{
				writes: make(map[string]int),
				beforeRead: func() error {
					_, syncErr := appdb.SyncWorkerRoleMode(db, models.WorkerRoleInbound, models.WorkerModeLocal, now.Add(3*time.Second))
					return syncErr
				},
			},
			Hub:        hub,
			Retention:  time.Hour,
			WorkerID:   "inbound-ext-tx-commit",
			CheckEpoch: func() bool { return true },
			CheckEpochTx: func(tx *gorm.DB) (bool, error) {
				return appdb.VerifyWorkerRoleEpochTx(tx, models.WorkerRoleInbound, models.WorkerModeExternal, extState2.ConfigEpoch)
			},
			OnMessage: func(string, events.MessageEvent) { onMsgCalled.Add(1) },
		}
		if processed, procErr := pCommit.ProcessOne(t.Context()); !processed || !errors.Is(procErr, errClaimLost) {
			t.Fatalf("CheckEpochTx mid-materialize expected (true, errClaimLost), got (%v, %v)", processed, procErr)
		}
		if onMsgCalled.Load() != 0 {
			t.Fatalf("OnMessage called %d times on aborted tx commit, want 0", onMsgCalled.Load())
		}
		requireNoDelivery(t, db, notices)
	})
}

func TestT17SpoolOnMessageFiresAfterCommitAndHubPublish(t *testing.T) {
	t.Run("fires_after_db_commit_and_hub_publish", func(t *testing.T) {
		p, _, item, notices := queuedMessage(t)
		var gotRecipient string
		var gotEvent events.MessageEvent
		var dbVisibleInCallback bool
		var hubPublishedBeforeCallback bool
		var callCount int

		p.OnMessage = func(recipient string, ev events.MessageEvent) {
			callCount++
			gotRecipient = recipient
			gotEvent = ev
			// 验证回调触发时本地 Hub 已收到事件，且数据库事务已提交（非事务内或持锁调用）。
			hubPublishedBeforeCallback = len(notices) == 1
			var msg models.Message
			dbVisibleInCallback = p.DB.First(&msg, "id = ?", ev.ID).Error == nil
		}

		ok, err := p.ProcessOne(t.Context())
		if err != nil || !ok {
			t.Fatalf("ProcessOne failed: ok=%v err=%v", ok, err)
		}
		if callCount != 1 {
			t.Fatalf("OnMessage count=%d, want 1", callCount)
		}
		if !hubPublishedBeforeCallback {
			t.Fatal("expected local Hub.Publish to run before OnMessage")
		}
		if !dbVisibleInCallback {
			t.Fatal("expected committed Message to be readable from DB inside OnMessage")
		}
		if gotRecipient != item.Recipient || gotEvent.ID != item.MessageID || gotEvent.Subject != "hello" {
			t.Fatalf("unexpected OnMessage payload: recipient=%q event=%+v", gotRecipient, gotEvent)
		}
	})

	t.Run("standalone_worker_without_hub_still_invokes_on_message", func(t *testing.T) {
		p, _, item, _ := queuedMessage(t)
		p.Hub = nil
		var received []events.MessageEvent
		p.OnMessage = func(_ string, ev events.MessageEvent) {
			received = append(received, ev)
		}
		ok, err := p.ProcessOne(t.Context())
		if err != nil || !ok {
			t.Fatalf("ProcessOne failed: ok=%v err=%v", ok, err)
		}
		if len(received) != 1 || received[0].ID != item.MessageID {
			t.Fatalf("unexpected OnMessage events without Hub: %+v", received)
		}
	})

	t.Run("commit_failure_never_invokes_on_message", func(t *testing.T) {
		p, _, _, _ := queuedMessage(t)
		commitErr := errors.New("simulated commit failure")
		p.EnqueueWebhook = func(tx *gorm.DB, _ models.Message) error {
			tx.Statement.ConnPool = &rejectCommit{Tx: tx.Statement.ConnPool.(gorm.Tx), cause: commitErr}
			return nil
		}
		var called atomic.Int32
		p.OnMessage = func(string, events.MessageEvent) {
			called.Add(1)
		}
		if ok, err := p.ProcessOne(t.Context()); !ok || !errors.Is(err, commitErr) {
			t.Fatalf("expected commit failure, got ok=%v err=%v", ok, err)
		}
		if called.Load() != 0 {
			t.Fatalf("OnMessage must not be called when commit fails, got %d", called.Load())
		}
	})
}

func TestT17SpoolDrainWaitsForInFlightAndBlocksNewClaims(t *testing.T) {
	db := openT17SpoolTestDB(t, false)
	owner := models.User{Email: "drain@example.test", Role: models.UserRoleUser, Enabled: true}
	if err := db.Create(&owner).Error; err != nil {
		t.Fatal(err)
	}
	dom := models.Domain{Domain: "drain.test", Mode: models.DomainModePublic, Active: true, MXVerified: true}
	if err := db.Create(&dom).Error; err != nil {
		t.Fatal(err)
	}
	box := models.Mailbox{OwnerID: owner.ID, DomainID: dom.ID, Email: "u@drain.test", LocalPart: "u", Host: dom.Domain, CreatedAt: time.Now().UTC().Add(-time.Hour)}
	if err := db.Create(&box).Error; err != nil {
		t.Fatal(err)
	}
	item1 := seedSpoolItemForRecipient(t, db, owner, dom, box, "eml/drain-1.eml")
	item2 := seedSpoolItemForRecipient(t, db, owner, dom, box, "eml/drain-2.eml")

	enteredRead := make(chan struct{})
	releaseRead := make(chan struct{})
	var readOnce sync.Once
	store := &memoryMail{
		writes: make(map[string]int),
		beforeRead: func() error {
			readOnce.Do(func() { close(enteredRead) })
			<-releaseRead
			return nil
		},
	}

	p := &Processor{
		DB:        db,
		Store:     store,
		Retention: time.Hour,
		WorkerID:  "inbound-drain",
	}

	startCtx, cancelStart := context.WithCancel(t.Context())
	defer cancelStart()
	startDone := make(chan struct{})
	go func() {
		defer close(startDone)
		p.Start(startCtx)
	}()

	// 等待第一封邮件进入在途物化阶段。
	select {
	case <-enteredRead:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for in-flight ProcessOne")
	}

	// 启动优雅排空：在途未结束前 Drain 不可返回。
	drainDone := make(chan error, 1)
	go func() {
		drainDone <- p.Drain(t.Context())
	}()

	select {
	case err := <-drainDone:
		t.Fatalf("Drain returned before in-flight ProcessOne finished: %v", err)
	case <-time.After(50 * time.Millisecond):
	}

	// 排空状态下再次调用 ProcessOne 必须直接拒绝领新单。
	processed, err := p.ProcessOne(t.Context())
	if err != nil || processed {
		t.Fatalf("ProcessOne during Drain should return (false, nil), got (%v, %v)", processed, err)
	}

	// 放行在途邮件读取：第一封安全提交，Drain 和 Start 随之优雅结束，第二封保持 pending 未领取。
	close(releaseRead)

	select {
	case err := <-drainDone:
		if err != nil {
			t.Fatalf("Drain returned error: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for Drain to complete")
	}

	select {
	case <-startDone:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for Start loop to exit after Drain")
	}

	var got1, got2 models.InboundSpoolItem
	if err := db.First(&got1, item1.ID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(&got2, item2.ID).Error; err != nil {
		t.Fatal(err)
	}
	if got1.Status != models.SpoolStatusCompleted {
		t.Fatalf("in-flight item1 should complete cleanly during Drain, got status=%s", got1.Status)
	}
	if got2.Status != models.SpoolStatusPending || got2.AttemptCount != 0 {
		t.Fatalf("item2 must remain unclaimed after Drain, got %+v", got2)
	}
	var msgCount int64
	if err := db.Model(&models.Message{}).Count(&msgCount).Error; err != nil {
		t.Fatal(err)
	}
	if msgCount != 1 {
		t.Fatalf("expected exactly 1 materialized message, got %d", msgCount)
	}
}

func TestT17SpoolConcurrentWorkersAndExpiredHolderNoDuplicateMaterialization(t *testing.T) {
	t.Run("dual_workers_concurrent_drain_batch_each_once", func(t *testing.T) {
		db := openT17SpoolTestDB(t, true)
		store, err := mailstore.New(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		owner := models.User{Email: "dual@example.test", Role: models.UserRoleUser, Enabled: true}
		if err := db.Create(&owner).Error; err != nil {
			t.Fatal(err)
		}
		dom := models.Domain{Domain: "dual.test", Mode: models.DomainModePublic, Active: true, MXVerified: true}
		if err := db.Create(&dom).Error; err != nil {
			t.Fatal(err)
		}
		box := models.Mailbox{OwnerID: owner.ID, DomainID: dom.ID, Email: "inbox@dual.test", LocalPart: "inbox", Host: dom.Domain, CreatedAt: time.Now().UTC().Add(-time.Hour)}
		if err := db.Create(&box).Error; err != nil {
			t.Fatal(err)
		}

		const total = 6
		for i := range total {
			deliveryID := uuid.NewString()
			raw := fmt.Appendf(nil, "From: a@b.test\r\nTo: %s\r\nSubject: msg-%d\r\n\r\nbody-%d\r\n", box.Email, i, i)
			key, storeErr := store.StoreEML(deliveryID, raw)
			if storeErr != nil {
				t.Fatal(storeErr)
			}
			item := models.InboundSpoolItem{
				MessageID:     deliveryID,
				Recipient:     box.Email,
				OwnerID:       &owner.ID,
				DomainID:      &dom.ID,
				MailboxID:     &box.ID,
				RawStorageKey: key,
				Status:        models.SpoolStatusPending,
				MaxAttempts:   8,
				CreatedAt:     time.Now().UTC().Add(-5 * time.Minute),
			}
			if err := db.Create(&item).Error; err != nil {
				t.Fatal(err)
			}
		}

		var mu sync.Mutex
		notifiedIDs := make(map[string]int, total)
		var wg sync.WaitGroup
		startBarrier := make(chan struct{})
		for workerIdx := range 2 {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				p := &Processor{
					DB:              db,
					Store:           store,
					Retention:       time.Hour,
					MaxMessageBytes: 1 << 20,
					WorkerID:        fmt.Sprintf("inbound-w%d", idx),
					OnMessage: func(_ string, ev events.MessageEvent) {
						mu.Lock()
						notifiedIDs[ev.ID]++
						mu.Unlock()
					},
				}
				<-startBarrier
				for {
					ok, procErr := p.ProcessOne(t.Context())
					if procErr != nil {
						t.Errorf("worker %d ProcessOne failed: %v", idx, procErr)
						return
					}
					if !ok {
						return
					}
				}
			}(workerIdx)
		}
		close(startBarrier)
		wg.Wait()

		var msgCount int64
		if err := db.Model(&models.Message{}).Count(&msgCount).Error; err != nil {
			t.Fatal(err)
		}
		if msgCount != total {
			t.Fatalf("expected %d messages, got %d", total, msgCount)
		}
		if len(notifiedIDs) != total {
			t.Fatalf("expected %d unique OnMessage notifications, got %d", total, len(notifiedIDs))
		}
		for id, count := range notifiedIDs {
			if count != 1 {
				t.Fatalf("message %s notified %d times, want 1", id, count)
			}
		}
	})

	t.Run("expired_old_holder_cannot_duplicate_materialization_or_on_message", func(t *testing.T) {
		p, oldStore, item, notices := queuedMessage(t)
		var oldMsgCount, newMsgCount atomic.Int32
		p.WorkerID = "inbound-old"
		p.OnMessage = func(string, events.MessageEvent) {
			oldMsgCount.Add(1)
		}

		oldStore.beforeWrite = func() {
			// 旧持有者卡顿时租约过期，新 Worker 重领并完成物化。
			if err := p.DB.Model(&item).Update("locked_at", time.Now().UTC().Add(-3*time.Minute)).Error; err != nil {
				t.Errorf("age lock failed: %v", err)
				return
			}
			newWorker := &Processor{
				DB:        p.DB,
				Store:     &memoryMail{writes: oldStore.writes},
				Hub:       p.Hub,
				Retention: time.Hour,
				WorkerID:  "inbound-new",
				OnMessage: func(string, events.MessageEvent) {
					newMsgCount.Add(1)
				},
			}
			if ok, err := newWorker.ProcessOne(t.Context()); !ok || err != nil {
				t.Errorf("new worker reclaim failed: ok=%v err=%v", ok, err)
			}
		}

		if _, err := p.ProcessOne(t.Context()); !errors.Is(err, errClaimLost) {
			t.Fatalf("expected expired old holder to fail with errClaimLost, got %v", err)
		}
		if oldMsgCount.Load() != 0 {
			t.Fatalf("expired old holder must not emit OnMessage, got %d", oldMsgCount.Load())
		}
		if newMsgCount.Load() != 1 || len(notices) != 1 {
			t.Fatalf("expected single notification from new holder: newMsg=%d hubNotices=%d", newMsgCount.Load(), len(notices))
		}
		var msgCount int64
		if err := p.DB.Model(&models.Message{}).Where("id = ?", item.MessageID).Count(&msgCount).Error; err != nil {
			t.Fatal(err)
		}
		if msgCount != 1 {
			t.Fatalf("expected exactly 1 Message row, got %d", msgCount)
		}
	})
}
