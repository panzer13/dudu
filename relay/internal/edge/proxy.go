package edge

import (
	"context"
	"crypto/sha256"
	"errors"
	"io"
	"math"
	"mime"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/time/rate"

	"github.com/weiwenhao/dudu/relay/internal/tunnel"
)

var (
	errTooLarge   = errors.New("request body too large")
	errQuota      = errors.New("monthly quota used up")
	errBodyClosed = errors.New("request body closed")
)

var bufPool = sync.Pool{New: func() any {
	b := make([]byte, chunk)
	return &b
}}

// respWriter remembers what was answered, for the log line and the counters.
type respWriter struct {
	http.ResponseWriter
	status int
	rpc    string // the call the computer says it answered (X-Dudu-Rpc), checked, for the log line only
}

// rpcShape is the shape of the name of a call of the app's own API (session.list, board.list). The computer names the call it answers in X-Dudu-Rpc so that the log can say what the bytes were
// for; only a name of this shape is taken, so nothing else can ride in the log, and the header is not passed on to the phone.
var rpcShape = regexp.MustCompile(`^[a-z][a-z0-9._-]{0,47}$`)

func (w *respWriter) WriteHeader(code int) {
	if w.status == 0 {
		w.status = code
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *respWriter) Write(p []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.ResponseWriter.Write(p)
}

func (w *respWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// flow is the state shared by the two directions of one forwarded request.
type flow struct {
	rc      *http.ResponseController
	ctx     context.Context
	idle    *idleTimer
	idleFor time.Duration
	meter   *Meter
	up      []*rate.Limiter // phone to computer
	down    []*rate.Limiter // computer to phone

	in, out  atomic.Int64
	tooLarge atomic.Bool
	quotaHit atomic.Bool
	writeSet atomic.Int64
}

// armWrite gives the phone one idle period to take what is written to it.
func (f *flow) armWrite() {
	now := time.Now()
	if now.UnixNano()-f.writeSet.Load() < int64(f.idleFor/4) {
		return
	}
	f.writeSet.Store(now.UnixNano())
	_ = f.rc.SetWriteDeadline(now.Add(f.idleFor))
}

// bodyReader is the phone's request body on its way to the computer: capped, slowed down to the
// limits, counted, and watched for idleness.
//
// The HTTP/2 transport reads it from a goroutine of its own, which can outlive the handler, and the
// connection belongs to the next request as soon as the handler returns. So the connection (the read
// deadline) is only ever touched under mu and only until shutdown, which the handler calls last.
// A read that is still waiting for the phone then ends by itself: its deadline was armed an idle
// period ahead, and the server closes the body (which makes the read fail) when it is done with it.
// A deadline is never forced into the past to wake a read: if the server is already watching the
// connection for the phone hanging up (it does once the body has been read to its end), the
// resulting error would cancel the connection's context, and with it every later request on it.
type bodyReader struct {
	f     *flow
	src   io.Reader
	limit int64
	read  int64

	mu     sync.Mutex // guards closed, over, armed and every use of the connection
	closed bool
	over   error // the end of the body (io.EOF or a failure), once reached: no later Read touches the connection
	armed  int64
}

func (b *bodyReader) Read(p []byte) (int, error) {
	if len(p) > chunk {
		p = p[:chunk]
	}
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return 0, errBodyClosed
	}
	if b.over != nil {
		b.mu.Unlock()
		return 0, b.over
	}
	b.arm()
	b.mu.Unlock()

	n, err := b.src.Read(p) // may wait for the phone
	if n > 0 {
		b.read += int64(n)
		if b.read > b.limit {
			b.f.tooLarge.Store(true)
			return 0, errTooLarge
		}
		b.f.idle.touch()
		if werr := wait(b.f.ctx, n, b.f.up...); werr != nil {
			return 0, werr
		}
		if !b.f.meter.Add(n) {
			b.f.quotaHit.Store(true)
			return 0, errQuota
		}
		b.f.in.Add(int64(n))
	}
	if err != nil {
		// The body is over. A deadline left standing would reach the server's own watch on the connection.
		b.mu.Lock()
		b.over = err
		if !b.closed {
			b.armed = 0
			_ = b.f.rc.SetReadDeadline(time.Time{})
		}
		b.mu.Unlock()
	}
	return n, err
}

// arm gives the phone one idle period to send what is next. Called with mu held.
func (b *bodyReader) arm() {
	now := time.Now()
	if now.UnixNano()-b.armed < int64(b.f.idleFor/4) {
		return
	}
	b.armed = now.UnixNano()
	_ = b.f.rc.SetReadDeadline(now.Add(b.f.idleFor))
}

// Close is the transport's. It ends nothing: the body belongs to the server, and shutdown is the handler's.
func (b *bodyReader) Close() error { return nil }

// shutdown ends the reader's use of the connection. Called as the handler returns.
func (b *bodyReader) shutdown() {
	b.mu.Lock()
	b.closed = true
	b.mu.Unlock()
}

// responseAllowed is the check made on what the computer answers on the paths that need no
// credential: the probe answers JSON, a video ticket answers video or pictures (or one of the
// plugin's own JSON refusals). Whatever else a computer sends there is not Dudu, and these are
// the paths a stranger can open with nothing in hand, so it is not passed on.
func responseAllowed(rt route, status int, h http.Header) bool {
	mt, _, err := mime.ParseMediaType(h.Get("Content-Type"))
	if err != nil {
		mt = ""
	}
	switch rt.class {
	case classProbe:
		return mt == "application/json"
	case classTicket:
		if (strings.HasPrefix(mt, "video/") || strings.HasPrefix(mt, "image/")) && mt != "image/svg+xml" {
			return true
		}
		return status >= 400 && mt == "application/json"
	}
	return true
}

func (h *Handler) finish(hostID, label string, rw *respWriter, f *flow, started time.Time) {
	status := rw.status
	if status == 0 {
		status = 499 // the phone went away before anything was answered
	}
	s := &h.stats
	s.requests.Add(1)
	switch {
	case status < 300:
		s.s2xx.Add(1)
	case status < 400:
		s.s3xx.Add(1)
	case status < 500:
		s.s4xx.Add(1)
	default:
		s.s5xx.Add(1)
	}
	in, out := f.in.Load(), f.out.Load()
	s.bytesIn.Add(uint64(in))
	s.bytesOut.Add(uint64(out))
	// Counts only, and the name of the call when the computer says it (`rpc`, of a fixed shape): never a path, a query, any other header, a body, a token or an address.
	attrs := []any{"host", tunnel.HostLabel(hostID), "class", label}
	if rw.rpc != "" {
		attrs = append(attrs, "rpc", rw.rpc)
	}
	attrs = append(attrs, "status", status, "in", in, "out", out, "ms", time.Since(started).Milliseconds())
	h.log.Info("request", attrs...)
}

// note401 counts a forwarded request the computer refused for its credential, and bans the source
// that does it too often: that is what guessing a token looks like.
func (h *Handler) note401(cl Client) {
	l := h.cfg.Limits
	h.stats.computer401.Add(1)
	w := h.fail401.get(cl.Key, h.now())
	if w.hit(h.now(), l.BanWindow) < l.BanAfter {
		return
	}
	w.reset()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := h.deps.Bans.BanIP(ctx, cl.Key, l.BanFor, "401 from computer"); err != nil {
		h.log.Error("ban not saved", "err", err)
	}
	h.stats.autoBans.Add(1)
	h.log.Warn("source banned", "for", l.BanFor.String())
}

func (h *Handler) serveComputer(w http.ResponseWriter, r *http.Request, hostID string) {
	started := h.now()
	rw := &respWriter{ResponseWriter: w}
	f := &flow{}
	label := "-"
	h.stats.active.Add(1)
	defer func() {
		h.stats.active.Add(-1)
		h.finish(hostID, label, rw, f, started)
	}()
	l := h.cfg.Limits

	cl := ClientOf(r, h.cfg.TrustedProxies)
	if h.deps.Bans.IPBanned(cl.Key) {
		h.stats.banned.Add(1)
		writeError(rw, r, http.StatusForbidden, CodeBanned, "Not allowed.", 3600)
		return
	}

	// 1. Which path. Anything outside Dudu's three prefixes is not found, whoever asks.
	rt, ok := classify(r.RequestURI)
	if !ok {
		writeError(rw, r, http.StatusNotFound, CodeNotFound, "Not found.", 0)
		return
	}
	label = rt.class.String()
	if !methodAllowed(r.Method) ||
		(rt.class == classProbe && r.Method != http.MethodPost) ||
		(rt.class == classTicket && r.Method != http.MethodGet && r.Method != http.MethodHead) {
		writeError(rw, r, http.StatusMethodNotAllowed, CodeMethod, "Method not allowed.", 0)
		return
	}

	// 2. The shape of the credential. Only the shape: whether it is a real one is the plugin's to
	// say. A request that cannot be Dudu's never reaches a computer.
	var phone [32]byte
	havePhone, shapeOK := false, true
	switch rt.class {
	case classProbe:
	case classTicket:
		shapeOK = isToken(rt.ticket)
	case classUI:
		_, shapeOK = uiCookie(r.Header)
	default:
		var token string
		if token, shapeOK = bearerToken(r.Header); shapeOK {
			phone, havePhone = sha256.Sum256([]byte(token)), true
		}
	}
	if !shapeOK {
		h.stats.shapeRejected.Add(1)
		if !h.shape.get(cl.Key, started).Allow() {
			h.stats.rateLimited.Add(1)
			writeError(rw, r, http.StatusTooManyRequests, CodeRateLimited, "Too many requests.", 5)
			return
		}
		writeError(rw, r, http.StatusUnauthorized, CodeAuth, "Missing or malformed credential.", 0)
		return
	}

	// A request with no token is forwarded on its shape alone; a source may not send them at wire speed.
	if rt.class == classProbe || rt.class == classTicket {
		if !h.anon.get(cl.Key, started).Allow() {
			h.stats.rateLimited.Add(1)
			writeError(rw, r, http.StatusTooManyRequests, CodeRateLimited, "Too many requests.", 1)
			return
		}
	}

	// 3. Text-only tunnels exclude file endpoints and DSH pages.
	mode := h.cfg.ModeForHost(hostID)
	if mode != ModeFull && (rt.class == classOpen || rt.class == classUI || rt.file) {
		h.stats.textOnly.Add(1)
		writeError(rw, r, http.StatusForbidden, CodeTextOnly, "This relay carries text only.", 0)
		return
	}

	// 4. The computer. Unknown and offline look the same.
	tun, ok := h.deps.Tunnels.Lookup(hostID)
	if !ok {
		h.stats.offline.Add(1)
		writeError(rw, r, http.StatusServiceUnavailable, CodeHostOffline, "The computer is offline.", 5)
		return
	}

	// 5. Quota and concurrency.
	hs := h.hosts.get(hostID, started)
	meter := h.deps.Usage.Meter(hostID)
	_, allowlisted := h.cfg.FullHosts[hostID]
	meter.unlimited = allowlisted
	if meter.Exhausted() {
		h.stats.quota.Add(1)
		writeError(rw, r, http.StatusTooManyRequests, CodeQuota, "The monthly traffic quota is used up.", 3600)
		return
	}
	if !hs.acquire(rt.file, l.HostConcurrent, l.HostTransfers) {
		h.stats.busy.Add(1)
		writeError(rw, r, http.StatusTooManyRequests, CodeBusy, "Too many requests at once.", 1)
		return
	}
	defer hs.release(rt.file)

	bodyMax := l.MaxBody
	capResponse := false
	switch {
	case rt.class == classProbe:
		bodyMax = l.ProbeBody
	case allowlisted:
		bodyMax = math.MaxInt64
	case rt.rpc && mode == ModeText:
		bodyMax, capResponse = l.TextRequest, true
	}
	if r.ContentLength > bodyMax {
		writeError(rw, r, http.StatusRequestEntityTooLarge, CodeTooLarge, "Request body too large.", 0)
		return
	}

	// 6. Forward.
	ctx, cancel := context.WithCancel(r.Context())
	f.ctx = ctx
	f.rc = http.NewResponseController(rw)
	f.idleFor = l.IdleTimeout
	f.meter = meter
	f.idle = newIdleTimer(l.IdleTimeout, cancel)
	if !allowlisted {
		f.up = []*rate.Limiter{h.global.up, hs.pair.up}
		f.down = []*rate.Limiter{h.global.down, hs.pair.down}
		if havePhone { // a request without a Bearer token (a page, a video ticket) counts against the computer only
			p := h.phones.get(phone, started)
			f.up, f.down = append(f.up, p.up), append(f.down, p.down)
		}
	}
	_ = f.rc.EnableFullDuplex() // a computer may answer while the phone is still uploading

	out := &http.Request{
		Method:        r.Method,
		URL:           &url.URL{Scheme: "https", Host: r.Host, Path: r.URL.Path, RawPath: r.URL.RawPath, RawQuery: r.URL.RawQuery},
		Host:          r.Host,
		Header:        requestHeaders(r.Header),
		ContentLength: r.ContentLength,
		Body:          http.NoBody,
	}
	var body *bodyReader
	if r.ContentLength != 0 {
		body = &bodyReader{f: f, src: r.Body, limit: bodyMax}
		out.Body = body
	}
	var resp *http.Response
	defer func() {
		// Cancel before closing the answer: closing it waits for the HTTP/2 stream to finish with the
		// request body, which may be stuck waiting for a phone that stopped uploading after the
		// computer had already answered. Cancelled, it lets go at once.
		cancel()
		if resp != nil {
			resp.Body.Close()
		}
		f.idle.stop()
		if body != nil {
			body.shutdown()
		}
		_ = f.rc.SetWriteDeadline(time.Time{})
	}()
	out = out.WithContext(ctx)

	resp, err := tun.RoundTrip(out)
	if err != nil {
		h.failRoundTrip(rw, r, f, err)
		return
	}

	if resp.StatusCode == http.StatusUnauthorized {
		h.note401(cl)
	}
	if resp.StatusCode < 200 || resp.StatusCode > 599 || !responseAllowed(rt, resp.StatusCode, resp.Header) {
		h.stats.badResponse.Add(1)
		writeError(rw, r, http.StatusBadGateway, CodeUpstream, "Unexpected answer from the computer.", 0)
		return
	}
	if capResponse && resp.ContentLength > l.TextResponse {
		h.stats.cutTooLarge.Add(1)
		writeError(rw, r, http.StatusBadGateway, CodeTooLarge, "Response too large for a text-only relay.", 0)
		return
	}

	hdr := rw.Header()
	copyResponseHeaders(hdr, resp.Header)
	if name := hdr.Get("X-Dudu-Rpc"); rpcShape.MatchString(name) {
		rw.rpc = name
	}
	hdr.Del("X-Dudu-Rpc")
	if rt.class == classProbe || rt.class == classTicket {
		hdr.Set("Content-Security-Policy", "default-src 'none'; sandbox")
	}
	rw.WriteHeader(resp.StatusCode)
	if r.Method == http.MethodHead {
		return
	}

	bp := bufPool.Get().(*[]byte)
	defer bufPool.Put(bp)
	buf := *bp
	var sent int64
	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			sent += int64(n)
			if capResponse && sent > l.TextResponse {
				h.stats.cutTooLarge.Add(1)
				panic(http.ErrAbortHandler)
			}
			if wait(ctx, n, f.down...) != nil {
				h.cutReason(f)
				panic(http.ErrAbortHandler)
			}
			if !meter.Add(n) {
				h.stats.cutQuota.Add(1)
				panic(http.ErrAbortHandler)
			}
			f.idle.touch()
			f.armWrite()
			if _, werr := rw.Write(buf[:n]); werr != nil {
				return // the phone has gone
			}
			f.out.Add(int64(n))
			_ = f.rc.Flush()
		}
		if rerr == io.EOF {
			return
		}
		if rerr != nil {
			h.cutReason(f)
			panic(http.ErrAbortHandler) // a cut body must look cut, not like a complete one
		}
	}
}

