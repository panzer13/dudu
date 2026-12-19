package server

import (
	"testing"

	"github.com/weiwenhao/dudu/relay/internal/edge"
)

func TestAllowlistedHostConfiguration(t *testing.T) {
	const domain = "relay.example.test"
	read := func(value string) (Config, error) {
		return ConfigFromEnv(func(key string) (string, bool) {
			switch key {
			case "RELAY_DOMAIN":
				return domain, true
			case "RELAY_IMAGE_HOSTS":
				return value, true
			default:
				return "", false
			}
		})
	}
	const host = "aaaaaaaaaaaaaaaa"
	cfg, err := read("AAAAAAAAAAAAAAAA.RELAY.EXAMPLE.TEST., bbbbbbbbbbbbbbbb")
	policy := edge.Config{Mode: cfg.Mode, FullHosts: cfg.FullHosts}
	if err != nil || len(cfg.FullHosts) != 2 || policy.ModeForHost(host) != edge.ModeFull || policy.ModeForHost("cccccccccccccccc") != edge.ModeText {
		t.Fatalf("unexpected policy: %+v, %v", policy, err)
	}
	for _, invalid := range []string{
		domain, "*." + domain, "https://" + host + "." + domain,
		host + "." + domain + ":443", host + "." + domain + ".other",
		host + ".nested." + domain, "short", host + "." + domain + ",",
	} {
		if _, err := read(invalid); err == nil {
			t.Errorf("accepted %q as an exact computer hostname", invalid)
		}
	}
}
