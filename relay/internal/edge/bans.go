package edge

import (
	"context"
	"sync"
	"time"
)

// BanStore is where bans survive a restart and where the admin commands write them (store.Store).
// It may be nil: bans then live in memory only.
type BanStore interface {
	// LoadBans returns the bans in force at now, by kind. A zero time means "until removed".
	LoadBans(ctx context.Context, now time.Time) (hosts, ips map[string]time.Time, err error)
	// SaveBan records a ban.
	SaveBan(ctx context.Context, kind, key string, until time.Time, reason string) error
}

// Bans is the list of banned source addresses and banned computers.
type Bans struct {
	store BanStore
	now   func() time.Time

	write sync.Mutex // serialises changes, so a reload cannot undo a ban made while it was reading
	mu    sync.RWMutex
	hosts map[string]time.Time
	ips   map[string]time.Time
}

// NewBans makes an empty list.
func NewBans(store BanStore, now func() time.Time) *Bans {
	if now == nil {
		now = time.Now
	}
	return &Bans{store: store, now: now, hosts: map[string]time.Time{}, ips: map[string]time.Time{}}
}

// banned looks a key up in the list of its kind; the list is read under the lock because Reload replaces it.
func (b *Bans) banned(ipList bool, key string) bool {
	b.mu.RLock()
	m := b.hosts
	if ipList {
		m = b.ips
	}
	until, ok := m[key]
	b.mu.RUnlock()
	return ok && (until.IsZero() || b.now().Before(until))
}

// IPBanned reports whether a source key (see IPKey) is banned.
func (b *Bans) IPBanned(key string) bool { return b.banned(true, key) }

// HostBanned reports whether a computer is banned.
func (b *Bans) HostBanned(hostID string) bool { return b.banned(false, hostID) }

// BanIP bans a source key for d (forever when d <= 0) and records it.
func (b *Bans) BanIP(ctx context.Context, key string, d time.Duration, reason string) error {
	b.write.Lock()
	defer b.write.Unlock()
	var until time.Time
	if d > 0 {
		until = b.now().Add(d)
	}
	if b.store != nil {
		if err := b.store.SaveBan(ctx, "ip", key, until, reason); err != nil {
			return err
		}
	}
	b.mu.Lock()
	b.ips[key] = until
	b.mu.Unlock()
	return nil
}

// Reload re-reads the list (the admin commands change it from another process) and returns the
// computers banned now, so the caller can drop their connections.
func (b *Bans) Reload(ctx context.Context) ([]string, error) {
	if b.store == nil {
		return nil, nil
	}
	b.write.Lock()
	defer b.write.Unlock()
	hosts, ips, err := b.store.LoadBans(ctx, b.now())
	if err != nil {
		return nil, err
	}
	b.mu.Lock()
	b.hosts, b.ips = hosts, ips
	b.mu.Unlock()
	out := make([]string, 0, len(hosts))
	for h := range hosts {
		out = append(out, h)
	}
	return out, nil
}

// Counts is how many addresses and computers are banned.
func (b *Bans) Counts() (hosts, ips int) {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return len(b.hosts), len(b.ips)
}
