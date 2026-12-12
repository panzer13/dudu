package edge

import (
	"net/http"
	"strings"
)

// tokenLen is the length of every Dudu credential: 32 random bytes in unpadded base64url.
const tokenLen = 43

func isToken(s string) bool {
	if len(s) != tokenLen {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9', c == '-', c == '_':
		default:
			return false
		}
	}
	return true
}

// bearerToken is the plugin's own check, repeated here as a gate: exactly one Authorization
// header, "Bearer " and 43 characters of base64url. Whether the token is a real one is the
// plugin's to say; Relay only turns away what could not be a Dudu request at all.
func bearerToken(h http.Header) (string, bool) {
	v := h["Authorization"]
	if len(v) != 1 {
		return "", false
	}
	const prefix = "Bearer "
	s := v[0]
	if len(s) != len(prefix)+tokenLen || s[:len(prefix)] != prefix {
		return "", false
	}
	t := s[len(prefix):]
	return t, isToken(t)
}

// uiCookie finds the page session cookie: exactly one dudu_ui=<43 characters> among the cookies sent.
func uiCookie(h http.Header) (string, bool) {
	var found string
	n := 0
	for _, line := range h["Cookie"] {
		for _, part := range strings.Split(line, ";") {
			if v, ok := strings.CutPrefix(strings.TrimSpace(part), "dudu_ui="); ok {
				n++
				found = v
			}
		}
	}
	return found, n == 1 && isToken(found)
}
