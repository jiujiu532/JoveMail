package remotesync

import (
	"sync"
	"testing"
)

func TestRefreshCoordinatorDoesNotRetainIdleConnection(t *testing.T) {
	// Given: a coordinator with work for one connection.
	coordinator := NewRefreshCoordinator()
	release := coordinator.Lock(7)

	// When: the work completes.
	release()

	// Then: the idle connection is no longer retained.
	coordinator.mu.Lock()
	defer coordinator.mu.Unlock()
	if len(coordinator.entries) != 0 {
		t.Fatalf("retained entries = %d", len(coordinator.entries))
	}
}

func TestRefreshCoordinatorSeparatesConnections(t *testing.T) {
	// Given: a lock held for one connection.
	coordinator := NewRefreshCoordinator()
	release := coordinator.Lock(1)
	defer release()
	var completed sync.WaitGroup
	completed.Add(1)

	// When: a different connection starts refresh work.
	go func() {
		defer completed.Done()
		otherRelease := coordinator.Lock(2)
		otherRelease()
	}()
	completed.Wait()

	// Then: it was not blocked by the first connection.
}
