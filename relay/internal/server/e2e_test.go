package server_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/weiwenhao/dudu/relay/internal/edge"
	"github.com/weiwenhao/dudu/relay/internal/server"
	"github.com/weiwenhao/dudu/relay/internal/store"
	"github.com/weiwenhao/dudu/relay/internal/tunnel/tunneltest"
)

// guard turns a lost signal into a failure instead of a hung test. It is not something the test waits on.
const guard = 20 * time.Second

func waitFor(t *testing.T, ch <-chan struct{}, what string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(guard):
		t.Fatalf("never happened: %s", what)
	}
}

// plugin is a stand-in for the Dudu plugin: it answers what a phone asks of the real one, and
// reports what it was sent and what happened to its requests.
type plugin struct {
	name      string
	polling   chan struct{} // a long poll has arrived
	release   chan struct{} // let the long poll answer
	hanging   chan struct{} // a request that never answers has arrived
	cancelled chan struct{} // ...and its stream was cancelled
	mu        sync.Mutex
	sawFwd    []string
}

func newPlugin(name string) *plugin {
	return &plugin{name: name, polling: make(chan struct{}), release: make(chan struct{}),
		hanging: make(chan struct{}), cancelled: make(chan struct{}, 1)}
}

func (p *plugin) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Computer", p.name)
	p.mu.Lock()
	p.sawFwd = append(p.sawFwd, r.Header.Get("X-Forwarded-For")+"|"+r.Header.Get("X-Dudu-Relay-Mode"))
	p.mu.Unlock()
	switch r.URL.Path {
	case "/api/v1/probe":
		w.Header().Set("Content-Type", "application/json")
		w.Write([]byte(`{"protocol":1,"proof":"p"}`))
	case "/api/v1/request": // echo: the body goes back as it came, in both directions at once
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("X-Host", r.Host)
		io.Copy(flushWriter{w}, r.Body)
	case "/api/v1/events": // a long poll: nothing to say until told to
		p.polling <- struct{}{}
		select {
		case <-p.release:
		case <-r.Context().Done():
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write([]byte(`{"cursor":1,"events":[]}`))
	case "/api/v1/hang":
		p.hanging <- struct{}{}
		<-r.Context().Done() // the HTTP/2 server cancels this when the stream is reset
		p.cancelled <- struct{}{}
	default:
		http.NotFound(w, r)
	}
}

type flushWriter struct{ w http.ResponseWriter }

func (f flushWriter) Write(p []byte) (int, error) {
	n, err := f.w.Write(p)
	f.w.(http.Flusher).Flush()
	return n, err
}

func TestLegacyRegistrationKeepsFullHostsScoped(t *testing.T) {
	full, ordinary := tunneltest.NewKey(), tunneltest.NewKey()
	env := map[string]string{
		"RELAY_LISTEN":      "127.0.0.1:0",
		"RELAY_DATA":        t.TempDir(),
		"RELAY_ENROLLMENT":  "legacy",
		"RELAY_IMAGE_HOSTS": full.HostID(),
	}
	cfg, err := server.ConfigFromEnv(func(key string) (string, bool) {
		value, exists := env[key]
		return value, exists
	})
	if err != nil {
		t.Fatal(err)
	}
	cfg.Admin = ""
	srv, err := server.New(cfg, nil)
	if err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithCancel(t.Context())
	served := make(chan error, 1)
	go func() { served <- srv.Serve(ctx) }()
	t.Cleanup(func() {
		stop()
		if err := <-served; err != nil {
			t.Error(err)
		}
	})
	for _, computer := range []struct {
		key  tunneltest.Key
		mode string
	}{{full, "full"}, {ordinary, "text"}} {
		auth := computer.key.Authorization(time.Now().Unix(), tunneltest.RandomID())
		conn, resp, err := tunneltest.Register(srv.Addr(), srv.Domain(), auth, nil)
		if err != nil {
			t.Fatal(err)
		}
		conn.Conn.Close()
		if resp.StatusCode != http.StatusSwitchingProtocols ||
			resp.Header.Get("X-Dudu-Relay-Mode") != computer.mode {
			t.Fatalf("registration: status=%d mode=%q, want %q", resp.StatusCode, resp.Header.Get("X-Dudu-Relay-Mode"), computer.mode)
		}
	}
}

