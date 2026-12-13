---
trigger: model_decision
description: "Apply when modifying sync endpoints, HLC clocks, CRDT merge logic, operation validation, checkpoints, or protocol/fixtures.json."
---

# Sync Protocol v1 Rules

Follow `protocol/README.md` as the single source of truth across Go (`internal/protocol/`) and JS (`web/sync/`):

- **Clocks & IDs:** Compare `clock` (`<15-digit ms>:<6-digit counter>:<lowercase uuid>`) strictly with fixed-width ASCII lexical ordering—never locale collation. Reject clocks >5 minutes in the future.
- **Limits:** Uploads allow max `100` operations and `1 MiB` body; downloads return max `500` operations per page. Ledger capacity is `200,000` distinct `recordId`s (including deleted).
- **Cursors:** Serialize cursors and `through` checkpoints as decimal strings (never JS numbers) to avoid precision loss.
- **CRDT Merge Semantics:**
  - Field groups merge independently by highest clock; `classification` (`type` + `category`) merges as one indivisible pair.
  - Deletes and `restores` form grow-only sets (delete-wins for unseen concurrent deletes).
  - Operation IDs are immutable and merges must remain commutative, associative, and idempotent.
- **Parity:** Update `protocol/fixtures.json` for any protocol edge case and verify both `go test ./...` and `npm.cmd test` pass.
