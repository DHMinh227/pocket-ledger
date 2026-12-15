import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as chat from '../web/chat.js';
import { validDate } from '../web/ledger.js';
import { LedgerEngine } from '../web/db/engine.js';
import sampleTransactions from '../web/sample-transactions.json' with { type: 'json' };
import { MAX_AMOUNT, MAX_RECORDS, PROTOCOL, assembleBackupFromOperations, clockTimestampMs, materialize, nextClock, validateOperation } from '../web/data/protocol.js';
import {
  formatTransactionsCsv, normalizeCategory,
  normalizeDescription, parseBankCsv, parseCurrencyToSignedCents,
} from '../web/data/transfer.js';
import { MAX_PACK_BYTES, MAX_PLAINTEXT_BYTES, decryptPack, encryptPack } from '../web/data/crypto.js';
import { validatePassphrase } from '../web/data/formats.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_OUT_DIR = path.join(PROJECT_ROOT, 'backups', 'generated');
const DEFAULT_DEVICE_ID = '00000000-0000-4000-8000-000000000001';
export const DEFAULT_PASSPHRASE = 'pocket-ledger-100k-demo';

const VARIABLE_MERCHANT_BUCKETS = [
  { category: 'Food & drink', weight: 16, weekendBias: 0.3, minCents: 425, maxCents: 1650, descriptions: ['Starbucks Coffee', 'Blue Bottle Coffee', 'Local Bakery', 'Sandwich Shop', 'Corner Cafe', 'Bagel & Coffee'] },
  { category: 'Food & drink', weight: 14, weekendBias: 1.9, minCents: 3200, maxCents: 16500, descriptions: ['Whole Foods Market', "Trader Joe's", 'Aldi Supermarket', 'Kroger Groceries', 'Costco Wholesale', 'Safeway Market'] },
  { category: 'Food & drink', weight: 10, weekendBias: 1.6, minCents: 1450, maxCents: 8200, descriptions: ['Chipotle Grill', 'Thai Kitchen', 'Neighborhood Bistro', 'Ramen House', 'Pizza Kitchen', 'Sushi Bar'] },
  { category: 'Transport', weight: 15, weekendBias: 0.7, minCents: 290, maxCents: 6800, descriptions: ['Shell Fuel', 'Chevron Gas', 'Metro Transit', 'City Parking', 'Uber Ride', 'Lyft Ride', 'Toll Pass', 'Train Ticket'] },
  { category: 'Shopping', weight: 14, weekendBias: 1.5, holidayBoost: true, minCents: 1100, maxCents: 13500, descriptions: ['Amazon Order', 'Target Store', 'IKEA Home', 'Apple Store', 'Bookstore', 'Home Depot', 'Uniqlo', 'Hardware Store'] },
  { category: 'Entertainment', weight: 8, weekendBias: 1.8, minCents: 1099, maxCents: 6800, descriptions: ['Cinema Ticket', 'Concert Ticket', 'Steam Store', 'Bowling Alley', 'Museum Admission', 'Kindle Books'] },
  { category: 'Health', weight: 7, weekendBias: 0.8, minCents: 1200, maxCents: 11500, descriptions: ['CVS Pharmacy', 'Walgreens', 'Dental Clinic', 'Optometry Care', 'Urgent Care Clinic', 'Physical Therapy'] },
  { category: 'Other', weight: 6, weekendBias: 1.0, minCents: 750, maxCents: 7200, descriptions: ['Postal Shipping', 'Dry Cleaning', 'Pet Supplies', 'Charity Donation', 'Barber Shop', 'Car Wash'] },
];

