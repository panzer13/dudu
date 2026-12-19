package tunnel

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/net/http2"
)

// ErrOffline is what RoundTrip returns when the computer's connection is gone.
var ErrOffline = errors.New("computer offline")

// Why a registration was refused.
var (
	ErrCapacity    = errors.New("too many computers online")
	ErrTooManyLive = errors.New("too many computers online from this address")
	ErrTooManyNew  = errors.New("too many new computers from this address")
)

// Limits are the registration limits and the liveness timing. DefaultLimits is docs/relay.md.
type Limits struct {
	MaxComputers int           // computers online, all together
	MaxPerIP     int           // computers online from one source (IPv6: one /64)
	NewPerHour   int           // computers one source may introduce per hour; one it already registered within the hour is not new
	PingEvery    time.Duration // how often Relay pings a computer
	PingTimeout  time.Duration // how long a ping may go unanswered before the computer is taken to be gone
	Skew         time.Duration // largest difference between the computer's clock and Relay's
	ReplayTTL    time.Duration
	ReplayMax    int
}

// DefaultLimits are the values of docs/relay.md ("协议" and "带宽与额度").
func DefaultLimits() Limits {
	return Limits{
		MaxComputers: 2000,
		MaxPerIP:     5,
		NewPerHour:   10,
		PingEvery:    15 * time.Second,
		PingTimeout:  10 * time.Second,
		Skew:         60 * time.Second,
		ReplayTTL:    10 * time.Minute,
		ReplayMax:    100_000,
	}
}

// Registry knows which computers are online.
type Registry struct {
	lim Limits
	now func() time.Time
	log *slog.Logger

	mu    sync.Mutex
	hosts map[string]*Conn
	live  map[string]int                  // computers online per source
	seen  map[string]map[string]time.Time // per source: computers it registered in the last hour, and when
	adds  int

	accepted, replaced, down                  atomic.Uint64
	rejAuth, rejLimit, rejBanned, rejCapacity atomic.Uint64
	newSourceLimited, newBatchLimited         atomic.Uint64
}

// NewRegistry makes an empty registry.
func NewRegistry(lim Limits, now func() time.Time, log *slog.Logger) *Registry {
	if now == nil {
		now = time.Now
	}
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	return &Registry{lim: lim, now: now, log: log,
		hosts: map[string]*Conn{}, live: map[string]int{}, seen: map[string]map[string]time.Time{}}
}

// Stats are counts for the admin listener.
type Stats struct {
	Computers        int    `json:"computers_online"`
	Accepted         uint64 `json:"registrations_accepted"`
	Replaced         uint64 `json:"registrations_replaced"`
	Disconnected     uint64 `json:"computers_disconnected"`
	RejectedAuth     uint64 `json:"registrations_rejected_auth"`
	RejectedLimit    uint64 `json:"registrations_rejected_limit"`
	RejectedBanned   uint64 `json:"registrations_rejected_banned"`
	RejectedFull     uint64 `json:"registrations_rejected_capacity"`
	NewSourceLimited uint64 `json:"enrollments_limited_by_source"`
	NewBatchLimited  uint64 `json:"enrollments_limited_by_batch"`
	NewSources       int    `json:"enrollment_sources_last_hour"`
	BusiestSource    int    `json:"most_new_keys_from_one_source_last_hour"`
}

// Stats returns the counters.
func (r *Registry) Stats() Stats {
	r.mu.Lock()
	n := len(r.hosts)
	sources, busiest := 0, 0
	cutoff := r.now().Add(-time.Hour)
	for _, keys := range r.seen {
		recent := 0
		for _, at := range keys {
			if at.After(cutoff) {
				recent++
			}
		}
		if recent > 0 {
			sources++
			busiest = max(busiest, recent)
		}
	}
	r.mu.Unlock()
	return Stats{Computers: n, Accepted: r.accepted.Load(), Replaced: r.replaced.Load(), Disconnected: r.down.Load(),
		RejectedAuth: r.rejAuth.Load(), RejectedLimit: r.rejLimit.Load(), RejectedBanned: r.rejBanned.Load(), RejectedFull: r.rejCapacity.Load(),
		NewSourceLimited: r.newSourceLimited.Load(), NewBatchLimited: r.newBatchLimited.Load(), NewSources: sources, BusiestSource: busiest}
}

// Len is the number of computers online.
func (r *Registry) Len() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.hosts)
}

// Lookup returns the computer's connection if it is up.
func (r *Registry) Lookup(hostID string) *Conn {
	r.mu.Lock()
	c := r.hosts[hostID]
	r.mu.Unlock()
	if c != nil && c.usable() {
		return c
	}
	return nil
}

// CloseHost drops a computer's connection (it is banned, say).
func (r *Registry) CloseHost(hostID string, reason string) {
	r.mu.Lock()
	c := r.hosts[hostID]
	r.mu.Unlock()
	if c != nil {
		c.closeWith(reason)
	}
}

// CloseAll drops every connection (Relay is stopping; the computers reconnect on their own).
func (r *Registry) CloseAll(reason string) {
	r.mu.Lock()
	all := make([]*Conn, 0, len(r.hosts))
	for _, c := range r.hosts {
		all = append(all, c)
	}
	r.mu.Unlock()
	for _, c := range all {
		c.closeWith(reason)
	}
}

