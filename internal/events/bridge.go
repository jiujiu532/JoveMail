package events

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"jovemail/internal/models"
	"jovemail/internal/sitecal"

	"gorm.io/gorm"
)

const (
	defaultBridgePollInterval = 1 * time.Second
	defaultRuntimeEventMaxAge = 1 * time.Hour
	bridgePollBatchLimit      = 200
	maxBridgeBatchesPerTick   = 20
)

// PublishExternalMessage 由独立 Worker 在主业务事务提交后写入脱敏的新邮件增量提示，
// 供唯一 Server 的 Bridge 桥接至本地 Hub。严禁包含邮件正文、密钥、凭据或内部存储路径。
func PublishExternalMessage(db *gorm.DB, sourceInstanceID, recipient string, ev MessageEvent) error {
	recipient = normalize(recipient)
	if recipient == "" {
		recipient = normalize(ev.Recipient)
	}
	if recipient == "" {
		return nil
	}
	if strings.TrimSpace(ev.Recipient) == "" {
		ev.Recipient = recipient
	}
	return publishExternalEvent(db, sourceInstanceID, models.RuntimeEventTopicMessage, []string{recipient}, ev)
}

// PublishExternalTask 由独立 Worker 在主业务事务提交后写入轻量任务摘要修订事件，
// 频道键保持原有视角与发起人隔离（如 app:user:<id> / admin:user:<id> / admin:perm:<perm>）。
func PublishExternalTask(db *gorm.DB, sourceInstanceID string, keys []string, ev TaskEvent) error {
	normalized := normalizeBridgeKeys(keys)
	if len(normalized) == 0 {
		return nil
	}
	return publishExternalEvent(db, sourceInstanceID, models.RuntimeEventTopicTask, normalized, ev)
}

// PublishExternalNotification 由独立 Worker 在主业务事务提交后写入轻量通知增量提示。
func PublishExternalNotification(db *gorm.DB, sourceInstanceID string, keys []string, ev NotificationEvent) error {
	normalized := normalizeBridgeKeys(keys)
	if len(normalized) == 0 {
		return nil
	}
	return publishExternalEvent(db, sourceInstanceID, models.RuntimeEventTopicNotification, normalized, ev)
}

// PruneOldRuntimeEvents 按跨方言精确时间戳清理超过 maxAge 的跨进程事件表历史行。
func PruneOldRuntimeEvents(db *gorm.DB, now time.Time, maxAge time.Duration) (int64, error) {
	if db == nil {
		return 0, errors.New("events: database is nil")
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}
	if maxAge <= 0 {
		maxAge = defaultRuntimeEventMaxAge
	}
	cutoff := now.Add(-maxAge)
	session := db.Session(&gorm.Session{NewDB: true})
	cond, arg := sitecal.TimestampBeforeExpr(session, "created_at", cutoff)
	res := session.Where(cond, arg).Delete(&models.RuntimeEvent{})
	return res.RowsAffected, res.Error
}

func publishExternalEvent(db *gorm.DB, sourceInstanceID, topic string, keys []string, payload any) error {
	if db == nil {
		return errors.New("events: database is nil")
	}
	sourceInstanceID = strings.TrimSpace(sourceInstanceID)
	if sourceInstanceID == "" {
		return errors.New("events: source_instance_id is required")
	}
	keysBytes, err := json.Marshal(keys)
	if err != nil {
		return fmt.Errorf("events: marshal channel keys: %w", err)
	}
	payloadBytes, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("events: marshal payload: %w", err)
	}
	row := models.RuntimeEvent{
		SourceInstanceID: sourceInstanceID,
		Topic:            topic,
		ChannelKeys:      string(keysBytes),
		PayloadJSON:      string(payloadBytes),
		CreatedAt:        time.Now().UTC(),
	}
	return db.Session(&gorm.Session{NewDB: true}).Create(&row).Error
}

func normalizeBridgeKeys(keys []string) []string {
	out := make([]string, 0, len(keys))
	seen := make(map[string]struct{}, len(keys))
	for _, key := range keys {
		cleaned := strings.ToLower(strings.TrimSpace(key))
		if cleaned == "" {
			continue
		}
		if _, exists := seen[cleaned]; exists {
			continue
		}
		seen[cleaned] = struct{}{}
		out = append(out, cleaned)
	}
	return out
}

