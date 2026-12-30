package events

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"jovemail/internal/models"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

func openBridgeTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	dsn := filepath.Join(t.TempDir(), "events_bridge.db")
	db, err := gorm.Open(sqlite.Open(dsn), &gorm.Config{
		Logger: logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("open sqlite db: %v", err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatalf("unwrap sql.DB: %v", err)
	}
	sqlDB.SetMaxOpenConns(1)
	sqlDB.SetMaxIdleConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })

	if err := db.AutoMigrate(&models.RuntimeEvent{}); err != nil {
		t.Fatalf("automigrate runtime_events: %v", err)
	}
	return db
}

func TestHubHasAnySubscribers(t *testing.T) {
	var nilHub *Hub
	if nilHub.HasAnySubscribers() {
		t.Fatal("nil hub should report no subscribers")
	}

	hub := NewHub()
	if hub.HasAnySubscribers() {
		t.Fatal("empty hub should report no subscribers")
	}

	_, cancelMsg := hub.Subscribe("user@example.com")
	if !hub.HasAnySubscribers() {
		t.Fatal("expected HasAnySubscribers true with message subscriber")
	}
	cancelMsg()
	if hub.HasAnySubscribers() {
		t.Fatal("expected HasAnySubscribers false after message unsubscribe")
	}

	_, cancelNotif := hub.SubscribeNotifications([]string{"user:1"})
	if !hub.HasAnySubscribers() {
		t.Fatal("expected HasAnySubscribers true with notification subscriber")
	}
	cancelNotif()
	if hub.HasAnySubscribers() {
		t.Fatal("expected HasAnySubscribers false after notification unsubscribe")
	}

	_, cancelTask := hub.SubscribeTasks([]string{"admin:user:7"})
	if !hub.HasAnySubscribers() {
		t.Fatal("expected HasAnySubscribers true with task subscriber")
	}
	cancelTask()
	if hub.HasAnySubscribers() {
		t.Fatal("expected HasAnySubscribers false after task unsubscribe")
	}
}

func TestBridgeDispatchesMessageTaskNotificationAndSkipsSelfAndIsolatesAdminUsers(t *testing.T) {
	db := openBridgeTestDB(t)
	hub := NewHub()

	msgCh, cancelMsg := hub.Subscribe("Inbox@Example.com")
	defer cancelMsg()
	admin101Ch, cancelAdmin101 := hub.SubscribeTasks([]string{"admin:user:101"})
	defer cancelAdmin101()
	admin102Ch, cancelAdmin102 := hub.SubscribeTasks([]string{"admin:user:102"})
	defer cancelAdmin102()
	notifCh, cancelNotif := hub.SubscribeNotifications([]string{"user:101"})
	defer cancelNotif()
	otherNotifCh, cancelOtherNotif := hub.SubscribeNotifications([]string{"user:102"})
	defer cancelOtherNotif()

	bridge := NewBridge(db, hub, "server-main", 50*time.Millisecond)

	// 1. 外部 Worker 写入三类事件：消息、任务（仅投给 admin:user:101）、通知（仅投给 user:101）。
	if err := PublishExternalMessage(db, "worker-inbound-1", "inbox@example.com", MessageEvent{
		ID:        "msg-42",
		Subject:   "hello",
		From:      "sender@example.org",
		CreatedAt: "2026-12-30T10:00:00Z",
	}); err != nil {
		t.Fatalf("PublishExternalMessage: %v", err)
	}
	if err := PublishExternalTask(db, "worker-export-1", []string{"ADMIN:USER:101", "admin:user:101"}, TaskEvent{
		Side:     "admin",
		OwnerID:  101,
		TaskRef:  "export:9",
		Kind:     "export",
		Revision: 3,
		Status:   "succeeded",
	}); err != nil {
		t.Fatalf("PublishExternalTask: %v", err)
	}
	if err := PublishExternalNotification(db, "worker-refresh-1", []string{"user:101"}, NotificationEvent{
		ID:        88,
		Type:      "export_ready",
		Message:   "export ready",
		CreatedAt: "2026-12-30T10:00:01Z",
	}); err != nil {
		t.Fatalf("PublishExternalNotification: %v", err)
	}

	// 2. 本实例（server-main）自己写入的事件绝不得回环广播。
	if err := PublishExternalMessage(db, "server-main", "inbox@example.com", MessageEvent{
		ID:      "self-msg-999",
		Subject: "loopback",
	}); err != nil {
		t.Fatalf("PublishExternalMessage self: %v", err)
	}

	dispatched, err := bridge.PollOnce(context.Background())
	if err != nil {
		t.Fatalf("PollOnce: %v", err)
	}
	if dispatched != 3 {
		t.Fatalf("dispatched = %d, want 3", dispatched)
	}

	// 验证消息事件到达且无自发回环。
	select {
	case got := <-msgCh:
		if got.ID != "msg-42" || got.Recipient != "inbox@example.com" {
			t.Fatalf("unexpected message event: %+v", got)
		}
	default:
		t.Fatal("expected message event to be delivered")
	}
	select {
	case extra := <-msgCh:
		t.Fatalf("self-authored message must not loopback: %+v", extra)
	default:
	}

	// 验证任务事件到达 admin:user:101，且严格不串发给 admin:user:102。
	select {
	case got := <-admin101Ch:
		if got.TaskRef != "export:9" || got.OwnerID != 101 || got.Revision != 3 {
			t.Fatalf("unexpected task event for admin 101: %+v", got)
		}
	default:
		t.Fatal("expected task event for admin:user:101")
	}
	select {
	case leaked := <-admin102Ch:
		t.Fatalf("admin:user:101 task event leaked to admin:user:102: %+v", leaked)
	default:
	}

	// 验证通知事件到达 user:101，且不串发给 user:102。
	select {
	case got := <-notifCh:
		if got.ID != 88 || got.Type != "export_ready" {
			t.Fatalf("unexpected notification event: %+v", got)
		}
	default:
		t.Fatal("expected notification event for user:101")
	}
	select {
	case leaked := <-otherNotifCh:
		t.Fatalf("notification leaked to user:102: %+v", leaked)
	default:
	}

	// 再次轮询无新事件。
	if again, err := bridge.PollOnce(context.Background()); err != nil || again != 0 {
		t.Fatalf("second PollOnce = (%d, %v), want (0, nil)", again, err)
	}
}

