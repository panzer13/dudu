package edge_test

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/weiwenhao/dudu/relay/internal/edge"
)

func TestAllowlistedHostTransfersMediaBeyondRateAndQuota(t *testing.T) {
	const size = 1<<20 + 1
	hr := newHarness(edge.ModeText, func(l *edge.Limits) {
		l.GlobalRate, l.HostRate, l.PhoneRate = 1, 1, 1
		l.GlobalBurst, l.HostBurst, l.PhoneBurst = 32<<10, 32<<10, 32<<10
		l.HostMonth = size + int64(len(`{"ok":true}`))
	}, standardTunnels(), hostA)

	// The in-process computer consumes the whole body. A cancelled context makes an
	// accidental wait on any bucket fail immediately, so the test needs no timers.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	req := httptest.NewRequestWithContext(ctx, "POST", "/api/v1/request", strings.NewReader(strings.Repeat("x", size)))
	req.Host = hostA + "." + domain
	req.Header = bearer.Clone()
	rec := httptest.NewRecorder()
	hr.h.ServeHTTP(rec, req)
	mustPass(t, rec, 200)
	if hr.h.Stats().BytesToHost != size || !hr.usage.Meter(hostA).Exhausted() {
		t.Fatal("unthrottled transfers must still appear in usage")
	}
	mustPass(t, hr.do(request{host: hostA, target: "/api/v1/request", header: bearer}), 200)
	for _, target := range []string{"/api/v1/file/video", "/api/v1/file/upload", "/web/open"} {
		mustPass(t, hr.do(request{host: hostA, target: target, header: bearer}), 200)
	}
	mustPass(t, hr.do(request{host: hostB, target: "/api/v1/request", body: size,
		header: merge(bearer, hdr("X-Dudu-Relay-Mode", "images", "X-Forwarded-Host", hostA+"."+domain))}), 413)
	mustPass(t, hr.do(request{host: hostA, target: "/api/v1/request"}), 401)
}

