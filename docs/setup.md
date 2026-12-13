# Connect Google accounts and synchronization

The web app works locally without this setup. The published static site cannot run the Go service; deploy that service and PostgreSQL on a host you control.

## Firebase

1. Create or select a Firebase project and register a web app.
2. Enable **Authentication → Sign-in method → Google**.
3. Add the app's production hostname and your development hostname to Authentication's authorized domains. Use the same origin consistently when developing, because `localhost` and `127.0.0.1` have different storage.
4. Copy the public Firebase web configuration into `web/config.local.json`, alongside your sync API's HTTPS origin:

```json
{
  "syncUrl": "https://sync.your-domain.example",
  "firebase": {
    "apiKey": "your-public-firebase-web-api-key",
    "authDomain": "your-project.firebaseapp.com",
    "projectId": "your-project",
    "appId": "your-web-app-id"
  }
}
```

`config.local.json` is ignored by Git. The build includes those public values in the app's hashed `config.json` and offline cache. Rebuild and publish after configuration changes. A Firebase web API key is public configuration; service-account private keys belong only on the backend.

The backend uses the official Firebase Admin Go SDK and verifies token signature, audience, expiry, user-disabled state, and revocation. By default, revocation checks for a given `(uid, iat)` pair are cached in memory for up to `60s` (`REVOCATION_CACHE_TTL`, set `0` for strict per-request remote checks) so multi-page checkpoint downloads do not repeat outbound Firebase lookups while keeping revocation latency bounded. Use application-default credentials in managed hosting, or set `GOOGLE_APPLICATION_CREDENTIALS` to an external service-account JSON file with permission to verify users. No account IDs supplied in request bodies are trusted. The production entrypoint refuses Firebase emulator mode.

## Native Go service

Create a dedicated PostgreSQL database and user. Use TLS for a database connection that crosses a network outside your trusted host/container network.

```powershell
$env:DATABASE_URL = 'postgres://pocket:URL-ENCODED-PASSWORD@127.0.0.1:5432/pocket_ledger?sslmode=disable'
$env:FIREBASE_PROJECT_ID = 'your-project'
$env:GOOGLE_APPLICATION_CREDENTIALS = 'C:\private\firebase-admin.json'
$env:ALLOWED_ORIGINS = 'http://127.0.0.1:5173,https://pocket-ledger-92f6c.wavykingfisher32.chatgpt.site'
$env:LISTEN_ADDR = '127.0.0.1:8080'
go run ./cmd/sync-server
```

The server applies its versioned schema at startup, under a PostgreSQL advisory lock. It refuses a newer schema. Put an HTTPS reverse proxy in front of port 8080 in production. Add only the exact frontend origins to `ALLOWED_ORIGINS`; CORS does not replace authentication. Health is available at `/healthz`.

For development, `syncUrl` may be `http://127.0.0.1:8080` or `http://localhost:8080`. Production URLs must use HTTPS. Keep the default checked-in configuration empty when sharing a local-only build.

## Docker option

Copy `.env.example` to `.env`, set a strong database password in both `POSTGRES_PASSWORD` and the URL (URL-encode special characters), and set your Firebase project and exact frontend origins. Put the backend service-account file at `secrets/firebase-admin.json`. These files are ignored by Git and the Docker build context. Then run:

```powershell
docker compose up --build -d
```

The Go service listens on loopback port 8080, ready for an HTTPS reverse proxy. PostgreSQL stays on the internal container network and persists in the `ledger-data` volume. The compose file uses PostgreSQL 18's `/var/lib/postgresql` volume layout. Do not remove that volume to update the app.

## Link a ledger

Open **Data & sync → Sign in with Google**. Signing in does not upload a device-only ledger. Choose **Open my Google ledger** to download the account's ledger, or open your local personal ledger and choose **Copy this local ledger to Google** to copy its visible entries into that account. Each local ledger can be copied to a given account once. Original local data remains available through **Open device-only ledger**.

Account copies are isolated by Firebase UID in both SQLite and PostgreSQL. Switching Google accounts cannot upload the previous account's entries. Sign-out offers keeping a local offline copy or downloading a full backup and removing the account copy from the device. Keeping a copy permits offline access to it without a new Google login; use the remove option on a shared device.

An initial checkpoint is downloaded in pages against a fixed committed cursor. Totals and chat stay unavailable until the complete initial ledger has arrived. Edits remain local during this download. Normal sync then catches up with subsequent changes and uploads pending edits. Authentication expiry or connectivity loss pauses sync without discarding pending operations.

## Operational completion

Before using real synchronized data, verify Google sign-in against your configured project on two devices, configure scheduled encrypted PostgreSQL backups on your host, and perform the restore exercise in [recovery.md](recovery.md). The application supplies export/recovery controls and the sync service; it does not provision a cloud account, backup scheduler, HTTPS certificate, or hosting subscription.
