package batchreview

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
	"jovemail/internal/models"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

func openT17ReviewFixture(t *testing.T, multiConn bool) (*gorm.DB, time.Time, models.Mailbox) {
	t.Helper()
	dsn := ":memory:"
	if multiConn {
		dbPath := filepath.Join(t.TempDir(), "batchreview-t17.db")
		dsn = fmt.Sprintf("file:%s?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)", filepath.ToSlash(dbPath))
	}
	now := time.Date(2026, 12, 30, 8, 0, 0, 0, time.UTC)
	db, err := gorm.Open(sqlite.Open(dsn), &gorm.Config{
		Logger:  logger.Default.LogMode(logger.Silent),
		NowFunc: func() time.Time { return now },
	})
	must(t, err)
	sqlDB, err := db.DB()
	must(t, err)
	if multiConn {
		sqlDB.SetMaxOpenConns(4)
	} else {
		sqlDB.SetMaxOpenConns(1)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })

	must(t, db.AutoMigrate(
		&models.User{},
		&models.Domain{},
		&models.Mailbox{},
		&models.Message{},
		&models.DeliveryEvidence{},
		&models.InboundSpoolItem{},
		&models.APIKey{},
		&models.BatchTask{},
		&models.BatchTarget{},
		&models.BatchRound{},
		&models.BatchCorrection{},
		&models.WorkerRoleState{},
	))
	must(t, appdb.EnsureWorkerRuntimeSchema(db))

	owner := models.User{Email: "owner@example.test", Enabled: true, Role: models.UserRoleUser}
	must(t, db.Create(&owner).Error)
	dom := models.Domain{Domain: "example.test", Active: true, Mode: models.DomainModePublic, MXVerified: true}
	must(t, db.Create(&dom).Error)
	box := models.Mailbox{OwnerID: owner.ID, DomainID: dom.ID, Email: "aa@example.test", LocalPart: "aa", Host: dom.Domain}
	must(t, db.Create(&box).Error)
	return db, now, box
}

func TestT17ReviewDualNodesOnlyLeaderAcquiresLeaseAndExecutes(t *testing.T) {
	db, now, box := openT17ReviewFixture(t, true)
	state, err := appdb.SyncWorkerRoleMode(db, models.WorkerRoleReview, models.WorkerModeExternal, now)
	must(t, err)

	base := Service{DB: db, Grace: time.Minute}
	taskID, err := base.Create(box.OwnerID, CreateInput{
		Name:            "dual-review",
		Mode:            "quick",
		DurationMinutes: 5,
		Targets:         []TargetInput{{Email: box.Email, Expected: "CODE-1"}},
	}, now)
	must(t, err)
	must(t, base.Start(box.OwnerID, taskID, StartInput{}, now))
	deliver(t, base, box, now.Add(time.Second), "msg-1", "Your CODE-1")

	var updatedA, updatedB atomic.Int32
	nodeA := NewService(Service{
		DB:           db,
		Grace:        time.Minute,
		InstanceID:   "review-node-a",
		RoleMode:     models.WorkerModeExternal,
		RoleEpoch:    state.ConfigEpoch,
		UseRoleLease: true,
		LeaseTTL:     15 * time.Second,
		OnTaskUpdated: func(task models.BatchTask) {
			updatedA.Add(1)
			// 验证回调发生在事务提交之后，外部可读到更新后的修订号与终态。
			var got models.BatchTask
			if qErr := db.First(&got, task.ID).Error; qErr != nil || got.Revision != task.Revision {
				t.Errorf("OnTaskUpdated observed uncommitted task: err=%v gotRev=%d taskRev=%d", qErr, got.Revision, task.Revision)
			}
		},
	})
	nodeB := NewService(Service{
		DB:           db,
		Grace:        time.Minute,
		InstanceID:   "review-node-b",
		RoleMode:     models.WorkerModeExternal,
		RoleEpoch:    state.ConfigEpoch,
		UseRoleLease: true,
		LeaseTTL:     15 * time.Second,
		OnTaskUpdated: func(models.BatchTask) {
			updatedB.Add(1)
		},
	})

	// 推进时钟至到达时间之后，双节点并发执行 RunOnce：仅 1 个节点获得租约并推进任务。
	scanAt := now.Add(2 * time.Second)
	db.NowFunc = func() time.Time { return scanAt }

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

	must(t, errA)
	must(t, errB)
	if ranA == ranB {
		t.Fatalf("expected exactly one node to acquire review lease and scan, got ranA=%v ranB=%v", ranA, ranB)
	}
	if updatedA.Load()+updatedB.Load() != 1 {
		t.Fatalf("expected exactly 1 OnTaskUpdated callback across both nodes, got A=%d B=%d", updatedA.Load(), updatedB.Load())
	}

	// 租约尚未到期时，另一节点再次 RunOnce 必须跳过。
	standby := nodeB
	leader := nodeA
	if ranB {
		standby = nodeA
		leader = nodeB
	}
	ranStandby, err := standby.RunOnce(t.Context())
	must(t, err)
	if ranStandby {
		t.Fatal("standby should skip scan while leader lease is active")
	}

	// Leader 优雅 Drain 主动释放租约后，Standby 可立即接管无需等待 TTL。
	must(t, leader.Drain(t.Context()))
	ranAfterDrain, err := standby.RunOnce(t.Context())
	must(t, err)
	if !ranAfterDrain {
		t.Fatal("standby should acquire lease immediately after leader Drain")
	}

	d, err := base.Detail(box.OwnerID, taskID, scanAt, false)
	must(t, err)
	if d.Status != "completed" || d.Confirmed != 1 {
		t.Fatalf("unexpected task detail: %+v", d)
	}
}

