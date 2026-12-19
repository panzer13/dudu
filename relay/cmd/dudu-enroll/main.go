// dudu-enroll produces only a short-lived, origin-specific tunnel enrollment proof.
// Its inputs are public. The release seed and the desktop's private key never enter it.
package main

import (
	"encoding/base64"
	"fmt"
	"os"

	"github.com/weiwenhao/dudu/relay/internal/enrollment"
)

func main() {
	if len(os.Args) != 4 || len(key) != 32 || !enrollment.ValidBatch(batch) || os.Args[1] != origin {
		os.Exit(1)
	}
	pub, challenge := os.Args[2], os.Args[3]
	if !encodedSize(pub, 32) || !encodedSize(challenge, 40) {
		os.Exit(1)
	}
	fmt.Println(batch, enrollment.Proof(key, batch, pub, challenge))
}

func encodedSize(s string, size int) bool {
	enc := base64.RawURLEncoding.Strict()
	if len(s) != enc.EncodedLen(size) {
		return false
	}
	b, err := enc.DecodeString(s)
	return err == nil && len(b) == size
}
