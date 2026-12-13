package store

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"pocketledger/internal/protocol"
	"pocketledger/migrations"
)

var ErrCursor = errors.New("cursor is ahead of server history; preserve a backup and contact the service operator")
var ErrOperation = errors.New("an operation ID was reused with different contents")
var ErrCapacity = errors.New("ledger has reached 200,000 records")

type Postgres struct{ Pool *pgxpool.Pool }

type preparedBatch struct {
	uniqueIDs   []string
	uniqueJSONs []string
	bodyByID    map[string]string
}

func canonicalOpJSON(op protocol.Operation) ([]byte, error) {
	raw, err := json.Marshal(op)
	if err != nil {
		return nil, err
	}
	var compacted bytes.Buffer
	if err := json.Compact(&compacted, raw); err != nil {
		return nil, err
	}
	return compacted.Bytes(), nil
}

func prepareOperations(operations []protocol.Operation) (preparedBatch, error) {
	batch := preparedBatch{
		uniqueIDs:   make([]string, 0, len(operations)),
		uniqueJSONs: make([]string, 0, len(operations)),
		bodyByID:    make(map[string]string, len(operations)),
	}
	for _, op := range operations {
		body, err := canonicalOpJSON(op)
		if err != nil {
			return preparedBatch{}, err
		}
		text := string(body)
		if existing, ok := batch.bodyByID[op.ID]; ok {
			if existing != text {
				return preparedBatch{}, ErrOperation
			}
			continue
		}
		batch.bodyByID[op.ID] = text
		batch.uniqueIDs = append(batch.uniqueIDs, op.ID)
		batch.uniqueJSONs = append(batch.uniqueJSONs, text)
	}
	return batch, nil
}

func (s *Postgres) Migrate(ctx context.Context) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, "SELECT pg_advisory_xact_lock(783019251)"); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, migrations.Schema); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, migrations.SchemaV2); err != nil {
		return err
	}
	var maxVersion int
	if err = tx.QueryRow(ctx, "SELECT max(version) FROM ledger_schema").Scan(&maxVersion); err != nil {
		return err
	}
	if maxVersion > 2 {
		return errors.New("database schema needs a newer sync server")
	}
	return tx.Commit(ctx)
}

func scanChanges(rows pgx.Rows, result *protocol.Response) error {
	defer rows.Close()
	for rows.Next() {
		var sequence int64
		var body []byte
		var op protocol.Operation
		if err := rows.Scan(&sequence, &body); err != nil {
			return err
		}
		if err := json.Unmarshal(body, &op); err != nil {
			return fmt.Errorf("damaged operation: %w", err)
		}
		result.Changes = append(result.Changes, op)
		result.Cursor = strconv.FormatInt(sequence, 10)
	}
	return rows.Err()
}

func (s *Postgres) syncReadOnly(ctx context.Context, owner string, request protocol.Request) (protocol.Response, error) {
	result := protocol.Response{Protocol: 1, Cursor: request.Cursor, Acknowledged: []string{}, Changes: []protocol.Operation{}}
	tx, err := s.Pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return result, err
	}
	defer tx.Rollback(ctx)

	var head int64
	err = tx.QueryRow(ctx, "SELECT head FROM ledger_heads WHERE owner=$1 AND ledger_id=$2", owner, request.LedgerID).Scan(&head)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return result, err
	}
	cursor, _ := strconv.ParseInt(request.Cursor, 10, 64)
	if cursor > head {
		return result, ErrCursor
	}
	if errors.Is(err, pgx.ErrNoRows) || cursor == head {
		if err = tx.Commit(ctx); err != nil {
			return protocol.Response{}, err
		}
		return result, nil
	}
	rows, err := tx.Query(ctx, "SELECT sequence,body FROM ledger_changes WHERE owner=$1 AND ledger_id=$2 AND sequence>$3 ORDER BY sequence LIMIT $4", owner, request.LedgerID, cursor, protocol.PageSize)
	if err != nil {
		return result, err
	}
	if err = scanChanges(rows, &result); err != nil {
		return result, err
	}
	last, _ := strconv.ParseInt(result.Cursor, 10, 64)
	result.HasMore = last < head
	if err = tx.Commit(ctx); err != nil {
		return protocol.Response{}, err
	}
	return result, nil
}