func TestBridgeSkipsMalformedJSONWithoutBlockingQueue(t *testing.T) {
	db := openBridgeTestDB(t)
	hub := NewHub()
	taskCh, cancel := hub.SubscribeTasks([]string{"app:user:5"})
	defer cancel()

	// 先插入两条损坏 JSON 的坏行，再插入一条正常事件。
	badRows := []models.RuntimeEvent{
		{
			SourceInstanceID: "worker-1",
			Topic:            models.RuntimeEventTopicTask,
			ChannelKeys:      `{not-valid-json`,
			PayloadJSON:      `{"task_ref":"bad-1"}`,
			CreatedAt:        time.Now().UTC(),
		},
		{
			SourceInstanceID: "worker-1",
			Topic:            models.RuntimeEventTopicTask,
			ChannelKeys:      `["app:user:5"]`,
			PayloadJSON:      `{"task_ref":`,
			CreatedAt:        time.Now().UTC(),
		},
	}
	if err := db.Create(&badRows).Error; err != nil {
		t.Fatalf("insert bad rows: %v", err)
	}
	if err := PublishExternalTask(db, "worker-1", []string{"app:user:5"}, TaskEvent{
		Side:     "app",
		OwnerID:  5,
		TaskRef:  "refresh:77",
		Kind:     "refresh",
		Revision: 2,
		Status:   "running",
	}); err != nil {
		t.Fatalf("PublishExternalTask: %v", err)
	}

	bridge := NewBridge(db, hub, "server-main", 0)
	dispatched, err := bridge.PollOnce(context.Background())
	if err != nil {
		t.Fatalf("PollOnce should not error on malformed row: %v", err)
	}
	if dispatched != 1 {
		t.Fatalf("dispatched = %d, want 1", dispatched)
	}

	select {
	case got := <-taskCh:
		if got.TaskRef != "refresh:77" {
			t.Fatalf("unexpected task event: %+v", got)
		}
	default:
		t.Fatal("expected valid event after malformed rows to be delivered")
	}

	// 游标必须已经越过坏行，再次轮询返回 0，不会死循环卡住。
	if again, err := bridge.PollOnce(context.Background()); err != nil || again != 0 {
		t.Fatalf("second PollOnce = (%d, %v), want (0, nil)", again, err)
	}
}

func TestPruneOldRuntimeEvents(t *testing.T) {
	db := openBridgeTestDB(t)
	now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)

	rows := []models.RuntimeEvent{
		{
			SourceInstanceID: "worker-1",
			Topic:            models.RuntimeEventTopicMessage,
			ChannelKeys:      `["a@example.com"]`,
			PayloadJSON:      `{"id":"old"}`,
			CreatedAt:        now.Add(-2 * time.Hour),
		},
		{
			SourceInstanceID: "worker-1",
			Topic:            models.RuntimeEventTopicMessage,
			ChannelKeys:      `["a@example.com"]`,
			PayloadJSON:      `{"id":"fresh"}`,
			CreatedAt:        now.Add(-10 * time.Minute),
		},
	}
	if err := db.Create(&rows).Error; err != nil {
		t.Fatalf("seed runtime events: %v", err)
	}

	pruned, err := PruneOldRuntimeEvents(db, now, time.Hour)
	if err != nil {
		t.Fatalf("PruneOldRuntimeEvents: %v", err)
	}
	if pruned != 1 {
		t.Fatalf("pruned = %d, want 1", pruned)
	}

	var remaining []models.RuntimeEvent
	if err := db.Find(&remaining).Error; err != nil {
		t.Fatalf("query remaining: %v", err)
	}
	if len(remaining) != 1 || remaining[0].PayloadJSON != `{"id":"fresh"}` {
		t.Fatalf("unexpected remaining rows: %+v", remaining)
	}
}

