package tunnel_test

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/weiwenhao/dudu/relay/internal/edge"
	"github.com/weiwenhao/dudu/relay/internal/store"
	"github.com/weiwenhao/dudu/relay/internal/tunnel"
	"github.com/weiwenhao/dudu/relay/internal/tunnel/tunneltest"
)

var now = time.Unix(1_800_000_000, 0)

// A registration made by the Node side of the protocol (crypto.sign over the signed string, with
// the seed 00 01 02 ... 1f), so that the two implementations are held to the same bytes.
const (
	vectorHostID = "kzdvvj2umnduyauf"
	vectorHeader = "Dudu-Relay v=1,pub=A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg,ts=1800000000,id=AAAAAAAAAAAAAAAAAAAAAA," +
		"sig=kr_IaUAmBfL8UmVM_jWVZ1d0pPcIIiCOMf9BCpTGbcZkBWiERadXDLVmbOp6_ATSpW3iJzQPfh2LQdD4k2xyDw"
)

type rig struct {
	st       *store.Store
	batchKey []byte
	t        *testing.T
	reg      *tunnel.Registry
	srv      *httptest.Server
	banned   map[string]bool
}

func newRig(t *testing.T, tune func(*tunnel.Limits)) *rig {
	t.Helper()
	lim := tunnel.DefaultLimits()
	if tune != nil {
		tune(&lim)
	}
	clock := func() time.Time { return now }
	r := &rig{t: t, banned: map[string]bool{}}
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	r.st, r.batchKey = st, bytes.Repeat([]byte{0x37}, 32)
	if err := st.AddBatch(t.Context(), "test", r.batchKey, 100); err != nil {
		t.Fatal(err)
	}
	r.reg = tunnel.NewRegistry(lim, clock, nil)
	ep, err := tunnel.NewEndpoint(tunnel.EndpointConfig{
		Enrollments: st,
		Registry:    r.reg,
		Replay:      tunnel.NewReplayCache(lim.ReplayTTL, lim.ReplayMax, lim.Skew),
		Mode:        func(string) string { return "text" },
		Banned:      func(id string) bool { return r.banned[id] },
		Now:         clock,
		Limits:      lim,
	})
	if err != nil {
		t.Fatal(err)
	}
	r.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		// The source key is made the way the edge makes it (an IPv6 address counts as its /64).
		addr, _ := netip.ParseAddr(req.Header.Get("X-Test-IP"))
		ep.ServeTunnel(w, req, edge.IPKey(addr))
	}))
	t.Cleanup(func() {
		r.reg.CloseAll("test over")
		r.srv.Close()
	})
	return r
}

// register sends one registration from the given source address and returns the status and, for
// a refusal, the error code. A registration that is accepted stays connected until the test ends.
func (r *rig) register(authorization, ip string, extra http.Header) (status int, code string, resp *http.Response) {
	r.t.Helper()
	h := http.Header{"X-Test-IP": {ip}}
	for k, v := range extra {
		h[k] = v
	}
	comp, resp, err := tunneltest.Register(strings.TrimPrefix(r.srv.URL, "http://"), "dudu-relay.nature-lang.cn", authorization, h)
	if err != nil {
		r.t.Fatal(err)
	}
	if resp.StatusCode == http.StatusSwitchingProtocols {
		r.t.Cleanup(func() { comp.Conn.Close() })
		return resp.StatusCode, "", resp
	}
	defer comp.Conn.Close()
	var body struct{ Error struct{ Code string } }
	json.NewDecoder(resp.Body).Decode(&body)
	return resp.StatusCode, body.Error.Code, resp
}

func (r *rig) seedKnown(k tunneltest.Key) {
	r.t.Helper()
	if err := r.st.RecordEnrollment(r.t.Context(), k.HostID(), k.Pub, "test", r.batchKey, now); err != nil {
		r.t.Fatal(err)
	}
}