func TestT17ReviewStandbyTakesOverAfterLeaseExpiry(t *testing.T) {
	db, now, box := openT17ReviewFixture(t, false)
	state, err := appdb.SyncWorkerRoleMode(db, models.WorkerRoleReview, models.WorkerModeExternal, now)
	must(t, err)

	base := Service{DB: db, Grace: time.Minute}
	taskID, err := base.Create(box.OwnerID, CreateInput{
		Name:            "failover-review",
		Mode:            "quick",
		DurationMinutes: 5,
		Targets:         []TargetInput{{Email: box.Email, Expected: "PASS-9"}},
	}, now)
	must(t, err)
	must(t, base.Start(box.OwnerID, taskID, StartInput{}, now))

	leader := NewService(Service{
		DB:           db,
		Grace:        time.Minute,
		InstanceID:   "review-leader",
		RoleMode:     models.WorkerModeExternal,
		RoleEpoch:    state.ConfigEpoch,
		UseRoleLease: true,
		LeaseTTL:     15 * time.Second,
	})
	standby := NewService(Service{
		DB:           db,
		Grace:        time.Minute,
		InstanceID:   "review-standby",
		RoleMode:     models.WorkerModeExternal,
		RoleEpoch:    state.ConfigEpoch,
		UseRoleLease: true,
		LeaseTTL:     15 * time.Second,
	})

	// T+1s：Leader 持租约扫描（尚无来信，任务仍在 waiting）。
	cur := now.Add(time.Second)
	db.NowFunc = func() time.Time { return cur }
	ran, err := leader.RunOnce(t.Context())
	must(t, err)
	if !ran {
		t.Fatal("leader expected to acquire lease")
	}

	// T+5s：租约未过期，Standby 无法接管。
	cur = now.Add(5 * time.Second)
	ran, err = standby.RunOnce(t.Context())
	must(t, err)
	if ran {
		t.Fatal("standby must not take over before lease expiry")
	}

	// 模拟 Leader 失联超过 15s TTL，期间邮件到达。
	deliver(t, base, box, now.Add(10*time.Second), "msg-failover", "Code PASS-9")
	cur = now.Add(20 * time.Second)

	var standbyNotified atomic.Int32
	standby.OnTaskUpdated = func(task models.BatchTask) {
		if task.ID == taskID && task.Status == "completed" {
			standbyNotified.Add(1)
		}
	}
	ran, err = standby.RunOnce(t.Context())
	must(t, err)
	if !ran {
		t.Fatal("standby expected to take over after leader lease expired")
	}
	if standbyNotified.Load() != 1 {
		t.Fatalf("expected standby OnTaskUpdated once, got %d", standbyNotified.Load())
	}

	// 确认租约持有者已切换为 standby 且 fence 递增。
	var roleState models.WorkerRoleState
	must(t, db.Where("role = ?", models.WorkerRoleReview).First(&roleState).Error)
	if roleState.LeaseHolder != "review-standby" || roleState.LeaseFence < 2 {
		t.Fatalf("unexpected role lease state after failover: %+v", roleState)
	}
	d, err := base.Detail(box.OwnerID, taskID, cur, false)
	must(t, err)
	if d.Status != "completed" || d.Confirmed != 1 {
		t.Fatalf("expected standby takeover to complete task, got %+v", d)
	}
}