const ALL_CATEGORY_GUARANTEES = [
  { type: 'income', category: 'Salary', description: 'Primary Payroll', amountCents: 385000 },
  { type: 'income', category: 'Freelance', description: 'Freelance Invoice', amountCents: 75000 },
  { type: 'income', category: 'Other income', description: 'Bank Interest', amountCents: 4200 },
  { type: 'expense', category: 'Housing', description: 'Monthly Rent', amountCents: 145000 },
  { type: 'expense', category: 'Food & drink', description: 'Whole Foods Market', amountCents: 8450 },
  { type: 'expense', category: 'Transport', description: 'Shell Fuel', amountCents: 4620 },
  { type: 'expense', category: 'Shopping', description: 'Target Store', amountCents: 5290 },
  { type: 'expense', category: 'Bills', description: 'Electric Utility', amountCents: 11840 },
  { type: 'expense', category: 'Entertainment', description: 'Netflix', amountCents: 1599 },
  { type: 'expense', category: 'Health', description: 'CVS Pharmacy', amountCents: 2840 },
  { type: 'expense', category: 'Other', description: 'Postal Shipping', amountCents: 1450 },
];

/** Deterministic 32-bit PRNG (Mulberry32). */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function parseUtcDayNumber(isoDate) {
  if (!validDate(isoDate)) throw new Error(`Invalid date "${isoDate}". Expected YYYY-MM-DD.`);
  const [y, m, d] = isoDate.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
}

const dayNumberToIsoDate = (dayNum) => new Date(dayNum * 86_400_000).toISOString().slice(0, 10);
const daysInMonth = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate();
const inflationScaleBps = (year) => 7200 + Math.round(((Math.max(2000, Math.min(2026, year)) - 2000) * 5600) / 26);
const scaleCents = (base, bps) => Math.max(1, Math.min(MAX_AMOUNT, Math.round((base * bps) / 10000)));

function normalizeExternalRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const dateStr = String(raw.date ?? raw.Date ?? '').trim().slice(0, 10);
  if (!validDate(dateStr)) return null;
  const description = normalizeDescription(raw.description ?? raw.Description ?? raw.payee ?? raw.memo ?? '');
  const rawType = String(raw.type ?? raw.Type ?? '').trim().toLowerCase();
  let amountCents;
  let type;
  if (Number.isInteger(raw.amountCents) && raw.amountCents > 0 && raw.amountCents <= MAX_AMOUNT) {
    amountCents = raw.amountCents;
    type = rawType === 'income' || rawType === 'expense' ? rawType : 'expense';
  } else {
    const parsed = parseCurrencyToSignedCents(raw.amount ?? raw.Amount ?? raw['Amount USD'] ?? raw.amountUsd);
    if (!parsed) return null;
    amountCents = parsed.amountCents;
    type = rawType === 'income' || rawType === 'expense' ? rawType : parsed.type;
  }
  return { date: dateStr, description, amountCents, type, category: normalizeCategory(raw.category ?? raw.Category, type, description) };
}

/** Parses CSV or JSON text into normalized Pocket Ledger candidate transactions. */
export function parseExternalTransactions(text, format = 'auto') {
  const stripped = String(text ?? '').replace(/^\uFEFF/, '').trim();
  if (!stripped) return [];
  const detected = format === 'auto' ? (stripped.startsWith('[') || stripped.startsWith('{') ? 'json' : 'csv') : format;
  if (detected === 'csv') return parseBankCsv(stripped).entries;
  const parsed = JSON.parse(stripped);
  const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.transactions) ? parsed.transactions
    : Array.isArray(parsed?.records)
      ? parsed.records.map((r) => ({
          date: r?.values?.date, description: r?.values?.description, amountCents: r?.values?.amountCents,
          type: r?.values?.classification?.type, category: r?.values?.classification?.category,
        }))
      : [];
  return items.map(normalizeExternalRecord).filter(Boolean);
}