// TestRoutingAndShape runs one request of each class of path through the gate: which paths there
// are, which credential each needs, what is refused before a computer ever sees it, and what is
// refused about the computer's answer.
func TestRoutingAndShape(t *testing.T) {
	ticket := "/api/v1/file/video/stream/" + token43
	type row struct {
		name   string
		mode   edge.Mode
		req    request
		status int
		code   string // the Relay error code expected, "" when the computer's own answer is expected
		hit    bool   // whether the computer was asked
	}
	r := func(method, host, target string, header http.Header, body int) request {
		return request{method: method, host: host, target: target, header: header, body: body}
	}
	rows := []row{
		// The probe: no credential, a small body, a JSON answer.
		{"probe", edge.ModeText, r("POST", hostA, "/api/v1/probe", nil, 20), 200, "", true},
		{"probe must be POST", edge.ModeText, r("GET", hostA, "/api/v1/probe", nil, 0), 405, "METHOD_NOT_ALLOWED", false},
		{"probe body over 4 KB", edge.ModeText, r("POST", hostA, "/api/v1/probe", nil, 5000), 413, "TOO_LARGE", false},
		{"probe answered with HTML", edge.ModeText, r("POST", hostA, "/api/v1/probe", hdr("X-Test-Reply", "html"), 20), 502, "UPSTREAM", true},

		// Everything else under /api/v1/ needs a Bearer token of the right shape.
		{"api without a credential", edge.ModeText, r("POST", hostA, "/api/v1/connect", nil, 10), 401, "RELAY_AUTH", false},
		{"api with a short token", edge.ModeText, r("POST", hostA, "/api/v1/connect", hdr("Authorization", "Bearer abc"), 10), 401, "RELAY_AUTH", false},
		{"api with a lowercase scheme", edge.ModeText, r("POST", hostA, "/api/v1/connect", hdr("Authorization", "bearer "+token43), 10), 401, "RELAY_AUTH", false},
		{"api with two Authorization headers", edge.ModeText, r("POST", hostA, "/api/v1/connect", merge(bearer, bearer), 10), 401, "RELAY_AUTH", false},
		{"api with a token", edge.ModeText, r("POST", hostA, "/api/v1/connect", bearer, 10), 200, "", true},
		{"rpc", edge.ModeText, r("POST", hostA, "/api/v1/request", bearer, 100), 200, "", true},
		{"events (long poll)", edge.ModeText, r("POST", hostA, "/api/v1/events", bearer, 20), 200, "", true},
		{"a method Dudu never uses", edge.ModeText, r("TRACE", hostA, "/api/v1/connect", bearer, 0), 405, "METHOD_NOT_ALLOWED", false},

		// A computer that is not there looks the same whether it never existed or just left, and only a well-formed request learns even that.
		{"offline, well-formed", edge.ModeText, r("POST", hostOffline, "/api/v1/connect", bearer, 10), 503, "HOST_OFFLINE", false},
		{"offline, malformed", edge.ModeText, r("POST", hostOffline, "/api/v1/connect", nil, 10), 401, "RELAY_AUTH", false},
		{"a name that cannot be a computer", edge.ModeText, r("POST", "short", "/api/v1/connect", bearer, 10), 404, "NOT_FOUND", false},

		// Page and file paths in text mode: shut, after the shape is checked.
		{"web/open in text mode", edge.ModeText, r("POST", hostA, "/web/open", bearer, 10), 403, "TEXT_ONLY", false},
		{"web/open without a token", edge.ModeText, r("POST", hostA, "/web/open", nil, 10), 401, "RELAY_AUTH", false},
		{"ui in text mode", edge.ModeText, r("GET", hostA, "/ui/abc/index", cookie, 0), 403, "TEXT_ONLY", false},
		{"upload in text mode", edge.ModeText, r("POST", hostA, "/api/v1/file/upload", bearer, 10), 403, "TEXT_ONLY", false},
		{"video in text mode", edge.ModeText, r("POST", hostA, "/api/v1/file/video", bearer, 10), 403, "TEXT_ONLY", false},
		{"video cover in text mode", edge.ModeText, r("POST", hostA, "/api/v1/file/video/cover", bearer, 10), 403, "TEXT_ONLY", false},
		{"video stream request in text mode", edge.ModeText, r("POST", hostA, "/api/v1/file/video/stream", bearer, 10), 403, "TEXT_ONLY", false},
		{"video ticket in text mode", edge.ModeText, r("GET", hostA, ticket, nil, 0), 403, "TEXT_ONLY", false},

		// Full mode opens them, with their own credentials.
		{"web/open in full mode", edge.ModeFull, r("POST", hostA, "/web/open", bearer, 10), 200, "", true},
		{"ui with the page cookie", edge.ModeFull, r("GET", hostA, "/ui/abc/index", cookie, 0), 200, "", true},
		{"ui among other cookies", edge.ModeFull, r("GET", hostA, "/ui/abc/index", hdr("Cookie", "a=b; dudu_ui="+token43+"; c=d"), 0), 200, "", true},
		{"ui without a cookie", edge.ModeFull, r("GET", hostA, "/ui/abc/index", nil, 0), 401, "RELAY_AUTH", false},
		{"ui with a bearer instead", edge.ModeFull, r("GET", hostA, "/ui/abc/index", bearer, 0), 401, "RELAY_AUTH", false},
		{"ui with a short cookie", edge.ModeFull, r("GET", hostA, "/ui/abc/index", hdr("Cookie", "dudu_ui=abc"), 0), 401, "RELAY_AUTH", false},
		{"ui with two page cookies", edge.ModeFull, r("GET", hostA, "/ui/abc/index", hdr("Cookie", "dudu_ui="+token43+"; dudu_ui="+token43), 0), 401, "RELAY_AUTH", false},
		{"upload in full mode", edge.ModeFull, r("POST", hostA, "/api/v1/file/upload", bearer, 10), 200, "", true},

		// A video ticket: the ticket is the credential, GET or HEAD only, and the answer must be a video or a picture.
		{"ticket GET", edge.ModeFull, r("GET", hostA, ticket, nil, 0), 200, "", true},
		{"ticket HEAD", edge.ModeFull, r("HEAD", hostA, ticket, nil, 0), 200, "", true},
		{"ticket POST", edge.ModeFull, r("POST", hostA, ticket, nil, 0), 405, "METHOD_NOT_ALLOWED", false},
		{"ticket of the wrong length", edge.ModeFull, r("GET", hostA, "/api/v1/file/video/stream/short", nil, 0), 401, "RELAY_AUTH", false},
		{"ticket answered with HTML", edge.ModeFull, r("GET", hostA, ticket, hdr("X-Test-Reply", "html"), 0), 502, "UPSTREAM", true},
		{"ticket answered with SVG (it runs scripts)", edge.ModeFull, r("GET", hostA, ticket, hdr("X-Test-Reply", "svg"), 0), 502, "UPSTREAM", true},
		{"ticket refused by the plugin with JSON", edge.ModeFull, r("GET", hostA, ticket, hdr("X-Test-Reply", "json404"), 0), 404, "", true},
	}
	// Paths that are not Dudu's, and spellings that could mean something else to the plugin's URL parser.
	for _, target := range []string{
		"/", "/etc/passwd", "/api/v1", "/api/v2/connect", "/uix", "/web/open/x", "/API/v1/connect",
		"/api/v1/../web/open", "/api/v1/%2e%2e/web/open", "/api/v1/%2E%2e/web/open", "/api/v1/..%2fweb/open",
		"/api/v1//connect", "/api/v1/a%5cb", "/api/v1/x%00y", "/ui/../api/v1/connect", "/api/v1/./connect",
	} {
		rows = append(rows, row{"not found " + target, edge.ModeFull, request{host: hostA, target: target, header: bearer}, 404, "NOT_FOUND", false})
	}

	for _, c := range rows {
		t.Run(c.name, func(t *testing.T) {
			tun := standardTunnels()
			hr := newHarness(c.mode, nil, tun)
			rec := hr.do(c.req)
			if rec.Code != c.status || errorCode(rec) != c.code {
				t.Fatalf("got %d %q, want %d %q (%s)", rec.Code, errorCode(rec), c.status, c.code, rec.Body.String())
			}
			if hit := tun[hostA].hits.Load() > 0; hit != c.hit {
				t.Fatalf("computer asked: %v, want %v", hit, c.hit)
			}
			if c.status == 503 && rec.Header().Get("Retry-After") == "" {
				t.Fatal("a 503 for an offline computer carries Retry-After")
			}
			if c.hit && c.status == 200 && rec.Header().Get("X-Content-Type-Options") != "nosniff" {
				t.Fatal("an answer is passed on with nosniff")
			}
		})
	}
}

