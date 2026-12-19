package main

import (
	"bytes"
	"context"
	"encoding/hex"
	"fmt"
	"io"
	"net/netip"
	"os"
	"sort"
	"strconv"
	"text/tabwriter"
	"time"

	"github.com/weiwenhao/dudu/relay/internal/edge"
	"github.com/weiwenhao/dudu/relay/internal/enrollment"
	"github.com/weiwenhao/dudu/relay/internal/server"
	"github.com/weiwenhao/dudu/relay/internal/store"
	"github.com/weiwenhao/dudu/relay/internal/tunnel"
)

// admin runs one admin command against the database in RELAY_DATA.
func admin(cmd string, args []string, out io.Writer) error {
	cfg, err := server.ConfigFromEnv(os.LookupEnv)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	st, err := store.Open(cfg.DataDir)
	if err != nil {
		return err
	}
	defer st.Close()

	arity := func(min, max int) error {
		if len(args) < min || len(args) > max {
			return fmt.Errorf("%s: wrong number of arguments\n\n%s", cmd, usage)
		}
		return nil
	}
	hostArg := func() (string, error) {
		if !tunnel.ValidHostID(args[0]) {
			return "", fmt.Errorf("%q is not a hostId (16 characters of a-z and 2-7)", args[0])
		}
		return args[0], nil
	}
	ipArg := func() (string, error) {
		a, err := netip.ParseAddr(args[0])
		if err != nil {
			return "", fmt.Errorf("%q is not an IP address", args[0])
		}
		return edge.IPKey(a), nil
	}
	forArg := func() (time.Time, error) {
		if len(args) < 2 {
			return time.Time{}, nil
		}
		d, err := time.ParseDuration(args[1])
		if err != nil || d <= 0 {
			return time.Time{}, fmt.Errorf("%q is not a duration such as 24h", args[1])
		}
		return time.Now().Add(d), nil
	}

	switch cmd {
	case "add-batch", "batch-limit":
		if err := arity(2, 2); err != nil {
			return err
		}
		limit, err := strconv.Atoi(args[1])
		if err != nil || limit < 0 || (cmd == "add-batch" && limit == 0) || !enrollment.ValidBatch(args[0]) {
			return fmt.Errorf("invalid batch ID or hourly limit")
		}
		if cmd == "batch-limit" {
			return st.SetBatchLimit(ctx, args[0], limit)
		}
		// Provision only this release's derived key. The build seed stays with the publisher.
		info, err := os.Stdin.Stat()
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeCharDevice != 0 {
			return fmt.Errorf("supply the batch key through stdin")
		}
		input, err := io.ReadAll(io.LimitReader(os.Stdin, 129))
		if err != nil {
			return err
		}
		key, err := hex.DecodeString(string(bytes.TrimSpace(input)))
		if len(input) > 128 || err != nil || len(key) != 32 {
			return fmt.Errorf("expected a 32-byte hex batch key on stdin")
		}
		return st.AddBatch(ctx, args[0], key, limit)
	case "list-batches":
		if err := arity(0, 0); err != nil {
			return err
		}
		batches, err := st.Batches(ctx, time.Now())
		if err != nil {
			return err
		}
		tw := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
		fmt.Fprintln(tw, "BATCH\tLIMIT/HOUR\tNEW/LAST HOUR\tTOTAL")
		for _, b := range batches {
			fmt.Fprintf(tw, "%s\t%d\t%d\t%d\n", b.ID, b.Limit, b.LastHour, b.Total)
		}
		return tw.Flush()
	case "ban-host", "ban-ip":
		if err := arity(1, 2); err != nil {
			return err
		}
		kind, key := store.KindHost, ""
		if cmd == "ban-ip" {
			kind = store.KindIP
			key, err = ipArg()
		} else {
			key, err = hostArg()
		}
		if err != nil {
			return err
		}
		until, err := forArg()
		if err != nil {
			return err
		}
		if err := st.PutBan(ctx, store.Ban{Kind: kind, Key: key, Until: until, Reason: "admin"}); err != nil {
			return err
		}
		fmt.Fprintf(out, "banned %s %s%s\n", kind, key, untilText(until))
	case "unban-host", "unban-ip":
		if err := arity(1, 1); err != nil {
			return err
		}
		kind, key := store.KindHost, ""
		if cmd == "unban-ip" {
			kind = store.KindIP
			key, err = ipArg()
		} else {
			key, err = hostArg()
		}
		if err != nil {
			return err
		}
		ok, err := st.DeleteBan(ctx, kind, key)
		if err != nil {
			return err
		}
		if !ok {
			return fmt.Errorf("no ban on %s %s", kind, key)
		}
		fmt.Fprintf(out, "unbanned %s %s\n", kind, key)
	case "list-bans":
		if err := arity(0, 0); err != nil {
			return err
		}
		bans, err := st.Bans(ctx, time.Now())
		if err != nil {
			return err
		}
		tw := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
		fmt.Fprintln(tw, "KIND\tKEY\tUNTIL\tREASON\tSINCE")
		for _, b := range bans {
			until := "removed by hand only"
			if !b.Until.IsZero() {
				until = b.Until.UTC().Format(time.RFC3339)
			}
			fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\n", b.Kind, b.Key, until, b.Reason, b.Created.UTC().Format(time.RFC3339))
		}
		tw.Flush()
	case "quota":
		if err := arity(2, 2); err != nil {
			return err
		}
		host, err := hostArg()
		if err != nil {
			return err
		}
		if args[1] == "default" {
			if _, err := st.DeleteQuota(ctx, host); err != nil {
				return err
			}
			fmt.Fprintf(out, "%s is back on the default quota (%s a month)\n", host, byteText(cfg.Edge.HostMonth))
			return nil
		}
		n, err := server.ParseSize(args[1])
		if err != nil {
			return err
		}
		if n <= 0 {
			return fmt.Errorf("the quota must be above zero")
		}
		if err := st.SetQuota(ctx, host, n); err != nil {
			return err
		}
		fmt.Fprintf(out, "%s may use %s a month\n", host, byteText(n))
	case "stats":
		if err := arity(0, 0); err != nil {
			return err
		}
		return stats(ctx, st, cfg, out)
	}
	return nil
}