const FIXED_RECURRING = [
  { day: 1, type: 'income', category: 'Salary', description: 'Primary Payroll', base: 585000 },
  { day: 15, type: 'income', category: 'Salary', description: 'Primary Payroll', base: 585000 },
  { day: 1, type: 'income', category: 'Salary', description: 'Partner Payroll', base: 425000 },
  { day: 15, type: 'income', category: 'Salary', description: 'Partner Payroll', base: 425000 },
  { day: 15, month: 12, type: 'income', category: 'Salary', description: 'Year-End Bonus', base: 650000 },
  { day: 1, maxYear: 2011, type: 'expense', category: 'Housing', description: 'Monthly Rent', base: 135000 },
  { day: 1, minYear: 2012, type: 'expense', category: 'Housing', description: 'Mortgage Payment', base: 168000 },
  { day: 5, minYear: 2012, type: 'expense', category: 'Housing', description: 'HOA Dues', base: 22500 },
  { day: 12, type: 'expense', category: 'Bills', description: 'Comcast Internet', base: 7500 },
  { day: 15, type: 'expense', category: 'Bills', description: 'Mobile Plan', base: 9200 },
  { day: 20, type: 'expense', category: 'Bills', description: 'Auto Insurance', base: 12800 },
  { day: 24, type: 'expense', category: 'Bills', description: 'Cloud Storage', flat: 999 },
  { day: 4, type: 'expense', category: 'Entertainment', description: 'Spotify', flat: 1199 },
  { day: 14, type: 'expense', category: 'Entertainment', description: 'Netflix', flat: 1599 },
  { day: 18, type: 'expense', category: 'Health', description: 'Fitness Club', base: 4800 },
];

