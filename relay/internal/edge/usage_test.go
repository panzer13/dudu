package edge_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/weiwenhao/dudu/relay/internal/edge"
	"github.com/weiwenhao/dudu/relay/internal/store"
)

type retryUsageStore struct {
	*store.Store
	failMonth string
}

func (s *retryUsageStore) AddUsage(ctx context.Context, month string, delta map[string]int64) error {
	if month == s.failMonth {
		s.failMonth = ""
		return errors.New("simulated write failure")
	}
	return s.Store.AddUsage(ctx, month, delta)
}

func TestUsageAcrossMonthBoundary(t *testing.T) {
	db, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	now := time.Date(2026, 12, 31, 23, 59, 59, 0, time.UTC)
	st := &retryUsageStore{Store: db, failMonth: "2026-12"}
	usage := edge.NewUsage(st, 1000, 1000, func() time.Time { return now })
	ongoing := usage.Meter(hostA)
	if !ongoing.Add(1000) || !ongoing.Exhausted() {
		t.Fatal("expected December's quota to be full")
	}
	now = now.Add(time.Second)
	if ongoing.Exhausted() || !usage.Meter(hostA).Add(200) || !ongoing.Add(100) {
		t.Fatal("new and ongoing transfers must use January's quota")
	}
	if got := usage.Snapshot(); got.Month != "2027-01" || got.GlobalBytes != 300 {
		t.Fatalf("wrong current month counters: %+v", got)
	}

	ctx := t.Context()
	if err := usage.Flush(ctx); err == nil {
		t.Fatal("expected the first December write to fail")
	}
	// A later write retries December and leaves January's successful write alone.
	if err := usage.Flush(ctx); err != nil {
		t.Fatal(err)
	}
	for month, want := range map[string]int64{"2026-12": 1000, "2027-01": 300} {
		got, err := db.Usage(ctx, month)
		if err != nil || got[hostA] != want || got[edge.GlobalKey] != want {
			t.Fatalf("%s: host %d, service %d, want %d each (err %v)", month, got[hostA], got[edge.GlobalKey], want, err)
		}
	}
}