// TestForwardingAndIsolation checks what Relay does to a request on its way: Set-Cookie loses
// Domain, headers that say who is behind Relay are dropped, and a request for one computer never
// reaches another, whatever the Host or the headers try.
func TestForwardingAndIsolation(t *testing.T) {
	tun := fakeTunnels{
		hostA: {handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Add("Set-Cookie", "a=1; Domain=dudu-relay.nature-lang.cn; Path=/; HttpOnly")
			w.Header().Add("Set-Cookie", "b=2; Secure; domain = .nature-lang.cn ; SameSite=Strict")
			w.Header().Add("Set-Cookie", "c=3; Path=/")
			w.Header().Set("Connection", "X-Hop")
			w.Header().Set("X-Hop", "gone")
			w.Header().Set("Content-Type", "application/json")
			w.Write([]byte(`{"ok":true}`))
		})},
		hostB: {handler: computer},
	}
	hr := newHarness(edge.ModeText, nil, tun)

	sent := merge(bearer, hdr(
		"X-Forwarded-For", "1.2.3.4", "X-Forwarded-Host", hostB+"."+domain, "X-Forwarded-Proto", "http",
		"Forwarded", "for=1.2.3.4", "X-Real-Ip", "1.2.3.4", "X-Dudu-Relay-Mode", "full", "X-Dudu-Relay", "x",
		"Connection", "close, X-Secret", "X-Secret", "s", "Keep-Alive", "1", "Upgrade", "websocket", "Te", "trailers",
		"X-Dudu-Client", "ios", "X-Dudu-Request-Id", "9b2f6c1e-0000-4000-8000-000000000001", "Accept-Language", "zh-CN",
	))
	rec := hr.do(request{host: hostA, target: "/api/v1/connect", header: sent, body: 10})
	mustPass(t, rec, 200)

	got := tun[hostA].last()
	if got.Host != hostA+"."+domain || got.Path != "/api/v1/connect" {
		t.Fatalf("the computer saw %s %s", got.Host, got.Path)
	}
	for _, name := range []string{
		"X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "Forwarded", "X-Real-Ip", "X-Dudu-Relay-Mode", "X-Dudu-Relay",
		"Connection", "X-Secret", "Keep-Alive", "Upgrade", "Te",
	} {
		if v := got.Header.Values(name); len(v) > 0 {
			t.Errorf("the computer was sent %s: %v", name, v)
		}
	}
	for _, name := range []string{"Authorization", "X-Dudu-Client", "X-Dudu-Request-Id", "Accept-Language"} {
		if got.Header.Get(name) == "" {
			t.Errorf("%s was dropped", name)
		}
	}

	cookies := rec.Header().Values("Set-Cookie")
	want := []string{"a=1; Path=/; HttpOnly", "b=2; Secure; SameSite=Strict", "c=3; Path=/"}
	if len(cookies) != len(want) {
		t.Fatalf("cookies: %q", cookies)
	}
	for i, c := range cookies {
		if strings.Join(strings.Fields(c), " ") != want[i] {
			t.Errorf("cookie %d: %q, want %q", i, c, want[i])
		}
	}
	if rec.Header().Get("X-Hop") != "" || rec.Header().Get("Connection") != "" {
		t.Errorf("hop-by-hop headers of the answer were passed on: %v", rec.Header())
	}
	if tun[hostB].hits.Load() != 0 {
		t.Fatal("a request for A reached B")
	}

	// Whatever way the Host is written, a request goes to the computer it names and no other.
	for _, host := range []string{hostA + "." + domain + ":8443", strings.ToUpper(hostA) + "." + domain, hostA + "." + domain + "."} {
		before := tun[hostA].hits.Load()
		mustPass(t, hr.do(request{host: host, target: "/api/v1/connect", header: bearer, body: 1}), 200)
		if tun[hostA].hits.Load() != before+1 || tun[hostB].hits.Load() != 0 {
			t.Fatalf("Host %q reached the wrong computer", host)
		}
	}
	mustPass(t, hr.do(request{host: hostB, target: "/api/v1/connect", header: bearer, body: 1}), 200)
	if got := tun[hostB].last(); got.Host != hostB+"."+domain {
		t.Fatalf("B saw host %s", got.Host)
	}
	// A name that is neither the root domain nor one of its computers is not a way in.
	if rec := hr.do(request{host: hostA + ".example.com", target: "/api/v1/connect", header: bearer}); rec.Code != 404 {
		t.Fatalf("a foreign host: %d", rec.Code)
	}
	if tun[hostB].hits.Load() != 1 {
		t.Fatal("B was asked more than once")
	}
}