function buildMonthlyRecurringSchedule(startDay, endDay, rng) {
  const [startIso, endIso] = [dayNumberToIsoDate(startDay), dayNumberToIsoDate(endDay)];
  let [y, m] = [Number(startIso.slice(0, 4)), Number(startIso.slice(5, 7))];
  const [endY, endM] = [Number(endIso.slice(0, 4)), Number(endIso.slice(5, 7))];

  const events = [];
  const push = (year, month, dayOfMonth, item) => {
    const day = String(Math.min(dayOfMonth, daysInMonth(year, month))).padStart(2, '0');
    const date = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${day}`;
    const num = parseUtcDayNumber(date);
    if (num >= startDay && num <= endDay) events.push({ date, ...item });
  };

  while (y < endY || (y === endY && m <= endM)) {
    const bps = inflationScaleBps(y);
    for (const r of FIXED_RECURRING) {
      if ((r.month && r.month !== m) || (r.maxYear && y > r.maxYear) || (r.minYear && y < r.minYear)) continue;
      push(y, m, r.day, { type: r.type, category: r.category, description: r.description, amountCents: r.flat ?? scaleCents(r.base, bps) });
    }
    const seasonalElectric = [1, 2, 7, 8].includes(m) ? 13500 : 9200;
    push(y, m, 8, { type: 'expense', category: 'Bills', description: 'Electric Utility', amountCents: scaleCents(seasonalElectric + Math.floor(rng() * 2400), bps) });
    push(y, m, 10, { type: 'expense', category: 'Bills', description: 'Water Utility', amountCents: scaleCents(4600 + Math.floor(rng() * 1100), bps) });
    const freelanceCount = rng() < 0.45 ? 2 : 1;
    for (let f = 0; f < freelanceCount; f += 1) {
      push(y, m, f === 0 ? 7 : 22, { type: 'income', category: 'Freelance', description: f === 0 ? 'Freelance Invoice' : 'Consulting Payout', amountCents: scaleCents(48000 + Math.floor(rng() * 64000), bps) });
    }
    push(y, m, 28, { type: 'income', category: 'Other income', description: 'Bank Interest', amountCents: scaleCents(1800 + Math.floor(rng() * 2400), bps) });
    if (m % 3 === 0) push(y, m, 26, { type: 'income', category: 'Other income', description: 'Index Dividend', amountCents: scaleCents(34000 + Math.floor(rng() * 22000), bps) });
    if (m === 4) push(y, m, 15, { type: 'income', category: 'Other income', description: 'IRS Tax Refund', amountCents: scaleCents(145000 + Math.floor(rng() * 75000), bps) });
    if (++m > 12) { m = 1; y += 1; }
  }
  return events;
}

function pickVariableTransaction(dayNum, rng, ticketScaleBps = 10000) {
  const date = dayNumberToIsoDate(dayNum);
  const [year, month] = [Number(date.slice(0, 4)), Number(date.slice(5, 7))];
  const weekday = (dayNum + 4) % 7;
  const isWeekend = weekday === 0 || weekday === 6;
  const isHoliday = month === 11 || month === 12;

  let totalWeight = 0;
  const weights = VARIABLE_MERCHANT_BUCKETS.map((b) => {
    const w = b.weight * (isWeekend ? b.weekendBias : 1) * (b.holidayBoost && isHoliday ? 1.35 : 1);
    totalWeight += w;
    return w;
  });
  let roll = rng() * totalWeight;
  const chosen = VARIABLE_MERCHANT_BUCKETS.find((_, i) => (roll -= weights[i]) <= 0) ?? VARIABLE_MERCHANT_BUCKETS.at(-1);
  const description = chosen.descriptions[Math.floor(rng() * chosen.descriptions.length)];
  const baseCents = chosen.minCents + Math.floor(((rng() + rng()) * 0.5) * (chosen.maxCents - chosen.minCents + 1));
  const combinedBps = Math.round((inflationScaleBps(year) * ticketScaleBps) / 10000);
  return { date, description, amountCents: scaleCents(baseCents, combinedBps), type: 'expense', category: chosen.category };
}

/** Generates deterministic calendar-realistic household finance transactions in strict integer cents. */
export function generateSyntheticTransactions({ count, seed = 20261213, startDate = '2000-01-01', endDate = '2026-12-12' } = {}) {
  if (!Number.isInteger(count) || count < 0 || count > MAX_RECORDS) throw new Error(`Count must be an integer between 0 and ${MAX_RECORDS}.`);
  const [startDay, endDay] = [parseUtcDayNumber(startDate), parseUtcDayNumber(endDate)];
  if (endDay < startDay) throw new Error(`endDate (${endDate}) must not precede startDate (${startDate}).`);
  if (count === 0) return [];

  const rng = mulberry32(seed);
  const spanDays = endDay - startDay + 1;
  const ticketScaleBps = count > 100_000 ? Math.max(2500, Math.round((100_000 * 10000) / count)) : 10000;
  const rows = [];

  if (count < 100) {
    const initial = Math.min(count, ALL_CATEGORY_GUARANTEES.length);
    for (let i = 0; i < initial; i += 1) rows.push({ date: dayNumberToIsoDate(startDay + Math.floor((i * spanDays) / Math.max(1, initial))), ...ALL_CATEGORY_GUARANTEES[i] });
  } else {
    const recurring = buildMonthlyRecurringSchedule(startDay, endDay, rng);
    const cap = Math.floor(count * 0.25);
    if (recurring.length <= cap) rows.push(...recurring);
    else {
      for (const item of ALL_CATEGORY_GUARANTEES) if (rows.length < cap) rows.push({ date: startDate, ...item });
      const rem = Math.max(0, cap - rows.length);
      for (let i = 0; i < rem; i += 1) rows.push(recurring[Math.floor((i * recurring.length) / rem)]);
    }
  }
  while (rows.length < count) rows.push(pickVariableTransaction(startDay + Math.floor(rng() * spanDays), rng, ticketScaleBps));
  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return rows;
}

/** Converts normalized transactions into validated Pocket Ledger v1 put operations. */
export function buildOperationsFromTransactions(transactions, { deviceId = DEFAULT_DEVICE_ID, startIndex = 1, lastClock = '', now = Date.now() - 10_000, validate = true } = {}) {
  let clock = lastClock;
  const checkNow = Date.now();
  const operations = transactions.map((tx, i) => {
    const seq = String(startIndex + i).padStart(6, '0');
    clock = nextClock(clock, deviceId, now);
    const op = {
      protocol: PROTOCOL, id: `o${seq}`, ledgerId: 'main', deviceId, recordId: `f${seq}`, clock, kind: 'put',
      fields: { amountCents: tx.amountCents, date: tx.date, description: tx.description, classification: { type: tx.type, category: tx.category } },
      restores: [],
    };
    if (validate) validateOperation(op, checkNow);
    return op;
  });
  return { operations, lastClock: clock };
}

/** Computes exact integer-cent totals and category counts for a list of entries. */
export function summarizeTransactions(entries) {
  let [incomeCents, spendingCents, incomeCount, expenseCount] = [0, 0, 0, 0];
  let [minDate, maxDate] = [null, null];
  const byCategory = {};
  for (const e of entries) {
    if (!minDate || e.date < minDate) minDate = e.date;
    if (!maxDate || e.date > maxDate) maxDate = e.date;
    if (e.type === 'income') { incomeCents += e.amountCents; incomeCount += 1; }
    else { spendingCents += e.amountCents; expenseCount += 1; }
    byCategory[e.category] ??= { type: e.type, count: 0, amountCents: 0 };
    byCategory[e.category].count += 1;
    byCategory[e.category].amountCents += e.amountCents;
  }
  return { totalRecords: entries.length, incomeCents, spendingCents, netSavingsCents: incomeCents - spendingCents, incomeCount, expenseCount, minDate, maxDate, byCategory };
}

/** Combines seed/external/synthetic transactions into a Pocket Ledger v1 backup and `.pledger` pack. */
export async function createFinanceDataset({
  count = MAX_RECORDS, seed = 20261213, startDate = '2000-01-01', endDate = '2026-12-12',
  seedOperations = [], externalTransactions = [], passphrase = DEFAULT_PASSPHRASE,
  now = Date.now() - 10_000, ledgerName = 'Finance Dataset (200k)',
} = {}) {
  if (!Number.isInteger(count) || count < 1 || count > MAX_RECORDS) throw new Error(`Target count must be an integer between 1 and ${MAX_RECORDS}.`);
  const normalizedPassphrase = validatePassphrase(passphrase);

  const chosenSeed = seedOperations.slice(0, count);
  const chosenExternal = externalTransactions.slice(0, count - chosenSeed.length);
  const remaining = count - chosenSeed.length - chosenExternal.length;
  const generated = remaining > 0 ? generateSyntheticTransactions({ count: remaining, seed, startDate, endDate }) : [];

  let lastClock = '';
  let maxWall = now;
  for (const op of chosenSeed) {
    if (!lastClock || op.clock > lastClock) lastClock = op.clock;
    const wall = clockTimestampMs(op.clock);
    if (wall > maxWall) maxWall = wall;
  }

  const { operations: generatedOps } = buildOperationsFromTransactions([...chosenExternal, ...generated], {
    deviceId: DEFAULT_DEVICE_ID, startIndex: 1, lastClock, now: Math.min(Date.now(), maxWall),
  });
  const backup = assembleBackupFromOperations([...chosenSeed, ...generatedOps], { now: Date.now(), ledgerId: 'generated', ledgerName });
  const entries = backup.records.map(materialize).filter(Boolean);
  const summary = summarizeTransactions(entries);
  const pack = await encryptPack(backup, normalizedPassphrase);
  if (pack.rawBytes > MAX_PLAINTEXT_BYTES) throw new Error(`Uncompressed payload (${pack.rawBytes} bytes) exceeded ${MAX_PLAINTEXT_BYTES}.`);
  if (pack.packBytes > MAX_PACK_BYTES) throw new Error(`Encrypted pack (${pack.packBytes} bytes) exceeded ${MAX_PACK_BYTES}.`);
  return { backup, pack, entries, summary, counts: { total: entries.length, seeded: chosenSeed.length, pulled: chosenExternal.length, generated: generated.length } };
}

/** Verifies a `.pledger` pack end-to-end by importing into LedgerEngine and running summary + chat. */
export async function verifyDatasetPack(packBytes, passphrase, expectedSummary, expectedCount) {
  const decrypted = await decryptPack(packBytes, passphrase);
  const sqlite = new DatabaseSync(':memory:');
  const db = { exec: (sql) => sqlite.exec(sql), run: (sql, p = []) => sqlite.prepare(sql).run(...p), all: (sql, p = []) => sqlite.prepare(sql).all(...p) };
  try {
    const engine = new LedgerEngine(db, { chat });
    engine.initialize({ sample: sampleTransactions, personal: [], mode: 'personal' });
    const importedId = engine.importBackup(decrypted);
    const status = engine.status(importedId);
    if (status.records !== expectedCount) throw new Error(`Expected ${expectedCount} imported records, got ${status.records}.`);
    const s = engine.summary(importedId);
    if (s.income !== expectedSummary.incomeCents || s.spending !== expectedSummary.spendingCents || s.savings !== expectedSummary.netSavingsCents) {
      throw new Error(`Summary mismatch after import: got (${s.income}, ${s.spending}, ${s.savings}), expected (${expectedSummary.incomeCents}, ${expectedSummary.spendingCents}, ${expectedSummary.netSavingsCents}).`);
    }
    const chatAnswer = engine.answer(importedId, 'What did I spend the most on?', '', new Date(2026, 11, 13));
    if (!chatAnswer?.text) throw new Error('Chat query returned an empty answer after importing dataset.');
    return { verified: true, importedRecordCount: status.records, summary: { incomeCents: s.income, spendingCents: s.spending, netSavingsCents: s.savings }, sampleChatAnswer: chatAnswer.text };
  } finally {
    sqlite.close();
  }
}

function parseCliArgs(argv) {
  const args = { count: MAX_RECORDS, seed: 20261213, startDate: '2000-01-01', endDate: '2026-12-12', pullUrl: '', seedFile: '', passphrase: process.env.POCKET_LEDGER_PACK_PASSPHRASE || DEFAULT_PASSPHRASE, outDir: DEFAULT_OUT_DIR, verify: false };
  const map = { '--count': ['count', Number.parseInt], '--seed': ['seed', Number.parseInt], '--start-date': ['startDate'], '--end-date': ['endDate'], '--pull-url': ['pullUrl'], '--seed-file': ['seedFile'], '--passphrase': ['passphrase'], '--out-dir': ['outDir', (v) => path.resolve(v)] };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--verify') { args.verify = true; continue; }
    const eq = argv[i].indexOf('=');
    const [flag, inline] = eq >= 0 ? [argv[i].slice(0, eq), argv[i].slice(eq + 1)] : [argv[i], null];
    const spec = map[flag];
    if (!spec) continue;
    const raw = inline ?? argv[++i];
    if (raw) args[spec[0]] = spec[1] ? spec[1](raw, 10) : raw;
  }
  return args;
}

const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  const externalTransactions = [];
  if (cli.seedFile) externalTransactions.push(...parseExternalTransactions(fs.readFileSync(path.resolve(cli.seedFile), 'utf8')));
  if (cli.pullUrl) {
    const resp = await fetch(cli.pullUrl);
    if (!resp.ok) throw new Error(`Failed to pull --pull-url (${resp.status}).`);
    externalTransactions.push(...parseExternalTransactions(await resp.text()));
  }
  const dataset = await createFinanceDataset({ count: cli.count, seed: cli.seed, startDate: cli.startDate, endDate: cli.endDate, externalTransactions, passphrase: cli.passphrase });
  fs.mkdirSync(cli.outDir, { recursive: true });
  const baseName = `pocket-ledger-${dataset.counts.total}`;
  const files = {
    pack: { path: path.join(cli.outDir, `${baseName}.pledger`), buf: Buffer.from(dataset.pack.bytes) },
    json: { path: path.join(cli.outDir, `${baseName}.json`), buf: Buffer.from(JSON.stringify(dataset.backup), 'utf8') },
    csv: { path: path.join(cli.outDir, `${baseName}.csv`), buf: Buffer.from(formatTransactionsCsv(dataset.entries), 'utf8') },
  };
  for (const f of Object.values(files)) fs.writeFileSync(f.path, f.buf);
  const verification = cli.verify ? await verifyDatasetPack(files.pack.buf, cli.passphrase, dataset.summary, dataset.counts.total) : null;
  const manifestPath = path.join(cli.outDir, 'manifest.json');
  const manifest = {
    generatedAt: new Date().toISOString(), seed: cli.seed, counts: dataset.counts, summary: dataset.summary,
    packMetrics: { rawBytes: dataset.pack.rawBytes, compressedBytes: dataset.pack.compressedBytes, packBytes: dataset.pack.packBytes },
    files: Object.fromEntries(Object.entries(files).map(([k, f]) => [k, { path: f.path, bytes: f.buf.byteLength, sha256: sha256Hex(f.buf) }])),
    verification,
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  console.log(JSON.stringify({ manifestPath, ...manifest }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(`Finance dataset generation failed: ${error?.message || String(error)}`); process.exitCode = 1; });
}