func (s *Postgres) Sync(ctx context.Context, owner string, request protocol.Request) (protocol.Response, error) {
	if len(request.Operations) == 0 {
		return s.syncReadOnly(ctx, owner, request)
	}
	result := protocol.Response{Protocol: 1, Cursor: request.Cursor, Acknowledged: []string{}, Changes: []protocol.Operation{}}
	batch, err := prepareOperations(request.Operations)
	if err != nil {
		return result, err
	}
	tx, err := s.Pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return result, err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, "INSERT INTO ledger_heads(owner,ledger_id) VALUES($1,$2) ON CONFLICT DO NOTHING", owner, request.LedgerID); err != nil {
		return result, err
	}
	// Allocate cursor values under the per-owner ledger lock. A later committed
	// upload cannot receive a sequence below an already returned cursor.
	var head int64
	var recordCount int
	if err = tx.QueryRow(ctx, "SELECT head, record_count FROM ledger_heads WHERE owner=$1 AND ledger_id=$2 FOR UPDATE", owner, request.LedgerID).Scan(&head, &recordCount); err != nil {
		return result, err
	}
	cursor, _ := strconv.ParseInt(request.Cursor, 10, 64)
	if cursor > head {
		return result, ErrCursor
	}

	existing := make(map[string]bool, len(batch.uniqueIDs))
	rows, err := tx.Query(
		ctx,
		`SELECT u.op_id, c.body = u.req_body::jsonb
		 FROM unnest($3::text[], $4::text[]) AS u(op_id, req_body)
		 JOIN ledger_changes c ON c.owner=$1 AND c.ledger_id=$2 AND c.operation_id=u.op_id`,
		owner, request.LedgerID, batch.uniqueIDs, batch.uniqueJSONs,
	)
	if err != nil {
		return result, err
	}
	for rows.Next() {
		var opID string
		var same bool
		if err = rows.Scan(&opID, &same); err != nil {
			rows.Close()
			return result, err
		}
		if !same {
			rows.Close()
			return result, ErrOperation
		}
		existing[opID] = true
	}
	if err = rows.Err(); err != nil {
		rows.Close()
		return result, err
	}
	rows.Close()

	newSeqs := make([]int64, 0, len(batch.uniqueIDs))
	newIDs := make([]string, 0, len(batch.uniqueIDs))
	newBodies := make([]string, 0, len(batch.uniqueIDs))
	recordIDSeen := make(map[string]bool, len(batch.uniqueIDs))
	distinctRecords := make([]string, 0, len(batch.uniqueIDs))
	seenNewOp := make(map[string]bool, len(batch.uniqueIDs))

	for _, op := range request.Operations {
		if existing[op.ID] {
			result.Acknowledged = append(result.Acknowledged, op.ID)
			continue
		}
		if seenNewOp[op.ID] {
			result.Acknowledged = append(result.Acknowledged, op.ID)
			continue
		}
		seenNewOp[op.ID] = true
		head++
		newSeqs = append(newSeqs, head)
		newIDs = append(newIDs, op.ID)
		newBodies = append(newBodies, batch.bodyByID[op.ID])
		if !recordIDSeen[op.RecordID] {
			recordIDSeen[op.RecordID] = true
			distinctRecords = append(distinctRecords, op.RecordID)
		}
		result.Acknowledged = append(result.Acknowledged, op.ID)
	}

	if len(newIDs) > 0 {
		tag, err := tx.Exec(
			ctx,
			"INSERT INTO ledger_records(owner,ledger_id,record_id) SELECT $1,$2,r FROM unnest($3::text[]) AS r ON CONFLICT DO NOTHING",
			owner, request.LedgerID, distinctRecords,
		)
		if err != nil {
			return result, err
		}
		recordCount += int(tag.RowsAffected())
		if recordCount > protocol.MaxRecords {
			return result, ErrCapacity
		}
		if _, err = tx.Exec(
			ctx,
			"INSERT INTO ledger_changes(owner,ledger_id,sequence,operation_id,body) SELECT $1,$2,s,id,b::jsonb FROM unnest($3::bigint[],$4::text[],$5::text[]) AS t(s,id,b)",
			owner, request.LedgerID, newSeqs, newIDs, newBodies,
		); err != nil {
			return result, err
		}
		if _, err = tx.Exec(ctx, "UPDATE ledger_heads SET head=$3, record_count=$4 WHERE owner=$1 AND ledger_id=$2", owner, request.LedgerID, head, recordCount); err != nil {
			return result, err
		}
	}

	changeRows, err := tx.Query(ctx, "SELECT sequence,body FROM ledger_changes WHERE owner=$1 AND ledger_id=$2 AND sequence>$3 ORDER BY sequence LIMIT $4", owner, request.LedgerID, cursor, protocol.PageSize)
	if err != nil {
		return result, err
	}
	if err = scanChanges(changeRows, &result); err != nil {
		return result, err
	}
	last, _ := strconv.ParseInt(result.Cursor, 10, 64)
	result.HasMore = last < head
	if err = tx.Commit(ctx); err != nil {
		return protocol.Response{}, err
	}
	return result, nil
}
