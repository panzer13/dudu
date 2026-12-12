// Package edge is the public face of Relay: it routes a request to the computer its Host names,
// lets through only the paths and credential shapes Dudu uses, applies the limits, quotas and
// bans, and forwards what is left over the computer's tunnel.
package edge

import (
	"context"
	"log/slog"
	"net/http"
	"net/netip"
	"strings"
	"sync/atomic"
	"time"

	"golang.org/x/time/rate"

	"github.com/weiwenhao/dudu/relay/internal/tunnel"
)

// Mode is what Relay carries.
type Mode string

const (
	// ModeText carries text only: no pictures, video or files, no DSH web pages, and a size cap on RPC.
	ModeText Mode = "text"
	// ModeFull lifts those limits (for a Relay someone runs for themselves).
	ModeFull Mode = "full"
)

// Tunnel is a connection to one computer, over which Relay is the HTTP/2 client.
type Tunnel interface {
	RoundTrip(*http.Request) (*http.Response, error)
}

// Tunnels finds the computer behind a hostId. It must not return a connection that is known to be down.
type Tunnels interface {
	Lookup(hostID string) (Tunnel, bool)
}

// TunnelEndpoint accepts a computer's registration (POST /v1/tunnel). ipKey is the source, see IPKey.
type TunnelEndpoint interface {
	ServeTunnel(w http.ResponseWriter, r *http.Request, ipKey string)
}

// Config is what the handler needs to know about the deployment.
type Config struct {
	Domain         string // root domain; computers are <hostId>.<Domain>
	Mode           Mode
	FullHosts     map[string]struct{} // host IDs from the configured exact hostname allowlist
	TrustedProxies []netip.Prefix
	Limits         Limits
}

// ModeForHost is shared by the edge and the tunnel registration.
func (c Config) ModeForHost(hostID string) Mode {
	if _, ok := c.FullHosts[hostID]; ok {
		return ModeFull
	}
	if c.Mode == ModeFull {
		return ModeFull
	}
	return ModeText
}

// Deps are the parts the handler works with.
type Deps struct {
	Tunnels  Tunnels
	Endpoint TunnelEndpoint
	Bans     *Bans
	Usage    *Usage
	Log      *slog.Logger
	Now      func() time.Time
}

// Handler serves every request that reaches Relay.
type Handler struct {
	cfg  Config
	deps Deps
	log  *slog.Logger
	now  func() time.Time

	global   *pair
	hosts    *table[string, *hostState]
	phones   *table[[32]byte, *pair]
	shape    *table[string, *rate.Limiter]
	anon     *table[string, *rate.Limiter]
	tunnelIP *table[string, *rate.Limiter]
	fail401  *table[string, *window]

	stats stats
}

type stats struct {
	requests       atomic.Uint64
	s2xx, s3xx     atomic.Uint64
	s4xx, s5xx     atomic.Uint64
	bytesIn        atomic.Uint64 // phone to computer
	bytesOut       atomic.Uint64 // computer to phone
	active         atomic.Int64
	offline        atomic.Uint64
	quota          atomic.Uint64
	textOnly       atomic.Uint64
	shapeRejected  atomic.Uint64
	rateLimited    atomic.Uint64
	banned         atomic.Uint64
	busy           atomic.Uint64
	computer401    atomic.Uint64
	autoBans       atomic.Uint64
	cancelled      atomic.Uint64
	cutIdle        atomic.Uint64
	cutQuota       atomic.Uint64
	cutTooLarge    atomic.Uint64
	badResponse    atomic.Uint64
	registrationIP atomic.Uint64
}

