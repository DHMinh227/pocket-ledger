package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/jackc/pgx/v5/pgxpool"
	"os"
	"pocketledger/internal/protocol"
	"strconv"
	"sync"
	"testing"
	"time"
)

func TestPostgresRetriesConcurrencyIsolationAndPagination(t *testing.T) {
	databaseURL := os.Getenv("TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("set TEST_DATABASE_URL to a disposable PostgreSQL database for integration tests")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	storage := &Postgres{Pool: pool}
	if err = storage.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	owner := fmt.Sprintf("test-%d", time.Now().UnixNano())
	defer func() {
		pool.Exec(ctx, "DELETE FROM ledger_changes WHERE owner=$1", owner)
		pool.Exec(ctx, "DELETE FROM ledger_records WHERE owner=$1", owner)
		pool.Exec(ctx, "DELETE FROM ledger_heads WHERE owner=$1", owner)
	}()
	var fixture struct {
		Base protocol.Operation `json:"base"`
	}
	contents, _ := os.ReadFile("../../protocol/fixtures.json")
	json.Unmarshal(contents, &fixture)
	op := fixture.Base
	request := protocol.Request{Protocol: 1, LedgerID: "main", Cursor: "0", Operations: []protocol.Operation{op}}
	first, err := storage.Sync(ctx, owner, request)
	if err != nil {
		t.Fatal(err)
	}
	retry, err := storage.Sync(ctx, owner, request)
	if err != nil || retry.Cursor != first.Cursor || len(retry.Changes) != 1 {
		t.Fatalf("duplicate: %+v %v", retry, err)
	}
	changed := op
	changed.Kind = "delete"
	changed.Fields = map[string]json.RawMessage{}
	request.Operations = []protocol.Operation{changed}
	if _, err = storage.Sync(ctx, owner, request); err != ErrOperation {
		t.Fatalf("ID reuse: %v", err)
	}
	var wg sync.WaitGroup
	failures := make(chan error, 6)
	for batch := 0; batch < 6; batch++ {
		wg.Add(1)
		go func(batch int) {
			defer wg.Done()
			operations := []protocol.Operation{}
			for n := 0; n < 100; n++ {
				next := op
				next.ID = fmt.Sprintf("batch-%d-%d", batch, n)
				next.RecordID = next.ID
				operations = append(operations, next)
			}
			_, err := storage.Sync(ctx, owner, protocol.Request{Protocol: 1, LedgerID: "main", Cursor: "0", Operations: operations})
			if err != nil {
				failures <- err
			}
		}(batch)
	}
	wg.Wait()
	close(failures)
	for err := range failures {
		t.Fatal(err)
	}
	cursor := "0"
	seen := map[string]bool{}
	for {
		response, err := storage.Sync(ctx, owner, protocol.Request{Protocol: 1, LedgerID: "main", Cursor: cursor, Operations: []protocol.Operation{}})
		if err != nil {
			t.Fatal(err)
		}
		if cursor == response.Cursor && response.HasMore {
			t.Fatal("pagination made no progress")
		}
		for _, change := range response.Changes {
			if seen[change.ID] {
				t.Fatal("duplicate in cursor pages")
			}
			seen[change.ID] = true
		}
		cursor = response.Cursor
		if !response.HasMore {
			break
		}
	}
	if len(seen) != 601 || cursor != strconv.Itoa(601) {
		t.Fatalf("lost committed operations: seen=%d cursor=%s", len(seen), cursor)
	}
	checkpoint, err := storage.Checkpoint(ctx, owner, protocol.Request{Protocol: 1, LedgerID: "main", Cursor: "0", Operations: []protocol.Operation{}})
	if err != nil || checkpoint.Through != "601" || len(checkpoint.Changes) != 500 || !checkpoint.HasMore {
		t.Fatalf("checkpoint: %+v %v", checkpoint, err)
	}
	newer := op
	newer.ID = "after-checkpoint"
	newer.RecordID = newer.ID
	if _, err = storage.Sync(ctx, owner, protocol.Request{Protocol: 1, LedgerID: "main", Cursor: "601", Operations: []protocol.Operation{newer}}); err != nil {
		t.Fatal(err)
	}
	lastPage, err := storage.Checkpoint(ctx, owner, protocol.Request{Protocol: 1, LedgerID: "main", Cursor: checkpoint.Cursor, Through: checkpoint.Through, Operations: []protocol.Operation{}})
	if err != nil || lastPage.Cursor != "601" || lastPage.HasMore || len(lastPage.Changes) != 101 {
		t.Fatalf("checkpoint included later commit: %+v %v", lastPage, err)
	}
	catchup, err := storage.Sync(ctx, owner, protocol.Request{Protocol: 1, LedgerID: "main", Cursor: lastPage.Cursor, Operations: []protocol.Operation{}})
	if err != nil || len(catchup.Changes) != 1 || catchup.Changes[0].ID != "after-checkpoint" {
		t.Fatal("checkpoint catch-up lost a commit")
	}
	isolated, err := storage.Sync(ctx, owner+"-other", protocol.Request{Protocol: 1, LedgerID: "main", Cursor: "0", Operations: []protocol.Operation{}})
	if err != nil || len(isolated.Changes) != 0 {
		t.Fatal("account isolation failed")
	}
	pool.Exec(ctx, "DELETE FROM ledger_heads WHERE owner=$1", owner+"-other")
	if _, err = storage.Sync(ctx, owner, protocol.Request{Protocol: 1, LedgerID: "main", Cursor: "603", Operations: []protocol.Operation{}}); err != ErrCursor {
		t.Fatal("future cursor should be rejected")
	}
}

func TestPrepareOperationsBatchAndCanonicalization(t *testing.T) {
	op1 := protocol.Operation{
		Protocol: 1,
		ID:       "op-1",
		LedgerID: "main",
		DeviceID: "00000000-0000-4000-8000-000000000001",
		RecordID: "rec-1",
		Clock:    "001700000000000:000001:00000000-0000-4000-8000-000000000001",
		Kind:     "put",
		Fields: map[string]json.RawMessage{
			"amount":   json.RawMessage(" 500 "),
			"date":     json.RawMessage(` "2026-05-01" `),
			"category": json.RawMessage(`"Food & drink"`),
		},
		Restores: []string{},
	}
	op1DuplicateWhitespace := protocol.Operation{
		Protocol: 1,
		ID:       "op-1",
		LedgerID: "main",
		DeviceID: "00000000-0000-4000-8000-000000000001",
		RecordID: "rec-1",
		Clock:    "001700000000000:000001:00000000-0000-4000-8000-000000000001",
		Kind:     "put",
		Fields: map[string]json.RawMessage{
			"category": json.RawMessage(`"Food & drink"`),
			"date":     json.RawMessage(`"2026-05-01"`),
			"amount":   json.RawMessage("500"),
		},
		Restores: []string{},
	}
	op2 := protocol.Operation{
		Protocol: 1,
		ID:       "op-2",
		LedgerID: "main",
		DeviceID: "00000000-0000-4000-8000-000000000001",
		RecordID: "rec-2",
		Clock:    "001700000000000:000002:00000000-0000-4000-8000-000000000001",
		Kind:     "delete",
		Fields:   map[string]json.RawMessage{},
		Restores: []string{},
	}

	batch, err := prepareOperations([]protocol.Operation{op1, op1DuplicateWhitespace, op2})
	if err != nil {
		t.Fatalf("prepareOperations failed: %v", err)
	}
	if len(batch.uniqueIDs) != 2 || len(batch.uniqueJSONs) != 2 {
		t.Fatalf("got %d unique ops, want 2", len(batch.uniqueIDs))
	}
	if batch.uniqueIDs[0] != "op-1" || batch.uniqueIDs[1] != "op-2" {
		t.Fatalf("unexpected uniqueIDs order: %v", batch.uniqueIDs)
	}

	op1Conflicting := protocol.Operation{
		Protocol: 1,
		ID:       "op-1",
		LedgerID: "main",
		DeviceID: "00000000-0000-4000-8000-000000000001",
		RecordID: "rec-1",
		Clock:    "001700000000000:000001:00000000-0000-4000-8000-000000000001",
		Kind:     "put",
		Fields: map[string]json.RawMessage{
			"amount":   json.RawMessage("999"),
			"date":     json.RawMessage(`"2026-05-01"`),
			"category": json.RawMessage(`"Food & drink"`),
		},
		Restores: []string{},
	}
	if _, err := prepareOperations([]protocol.Operation{op1, op1Conflicting}); !errors.Is(err, ErrOperation) {
		t.Fatalf("expected ErrOperation on conflicting duplicate ID, got %v", err)
	}
}

func TestCapacityLimitParity(t *testing.T) {
	if protocol.MaxRecords != 200000 {
		t.Fatalf("protocol.MaxRecords = %d, want 200000", protocol.MaxRecords)
	}
	if ErrCapacity.Error() != "ledger has reached 200,000 records" {
		t.Fatalf("ErrCapacity = %q", ErrCapacity.Error())
	}
}
