package events

import (
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type MessageEvent struct {
	ID        string `json:"id"`
	Recipient string `json:"recipient"`
	Subject   string `json:"subject"`
	From      string `json:"from"`
	CreatedAt string `json:"created_at"`
}

type NotificationEvent struct {
	ID            uint   `json:"id"`
	Type          string `json:"type"`
	Message       string `json:"message"`
	DomainID      *uint  `json:"domain_id,omitempty"`
	AuthzRevision int64  `json:"authz_revision,omitempty"`
	Read          bool   `json:"read"`
	CreatedAt     string `json:"created_at"`
}

// TaskEvent 表示统一任务中心（W02/A02）的轻量增量事件，绝不携带凭据或敏感载荷。
type TaskEvent struct {
	Side         string `json:"side"`
	OwnerID      uint   `json:"owner_id,omitempty"`
	RequiredPerm string `json:"required_perm,omitempty"`
	TaskRef      string `json:"task_ref"`
	Kind         string `json:"kind"`
	Revision     int64  `json:"revision"`
	Status       string `json:"status"`
}

const maxSubscribersPerEmail = 64
const maxGlobalSubscribers = 10000

type Hub struct {
	mu                  sync.RWMutex
	clients             map[string]map[chan MessageEvent]struct{}
	notificationClients map[string]map[chan NotificationEvent]struct{}
	taskClients         map[string]map[chan TaskEvent]struct{}
	activeSinceUnixNano atomic.Int64
}

func NewHub() *Hub {
	return &Hub{
		clients:             make(map[string]map[chan MessageEvent]struct{}),
		notificationClients: make(map[string]map[chan NotificationEvent]struct{}),
		taskClients:         make(map[string]map[chan TaskEvent]struct{}),
	}
}

func (h *Hub) totalSubscribersLocked() int {
	total := 0
	for _, subs := range h.clients {
		total += len(subs)
	}
	for _, subs := range h.notificationClients {
		total += len(subs)
	}
	for _, subs := range h.taskClients {
		total += len(subs)
	}
	return total
}

// HasAnySubscribers 返回当前是否存在任意邮件、通知或任务流订阅者，供跨进程事件桥接器在空载时跳过轮询。
func (h *Hub) HasAnySubscribers() bool {
	if h == nil {
		return false
	}
	h.mu.RLock()
	has := h.totalSubscribersLocked() > 0
	h.mu.RUnlock()
	return has
}

// SubscriberActiveSince 返回当前在线订阅周期的起始 UTC 时间与是否存在活跃订阅者，
// 供跨进程事件桥接器在 0 -> >0 切换时快进跳过空闲积压并保留订阅建立后的新事件。
func (h *Hub) SubscriberActiveSince() (time.Time, bool) {
	if h == nil {
		return time.Time{}, false
	}
	ns := h.activeSinceUnixNano.Load()
	if ns <= 0 {
		return time.Time{}, false
	}
	return time.Unix(0, ns).UTC(), true
}

func (h *Hub) Subscribe(email string) (<-chan MessageEvent, func()) {
	if h == nil {
		ch := make(chan MessageEvent)
		close(ch)
		return ch, func() {}
	}
	email = normalize(email)
	h.mu.Lock()
	if h.clients == nil {
		h.clients = make(map[string]map[chan MessageEvent]struct{})
	}
	if len(h.clients[email]) >= maxSubscribersPerEmail {
		h.mu.Unlock()
		ch := make(chan MessageEvent)
		close(ch)
		return ch, func() {}
	}
	total := 0
	for _, subs := range h.clients {
		total += len(subs)
	}
	if total >= maxGlobalSubscribers {
		h.mu.Unlock()
		ch := make(chan MessageEvent)
		close(ch)
		return ch, func() {}
	}
	wasEmpty := h.totalSubscribersLocked() == 0
	if h.clients[email] == nil {
		h.clients[email] = make(map[chan MessageEvent]struct{})
	}
	ch := make(chan MessageEvent, 256)
	h.clients[email][ch] = struct{}{}
	if wasEmpty {
		h.activeSinceUnixNano.Store(time.Now().UTC().UnixNano())
	}
	h.mu.Unlock()

	var once sync.Once
	cancel := func() {
		once.Do(func() {
			h.mu.Lock()
			if clients := h.clients[email]; clients != nil {
				delete(clients, ch)
				if len(clients) == 0 {
					delete(h.clients, email)
				}
			}
			if h.totalSubscribersLocked() == 0 {
				h.activeSinceUnixNano.Store(0)
			}
			h.mu.Unlock()
			close(ch)
		})
	}
	return ch, cancel
}

func (h *Hub) Publish(email string, event MessageEvent) {
	email = normalize(email)
	h.mu.RLock()
	clients := h.clients[email]
	for ch := range clients {
		select {
		case ch <- event:
		default:
		}
	}
	h.mu.RUnlock()
}

func (h *Hub) SubscribeNotifications(keys []string) (<-chan NotificationEvent, func()) {
	if h == nil {
		ch := make(chan NotificationEvent)
		close(ch)
		return ch, func() {}
	}
	ch := make(chan NotificationEvent, 256)
	normalized := make([]string, 0, len(keys))
	seen := map[string]bool{}
	for _, key := range keys {
		key = strings.TrimSpace(strings.ToLower(key))
		if key == "" || seen[key] {
			continue
		}
		seen[key] = true
		normalized = append(normalized, key)
	}
	h.mu.Lock()
	if h.notificationClients == nil {
		h.notificationClients = make(map[string]map[chan NotificationEvent]struct{})
	}
	wasEmpty := h.totalSubscribersLocked() == 0
	for _, key := range normalized {
		if h.notificationClients[key] == nil {
			h.notificationClients[key] = make(map[chan NotificationEvent]struct{})
		}
		h.notificationClients[key][ch] = struct{}{}
	}
	if wasEmpty && h.totalSubscribersLocked() > 0 {
		h.activeSinceUnixNano.Store(time.Now().UTC().UnixNano())
	}
	h.mu.Unlock()

	var once sync.Once
	cancel := func() {
		once.Do(func() {
			h.mu.Lock()
			for _, key := range normalized {
				if clients := h.notificationClients[key]; clients != nil {
					delete(clients, ch)
					if len(clients) == 0 {
						delete(h.notificationClients, key)
					}
				}
			}
			if h.totalSubscribersLocked() == 0 {
				h.activeSinceUnixNano.Store(0)
			}
			h.mu.Unlock()
			close(ch)
		})
	}
	return ch, cancel
}

func (h *Hub) PublishNotification(keys []string, event NotificationEvent) {
	h.mu.RLock()
	sent := map[chan NotificationEvent]bool{}
	for _, key := range keys {
		key = strings.TrimSpace(strings.ToLower(key))
		for ch := range h.notificationClients[key] {
			if sent[ch] {
				continue
			}
			sent[ch] = true
			select {
			case ch <- event:
			default:
			}
		}
	}
	h.mu.RUnlock()
}

// SubscribeTasks 订阅一个或多个任务频道键，返回只读事件通道与幂等取消函数。
func (h *Hub) SubscribeTasks(keys []string) (<-chan TaskEvent, func()) {
	if h == nil {
		ch := make(chan TaskEvent)
		close(ch)
		return ch, func() {}
	}
	normalized := make([]string, 0, len(keys))
	seen := make(map[string]struct{}, len(keys))
	for _, key := range keys {
		key = strings.TrimSpace(strings.ToLower(key))
		if key == "" {
			continue
		}
		if _, exists := seen[key]; exists {
			continue
		}
		seen[key] = struct{}{}
		normalized = append(normalized, key)
	}

	h.mu.Lock()
	if h.taskClients == nil {
		h.taskClients = make(map[string]map[chan TaskEvent]struct{})
	}
	uniqueSubs := make(map[chan TaskEvent]struct{})
	for _, subs := range h.taskClients {
		for sub := range subs {
			uniqueSubs[sub] = struct{}{}
		}
	}
	if len(uniqueSubs) >= maxGlobalSubscribers {
		h.mu.Unlock()
		ch := make(chan TaskEvent)
		close(ch)
		return ch, func() {}
	}
	wasEmpty := h.totalSubscribersLocked() == 0
	ch := make(chan TaskEvent, 256)
	for _, key := range normalized {
		if h.taskClients[key] == nil {
			h.taskClients[key] = make(map[chan TaskEvent]struct{})
		}
		h.taskClients[key][ch] = struct{}{}
	}
	if wasEmpty && h.totalSubscribersLocked() > 0 {
		h.activeSinceUnixNano.Store(time.Now().UTC().UnixNano())
	}
	h.mu.Unlock()

	var once sync.Once
	cancel := func() {
		once.Do(func() {
			h.mu.Lock()
			for _, key := range normalized {
				if clients := h.taskClients[key]; clients != nil {
					delete(clients, ch)
					if len(clients) == 0 {
						delete(h.taskClients, key)
					}
				}
			}
			if h.totalSubscribersLocked() == 0 {
				h.activeSinceUnixNano.Store(0)
			}
			h.mu.Unlock()
			close(ch)
		})
	}
	return ch, cancel
}

// PublishTask 向指定任务频道键非阻塞广播轻量任务增量事件，绝不阻塞发布方。
func (h *Hub) PublishTask(keys []string, event TaskEvent) {
	if h == nil {
		return
	}
	h.mu.RLock()
	if len(h.taskClients) == 0 {
		h.mu.RUnlock()
		return
	}
	sent := make(map[chan TaskEvent]struct{})
	for _, key := range keys {
		key = strings.TrimSpace(strings.ToLower(key))
		for ch := range h.taskClients[key] {
			if _, exists := sent[ch]; exists {
				continue
			}
			sent[ch] = struct{}{}
			select {
			case ch <- event:
			default:
			}
		}
	}
	h.mu.RUnlock()
}

func normalize(email string) string {
	return strings.ToLower(strings.TrimSpace(email))
}
