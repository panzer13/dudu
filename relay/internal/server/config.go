// Package server wires Relay together: configuration from the environment, the database, the
// public listener (plain HTTP; nginx in front terminates TLS) and the local admin listener.
package server

import (
	"fmt"
	"log/slog"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"github.com/weiwenhao/dudu/relay/internal/edge"
	"github.com/weiwenhao/dudu/relay/internal/tunnel"
)

// DefaultDomain is the root domain of the Relay the apps and the plugin have built in.
const DefaultDomain = "dudu-relay.nature-lang.cn"

// Config is everything Relay is told.
type Config struct {
	Listen             string // public listener, plain HTTP
	Admin              string // local admin listener; empty turns it off
	Domain             string
	Mode               edge.Mode
	FullHosts          map[string]struct{}
	DataDir            string
	TrustedProxies     []netip.Prefix
	LegacyRegistration bool
	LogLevel           slog.Level
	LogFormat          string // "text" or "json"
	Edge               edge.Limits
	Tunnel             tunnel.Limits
}

// DefaultConfig is what Relay runs with when the environment says nothing.
func DefaultConfig() Config {
	return Config{
		Listen:         "127.0.0.1:8080",
		Admin:          "127.0.0.1:8081",
		Domain:         DefaultDomain,
		Mode:           edge.ModeText,
		DataDir:        "./data",
		TrustedProxies: edge.DefaultTrustedProxies,
		LogLevel:       slog.LevelInfo,
		LogFormat:      "text",
		Edge:           edge.DefaultLimits(),
		Tunnel:         tunnel.DefaultLimits(),
	}
}

// Lookup reads one environment variable (os.LookupEnv).
type Lookup func(key string) (string, bool)

// ConfigFromEnv reads the RELAY_* variables over the defaults. A value that does not parse is an
// error; Relay does not start on a setting it cannot read.
func ConfigFromEnv(env Lookup) (Config, error) {
	c := DefaultConfig()
	var errs []string
	fail := func(key string, err error) { errs = append(errs, fmt.Sprintf("%s: %v", key, err)) }

	str := func(key string, dst *string) {
		if v, ok := env(key); ok {
			*dst = strings.TrimSpace(v)
		}
	}
	each := func(key string, parse func(string) error) {
		if v, ok := env(key); ok && strings.TrimSpace(v) != "" {
			if err := parse(strings.TrimSpace(v)); err != nil {
				fail(key, err)
			}
		}
	}
	size := func(key string, dst *int64) {
		each(key, func(v string) error {
			n, err := ParseSize(v)
			if err == nil && n <= 0 {
				err = fmt.Errorf("must be above zero")
			}
			*dst = pick(err, n, *dst)
			return err
		})
	}
	intSize := func(key string, dst *int) {
		each(key, func(v string) error {
			n, err := ParseSize(v)
			if err == nil && (n <= 0 || n > 1<<31) {
				err = fmt.Errorf("out of range")
			}
			*dst = int(pick(err, n, int64(*dst)))
			return err
		})
	}
	rate := func(key string, dst *int64) {
		each(key, func(v string) error {
			n, err := ParseBitrate(v)
			*dst = pick(err, n, *dst)
			return err
		})
	}
	count := func(key string, dst *int) {
		each(key, func(v string) error {
			n, err := strconv.Atoi(v)
			if err == nil && n <= 0 {
				err = fmt.Errorf("must be above zero")
			}
			*dst = int(pick(err, int64(n), int64(*dst)))
			return err
		})
	}
	dur := func(key string, dst *time.Duration) {
		each(key, func(v string) error {
			d, err := time.ParseDuration(v)
			if err == nil && d <= 0 {
				err = fmt.Errorf("must be above zero")
			}
			if err == nil {
				*dst = d
			}
			return err
		})
	}
	perMinute := func(key string, dst *float64) {
		each(key, func(v string) error {
			n, err := strconv.Atoi(v)
			if err == nil && n <= 0 {
				err = fmt.Errorf("must be above zero")
			}
			if err == nil {
				*dst = float64(n) / 60
			}
			return err
		})
	}

	str("RELAY_LISTEN", &c.Listen)
	str("RELAY_ADMIN", &c.Admin)
	str("RELAY_DOMAIN", &c.Domain)
	str("RELAY_DATA", &c.DataDir)
	str("RELAY_LOG_FORMAT", &c.LogFormat)
	if v, ok := env("RELAY_MODE"); ok && strings.TrimSpace(v) != "" {
		switch m := edge.Mode(strings.ToLower(strings.TrimSpace(v))); m {
		case edge.ModeText, edge.ModeFull:
			c.Mode = m
		default:
			fail("RELAY_MODE", fmt.Errorf("must be text or full"))
		}
	}
	each("RELAY_IMAGE_HOSTS", func(v string) error {
		suffix := "." + strings.ToLower(strings.TrimSuffix(c.Domain, "."))
		hosts := make(map[string]struct{})
		for _, name := range strings.Split(v, ",") {
			host := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(name), "."))
			id := strings.TrimSuffix(host, suffix)
			if !tunnel.ValidHostID(id) {
				return fmt.Errorf("%q must be a computer ID or an exact computer hostname under %s", host, c.Domain)
			}
			hosts[id] = struct{}{}
		}
		c.FullHosts = hosts
		return nil
	})
	each("RELAY_ENROLLMENT", func(v string) error {
		switch v {
		case "required":
		case "legacy":
			c.LegacyRegistration = true
		default:
			return fmt.Errorf("must be required or legacy")
		}
		return nil
	})
	each("RELAY_TRUSTED_PROXIES", func(v string) error {
		p, err := edge.ParsePrefixes(v)
		if err == nil {
			c.TrustedProxies = p
		}
		return err
	})
	each("RELAY_LOG_LEVEL", func(v string) error { return c.LogLevel.UnmarshalText([]byte(v)) })

	l := &c.Edge
	rate("RELAY_RATE_GLOBAL", &l.GlobalRate)
	rate("RELAY_RATE_HOST", &l.HostRate)
	rate("RELAY_RATE_PHONE", &l.PhoneRate)
	intSize("RELAY_BURST_GLOBAL", &l.GlobalBurst)
	intSize("RELAY_BURST_HOST", &l.HostBurst)
	intSize("RELAY_BURST_PHONE", &l.PhoneBurst)
	size("RELAY_QUOTA_GLOBAL", &l.GlobalMonth)
	size("RELAY_QUOTA_HOST", &l.HostMonth)
	count("RELAY_HOST_CONCURRENT", &l.HostConcurrent)
	count("RELAY_HOST_TRANSFERS", &l.HostTransfers)
	count("RELAY_BAN_AFTER", &l.BanAfter)
	dur("RELAY_BAN_WINDOW", &l.BanWindow)
	dur("RELAY_BAN_FOR", &l.BanFor)
	dur("RELAY_IDLE_TIMEOUT", &l.IdleTimeout)
	size("RELAY_MAX_BODY", &l.MaxBody)
	size("RELAY_TEXT_REQUEST_MAX", &l.TextRequest)
	size("RELAY_TEXT_RESPONSE_MAX", &l.TextResponse)
	perMinute("RELAY_SHAPE_PER_MINUTE", &l.ShapeRate)
	perMinute("RELAY_ANON_PER_MINUTE", &l.AnonRate)
	perMinute("RELAY_TUNNEL_PER_MINUTE", &l.TunnelRate)

	t := &c.Tunnel
	count("RELAY_MAX_COMPUTERS", &t.MaxComputers)
	count("RELAY_MAX_PER_IP", &t.MaxPerIP)
	count("RELAY_NEW_PER_HOUR", &t.NewPerHour)
	dur("RELAY_PING_EVERY", &t.PingEvery)
	dur("RELAY_PING_TIMEOUT", &t.PingTimeout)

	if c.Domain == "" {
		fail("RELAY_DOMAIN", fmt.Errorf("must not be empty"))
	}
	if c.DataDir == "" {
		fail("RELAY_DATA", fmt.Errorf("must not be empty"))
	}
	if c.LogFormat != "text" && c.LogFormat != "json" {
		fail("RELAY_LOG_FORMAT", fmt.Errorf("must be text or json"))
	}
	if len(errs) > 0 {
		return c, fmt.Errorf("invalid configuration:\n  %s", strings.Join(errs, "\n  "))
	}
	return c, nil
}

