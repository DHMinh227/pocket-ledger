---
trigger: glob
globs: "**/*.go, go.mod, migrations/*.sql"
description: "Go 1.26 sync server, Firebase auth, PostgreSQL transactions, and migration rules."
---

# Go Backend & PostgreSQL Rules

## Server & Auth
- Authenticate every `/v1/*` request via `internal/auth/firebase.go`; derive `owner` strictly from the verified Firebase UID.
- Never trust client-supplied owner fields, and never return HTTP 200/committed responses before PostgreSQL transaction commit succeeds.
- Keep HTTP status semantics intact: `400` invalid data/protocol, `401` expired/revoked auth, `403` unlisted origin, `409` reused operation ID / capacity / future cursor, `503` unavailable storage.

## PostgreSQL Store & Migrations
- Use `pgx/v5` transactions in `internal/store/postgres.go`; acquire the per-ledger `ledger_heads` row lock before allocating `sequence` values so cursors never skip a later commit with a lower sequence.
- Validate the entire upload batch before writing; duplicate `operation_id` with identical payload is idempotent, while mismatched payload must reject the batch (`409`).
- Never skip or compact `ledger_changes` history/tombstones without introducing a new checkpoint generation.
- Keep SQL migrations in `migrations/` (`001.sql`, `embed.go`) idempotent and backwards-compatible with existing `ledger_schema` rows.

## Go Verification
- Run `go test ./...` after any `.go` or `.sql` change.
- Only point `TEST_DATABASE_URL` at a **disposable** PostgreSQL database when running `go test ./... -count=1`.
