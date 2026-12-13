import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  MAX_AMOUNT,
  MAX_RECORDS,
  PROTOCOL,
  mergeOperation,
  nextClock,
  validateEntry,
  validateOperation,
} from '../web/sync/protocol.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_ENV_PATH = path.join(PROJECT_ROOT, '.env');
const DEFAULT_BACKUP_DIR = path.join(PROJECT_ROOT, 'backups', 'simplefin');
const DEFAULT_STATE_PATH = path.join(DEFAULT_BACKUP_DIR, 'state.json');
const DEFAULT_DEVICE_ID_FALLBACK = '00000000-0000-4000-8000-000000000001';
const SECONDS_PER_DAY = 86400;

/**
 * Loads key=value pairs from a .env file without overwriting existing env vars.
 */
export function loadDotEnv(envPath, targetEnv = process.env) {
  if (!fs.existsSync(envPath)) return {};
  const raw = fs.readFileSync(envPath, 'utf8');
  const loaded = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = trimmed.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    loaded[key] = value;
    if (!(key in targetEnv)) {
      targetEnv[key] = value;
    }
  }
  return loaded;
}

/**
 * Updates or appends a single KEY=VALUE entry in a .env file.
 */
export function upsertDotEnv(envPath, key, value) {
  const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  const lines = existing ? existing.split(/\r?\n/) : [];
  const prefix = `${key}=`;
  let replaced = false;
  const nextLines = lines.map((line) => {
    if (line.trimStart().startsWith(prefix)) {
      replaced = true;
      return `${key}=${value}`;
    }
    return line;
  });
  if (!replaced) {
    if (nextLines.length && nextLines[nextLines.length - 1] !== '') nextLines.push('');
    nextLines.push(`${key}=${value}`);
  }
  fs.writeFileSync(envPath, `${nextLines.join('\n').replace(/\n*$/, '\n')}`, 'utf8');
}

/**
 * Parses a decimal string amount (e.g. "-42.50", "1250.00") into signed integer cents
 * without using floating-point arithmetic.
 */
export function parseAmountToSignedCents(raw) {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  const match = text.match(/^(-)?(\d+)(?:\.(\d+))?$/);
  if (!match) return null;
  const isNegative = Boolean(match[1]);
  const wholeText = match[2];
  const fracText = match[3] || '';
  if (wholeText.length > 10) return null;
  const dollars = Number.parseInt(wholeText, 10);
  const twoDigits = fracText.slice(0, 2).padEnd(2, '0');
  let cents = dollars * 100 + Number.parseInt(twoDigits, 10);
  if (fracText.length > 2 && Number.parseInt(fracText[2], 10) >= 5) {
    cents += 1;
  }
  if (!Number.isInteger(cents) || cents <= 0 || cents > MAX_AMOUNT) {
    return null;
  }
  return {
    type: isNegative ? 'expense' : 'income',
    amountCents: cents,
  };
}

/**
 * Normalizes whitespace and truncates a description to at most 80 UTF-16 code units,
 * never splitting a UTF-16 surrogate pair.
 */
export function truncateDescription(raw) {
  const collapsed = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!collapsed) return 'Bank transaction';
  if (collapsed.length <= 80) return collapsed;
  let end = 80;
  const code = collapsed.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  const sliced = collapsed.slice(0, end).trimEnd();
  return sliced || 'Bank transaction';
}