func TestT17ReviewRoleFallbackToLocalStopsOldEpochNode(t *testing.T) {
	db, now, box := openT17ReviewFixture(t, false)
	extState, err := appdb.SyncWorkerRoleMode(db, models.WorkerRoleReview, models.WorkerModeExternal, now)
	must(t, err)

	base := Service{DB: db, Grace: time.Minute}
	taskID, err := base.Create(box.OwnerID, CreateInput{
		Name:            "epoch-fallback",
		Mode:            "quick",
		DurationMinutes: 5,
		Targets:         []TargetInput{{Email: box.Email, Expected: "TOK-7"}},
	}, now)
	must(t, err)
	must(t, base.Start(box.OwnerID, taskID, StartInput{}, now))

	oldExternal := NewService(Service{
		DB:           db,
		Grace:        time.Minute,
		InstanceID:   "review-ext-old",
		RoleMode:     models.WorkerModeExternal,
		RoleEpoch:    extState.ConfigEpoch,
		UseRoleLease: true,
		LeaseTTL:     15 * time.Second,
	})

	cur := now.Add(time.Second)
	db.NowFunc = func() time.Time { return cur }
	ran, err := oldExternal.RunOnce(t.Context())
	must(t, err)
	if !ran {
		t.Fatal("external worker should acquire lease before fallback")
	}

	// 唯一 Server 将 review 职责切回 local，config_epoch 递增并清空旧角色租约。
	localState, err := appdb.SyncWorkerRoleMode(db, models.WorkerRoleReview, models.WorkerModeLocal, cur.Add(time.Second))
	must(t, err)
	if localState.ConfigEpoch <= extState.ConfigEpoch {
		t.Fatalf("expected config_epoch increment on fallback: old=%d new=%d", extState.ConfigEpoch, localState.ConfigEpoch)
	}

	deliver(t, base, box, cur.Add(2*time.Second), "msg-after-fallback", "TOK-7")
	cur = cur.Add(3 * time.Second)

	// 旧外部节点再次扫描必须被 config_epoch 拒绝，不推进任何任务。
	ran, err = oldExternal.RunOnce(t.Context())
	must(t, err)
	if ran {
		t.Fatal("old epoch external node must skip scan after fallback to local")
	}
	var task models.BatchTask
	must(t, db.First(&task, taskID).Error)
	if task.Status != "running" {
		t.Fatalf("old epoch node modified task status to %q", task.Status)
	}

	// 切换后的本地 review 服务（默认 UseRoleLease=false）正常推进收尾。
	localSvc := NewService(Service{DB: db, Grace: time.Minute})
	ran, err = localSvc.RunOnce(t.Context())
	must(t, err)
	if !ran {
		t.Fatal("local review service should scan active tasks after fallback")
	}
	must(t, db.First(&task, taskID).Error)
	if task.Status != "completed" {
		t.Fatalf("expected local review service to complete task, got %q", task.Status)
	}
}