// Stats is a copy of the counters, for the admin listener. Counts only; nothing about any request.
type Stats struct {
	Requests       uint64 `json:"requests"`
	Status2xx      uint64 `json:"status_2xx"`
	Status3xx      uint64 `json:"status_3xx"`
	Status4xx      uint64 `json:"status_4xx"`
	Status5xx      uint64 `json:"status_5xx"`
	BytesToHost    uint64 `json:"bytes_to_computers"`
	BytesToPhone   uint64 `json:"bytes_to_phones"`
	Active         int64  `json:"requests_active"`
	HostOffline    uint64 `json:"host_offline"`
	QuotaRefused   uint64 `json:"quota_refused"`
	TextOnly       uint64 `json:"text_only_refused"`
	ShapeRejected  uint64 `json:"shape_rejected"`
	RateLimited    uint64 `json:"rate_limited"`
	BannedRefused  uint64 `json:"banned_refused"`
	BusyRefused    uint64 `json:"busy_refused"`
	Computer401    uint64 `json:"computer_401"`
	AutoBans       uint64 `json:"auto_bans"`
	Cancelled      uint64 `json:"cancelled_by_phone"`
	CutIdle        uint64 `json:"cut_idle"`
	CutQuota       uint64 `json:"cut_quota"`
	CutTooLarge    uint64 `json:"cut_too_large"`
	BadResponse    uint64 `json:"bad_response"`
	TrackedHosts   int    `json:"tracked_computers"`
	TrackedPhones  int    `json:"tracked_phones"`
	BannedHosts    int    `json:"banned_computers"`
	BannedSources  int    `json:"banned_sources"`
	Mode           string `json:"mode"`
	RegistrationIP uint64 `json:"registration_refused_ip"`
}

// New builds the handler.
func New(cfg Config, d Deps) *Handler {
	cfg.Limits.normalise()
	cfg.Domain = strings.ToLower(strings.TrimSuffix(cfg.Domain, "."))
	if d.Now == nil {
		d.Now = time.Now
	}
	if d.Log == nil {
		d.Log = slog.New(slog.DiscardHandler)
	}
	if d.Bans == nil {
		d.Bans = NewBans(nil, d.Now)
	}
	if d.Usage == nil {
		d.Usage = NewUsage(nil, cfg.Limits.GlobalMonth, cfg.Limits.HostMonth, d.Now)
	}
	l := cfg.Limits
	h := &Handler{cfg: cfg, deps: d, log: d.Log, now: d.Now}
	h.global = newPair(l.GlobalRate, l.GlobalBurst)
	h.hosts = newTable[string, *hostState](20_000, func() *hostState { return &hostState{pair: newPair(l.HostRate, l.HostBurst)} })
	h.phones = newTable[[32]byte, *pair](50_000, func() *pair { return newPair(l.PhoneRate, l.PhoneBurst) })
	h.shape = newTable[string, *rate.Limiter](100_000, func() *rate.Limiter { return rate.NewLimiter(rate.Limit(l.ShapeRate), l.ShapeBurst) })
	h.anon = newTable[string, *rate.Limiter](100_000, func() *rate.Limiter { return rate.NewLimiter(rate.Limit(l.AnonRate), l.AnonBurst) })
	h.tunnelIP = newTable[string, *rate.Limiter](100_000, func() *rate.Limiter { return rate.NewLimiter(rate.Limit(l.TunnelRate), l.TunnelBurst) })
	h.fail401 = newTable[string, *window](100_000, func() *window { return &window{} })
	return h
}

// Maintain forgets idle per-key state once a minute, until ctx ends.
func (h *Handler) Maintain(ctx context.Context) {
	t := time.NewTicker(time.Minute)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			now := h.now()
			h.hosts.sweep(now, 30*time.Minute, func(s *hostState) bool { return s.inflight.Load() > 0 })
			h.phones.sweep(now, 10*time.Minute, nil)
			h.shape.sweep(now, 10*time.Minute, nil)
			h.anon.sweep(now, 10*time.Minute, nil)
			h.tunnelIP.sweep(now, 10*time.Minute, nil)
			h.fail401.sweep(now, 2*h.cfg.Limits.BanWindow, nil)
		}
	}
}

