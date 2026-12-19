package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"os"
	"sync"
	"time"

	"github.com/weiwenhao/dudu/relay/internal/edge"
	"github.com/weiwenhao/dudu/relay/internal/store"
	"github.com/weiwenhao/dudu/relay/internal/tunnel"
)

// NewLogger builds the logger the configuration asks for. What is logged is counts only, never
// paths, queries, headers, bodies, tokens or addresses (docs/relay.md, "隐私与日志").
func NewLogger(c Config) *slog.Logger {
	opts := &slog.HandlerOptions{Level: c.LogLevel}
	if c.LogFormat == "json" {
		return slog.New(slog.NewJSONHandler(os.Stderr, opts))
	}
	return slog.New(slog.NewTextHandler(os.Stderr, opts))
}

// Server is a running Relay.
type Server struct {
	cfg   Config
	log   *slog.Logger
	st    *store.Store
	reg   *tunnel.Registry
	bans  *edge.Bans
	usage *edge.Usage
	edge  *edge.Handler

	httpSrv   *http.Server
	adminSrv  *http.Server
	ln        net.Listener
	adminLn   net.Listener
	startedAt time.Time
	closeOnce sync.Once
}

type directory struct{ reg *tunnel.Registry }

func (d directory) Lookup(hostID string) (edge.Tunnel, bool) {
	if c := d.reg.Lookup(hostID); c != nil {
		return c, true
	}
	return nil, false
}

// New opens the database, builds every part and binds both listeners. It does not serve yet.
func New(cfg Config, log *slog.Logger) (*Server, error) {
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	st, err := store.Open(cfg.DataDir)
	if err != nil {
		return nil, err
	}
	s := &Server{cfg: cfg, log: log, st: st, startedAt: time.Now()}
	fail := func(err error) (*Server, error) {
		s.close()
		return nil, err
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	// Counters are only ever read for the current month; older ones are history nobody uses.
	_ = st.PruneUsage(ctx, edge.MonthKey(time.Now().AddDate(0, -12, 0)))

	s.usage = edge.NewUsage(st, cfg.Edge.GlobalMonth, cfg.Edge.HostMonth, nil)
	if err := s.usage.Load(ctx); err != nil {
		return fail(fmt.Errorf("loading counters: %w", err))
	}
	s.bans = edge.NewBans(st, nil)
	if _, err := s.bans.Reload(ctx); err != nil {
		return fail(fmt.Errorf("loading bans: %w", err))
	}
	s.reg = tunnel.NewRegistry(cfg.Tunnel, nil, log)
	edgeConfig := edge.Config{
		Domain:         cfg.Domain,
		Mode:           cfg.Mode,
		FullHosts:      cfg.FullHosts,
		TrustedProxies: cfg.TrustedProxies,
		Limits:         cfg.Edge,
	}
	ep, err := tunnel.NewEndpoint(tunnel.EndpointConfig{
		Enrollments:        st,
		LegacyRegistration: cfg.LegacyRegistration,
		Registry:           s.reg,
		Replay:             tunnel.NewReplayCache(cfg.Tunnel.ReplayTTL, cfg.Tunnel.ReplayMax, cfg.Tunnel.Skew),
		Mode:               func(hostID string) string { return string(edgeConfig.ModeForHost(hostID)) },
		Banned:             s.bans.HostBanned,
		Limits:             cfg.Tunnel,
		Log:                log,
	})
	if err != nil {
		return fail(err)
	}
	s.edge = edge.New(edgeConfig, edge.Deps{Tunnels: directory{s.reg}, Endpoint: ep, Bans: s.bans, Usage: s.usage, Log: log})

	s.ln, err = net.Listen("tcp", cfg.Listen)
	if err != nil {
		return fail(fmt.Errorf("listening on %s: %w", cfg.Listen, err))
	}
	// Plain HTTP/1.1 only: nginx terminates TLS (and HTTP/2 towards the phones) in front.
	var protocols http.Protocols
	protocols.SetHTTP1(true)
	s.httpSrv = &http.Server{
		Handler:           s.edge,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       2 * time.Minute,
		MaxHeaderBytes:    64 << 10,
		Protocols:         &protocols,
		ErrorLog:          slog.NewLogLogger(log.Handler(), slog.LevelWarn),
	}
	if cfg.Admin != "" {
		s.adminLn, err = net.Listen("tcp", cfg.Admin)
		if err != nil {
			return fail(fmt.Errorf("listening on %s: %w", cfg.Admin, err))
		}
		if !loopback(s.adminLn.Addr()) {
			log.Warn("the admin listener is not on a loopback address; it has no authentication and must never be public")
		}
		s.adminSrv = &http.Server{Handler: s.adminHandler(), ReadHeaderTimeout: 5 * time.Second}
	}
	return s, nil
}

func loopback(a net.Addr) bool {
	t, ok := a.(*net.TCPAddr)
	if !ok {
		return false
	}
	addr, ok := netip.AddrFromSlice(t.IP)
	return ok && addr.Unmap().IsLoopback()
}

// Addr is where the public listener is bound.
func (s *Server) Addr() string { return s.ln.Addr().String() }

// AdminAddr is where the admin listener is bound ("" when it is off).
func (s *Server) AdminAddr() string {
	if s.adminLn == nil {
		return ""
	}
	return s.adminLn.Addr().String()
}

// Registry is the set of computers online (for tests).
func (s *Server) Registry() *tunnel.Registry { return s.reg }

// Domain is the root domain served.
func (s *Server) Domain() string { return s.cfg.Domain }

func (s *Server) adminHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok\n")) })
	mux.HandleFunc("GET /metrics", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		enc := json.NewEncoder(w)
		enc.SetIndent("", "  ")
		enc.Encode(struct {
			UptimeSeconds int64              `json:"uptime_seconds"`
			Mode          string             `json:"mode"`
			Domain        string             `json:"domain"`
			Computers     tunnel.Stats       `json:"computers"`
			Requests      edge.Stats         `json:"requests"`
			Traffic       edge.UsageSnapshot `json:"traffic"`
		}{
			int64(time.Since(s.startedAt).Seconds()), string(s.cfg.Mode), s.cfg.Domain,
			s.reg.Stats(), s.edge.Stats(), s.usage.Snapshot(),
		})
	})
	return mux
}

