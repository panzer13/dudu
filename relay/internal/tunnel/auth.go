// Package tunnel is the computers' side of Relay: a computer proves it owns a key, upgrades its
// connection, and from then on Relay is the HTTP/2 client on that connection and the computer the
// HTTP/2 server. This package checks the proof, keeps the connections, and watches that they live.
package tunnel

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base32"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"strconv"
	"strings"
)

// Protocol values, fixed by docs/relay.md.
const (
	UpgradeToken = "dudu-tunnel"
	AuthScheme   = "Dudu-Relay"
	Path         = "/v1/tunnel"
	signedPrefix = "dudu-relay-v1\nPOST\n" + Path + "\n"
)

var errAuth = errors.New("bad authorization")

// HostID is the name of a computer: the first 16 characters of the lowercase RFC 4648 base32 (no
// padding) of the SHA-256 of its 32-byte Ed25519 public key. Nobody can take another's name,
// because the name is a hash of the key that signs the registration.
func HostID(pub ed25519.PublicKey) string {
	sum := sha256.Sum256(pub)
	s := strings.ToLower(base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(sum[:]))
	return s[:16]
}

// ValidHostID reports whether s has the shape of a HostID.
func ValidHostID(s string) bool {
	if len(s) != 16 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= 'a' && c <= 'z') && !(c >= '2' && c <= '7') {
			return false
		}
	}
	return true
}

// HostLabel is what logs say instead of a HostID: a short hash of it.
func HostLabel(hostID string) string {
	sum := sha256.Sum256([]byte(hostID))
	return hex.EncodeToString(sum[:4])
}

// Auth is a parsed registration header.
type Auth struct {
	Pub    ed25519.PublicKey
	TS     int64
	TSText string
	ID     string
	Sig    []byte
}

// SignedString is what the computer signs: the method, the path, the time and a random id, so a
// signature is good for this one registration only.
func SignedString(tsText, id string) string { return signedPrefix + tsText + "\n" + id }

// Verify checks the signature.
func (a Auth) Verify() bool {
	return ed25519.Verify(a.Pub, []byte(SignedString(a.TSText, a.ID)), a.Sig)
}

func validID(id string) bool {
	if challenge, ok := strings.CutPrefix(id, enrollmentIDPrefix); ok {
		if len(challenge) != 54 {
			return false
		}
		id = challenge
	}
	if len(id) < 16 || len(id) > 64 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9', c == '-', c == '_':
		default:
			return false
		}
	}
	return true
}

// ParseAuthorization reads "Dudu-Relay v=1,pub=…,ts=…,id=…,sig=…". It is strict: exactly those
// five fields, canonical encodings, nothing left over, so that the string that was signed is the
// string that was parsed.
func ParseAuthorization(header string) (Auth, error) {
	rest, ok := strings.CutPrefix(header, AuthScheme+" ")
	if !ok || len(header) > 512 {
		return Auth{}, errAuth
	}
	fields := make(map[string]string, 5)
	for _, part := range strings.Split(rest, ",") {
		k, v, ok := strings.Cut(strings.TrimSpace(part), "=")
		if !ok || v == "" {
			return Auth{}, errAuth
		}
		if _, dup := fields[k]; dup {
			return Auth{}, errAuth
		}
		fields[k] = v
	}
	if len(fields) != 5 || fields["v"] != "1" {
		return Auth{}, errAuth
	}
	enc := base64.RawURLEncoding.Strict()
	pub, err := enc.DecodeString(fields["pub"])
	if err != nil || len(pub) != ed25519.PublicKeySize {
		return Auth{}, errAuth
	}
	sig, err := enc.DecodeString(fields["sig"])
	if err != nil || len(sig) != ed25519.SignatureSize {
		return Auth{}, errAuth
	}
	tsText := fields["ts"]
	ts, err := strconv.ParseInt(tsText, 10, 64)
	if err != nil || ts < 0 || strconv.FormatInt(ts, 10) != tsText {
		return Auth{}, errAuth
	}
	id := fields["id"]
	if !validID(id) {
		return Auth{}, errAuth
	}
	return Auth{Pub: pub, TS: ts, TSText: tsText, ID: id, Sig: sig}, nil
}