func TestBridgeStartSkipsHistoricalEventsAndDrainsCleanly(t *testing.T) {
	db := openBridgeTestDB(t)
	hub := NewHub()

	// 在 Start 之前写入的历史旧事件不应被回放。
	if err := PublishExternalMessage(db, "worker-1", "live@example.com", MessageEvent{
		ID: "historical-1",
	}); err != nil {
		t.Fatalf("seed historical event: %v", err)
	}

	bridge := NewBridge(db, hub, "server-main", 15*time.Millisecond)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	bridge.Start(ctx)
	// 幂等重入 Start 应安全无副作用。
	bridge.Start(ctx)

	msgCh, unsub := hub.Subscribe("live@example.com")
	defer unsub()

	// 写入启动后的实时事件，应由后台循环自动桥接送达。
	if err := PublishExternalMessage(db, "worker-1", "live@example.com", MessageEvent{
		ID:      "live-2",
		Subject: "arrived",
	}); err != nil {
		t.Fatalf("publish live event: %v", err)
	}

	select {
	case got := <-msgCh:
		if got.ID != "live-2" {
			t.Fatalf("got event id=%q, want live-2 (historical event must not replay)", got.ID)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for bridged live event")
	}

	drainCtx, drainCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer drainCancel()
	if err := bridge.Drain(drainCtx); err != nil {
		t.Fatalf("Drain failed: %v", err)
	}
	// 重复 Drain 应幂等成功。
	if err := bridge.Drain(drainCtx); err != nil {
		t.Fatalf("second Drain failed: %v", err)
	}
}

func TestHubSubscriberActiveSinceTransitions(t *testing.T) {
	var nilHub *Hub
	if _, ok := nilHub.SubscriberActiveSince(); ok {
		t.Fatal("nil hub should not be active")
	}

	hub := NewHub()
	if _, ok := hub.SubscriberActiveSince(); ok {
		t.Fatal("empty hub should not be active")
	}

	_, cancelMsg := hub.Subscribe("a@example.com")
	firstSince, ok := hub.SubscriberActiveSince()
	if !ok || firstSince.IsZero() {
		t.Fatalf("expected active timestamp after first Subscribe, got (%v, %v)", firstSince, ok)
	}

	time.Sleep(2 * time.Millisecond)
	_, cancelTask := hub.SubscribeTasks([]string{"app:user:1"})
	secondSince, ok := hub.SubscriberActiveSince()
	if !ok || !secondSince.Equal(firstSince) {
		t.Fatalf("adding second subscriber must preserve activeSince: got %v want %v", secondSince, firstSince)
	}

	// 取消其中一个订阅者，仍保持活跃与原时间戳。
	cancelMsg()
	afterOneCancel, ok := hub.SubscriberActiveSince()
	if !ok || !afterOneCancel.Equal(firstSince) {
		t.Fatalf("partial unsubscribe must preserve activeSince: got (%v, %v) want %v", afterOneCancel, ok, firstSince)
	}

	// 最后一个订阅者退出后清零。
	cancelTask()
	if ts, ok := hub.SubscriberActiveSince(); ok || !ts.IsZero() {
		t.Fatalf("expected cleared activeSince after all unsubscribed, got (%v, %v)", ts, ok)
	}

	// 重新接入通知订阅者，记录全新活跃时间。
	time.Sleep(2 * time.Millisecond)
	_, cancelNotif := hub.SubscribeNotifications([]string{"user:1"})
	defer cancelNotif()
	restartedSince, ok := hub.SubscriberActiveSince()
	if !ok || !restartedSince.After(firstSince) {
		t.Fatalf("expected new activeSince > firstSince after idle period, got %v <= %v", restartedSince, firstSince)
	}
}

func TestBridgeIdleBacklogFastForwardZeroReplayAndLiveDelivery(t *testing.T) {
	db := openBridgeTestDB(t)
	hub := NewHub()

	bridge := NewBridge(db, hub, "server-main", 20*time.Millisecond)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	bridge.Start(ctx)
	defer func() { _ = bridge.Drain(context.Background()) }()

	// 模拟无任何订阅者期间（空闲期）外部 Worker 积压写入 250 条历史事件。
	idleBase := time.Now().UTC().Add(-2 * time.Second)
	idleRows := make([]models.RuntimeEvent, 0, 250)
	for i := 0; i < 250; i++ {
		payload, _ := json.Marshal(MessageEvent{
			ID:        fmt.Sprintf("idle-old-%03d", i),
			Recipient: "idle@example.com",
			Subject:   "stale",
		})
		idleRows = append(idleRows, models.RuntimeEvent{
			SourceInstanceID: "worker-inbound-1",
			Topic:            models.RuntimeEventTopicMessage,
			ChannelKeys:      `["idle@example.com"]`,
			PayloadJSON:      string(payload),
			CreatedAt:        idleBase.Add(time.Duration(i) * time.Millisecond),
		})
	}
	if err := db.CreateInBatches(&idleRows, 100).Error; err != nil {
		t.Fatalf("seed idle backlog: %v", err)
	}

	// 等待数个空载 tick 确认游标确实未被空载消费。
	time.Sleep(60 * time.Millisecond)

	// 新订阅者接入：应一步快进跳过全部 250 条空闲历史积压，并立即送达订阅后产生的新事件。
	msgCh, unsub := hub.Subscribe("idle@example.com")
	defer unsub()

	if err := PublishExternalMessage(db, "worker-inbound-1", "idle@example.com", MessageEvent{
		ID:      "live-after-idle",
		Subject: "fresh",
	}); err != nil {
		t.Fatalf("PublishExternalMessage live: %v", err)
	}

	select {
	case got := <-msgCh:
		if got.ID != "live-after-idle" {
			t.Fatalf("expected live-after-idle with zero historical replay, got %+v", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for live event after idle fast-forward")
	}

	// 额外观察数个 tick，确保绝不补发任何旧积压事件。
	select {
	case extra := <-msgCh:
		t.Fatalf("unexpected historical replay event: %+v", extra)
	case <-time.After(100 * time.Millisecond):
	}
}

func TestBridgeBurstExceedingBatchLimitCatchesUpInSingleTick(t *testing.T) {
	db := openBridgeTestDB(t)
	hub := NewHub()

	// 使用 350ms 轮询间隔：若按旧实现每 tick 仅 200 条，450 条至少需 3 个 tick (>1050ms)；
	// 修复后单次 tick 内循环追平，首个 tick 即可全部送达。
	const (
		totalEvents  = 450
		pollInterval = 350 * time.Millisecond
	)
	bridge := NewBridge(db, hub, "server-main", pollInterval)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	bridge.Start(ctx)
	defer func() { _ = bridge.Drain(context.Background()) }()

	msgCh, unsub := hub.Subscribe("burst@example.com")
	defer unsub()

	// 启动后台持续消费协程，防止 256 缓冲通道在单 tick 连续 450 条推送时满溢丢弃。
	receivedCh := make(chan string, totalEvents)
	collectorDone := make(chan struct{})
	go func() {
		defer close(collectorDone)
		for ev := range msgCh {
			receivedCh <- ev.ID
		}
	}()

	start := time.Now()
	now := time.Now().UTC()
	rows := make([]models.RuntimeEvent, 0, totalEvents)
	for i := 0; i < totalEvents; i++ {
		payload, _ := json.Marshal(MessageEvent{
			ID:        fmt.Sprintf("burst-%03d", i),
			Recipient: "burst@example.com",
			Subject:   "burst",
		})
		rows = append(rows, models.RuntimeEvent{
			SourceInstanceID: "worker-inbound-burst",
			Topic:            models.RuntimeEventTopicMessage,
			ChannelKeys:      `["burst@example.com"]`,
			PayloadJSON:      string(payload),
			CreatedAt:        now.Add(time.Duration(i) * time.Microsecond),
		})
	}
	if err := db.CreateInBatches(&rows, 100).Error; err != nil {
		t.Fatalf("seed burst events: %v", err)
	}

	gotIDs := make([]string, 0, totalEvents)
	deadline := time.After(2 * time.Second)
	for len(gotIDs) < totalEvents {
		select {
		case id := <-receivedCh:
			gotIDs = append(gotIDs, id)
		case <-deadline:
			t.Fatalf("timed out waiting for burst catch-up: got %d/%d events", len(gotIDs), totalEvents)
		}
	}
	elapsed := time.Since(start)
	// 3 个旧批次 tick 至少需要 ~1050ms，验证单 tick 内即完成全部 450 条追平。
	if elapsed >= 900*time.Millisecond {
		t.Fatalf("burst catch-up took %v (expected single tick < 900ms for %d events)", elapsed, totalEvents)
	}
	for i := 0; i < totalEvents; i++ {
		want := fmt.Sprintf("burst-%03d", i)
		if gotIDs[i] != want {
			t.Fatalf("event[%d] = %q, want %q", i, gotIDs[i], want)
		}
	}

	unsub()
	<-collectorDone
}
