package remotesync

import "sync"

// RefreshCoordinator serializes refresh work per connection and drops idle IDs.
type RefreshCoordinator struct {
	mu      sync.Mutex
	entries map[uint]*refreshEntry
}

type refreshEntry struct {
	mu   sync.Mutex
	refs int
}

func NewRefreshCoordinator() *RefreshCoordinator {
	return &RefreshCoordinator{entries: make(map[uint]*refreshEntry)}
}

func (c *RefreshCoordinator) Lock(connectionID uint) func() {
	c.mu.Lock()
	entry := c.entries[connectionID]
	if entry == nil {
		entry = &refreshEntry{}
		c.entries[connectionID] = entry
	}
	entry.refs++
	c.mu.Unlock()
	entry.mu.Lock()
	return func() {
		entry.mu.Unlock()
		c.mu.Lock()
		entry.refs--
		if entry.refs == 0 {
			delete(c.entries, connectionID)
		}
		c.mu.Unlock()
	}
}
