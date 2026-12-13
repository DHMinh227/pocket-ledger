# Pocket Ledger sync protocol 1

All requests use `Authorization: Bearer <Firebase ID token>`, `Content-Type: application/json`, and HTTPS in production. Request bodies never contain an owner. The server derives ownership from the verified Firebase UID. One ledger, `main`, exists per account. Sample operations never reach the server.

## Operation

```json
{
  "protocol": 1,
  "id": "a-unique-operation-id",
  "ledgerId": "main",
  "deviceId": "00000000-0000-4000-8000-000000000001",
  "recordId": "a-unique-record-id",
  "clock": "001700000000000:000000:00000000-0000-4000-8000-000000000001",
  "kind": "put",
  "fields": {
    "amountCents": 1250,
    "date": "2026-11-27",
    "description": "Lunch",
    "classification": {"type": "expense", "category": "Food & drink"}
  },
  "restores": []
}
```

IDs contain 1–128 ASCII letters, digits, colon, underscore, or hyphen, beginning with a letter or digit. Device IDs use the canonical lowercase UUID representation. `clock` contains a 15-digit millisecond wall time, a six-digit logical counter, and the device ID, separated by colons. Compare the full fixed-width string with ASCII lexical ordering; never locale ordering. The next clock uses the maximum of local time and the highest observed wall time, incrementing the logical counter when wall time does not advance. Counter overflow advances wall time by 1 ms. More than five minutes in the future is rejected.

`put` must have at least one field. A creation has all four groups. A partial edit may arrive before its creation and stays hidden until all required groups exist. `amountCents` is an integer from 1 through 999999999; `date` is a real `YYYY-MM-DD` calendar date in years 0001–9999; `description` has 1–80 UTF-16 code units and cannot be blank. Classification is an indivisible pair from the app's category sets. Each ledger has at most 200,000 distinct record IDs, including deleted records.

For each field group, the value with the highest clock wins. Independent edits to different fields survive. Each delete adds its operation ID to the record's deletion set. A record is hidden whenever any deletion ID is not in its restore-reference set. A `restore` adds only explicitly observed deletion IDs to that set. A concurrent, unseen delete still wins. Edits to hidden records are retained in history and can be inspected after restore. Merge is commutative, associative, and idempotent; duplicate operation IDs are immutable.

## Normal synchronization

`POST /v1/sync`:

```json
{"protocol":1,"ledgerId":"main","cursor":"0","operations":[]}
```

Send up to 100 pending operations. The maximum request body is 1 MiB. All operations validate before storage begins. PostgreSQL applies the entire batch in one transaction, locking that owner's ledger head before allocating sequence values. An operation ID may be retried with identical contents; reusing it with different contents rejects the batch. Sequence allocation is committed in ledger order; a cursor never skips a later commit with a lower sequence.

```json
{"protocol":1,"cursor":"100","acknowledged":["operation-id"],"changes":[],"hasMore":false}
```

`changes` contains at most 500 operations in server sequence order. `cursor` is the last delivered sequence, or the input cursor if no changes are available. Cursors are decimal strings to avoid JavaScript integer precision loss. Keep requesting pages while `hasMore` is true. The client atomically merges changes, acknowledges its uploaded IDs, and advances the cursor. A lost acknowledgement leaves pending operations intact for a safe retry.

## Initial checkpoint

`POST /v1/checkpoint` uses the same request shape, with an empty `operations` array. Its first response also contains `through`, the current committed head. Send that exact `through` on later pages. Those pages include only operations after `cursor` and through that fixed head. New commits remain for normal sync after the checkpoint completes. A new device with no history starts from `"0"`; a partially downloaded device can resume. Full historical data is present before initial totals/chat become available.

## Errors and retention

HTTP 400 indicates invalid data or incompatible protocol, 401 expired/revoked authentication, 403 an unlisted origin, 409 a reused operation ID/capacity/future cursor, and 503 unavailable storage. No error authorizes discarding pending changes. A server restore to an earlier point may put a client cursor ahead of the server; the server rejects that cursor explicitly. Preserve each device's backup, then reconcile into a new remote ledger after an operator-led recovery.

History and tombstones are retained without compaction. Future compaction must introduce a new checkpoint generation and reconcile pending operations from old devices before allowing cursor reuse. JavaScript and Go both execute [fixtures.json](fixtures.json) to check protocol validation compatibility.