func TestRegistration(t *testing.T) {
	r := newRig(t, nil)
	key := tunneltest.NewKey()
	r.seedKnown(key)
	ts := now.Unix()

	t.Run("a registration made by Node verifies and names the computer", func(t *testing.T) {
		seed := make([]byte, 32)
		for i := range seed {
			seed[i] = byte(i)
		}
		k := tunneltest.KeyFromSeed(seed)
		r.seedKnown(k)
		if k.HostID() != vectorHostID {
			t.Fatalf("hostId %s, Node says %s", k.HostID(), vectorHostID)
		}
		if got := k.Authorization(1_800_000_000, "AAAAAAAAAAAAAAAAAAAAAA"); got != vectorHeader {
			t.Fatalf("Go signs\n %s\nNode signs\n %s", got, vectorHeader)
		}
		status, _, resp := r.register(vectorHeader, "203.0.113.1", nil)
		if status != http.StatusSwitchingProtocols {
			t.Fatalf("status %d", status)
		}
		if resp.Header.Get("X-Dudu-Relay-Host") != vectorHostID || resp.Header.Get("X-Dudu-Relay-Mode") != "text" ||
			resp.Header.Get("Upgrade") != "dudu-tunnel" {
			t.Fatalf("101 headers: %v", resp.Header)
		}
		if r.reg.Lookup(vectorHostID) == nil {
			t.Fatal("the computer is not usable as soon as it has been told 101")
		}
	})

	good := key.Authorization(ts, "id-good-0000000000001")
	cases := []struct {
		name      string
		header    string
		noUpgrade bool
		status    int
		code      string
	}{
		{"good", good, false, 101, ""},
		{"the same id again is a replay", good, false, 401, "RELAY_AUTH"},
		{"bad signature", fieldFirstCharChanged(key.Authorization(ts, "id-badsig-000000000001"), "sig="), false, 401, "RELAY_AUTH"},
		{"signed by another key", swapPub(key.Authorization(ts, "id-other-000000000001"), tunneltest.NewKey().Pub), false, 401, "RELAY_AUTH"},
		{"60 seconds old is still fine", key.Authorization(ts-60, "id-old60-000000000001"), false, 101, ""},
		{"61 seconds old", key.Authorization(ts-61, "id-old61-000000000001"), false, 401, "RELAY_AUTH"},
		{"61 seconds ahead", key.Authorization(ts+61, "id-new61-000000000001"), false, 401, "RELAY_AUTH"},
		{"no Authorization", "", false, 401, "RELAY_AUTH"},
		{"a field missing", "Dudu-Relay v=1,pub=abc,ts=1,id=idididididididid", false, 401, "RELAY_AUTH"},
		{"not an upgrade", key.Authorization(ts, "id-plain-000000000001"), true, 400, "BAD_REQUEST"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			ip := "203.0.113.9" // one source for all; the limits are not under test here
			var status int
			var code string
			if c.noUpgrade {
				status, code = rawNoUpgrade(t, r, c.header, ip)
			} else {
				status, code, _ = r.register(c.header, ip, nil)
			}
			if status != c.status || code != c.code {
				t.Fatalf("got %d %q, want %d %q", status, code, c.status, c.code)
			}
		})
	}

	t.Run("a banned computer is refused", func(t *testing.T) {
		k := tunneltest.NewKey()
		r.banned[k.HostID()] = true
		if status, code, _ := r.register(k.Authorization(ts, "id-banned-00000000001"), "203.0.113.50", nil); status != 403 || code != "BANNED" {
			t.Fatalf("got %d %q", status, code)
		}
	})
}

// fieldFirstCharChanged changes the first character of one field of the header.
func fieldFirstCharChanged(header, field string) string {
	i := strings.Index(header, field) + len(field)
	c := byte('A')
	if header[i] == 'A' {
		c = 'B'
	}
	return header[:i] + string(c) + header[i+1:]
}

// swapPub puts another public key in the header, leaving the signature as it was.
func swapPub(header string, pub ed25519.PublicKey) string {
	return pubField.ReplaceAllString(header, "pub="+base64.RawURLEncoding.EncodeToString(pub))
}

var pubField = regexp.MustCompile(`pub=[^,]+`)

// rawNoUpgrade sends a registration without the upgrade headers.
func rawNoUpgrade(t *testing.T, r *rig, authorization, ip string) (int, string) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodPost, r.srv.URL+tunnel.Path, nil)
	req.Header.Set("Authorization", authorization)
	req.Header.Set("X-Test-IP", ip)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var body struct{ Error struct{ Code string } }
	json.NewDecoder(resp.Body).Decode(&body)
	return resp.StatusCode, body.Error.Code
}

