# Pocket Ledger — Project Guide

Local-first desktop web money tracker (SQLite WASM/OPFS + ANTLR4 chat) with an optional Go 1.26 / PostgreSQL / Firebase sync server.

## Stack & Commands (Windows PowerShell)

- **Go backend (`go 1.26.0`, `pgx/v5`, `firebase.google.com/go/v4`):**
  - `go test ./...` — unit tests (`go test ./... -count=1` with `$env:TEST_DATABASE_URL` for disposable PostgreSQL tests)
- **Web frontend & tests (Node `>=22.12.0`, esbuild, SQLite WASM, ANTLR4, Playwright):**
  - `npm.cmd test` — Node test suite (grammar, AST/semantic/evaluator, SQLite, sync)
  - `npm.cmd run build` — bundle static app into `dist/` (required before reloading service worker or browser tests after edits)
  - `npm.cmd run dev` — local server at `http://127.0.0.1:5173`
  - `npm.cmd run test:browser -- --project=chromium` — Playwright E2E

## Repository Layout

- `cmd/sync-server/` — Go HTTP sync server entrypoint
- `internal/auth/`, `internal/protocol/`, `internal/server/`, `internal/store/` — Firebase JWT verification, sync validation, handlers, PostgreSQL store & checkpoints
- `migrations/` — embedded PostgreSQL schema migrations (`001.sql`, `embed.go`)
- `protocol/` — shared sync protocol v1 spec and cross-language `fixtures.json`
- `grammar/` — ANTLR4 `.g4` sources (`web/generated/` is generated output)
- `web/` — browser UI, SQLite WASM worker (`web/db/`), sync client (`web/sync/`), chat pipeline
- `test/`, `e2e/` — Node unit/integration tests and Playwright specs

## Non-Negotiable Invariants

- **Money & dates:** Store amounts as integer cents (`1..999999999`), USD only; never use floats for money. Dates are `YYYY-MM-DD`.
- **Auth boundary:** Derive `owner` exclusively from verified Firebase ID tokens on the Go server; never accept owner IDs from request bodies.
- **Cross-layer parity:** Any change to sync validation or merge rules must keep `internal/protocol/protocol.go` and `web/sync/protocol.js` passing `protocol/fixtures.json`.
- **Generated & secret files:** Never hand-edit `web/generated/*` or commit `.env`, credentials, or build binaries.
