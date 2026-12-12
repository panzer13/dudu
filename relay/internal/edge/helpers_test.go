package edge_test

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/weiwenhao/dudu/relay/internal/edge"
)

const domain = "dudu-relay.nature-lang.cn"

var (
	hostA       = "aaaaaaaaaaaaaaaa" // online
	hostB       = "bbbbbbbbbbbbbbbb" // online
	hostOffline = "cccccccccccccccc" // nobody connected
	token43     = strings.Repeat("t", 43)
	bearer      = http.Header{"Authorization": {"Bearer " + token43}}
	cookie      = http.Header{"Cookie": {"dudu_ui=" + token43}}
)

// seenRequest is what a computer was sent.
type seenRequest struct {
	Host   string
	Path   string
	Header http.Header
}

// fakeTunnel is a computer: it answers through a handler, and remembers what it was sent.
type fakeTunnel struct {
	handler http.Handler
	hits    atomic.Int32
	mu      sync.Mutex
	seen    []seenRequest
}

func (f *fakeTunnel) RoundTrip(req *http.Request) (*http.Response, error) {
	f.hits.Add(1)
	f.mu.Lock()
	f.seen = append(f.seen, seenRequest{Host: req.Host, Path: req.URL.Path, Header: req.Header.Clone()})
	f.mu.Unlock()
	// What the HTTP/2 transport does: it reads the whole request body, and fails the request if reading it fails.
	body, err := io.ReadAll(req.Body)
	if err != nil {
		return nil, err
	}
	req = req.Clone(req.Context())
	req.Body = io.NopCloser(bytes.NewReader(body))
	rec := httptest.NewRecorder()
	f.handler.ServeHTTP(rec, req)
	return rec.Result(), nil
}

func (f *fakeTunnel) last() seenRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.seen[len(f.seen)-1]
}

type fakeTunnels map[string]*fakeTunnel

func (f fakeTunnels) Lookup(id string) (edge.Tunnel, bool) {
	t, ok := f[id]
	if !ok {
		return nil, false
	}
	return t, true
}

// computer is the stand-in plugin used by most tests. What it answers is steered by the phone's
// X-Test-Reply header, which passes through Relay like any other header.
var computer = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
	switch r.Header.Get("X-Test-Reply") {
	case "html":
		w.Header().Set("Content-Type", "text/html")
		w.Write([]byte("<html>phish</html>"))
	case "svg":
		w.Header().Set("Content-Type", "image/svg+xml")
		w.Write([]byte("<svg/>"))
	case "json404":
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotFound)
		w.Write([]byte(`{"ok":false}`))
	case "401":
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		w.Write([]byte(`{"ok":false}`))
	default:
		if strings.HasPrefix(r.URL.Path, "/api/v1/file/video/stream/") {
			w.Header().Set("Content-Type", "video/mp4")
			w.Write([]byte("VIDEO"))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write([]byte(`{"ok":true}`))
	}
})

type harness struct {
	h       *edge.Handler
	tunnels fakeTunnels
	bans    *edge.Bans
	usage   *edge.Usage
}

// testLog is the logger of the next harness; nil discards, a test that reads the log line sets it.
var testLog *slog.Logger

func newHarness(mode edge.Mode, tune func(*edge.Limits), tunnels fakeTunnels, fullHosts ...string) *harness {
	lim := edge.DefaultLimits()
	if tune != nil {
		tune(&lim)
	}
	hr := &harness{tunnels: tunnels}
	hr.bans = edge.NewBans(nil, nil)
	hr.usage = edge.NewUsage(nil, lim.GlobalMonth, lim.HostMonth, nil)
	hosts := make(map[string]struct{}, len(fullHosts))
	for _, id := range fullHosts {
		hosts[id] = struct{}{}
	}
	hr.h = edge.New(edge.Config{Domain: domain, Mode: mode, FullHosts: hosts, TrustedProxies: edge.DefaultTrustedProxies, Limits: lim},
		edge.Deps{Tunnels: tunnels, Bans: hr.bans, Usage: hr.usage, Log: testLog})
	return hr
}

func standardTunnels() fakeTunnels {
	return fakeTunnels{hostA: {handler: computer}, hostB: {handler: computer}}
}

// request describes one request from a phone.
type request struct {
	method string
	host   string // the hostId, or a full Host when it contains a dot
	target string
	header http.Header
	body   int    // bytes of body
	remote string // the connecting address; default a public one
}

func (hr *harness) do(q request) *httptest.ResponseRecorder {
	method := q.method
	if method == "" {
		method = http.MethodPost
	}
	var body io.Reader
	if q.body > 0 {
		body = strings.NewReader(strings.Repeat("x", q.body))
	}
	req := httptest.NewRequest(method, q.target, body)
	req.Host = q.host
	if !strings.Contains(q.host, ".") {
		req.Host = q.host + "." + domain
	}
	req.RemoteAddr = q.remote
	if req.RemoteAddr == "" {
		req.RemoteAddr = "203.0.113.5:4000"
	}
	for k, vv := range q.header {
		for _, v := range vv {
			req.Header.Add(k, v)
		}
	}
	rec := httptest.NewRecorder()
	hr.h.ServeHTTP(rec, req)
	return rec
}

// errorCode is the code of a Relay-made JSON error, or "" for any other body.
func errorCode(rec *httptest.ResponseRecorder) string {
	var b struct {
		OK    *bool `json:"ok"`
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if json.Unmarshal(rec.Body.Bytes(), &b) != nil || b.OK == nil || *b.OK {
		return ""
	}
	return b.Error.Code
}

func merge(hs ...http.Header) http.Header {
	out := http.Header{}
	for _, h := range hs {
		for k, vv := range h {
			out[k] = append(out[k], vv...)
		}
	}
	return out
}

func hdr(kv ...string) http.Header {
	h := http.Header{}
	for i := 0; i < len(kv); i += 2 {
		h.Add(kv[i], kv[i+1])
	}
	return h
}

func mustPass(t *testing.T, rec *httptest.ResponseRecorder, status int) {
	t.Helper()
	if rec.Code != status {
		t.Fatalf("status %d (%s), want %d", rec.Code, errorCode(rec), status)
	}
}