// TestLimitsAndBans covers the quotas, the ban after repeated 401s, the limit on bad-shape
// requests and the cap on requests in flight.
func TestLimitsAndBans(t *testing.T) {
	t.Run("a computer's monthly quota", func(t *testing.T) {
		tun := standardTunnels()
		// 50 bytes up and the 11 of {"ok":true} down use the month up to 61; the quota is 61.
		hr := newHarness(edge.ModeText, func(l *edge.Limits) { l.HostMonth = 61 }, tun)
		mustPass(t, hr.do(request{host: hostA, target: "/api/v1/request", header: bearer, body: 50}), 200)
		rec := hr.do(request{host: hostA, target: "/api/v1/request", header: bearer, body: 1})
		if rec.Code != 429 || errorCode(rec) != "QUOTA" || rec.Header().Get("Retry-After") == "" {
			t.Fatalf("got %d %q", rec.Code, errorCode(rec))
		}
		if tun[hostA].hits.Load() != 1 {
			t.Fatal("a request past the quota reached the computer")
		}
		// It is the computer's own quota: another one is not affected.
		mustPass(t, hr.do(request{host: hostB, target: "/api/v1/request", header: bearer, body: 1}), 200)
	})

	t.Run("the service's monthly quota", func(t *testing.T) {
		hr := newHarness(edge.ModeText, func(l *edge.Limits) { l.GlobalMonth = 70 }, standardTunnels())
		mustPass(t, hr.do(request{host: hostA, target: "/api/v1/request", header: bearer, body: 50}), 200) // 61 bytes
		// 61 is inside the quota when this one begins; its upload takes it over, and it is stopped there.
		if rec := hr.do(request{host: hostB, target: "/api/v1/request", header: bearer, body: 50}); rec.Code != 429 || errorCode(rec) != "QUOTA" {
			t.Fatalf("a transfer that goes over: %d %q", rec.Code, errorCode(rec))
		}
		if rec := hr.do(request{host: hostA, target: "/api/v1/request", header: bearer, body: 1}); rec.Code != 429 || errorCode(rec) != "QUOTA" {
			t.Fatalf("after the service's quota: %d %q", rec.Code, errorCode(rec))
		}
	})

	t.Run("an answer that goes over the quota is cut, not ended cleanly", func(t *testing.T) {
		hr := newHarness(edge.ModeText, func(l *edge.Limits) { l.HostMonth = 5 }, standardTunnels())
		defer func() {
			if v := recover(); v != http.ErrAbortHandler {
				t.Fatalf("recovered %v, want http.ErrAbortHandler", v)
			}
		}()
		hr.do(request{host: hostA, target: "/api/v1/connect", header: bearer})
		t.Fatal("the answer was not cut")
	})

	t.Run("a source that makes the computer answer 401 too often is banned", func(t *testing.T) {
		tun := standardTunnels()
		hr := newHarness(edge.ModeText, func(l *edge.Limits) { l.BanAfter = 3 }, tun)
		x, y := "198.51.100.7:1000", "198.51.100.8:1000"
		for i := range 3 {
			rec := hr.do(request{host: hostA, target: "/api/v1/connect", header: merge(bearer, hdr("X-Test-Reply", "401")), remote: x})
			if rec.Code != 401 {
				t.Fatalf("request %d: %d", i, rec.Code)
			}
		}
		for _, host := range []string{hostA, hostB} {
			rec := hr.do(request{host: host, target: "/api/v1/connect", header: bearer, remote: x})
			if rec.Code != 403 || errorCode(rec) != "BANNED" {
				t.Fatalf("after the third 401, %s: %d %q", host, rec.Code, errorCode(rec))
			}
		}
		if tun[hostA].hits.Load() != 3 || tun[hostB].hits.Load() != 0 {
			t.Fatal("a banned source still reached a computer")
		}
		mustPass(t, hr.do(request{host: hostB, target: "/api/v1/connect", header: bearer, remote: y}), 200) // someone else is fine
		// A source behind a trusted proxy is told by X-Forwarded-For, and a forged one from anyone else counts for nothing.
		rec := hr.do(request{host: hostB, target: "/api/v1/connect", header: merge(bearer, hdr("X-Forwarded-For", "198.51.100.7")), remote: "127.0.0.1:5000"})
		if rec.Code != 403 {
			t.Fatalf("banned source behind the proxy: %d", rec.Code)
		}
		rec = hr.do(request{host: hostB, target: "/api/v1/connect", header: merge(bearer, hdr("X-Forwarded-For", "198.51.100.7")), remote: y})
		if rec.Code != 200 {
			t.Fatalf("a forged X-Forwarded-For from an untrusted peer: %d", rec.Code)
		}
	})

	t.Run("requests that are not Dudu's are rate limited per source", func(t *testing.T) {
		tun := standardTunnels()
		hr := newHarness(edge.ModeText, func(l *edge.Limits) { l.ShapeRate, l.ShapeBurst = 0.0001, 2 }, tun)
		x := "198.51.100.7:1000"
		var codes []string
		for range 3 {
			codes = append(codes, errorCode(hr.do(request{host: hostA, target: "/api/v1/connect", remote: x})))
		}
		if strings.Join(codes, ",") != "RELAY_AUTH,RELAY_AUTH,RATE_LIMITED" {
			t.Fatalf("codes %v", codes)
		}
		if rec := hr.do(request{host: hostA, target: "/api/v1/connect", remote: "198.51.100.9:1"}); errorCode(rec) != "RELAY_AUTH" {
			t.Fatalf("another source: %q", errorCode(rec))
		}
		mustPass(t, hr.do(request{host: hostA, target: "/api/v1/connect", header: bearer, remote: x}), 200) // a good request is never limited this way
	})

	t.Run("requests with no token are rate limited per source", func(t *testing.T) {
		tun := standardTunnels()
		hr := newHarness(edge.ModeText, func(l *edge.Limits) { l.AnonRate, l.AnonBurst = 0.0001, 2 }, tun)
		x := "198.51.100.7:1000"
		var statuses []int
		for range 3 {
			statuses = append(statuses, hr.do(request{host: hostA, target: "/api/v1/probe", body: 10, remote: x}).Code)
		}
		if statuses[0] != 200 || statuses[1] != 200 || statuses[2] != 429 {
			t.Fatalf("statuses %v", statuses)
		}
		if tun[hostA].hits.Load() != 2 {
			t.Fatal("a limited probe reached the computer")
		}
		mustPass(t, hr.do(request{host: hostA, target: "/api/v1/probe", body: 10, remote: "198.51.100.9:1"}), 200) // someone else
		mustPass(t, hr.do(request{host: hostA, target: "/api/v1/connect", header: bearer, remote: x}), 200)        // a token is not limited this way
	})

	t.Run("requests in flight, and large transfers among them", func(t *testing.T) {
		started, release := make(chan struct{}), make(chan struct{})
		blocking := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("X-Test-Block") != "" {
				started <- struct{}{}
				<-release
			}
			computer.ServeHTTP(w, r)
		})
		hr := newHarness(edge.ModeFull, func(l *edge.Limits) { l.HostConcurrent, l.HostTransfers = 3, 1 }, fakeTunnels{hostA: {handler: blocking}})
		hold := func(target string) *sync.WaitGroup {
			var wg sync.WaitGroup
			wg.Add(1)
			go func() {
				defer wg.Done()
				hr.do(request{host: hostA, target: target, header: merge(bearer, hdr("X-Test-Block", "1")), body: 1})
			}()
			<-started
			return &wg
		}
		// One large transfer running: a second one is refused, an ordinary request is not.
		first := hold("/api/v1/file/upload")
		rec := hr.do(request{host: hostA, target: "/api/v1/file/upload", header: bearer, body: 1})
		if rec.Code != 429 || errorCode(rec) != "BUSY" {
			t.Fatalf("second large transfer: %d %q", rec.Code, errorCode(rec))
		}
		mustPass(t, hr.do(request{host: hostA, target: "/api/v1/connect", header: bearer, body: 1}), 200)
		// Three in flight (the cap): a fourth of any kind is refused.
		second, third := hold("/api/v1/request"), hold("/api/v1/request")
		rec = hr.do(request{host: hostA, target: "/api/v1/connect", header: bearer, body: 1})
		if rec.Code != 429 || errorCode(rec) != "BUSY" {
			t.Fatalf("fourth request: %d %q", rec.Code, errorCode(rec))
		}
		close(release)
		first.Wait()
		second.Wait()
		third.Wait()
		mustPass(t, hr.do(request{host: hostA, target: "/api/v1/file/upload", header: bearer, body: 1}), 200) // all released
	})
}

