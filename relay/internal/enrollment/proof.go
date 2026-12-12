// Package enrollment defines the wire proof shared by Relay and the native release helper.
// A batch key can introduce new identities. It never replaces a computer's own signature.
package enrollment

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"regexp"
)

var batchName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`)

func ValidBatch(batch string) bool { return batchName.MatchString(batch) }

func Proof(key []byte, batch, publicKey, challenge string) string {
	h := hmac.New(sha256.New, key)
	h.Write([]byte("dudu-relay-enroll-v1\n" + batch + "\n" + publicKey + "\n" + challenge))
	return base64.RawURLEncoding.EncodeToString(h.Sum(nil))
}
