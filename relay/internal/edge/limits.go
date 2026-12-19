package edge

import (
	"context"
	"errors"
	"sync/atomic"
	"time"

	"golang.org/x/time/rate"
)

// Limits are every number Relay enforces. DefaultLimits is the table in docs/relay.md; the server
// reads overrides from the environment.
type Limits struct {
	// Speed, bits per second. Requests and responses are metered apart (a phone uploading does not slow its downloads).
	GlobalRate int64 // all traffic of the service
	HostRate   int64 // one computer
	PhoneRate  int64 // one phone (a hash of its Bearer token, kept only in memory)
	// Burst, bytes: how much may go at once before the speed limit bites.
	GlobalBurst int
	HostBurst   int
	PhoneBurst  int

	// Volume per calendar month (UTC), both directions together, bytes. Used up: 429 QUOTA.
	GlobalMonth int64
	HostMonth   int64

	HostConcurrent int // requests in flight per computer
	HostTransfers  int // of which large ones (/api/v1/file/...)

	// A source whose forwarded requests the computer answers 401 BanAfter times within BanWindow is banned for BanFor.
	BanAfter  int
	BanWindow time.Duration
	BanFor    time.Duration

	// Requests Relay itself turns away for a bad credential shape, per source address (per second, with a burst).
	ShapeRate  float64
	ShapeBurst int
	// Requests that carry no token (the probe, a video ticket) are forwarded on their shape alone, so one
	// source may only send so many (per second, with a burst): they would otherwise be a free way to hammer a computer's plugin.
	AnonRate  float64
	AnonBurst int
	// Registration attempts per source address (per second, with a burst).
	TunnelRate  float64
	TunnelBurst int

	IdleTimeout time.Duration // a request with no data either way for this long is cut
	MaxBody     int64         // largest request body
	ProbeBody   int64         // largest body of the unauthenticated probe

	// Text mode (see Mode): the caps on /api/v1/request.
	TextRequest  int64
	TextResponse int64
}

// DefaultLimits are the defaults of docs/relay.md ("带宽与额度") for a 3 Mbit/s, 300 GB server.
func DefaultLimits() Limits {
	return Limits{
		GlobalRate:     2_000_000,
		HostRate:       256_000,
		PhoneRate:      256_000,
		GlobalBurst:    256 << 10,
		HostBurst:      1 << 20,
		PhoneBurst:     128 << 10,
		GlobalMonth:    250_000_000_000,
		HostMonth:      5_000_000_000,
		HostConcurrent: 64,
		HostTransfers:  4,
		BanAfter:       20,
		BanWindow:      10 * time.Minute,
		BanFor:         time.Hour,
		ShapeRate:      1,
		ShapeBurst:     30,
		AnonRate:       10,
		AnonBurst:      50,
		TunnelRate:     1,
		TunnelBurst:    30,
		IdleTimeout:    2 * time.Minute,
		MaxBody:        128 << 20,
		ProbeBody:      4 << 10,
		TextRequest:    1 << 20,
		TextResponse:   4 << 20,
	}
}

// chunk is how much is copied between the phone and the computer at a time. Every burst must be
// at least this big, or a single chunk could never be paid for.
const chunk = 32 << 10

func (l *Limits) normalise() {
	for _, b := range []*int{&l.GlobalBurst, &l.HostBurst, &l.PhoneBurst} {
		if *b < chunk {
			*b = chunk
		}
	}
}

// pair is the two limiters of one scope: up is phone to computer (request bodies), down the other way.
type pair struct {
	up, down *rate.Limiter
}

func newPair(bitsPerSecond int64, burst int) *pair {
	limit := rate.Limit(float64(bitsPerSecond) / 8)
	if bitsPerSecond <= 0 {
		limit = rate.Inf
	}
	return &pair{up: rate.NewLimiter(limit, burst), down: rate.NewLimiter(limit, burst)}
}

var (
	errBurst = errors.New("chunk larger than the burst")
)

// wait pays for n bytes at every limiter at once and sleeps for the longest of the delays, so the
// slowest scope sets the speed instead of the delays adding up. A cancelled wait gives the tokens back.
func wait(ctx context.Context, n int, limiters ...*rate.Limiter) error {
	now := time.Now()
	var held [4]*rate.Reservation
	reserved := held[:0]
	var delay time.Duration
	for _, l := range limiters {
		if l == nil {
			continue
		}
		r := l.ReserveN(now, n)
		if !r.OK() {
			for _, x := range reserved {
				x.CancelAt(now)
			}
			return errBurst
		}
		reserved = append(reserved, r)
		if d := r.DelayFrom(now); d > delay {
			delay = d
		}
	}
	if delay <= 0 {
		return nil
	}
	t := time.NewTimer(delay)
	defer t.Stop()
	select {
	case <-t.C:
		return nil
	case <-ctx.Done():
		for _, x := range reserved {
			x.CancelAt(now)
		}
		return ctx.Err()
	}
}

// hostState is what Relay remembers about a computer that is (or was just) online.
type hostState struct {
	pair      *pair
	inflight  atomic.Int64
	transfers atomic.Int64
}

func (s *hostState) acquire(large bool, maxInflight, maxTransfers int) bool {
	if s.inflight.Add(1) > int64(maxInflight) {
		s.inflight.Add(-1)
		return false
	}
	if large && s.transfers.Add(1) > int64(maxTransfers) {
		s.transfers.Add(-1)
		s.inflight.Add(-1)
		return false
	}
	return true
}

func (s *hostState) release(large bool) {
	if large {
		s.transfers.Add(-1)
	}
	s.inflight.Add(-1)
}

// idleTimer cuts a request that has had no data in either direction for a while.
type idleTimer struct {
	t     *time.Timer
	d     time.Duration
	fired atomic.Bool
}

func newIdleTimer(d time.Duration, onIdle func()) *idleTimer {
	it := &idleTimer{d: d}
	it.t = time.AfterFunc(d, func() {
		it.fired.Store(true)
		onIdle()
	})
	return it
}

func (i *idleTimer) touch() { i.t.Reset(i.d) }
func (i *idleTimer) stop()  { i.t.Stop() }