// TestTextModeCaps checks the size caps text mode puts on RPC and that full mode lifts them.
func TestTextModeCaps(t *testing.T) {
	big := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.Header.Get("X-Test-Reply") {
		case "declared": // a declared length over the cap
			w.Header().Set("Content-Length", "5000")
		}
		w.Write([]byte(strings.Repeat("y", 3000)))
	})
	lim := func(l *edge.Limits) { l.TextRequest, l.TextResponse = 1000, 2000 }

	t.Run("request body", func(t *testing.T) {
		hr := newHarness(edge.ModeText, lim, standardTunnels())
		mustPass(t, hr.do(request{host: hostA, target: "/api/v1/request", header: bearer, body: 900}), 200)
		rec := hr.do(request{host: hostA, target: "/api/v1/request", header: bearer, body: 1100})
		if rec.Code != 413 || errorCode(rec) != "TOO_LARGE" {
			t.Fatalf("got %d %q", rec.Code, errorCode(rec))
		}
		// Only RPC is capped: the plugin bounds what the other paths take.
		mustPass(t, hr.do(request{host: hostA, target: "/api/v1/events", header: bearer, body: 1100}), 200)
	})
	t.Run("response with a declared length", func(t *testing.T) {
		hr := newHarness(edge.ModeText, lim, fakeTunnels{hostA: {handler: big}})
		rec := hr.do(request{host: hostA, target: "/api/v1/request", header: merge(bearer, hdr("X-Test-Reply", "declared")), body: 10})
		if rec.Code != 502 || errorCode(rec) != "TOO_LARGE" {
			t.Fatalf("got %d %q", rec.Code, errorCode(rec))
		}
	})
	t.Run("response of unknown length is cut", func(t *testing.T) {
		hr := newHarness(edge.ModeText, lim, fakeTunnels{hostA: {handler: big}})
		defer func() {
			if v := recover(); v != http.ErrAbortHandler {
				t.Fatalf("recovered %v, want http.ErrAbortHandler", v)
			}
		}()
		hr.do(request{host: hostA, target: "/api/v1/request", header: bearer, body: 10})
		t.Fatal("the response was not cut")
	})
	t.Run("full mode has no caps", func(t *testing.T) {
		hr := newHarness(edge.ModeFull, lim, fakeTunnels{hostA: {handler: big}})
		rec := hr.do(request{host: hostA, target: "/api/v1/request", header: bearer, body: 1100})
		mustPass(t, rec, 200)
		if rec.Body.Len() != 3000 {
			t.Fatalf("body %d bytes", rec.Body.Len())
		}
	})
}