// Bridge 负责在唯一 Server 内轻量轮询共享 runtime_events 表，
// 将来自独立 Worker 的脱敏增量事件桥接分发到本地内存 Hub，并自动跳过本实例自发事件。
type Bridge struct {
	db           *gorm.DB
	hub          *Hub
	instanceID   string
	pollInterval time.Duration

	mu      sync.Mutex
	started bool
	cancel  context.CancelFunc
	done    chan struct{}

	pollMu sync.Mutex
	cursor uint
}

// NewBridge 构造跨进程事件桥接器；pollInterval <= 0 时默认使用 1 秒轮询间隔。
func NewBridge(db *gorm.DB, hub *Hub, instanceID string, pollInterval time.Duration) *Bridge {
	if pollInterval <= 0 {
		pollInterval = defaultBridgePollInterval
	}
	return &Bridge{
		db:           db,
		hub:          hub,
		instanceID:   strings.TrimSpace(instanceID),
		pollInterval: pollInterval,
	}
}

// Start 将游标初始化为当前 MAX(id)（不回放历史旧事件）并启动后台轮询；
// 无任何流订阅者时后台循环保持空载，不访问数据库。
func (b *Bridge) Start(ctx context.Context) {
	if b == nil || b.db == nil || b.hub == nil {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}

	b.mu.Lock()
	if b.started {
		b.mu.Unlock()
		return
	}

	var maxID uint
	if err := b.db.WithContext(ctx).Session(&gorm.Session{NewDB: true}).
		Model(&models.RuntimeEvent{}).
		Select("COALESCE(MAX(id), 0)").
		Scan(&maxID).Error; err != nil {
		slog.Warn("runtime event bridge failed to initialize cursor", "error", err)
	} else {
		b.pollMu.Lock()
		if maxID > b.cursor {
			b.cursor = maxID
		}
		b.pollMu.Unlock()
	}

	runCtx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	b.started = true
	b.cancel = cancel
	b.done = done
	b.mu.Unlock()

	go b.loop(runCtx, done)
}

func (b *Bridge) loop(ctx context.Context, done chan struct{}) {
	defer close(done)
	ticker := time.NewTicker(b.pollInterval)
	defer ticker.Stop()

	wasActive := false
	var lastActiveSince time.Time
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			// 无任何在线订阅者时保持零查询空载。
			activeSince, active := b.hub.SubscriberActiveSince()
			if !active {
				wasActive = false
				lastActiveSince = time.Time{}
				continue
			}
			// 订阅由空闲切入活跃（或重建新活跃周期）时，先一步快进跳过订阅建立前的空闲历史积压，
			// 同时保留订阅建立时刻及之后产生的全部新事件。
			if !wasActive || !activeSince.Equal(lastActiveSince) {
				if err := b.fastForwardBefore(ctx, activeSince); err != nil {
					if !errors.Is(err, context.Canceled) {
						slog.Warn("runtime event bridge fast-forward failed", "error", err)
					}
					continue
				}
				wasActive = true
				lastActiveSince = activeSince
			}
			// 单 tick 内有界连续追平突发批次，消除 >200 条突发流量下的逐秒饥饿滞后。
			for batch := 0; batch < maxBridgeBatchesPerTick; batch++ {
				if ctx.Err() != nil || !b.hub.HasAnySubscribers() {
					break
				}
				fetched, _, err := b.pollBatch(ctx)
				if err != nil {
					if !errors.Is(err, context.Canceled) {
						slog.Warn("runtime event bridge poll failed", "error", err)
					}
					break
				}
				if fetched < bridgePollBatchLimit {
					break
				}
			}
		}
	}
}