func TestRegistrationLimits(t *testing.T) {
	ts := now.Unix()
	reg := func(r *rig, k tunneltest.Key, id, ip string) int {
		status, _, response := r.register(k.Authorization(ts, id), ip, nil)
		if challenge := response.Header.Get("X-Dudu-Relay-Challenge"); status == 401 && challenge != "" {
			auth, headers := k.Enrollment(ts, challenge, "test", r.batchKey)
			status, _, _ = r.register(auth, ip, headers)
		}
		return status
	}

	t.Run("new computers per hour, per source", func(t *testing.T) {
		r := newRig(t, func(l *tunnel.Limits) { l.NewPerHour = 2; l.MaxPerIP = 10 })
		k1, k2, k3 := tunneltest.NewKey(), tunneltest.NewKey(), tunneltest.NewKey()
		if s := reg(r, k1, "id-a-00000000000001", "198.51.100.1"); s != 101 {
			t.Fatalf("first: %d", s)
		}
		if s := reg(r, k2, "id-b-00000000000001", "198.51.100.1"); s != 101 {
			t.Fatalf("second: %d", s)
		}
		if s := reg(r, k3, "id-c-00000000000001", "198.51.100.1"); s != 429 {
			t.Fatalf("third from the same source: %d", s)
		}
		// The same computer coming back is not a new one: a flaky connection must not lock itself out.
		if s := reg(r, k1, "id-a-00000000000002", "198.51.100.1"); s != 101 {
			t.Fatalf("reconnect: %d", s)
		}
		// Another source is not affected; an IPv6 address counts as its /64.
		if s := reg(r, k3, "id-c-00000000000002", "198.51.100.2"); s != 101 {
			t.Fatalf("other source: %d", s)
		}
	})

	t.Run("computers online per source", func(t *testing.T) {
		r := newRig(t, func(l *tunnel.Limits) { l.MaxPerIP = 1 })
		k1, k2 := tunneltest.NewKey(), tunneltest.NewKey()
		if s := reg(r, k1, "id-a-00000000000001", "2001:db8:1:2::1"); s != 101 {
			t.Fatalf("first: %d", s)
		}
		// Another address of the same /64 is the same source.
		if s := reg(r, k2, "id-b-00000000000001", "2001:db8:1:2::ffff"); s != 429 {
			t.Fatalf("second from the same /64: %d", s)
		}
		// The one already online may replace itself.
		if s := reg(r, k1, "id-a-00000000000002", "2001:db8:1:2::1"); s != 101 {
			t.Fatalf("replacement: %d", s)
		}
	})

	t.Run("computers online in all", func(t *testing.T) {
		r := newRig(t, func(l *tunnel.Limits) { l.MaxComputers = 1 })
		if s := reg(r, tunneltest.NewKey(), "id-a-00000000000001", "198.51.100.1"); s != 101 {
			t.Fatalf("first: %d", s)
		}
		if s := reg(r, tunneltest.NewKey(), "id-b-00000000000001", "198.51.100.2"); s != 503 {
			t.Fatalf("second: %d", s)
		}
	})
}

// The same /v1/tunnel entry serves open and closed batches; owning a host key is not enough to
// enroll it. A previously issued challenge grants nothing after an operator closes the batch.
func TestEnrollmentLifecycle(t *testing.T) {
	r := newRig(t, nil)
	const ip = "198.51.100.11"
	first := func(k tunneltest.Key) string {
		t.Helper()
		status, _, response := r.register(k.Authorization(now.Unix(), tunneltest.RandomID()), ip, nil)
		nonce := response.Header.Get("X-Dudu-Relay-Challenge")
		if status != 401 || nonce == "" {
			t.Fatalf("unknown host did not get a challenge: %d", status)
		}
		return nonce
	}
	answer := func(k tunneltest.Key, challenge string, batchKey []byte, want int) {
		t.Helper()
		auth, h := k.Enrollment(now.Unix(), challenge, "test", batchKey)
		if status, _, _ := r.register(auth, ip, h); status != want {
			t.Fatalf("proof: got %d, want %d", status, want)
		}
	}
	owner, other, neighbor := tunneltest.NewKey(), tunneltest.NewKey(), tunneltest.NewKey()
	answer(owner, first(owner), bytes.Repeat([]byte{0x38}, 32), 401)
	valid := first(owner)
	answer(other, valid, r.batchKey, 401)
	answer(owner, valid, r.batchKey, 101)
	answer(owner, valid, r.batchKey, 401)
	answer(neighbor, first(neighbor), r.batchKey, 101)
	pending := first(other)
	if err := r.st.SetBatchLimit(t.Context(), "test", 0); err != nil {
		t.Fatal(err)
	}
	answer(other, pending, r.batchKey, 401)
	if known, err := r.st.Enrolled(t.Context(), other.HostID(), other.Pub); err != nil || known {
		t.Fatal("closed batch enrolled a new host", err)
	}
	if status, _, _ := r.register(owner.Authorization(now.Unix(), tunneltest.RandomID()), ip, nil); status != 101 {
		t.Fatalf("known host after close: %d", status)
	}
	r.banned[owner.HostID()] = true
	if status, _, _ := r.register(owner.Authorization(now.Unix(), tunneltest.RandomID()), ip, nil); status != 403 {
		t.Fatalf("banned enrolled host: %d", status)
	}
	if status, _, _ := r.register(neighbor.Authorization(now.Unix(), tunneltest.RandomID()), ip, nil); status != 101 {
		t.Fatalf("another enrolled host on the same batch and IP: %d", status)
	}
	// The same new computer that the closed batch refused can enroll after updating its plugin.
	nextKey := bytes.Repeat([]byte{0x39}, 32)
	if err := r.st.AddBatch(t.Context(), "next", nextKey, 1); err != nil {
		t.Fatal(err)
	}
	auth, headers := other.Enrollment(now.Unix(), first(other), "next", nextKey)
	if status, _, _ := r.register(auth, ip, headers); status != 101 {
		t.Fatalf("new host enrolling through the next release: %d", status)
	}
}