// Add admits a computer and makes it the connection of its hostId, replacing an older one.
// The limits are checked here, together with the change, so two registrations at once cannot both slip under them.
func (r *Registry) Add(c *Conn) error {
	r.mu.Lock()
	old := r.hosts[c.HostID]
	if old == nil && len(r.hosts) >= r.lim.MaxComputers {
		r.mu.Unlock()
		r.rejCapacity.Add(1)
		return ErrCapacity
	}
	live := r.live[c.IP]
	if old != nil && old.IP == c.IP {
		live-- // it replaces that one
	}
	if live >= r.lim.MaxPerIP {
		r.mu.Unlock()
		r.rejLimit.Add(1)
		return ErrTooManyLive
	}
	if old != nil {
		delete(r.hosts, c.HostID)
		r.decLocked(old.IP)
		old.registered = false
	}
	r.hosts[c.HostID] = c
	r.live[c.IP]++
	c.registered = true
	r.mu.Unlock()
	r.accepted.Add(1)
	if old != nil {
		r.replaced.Add(1)
		old.closeWith("replaced")
	}
	return nil
}

// allowNew applies the per-hour limit on new computers from one source. A computer the
// source registered within the hour is not new: a flaky connection reconnecting must never lock itself out.
func (r *Registry) allowNew(ip, hostID string, now time.Time) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.adds++; r.adds%256 == 0 {
		for k, m := range r.seen {
			expire(m, now)
			if len(m) == 0 {
				delete(r.seen, k)
			}
		}
	}
	m := r.seen[ip]
	if m == nil {
		m = map[string]time.Time{}
	}
	expire(m, now)
	if _, known := m[hostID]; !known && len(m) >= r.lim.NewPerHour {
		if len(m) == 0 {
			delete(r.seen, ip)
		}
		return false
	}
	m[hostID] = now
	r.seen[ip] = m
	return true
}

func expire(m map[string]time.Time, now time.Time) {
	for h, at := range m {
		if now.Sub(at) >= time.Hour {
			delete(m, h)
		}
	}
}

func (r *Registry) decLocked(ip string) {
	if r.live[ip]--; r.live[ip] <= 0 {
		delete(r.live, ip)
	}
}

func (r *Registry) remove(c *Conn) {
	r.mu.Lock()
	if c.registered {
		c.registered = false
		if r.hosts[c.HostID] == c {
			delete(r.hosts, c.HostID)
		}
		r.decLocked(c.IP)
	}
	r.mu.Unlock()
}

// Conn is one computer's connection: the HTTP/2 client Relay runs over the upgraded socket.
type Conn struct {
	HostID string
	IP     string // source key
	Since  time.Time

	reg  *Registry
	done chan struct{}
	cc   atomic.Pointer[http2.ClientConn]

	mu     sync.Mutex
	raw    net.Conn
	closed bool

	registered bool // guarded by reg.mu
}

// NewConn makes a connection that is not yet usable; Add it to the registry, then attach the socket.
func (r *Registry) NewConn(hostID, ip string) *Conn {
	return &Conn{HostID: hostID, IP: ip, Since: r.now(), reg: r, done: make(chan struct{})}
}

// Done is closed when the connection is gone.
func (c *Conn) Done() <-chan struct{} { return c.done }

func (c *Conn) attach(raw net.Conn, cc *http2.ClientConn) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return false
	}
	c.raw = raw
	c.cc.Store(cc)
	return true
}

// Close drops the connection.
func (c *Conn) Close() { c.closeWith("closed") }

func (c *Conn) closeWith(reason string) {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	raw := c.raw
	c.mu.Unlock()
	close(c.done)
	c.reg.remove(c)
	if raw != nil {
		raw.Close()
		c.reg.down.Add(1)
		c.reg.log.Info("computer disconnected", "host", HostLabel(c.HostID), "reason", reason,
			"seconds", int(c.reg.now().Sub(c.Since).Seconds()))
	}
}

func (c *Conn) usable() bool {
	select {
	case <-c.done:
		return false
	default:
	}
	cc := c.cc.Load()
	if cc == nil {
		return false
	}
	st := cc.State()
	return !st.Closed && !st.Closing
}

// RoundTrip sends a request to the computer. ErrOffline means the connection is gone (or going):
// the computer is not there to answer, as opposed to answering badly.
func (c *Conn) RoundTrip(req *http.Request) (*http.Response, error) {
	cc := c.cc.Load()
	if cc == nil || !c.usable() {
		return nil, ErrOffline
	}
	resp, err := cc.RoundTrip(req)
	if err != nil && !c.usable() {
		return nil, ErrOffline
	}
	return resp, err
}

// watch pings the computer and drops it when it stops answering. TCP alone would not tell: a
// computer that lost its network (a router that dropped the connection without a reset) looks
// connected for as long as the kernel keeps trying.
func (c *Conn) watch(every, timeout time.Duration) {
	cc := c.cc.Load()
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-c.done:
			return
		case <-t.C:
		}
		ctx, cancel := context.WithTimeout(context.Background(), timeout)
		err := cc.Ping(ctx)
		cancel()
		if err != nil {
			c.closeWith("no answer to ping")
			return
		}
	}
}
