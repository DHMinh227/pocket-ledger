---
name: security-audit
description: >-
  Use this skill when the user asks to audit Pocket Ledger for security vulnerabilities,
  auth/CORS bypasses, SQLite/PostgreSQL transaction bugs, CRDT sync edge cases, or
  concurrency issues.
---

# Pocket Ledger Security & Bug Audit

## Checklist

1. **Go Sync Server (`cmd/sync-server/`, `internal/auth/`, `internal/server/`)**
   - Verify `owner` is derived strictly from verified Firebase UID (`VerifyIDTokenAndCheckRevoked`), never request payload.
   - Check CORS (`ALLOWED_ORIGINS`), `MaxBytesReader` (1 MiB), HTTP timeouts, error leakage, and method/content-type enforcement.
   - Check startup guards (e.g., rejecting `FIREBASE_AUTH_EMULATOR_HOST` in prod).
2. **PostgreSQL & Sync Protocol (`internal/store/`, `internal/protocol/`, `web/sync/protocol.js`)**
   - Verify `ledger_heads` `FOR UPDATE` row lock precedes sequence allocation and `tx.Commit` succeeds before response.
   - Check `strconv.ParseInt` error handling, integer overflows, `jsonb` equality edge cases, and Go vs JS parity on `protocol/fixtures.json`.
   - Check HLC clock bounds, decimal cursor ordering, and delete-wins CRDT merge invariants.
3. **Browser Storage, Worker & UI (`web/db/`, `web/sync/client.js`, `web/app.js`, `web/ui/`)**
   - Verify OPFS SAH pool VFS lock, `BEGIN IMMEDIATE` atomicity, and absence of XSS (`innerHTML` vs `textContent`) or CSV formula injection.
   - Check `importBackup`, `localStorage` migration, service worker caching boundaries, and multi-account / race conditions.
4. **Verification**
   - Run `go test ./...` and `npm.cmd test` (and `go test -race ./...` if CGO is enabled).
   - Report concrete findings with `file:line`, impact, and remediation.