// TestClientIP checks which address limits and bans are counted on.
func TestClientIP(t *testing.T) {
	cases := []struct {
		remote, xff, want string
	}{
		{"203.0.113.5:1", "", "203.0.113.5"},
		{"203.0.113.5:1", "1.1.1.1", "203.0.113.5"},                // a client's own claim is not believed
		{"127.0.0.1:1", "198.51.100.7", "198.51.100.7"},            // nginx on the same host
		{"172.18.0.1:1", "10.9.9.9, 198.51.100.7", "198.51.100.7"}, // Docker's gateway; what the client put first is ignored
		{"127.0.0.1:1", "198.51.100.7, 172.18.0.9", "198.51.100.7"},
		{"127.0.0.1:1", "garbage", "127.0.0.1"},
		{"[2001:db8:1:2:aaaa:bbbb:cccc:dddd]:1", "", "2001:db8:1:2::/64"},
		{"[::ffff:203.0.113.5]:1", "", "203.0.113.5"},
	}
	for _, c := range cases {
		req := httptest.NewRequest("GET", "/", nil)
		req.RemoteAddr = c.remote
		if c.xff != "" {
			req.Header.Set("X-Forwarded-For", c.xff)
		}
		if got := edge.ClientOf(req, edge.DefaultTrustedProxies).Key; got != c.want {
			t.Errorf("%s with X-Forwarded-For %q: %s, want %s", c.remote, c.xff, got, c.want)
		}
	}
}