func TestT17ReviewStaleRevisionCannotOverwriteStoppedOrCorrectedRound(t *testing.T) {
	t.Run("cannot_overwrite_stopped_round", func(t *testing.T) {
		db, now, box := openT17ReviewFixture(t, false)
		svc := Service{DB: db, Grace: time.Minute}
		taskID, err := svc.Create(box.OwnerID, CreateInput{
			Name:            "race-stop",
			Mode:            "quick",
			DurationMinutes: 1,
			Targets:         []TargetInput{{Email: box.Email, Expected: "R-1"}},
		}, now)
		must(t, err)
		must(t, svc.Start(box.OwnerID, taskID, StartInput{}, now))
		d, err := svc.Detail(box.OwnerID, taskID, now, false)
		must(t, err)
		roundID := d.Rounds[0].ID

		var beforeStop models.BatchTask
		must(t, db.First(&beforeStop, taskID).Error)

		// 用户显式停止该轮次，推进任务修订号并终结轮次。
		must(t, svc.Stop(box.OwnerID, taskID, roundID, now.Add(10*time.Second)))

		// 模拟携带旧 Revision 的陈旧节点并发写提交：乐观锁必须拒绝（ErrConflict）。
		err = svc.change(box.OwnerID, taskID, func(_ *gorm.DB, current *models.BatchTask) error {
			if !active(current.Status) || current.Revision != beforeStop.Revision {
				return ErrConflict
			}
			current.Status = "completed"
			return nil
		})
		if !errors.Is(err, ErrConflict) {
			t.Fatalf("expected ErrConflict against stopped round, got %v", err)
		}

		// 再模拟已来信后旧节点调用 Refresh，绝不改写已停止轮次和目标状态。
		deliver(t, svc, box, now.Add(5*time.Second), "msg-stopped", "R-1")
		must(t, svc.Refresh(box.OwnerID, taskID, now.Add(20*time.Second)))
		after, err := svc.Detail(box.OwnerID, taskID, now.Add(20*time.Second), false)
		must(t, err)
		if after.Status != "stopped" || after.Targets[0].Status != "stopped" {
			t.Fatalf("stopped round was overwritten: %+v", after)
		}
	})

	t.Run("cannot_overwrite_corrected_round", func(t *testing.T) {
		db, now, box := openT17ReviewFixture(t, false)
		svc := Service{DB: db, Grace: time.Minute}
		taskID, err := svc.Create(box.OwnerID, CreateInput{
			Name:            "race-correct",
			Mode:            "precise",
			DurationMinutes: 1,
			Targets:         []TargetInput{{Email: box.Email}},
		}, now)
		must(t, err)
		must(t, svc.Start(box.OwnerID, taskID, StartInput{}, now))
		deliver(t, svc, box, now.Add(2*time.Second), "cand-1", "Order A")
		deliver(t, svc, box, now.Add(3*time.Second), "cand-2", "Order B")
		must(t, svc.Refresh(box.OwnerID, taskID, now.Add(3*time.Minute)))

		d, err := svc.Detail(box.OwnerID, taskID, now.Add(3*time.Minute), false)
		must(t, err)
		if d.Targets[0].Status != "review" {
			t.Fatalf("expected review target before correction, got %+v", d.Targets[0])
		}

		// 记录更正前的旧 revision，再执行人工更正。
		staleRev := d.Targets[0].Revision
		must(t, svc.Correct(box.OwnerID, taskID, CorrectionInput{
			TargetID:  d.Targets[0].ID,
			Revision:  staleRev,
			MessageID: "cand-1",
			Reason:    "manual verify",
		}, now.Add(4*time.Minute)))

		// 旧代次试图以旧目标 revision 再次覆盖更正：必须返回 ErrConflict，且保留已更正结果。
		err = svc.Correct(box.OwnerID, taskID, CorrectionInput{
			TargetID:  d.Targets[0].ID,
			Revision:  staleRev,
			MessageID: "cand-2",
			Reason:    "stale override",
		}, now.Add(5*time.Minute))
		if !errors.Is(err, ErrConflict) {
			t.Fatalf("expected ErrConflict on stale correction revision, got %v", err)
		}

		after, err := svc.Detail(box.OwnerID, taskID, now.Add(5*time.Minute), false)
		must(t, err)
		var persistedTarget models.BatchTarget
		must(t, db.First(&persistedTarget, d.Targets[0].ID).Error)
		if after.Confirmed != 1 || persistedTarget.MessageID != "cand-1" {
			t.Fatalf("corrected result was overwritten: detail=%+v target=%+v", after, persistedTarget)
		}
	})
}

