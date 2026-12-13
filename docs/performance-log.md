# Pocket Ledger Performance Optimization Log

This document tracks the phased performance and footprint improvements for Pocket Ledger, including exact code changes, reasons, automated tests, benchmarks, and real Chromium browser checks.

## Schedule & Phase Status

Local timezone: `SE Asia Standard Time` (`UTC+07:00`).

| Phase | Scope | Status | Scheduled / Completed |
| --- | --- | --- | --- |
| **Phase 1** (`C1`–`C7`) | Zero-schema quick wins: checkpoint short-circuit, SQL `COUNT(*)` in `status()`, mutation return slimming, fail-fast chat parsing + hoisted `Intl`, single-pass UI render, `history()` PK amount lookups, fast `mergeOperation()` clone | **Completed** | 2026-12-09 00:14 (`UTC+07:00`) |
| **Phase 2** (`C8`–`C11`) | SQLite schema v3 materialized columns & partial indexes, SQL `summary()` / `answerLight()` / keyset pagination, paged Transactions UI & Matches dialog, worker prepared-statement LRU cache & `PRAGMA quick_check(1)` gating | **Completed** | 2026-12-09 19:12 (`UTC+07:00`) |
| **Phase 3** (`C12`–`C13`) | Append-only watermark checkpoints, indexed `analyzeMerge()`, worker-side `.pledger` encryption/decryption with `Transferable` buffers | **Completed** | 2026-12-09 19:24 (`UTC+07:00`) |
| **Phase 4** (`C14`–`C16`) | `SyncClient` idle/visibility gating & deferred hydration UI refresh, Postgres schema v2 `UNNEST` batching + `record_count`, short-TTL cached Firebase revocation verification + gzip HTTP responses | **Completed** | 2026-12-09 21:04 (`UTC+07:00`) |
| **Phase 5** (`C17`) | `esbuild` bundling/minification for `app.js`, `db/worker.js`, `styles.css`, lazy `chat.js` / ANTLR4 chunk, conditional Service Worker precache | **Completed** | 2026-12-09 22:40 (`UTC+07:00`) |
| **Phase 6** (`C18`) | Optional architectural roadmap (protocol v2 compacted snapshots/Merkle, SQLite Go store, JWKS token verification without `firebase.google.com/go/v4`) | **Optional / Unscheduled** | — |

---

## Phase 1 (`C1`–`C7`) — Zero-Schema Quick Wins

### What Changed & Why

