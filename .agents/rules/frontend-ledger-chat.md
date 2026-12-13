---
trigger: glob
globs: "web/**/*.js, grammar/*.g4"
description: "Frontend SQLite WASM/OPFS worker, integer-cent math, service worker, and ANTLR4 chat rules."
---

# Frontend, SQLite WASM & ANTLR Chat Rules

## Local-First Storage (`web/db/`)
- All SQLite WASM operations run sequentially inside `web/db/worker.js` using OPFS SAH pool VFS and a Web Lock; never add an in-memory fallback that pretends to persist records.
- Wrap mutations and sync cursor/ack updates in `BEGIN IMMEDIATE` so record state, operation history, pending queue, and cursor commit atomically.
- Never allow sample ledger data to upload or sync to the server.

## Calculations & Chat Pipeline
- Keep all monetary arithmetic in integer cents (`1..999999999`); dashboard totals and ANTLR chat must query the same `summarize()` / `evaluator.js` engine.
- Keep pipeline stages separated: `parser.js` -> `ast.js` (no calendar/DB access) -> `semantic.js` (date/category validation) -> `evaluator.js` (data only) -> `chat.js` (formatting).
- Never hand-edit `web/generated/*`. Edit `grammar/MoneyChatLexer.g4` or `grammar/MoneyChatParser.g4` and regenerate with `npm.cmd run grammar`.

## Build & Service Worker
- After editing files in `web/`, run `npm.cmd run build` to refresh `dist/` before testing in the browser or reloading the service worker.