func pick[T any](err error, v, old T) T {
	if err != nil {
		return old
	}
	return v
}

// ParseSize reads a byte count: "4096", "128MiB", "5GB". KB, MB, GB, TB are powers of ten;
// KiB, MiB, GiB, TiB are powers of two.
func ParseSize(s string) (int64, error) {
	num, unit := splitUnit(s)
	mult := map[string]float64{
		"": 1, "b": 1,
		"kb": 1e3, "mb": 1e6, "gb": 1e9, "tb": 1e12,
		"kib": 1 << 10, "mib": 1 << 20, "gib": 1 << 30, "tib": 1 << 40,
	}
	m, ok := mult[strings.ToLower(unit)]
	if !ok {
		return 0, fmt.Errorf("unknown unit %q in %q", unit, s)
	}
	f, err := strconv.ParseFloat(num, 64)
	if err != nil || f < 0 {
		return 0, fmt.Errorf("%q is not a size", s)
	}
	return int64(f * m), nil
}

// ParseBitrate reads a speed in bits per second: "512Kbit", "2Mbit", "1000000". 0 means no limit.
func ParseBitrate(s string) (int64, error) {
	num, unit := splitUnit(s)
	unit = strings.TrimSuffix(strings.ToLower(unit), "/s")
	mult := map[string]float64{
		"": 1, "bit": 1, "bps": 1,
		"kbit": 1e3, "kbps": 1e3, "mbit": 1e6, "mbps": 1e6, "gbit": 1e9, "gbps": 1e9,
	}
	m, ok := mult[unit]
	if !ok {
		return 0, fmt.Errorf("unknown unit in %q (use Kbit or Mbit)", s)
	}
	f, err := strconv.ParseFloat(num, 64)
	if err != nil || f < 0 {
		return 0, fmt.Errorf("%q is not a speed", s)
	}
	return int64(f * m), nil
}

func splitUnit(s string) (num, unit string) {
	s = strings.TrimSpace(s)
	i := len(s)
	for i > 0 && !(s[i-1] >= '0' && s[i-1] <= '9') && s[i-1] != '.' {
		i--
	}
	return strings.TrimSpace(s[:i]), strings.TrimSpace(s[i:])
}
