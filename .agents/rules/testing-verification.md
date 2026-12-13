---
trigger: model_decision
description: "Apply when writing, running, or debugging unit tests, PostgreSQL integration tests, or Playwright browser tests."
---

# Testing & Verification Rules

- **JS / Grammar / SQLite / Sync unit tests:** `npm.cmd test`
- **Go unit & protocol tests:** `go test ./...`
- **Go PostgreSQL integration tests:** Set `$env:TEST_DATABASE_URL` to a disposable DB only, then run `go test ./... -count=1`.
- **Browser E2E (Playwright):** Rebuild first if `web/` changed (`npm.cmd run build`), then run `npm.cmd run test:browser -- --project=chromium` (or full `npm.cmd run test:browser` for Chromium, Edge, and Firefox). Note: Windows WebKit is excluded due to OPFS SyncAccessHandle failure.
- Never relax assertions or skip fixture checks in `test/protocol.test.js` or `internal/protocol/protocol_test.go`.
