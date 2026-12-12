package tunnel

import (
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/weiwenhao/dudu/relay/internal/enrollment"
	"github.com/weiwenhao/dudu/relay/internal/store"
)

// The dot reserves this signed ID format exclusively for enrollment. A proof cannot be
// replayed as an ordinary connect after a restart (which also changes challengeKey).
const enrollmentIDPrefix = "enroll."
const challengeHeader = "X-Dudu-Relay-Challenge"
const batchHeader = "X-Dudu-Relay-Batch"
const proofHeader = "X-Dudu-Relay-Proof"

func (e *Endpoint) challengeTag(pub ed25519.PublicKey, payload []byte) []byte {
	m := hmac.New(sha256.New, e.challengeKey[:])
	m.Write(pub)
	m.Write(payload)
	return m.Sum(nil)[:16]
}

func (e *Endpoint) challenge(pub ed25519.PublicKey, now time.Time) string {
	var token [40]byte
	binary.BigEndian.PutUint64(token[:8], uint64(now.Unix()))
	rand.Read(token[8:24])
	copy(token[24:], e.challengeTag(pub, token[:24]))
	return base64.RawURLEncoding.EncodeToString(token[:])
}

func (e *Endpoint) validChallenge(pub ed25519.PublicKey, challenge string, now time.Time) bool {
	token, err := base64.RawURLEncoding.Strict().DecodeString(challenge)
	if err != nil || len(token) != 40 {
		return false
	}
	issued := int64(binary.BigEndian.Uint64(token[:8]))
	return issued <= now.Unix() && issued >= now.Add(-time.Minute).Unix() && hmac.Equal(e.challengeTag(pub, token[:24]), token[24:])
}

var errEnrollmentAuth = errors.New("invalid enrollment proof")

// Called only after host signature, clock, replay and ban checks. A durable enrollment is keyed
// by the entire public key; neither old usage rows nor the image allowlist grant admission.
func (e *Endpoint) authorizeEnrollment(w http.ResponseWriter, r *http.Request, auth Auth, host, ip string, now time.Time) error {
	if e.cfg.LegacyRegistration {
		if !e.cfg.Registry.allowNew(ip, host, now) {
			return ErrTooManyNew
		}
		return nil
	}
	challenge, proving := strings.CutPrefix(auth.ID, enrollmentIDPrefix)
	if proving && !e.validChallenge(auth.Pub, challenge, now) {
		return errEnrollmentAuth
	}
	known, err := e.cfg.Enrollments.Enrolled(r.Context(), host, auth.Pub)
	if err != nil || known {
		return err
	}
	if !proving {
		w.Header().Set(challengeHeader, e.challenge(auth.Pub, now))
		return errEnrollmentAuth
	}
	batch, proof := r.Header.Get(batchHeader), r.Header.Get(proofHeader)
	if len(r.Header.Values(batchHeader)) != 1 || len(r.Header.Values(proofHeader)) != 1 || !enrollment.ValidBatch(batch) || len(proof) != 43 {
		return errEnrollmentAuth
	}
	key, err := e.cfg.Enrollments.BatchKey(r.Context(), batch)
	if err != nil {
		return err
	}
	pub := base64.RawURLEncoding.EncodeToString(auth.Pub)
	if !hmac.Equal([]byte(proof), []byte(enrollment.Proof(key, batch, pub, challenge))) {
		return errEnrollmentAuth
	}
	if !e.cfg.Registry.allowNew(ip, host, now) {
		return ErrTooManyNew
	}
	return e.cfg.Enrollments.RecordEnrollment(r.Context(), host, auth.Pub, batch, key, now)
}

func (e *Endpoint) checkEnrollment(w http.ResponseWriter, r *http.Request, auth Auth, host, ip string, now time.Time) bool {
	err := e.authorizeEnrollment(w, r, auth, host, ip, now)
	switch {
	case err == nil:
		return true
	case errors.Is(err, errEnrollmentAuth), errors.Is(err, store.ErrBatchClosed):
		if w.Header().Get(challengeHeader) == "" {
			e.cfg.Registry.rejAuth.Add(1)
		}
		reject(w, http.StatusUnauthorized, "RELAY_AUTH", "Authorization failed.", 0)
	case errors.Is(err, store.ErrBatchLimit), errors.Is(err, ErrTooManyNew):
		e.cfg.Registry.rejLimit.Add(1)
		if errors.Is(err, store.ErrBatchLimit) {
			e.cfg.Registry.newBatchLimited.Add(1)
		} else {
			e.cfg.Registry.newSourceLimited.Add(1)
		}
		reject(w, http.StatusTooManyRequests, "RATE_LIMITED", "Enrollment is rate limited.", 60)
	default:
		e.cfg.Log.Error("checking enrollment failed", "err", err)
		reject(w, http.StatusServiceUnavailable, "UNAVAILABLE", "Enrollment is unavailable.", 30)
	}
	return false
}