func untilText(t time.Time) string {
	if t.IsZero() {
		return " until it is removed"
	}
	return " until " + t.UTC().Format(time.RFC3339)
}

func byteText(n int64) string {
	const unit = 1000
	if n < unit {
		return fmt.Sprintf("%d B", n)
	}
	div, exp := int64(unit), 0
	for m := n / unit; m >= unit; m /= unit {
		div *= unit
		exp++
	}
	return fmt.Sprintf("%.1f %cB", float64(n)/float64(div), "kMGTPE"[exp])
}

func stats(ctx context.Context, st *store.Store, cfg server.Config, out io.Writer) error {
	month := edge.MonthKey(time.Now())
	usage, err := st.Usage(ctx, month)
	if err != nil {
		return err
	}
	quotas, err := st.Quotas(ctx)
	if err != nil {
		return err
	}
	bans, err := st.Bans(ctx, time.Now())
	if err != nil {
		return err
	}
	fmt.Fprintf(out, "month %s (UTC; counters are written every 30 seconds)\n", month)
	fmt.Fprintf(out, "service  %s of %s\n", byteText(usage[edge.GlobalKey]), byteText(cfg.Edge.GlobalMonth))
	type row struct {
		host  string
		bytes int64
	}
	var rows []row
	for h, n := range usage {
		if h != edge.GlobalKey {
			rows = append(rows, row{h, n})
		}
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].bytes > rows[j].bytes })
	fmt.Fprintf(out, "%d computers counted this month; the biggest:\n", len(rows))
	tw := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
	for i, r := range rows {
		if i == 10 {
			break
		}
		quota := cfg.Edge.HostMonth
		note := ""
		if q, ok := quotas[r.host]; ok {
			quota, note = q, " (set by hand)"
		}
		fmt.Fprintf(tw, "  %s\t%s\tof %s%s\n", r.host, byteText(r.bytes), byteText(quota), note)
	}
	tw.Flush()
	hosts, ips := 0, 0
	for _, b := range bans {
		if b.Kind == store.KindHost {
			hosts++
		} else {
			ips++
		}
	}
	fmt.Fprintf(out, "%d computer quotas set by hand, %d computers banned, %d addresses banned\n", len(quotas), hosts, ips)
	return nil
}
