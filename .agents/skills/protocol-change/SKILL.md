---
name: protocol-change
description: >-
  Use this skill when modifying the Pocket Ledger sync protocol, operation validation,
  checkpoint/sync payloads, or CRDT merge behavior across Go and JavaScript.
---

# Sync Protocol Change Workflow

## Steps

1. Update the specification in `protocol/README.md` if payload shapes, limits, or error codes change.
2. Add or update shared test vectors in `protocol/fixtures.json`.
3. Implement matching validation and merge logic in both:
   - Go: `internal/protocol/protocol.go` (and `internal/store/` / `internal/server/` if needed)
   - JS: `web/sync/protocol.js` (and `web/sync/client.js` / `web/db/engine.js` if needed)
4. Verify cross-language parity by running both test suites:
   - `go test ./...`
   - `npm.cmd test`
5. If PostgreSQL persistence or cursor locking changed, run `go test ./... -count=1` against a disposable `TEST_DATABASE_URL`.
