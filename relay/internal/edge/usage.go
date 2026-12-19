package edge

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"time"
)

// GlobalKey is the counter of the whole service, next to the per-computer ones.
const GlobalKey = "*"

// UsageStore is where counters survive a restart (store.Store). It may be nil: the counters then live in memory only.
type UsageStore interface {
	Usage(ctx context.Context, month string) (map[string]int64, error)
	AddUsage(ctx context.Context, month string, deltas map[string]int64) error
	Quotas(ctx context.Context) (map[string]int64, error)
}

type monthlyUsage struct {
	hosts map[string]int64
	total int64
	dirty map[string]int64 // deltas since the last flush, including GlobalKey
}

// Usage counts the bytes that cross Relay, in both directions, per computer and in total, for the
// current calendar month (UTC), and keeps the counters in the database every flush.
type Usage struct {
	store     UsageStore
	now       func() time.Time
	globalMax int64
	hostMax   int64
	quotas    atomic.Pointer[map[string]int64]
	mu        sync.Mutex
	months    map[string]*monthlyUsage // old months stay until their last deltas are persisted
	flushMu   sync.Mutex               // only a flush evicts months or detaches their deltas
}

// NewUsage makes counters with the given default monthly quotas (bytes).
func NewUsage(store UsageStore, globalMax, hostMax int64, now func() time.Time) *Usage {
	if now == nil {
		now = time.Now
	}
	u := &Usage{store: store, now: now, globalMax: globalMax, hostMax: hostMax, months: make(map[string]*monthlyUsage)}
	empty := map[string]int64{}
	u.quotas.Store(&empty)
	return u
}

// MonthKey is "YYYY-MM" in UTC.
func MonthKey(t time.Time) string { return t.UTC().Format("2006-01") }

// Load reads this month's counters and the quota overrides from the database.
func (u *Usage) Load(ctx context.Context) error {
	if err := u.ReloadQuotas(ctx); err != nil {
		return err
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	_, err := u.monthLocked(ctx, MonthKey(u.now()))
	return err
}

func (u *Usage) monthLocked(ctx context.Context, month string) (*monthlyUsage, error) {
	if m := u.months[month]; m != nil {
		return m, nil
	}
	m := &monthlyUsage{hosts: make(map[string]int64), dirty: make(map[string]int64)}
	if u.store != nil {
		rows, err := u.store.Usage(ctx, month)
		if err != nil {
			return nil, err
		}
		m.total = rows[GlobalKey]
		for host, n := range rows {
			if host != GlobalKey {
				m.hosts[host] = n
			}
		}
	}
	u.months[month] = m
	return m, nil
}

// ReloadQuotas re-reads the per-computer overrides (the admin command writes them).
func (u *Usage) ReloadQuotas(ctx context.Context) error {
	if u.store == nil {
		return nil
	}
	q, err := u.store.Quotas(ctx)
	if err != nil {
		return err
	}
	u.quotas.Store(&q)
	return nil
}

// QuotaOf is a computer's monthly quota in bytes.
func (u *Usage) QuotaOf(host string) int64 {
	if q, ok := (*u.quotas.Load())[host]; ok {
		return q
	}
	return u.hostMax
}

// Meter is the counting handle of one request.
type Meter struct {
	unlimited bool
	usage     *Usage
	host      string
	hostMax   int64
}

// Meter keeps the computer's identity across the whole request, including a change of month.
func (u *Usage) Meter(host string) *Meter {
	return &Meter{usage: u, host: host, hostMax: u.QuotaOf(host)}
}

// count books both directions into the UTC month in which the bytes pass. A zero-byte check
// also sees the new month's quota before the first byte of a request is forwarded.
func (m *Meter) count(n int64) (host, total int64, err error) {
	u := m.usage
	u.mu.Lock()
	defer u.mu.Unlock()
	period, err := u.monthLocked(context.Background(), MonthKey(u.now()))
	if err != nil {
		return 0, 0, err
	}
	period.hosts[m.host] += n
	period.total += n
	if n != 0 && u.store != nil {
		period.dirty[m.host] += n
		period.dirty[GlobalKey] += n
	}
	return period.hosts[m.host], period.total, nil
}

// Exhausted reports whether the computer, or the service, has used up the month.
func (m *Meter) Exhausted() bool {
	host, total, err := m.count(0)
	return err != nil || (!m.unlimited && (host >= m.hostMax || total >= m.usage.globalMax))
}

// Add counts n bytes and reports false once a quota is gone: the request is then cut, so a
// transfer that began inside the quota cannot run on past it.
func (m *Meter) Add(n int) bool {
	host, total, err := m.count(int64(n))
	return err == nil && (m.unlimited || (host <= m.hostMax && total <= m.usage.globalMax))
}

// Flush writes what has been counted since the last flush. A failed write is not lost: the bytes
// are counted again for the next one.
func (u *Usage) Flush(ctx context.Context) error {
	u.flushMu.Lock()
	defer u.flushMu.Unlock()

	u.mu.Lock()
	current := MonthKey(u.now())
	_, err := u.monthLocked(ctx, current)
	pending := make(map[string]map[string]int64)
	for month, period := range u.months {
		if len(period.dirty) != 0 {
			pending[month] = period.dirty
			period.dirty = make(map[string]int64)
		} else if month != current {
			delete(u.months, month)
		}
	}
	u.mu.Unlock()

	for month, deltas := range pending {
		if writeErr := u.store.AddUsage(ctx, month, deltas); writeErr != nil {
			u.mu.Lock()
			for key, n := range deltas {
				u.months[month].dirty[key] += n
			}
			u.mu.Unlock()
			err = errors.Join(err, writeErr)
		}
	}
	return err
}

// UsageSnapshot is what the admin listener shows.
type UsageSnapshot struct {
	Month       string `json:"month"`
	GlobalBytes int64  `json:"global_bytes"`
	GlobalQuota int64  `json:"global_quota"`
	Computers   int    `json:"computers_counted"`
}

// Snapshot is the counters as they are now.
func (u *Usage) Snapshot() UsageSnapshot {
	u.mu.Lock()
	defer u.mu.Unlock()
	s := UsageSnapshot{Month: MonthKey(u.now()), GlobalQuota: u.globalMax}
	if period := u.months[s.Month]; period != nil {
		s.GlobalBytes = period.total
		s.Computers = len(period.hosts)
	}
	return s
}
