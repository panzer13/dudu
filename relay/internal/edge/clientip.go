package edge

import (
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"strings"
)

// DefaultTrustedProxies are the peers whose X-Forwarded-For is believed: loopback and the private
// ranges a Docker network (or the host's nginx reaching a published port) comes from.
var DefaultTrustedProxies = mustPrefixes(
	"127.0.0.0/8", "::1/128",
	"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7",
)

func mustPrefixes(list ...string) []netip.Prefix {
	out, err := ParsePrefixes(strings.Join(list, ","))
	if err != nil {
		panic(err)
	}
	return out
}

// ParsePrefixes reads a comma separated list of CIDRs or single addresses.
func ParsePrefixes(list string) ([]netip.Prefix, error) {
	var out []netip.Prefix
	for _, item := range strings.Split(list, ",") {
		item = strings.TrimSpace(item)
		if item == "" {
			continue
		}
		if p, err := netip.ParsePrefix(item); err == nil {
			out = append(out, p.Masked())
			continue
		}
		a, err := netip.ParseAddr(item)
		if err != nil {
			return nil, fmt.Errorf("%q is not an address or a CIDR", item)
		}
		out = append(out, netip.PrefixFrom(a.Unmap(), a.Unmap().BitLen()))
	}
	return out, nil
}

// Client is where a request really came from.
type Client struct {
	Addr netip.Addr
	// Key is what limits and bans are counted on: the IPv4 address, or the /64 an IPv6 address
	// belongs to (one subscriber normally holds a whole /64, so counting single addresses is free evasion).
	Key string
}

// IPKey normalises an address into the key used for per-source limits and bans.
func IPKey(a netip.Addr) string {
	a = a.Unmap().WithZone("")
	if a.Is4() {
		return a.String()
	}
	p, err := a.Prefix(64)
	if err != nil {
		return a.String()
	}
	return p.String()
}

func trusted(list []netip.Prefix, a netip.Addr) bool {
	a = a.Unmap()
	for _, p := range list {
		if p.Contains(a) {
			return true
		}
	}
	return false
}

// ClientOf finds the source address. X-Forwarded-For is only read when the connection itself comes
// from a trusted proxy, and is walked from the right: the last entries are the ones the trusted
// proxies appended, everything left of the first untrusted one is whatever the client claimed.
func ClientOf(r *http.Request, proxies []netip.Prefix) Client {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	remote, err := netip.ParseAddr(host)
	if err != nil {
		return Client{Key: "unknown"}
	}
	remote = remote.Unmap().WithZone("")
	addr := remote
	if trusted(proxies, remote) {
		chain := strings.Split(strings.Join(r.Header.Values("X-Forwarded-For"), ","), ",")
		for i := len(chain) - 1; i >= 0; i-- {
			a, err := netip.ParseAddr(strings.TrimSpace(chain[i]))
			if err != nil {
				break
			}
			a = a.Unmap().WithZone("")
			addr = a
			if !trusted(proxies, a) {
				break
			}
		}
	}
	return Client{Addr: addr, Key: IPKey(addr)}
}