const EXPENSE_RULES = [
  ['Housing', /\b(rent|mortgage|hoa|property tax|apartment|lease|landlord)\b/i],
  ['Food & drink', /\b(grocery|groceries|supermarket|whole foods|trader joe|kroger|aldi|costco|walmart|safeway|cafe|coffee|starbucks|restaurant|dining|bakery|chipotle|mcdonald|uber eats|doordash|grubhub|pizza|bar|pub)\b/i],
  ['Transport', /\b(uber|lyft|taxi|transit|metro|subway|bus|train|amtrak|airline|flight|gas|fuel|shell|chevron|exxon|bp|parking|toll|ezpass|auto|car wash)\b/i],
  ['Entertainment', /\b(netflix|spotify|hulu|disney|max|prime video|youtube|cinema|theater|movie|concert|ticketmaster|steam|playstation|xbox|nintendo|kindle|audible)\b/i],
  ['Bills', /\b(electric|power|water|sewer|utility|utilities|internet|comcast|xfinity|verizon|at&t|t-mobile|phone|mobile|insurance|geico|state farm|progressive|subscription|icloud|google one)\b/i],
  ['Health', /\b(pharmacy|cvs|walgreens|rite aid|doctor|dental|dentist|clinic|hospital|medical|vision|optometry|therapy|gym|fitness|planet fitness)\b/i],
  ['Shopping', /\b(amazon|target|best buy|apple store|ikea|home depot|lowe's|lowes|uniqlo|zara|nike|nordstrom|ebay|etsy|sephora)\b/i],
];

const INCOME_RULES = [
  ['Salary', /\b(payroll|salary|direct deposit|adp|gusto|paycheck|wage|employer)\b/i],
  ['Freelance', /\b(freelance|consulting|invoice|stripe|upwork|fiverr|contract|client payment)\b/i],
];

/**
 * Classifies a transaction description into a valid Pocket Ledger category.
 */
export function classifyTransaction(description, type) {
  const text = String(description || '');
  if (type === 'income') {
    for (const [category, pattern] of INCOME_RULES) {
      if (pattern.test(text)) return category;
    }
    return 'Other income';
  }
  for (const [category, pattern] of EXPENSE_RULES) {
    if (pattern.test(text)) return category;
  }
  return 'Other';
}

/**
 * Converts a Unix epoch timestamp (seconds) into a YYYY-MM-DD UTC calendar date.
 */
export function epochToIsoDate(epochSeconds) {
  const num = Number(epochSeconds);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid SimpleFIN timestamp: ${epochSeconds}`);
  }
  const date = new Date(num * 1000);
  if (Number.isNaN(date.valueOf())) {
    throw new Error(`Invalid SimpleFIN date for timestamp: ${epochSeconds}`);
  }
  return date.toISOString().slice(0, 10);
}

/**
 * Generates deterministic, protocol-compliant Pocket Ledger recordId and operationId
 * from a SimpleFIN (accountId, transactionId) pair.
 */
export function deterministicIds(accountId, txId) {
  const key = `${accountId}\0${txId}`;
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 24);
  return {
    dedupeKey: `${accountId}:${txId}`,
    recordId: `sfin:${digest}`,
    opId: `sfin:op:${digest}`,
  };
}

/**
 * Exchanges a Base64-encoded SimpleFIN Setup Token for a SimpleFIN Access URL.
 */
export async function claimSetupToken(setupToken, fetchImpl = fetch) {
  const trimmed = String(setupToken || '').trim();
  if (!trimmed) {
    throw new Error('Setup token is empty.');
  }
  const claimUrl = Buffer.from(trimmed, 'base64').toString('utf8').trim();
  let parsed;
  try {
    parsed = new URL(claimUrl);
  } catch {
    throw new Error('Setup token did not decode to a valid claim URL.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Decoded claim URL must use HTTP(S).');
  }
  const response = await fetchImpl(parsed.toString(), {
    method: 'POST',
    headers: { 'Content-Length': '0' },
  });
  if (!response.ok) {
    throw new Error(`SimpleFIN claim failed with HTTP ${response.status}.`);
  }
  const accessUrl = (await response.text()).trim();
  let accessParsed;
  try {
    accessParsed = new URL(accessUrl);
  } catch {
    throw new Error('SimpleFIN claim did not return a valid access URL.');
  }
  if (!accessParsed.username && !accessParsed.password) {
    throw new Error('SimpleFIN access URL did not include credentials.');
  }
  return accessUrl;
}

/**
 * Fetches accounts and transactions from a SimpleFIN Bridge Access URL.
 */
export async function fetchSimplefinAccounts(accessUrl, { startDate, endDate, fetchImpl = fetch } = {}) {
  let parsed;
  try {
    parsed = new URL(accessUrl);
  } catch {
    throw new Error('Invalid SIMPLEFIN_ACCESS_URL.');
  }
  const username = decodeURIComponent(parsed.username || '');
  const password = decodeURIComponent(parsed.password || '');
  parsed.username = '';
  parsed.password = '';
  const base = parsed.toString().replace(/\/$/, '');
  const endpoint = new URL(`${base}/accounts`);
  if (Number.isFinite(startDate)) {
    endpoint.searchParams.set('start-date', String(Math.floor(startDate)));
  }
  if (Number.isFinite(endDate)) {
    endpoint.searchParams.set('end-date', String(Math.floor(endDate)));
  }
  const auth = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
  const response = await fetchImpl(endpoint.toString(), {
    method: 'GET',
    headers: {
      Authorization: `Basic ${auth}`,
      Accept: 'application/json',
    },
  });
  if (!response.ok) {
    throw new Error(`SimpleFIN /accounts request failed with HTTP ${response.status}.`);
  }
  return response.json();
}

/**
 * Transforms a SimpleFIN /accounts response into validated Pocket Ledger v1 operations,
 * deduplicating against previously seen transaction keys in `state`.
 */
export function transformSimplefinPayload(payload, state, { includePending = false, now = Date.now() } = {}) {
  const accounts = Array.isArray(payload?.accounts) ? payload.accounts : [];
  const errors = Array.isArray(payload?.errors) ? payload.errors : [];
  const seen = new Set(Array.isArray(state?.seenKeys) ? state.seenKeys : []);
  const deviceId = state?.deviceId || DEFAULT_DEVICE_ID_FALLBACK;
  let clock = state?.lastClock || '';

  const existingOpCount = Array.isArray(state?.operations) ? state.operations.length : 0;
  const newOperations = [];
  const stats = {
    accountsTotal: accounts.length,
    accountsUsd: 0,
    skippedNonUsdAccounts: 0,
    transactionsScanned: 0,
    added: 0,
    skippedDuplicate: 0,
    skippedPending: 0,
    skippedInvalidAmount: 0,
    skippedInvalidDate: 0,
    skippedCapacity: 0,
    simplefinErrors: errors,
  };

  for (const account of accounts) {
    const currency = String(account?.currency || '').toUpperCase();
    if (currency !== 'USD') {
      stats.skippedNonUsdAccounts += 1;
      continue;
    }
    stats.accountsUsd += 1;
    const accountId = String(account?.id || account?.name || 'default');
    const txs = Array.isArray(account?.transactions) ? account.transactions : [];
    for (const tx of txs) {
      stats.transactionsScanned += 1;
      if (tx?.pending === true && !includePending) {
        stats.skippedPending += 1;
        continue;
      }
      const txId = tx?.id ? String(tx.id) : `${tx?.posted ?? tx?.transacted_at ?? ''}:${tx?.amount ?? ''}:${tx?.description ?? ''}`;
      const { dedupeKey, recordId, opId } = deterministicIds(accountId, txId);
      if (seen.has(dedupeKey)) {
        stats.skippedDuplicate += 1;
        continue;
      }
      if (existingOpCount + newOperations.length >= MAX_RECORDS) {
        stats.skippedCapacity += 1;
        continue;
      }
      const parsedAmount = parseAmountToSignedCents(tx?.amount);
      if (!parsedAmount) {
        stats.skippedInvalidAmount += 1;
        continue;
      }
      const rawTimestamp = (Number(tx?.transacted_at) > 0 ? tx.transacted_at : null)
        ?? (Number(tx?.posted) > 0 ? tx.posted : null);
      if (rawTimestamp === null) {
        stats.skippedInvalidDate += 1;
        continue;
      }
      const date = epochToIsoDate(rawTimestamp);
      const description = truncateDescription(tx?.description || tx?.payee || account?.name);
      const category = classifyTransaction(description, parsedAmount.type);

      clock = nextClock(clock, deviceId, now);
      const op = {
        protocol: PROTOCOL,
        id: opId,
        ledgerId: 'main',
        deviceId,
        recordId,
        clock,
        kind: 'put',
        fields: {
          amountCents: parsedAmount.amountCents,
          date,
          description,
          classification: { type: parsedAmount.type, category },
        },
        restores: [],
      };
      validateOperation(op, now);
      seen.add(dedupeKey);
      newOperations.push(op);
      stats.added += 1;
    }
  }

  return {
    operations: newOperations,
    nextState: {
      ...state,
      deviceId,
      lastClock: clock || state?.lastClock || '',
      seenKeys: [...seen],
    },
    stats,
  };
}

/**
 * Builds a Pocket Ledger v1 backup object compatible with LedgerEngine.importBackup().
 */
export function buildPocketLedgerBackup(operations, { now = Date.now(), ledgerName = 'SimpleFIN Sync' } = {}) {
  const records = new Map();
  const timestamp = new Date(now).toISOString();
  for (const op of operations) {
    validateOperation(op, now);
    records.set(op.recordId, mergeOperation(records.get(op.recordId), op));
  }
  const recordList = [...records.values()];
  for (const record of recordList) {
    const entry = materializeRecordForValidation(record);
    if (entry) validateEntry(entry);
  }
  return {
    format: 'pocket-ledger',
    version: 1,
    currency: 'USD',
    exportedAt: timestamp,
    ledger: {
      id: 'simplefin',
      name: ledgerName,
      owner: null,
      cursor: '0',
      updatedAt: now,
    },
    records: recordList,
    operations: operations.map((operation) => ({
      pending: 0,
      received_at: timestamp,
      operation,
    })),
  };
}

function materializeRecordForValidation(record) {
  const keys = ['amountCents', 'date', 'description', 'classification'];
  if (!keys.every((k) => k in record.values)) return null;
  const { classification, ...fields } = record.values;
  return { id: record.id, ...fields, ...classification };
}

/**
 * Resolves a Firebase ID token either directly from POCKET_LEDGER_FIREBASE_TOKEN
 * or by exchanging FIREBASE_REFRESH_TOKEN using FIREBASE_WEB_API_KEY.
 */
export async function resolveFirebaseIdToken(env, fetchImpl = fetch) {
  if (env.POCKET_LEDGER_FIREBASE_TOKEN) {
    return env.POCKET_LEDGER_FIREBASE_TOKEN.trim();
  }
  if (env.FIREBASE_WEB_API_KEY && env.FIREBASE_REFRESH_TOKEN) {
    const endpoint = `https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(env.FIREBASE_WEB_API_KEY.trim())}`;
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: env.FIREBASE_REFRESH_TOKEN.trim(),
    });
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!response.ok) {
      throw new Error(`Firebase token refresh failed with HTTP ${response.status}.`);
    }
    const payload = await response.json();
    if (!payload?.id_token) {
      throw new Error('Firebase token refresh response lacked id_token.');
    }
    return payload.id_token;
  }
  return null;
}

/**
 * Pushes Pocket Ledger operations to POST /v1/sync in batches of at most 100.
 */
export async function pushOperationsToSyncServer(
  operations,
  { syncUrl, idToken, cursor = '0', fetchImpl = fetch },
) {
  if (!syncUrl || !idToken) {
    throw new Error('syncUrl and idToken are required for remote sync.');
  }
  const base = syncUrl.replace(/\/$/, '');
  let currentCursor = String(cursor || '0');
  let pushed = 0;
  const acknowledged = [];

  for (let i = 0; i < operations.length; i += 100) {
    const batch = operations.slice(i, i + 100);
    const response = await fetchImpl(`${base}/v1/sync`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        protocol: PROTOCOL,
        ledgerId: 'main',
        cursor: currentCursor,
        operations: batch,
      }),
    });
    if (!response.ok) {
      throw new Error(`Pocket Ledger /v1/sync failed with HTTP ${response.status}.`);
    }
    const result = await response.json();
    if (result?.cursor) currentCursor = String(result.cursor);
    if (Array.isArray(result?.acknowledged)) {
      acknowledged.push(...result.acknowledged);
    }
    pushed += batch.length;
  }

  return { pushed, cursor: currentCursor, acknowledged };
}

function parseCliArgs(argv) {
  const args = {
    claimToken: null,
    days: null,
    includePending: false,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--claim') {
      args.claimToken = argv[++i] || '';
    } else if (arg.startsWith('--claim=')) {
      args.claimToken = arg.slice('--claim='.length);
    } else if (arg === '--days') {
      args.days = Number.parseInt(argv[++i], 10);
    } else if (arg.startsWith('--days=')) {
      args.days = Number.parseInt(arg.slice('--days='.length), 10);
    } else if (arg === '--include-pending') {
      args.includePending = true;
    } else if (arg === '--dry-run') {
      args.dryRun = true;
    }
  }
  return args;
}

function loadState(statePath) {
  if (!fs.existsSync(statePath)) {
    return {
      deviceId: randomUUID().toLowerCase(),
      lastClock: '',
      lastSyncEpoch: null,
      syncCursor: '0',
      seenKeys: [],
      syncedOpIds: [],
      operations: [],
    };
  }
  const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  return {
    deviceId: parsed.deviceId || randomUUID().toLowerCase(),
    lastClock: parsed.lastClock || '',
    lastSyncEpoch: parsed.lastSyncEpoch ?? null,
    syncCursor: parsed.syncCursor || '0',
    seenKeys: Array.isArray(parsed.seenKeys) ? parsed.seenKeys : [],
    syncedOpIds: Array.isArray(parsed.syncedOpIds) ? parsed.syncedOpIds : [],
    operations: Array.isArray(parsed.operations) ? parsed.operations : [],
  };
}

async function main() {
  loadDotEnv(DEFAULT_ENV_PATH, process.env);
  const cli = parseCliArgs(process.argv.slice(2));

  if (cli.claimToken !== null) {
    const accessUrl = await claimSetupToken(cli.claimToken);
    upsertDotEnv(DEFAULT_ENV_PATH, 'SIMPLEFIN_ACCESS_URL', accessUrl);
    console.log(
      JSON.stringify(
        {
          status: 'claimed',
          envPath: DEFAULT_ENV_PATH,
          message: 'Saved SIMPLEFIN_ACCESS_URL to .env. Run `npm.cmd run sync:simplefin` next.',
        },
        null,
        2,
      ),
    );
    return;
  }

  const accessUrl = process.env.SIMPLEFIN_ACCESS_URL?.trim();
  if (!accessUrl) {
    console.error(
      [
        'Missing SIMPLEFIN_ACCESS_URL in .env.',
        'To connect your SimpleFIN Bridge account:',
        '  1. Create a Setup Token at https://beta-bridge.simplefin.org',
        '  2. Run: npm.cmd run sync:simplefin -- --claim <SETUP_TOKEN>',
        '  3. Run: npm.cmd run sync:simplefin',
      ].join('\n'),
    );
    process.exitCode = 2;
    return;
  }

  const nowMs = Date.now();
  const nowEpoch = Math.floor(nowMs / 1000);
  const state = loadState(DEFAULT_STATE_PATH);

  const lookbackDays = Number.isInteger(cli.days) && cli.days > 0 ? cli.days : null;
  const startDate = lookbackDays
    ? nowEpoch - lookbackDays * SECONDS_PER_DAY
    : state.lastSyncEpoch
      ? Math.max(0, state.lastSyncEpoch - 7 * SECONDS_PER_DAY)
      : nowEpoch - 30 * SECONDS_PER_DAY;

  const payload = await fetchSimplefinAccounts(accessUrl, {
    startDate,
    endDate: nowEpoch,
  });

  const { operations: newOps, nextState, stats } = transformSimplefinPayload(payload, state, {
    includePending: cli.includePending,
    now: nowMs,
  });

  const allOperations = [...state.operations, ...newOps];
  const updatedState = {
    ...nextState,
    lastSyncEpoch: nowEpoch,
    operations: allOperations,
  };

  let latestBackupPath = path.join(DEFAULT_BACKUP_DIR, 'pocket-ledger-simplefin-latest.json');
  let datedBackupPath = path.join(
    DEFAULT_BACKUP_DIR,
    `pocket-ledger-simplefin-${new Date(nowMs).toISOString().slice(0, 10)}.json`,
  );

  if (!cli.dryRun) {
    fs.mkdirSync(DEFAULT_BACKUP_DIR, { recursive: true });
    const backup = buildPocketLedgerBackup(allOperations, { now: nowMs });
    const serialized = JSON.stringify(backup, null, 2);
    fs.writeFileSync(latestBackupPath, serialized, 'utf8');
    fs.writeFileSync(datedBackupPath, serialized, 'utf8');
  } else {
    latestBackupPath = '(dry-run)';
    datedBackupPath = '(dry-run)';
  }

  let remoteSync = { configured: false, pushed: 0, cursor: updatedState.syncCursor };
  const syncUrl = process.env.POCKET_LEDGER_SYNC_URL?.trim();
  const idToken = syncUrl ? await resolveFirebaseIdToken(process.env) : null;

  if (syncUrl && idToken) {
    const syncedSet = new Set(updatedState.syncedOpIds);
    const unsyncedOps = allOperations.filter((op) => !syncedSet.has(op.id));
    if (!cli.dryRun && unsyncedOps.length > 0) {
      const syncResult = await pushOperationsToSyncServer(unsyncedOps, {
        syncUrl,
        idToken,
        cursor: updatedState.syncCursor,
      });
      updatedState.syncCursor = syncResult.cursor;
      for (const op of unsyncedOps) syncedSet.add(op.id);
      updatedState.syncedOpIds = [...syncedSet];
      remoteSync = {
        configured: true,
        pushed: syncResult.pushed,
        cursor: syncResult.cursor,
      };
    } else {
      remoteSync = {
        configured: true,
        pushed: 0,
        pendingDryRun: cli.dryRun ? unsyncedOps.length : 0,
        cursor: updatedState.syncCursor,
      };
    }
  } else if (syncUrl) {
    remoteSync = {
      configured: false,
      reason: 'POCKET_LEDGER_SYNC_URL is set, but no Firebase token/refresh credentials were provided.',
    };
  }

  if (!cli.dryRun) {
    fs.writeFileSync(DEFAULT_STATE_PATH, JSON.stringify(updatedState, null, 2), 'utf8');
  }

  console.log(
    JSON.stringify(
      {
        status: 'ok',
        dryRun: cli.dryRun,
        stats,
        totalStoredOperations: allOperations.length,
        latestBackupPath,
        datedBackupPath,
        remoteSync,
      },
      null,
      2,
    ),
  );
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  main().catch((error) => {
    console.error(`SimpleFIN sync failed: ${error?.message || String(error)}`);
    process.exitCode = 1;
  });
}
