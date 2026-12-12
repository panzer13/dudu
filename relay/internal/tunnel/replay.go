package tunnel

import (
	"errors"
	"sync"
	"time"
)

var (
	errReplay     = errors.New("registration id already used")
	errReplayFull = errors.New("replay cache full")
)

// ReplayCache remembers the ids of recent registrations so a captured one cannot be sent again.
// It is bounded. A signature is only good while its timestamp is within the allowed skew, so an
// entry older than twice the skew protects nothing and may be dropped to make room; if the cache
// is full of younger ones, new registrations are refused rather than the guard weakened.
type ReplayCache struct {
	ttl     time.Duration
	max     int
	minKeep time.Duration

	mu    sync.Mutex
	seen  map[string]struct{}
	queue []replayEntry
	head  int
}

type replayEntry struct {
	id string
	at time.Time
}

// NewReplayCache keeps ids for ttl, up to max of them; skew is the largest clock difference accepted.
func NewReplayCache(ttl time.Duration, max int, skew time.Duration) *ReplayCache {
	return &ReplayCache{ttl: ttl, max: max, minKeep: 2*skew + 5*time.Second, seen: make(map[string]struct{})}
}

// Add records an id, or reports that it was seen before.
func (c *ReplayCache) Add(id string, now time.Time) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	for c.head < len(c.queue) && now.Sub(c.queue[c.head].at) > c.ttl {
		delete(c.seen, c.queue[c.head].id)
		c.head++
	}
	if _, dup := c.seen[id]; dup {
		return errReplay
	}
	if len(c.seen) >= c.max {
		if c.head >= len(c.queue) || now.Sub(c.queue[c.head].at) <= c.minKeep {
			return errReplayFull
		}
		delete(c.seen, c.queue[c.head].id)
		c.head++
	}
	c.seen[id] = struct{}{}
	c.queue = append(c.queue, replayEntry{id: id, at: now})
	if c.head > 1024 && c.head*2 > len(c.queue) {
		c.queue = append([]replayEntry(nil), c.queue[c.head:]...)
		c.head = 0
	}
	return nil
}
