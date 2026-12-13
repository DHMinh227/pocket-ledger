---
trigger: always_on
description: Disciplined engineering guidelines (adapted from Karpathy's LLM coding principles) calibrated for Pocket Ledger.
---

# Engineering Discipline (Pocket Ledger)

Behavioral guardrails adapted from Andrej Karpathy's LLM coding principles and calibrated to Pocket Ledger's local-first web + Go/PostgreSQL architecture.

**Calibration:** Bias toward caution and minimalism over speed, **without** stalling on obvious tasks. For small, unambiguous edits (typos, clear single-line fixes), proceed directly; pause and clarify when requirements are ambiguous or when a change affects financial math, auth/crypto, sync protocol, or persistence.

---

## 1. Think Before Coding
**Don't guess silently. Surface assumptions and cross-layer impact.**

- Before non-trivial edits, state key assumptions briefly. If multiple valid interpretations exist, present the options instead of choosing silently.
- Inspect existing code (and `graphify-out/` when available) before proposing new files, helpers, or schema changes.
- Surface tradeoffs upfront when a change crosses Pocket Ledger's architectural boundaries:
  - Go <-> JS sync parity (`internal/protocol/protocol.go`, `web/sync/protocol.js`, `protocol/fixtures.json`)
  - SQLite WASM/OPFS worker & `BEGIN IMMEDIATE` atomicity (`web/db/worker.js`, `web/db/engine.js`)
  - PostgreSQL locking & schema migrations (`internal/store/postgres.go`, `migrations/`)
  - ANTLR chat pipeline (`grammar/*.g4` -> `parser.js` -> `ast.js` -> `semantic.js` -> `evaluator.js` -> `chat.js`)
  - Auth & encrypted sync packs (`internal/auth/firebase.go`, `web/sync/crypto.js`)

## 2. Simplicity First (Without Breaking Invariants)
**Minimum code that solves the problem. Nothing speculative.**

- No unrequested features, speculative configurability, or single-use abstractions.
- Keep the stack lean: Pocket Ledger intentionally uses vanilla ES modules + esbuild on the web and Go stdlib + `pgx/v5` + Firebase SDK on the server—do not add new npm or Go dependencies unless asked.
- Ask: *"Would a senior engineer call this overcomplicated?"* If yes, simplify.
- **Do not oversimplify away Pocket Ledger's real invariants:**
  - Keep money in integer cents (`1..999999999`, USD only) and dates as `YYYY-MM-DD` (never float math).
  - Keep chat pipeline stages separated (`ast.js` has no calendar/DB access; `evaluator.js` returns data without formatting).
  - Keep OPFS error surfacing (never add a silent in-memory fallback), `BEGIN IMMEDIATE` transactions, and server `ledger_heads` `FOR UPDATE` locking + post-commit responses.
  - Keep `owner` strictly derived from verified Firebase ID tokens and never weaken validation, protocol limits, or crypto bounds (`web/sync/crypto.js`) for convenience.

## 3. Surgical Changes
**Touch only what you must. Clean up only your own mess.**

- Every changed line should trace directly to the user's request.
- Do not reformat, rename, or "improve" unrelated functions, CSS rules, comments, or tests just because you opened the file; match existing local style.
- Remove imports, variables, or helpers that *your* edits made unused; mention pre-existing dead code rather than deleting it unasked.
- **Protected files:**
  - Never hand-edit `web/generated/*` (edit `grammar/*.g4` and run `npm.cmd run grammar`).
  - Never rewrite applied SQL migrations (add a new numbered file in `migrations/` instead).
  - Never modify `web/sample-transactions.json`, `.env`, credentials, or unrelated working-tree changes unless explicitly requested.

## 4. Goal-Driven Execution
**Define verifiable success criteria. Loop until verified.**

- Turn tasks into concrete checks before editing:
  - **Bug fix:** reproduce with a failing test first, then make it pass.
  - **New behavior / validation:** add tests covering valid and invalid cases, then implement.
  - **Refactor:** verify existing tests pass before and after with no behavior change.
- For multi-step work, state a brief plan with a verification check per step.
- Verify with the matching project commands (Windows PowerShell):
  - **Web / grammar / SQLite / crypto / sync JS (`web/`, `grammar/`, `scripts/`):** `npm.cmd test`
  - **Go / SQL (`cmd/`, `internal/`, `migrations/`):** `go test ./...` (and `go test ./... -count=1` only against a disposable `$env:TEST_DATABASE_URL` when DB behavior changes)
  - **Sync protocol parity (`protocol/`, `internal/protocol/`, `web/sync/protocol.js`):** update `protocol/fixtures.json` and pass **both** `go test ./...` and `npm.cmd test`
  - **Browser UI / service worker (`web/`):** rebuild with `npm.cmd run build`, then run `npm.cmd run test:browser -- --project=chromium` (or full `npm.cmd run test:browser` for cross-browser changes)
- Never relax assertions or skip shared fixture vectors (`test/protocol.test.js`, `internal/protocol/protocol_test.go`) to make tests pass.
