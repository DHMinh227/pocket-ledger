# Backup and recovery

## Device backups

Use **Data & sync → Export full backup** for an unencrypted JSON backup. The versioned JSON contains currency, ledger metadata, all record states and field versions, deletion and restore markers, the operation log, and pending flags. CSV is for analysis and does not retain synchronization/recovery metadata.

Up to five recent automatic checkpoints are stored inside SQLite (daily snapshots plus automatic pre-merge safety checkpoints) and can be downloaded from Data & sync. They do not survive clearing site storage. Keep a full exported copy outside the browser before clearing site data, removing a device, or replacing a damaged database.

**Open backup…** checks its format and supported version, validates operations, rebuilds state, and checks that history matches the recorded values and tombstones. It opens a separate **Recovered ledger**, retaining the current ledgers. The recovered ledger has no remote account binding. Use **Data & sync** to switch between recovered, device-only, and retained account ledgers. To sync recovered entries, explicitly copy that local ledger into a selected Google account. The original operation history remains locally available; new remote entries receive fresh IDs.

Backups exported by this version use `format: "pocket-ledger"`, `version: 1`, and `currency: "USD"`. The UI accepts files up to 50 MiB. Export periodically; exceptionally large histories require an operator-assisted import or raising the UI's file-size limit after checking browser memory. Plain JSON imports never replace existing data. Opening unrecognized or inconsistent files fails before creating or modifying a ledger.

## Encrypted sync packs (`.pledger`)

Use **Data & sync → Export encrypted pack…** to create a compressed, password-protected `.pledger` file for transferring or merging edits between devices without a server (for example via USB, cloud drive, Syncthing, NAS, or messaging).

- **Encryption & compression:** The ledger's JSON payload is compressed with `gzip` and encrypted locally in the browser using `AES-256-GCM` with a key derived from your passphrase via `PBKDF2-HMAC-SHA256` (600,000 iterations, random 128-bit salt, random 96-bit nonce). The 40-byte binary header (`PLDG`, version, KDF, compression, cipher, iteration count, salt, nonce) contains no ledger metadata and is authenticated as GCM additional data (`AAD`).
- **Two-device merge workflow:**
  1. On Device A, open **Data & sync → Export encrypted pack…** and enter a passphrase of at least 12 characters.
  2. Transfer the `.pledger` file to Device B. Without the passphrase, the file cannot be read or modified without detection.
  3. On Device B, open **Data & sync → Import & merge pack…** (or select the `.pledger` file in **Open backup…**), enter the passphrase, and review the read-only summary (`new changes`, `already on device`, added/updated entries).
  4. Choose **Merge into \<ledger\>** to apply unseen operations atomically using the same field-level HLC and delete-wins rules used by online sync, or choose **Open as separate ledger** to inspect it independently.
- **Pre-merge safety checkpoint:** Before applying any unseen changes during a merge, Pocket Ledger automatically writes a local pre-merge checkpoint inside the same SQLite transaction so you can recover the prior state from **Data & sync**.
- **Passphrase loss & browser context:** Passphrases are never stored or transmitted. If you forget the passphrase, the `.pledger` file cannot be decrypted. Browser Web Crypto and Compression Streams require a secure context (`https://` or `http://localhost` / `http://127.0.0.1`).

## Deleted entries and competing edits

The Deleted transactions section offers an explicit restore. A concurrent edit cannot restore a deleted entry. Recent changes retains both winning and superseded amounts; **Use amount** creates a new local edit with the selected amount. History from a recovered backup remains visible. Synchronization propagates mistaken deletions, so it does not replace an independent backup.

## PostgreSQL backups

Schedule backups on the chosen host and protect them like financial records. For PostgreSQL's own utilities, for example:

```powershell
pg_dump --dbname=$env:DATABASE_URL --format=custom --file='C:\private-backups\pocket-ledger.dump'
```

Use a protected external location and retain multiple recovery points. A production provider may supply managed snapshots/PITR; verify the restore process using a separate database and credentials, rather than assuming snapshot creation proves recovery.

Restore into a new database while the production sync service continues using the old one:

```powershell
createdb --maintenance-db=$env:ADMIN_DATABASE_URL pocket_ledger_recovery
pg_restore --dbname=$env:RECOVERY_DATABASE_URL --no-owner --exit-on-error 'C:\private-backups\pocket-ledger.dump'
```

Check `ledger_schema`, each ledger head, all operations through that head, and owner isolation against known test data. The `internal/store` tests exercise retries, concurrent uploads, fixed checkpoint pages, pagination, and ownership against a disposable real PostgreSQL database when `TEST_DATABASE_URL` is set.

Before pointing devices at a restored production database, pause sync and export their unsent changes. A restored server can be older than a device's cursor. This implementation detects that situation and refuses to advance/reset the cursor silently. Reconcile saved device exports into a newly initialized account ledger in a controlled migration. Automated reconciliation after a server point-in-time rollback and history compaction are not implemented.

## Damaged or unavailable browser storage

Startup errors preserve the OPFS files and legacy values. A second-tab warning requires closing the owning tab and retrying. A schema-version warning requires a compatible newer app. A storage/corruption error requires exporting the browser origin's OPFS files through developer tools or filesystem inspection before any reset. Restore a known exported backup into a fresh browser profile/origin; there is no destructive automatic reset. Persistent-storage permission reduces automatic eviction where the browser grants it; it does not prevent explicit clearing or replace backups.