// A gzipped answer is the computer's own business: Relay hands Accept-Encoding to the computer, and the coded body with its Content-Encoding and Vary back to the phone, byte for byte
// (docs/relay.md, 「流量」); what it counts as traffic is the coded body, which is what the phone is sent.
func TestCodedAnswerPassesThroughByteForByte(t *testing.T) {
	coded := append([]byte{0x1f, 0x8b, 0x08, 0x00}, bytes.Repeat([]byte{0xa5}, 300)...) // bytes that Relay must not look into
	computer := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Set("Vary", "Accept-Encoding")
		w.Header().Set("Content-Length", strconv.Itoa(len(coded)))
		_, _ = w.Write(coded)
	})
	tunnels := fakeTunnels{hostA: {handler: computer}}
	hr := newHarness(edge.ModeText, nil, tunnels)
	rec := hr.do(request{host: hostA, target: "/api/v1/request", header: merge(bearer, hdr("Accept-Encoding", "gzip, deflate, br"))})
	mustPass(t, rec, 200)
	if got := tunnels[hostA].last().Header.Get("Accept-Encoding"); got != "gzip, deflate, br" {
		t.Fatalf("the computer was sent Accept-Encoding %q", got)
	}
	if rec.Header().Get("Content-Encoding") != "gzip" || rec.Header().Get("Vary") != "Accept-Encoding" {
		t.Fatalf("the phone was sent Content-Encoding %q and Vary %q", rec.Header().Get("Content-Encoding"), rec.Header().Get("Vary"))
	}
	if !bytes.Equal(rec.Body.Bytes(), coded) {
		t.Fatal("the coded body was changed on the way")
	}
	if got := hr.h.Stats().BytesToPhone; got != uint64(len(coded)) {
		t.Fatalf("Relay counted %d bytes to the phone, the coded body is %d", got, len(coded))
	}
}