func (b *Bridge) fastForwardBefore(ctx context.Context, before time.Time) error {
	if b == nil || b.db == nil || before.IsZero() {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	b.pollMu.Lock()
	defer b.pollMu.Unlock()

	session := b.db.WithContext(ctx).Session(&gorm.Session{NewDB: true})
	bound := before.UTC()
	if sitecal.IsPostgres(session) {
		bound = bound.Truncate(time.Microsecond)
	}
	cond, arg := sitecal.TimestampBeforeExpr(session, "created_at", bound)
	var maxID uint
	if err := session.Model(&models.RuntimeEvent{}).
		Select("COALESCE(MAX(id), 0)").
		Where(cond, arg).
		Scan(&maxID).Error; err != nil {
		return err
	}
	if maxID > b.cursor {
		b.cursor = maxID
	}
	return nil
}

// Drain 停止后台轮询循环并等待协程优雅退出。
func (b *Bridge) Drain(ctx context.Context) error {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	if !b.started {
		b.mu.Unlock()
		return nil
	}
	cancel := b.cancel
	done := b.done
	b.started = false
	b.cancel = nil
	b.done = nil
	b.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if done == nil {
		return nil
	}
	if ctx == nil {
		<-done
		return nil
	}
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// PollOnce 拉取一批 id > cursor 且非本实例产生的事件并分发至本地 Hub。
// 遇到损坏的 JSON 单行记录时记录告警、跳过并照常推进游标，确保绝不卡死队列。
func (b *Bridge) PollOnce(ctx context.Context) (int, error) {
	_, dispatched, err := b.pollBatch(ctx)
	return dispatched, err
}

func (b *Bridge) pollBatch(ctx context.Context) (int, int, error) {
	if b == nil || b.db == nil || b.hub == nil {
		return 0, 0, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}

	b.pollMu.Lock()
	defer b.pollMu.Unlock()

	q := b.db.WithContext(ctx).Session(&gorm.Session{NewDB: true}).
		Where("id > ?", b.cursor)
	if b.instanceID != "" {
		q = q.Where("source_instance_id <> ?", b.instanceID)
	}
	var rows []models.RuntimeEvent
	if err := q.Order("id ASC").Limit(bridgePollBatchLimit).Find(&rows).Error; err != nil {
		return 0, 0, err
	}
	if len(rows) == 0 {
		return 0, 0, nil
	}

	fetched := len(rows)
	dispatched := 0
	for _, row := range rows {
		// 先推进游标，确保即便单行 JSON 损坏也绝不卡死后续事件消费。
		if row.ID > b.cursor {
			b.cursor = row.ID
		}
		if b.instanceID != "" && strings.TrimSpace(row.SourceInstanceID) == b.instanceID {
			continue
		}

		var rawKeys []string
		if err := json.Unmarshal([]byte(row.ChannelKeys), &rawKeys); err != nil {
			slog.Warn("runtime event bridge skipped malformed channel_keys", "event_id", row.ID, "topic", row.Topic, "error", err)
			continue
		}
		keys := normalizeBridgeKeys(rawKeys)

		switch row.Topic {
		case models.RuntimeEventTopicMessage:
			var ev MessageEvent
			if err := json.Unmarshal([]byte(row.PayloadJSON), &ev); err != nil {
				slog.Warn("runtime event bridge skipped malformed message payload", "event_id", row.ID, "error", err)
				continue
			}
			if len(keys) == 0 {
				if recipient := normalize(ev.Recipient); recipient != "" {
					keys = []string{recipient}
				}
			}
			if len(keys) == 0 {
				continue
			}
			for _, key := range keys {
				b.hub.Publish(key, ev)
			}
			dispatched++

		case models.RuntimeEventTopicTask:
			var ev TaskEvent
			if err := json.Unmarshal([]byte(row.PayloadJSON), &ev); err != nil {
				slog.Warn("runtime event bridge skipped malformed task payload", "event_id", row.ID, "error", err)
				continue
			}
			if len(keys) == 0 {
				continue
			}
			b.hub.PublishTask(keys, ev)
			dispatched++

		case models.RuntimeEventTopicNotification:
			var ev NotificationEvent
			if err := json.Unmarshal([]byte(row.PayloadJSON), &ev); err != nil {
				slog.Warn("runtime event bridge skipped malformed notification payload", "event_id", row.ID, "error", err)
				continue
			}
			if len(keys) == 0 {
				continue
			}
			b.hub.PublishNotification(keys, ev)
			dispatched++

		default:
			slog.Warn("runtime event bridge skipped unknown topic", "event_id", row.ID, "topic", row.Topic)
		}
	}
	return fetched, dispatched, nil
}
