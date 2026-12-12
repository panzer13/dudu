package edge

import (
	"sync"
	"time"
)

// table is a bounded map of per-key state (one limiter per phone, per source address...) that
// anyone can make grow by inventing keys. It creates entries on demand, forgets idle ones in
// sweep, and when it is full throws a handful of arbitrary entries away: losing a limiter only
// gives its owner a fresh burst, which a flood of invented keys gains nothing from.
type table[K comparable, V any] struct {
	mu   sync.Mutex
	m    map[K]*slot[V]
	max  int
	make func() V
}

type slot[V any] struct {
	v    V
	used time.Time
}

func newTable[K comparable, V any](max int, make func() V) *table[K, V] {
	return &table[K, V]{m: map[K]*slot[V]{}, max: max, make: make}
}

func (t *table[K, V]) get(k K, now time.Time) V {
	t.mu.Lock()
	defer t.mu.Unlock()
	if s, ok := t.m[k]; ok {
		s.used = now
		return s.v
	}
	if len(t.m) >= t.max {
		n := 0
		for old := range t.m {
			delete(t.m, old)
			if n++; n >= 16 {
				break
			}
		}
	}
	s := &slot[V]{v: t.make(), used: now}
	t.m[k] = s
	return s.v
}

// sweep forgets entries unused for idle, except those keep says are still needed.
func (t *table[K, V]) sweep(now time.Time, idle time.Duration, keep func(V) bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	for k, s := range t.m {
		if now.Sub(s.used) > idle && (keep == nil || !keep(s.v)) {
			delete(t.m, k)
		}
	}
}

func (t *table[K, V]) len() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return len(t.m)
}

// window counts events inside a sliding span.
type window struct {
	mu    sync.Mutex
	times []time.Time
}

// hit records an event at now and returns how many events (this one included) fall in the last span.
func (w *window) hit(now time.Time, span time.Duration) int {
	w.mu.Lock()
	defer w.mu.Unlock()
	keep := w.times[:0]
	for _, t := range w.times {
		if now.Sub(t) < span {
			keep = append(keep, t)
		}
	}
	w.times = append(keep, now)
	return len(w.times)
}

func (w *window) reset() {
	w.mu.Lock()
	w.times = nil
	w.mu.Unlock()
}
