// Command dudu-relay is the Dudu Relay server. With no arguments it serves; the other subcommands
// are the health check Docker uses and the admin commands, which work on the same SQLite file the
// running server uses (the server picks changes up within 5 seconds).
package main

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/weiwenhao/dudu/relay/internal/server"
)

const usage = `Usage: dudu-relay [command]

  serve                        run the relay (the default; configured by RELAY_* environment variables)
  healthcheck                  exit 0 when the local relay answers /healthz (for Docker's HEALTHCHECK)

Admin commands (they use RELAY_DATA; a running relay notices within 5 seconds):
  add-batch <id> <new-per-hour>   add a release; read its 64-hex-digit derived batch key from stdin
  batch-limit <id> <new-per-hour> change its hourly enrollment limit (0 closes new enrollments)
  list-batches                    list each release's hourly limit, recent and total enrollments
  ban-host <hostId> [duration]    refuse a computer and drop its connection (no duration: until removed)
  unban-host <hostId>
  ban-ip <address> [duration]     refuse a source address (an IPv6 address bans its whole /64)
  unban-ip <address>
  list-bans
  quota <hostId> <size|default>   set a computer's monthly traffic quota, e.g. 20GB
  stats                           this month's traffic, the biggest computers, quotas and bans
`

func main() {
	cmd, args := "serve", os.Args[1:]
	if len(args) > 0 {
		cmd, args = args[0], args[1:]
	}
	var err error
	switch cmd {
	case "serve":
		err = serve()
	case "healthcheck":
		err = healthcheck()
	case "add-batch", "batch-limit", "list-batches", "ban-host", "unban-host", "ban-ip", "unban-ip", "list-bans", "quota", "stats":
		err = admin(cmd, args, os.Stdout)
	case "help", "-h", "--help":
		fmt.Print(usage)
		return
	default:
		fmt.Fprintf(os.Stderr, "dudu-relay: unknown command %q\n\n%s", cmd, usage)
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "dudu-relay: %v\n", err)
		os.Exit(1)
	}
}

func serve() error {
	cfg, err := server.ConfigFromEnv(os.LookupEnv)
	if err != nil {
		return err
	}
	log := server.NewLogger(cfg)
	srv, err := server.New(cfg, log)
	if err != nil {
		return err
	}
	log.Info("relay started", "listen", srv.Addr(), "admin", srv.AdminAddr(), "domain", cfg.Domain, "mode", string(cfg.Mode), "data", cfg.DataDir)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	err = srv.Serve(ctx)
	log.Info("relay stopped")
	return err
}

// healthcheck asks the local listener for /healthz, as the root domain (the way nginx would).
func healthcheck() error {
	cfg, err := server.ConfigFromEnv(os.LookupEnv)
	if err != nil {
		return err
	}
	host, port, err := net.SplitHostPort(cfg.Listen)
	if err != nil {
		return fmt.Errorf("RELAY_LISTEN: %w", err)
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	req, err := http.NewRequest(http.MethodGet, "http://"+net.JoinHostPort(host, port)+"/healthz", nil)
	if err != nil {
		return err
	}
	req.Host = cfg.Domain
	client := &http.Client{Timeout: 3 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("healthz answered %s", strings.TrimSpace(resp.Status))
	}
	return nil
}