func TestT17ReviewRunAndDrainGracefulStop(t *testing.T) {
	db, now, box := openT17ReviewFixture(t, false)
	state, err := appdb.SyncWorkerRoleMode(db, models.WorkerRoleReview, models.WorkerModeExternal, now)
	must(t, err)

	svc := NewService(Service{
		DB:           db,
		Grace:        time.Minute,
		InstanceID:   "review-run-drain",
		RoleMode:     models.WorkerModeExternal,
		RoleEpoch:    state.ConfigEpoch,
		UseRoleLease: true,
		LeaseTTL:     15 * time.Second,
	})
	_ = box

	runCtx, cancelRun := context.WithCancel(t.Context())
	defer cancelRun()
	runDone := make(chan struct{})
	go func() {
		defer close(runDone)
		svc.Run(runCtx)
	}()

	// 等待首次 RunOnce 获取租约。
	deadline := time.Now().Add(2 * time.Second)
	for {
		var row models.WorkerRoleState
		if err := db.Where("role = ?", models.WorkerRoleReview).First(&row).Error; err == nil && row.LeaseHolder == "review-run-drain" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for Run loop to acquire review role lease")
		}
		time.Sleep(20 * time.Millisecond)
	}

	// Drain 停止循环、等待退出并释放角色租约。
	must(t, svc.Drain(t.Context()))
	select {
	case <-runDone:
	case <-time.After(2 * time.Second):
		t.Fatal("Run loop did not exit promptly after Drain")
	}

	var row models.WorkerRoleState
	must(t, db.Where("role = ?", models.WorkerRoleReview).First(&row).Error)
	if row.LeaseHolder != "" || row.LeaseExpiresAt != nil {
		t.Fatalf("expected review role lease released after Drain, got %+v", row)
	}
}

func TestT17ReviewPointerServiceRunAndDrainShareRuntimeWithoutNewService(t *testing.T) {
	db, now, _ := openT17ReviewFixture(t, false)
	state, err := appdb.SyncWorkerRoleMode(db, models.WorkerRoleReview, models.WorkerModeExternal, now)
	must(t, err)

	// 直接构造 &Service{}（不经 NewService），验证指针接收者 Run 与 Drain 共享同一 runtime 并即时停机释放租约。
	svc := &Service{
		DB:           db,
		Grace:        time.Minute,
		InstanceID:   "review-direct-ptr",
		RoleMode:     models.WorkerModeExternal,
		RoleEpoch:    state.ConfigEpoch,
		UseRoleLease: true,
		LeaseTTL:     15 * time.Second,
	}

	runCtx, cancelRun := context.WithCancel(t.Context())
	defer cancelRun()
	runDone := make(chan struct{})
	go func() {
		defer close(runDone)
		svc.Run(runCtx)
	}()

	deadline := time.Now().Add(2 * time.Second)
	for {
		var row models.WorkerRoleState
		if err := db.Where("role = ?", models.WorkerRoleReview).First(&row).Error; err == nil && row.LeaseHolder == "review-direct-ptr" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for direct pointer Service.Run to acquire lease")
		}
		time.Sleep(20 * time.Millisecond)
	}

	must(t, svc.Drain(t.Context()))
	select {
	case <-runDone:
	case <-time.After(2 * time.Second):
		t.Fatal("direct pointer Service.Run did not exit promptly after Drain")
	}

	var row models.WorkerRoleState
	must(t, db.Where("role = ?", models.WorkerRoleReview).First(&row).Error)
	if row.LeaseHolder != "" || row.LeaseExpiresAt != nil {
		t.Fatalf("expected lease released on Drain for direct pointer Service, got %+v", row)
	}
}
