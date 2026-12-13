# Desktop local-first architecture

```text
Browser UI ── RPC ── dedicated worker ── SQLite WASM ── OPFS
                        │
                  ledger engine
                  ANTLR → AST → semantics → query → formatted answer

Sync client ── Firebase ID token ── Go service ── PostgreSQL
     │                                │
     └── SQLite pending operations    └── verify identity and append changes
```

The existing UI and chat language remain intact. `web/db/engine.js` owns validation, mutations, querying, migration, audit history, checkpoints, and export/recovery. `web/db/worker.js` owns the SQLite connection. All worker requests run sequentially. A Web Lock prevents another tab from initializing the SAH pool while the owner is active. OPFS failures are surfaced; the app never silently downgrades to nonpersistent memory.

SQLite writes use `BEGIN IMMEDIATE`: record state, versions, operation history, and pending status commit or roll back together. Incoming changes, acknowledgements, and the download cursor also commit atomically. Each browser profile has a random device ID and a persisted hybrid logical clock. Schema versions are retained in SQLite. Legacy sample/personal arrays migrate once without deleting their original `localStorage` keys. Mode selection and the active personal ledger persist in SQLite.

The worker imports the existing ANTLR lexer, parser, AST, semantic analysis, evaluator, and answer formatter. Dashboard summaries invoke the same engine and `summarize()` calculation implementation used by chat. No financial query requires network access. Amounts are integer cents, dates are calendar strings, currency is USD, and amounts/record counts are bounded so accumulated totals remain safe integers.

The service worker precaches a whole hashed release, including lazy auth and parser modules and WASM. Navigation uses a consistent cached app shell; immutable assets can be read from the current or preceding release. A worker upgrade activates on the next load and retains the previous asset cache for existing tabs. The service worker does not synchronize account data or cache API requests. Sync runs on foreground edits, reconnect, explicit request, and once a minute while the page is open. Failed attempts back off to five minutes.

The Go server authenticates every request. Owner identity is always taken from a verified Firebase token. The PostgreSQL primary keys include that owner and the ledger ID. Under the per-ledger row lock, a batch checks duplicate IDs, allocates sequences, stores operations, and returns a page. The response is emitted only after commit. A failed or repeated upload is safe; the client retains pending operations until the server acknowledges them.

Initial downloads use a fixed-cursor checkpoint, bounded to 500 operations per page. Because history is retained and immutable, checkpoint pages remain valid between HTTP requests, even while new uploads commit. An interrupted download resumes from its locally committed cursor and may take a new checkpoint high-water cursor. Once complete, regular sync starts from that cursor. There is no history compaction in this version, so old devices can always replay the log. Merkle trees and compacted materialized server checkpoints are later optimizations.

Field values merge independently except for transaction type and category, which form one classification group. Delete IDs and explicit restore references form grow-only sets, giving delete-wins semantics for concurrent edits. Competing values remain in operation history. See the [protocol specification](../protocol/README.md).

Local checkpoints preserve up to five recent automatic snapshots per ledger (daily snapshots plus pre-merge safety checkpoints). Full JSON exports retain history, pending metadata, and deletion markers. Import validates/rebuilds exported state from its history and opens a separate unassociated recovery ledger; it does not replace an existing ledger or silently reconnect an old account. See [recovery.md](recovery.md).

No native mobile app, bank integration, household sharing, currency conversion, end-to-end encryption, or remote device wipe is implemented. Firebase sign-in is account authentication; it does not encrypt SQLite, browser credentials, exported files, or PostgreSQL. The server operator can access stored data. HTTPS, protected host storage, restricted database access, and protected backups are deployment responsibilities.
