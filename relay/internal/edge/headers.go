package edge

import (
	"net/http"
	"strings"
)

// Hop-by-hop headers belong to one connection and are never forwarded (RFC 9110 7.6.1); Expect is
// dropped with them because the 100-continue exchange is between the phone and Relay only.
var hopByHop = map[string]bool{
	"Connection":          true,
	"Proxy-Connection":    true,
	"Keep-Alive":          true,
	"Proxy-Authenticate":  true,
	"Proxy-Authorization": true,
	"Te":                  true,
	"Trailer":             true,
	"Transfer-Encoding":   true,
	"Upgrade":             true,
	"Expect":              true,
}

// namedInConnection returns the extra headers the sender declared hop-by-hop in Connection.
func namedInConnection(h http.Header) map[string]bool {
	var out map[string]bool
	for _, v := range h.Values("Connection") {
		for _, name := range strings.Split(v, ",") {
			name = strings.TrimSpace(name)
			if name == "" {
				continue
			}
			if out == nil {
				out = map[string]bool{}
			}
			out[http.CanonicalHeaderKey(name)] = true
		}
	}
	return out
}

// isIdentityHeader are the headers that say who is behind Relay. The computer must not see them
// (it has no use for a phone's address) and, above all, the phone must not be able to forge the
// ones Relay itself may one day add.
func isIdentityHeader(canonical string) bool {
	l := strings.ToLower(canonical)
	return strings.HasPrefix(l, "x-forwarded-") || strings.HasPrefix(l, "x-dudu-relay") ||
		l == "forwarded" || l == "x-real-ip"
}

// requestHeaders is what goes to the computer: everything the phone sent except hop-by-hop and
// identity headers. Host travels as :authority, not as a header.
func requestHeaders(in http.Header) http.Header {
	extra := namedInConnection(in)
	out := make(http.Header, len(in))
	for k, vv := range in {
		ck := http.CanonicalHeaderKey(k)
		if ck == "Host" || hopByHop[ck] || extra[ck] || isIdentityHeader(ck) {
			continue
		}
		out[ck] = append([]string(nil), vv...)
	}
	if _, ok := out["User-Agent"]; !ok {
		out["User-Agent"] = []string{""} // as sent: none, rather than the HTTP/2 client's own
	}
	return out
}

// copyResponseHeaders puts the computer's answer headers on the phone's response.
func copyResponseHeaders(dst, src http.Header) {
	extra := namedInConnection(src)
	for k, vv := range src {
		ck := http.CanonicalHeaderKey(k)
		if hopByHop[ck] || extra[ck] {
			continue
		}
		if ck == "Set-Cookie" {
			for _, v := range vv {
				dst.Add(ck, stripCookieDomain(v))
			}
			continue
		}
		dst[ck] = append([]string(nil), vv...)
	}
	dst.Set("X-Content-Type-Options", "nosniff")
}

// stripCookieDomain removes the Domain attribute. Without it a cookie belongs to exactly the host
// that set it; with it, one computer could plant cookies on every sibling <hostId>.<domain> origin
// (or on the whole domain), which is what the per-computer origin is there to prevent.
func stripCookieDomain(v string) string {
	parts := strings.Split(v, ";")
	out := parts[:1] // the name=value pair always stays
	for _, p := range parts[1:] {
		name, _, _ := strings.Cut(p, "=")
		if strings.EqualFold(strings.TrimSpace(name), "domain") {
			continue
		}
		out = append(out, p)
	}
	return strings.Join(out, ";")
}