// Stats returns the counters.
func (h *Handler) Stats() Stats {
	bh, bi := h.deps.Bans.Counts()
	s := &h.stats
	return Stats{
		Requests: s.requests.Load(), Status2xx: s.s2xx.Load(), Status3xx: s.s3xx.Load(), Status4xx: s.s4xx.Load(), Status5xx: s.s5xx.Load(),
		BytesToHost: s.bytesIn.Load(), BytesToPhone: s.bytesOut.Load(), Active: s.active.Load(),
		HostOffline: s.offline.Load(), QuotaRefused: s.quota.Load(), TextOnly: s.textOnly.Load(),
		ShapeRejected: s.shapeRejected.Load(), RateLimited: s.rateLimited.Load(), BannedRefused: s.banned.Load(), BusyRefused: s.busy.Load(),
		Computer401: s.computer401.Load(), AutoBans: s.autoBans.Load(), Cancelled: s.cancelled.Load(), CutIdle: s.cutIdle.Load(),
		CutQuota: s.cutQuota.Load(), CutTooLarge: s.cutTooLarge.Load(), BadResponse: s.badResponse.Load(),
		TrackedHosts: h.hosts.len(), TrackedPhones: h.phones.len(), BannedHosts: bh, BannedSources: bi, Mode: string(h.cfg.Mode),
		RegistrationIP: s.registrationIP.Load(),
	}
}

func stripPort(host string) string {
	if strings.HasPrefix(host, "[") {
		if i := strings.LastIndexByte(host, ']'); i > 0 {
			return host[1:i]
		}
		return host
	}
	if strings.Count(host, ":") == 1 {
		return host[:strings.IndexByte(host, ':')]
	}
	return host
}

// route reads the Host. A <hostId>.<domain> is a computer; the domain itself, and any name that is
// not one of its subdomains (an address used directly, a health check), is the root, which has two
// routes only. A subdomain that cannot be a hostId is not found.
func (h *Handler) route(rawHost string) (hostID string, root, ok bool) {
	host := strings.ToLower(strings.TrimSuffix(stripPort(rawHost), "."))
	if host == h.cfg.Domain {
		return "", true, true
	}
	if label, found := strings.CutSuffix(host, "."+h.cfg.Domain); found {
		if tunnel.ValidHostID(label) {
			return label, false, true
		}
		return "", false, false
	}
	return "", true, true
}

// ServeHTTP implements http.Handler.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	hostID, root, ok := h.route(r.Host)
	switch {
	case !ok:
		writeError(w, r, http.StatusNotFound, CodeNotFound, "Not found.", 0)
	case root:
		h.serveRoot(w, r)
	default:
		h.serveComputer(w, r, hostID)
	}
}

func (h *Handler) serveRoot(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/healthz":
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			writeError(w, r, http.StatusMethodNotAllowed, CodeMethod, "Method not allowed.", 0)
			return
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		if r.Method == http.MethodGet {
			w.Write([]byte("ok\n"))
		}
	case "/v1/tunnel":
		if r.Method != http.MethodPost {
			writeError(w, r, http.StatusMethodNotAllowed, CodeMethod, "Method not allowed.", 0)
			return
		}
		cl := ClientOf(r, h.cfg.TrustedProxies)
		if h.deps.Bans.IPBanned(cl.Key) {
			h.stats.registrationIP.Add(1)
			writeError(w, r, http.StatusForbidden, CodeBanned, "Not allowed.", 3600)
			return
		}
		if !h.tunnelIP.get(cl.Key, h.now()).Allow() {
			h.stats.registrationIP.Add(1)
			writeError(w, r, http.StatusTooManyRequests, CodeRateLimited, "Too many attempts.", 5)
			return
		}
		if h.deps.Endpoint == nil {
			writeError(w, r, http.StatusServiceUnavailable, CodeUpstream, "Registration is not available.", 30)
			return
		}
		h.deps.Endpoint.ServeTunnel(w, r, cl.Key)
	default:
		writeError(w, r, http.StatusNotFound, CodeNotFound, "Not found.", 0)
	}
}