func TestEndToEnd(t *testing.T) {
	dir := t.TempDir()
	cfg := server.DefaultConfig()
	cfg.Listen, cfg.Admin, cfg.DataDir = "127.0.0.1:0", "", dir
	// No speed limits here: this test is about the path through Relay, and must not wait on a clock.
	cfg.Edge.GlobalRate, cfg.Edge.HostRate, cfg.Edge.PhoneRate = 0, 0, 0

	srv, err := server.New(cfg, nil)
	if err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithCancel(context.Background())
	served := make(chan error, 1)
	go func() { served <- srv.Serve(ctx) }()
	stopped := false
	stopRelay := func() {
		if !stopped {
			stopped = true
			stop()
			if err := <-served; err != nil {
				t.Errorf("serve: %v", err)
			}
		}
	}
	t.Cleanup(stopRelay)

	phone := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "tcp", srv.Addr())
		},
		DisableCompression: true,
	}}
	t.Cleanup(phone.CloseIdleConnections)

	key := tunneltest.NewKey()
	hostID := key.HostID()
	batchKey := bytes.Repeat([]byte{0x24}, 32)
	batchStore, err := store.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	err = batchStore.AddBatch(t.Context(), "test", batchKey, 100)
	batchStore.Close()
	if err != nil {
		t.Fatal(err)
	}
	bearer := "Bearer " + strings.Repeat("p", 43)
	ask := func(ctx context.Context, host, method, path string, body io.Reader, headers ...string) (*http.Response, error) {
		req, err := http.NewRequestWithContext(ctx, method, "http://"+host+"."+srv.Domain()+path, body)
		if err != nil {
			return nil, err
		}
		for i := 0; i < len(headers); i += 2 {
			req.Header.Set(headers[i], headers[i+1])
		}
		return phone.Do(req)
	}
	connect := func(name string) (*plugin, *tunneltest.Computer) {
		t.Helper()
		p := newPlugin(name)
		comp, resp, err := tunneltest.Register(srv.Addr(), srv.Domain(), key.Authorization(time.Now().Unix(), tunneltest.RandomID()), nil)
		if err != nil {
			t.Fatal(err)
		}
		if challenge := resp.Header.Get("X-Dudu-Relay-Challenge"); resp.StatusCode == 401 && challenge != "" {
			comp.Conn.Close()
			auth, headers := key.Enrollment(time.Now().Unix(), challenge, "test", batchKey)
			comp, resp, err = tunneltest.Register(srv.Addr(), srv.Domain(), auth, headers)
			if err != nil {
				t.Fatal(err)
			}
		}
		if resp.StatusCode != http.StatusSwitchingProtocols || resp.Header.Get("X-Dudu-Relay-Host") != hostID ||
			resp.Header.Get("X-Dudu-Relay-Mode") != "text" {
			t.Fatalf("registration: %d %v", resp.StatusCode, resp.Header)
		}
		go comp.Serve(p)
		t.Cleanup(func() { comp.Conn.Close() })
		return p, comp
	}

	one, _ := connect("one")
	connOne := srv.Registry().Lookup(hostID)
	if connOne == nil {
		t.Fatal("the computer is not usable once it has been told 101")
	}

	t.Run("a probe, with no credential, is answered by the computer", func(t *testing.T) {
		resp, err := ask(t.Context(), hostID, "POST", "/api/v1/probe", strings.NewReader(`{"nonce":"n"}`), "Content-Type", "application/json")
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != 200 || string(body) != `{"protocol":1,"proof":"p"}` || resp.Header.Get("X-Computer") != "one" ||
			resp.Header.Get("X-Content-Type-Options") != "nosniff" {
			t.Fatalf("%d %q %v", resp.StatusCode, body, resp.Header)
		}
	})

	t.Run("a body goes through and comes back whole, with and without a length", func(t *testing.T) {
		data := bytes.Repeat([]byte("0123456789abcdef"), 32<<10) // 512 KiB: more than any window, in both directions at once
		for name, body := range map[string]io.Reader{
			"with a length": bytes.NewReader(data),
			"chunked":       io.MultiReader(bytes.NewReader(data[:1000]), bytes.NewReader(data[1000:])),
		} {
			resp, err := ask(t.Context(), hostID, "POST", "/api/v1/request", body, "Authorization", bearer,
				"X-Forwarded-For", "6.6.6.6", "X-Dudu-Relay-Mode", "full")
			if err != nil {
				t.Fatalf("%s: %v", name, err)
			}
			got, err := io.ReadAll(resp.Body)
			resp.Body.Close()
			if err != nil || resp.StatusCode != 200 || sha256.Sum256(got) != sha256.Sum256(data) {
				t.Fatalf("%s: %d, %d bytes back of %d, err %v", name, resp.StatusCode, len(got), len(data), err)
			}
			if resp.Header.Get("X-Host") != hostID+"."+srv.Domain() {
				t.Fatalf("the computer saw Host %q", resp.Header.Get("X-Host"))
			}
		}
		one.mu.Lock()
		defer one.mu.Unlock()
		for _, saw := range one.sawFwd {
			if saw != "|" {
				t.Fatalf("a header that says who is behind Relay reached the computer: %q", saw)
			}
		}
	})

	// A connection that has carried requests with bodies must go on serving. (It once did not: a deadline
	// forced into the past to end a read could cancel the connection's context, and then some later request on
	// it was answered with an empty 200. It happened about once in a few hundred requests, so this runs 1000.)
	t.Run("a kept-alive connection goes on serving after many requests with bodies", func(t *testing.T) {
		data := bytes.Repeat([]byte("0123456789abcdef"), 192) // 3 KiB
		for i := range 1000 {
			body := io.Reader(bytes.NewReader(data))
			if i%2 == 1 {
				body = io.MultiReader(bytes.NewReader(data[:100]), bytes.NewReader(data[100:])) // chunked
			}
			resp, err := ask(t.Context(), hostID, "POST", "/api/v1/request", body, "Authorization", bearer)
			if err != nil {
				t.Fatalf("request %d: %v", i, err)
			}
			got, err := io.ReadAll(resp.Body)
			resp.Body.Close()
			if err != nil || resp.StatusCode != 200 || !bytes.Equal(got, data) {
				t.Fatalf("request %d: %d, %d bytes back of %d, err %v", i, resp.StatusCode, len(got), len(data), err)
			}
		}
	})

	t.Run("a long poll completes when the computer answers", func(t *testing.T) {
		type result struct {
			status int
			body   string
			err    error
		}
		done := make(chan result, 1)
		go func() {
			resp, err := ask(t.Context(), hostID, "POST", "/api/v1/events", strings.NewReader(`{"cursor":0,"waitMs":25000}`), "Authorization", bearer)
			if err != nil {
				done <- result{err: err}
				return
			}
			defer resp.Body.Close()
			b, _ := io.ReadAll(resp.Body)
			done <- result{status: resp.StatusCode, body: string(b)}
		}()
		waitFor(t, one.polling, "the long poll reached the computer")
		select {
		case r := <-done:
			t.Fatalf("answered before the computer did: %+v", r)
		default:
		}
		close(one.release)
		select {
		case r := <-done:
			if r.err != nil || r.status != 200 || r.body != `{"cursor":1,"events":[]}` {
				t.Fatalf("%+v", r)
			}
		case <-time.After(guard):
			t.Fatal("the long poll never completed")
		}
	})

	t.Run("a request the phone gives up on is cancelled at the computer", func(t *testing.T) {
		rctx, cancel := context.WithCancel(t.Context())
		gone := make(chan struct{})
		go func() {
			defer close(gone)
			if resp, err := ask(rctx, hostID, "POST", "/api/v1/hang", strings.NewReader(`{}`), "Authorization", bearer); err == nil {
				resp.Body.Close()
			}
		}()
		waitFor(t, one.hanging, "the request reached the computer")
		cancel()
		waitFor(t, one.cancelled, "the computer saw its stream cancelled")
		waitFor(t, gone, "the phone's request ended")
	})

	var (
		two     *plugin
		compTwo *tunneltest.Computer
	)
	t.Run("a new connection of the same computer replaces the old one", func(t *testing.T) {
		two, compTwo = connect("two")
		waitFor(t, connOne.Done(), "the old connection was dropped")
		resp, err := ask(t.Context(), hostID, "POST", "/api/v1/probe", strings.NewReader(`{}`))
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != 200 || resp.Header.Get("X-Computer") != "two" {
			t.Fatalf("%d from %q", resp.StatusCode, resp.Header.Get("X-Computer"))
		}
	})

	t.Run("when the computer goes away, a request in flight and the next one fail at once", func(t *testing.T) {
		connTwo := srv.Registry().Lookup(hostID)
		type result struct {
			status int
			code   string
			err    error
		}
		inFlight := make(chan result, 1)
		go func() {
			resp, err := ask(t.Context(), hostID, "POST", "/api/v1/hang", strings.NewReader(`{}`), "Authorization", bearer)
			if err != nil {
				inFlight <- result{err: err}
				return
			}
			defer resp.Body.Close()
			var body struct{ Error struct{ Code string } }
			json.NewDecoder(resp.Body).Decode(&body)
			inFlight <- result{status: resp.StatusCode, code: body.Error.Code}
		}()
		waitFor(t, two.hanging, "the request reached the computer")
		compTwo.Conn.Close() // as a computer that was switched off would
		select {
		case r := <-inFlight:
			if r.err != nil || r.status != 503 || r.code != "HOST_OFFLINE" {
				t.Fatalf("the request in flight: %+v (it is the computer being gone, not a fault in its answer)", r)
			}
		case <-time.After(guard):
			t.Fatal("the request in flight was never answered")
		}
		waitFor(t, connTwo.Done(), "Relay noticed the connection was gone")
		resp, err := ask(t.Context(), hostID, "POST", "/api/v1/probe", strings.NewReader(`{}`))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var body struct {
			OK    bool
			Error struct{ Code string }
		}
		json.NewDecoder(resp.Body).Decode(&body)
		if resp.StatusCode != 503 || body.Error.Code != "HOST_OFFLINE" || resp.Header.Get("Retry-After") == "" {
			t.Fatalf("%d %+v %v", resp.StatusCode, body, resp.Header)
		}
		// A computer that never existed looks no different.
		resp2, err := ask(t.Context(), tunneltest.NewKey().HostID(), "POST", "/api/v1/probe", strings.NewReader(`{}`))
		if err != nil {
			t.Fatal(err)
		}
		resp2.Body.Close()
		if resp2.StatusCode != 503 {
			t.Fatalf("unknown computer: %d", resp2.StatusCode)
		}
	})

	// What was carried is counted, and the count is in the database once Relay has stopped.
	stopRelay()
	st, err := store.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	usage, err := st.Usage(context.Background(), edge.MonthKey(time.Now()))
	if err != nil {
		t.Fatal(err)
	}
	if usage[hostID] < 2*512<<10 || usage[edge.GlobalKey] < usage[hostID] {
		t.Fatalf("counted %v", usage)
	}
}