| ID | File & Symbol | Before | After | Why |
| --- | --- | --- | --- | --- |
| `C1` | [web/db/engine.js](../web/db/engine.js#L278-L292) (`exportBackup`, `writeCheckpoint`) | `writeCheckpoint()` called `exportBackup()` (full scan + `JSON.parse` of all `records` and `operations`) *before* checking if today's checkpoint already existed. | `writeCheckpoint()` checks `this.ledger(id)` and the latest `checkpoints.created_at` date first; returns `false` immediately on same-day no-ops and passes the timestamp into `exportBackup(id, stamp)` so `created_at === exportedAt`. | Avoids a full DB export on every startup, edit, and sync when today's checkpoint already exists (previously 385.2 ms at 30k rows). |
| `C1` *(doc)* | [docs/architecture.md](architecture.md#L28) | Stated *"Local checkpoints preserve up to three daily snapshots per ledger."* | Updated to *"Local checkpoints preserve up to five recent automatic snapshots per ledger (daily snapshots plus pre-merge safety checkpoints)."* | Matches actual `LIMIT 5` code, [docs/recovery.md](recovery.md#L7), and [test/database.test.js](../test/database.test.js#L253). |
| `C2` | [web/db/engine.js](../web/db/engine.js#L211-L215) (`status`) | Computed `records: this.states(id).length`, loading and `JSON.parse`-ing every record row. | Uses `SELECT COUNT(*) AS n FROM records WHERE ledger_id=?`. | `status()` only needs total record count; drops JSON parsing on every status/sync poll (107.1 ms → 2.3 ms at 30k rows). |
| `C3` | [web/db/engine.js](../web/db/engine.js#L196-L210) (`save`, `remove`, `restore`) | Returned `this.listTransactions(id)` on every mutation, even though all callers ignored the return value and immediately called `refreshLedger()`. | Returns `{ id: entry.id }` / `{ id: recordId }`. | Eliminates a wasted full-table scan, JSON parse, and `postMessage` structured clone per mutation. |
| `C4` | [web/chat.js](../web/chat.js#L7-L99) (`answerQuery`, `answerQuestion`), [web/db/engine.js](../web/db/engine.js#L162-L167) (`answer`) | `engine.answer()` ran `this.listTransactions(id)` *before* `parseQuestion()`, and `chat.js` instantiated `Intl.ListFormat` / `Intl.NumberFormat` on every answer. | `engine.answer()` checks `this.ledger(id)` and `parseQuestion()` first, returning syntax/calendar errors before reading `records`; `listFormat` and `percentFormat` are hoisted to module scope. | Invalid/unsupported questions no longer scan all records; avoids per-call `Intl` constructor allocation. |
| `C5` | [web/app.js](../web/app.js#L336-L350), [L421-L438](../web/app.js#L421-L438), [L459](../web/app.js#L459) (`refreshLedger`, `modeSelect`, `selectPersonal`, `start`) | Startup and ledger switches ran `refreshLedger()` (which called `syncPeriods(); render();`) and then ran `syncPeriods(true); render()` / `updateView()` a second time. | `refreshLedger({ reselect = false, render: shouldRender = true } = {})` lets `start()` skip the redundant initial `render()` (`updateView()` renders once) and lets `modeSelect` / `selectPersonal` reselect & render in one pass. | Eliminates duplicate `render()` and duplicate worker `summary()` RPCs on startup and ledger switch. |
| `C6` | [web/db/engine.js](../web/db/engine.js#L263-L277) (`history`), [web/ui/data-panel.js](../web/ui/data-panel.js#L154-L166) | Opening **Data & sync** ran `listTransactions(id)` a third time and scanned all entries (`entries.find(...)`) for up to 60 recent changes (`O(60 × N)`). | `history()` populates `currentAmounts` via targeted PK lookups (`this.record(id, recordId)`) for distinct changed `recordId`s; `data-panel.js` drops `listTransactions` and reads `history.currentAmounts`. | Removes a full table scan and `O(60 × N)` search when opening **Data & sync**. |
| `C7` | [web/sync/protocol.js](../web/sync/protocol.js#L67-L101) (`mergeOperation`) | Used `structuredClone()` on every applied operation and unconditionally sorted `deletes` and `restored`. | Explicitly shallow-clones the fixed 4-key record shape (plus `classification` when updated) and only sorts `deletes` / `restored` when modified. | Avoids `structuredClone` overhead across bulk merges/imports while keeping inputs immutable and `protocol/fixtures.json` compliant. |
| *Regression tests* | [test/database.test.js](../test/database.test.js#L269-L382) | — | Added 5 targeted unit tests (`C1`, `C2 & C3`, `C4`, `C6`, `C7`) using a `db.all` SQL spy. | Enforces SQL query avoidance and input immutability across future phases. |
| *Pre-existing E2E fix* | [e2e/ledger.spec.js](../e2e/ledger.spec.js#L103-L110) | `legacy personal storage migrates once without losing data` injected `date: '2026-11-20'` and asserted `#spending-total` immediately, which failed once the calendar rolled to `2026-12` (`personal` mode defaults `#period` to `currentMonth`). | Added `await page.locator('#period').selectOption('2026-11')` before both `#spending-total` assertions. | Keeps the deterministic `2026-11-20` legacy fixture valid in any calendar month. |

### Verification Results

1. **Automated Test Suites**
   - `npm.cmd test`: **59 / 59 passed**, 0 failed (`865 ms`). Includes all 54 existing tests (`chat`, `crypto`, `database`, `pipeline`, `protocol`, `simplefin-sync`, `sync`) + 5 new Phase 1 tests.
   - `go test ./...`: **passed** (`internal/protocol`, `internal/server`, `internal/store`; Postgres integration test skipped because `TEST_DATABASE_URL` is unset).
   - `npm.cmd run build`: **passed** — built release `520aa61055a5800d` with 33 offline assets.
   - `npm.cmd run test:browser -- --project=chromium`: **6 / 6 passed** (`11.0 s`), including OPFS persistence, offline restart, second-tab lock, delete/restore/backup, legacy storage migration, and encrypted `.pledger` merge.

2. **`LedgerEngine` Benchmark (`node:sqlite` `:memory:`, Node `v24.21.0`)**

| Metric | 149 rows (Before → After) | 1,000 rows (Before → After) | 10,000 rows (Before → After) | 30,000 rows (Before → After) |
| --- | --- | --- | --- | --- |
| `insertMs` | 24.2 → 19.0 ms | 157.1 → 121.6 ms | 2,535.7 → 2,177.0 ms | 15,002.4 → 17,687.9 ms *(still `O(N²)`; fixed in Phase 2 `C8`)* |
| `listMs` | 0.9 → 0.8 ms | 9.0 → 2.8 ms | 58.7 → 48.1 ms | 241.6 → 256.0 ms *(still JSON parse; fixed in `C8`–`C9`)* |
| `summaryMs` | 0.9 → 2.4 ms | 3.0 → 2.8 ms | 66.3 → 46.1 ms | 130.2 → 163.0 ms *(fixed in `C8`–`C9`)* |
| **`statusMs`** | 1.0 → **0.1 ms** (-90%) | 3.3 → **0.2 ms** (-94%) | 52.5 → **0.7 ms** (-99%) | 107.1 → **2.3 ms** (**46.6× faster**) |
| `chatMs` *(valid)* | 12.4 → 11.0 ms | 4.2 → 3.6 ms | 54.4 → 39.3 ms | 123.1 → 173.1 ms *(fixed in `C9`)* |
| **`invalidChatMs`** *(C4)* | — → **2.58 ms** | — → **0.58 ms** | — → **0.63 ms** | — → **1.45 ms** *(0 `records` reads)* |
| `historyMs` | — → 1.6 ms | — → 5.5 ms | — → 55.4 ms | — → 194.7 ms *(deleted scan fixed in `C8`–`C9`)* |
| `cpFirstMs` | 2.5 → 1.4 ms | 9.0 → 8.4 ms | 123.9 → 107.0 ms | 421.3 → 431.8 ms *(watermarks in Phase 3 `C12`)* |
| **`cpSameDayNoopMs`** *(C1)* | 0.8 → **0.03 ms** | 6.1 → **0.03 ms** | 95.3 → **0.04 ms** | 385.2 → **0.04 ms** (**~9,630× faster**) |
| **`fullSaveFlowMs`** | 4.0 → **1.8 ms** | 21.2 → **6.3 ms** | 278.0 → **88.3 ms** | 1,450.0 → **336.9 ms** (**4.3× faster**) |
| `dbWith1CheckpointMB` | 0.36 MB | 2.13 MB | 20.88 MB | 62.67 MB |

   - `mergeOperation` microbenchmark (`50,000` calls, `C7`): **19.8 ms** (~0.40 µs/call).

3. **Real Chromium App Probe (live built app served via `scripts/serve.js`, OPFS + Web Worker RPC spy)**
   - **Initial load** (`/`): `339.6 ms`; worker RPCs = `{ initialize: 1, listTransactions: 1, status: 2, summary: 1, checkpoint: 1 }` (`summary` called **once**, down from 2 before `C5`).
   - **Switch ledger** (`sample` → `personal`): `17.4 ms`; worker RPCs = `{ setMode: 1, listTransactions: 1, status: 2, summary: 1 }` (`summary` called **once**, down from 2 before `C5`).
   - **Add transaction** (`Coffee`, `$10.00`): `140.9 ms`; worker RPCs = `{ save: 1, listTransactions: 1, status: 1, summary: 1, checkpoint: 1 }`.
   - **Edit transaction** (`$10.00` → `$25.00`): `108.6 ms`; worker RPCs = `{ save: 1, listTransactions: 1, status: 1, summary: 1, checkpoint: 1 }`.
   - **Invalid chat** (`What is the weather?`): `61.3 ms` UI round-trip (`couldn’t read` error returned without scanning records).
   - **Valid chat** (`How much did I spend all time?`): `66.7 ms` UI round-trip (`You spent $25.00`).
   - **Open Data & sync** + **Use amount** (`$10.00`): opened in `69.8 ms` with worker RPCs = `{ status: 1, history: 1, checkpoints: 1, listLedgers: 1 }` (**0** `listTransactions` calls, down from 1 before `C6`); clicking **Use amount** updated `#spending-total` back to **`$10.00`**.
   - **Page errors:** `0`.

### Notes Carried Into Phase 2
- `insertMs` at 30k rows (`17.7 s`) is still `O(N²)` because `apply()` runs `SELECT COUNT(*) FROM records WHERE ledger_id=?` per new row; `C8` moves this to `ledgers.record_count`.
- `listTransactions`, `summary`, `history` (deleted scan), and `answer` still parse `records.state` JSON on live rows; `C8`–`C10` replace them with indexed SQL columns, SQL aggregation, keyset pagination, and a worker prepared-statement LRU cache.

---

## Phase 2 (`C8`–`C11`) — Indexed SQLite Projection, SQL Aggregation & Keyset-Paged UI

*(Executed at 2026-12-09 19:12 `UTC+07:00` to catch up the missed 18:00 slot following a server restart.)*

### What Changed & Why

| ID | File & Symbol | Before | After | Why |
| --- | --- | --- | --- | --- |
| `C8` | [web/db/engine.js](../web/db/engine.js#L137-L265), [`apply`](../web/db/engine.js#L529-L598), [`_flushTxState`](../web/db/engine.js#L266-L280), [`atomic`](../web/db/engine.js#L281-L303) | `records` held only `(ledger_id, id, state TEXT)`; `apply()` ran `SELECT COUNT(*)` per new row (`O(N²)`) and updated `metadata.clock` per op. | Bumped SQLite `migrations` to v3; added materialized columns (`date`, `type`, `category`, `description`, `amount_cents`, `deleted`, `complete`) on `records` plus `record_count` / `visible_count` on `ledgers` (with full v2→v3 backfill); created 5 partial/covering indexes (`records_visible_date_order`, `records_visible_type_date`, `records_visible_summary`, `records_deleted`, `operations_ledger_order`); batched `ledgers` counter & `clock` updates via `_flushTxState()` at `COMMIT` (rolling back cleanly on abort). | Eliminates JSON parsing on reads, prevents `O(N²)` 100k-limit checks (`17.7s` at 30k → `3.6s`), and avoids temp B-tree sorts. |
| `C9` | [web/db/engine.js](../web/db/engine.js#L306-L516), [`history`](../web/db/engine.js#L649-L668), [`status`](../web/db/engine.js#L564-L568), [web/chat.js](../web/chat.js#L29-L103) | `summary()`, `listTransactions()`, `answer()`, and `history()` called `this.states(id)` + `JSON.parse()` on every row; no server-side pagination or skip-scan existed. | Rewrote `summary()` using `COALESCE(SUM(amount_cents), 0)` (no floats / no SQLite `TOTAL()`) and inclusive date bounds (`'YYYY-01-01'..'YYYY-12-31'`, `'YYYY-MM-01'..'YYYY-MM-31'`) supporting year `9999`; added `listTransactionsPage()` with `(date, rowid) < (?, ?)` keyset seek pagination, `getTransaction()`, recursive loose-index-scan `distinctMonths()`, `latestExpenseDate()`, `answerLight()` (incl. empty comparison guard), and `listAnswerMatches()`; updated `history()` to scan `records_deleted`. | Cuts 30k–100k read/summary/chat/history latencies from ~100–475 ms down to **< 1–9 ms** and eliminates shipping up to 100k match objects over `postMessage`. |
| `C10` | [web/app.js](../web/app.js#L37-L46), [`syncPeriods`](../web/app.js#L86-L99), [`renderTransactions`](../web/app.js#L170-L237), [`showMatches`](../web/app.js#L239-L335), [web/index.html](../web/index.html#L119-L130), [web/styles.css](../web/styles.css#L58), [L157-L168](../web/styles.css#L157-L168) | `app.js` held a global `transactions[]` mirror in main-thread RAM and rendered **every** matching `<tr>` node at once into `#transaction-rows` and `#matches-table`. | Removed `transactions[]`; Overview renders 5 rows, `#transactions` renders keyset pages of `100` rows with Prev/Next controls and `DocumentFragment` batching, and `#matches-dialog` loads 100 rows per group on click with **Show more (100)** + stale-ledger detection; scoped `content-visibility: auto` + `contain-intrinsic-size` to below-the-fold `#data-dialog .data-section:nth-of-type(n+3)` and `contain: layout style` to `.transactions, .chat-log`. | Prevents DOM freeze / tab crash at 10k–100k rows and halves memory footprint. |
| `C11` | [web/db/worker.js](../web/db/worker.js#L4-L115), [web/ui/data-panel.js](../web/ui/data-panel.js#L31-L36) | `worker.js` called `sqlite.exec()` (re-compiling SQL every call) and ran full `PRAGMA quick_check` on every startup. | Added a 64-entry LRU prepared-statement cache (`sqlite.prepare(sql)`, clearing on DDL `exec()`), gated startup `PRAGMA quick_check(1)` to small DBs (`<= 2048` pages) or `> 7` days since `last-integrity-check`, and added **Check database integrity** (`integrityCheck` RPC) to **Data & sync**. | Eliminates repeated SQLite bytecode compilation in WASM and bounds startup check overhead on multi-hundred-MB DBs while keeping manual verification one click away. |
| *Regression tests* | [test/database.test.js](../test/database.test.js#L384-L523), [e2e/ledger.spec.js](../e2e/ledger.spec.js#L199-L303) | — | Added `C8` (v2→v3 backfill, 5 indexes, `reject_queue_v3` counter + clock rollback), `C9` (keyset tie-breaking, year `9999`, skip-scan `distinctMonths`, `EXPLAIN QUERY PLAN` no temp sort, `answerLight` parity incl. empty comparison), and an E2E spec importing 250 entries in Chromium OPFS (`100/100/50` paging, `#matches-dialog` **Show more (100)**, manual integrity check). | Verifies correctness, rollback safety, query plans, and real browser pagination end-to-end. |

### Verification Results

1. **Automated Test Suites**
   - `npm.cmd test`: **61 / 61 passed**, 0 failed (`902.8 ms`).
   - `go test ./...`: **passed** (`internal/protocol`, `internal/server`, `internal/store`; Postgres test skipped with `TEST_DATABASE_URL` unset).
   - `npm.cmd run build`: **passed** — built release `4987fa77de2b6db5` with 33 offline assets.
   - `npm.cmd run test:browser -- --project=chromium`: **7 / 7 passed** (`18.1 s`), including the new 250-entry OPFS pagination + integrity check test.

2. **`LedgerEngine` Benchmark (`node:sqlite` `:memory:`, Node `v24.21.0`) — Phase 1 → Phase 2 (through 100,000 rows)**

| Metric | 150 rows | 1,001 rows | 10,001 rows | 30,001 rows *(Phase 1 → Phase 2)* | 100,000 rows *(max capacity)* |
| --- | --- | --- | --- | --- | --- |
| `insertMs` | 18.7 ms | 112.7 ms | 1,047.3 ms | 17,687.9 → **3,592.3 ms** (**4.9× faster**) | **13,195.4 ms** *(linear `O(N)`)* |
| `listMs` | 0.6 ms | 3.0 ms | 26.0 ms | 256.0 → **105.0 ms** (**2.4× faster**) | **310.0 ms** |
| **`page100Ms`** *(keyset)* | **0.28 ms** | **0.37 ms** | **0.42 ms** | **0.70 ms** | **0.64 ms** *(`O(1)` seek)* |
| **`summaryMs`** *(SQL)* | **0.22 ms** | **0.14 ms** | **1.02 ms** | 163.0 → **0.29 ms** (**562× faster**) | **0.50 ms** |
| **`statusMs`** *(O(1))* | **0.10 ms** | **0.11 ms** | **0.32 ms** | 2.30 → **1.16 ms** | **3.32 ms** |
| **`chatLightMs`** *(SQL)* | 11.87 ms *(cold ANTLR)* | **0.69 ms** | **0.52 ms** | 173.1 → **0.94 ms** (**184× faster**) | **0.90 ms** |
| **`distinctMonthsMs`** | **0.25 ms** | **0.29 ms** | **0.36 ms** | **0.51 ms** *(skip-scan)* | **0.55 ms** |
| **`historyMs`** | **0.93 ms** | **0.72 ms** | **0.72 ms** | 194.7 → **1.06 ms** (**184× faster**) | **8.08 ms** |
| `cpFirstMs` | 1.5 ms | 9.8 ms | 114.5 ms | 358.7 ms | 1,452.5 ms *(Phase 3 `C12`)* |
| **`fullSaveFlowMs`** | **1.06 ms** | **0.92 ms** | **1.29 ms** | 336.9 → **2.60 ms** (**130× vs Ph1 / 558× vs Base**) | **5.57 ms** |
| `dbWith1CheckpointMB` | 0.40 MB | 2.38 MB | 23.15 MB | 69.50 MB | 232.47 MB *(Phase 3 `C12`)* |

3. **Real Chromium App Probe (10,000-row ledger in live OPFS `sqlite3.wasm` via `scripts/serve.js`)**
   - **Cold boot** (`/`): RPCs = `{ initialize: 1, status: 2, distinctMonths: 1, summary: 1, listTransactionsPage: 1, latestExpenseDate: 1, checkpoint: 1 }` (**0** `listTransactions` calls).
   - **Import 10,000-entry backup via UI**: **`2,676.7 ms`** end-to-end into OPFS SQLite.
   - **Manual integrity check** (`Check database integrity`): **`97.0 ms`** → `Database integrity OK (2029 SQLite pages verified).`
   - **Overview All-dates** (10,000 rows): **`6.1 ms`**; RPCs = `{ summary: 1, listTransactionsPage: 1, latestExpenseDate: 1 }`.
   - **Open `#transactions`** (10,000 rows): **`76.1 ms`** (`Showing 1–100 of 10,000`, `100` `<tr>` rows in DOM, **0** `listTransactions` calls).
   - **Click Next page**: **`69.7 ms`** (`Showing 101–200 of 10,000`).
   - **Add transaction on 10,000-row ledger**: **`189.5 ms`** (`save: 1, status: 1, distinctMonths: 1, listTransactionsPage: 1, latestExpenseDate: 1, checkpoint: 1`).
   - **Chat question** (`How much did I spend in November 2026?`): **`937.8 ms`** (includes cold ANTLR4 init; `answerLight: 1`, plus 1 background `status` tick from `SyncClient` timer — addressed in Phase 4 `C14`).
   - **Open `#matches-dialog`**: **`72.3 ms`** (`listAnswerMatches: 1`, 100 rows loaded lazily).
   - **Page errors:** `0`.

### Notes Carried Into Phase 3
- `cpFirstMs` (`1,452.5 ms` at 100k rows) and `dbWith1CheckpointMB` (`232.5 MB` for 1 checkpoint, scaling past `500+ MB` with 5 retained checkpoints) remain heavy because `checkpoints.body` still stores full JSON exports; Phase 3 `C12` replaces them with append-only watermark checkpoints.
- `analyzeMerge()` still loads all local `operations` / `records`, and `.pledger` gzip + PBKDF2/AES-GCM still serialize/compress on the main thread; Phase 3 `C13` moves both to batched PK probing and Web Worker `Transferable` buffers.

---

## Phase 3 (`C12`–`C13`) — Watermark Checkpoints & Off-Main-Thread Merge / Crypto

*(Executed at 2026-12-09 19:24 `UTC+07:00`.)*

### What Changed & Why

| ID | File & Symbol | Before | After | Why |
| --- | --- | --- | --- | --- |
| `C12` | [web/db/engine.js](../web/db/engine.js#L708-L794) (`writeCheckpoint`, `exportCheckpoint`, `opSeq`) | Stored up to 5 duplicate full JSON exports (`records` + `operations`) inside `checkpoints.body` (~62–232 MB per snapshot at 30k–100k rows). | `writeCheckpoint()` stores a compact `pocket-ledger-watermark` (`maxOpRowid`, `ledger`, and compact `pendingMode`: `'none'` / `'all'` / `'list'` / `'except'`), retaining `LIMIT 5` and skipping unchanged next-day watermarks; `exportCheckpoint()` replays `operations WHERE rowid <= maxOpRowid` to reconstruct exact v1 backup JSON while keeping legacy `format: 'pocket-ledger'` checkpoints 100% compatible. | Shrinks checkpoints from ~232 MB to ~269 bytes and cuts 100k-row checkpoint time from `1,452.5 ms` → **`7.13 ms`** (**204× faster**). |
| `C13` *(DB)* | [web/db/engine.js](../web/db/engine.js#L808-L896) (`analyzeMerge`, `applyPreparedMerge`, `mergeBackup`) | `analyzeMerge()` loaded and `JSON.parse`-d every local row in `operations` and `records`. | Probes only incoming operation/record IDs in 500-item `IN (...)` chunks via primary keys (`COUNT(*)` + `target.record_count` for capacity); extracted `applyPreparedMerge()` so merging a staged pack skips re-analyzing when `opSeq` is unchanged. | Makes merging a 10-op delta against 100k local rows take **`3.68 ms`** (`O(delta)` instead of `O(local + delta)`). |
| `C13` *(Worker)* | [web/db/client.js](../web/db/client.js#L17-L26) (`callTransfer`), [web/db/worker.js](../web/db/worker.js#L1-L185), [web/ui/sync-pack-dialog.js](../web/ui/sync-pack-dialog.js#L1-L360) | `.pledger` JSON stringify, gzip, PBKDF2/AES-GCM, and `previewMerge` transferred up to 100 MB across `postMessage` twice and ran crypto/JSON on the main UI thread. | Added `callTransfer()` + worker-side `exportEncryptedPack` (transferring `bytes.buffer` zero-copy), `stageEncryptedPack` (transferring `.pledger` `ArrayBuffer` into worker + staging `unseenOps` by `stageId`), `mergeStagedPack`, `importStagedPack`, and `clearStagedPack`; bypassed the 64-entry LRU `stmtCache` for variable-length `IN (...)` queries. | Keeps main-thread UI responsive during 600k-iteration PBKDF2 + gzip + AES-GCM and removes duplicate 100 MB IPC transfers. |
| *Regression tests* | [test/database.test.js](../test/database.test.js#L525-L614), [test/sync.test.js](../test/sync.test.js#L129-L151) | — | Added `C12` (exercising `'all'`, `'except'`, `'list'`, `'none'` pending modes, point-in-time reconstruction, unchanged-day skip, and legacy full-JSON checkpoint compatibility), `C13` (600-op multi-chunk `IN (...)` probe spy confirming 0 full-table scans + `applyPreparedMerge()`), and `LedgerClient.callTransfer()` unit test. | Guards point-in-time fidelity, zero full-table merge scans, and `Transferable` forwarding. |

### Verification Results

1. **Automated Test Suites**
   - `npm.cmd test`: **64 / 64 passed**, 0 failed (`1,074.7 ms`).
   - `go test ./...`: **passed** (`internal/protocol`, `internal/server`, `internal/store`; Postgres test skipped with `TEST_DATABASE_URL` unset).
   - `npm.cmd run build`: **passed** — built release `8aee0ca2f85f409a` with 33 offline assets.
   - `npm.cmd run test:browser -- --project=chromium`: **7 / 7 passed** (`17.8 s`), including end-to-end encrypted `.pledger` export, wrong-passphrase rejection, unlock, merge, and offline reload through the worker crypto path.

2. **`LedgerEngine` Benchmark (`node:sqlite` `:memory:`, Node `v24.21.0`) — Phase 2 → Phase 3**

| Metric | 150 rows | 1,001 rows | 10,001 rows | 30,001 rows | 99,990 rows *(+10 delta = 100k)* |
| --- | --- | --- | --- | --- | --- |
| **`cpFirstMs`** | 0.42 ms | 0.26 ms | 0.79 ms *(Ph2: 114.5)* | 2.61 ms *(Ph2: 358.7)* | **7.13 ms** *(Ph2: 1,452.5 ms — **204× faster**)* |
| **`cpBodyBytes`** | **263 B** | **266 B** | **269 B** | **269 B** | **269 B** *(down from ~230 MB raw JSON)* |
| `exportCpMs` *(rebuild)* | 3.2 ms | 7.7 ms | 43.1 ms | — | — |
| **`previewMergeDelta10Ms`** | 0.96 ms | 0.45 ms | 0.69 ms | **1.24 ms** | **3.68 ms** *(indexed PK probe)* |
| `fullSaveFlowMs` | 1.42 ms | 0.77 ms | 1.15 ms | 2.09 ms | **5.72 ms** |
| **`dbWith5CheckpointsMB`** | **0.27 MB** | **1.45 MB** | **13.83 MB** | **41.42 MB** | **138.71 MB** *(5 checkpoints < Ph2's 232.47 MB for 1!)* |

3. **Real Chromium App Probe (5,000-entry `.pledger` export & merge in live OPFS `sqlite3.wasm` via `scripts/serve.js`)**
   - **Export 5,000-entry encrypted `.pledger` pack:** `rawBackupBytes = 4,652,621 B` (4.44 MiB) → `pledgerBytes = 240,923 B` (235.3 KiB, **94.8% compression**), completed in **`217.7 ms`** via `{ exportEncryptedPack }` (`0` `exportBackup` calls on main thread).
   - **Unlock & stage in fresh browser context:** **`244.6 ms`** via `{ stageEncryptedPack, transferCount: 1 }` (zero-copy `Transferable` `ArrayBuffer`).
   - **Merge staged 5,000-entry pack into 1-entry local ledger:** **`866.0 ms`** via `{ mergeStagedPack }` (`0` `previewMerge`/`mergeBackup` main-thread payloads), updating `#transactions-page-info` to **`Showing 1–100 of 5,001`**.
   - **Page errors:** `0`.

### Notes Carried Into Phase 4
- `SyncClient` still polls `status` every 60s for local/sample/hidden tabs and triggers `refreshLedger()` on every 500-op initial checkpoint page; Phase 4 (`C14`) gates polling and defers intermediate hydration refreshes.
- Go sync server still executes per-op queries + `COUNT(*)` in PostgreSQL and remote Firebase revocation checks per page; Phase 4 (`C15`–`C16`) switches to `UNNEST` batching, `record_count`, TTL-cached revocation, and gzip HTTP compression.

---

## Phase 4 (`C14`–`C16`) — Selective Polling, Batched Postgres Sync & Cached Revocation / Gzip HTTP

*(Executed at 2026-12-09 21:04 `UTC+07:00`.)*

### What Changed & Why

| ID | File & Symbol | Before | After | Why |
| --- | --- | --- | --- | --- |
| `C14` | [web/sync/client.js](../web/sync/client.js#L8-L142) (`SyncClient`, `startPolling`, `stopPolling`, `visibilityHandler`, `select`, `sync`, `close`) | Unconditional 60 s `setInterval` fired worker `status` queries even on `sample`, `personal`, or hidden background tabs; every 500-op initial checkpoint page triggered `onChange(id)`. | `pollingEnabled` + `startPolling()`/`stopPolling()` run the 60 s timer only when `status.owner && config.syncUrl` and `document.visibilityState !== 'hidden'`; `visibilitychange` stops/resumes polling (and syncs on reveal) and is removed in `close()`; multi-page `/v1/checkpoint` downloads defer `onChange(id)` until `!result.hasMore`, updating progress text in place. | Eliminates idle 60 s worker/SQLite traffic on local ledgers and background tabs, and avoids repeated full-UI re-renders during initial hydration. |
| `C15` *(schema)* | [migrations/002.sql](../migrations/002.sql#L1-L9), [migrations/embed.go](../migrations/embed.go#L8-L9), [internal/store/postgres.go](../internal/store/postgres.go#L66-L89) (`Migrate`) | Schema v1 checked the 100,000-record cap via `SELECT count(*) FROM ledger_records`. | Added schema v2 adding `ledger_heads.record_count integer NOT NULL DEFAULT 0 CHECK (record_count >= 0)`, backfilling from `ledger_records`, recording version `2` in `ledger_schema`, and updating `Migrate()` guard to `maxVersion > 2`. | Replaces full `ledger_records` count scan on every write batch with an `O(1)` column read. |
| `C15` *(store)* | [internal/store/postgres.go](../internal/store/postgres.go#L23-L64), [L109-L272](../internal/store/postgres.go#L109-L272) (`canonicalOpJSON`, `prepareOperations`, `syncReadOnly`, `Sync`) | Every `Sync()` took `FOR UPDATE` on `ledger_heads` (even 0-op polls) and ran per-operation `SELECT`, `INSERT ledger_records`, and `INSERT ledger_changes` round-trips. | 0-op polls use lock-free `RepeatableRead`/`ReadOnly` `syncReadOnly()`; write batches pre-canonicalize via `prepareOperations()` (detecting intra-batch conflicts cleanly), look up existing ops via one `unnest($3::text[], $4::text[])` join, bulk-insert records via `unnest` + `RowsAffected()` -> `record_count`, and bulk-insert `ledger_changes` via `unnest`. | Removes write-lock contention on read-only polls and reduces up to 300+ DB round-trips per 100-op batch down to 3 batched queries. |
| `C16` *(auth)* | [internal/auth/firebase.go](../internal/auth/firebase.go#L15-L136), [cmd/sync-server/main.go](../cmd/sync-server/main.go#L47-L60), [docs/setup.md](setup.md#L26) (`DefaultRevocationCacheTTL`, `NewWithTTL`, `newWithVerifier`, `Verify`) | Every `/v1/sync` and `/v1/checkpoint` request called remote `VerifyIDTokenAndCheckRevoked`. | Added in-memory `(uid, iat)` revocation cache (`DefaultRevocationCacheTTL = 60s`, configurable via `REVOCATION_CACHE_TTL`, `0` = strict per-request) bounded at `10000` entries with `golang.org/x/sync/singleflight` coalescing and local JWT verification via `VerifyIDToken`. | Eliminates repeated outbound Firebase revocation RPCs during bursts and multi-page checkpoints while bounding revocation visibility to `<= 60s`. |
| `C16` *(http)* | [internal/server/server.go](../internal/server/server.go#L36-L95) (`gzipMinBytes`, `acceptsGzip`, `write`, `failure`, `ServeHTTP`) | JSON responses over `/v1/sync` and `/v1/checkpoint` (up to ~185 KB per 500-op page) were written uncompressed. | Buffers JSON payload via `write(w, r, code, body)`, adds `Vary: Accept-Encoding` (preserving `Vary: Origin`), sets `Content-Length`, and compresses with `compress/gzip` whenever `len(payload) > 1024` and `acceptsGzip` (`q > 0`) matches. | Cuts 500-op sync/checkpoint wire transfer size by **95%–97%** on slow/mobile networks. |
| *Regression tests* | [test/sync.test.js](../test/sync.test.js#L153-L305), [internal/auth/firebase_test.go](../internal/auth/firebase_test.go#L1-L150), [internal/server/server_test.go](../internal/server/server_test.go#L125-L290), [internal/store/postgres_test.go](../internal/store/postgres_test.go#L136-L185) | — | Added 3 `SyncClient` Node tests (local vs owned polling, `visibilitychange` + cleanup, deferred multi-page checkpoint `onChange`), 4 Go auth unit tests + `BenchmarkRevocationCacheHit`, Go server gzip threshold/q=0 + 500-op reduction tests + `BenchmarkServerSyncGzip500Ops`, and Go `TestPrepareOperationsBatchAndCanonicalization`. | Verifies polling/visibility rules, coalescing/TTL expiry, gzip negotiation, and intra-batch dedup/conflict rejection. |

### Verification Results

1. **Automated Test Suites & Build**
   - `npm.cmd test`: **67 / 67 passed**, 0 failed (`1,017.2 ms`).
   - `go test -v -count=1 ./internal/...`: **all executed unit/protocol/server tests passed** (`internal/auth`: 4/4, `internal/protocol`: `TestSharedFixtures` 18 subtests, `internal/server`: 4 tests including `TestServerGzip500OpPayloadReduction`, `internal/store`: `TestPrepareOperationsBatchAndCanonicalization` passed; **`TestPostgresRetriesConcurrencyIsolationAndPagination` was skipped** because `TEST_DATABASE_URL` is unset and Docker daemon is not running).
   - `go build ./cmd/sync-server`: **passed** (verified compilation cleanly into temp output without leaving artifacts).
   - `npm.cmd run build`: **passed** — built release `d7e817b25e76a3bb` with `33` offline assets.
   - `npm.cmd run test:browser -- --project=chromium`: **7 / 7 passed** (`15.8 s`).

2. **Go Benchmarks & Payload Reduction (`AMD Ryzen 7 7840HS`, Windows amd64)**
   - **`BenchmarkRevocationCacheHit-16`**: **`70.35 ns/op`**, `144 B/op`, `1 allocs/op` (vs blocking outbound Firebase HTTPS lookup).
   - **`TestRevocationCacheSingleflightCoalescing`**: `16` concurrent goroutines for one `(uid, iat)` executed **`1`** remote `VerifyIDTokenAndCheckRevoked` call.
   - **`TestServerGzip500OpPayloadReduction`**: 500-op `/v1/sync` response shrunk from **`185,216 B` raw → `4,744 B` gzipped** (**`97.4%` smaller**).
   - **`BenchmarkServerSyncGzip500Ops-16`**: **`2,005,171 ns/op`** (`~2.01 ms/op`), `2,135,508 B/op`, `3,613 allocs/op` (JSON encode + gzip compression of full 500-op page).

3. **Real Chromium App & Sync Probe (`scripts/serve.js` + local gzip mock sync server)**
   - **Local app sanity (`sample` + `personal` ledgers):** `pageErrors = 0`, `syncRequestsOnLocalLedgers = 0`, `#sync-status = "Sample ledger · stays on this device"`.
   - **Live `SyncClient` 3-page `/v1/checkpoint` (1,200 ops) + `/v1/sync` in Chromium (`145 ms` total):**
     - Chromium automatically sent `Accept-Encoding: gzip, deflate, br, zstd`; 5 HTTP responses totaled **`421,521 B` raw → `17,801 B` gzipped (`95.8%` wire reduction)**.
     - `appliedOps = 1200`, `cursor = "1200"`, `onChange` fired **1 time** at completion (deferred across the 3 checkpoint pages while progress messages updated `(500 / 1200)` and `(1000 / 1200)`).
     - `visibilitychange` confirmed interval cleared on `'hidden'` and restarted + synced on `'visible'`, with `0` `pageErrors`.

### Notes Carried Into Phase 5
- Production bundle still serves raw unminified `web/` modules (and loads `antlr4` ~311 KB + `chat.js` unconditionally during initial startup); Phase 5 (`C17`) introduces `esbuild` bundling/minification, lazy `chat.js` loading on first chat interaction, and conditional Service Worker asset precaching while keeping all `node --test` synchronous imports working.

---

## Phase 5 (`C17`) — Build Bundling, Minification, Lazy Chat/ANTLR4 & Conditional Precache

*(Executed at 2026-12-09 22:40 `UTC+07:00`.)*

### What Changed & Why

| ID | File & Symbol | Before | After | Why |
| --- | --- | --- | --- | --- |
| `C17` *(core/chat split)* | [web/db/core.js](../web/db/core.js#L1-L902), [web/db/engine.js](../web/db/engine.js#L1-L8) (`LedgerEngine`, `hasChat`, `setChat`, `answer`, `answerLight`) | `web/db/engine.js` statically imported `../chat.js` at top level, forcing `db/worker.js` to load `chat.js`, generated ANTLR lexer/parser, and `antlr4.web.mjs` on every page load. | Extracted the full SQLite engine into `web/db/core.js` with injected `{ chat }` + `hasChat()` / `setChat()`, and replaced `web/db/engine.js` with an 8-line subclass binding `../chat.js` synchronously. | Lets browser Web Worker defer `chat.js` + ANTLR4 until chat is used while keeping every existing Node unit test synchronous and unchanged. |
| `C17` *(lazy worker + locateFile)* | [web/db/worker.js](../web/db/worker.js#L1-L206), [web/db/client.js](../web/db/client.js#L1-L6), [web/auth/google.js](../web/auth/google.js#L1-L10), [web/app.js](../web/app.js#L49-L577), [web/index.html](../web/index.html#L1-L20) | `worker.js` imported `./engine.js` eagerly, omitted `locateFile` and `sqlite3ApiConfig` VFS disable flags; `index.html` emitted an `<script type="importmap">` for `antlr4`. | `worker.js` imports `./core.js`, sets `sqlite3ApiConfig.disable.vfs.{opfs, 'opfs-wl'} = true`, resolves `../vendor/${file}` via `locateFile`, and lazily imports `../chat.js` on `preloadChat` or first `answer`/`answerLight`; `app.js` triggers `preloadChat` on first `#question` focus or `#chat-examples` pointerdown and passes explicit `workerUrl`/`firebaseUrl`; `index.html` drops the `antlr4` importmap. | Eliminates ~219 KB of raw ANTLR4/parser JS (bundled to 175.3 KB raw / 45.1 KB gz / 37.7 KB br) from initial boot and prevents broken relative WASM/worker URLs inside bundled `esbuild` outputs. |
| `C17` *(build + SW precache)* | [scripts/build.js](../scripts/build.js#L1-L117) | Copied 35 unminified `dist/` files (including `sqlite3.mjs`, `antlr4.mjs`, `sqlite3-opfs-async-proxy.js`, and 208.8 KB `firebase.mjs` even when Firebase is unconfigured) and precached all 35 files. | Uses `esbuild` (`bundle: true`, `minify: true`, `target: ['es2022']`) to emit 4 core assets (`app.js`, `db/worker.js`, lazy `chat.js`, `styles.css`), bundles `firebase.mjs` **only** when Firebase config is present, omits unused `sqlite3-opfs-async-proxy.js` (confirmed unused by `opfs-sahpool`), keeps `sqlite3.wasm` + attribution `.txt` files, sorts asset keys deterministically, and precaches only runtime non-`.txt` assets. | Shrinks `dist/` from **35 files → 14 files** (`-60.0%`), SW precache from **35 → 10 entries** (`-71.4%`), and non-WASM payload by **59.6% raw / 53.5% gz / 51.4% br**. |
| *Regression tests* | [test/database.test.js](../test/database.test.js#L616-L642), [test/sync.test.js](../test/sync.test.js#L342-L362) | — | Added `C17` tests verifying `core.js` SQL queries work without `chat.js`, throw `Chat engine is not loaded.` before `setChat()`, match `engine.js` after `setChat()`, and `LedgerClient(customUrl)` forwards URL + `{ type: 'module' }`. | Prevents regressions in lazy chat binding and bundled worker initialization. |

### Verification Results

1. **Automated Test Suites & Build**
   - `npm.cmd test`: **69 / 69 passed**, 0 failed (`1,089.8 ms`).
   - `go test -v -count=1 ./internal/...`: **all executed unit/protocol/server tests passed** (**`TestPostgresRetriesConcurrencyIsolationAndPagination` skipped** because `TEST_DATABASE_URL` is unset and Docker daemon is not running).
   - `npm.cmd run build`: **passed** — `Built Pocket Ledger df64deaba25191a1 with 12 assets (10 precached).`
   - `npm.cmd run test:browser -- --project=chromium`: **7 / 7 passed** (`16.0 s`), including offline reload + offline chat.

2. **`dist/` Asset Size Comparison (Phase 4 `d7e817b25e76a3bb` → Phase 5 `df64deaba25191a1`)**

| Metric / Asset | Phase 4 (`d7e817b25e76a3bb`) | Phase 5 (`df64deaba25191a1`) | Delta |
| --- | --- | --- | --- |
| Total `dist/` files *(SW precached)* | `35` *(`35` precached)* | **`14`** *(**`10`** precached)* | **-60.0%** files (**-71.4%** precache) |
| **Total `dist/` Raw / Gzip(9) / Brotli** | `2,194,115 B` / `734,586 B` / `622,365 B` | **`1,410,281 B`** / **`559,500 B`** / **`483,898 B`** | **-35.7%** / **-23.8%** / **-22.2%** |
| **Non-WASM JS/CSS/Static Raw / Gzip / Brotli** | `1,315,031 B` / `327,295 B` / `269,460 B` | **`531,197 B`** / **`152,209 B`** / **`130,993 B`** | **-59.6%** / **-53.5%** / **-51.4%** |
| `app.js` *(entry bundled with app modules + sample data)* | `26,909 B` *(entry only, 9 files unbundled)* | **`58,976 B`** *(`15,990 B` gz / `13,803 B` br)* | Single minified entry |
| `db/worker.js` + `db/engine.js` + `vendor/sqlite3.mjs` | `705,744 B` *(`7,728` + `41,144` + `656,872` raw)* | **`259,766 B`** *(`79,478 B` gz / `69,847 B` br)* | **-63.2% raw** |
| `chat.js` *(lazy chunk + `antlr4`)* | `218,949 B` *(8 files, eager)* | **`175,274 B`** *(`45,124 B` gz / `37,679 B` br, lazy)* | Deferred off boot path |
| `styles.css` | `19,087 B` *(`4,737 B` gz)* | **`16,517 B`** *(`4,506 B` gz / `3,909 B` br)* | Minified |
| `vendor/sqlite3.wasm` | `879,084 B` *(`407,291 B` gz)* | `879,084 B` *(`407,291 B` gz / `352,905 B` br)* | Fixed WASM binary |
| `vendor/firebase.mjs` & `sqlite3-opfs-async-proxy.js` | `208,826 B` + `32,462 B` | **Omitted (`0 B`)** when unconfigured | **-241,288 B** raw |

3. **Real Chromium Cold Startup, Lazy Chat & Cold-Offline-Chat Probe (`scripts/serve.js`)**
   - **Probe 1 (`serviceWorkers: 'block'` cold startup → chat interaction):**
     - Cold load reached ready state in **`309.1 ms`** across **`8` requests** (`0` failures, `0` `pageErrors`, `0` `consoleErrors`).
     - **`chat.js` requests before interacting with chat:** **`0`** (`0` `opfs-async-proxy`, `0` `firebase.mjs`).
     - Focusing `#question` and submitting `"How much did I spend all time?"` fetched `/assets/df64deaba25191a1/chat.js` **1 time** (`HTTP 200`) and rendered `"You spent $22,076.10 across all dates. From 132 expense entries."`
   - **Probe 2 (Service Worker precache → Offline reload → Cold offline chat):**
     - Loaded online without focusing/using chat until `#offline-status` reported `"Offline app is ready"`.
     - Switched context completely offline (`setOffline(true)`), reloaded, and asked both `"How much did I spend all time?"` and `"Compare November 2026 to October 2026"`: both rendered exact answers (`"You spent $246.20 more in November 2026 than in October 2026."`), with `failedOfflineRequests: []` and `pageErrors: 0`.

---

*Phase 6 (`C18`) remains unscheduled pending explicit user approval.*
