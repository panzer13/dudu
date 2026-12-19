package store_test

import (
	"bytes"
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/weiwenhao/dudu/relay/internal/store"
	"github.com/weiwenhao/dudu/relay/internal/tunnel"
	"github.com/weiwenhao/dudu/relay/internal/tunnel/tunneltest"
)

func TestEnrollmentQuotaAndPersistence(t *testing.T) {
	dir := t.TempDir()
	open := func() *store.Store {
		t.Helper()
		s, err := store.Open(dir)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	writer, operator := open(), open()
	t.Cleanup(func() { operator.Close() })
	ctx := context.Background()
	now := time.Unix(1800000000, 0)
	key := bytes.Repeat([]byte{1}, 32)
	if err := operator.AddBatch(ctx, "v1", key, 1); err != nil {
		t.Fatal(err)
	}
	if err := operator.AddBatch(ctx, "v2", key, 1); err != nil {
		t.Fatal(err)
	}
	keys := []tunneltest.Key{tunneltest.NewKey(), tunneltest.NewKey()}
	results := make([]error, 2)
	var wg sync.WaitGroup
	for i, s := range []*store.Store{writer, operator} {
		wg.Go(func() { results[i] = s.RecordEnrollment(ctx, keys[i].HostID(), keys[i].Pub, "v1", key, now) })
	}
	wg.Wait()
	if results[0] != nil {
		keys[0], keys[1] = keys[1], keys[0]
		results[0], results[1] = results[1], results[0]
	}
	if results[0] != nil || !errors.Is(results[1], store.ErrBatchLimit) {
		t.Fatalf("two writers racing for one slot: %v", results)
	}
	if err := operator.SetBatchLimit(ctx, "v1", 0); err != nil {
		t.Fatal(err)
	}
	writer.Close()
	writer = open()
	defer writer.Close()
	if known, err := writer.Enrolled(ctx, keys[0].HostID(), keys[0].Pub); !known || err != nil {
		t.Fatal("enrollment lost after reopening", err)
	}
	if known, err := writer.Enrolled(ctx, keys[0].HostID(), keys[1].Pub); known || err != nil {
		t.Fatal("accepted a different full public key", err)
	}
	if err := writer.RecordEnrollment(ctx, keys[1].HostID(), keys[1].Pub, "v1", key, now.Add(time.Hour)); !errors.Is(err, store.ErrBatchClosed) {
		t.Fatal("reopened closed batch", err)
	}
	if err := writer.RecordEnrollment(ctx, tunnel.HostID(keys[1].Pub), keys[1].Pub, "v2", key, now); err != nil {
		t.Fatal("another batch was affected", err)
	}
	batches, err := operator.Batches(ctx, now.Add(time.Hour))
	if err != nil || len(batches) != 2 || batches[0].Total != 1 || batches[0].LastHour != 0 || batches[0].Limit != 0 {
		t.Fatal(batches, err)
	}
}