// Serve serves until ctx is cancelled (or a listener fails), then stops cleanly: the computers'
// connections are dropped (they reconnect by themselves), requests in flight get a few seconds,
// and the counters are written to the database.
func (s *Server) Serve(ctx context.Context) error {
	go s.edge.Maintain(ctx)
	go s.background(ctx)
	errc := make(chan error, 2)
	go func() { errc <- s.httpSrv.Serve(s.ln) }()
	if s.adminSrv != nil {
		go func() { errc <- s.adminSrv.Serve(s.adminLn) }()
	}
	var serveErr error
	select {
	case <-ctx.Done():
	case err := <-errc:
		if !errors.Is(err, http.ErrServerClosed) {
			serveErr = err
		}
	}
	s.reg.CloseAll("relay stopping")
	sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := s.httpSrv.Shutdown(sctx); err != nil {
		s.httpSrv.Close()
	}
	if s.adminSrv != nil {
		s.adminSrv.Shutdown(sctx)
	}
	s.close()
	return serveErr
}

// background reloads the ban list and the quota overrides (an admin command changes them from
// another process) every 5 seconds and writes the counters every 30.
func (s *Server) background(ctx context.Context) {
	reload := time.NewTicker(5 * time.Second)
	flush := time.NewTicker(30 * time.Second)
	defer reload.Stop()
	defer flush.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-reload.C:
			if hosts, err := s.bans.Reload(ctx); err != nil {
				s.log.Error("reloading bans failed", "err", err)
			} else {
				for _, id := range hosts {
					s.reg.CloseHost(id, "banned")
				}
			}
			if err := s.usage.ReloadQuotas(ctx); err != nil {
				s.log.Error("reloading quotas failed", "err", err)
			}
		case <-flush.C:
			if err := s.usage.Flush(ctx); err != nil {
				s.log.Error("writing counters failed", "err", err)
			}
		}
	}
}

func (s *Server) close() {
	s.closeOnce.Do(s.closeAll)
}

func (s *Server) closeAll() {
	if s.usage != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		if err := s.usage.Flush(ctx); err != nil {
			s.log.Error("writing counters failed", "err", err)
		}
		cancel()
	}
	if s.ln != nil {
		s.ln.Close()
	}
	if s.adminLn != nil {
		s.adminLn.Close()
	}
	if s.st != nil {
		s.st.Close()
	}
}