// cutReason counts why a response was cut half way.
func (h *Handler) cutReason(f *flow) {
	switch {
	case f.idle.fired.Load():
		h.stats.cutIdle.Add(1)
	case f.ctx.Err() != nil:
		h.stats.cancelled.Add(1)
	}
}

// failRoundTrip answers a request whose forwarding failed before the computer's answer began.
func (h *Handler) failRoundTrip(rw *respWriter, r *http.Request, f *flow, err error) {
	switch {
	case r.Context().Err() != nil: // the phone went away; there is nobody to answer
		h.stats.cancelled.Add(1)
	case f.tooLarge.Load():
		h.stats.cutTooLarge.Add(1)
		writeError(rw, r, http.StatusRequestEntityTooLarge, CodeTooLarge, "Request body too large.", 0)
	case f.quotaHit.Load():
		h.stats.cutQuota.Add(1)
		writeError(rw, r, http.StatusTooManyRequests, CodeQuota, "The monthly traffic quota is used up.", 3600)
	case f.idle.fired.Load():
		h.stats.cutIdle.Add(1)
		writeError(rw, r, http.StatusGatewayTimeout, CodeTimeout, "No data for too long.", 0)
	case errors.Is(err, tunnel.ErrOffline):
		h.stats.offline.Add(1)
		writeError(rw, r, http.StatusServiceUnavailable, CodeHostOffline, "The computer is offline.", 5)
	default:
		writeError(rw, r, http.StatusBadGateway, CodeUpstream, "The computer could not answer.", 0)
	}
}