// The log line names the call that was answered (`rpc=session.list`) when the computer says so in X-Dudu-Rpc, so that the traffic can be told by call; only a name of the app's own shape is taken, and the
// header is not passed on to the phone.
func TestLogLineNamesTheCallTheComputerSays(t *testing.T) {
	var logged bytes.Buffer
	testLog = slog.New(slog.NewTextHandler(&logged, nil))
	t.Cleanup(func() { testLog = nil })
	rpc := "session.list"
	computer := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("X-Dudu-Rpc", rpc)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	hr := newHarness(edge.ModeText, nil, fakeTunnels{hostA: {handler: computer}})
	rec := hr.do(request{host: hostA, target: "/api/v1/request", header: bearer})
	mustPass(t, rec, 200)
	if rec.Header().Get("X-Dudu-Rpc") != "" {
		t.Fatal("the name of the call is for the log, the phone is not sent it")
	}
	if !strings.Contains(logged.String(), "rpc=session.list") {
		t.Fatalf("the log line does not name the call: %s", logged.String())
	}
	for _, bad := range []string{"Session.List", "a b", "x\nlevel=ERROR", strings.Repeat("a", 49), "1abc", ""} {
		logged.Reset()
		rpc = bad
		mustPass(t, hr.do(request{host: hostA, target: "/api/v1/request", header: bearer}), 200)
		if strings.Contains(logged.String(), "rpc=") {
			t.Fatalf("a name of the wrong shape (%q) was taken: %s", bad, logged.String())
		}
	}
}
