// Package tunneltest is a stand-in for a Dudu plugin, for tests: it registers with Relay over a
// real socket and then serves HTTP/2 on the upgraded connection, the way the plugin does.
package tunneltest

import (
	"bufio"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"net"
	"net/http"
	"strconv"

	"golang.org/x/net/http2"

	"github.com/weiwenhao/dudu/relay/internal/enrollment"
	"github.com/weiwenhao/dudu/relay/internal/tunnel"
)

// Key is a computer's identity.
type Key struct {
	Pub  ed25519.PublicKey
	Priv ed25519.PrivateKey
}

// NewKey makes a random identity.
func NewKey() Key {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		panic(err)
	}
	return Key{Pub: pub, Priv: priv}
}

// KeyFromSeed makes the identity a 32-byte seed stands for.
func KeyFromSeed(seed []byte) Key {
	priv := ed25519.NewKeyFromSeed(seed)
	return Key{Pub: priv.Public().(ed25519.PublicKey), Priv: priv}
}

// HostID is the computer's name.
func (k Key) HostID() string { return tunnel.HostID(k.Pub) }

// RandomID is a fresh registration id: 16 random bytes in base64url.
func RandomID() string {
	b := make([]byte, 16)
	rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

// Authorization is the header of a registration made at unix time ts with the given id.
func (k Key) Authorization(ts int64, id string) string {
	enc := base64.RawURLEncoding
	sig := ed25519.Sign(k.Priv, []byte(tunnel.SignedString(strconv.FormatInt(ts, 10), id)))
	return tunnel.AuthScheme + " v=1,pub=" + enc.EncodeToString(k.Pub) + ",ts=" + strconv.FormatInt(ts, 10) +
		",id=" + id + ",sig=" + enc.EncodeToString(sig)
}

// Enrollment answers the server's challenge using an isolated test batch.
func (k Key) Enrollment(ts int64, challenge, batch string, batchKey []byte) (string, http.Header) {
	header := make(http.Header)
	header.Set("X-Dudu-Relay-Batch", batch)
	header.Set("X-Dudu-Relay-Proof", enrollment.Proof(batchKey, batch, base64.RawURLEncoding.EncodeToString(k.Pub), challenge))
	return k.Authorization(ts, "enroll."+challenge), header
}

// Computer is a registered (or refused) connection.
type Computer struct {
	Conn   net.Conn
	Reader *bufio.Reader
}

// Register sends a registration to the relay listening at addr, as the root domain's /v1/tunnel.
// extra headers are added to the request; the relay's answer is returned, and with a 101 the
// connection is ready for Serve.
func Register(addr, domain, authorization string, extra http.Header) (*Computer, *http.Response, error) {
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		return nil, nil, err
	}
	req, err := http.NewRequest(http.MethodPost, "http://"+domain+tunnel.Path, nil)
	if err != nil {
		conn.Close()
		return nil, nil, err
	}
	req.Header.Set("Connection", "Upgrade")
	req.Header.Set("Upgrade", tunnel.UpgradeToken)
	if authorization != "" {
		req.Header.Set("Authorization", authorization)
	}
	for k, vv := range extra {
		for _, v := range vv {
			req.Header.Add(k, v)
		}
	}
	if err := req.Write(conn); err != nil {
		conn.Close()
		return nil, nil, err
	}
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, req)
	if err != nil {
		conn.Close()
		return nil, nil, err
	}
	return &Computer{Conn: conn, Reader: br}, resp, nil
}

// Serve answers HTTP/2 requests on the connection with h until the connection closes.
func (c *Computer) Serve(h http.Handler) {
	(&http2.Server{}).ServeConn(readerConn{c.Conn, c.Reader}, &http2.ServeConnOpts{Handler: h})
}

// readerConn reads through the buffered reader, which may already hold bytes of what followed the 101.
type readerConn struct {
	net.Conn
	r *bufio.Reader
}

func (c readerConn) Read(p []byte) (int, error) { return c.r.Read(p) }
