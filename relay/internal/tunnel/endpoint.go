package tunnel

import (
	"bufio"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/weiwenhao/dudu/relay/internal/store"
	"golang.org/x/net/http2"
)

// EndpointConfig is what the registration endpoint works with.
type EndpointConfig struct {
	Enrollments        *store.Store
	LegacyRegistration bool
	Registry           *Registry
	Replay             *ReplayCache
	// Mode is told to the computer in the 101 after its identity is verified.
	Mode func(hostID string) string
	// Banned says whether a computer may not register.
	Banned func(hostID string) bool
	Now    func() time.Time
	Limits Limits
	Log    *slog.Logger
}

// Endpoint handles POST /v1/tunnel.
type Endpoint struct {
	challengeKey [32]byte
	cfg          EndpointConfig
	h2           *http2.Transport
}

// NewEndpoint makes the endpoint.
func NewEndpoint(cfg EndpointConfig) (*Endpoint, error) {
	if cfg.Enrollments == nil {
		return nil, errors.New("missing enrollment store")
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.Log == nil {
		cfg.Log = slog.New(slog.DiscardHandler)
	}
	if cfg.Banned == nil {
		cfg.Banned = func(string) bool { return false }
	}
	// The h2 transport is only a way to get HTTP/2 client code that runs on a connection we hand it
	// (NewClientConn); it dials nothing. Its buffers matter though: a computer may send faster than a
	// phone reads, and everything it sends ahead sits in Relay's memory. 256 KiB a stream is far
	// more than the speed limits can use at any real round-trip time.
	t1 := &http.Transport{
		DisableCompression:     true, // bodies pass through exactly as they are
		MaxResponseHeaderBytes: 64 << 10,
		HTTP2: &http.HTTP2Config{
			MaxReceiveBufferPerStream:     256 << 10,
			MaxReceiveBufferPerConnection: 8 << 20,
		},
	}
	t2, err := http2.ConfigureTransports(t1)
	if err != nil {
		return nil, err
	}
	ep := &Endpoint{cfg: cfg, h2: t2}
	rand.Read(ep.challengeKey[:])
	return ep, nil
}

type errorBody struct {
	OK    bool `json:"ok"`
	Error struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

func reject(w http.ResponseWriter, status int, code, message string, retryAfter int) {
	var b errorBody
	b.Error.Code, b.Error.Message = code, message
	body, _ := json.Marshal(b)
	h := w.Header()
	h.Set("Content-Type", "application/json; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Length", strconv.Itoa(len(body)))
	h.Set("Connection", "close")
	if retryAfter > 0 {
		h.Set("Retry-After", strconv.Itoa(retryAfter))
	}
	w.WriteHeader(status)
	w.Write(body)
}

func hasToken(values []string, token string) bool {
	for _, v := range values {
		for _, part := range strings.Split(v, ",") {
			if strings.EqualFold(strings.TrimSpace(part), token) {
				return true
			}
		}
	}
	return false
}

// trackedConn is the upgraded socket as the HTTP/2 client sees it. Whatever the HTTP/1 parser had
// already buffered is read first, and the first read error (the computer hung up) takes the
// computer out of the registry at once instead of waiting for the next ping.
type trackedConn struct {
	net.Conn
	br    *bufio.Reader
	onErr func()
}

func (t *trackedConn) Read(p []byte) (int, error) {
	var (
		n   int
		err error
	)
	if t.br != nil && t.br.Buffered() > 0 {
		n, err = t.br.Read(p)
	} else {
		t.br = nil
		n, err = t.Conn.Read(p)
	}
	if err != nil {
		t.onErr()
	}
	return n, err
}

// ServeTunnel checks a registration and, if it is good, answers 101 and turns the connection around.
// ip is the source key (see edge.IPKey).
func (e *Endpoint) ServeTunnel(w http.ResponseWriter, r *http.Request, ip string) {
	reg := e.cfg.Registry
	now := e.cfg.Now()

	if !hasToken(r.Header.Values("Connection"), "upgrade") || !strings.EqualFold(r.Header.Get("Upgrade"), UpgradeToken) {
		reject(w, http.StatusBadRequest, "BAD_REQUEST", "Not an upgrade request.", 0)
		return
	}
	rc := http.NewResponseController(w)
	if r.ContentLength != 0 {
		// An upgrade request has no body. A client that sends the empty chunked terminator
		// anyway is let through; anything else is not.
		_ = rc.SetReadDeadline(now.Add(3 * time.Second))
		n, err := io.Copy(io.Discard, io.LimitReader(r.Body, 4097))
		_ = rc.SetReadDeadline(time.Time{})
		if err != nil || n > 4096 || r.ContentLength > 0 {
			reject(w, http.StatusBadRequest, "BAD_REQUEST", "An upgrade request has no body.", 0)
			return
		}
	}

	// Who is it, and is it fresh. Every failure is the same answer: nothing says which check failed.
	authFail := func() {
		reg.rejAuth.Add(1)
		reject(w, http.StatusUnauthorized, "RELAY_AUTH", "Authorization failed.", 0)
	}
	h := r.Header["Authorization"]
	if len(h) != 1 {
		authFail()
		return
	}
	auth, err := ParseAuthorization(h[0])
	if err != nil || !auth.Verify() {
		authFail()
		return
	}
	skew := e.cfg.Limits.Skew
	if d := now.Sub(time.Unix(auth.TS, 0)); d > skew || d < -skew {
		authFail()
		return
	}
	hostID := HostID(auth.Pub)
	if err := e.cfg.Replay.Add(string(auth.Pub)+auth.ID, now); err != nil {
		if errors.Is(err, errReplayFull) {
			reject(w, http.StatusServiceUnavailable, "CAPACITY", "Try again later.", 30)
			return
		}
		authFail()
		return
	}
	if e.cfg.Banned(hostID) {
		reg.rejBanned.Add(1)
		reject(w, http.StatusForbidden, "BANNED", "Not allowed.", 3600)
		return
	}

	if !e.checkEnrollment(w, r, auth, hostID, ip, now) {
		return
	}

	// Admit. From here the computer holds the name, and the old connection under it is dropped.
	c := reg.NewConn(hostID, ip)
	if err := reg.Add(c); err != nil {
		switch {
		case errors.Is(err, ErrCapacity):
			reject(w, http.StatusServiceUnavailable, "CAPACITY", "Too many computers online.", 60)
		default:
			reject(w, http.StatusTooManyRequests, "RATE_LIMITED", "Too many computers from this address.", 60)
		}
		return
	}

	conn, rw, err := rc.Hijack()
	if err != nil {
		c.closeWith("hijack failed")
		return
	}
	// The computer is made usable before it is told so: the HTTP/2 client starts on the socket now,
	// but what it writes (its preface, and any request Relay sends at once) is held back until the
	// 101 has gone out. So "101" always means "Relay can send you a request".
	gate := &gatedConn{Conn: conn}
	tc := &trackedConn{Conn: gate, br: rw.Reader, onErr: func() { c.closeWith("closed by the computer") }}
	cc, err := e.h2.NewClientConn(tc)
	if err != nil {
		conn.Close()
		c.closeWith("http2 setup failed")
		return
	}
	if !c.attach(conn, cc) { // replaced or dropped meanwhile
		conn.Close()
		return
	}
	_ = conn.SetWriteDeadline(now.Add(10 * time.Second))
	_, err = fmt.Fprintf(conn, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: %s\r\nConnection: Upgrade\r\nX-Dudu-Relay-Host: %s\r\nX-Dudu-Relay-Mode: %s\r\n\r\n",
		UpgradeToken, hostID, e.cfg.Mode(hostID))
	if err == nil {
		err = gate.release()
	}
	if err != nil {
		c.closeWith("101 not written")
		return
	}
	_ = conn.SetWriteDeadline(time.Time{})
	e.cfg.Log.Info("computer connected", "host", HostLabel(hostID))
	go c.watch(e.cfg.Limits.PingEvery, e.cfg.Limits.PingTimeout)
}

// gatedConn holds writes back until release, so that the HTTP/2 preface cannot overtake the 101.
type gatedConn struct {
	net.Conn
	mu   sync.Mutex
	open bool
	buf  []byte
}

func (g *gatedConn) Write(p []byte) (int, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if !g.open {
		g.buf = append(g.buf, p...)
		return len(p), nil
	}
	return g.Conn.Write(p)
}

func (g *gatedConn) release() error {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.open = true
	if len(g.buf) == 0 {
		return nil
	}
	_, err := g.Conn.Write(g.buf)
	g.buf = nil
	return err
}
