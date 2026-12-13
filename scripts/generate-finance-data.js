import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expenseCategories, incomeCategories, validDate } from '../web/ledger.js';
import { LedgerEngine } from '../web/db/engine.js';
import sampleTransactions from '../web/sample-transactions.json' with { type: 'json' };
import {
  MAX_AMOUNT,
  MAX_RECORDS,
  PROTOCOL,
  materialize,
  nextClock,
  validateOperation,
} from '../web/sync/protocol.js';
import {
  MAX_PACK_BYTES,
  MAX_PLAINTEXT_BYTES,
  MIN_PASSPHRASE_LENGTH,
  decryptPack,
  encryptPack,
} from '../web/sync/crypto.js';
import {
  buildPocketLedgerBackup,
  classifyTransaction,
  fetchSimplefinAccounts,
  loadDotEnv,
  parseAmountToSignedCents,
  pushOperationsToSyncServer,
  resolveFirebaseIdToken,
  transformSimplefinPayload,
  truncateDescription,
} from './simplefin-sync.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_ENV_PATH = path.join(PROJECT_ROOT, '.env');
const DEFAULT_OUT_DIR = path.join(PROJECT_ROOT, 'backups', 'generated');
const DEFAULT_DEVICE_ID = '00000000-0000-4000-8000-000000000001';
export const DEFAULT_PASSPHRASE = 'pocket-ledger-100k-demo';

const EXPENSE_SET = new Set(expenseCategories.map((c) => c.name));
const INCOME_SET = new Set(incomeCategories.map((c) => c.name));

const INFLATION_START_YEAR = 2000;
const INFLATION_END_YEAR = 2026;

const VARIABLE_MERCHANT_BUCKETS = [
  {
    category: 'Food & drink',
    weight: 16,
    weekendBias: 0.3,
    minCents: 425,
    maxCents: 1650,
    descriptions: ['Starbucks Coffee', 'Blue Bottle Coffee', 'Local Bakery', 'Sandwich Shop', 'Corner Cafe', 'Bagel & Coffee'],
  },
  {
    category: 'Food & drink',
    weight: 14,
    weekendBias: 1.9,
    minCents: 3200,
    maxCents: 16500,
    descriptions: ['Whole Foods Market', "Trader Joe's", 'Aldi Supermarket', 'Kroger Groceries', 'Costco Wholesale', 'Safeway Market'],
  },
  {
    category: 'Food & drink',
    weight: 10,
    weekendBias: 1.6,
    minCents: 1450,
    maxCents: 8200,
    descriptions: ['Chipotle Grill', 'Thai Kitchen', 'Neighborhood Bistro', 'Ramen House', 'Pizza Kitchen', 'Sushi Bar'],
  },
  {
    category: 'Transport',
    weight: 15,
    weekendBias: 0.7,
    minCents: 290,
    maxCents: 6800,
    descriptions: ['Shell Fuel', 'Chevron Gas', 'Metro Transit', 'City Parking', 'Uber Ride', 'Lyft Ride', 'Toll Pass', 'Train Ticket'],
  },
  {
    category: 'Shopping',
    weight: 14,
    weekendBias: 1.5,
    holidayBoost: true,
    minCents: 1100,
    maxCents: 13500,
    descriptions: ['Amazon Order', 'Target Store', 'IKEA Home', 'Apple Store', 'Bookstore', 'Home Depot', 'Uniqlo', 'Hardware Store'],
  },
  {
    category: 'Entertainment',
    weight: 8,
    weekendBias: 1.8,
    minCents: 1099,
    maxCents: 6800,
    descriptions: ['Cinema Ticket', 'Concert Ticket', 'Steam Store', 'Bowling Alley', 'Museum Admission', 'Kindle Books'],
  },
  {
    category: 'Health',
    weight: 7,
    weekendBias: 0.8,
    minCents: 1200,
    maxCents: 11500,
    descriptions: ['CVS Pharmacy', 'Walgreens', 'Dental Clinic', 'Optometry Care', 'Urgent Care Clinic', 'Physical Therapy'],
  },
  {
    category: 'Other',
    weight: 6,
    weekendBias: 1.0,
    minCents: 750,
    maxCents: 7200,
    descriptions: ['Postal Shipping', 'Dry Cleaning', 'Pet Supplies', 'Charity Donation', 'Barber Shop', 'Car Wash'],
  },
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

/**
 * Deterministic 32-bit PRNG (Mulberry32).
 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function parseUtcDayNumber(isoDate) {
  if (!validDate(isoDate)) {
    throw new Error(`Invalid date "${isoDate}". Expected YYYY-MM-DD.`);
  }
  const [y, m, d] = isoDate.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
}

function dayNumberToIsoDate(dayNum) {
  return new Date(dayNum * 86_400_000).toISOString().slice(0, 10);
}

function parseCsvLine(line) {
  const fields = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

function normalizeCategory(rawCategory, type, description) {
  const trimmed = String(rawCategory || '').trim();
  if (type === 'income' && INCOME_SET.has(trimmed)) return trimmed;
  if (type === 'expense' && EXPENSE_SET.has(trimmed)) return trimmed;
  return classifyTransaction(description, type);
}

function normalizeExternalRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const dateStr = String(raw.date ?? raw.Date ?? '').trim().slice(0, 10);
  if (!validDate(dateStr)) return null;

  const description = truncateDescription(raw.description ?? raw.Description ?? raw.payee ?? raw.memo ?? '');
  let amountCents = null;
  let type = null;

  if (Number.isInteger(raw.amountCents) && raw.amountCents > 0 && raw.amountCents <= MAX_AMOUNT) {
    amountCents = raw.amountCents;
    const rawType = String(raw.type ?? raw.Type ?? '').trim().toLowerCase();
    type = rawType === 'income' || rawType === 'expense' ? rawType : 'expense';
  } else {
    const rawAmount = raw.amount ?? raw.Amount ?? raw['Amount USD'] ?? raw.amountUsd;
    const cleaned = String(rawAmount ?? '').replace(/[$,\s]/g, '');
    const parsed = parseAmountToSignedCents(cleaned);
    if (!parsed) return null;
    amountCents = parsed.amountCents;
    const explicitType = String(raw.type ?? raw.Type ?? '').trim().toLowerCase();
    type = explicitType === 'income' || explicitType === 'expense' ? explicitType : parsed.type;
  }

  const category = normalizeCategory(raw.category ?? raw.Category, type, description);
  return { date: dateStr, description, amountCents, type, category };
}

/**
 * Parses CSV or JSON text into normalized Pocket Ledger candidate transactions.
 */
export function parseExternalTransactions(text, format = 'auto') {
  const stripped = String(text ?? '').replace(/^\uFEFF/, '').trim();
  if (!stripped) return [];

  const detected = format === 'auto'
    ? (stripped.startsWith('[') || stripped.startsWith('{') ? 'json' : 'csv')
    : format;

  if (detected === 'json') {
    const parsed = JSON.parse(stripped);
    const items = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.transactions)
        ? parsed.transactions
        : Array.isArray(parsed?.records)
          ? parsed.records.map((r) => ({
              date: r?.values?.date,
              description: r?.values?.description,
              amountCents: r?.values?.amountCents,
              type: r?.values?.classification?.type,
              category: r?.values?.classification?.category,
            }))
          : [];
    return items.map(normalizeExternalRecord).filter(Boolean);
  }

  const lines = stripped.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (!lines.length) return [];

  const firstCells = parseCsvLine(lines[0]).map((c) => c.trim().toLowerCase());
  const hasHeader = firstCells.some((c) => ['date', 'description', 'amount', 'amount usd', 'category', 'type'].includes(c));
  const startRow = hasHeader ? 1 : 0;

  const colIndex = (names, fallback) => {
    if (!hasHeader) return fallback;
    for (const name of names) {
      const idx = firstCells.indexOf(name);
      if (idx >= 0) return idx;
    }
    return -1;
  };

  const isExportFormat = hasHeader && firstCells.includes('id') && firstCells.includes('amount usd');
  const idxDate = colIndex(['date'], isExportFormat ? 1 : 0);
  const idxDesc = colIndex(['description', 'memo', 'payee', 'name'], isExportFormat ? 2 : 1);
  const idxType = colIndex(['type'], isExportFormat ? 3 : 4);
  const idxCat = colIndex(['category'], isExportFormat ? 4 : 3);
  const idxAmount = colIndex(['amount usd', 'amount', 'value'], isExportFormat ? 5 : 2);

  const out = [];
  for (let i = startRow; i < lines.length; i += 1) {
    const cells = parseCsvLine(lines[i]);
    const record = normalizeExternalRecord({
      date: idxDate >= 0 ? cells[idxDate] : '',
      description: idxDesc >= 0 ? cells[idxDesc] : '',
      amount: idxAmount >= 0 ? cells[idxAmount] : '',
      category: idxCat >= 0 ? cells[idxCat] : '',
      type: idxType >= 0 ? cells[idxType] : '',
    });
    if (record) out.push(record);
  }
  return out;
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function inflationScaleBps(year) {
  const clamped = Math.max(INFLATION_START_YEAR, Math.min(INFLATION_END_YEAR, year));
  // 0.72x in 2000 rising linearly in integer basis points to 1.28x in 2026
  return 7200 + Math.round(((clamped - INFLATION_START_YEAR) * 5600) / (INFLATION_END_YEAR - INFLATION_START_YEAR));
}

function scaleCents(baseCents, bps) {
  const scaled = Math.round((baseCents * bps) / 10000);
  return Math.max(1, Math.min(MAX_AMOUNT, scaled));
}

function buildMonthlyRecurringSchedule(startDay, endDay, rng) {
  const startIso = dayNumberToIsoDate(startDay);
  const endIso = dayNumberToIsoDate(endDay);
  const startYear = Number(startIso.slice(0, 4));
  const startMonth = Number(startIso.slice(5, 7));
  const endYear = Number(endIso.slice(0, 4));
  const endMonth = Number(endIso.slice(5, 7));

  const months = [];
  let y = startYear;
  let m = startMonth;
  while (y < endYear || (y === endYear && m <= endMonth)) {
    months.push({ year: y, month: m });
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }

  const events = [];
  const pushIfInRange = (year, month, dayOfMonth, item) => {
    const clampedDay = Math.min(dayOfMonth, daysInMonth(year, month));
    const date = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
    const dayNum = parseUtcDayNumber(date);
    if (dayNum < startDay || dayNum > endDay) return;
    events.push({ date, ...item });
  };

  for (const { year, month } of months) {
    const bps = inflationScaleBps(year);

    // Bi-monthly household salaries (Primary + Partner)
    pushIfInRange(year, month, 1, {
      type: 'income',
      category: 'Salary',
      description: 'Primary Payroll',
      amountCents: scaleCents(585000, bps),
    });
    pushIfInRange(year, month, 15, {
      type: 'income',
      category: 'Salary',
      description: 'Primary Payroll',
      amountCents: scaleCents(585000, bps),
    });
    pushIfInRange(year, month, 1, {
      type: 'income',
      category: 'Salary',
      description: 'Partner Payroll',
      amountCents: scaleCents(425000, bps),
    });
    pushIfInRange(year, month, 15, {
      type: 'income',
      category: 'Salary',
      description: 'Partner Payroll',
      amountCents: scaleCents(425000, bps),
    });

    if (month === 12) {
      pushIfInRange(year, month, 15, {
        type: 'income',
        category: 'Salary',
        description: 'Year-End Bonus',
        amountCents: scaleCents(650000, bps),
      });
    }

    // Housing: Rent (2000-2011) transitioning to Mortgage + HOA (2012-2026)
    if (year < 2012) {
      pushIfInRange(year, month, 1, {
        type: 'expense',
        category: 'Housing',
        description: 'Monthly Rent',
        amountCents: scaleCents(135000, bps),
      });
    } else {
      pushIfInRange(year, month, 1, {
        type: 'expense',
        category: 'Housing',
        description: 'Mortgage Payment',
        amountCents: scaleCents(168000, bps),
      });
      pushIfInRange(year, month, 5, {
        type: 'expense',
        category: 'Housing',
        description: 'HOA Dues',
        amountCents: scaleCents(22500, bps),
      });
    }

    // Monthly utilities & bills with seasonal electric variation
    const seasonalElectric = (month === 1 || month === 2 || month === 7 || month === 8) ? 13500 : 9200;
    pushIfInRange(year, month, 8, {
      type: 'expense',
      category: 'Bills',
      description: 'Electric Utility',
      amountCents: scaleCents(seasonalElectric + Math.floor(rng() * 2400), bps),
    });
    pushIfInRange(year, month, 10, {
      type: 'expense',
      category: 'Bills',
      description: 'Water Utility',
      amountCents: scaleCents(4600 + Math.floor(rng() * 1100), bps),
    });
    pushIfInRange(year, month, 12, {
      type: 'expense',
      category: 'Bills',
      description: 'Comcast Internet',
      amountCents: scaleCents(7500, bps),
    });
    pushIfInRange(year, month, 15, {
      type: 'expense',
      category: 'Bills',
      description: 'Mobile Plan',
      amountCents: scaleCents(9200, bps),
    });
    pushIfInRange(year, month, 20, {
      type: 'expense',
      category: 'Bills',
      description: 'Auto Insurance',
      amountCents: scaleCents(12800, bps),
    });
    pushIfInRange(year, month, 24, {
      type: 'expense',
      category: 'Bills',
      description: 'Cloud Storage',
      amountCents: 999,
    });

    // Subscriptions & memberships
    pushIfInRange(year, month, 4, {
      type: 'expense',
      category: 'Entertainment',
      description: 'Spotify',
      amountCents: 1199,
    });
    pushIfInRange(year, month, 14, {
      type: 'expense',
      category: 'Entertainment',
      description: 'Netflix',
      amountCents: 1599,
    });
    pushIfInRange(year, month, 18, {
      type: 'expense',
      category: 'Health',
      description: 'Fitness Club',
      amountCents: scaleCents(4800, bps),
    });

    // Freelance & other income
    const freelanceCount = rng() < 0.45 ? 2 : 1;
    for (let f = 0; f < freelanceCount; f += 1) {
      const desc = f === 0 ? 'Freelance Invoice' : 'Consulting Payout';
      pushIfInRange(year, month, f === 0 ? 7 : 22, {
        type: 'income',
        category: 'Freelance',
        description: desc,
        amountCents: scaleCents(48000 + Math.floor(rng() * 64000), bps),
      });
    }
    pushIfInRange(year, month, 28, {
      type: 'income',
      category: 'Other income',
      description: 'Bank Interest',
      amountCents: scaleCents(1800 + Math.floor(rng() * 2400), bps),
    });
    if (month % 3 === 0) {
      pushIfInRange(year, month, 26, {
        type: 'income',
        category: 'Other income',
        description: 'Index Dividend',
        amountCents: scaleCents(34000 + Math.floor(rng() * 22000), bps),
      });
    }
    if (month === 4) {
      pushIfInRange(year, month, 15, {
        type: 'income',
        category: 'Other income',
        description: 'IRS Tax Refund',
        amountCents: scaleCents(145000 + Math.floor(rng() * 75000), bps),
      });
    }
  }

  return events;
}

function pickVariableTransaction(dayNum, rng, ticketScaleBps = 10000) {
  const date = dayNumberToIsoDate(dayNum);
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  // 1970-01-01 was Thursday (4); Sunday=0, Saturday=6
  const weekday = (dayNum + 4) % 7;
  const isWeekend = weekday === 0 || weekday === 6;
  const isHoliday = month === 11 || month === 12;

  let totalWeight = 0;
  const weights = VARIABLE_MERCHANT_BUCKETS.map((b) => {
    let w = b.weight * (isWeekend ? b.weekendBias : 1);
    if (b.holidayBoost && isHoliday) w *= 1.35;
    totalWeight += w;
    return w;
  });

  let roll = rng() * totalWeight;
  let chosen = VARIABLE_MERCHANT_BUCKETS[VARIABLE_MERCHANT_BUCKETS.length - 1];
  for (let i = 0; i < VARIABLE_MERCHANT_BUCKETS.length; i += 1) {
    roll -= weights[i];
    if (roll <= 0) {
      chosen = VARIABLE_MERCHANT_BUCKETS[i];
      break;
    }
  }

  const description = chosen.descriptions[Math.floor(rng() * chosen.descriptions.length)];
  const baseRange = chosen.maxCents - chosen.minCents + 1;
  // Skew slightly toward everyday smaller tickets using average of two uniforms
  const u = (rng() + rng()) * 0.5;
  const baseCents = chosen.minCents + Math.floor(u * baseRange);
  const combinedBps = Math.round((inflationScaleBps(year) * ticketScaleBps) / 10000);
  const amountCents = scaleCents(baseCents, combinedBps);

  return {
    date,
    description,
    amountCents,
    type: 'expense',
    category: chosen.category,
  };
}

/**
 * Generates deterministic calendar-realistic household finance transactions using
 * strict integer cents across all 8 expense categories and 3 income categories.
 */
export function generateSyntheticTransactions({
  count,
  seed = 20261213,
  startDate = '2000-01-01',
  endDate = '2026-12-12',
} = {}) {
  if (!Number.isInteger(count) || count < 0 || count > MAX_RECORDS) {
    throw new Error(`Count must be an integer between 0 and ${MAX_RECORDS}.`);
  }
  const startDay = parseUtcDayNumber(startDate);
  const endDay = parseUtcDayNumber(endDate);
  if (endDay < startDay) {
    throw new Error(`endDate (${endDate}) must not precede startDate (${startDate}).`);
  }
  if (count === 0) return [];

  const rng = mulberry32(seed);
  const spanDays = endDay - startDay + 1;
  const variableScaleBps = count > 100_000 ? Math.max(2500, Math.round((100_000 * 10000) / count)) : 10000;
  const rows = [];

  if (count < 100) {
    const initial = Math.min(count, ALL_CATEGORY_GUARANTEES.length);
    for (let i = 0; i < initial; i += 1) {
      const dayOffset = Math.floor((i * spanDays) / Math.max(1, initial));
      rows.push({
        date: dayNumberToIsoDate(startDay + dayOffset),
        ...ALL_CATEGORY_GUARANTEES[i],
      });
    }
    while (rows.length < count) {
      const dayNum = startDay + Math.floor(rng() * spanDays);
      rows.push(pickVariableTransaction(dayNum, rng, variableScaleBps));
    }
  } else {
    const allRecurring = buildMonthlyRecurringSchedule(startDay, endDay, rng);
    const maxRecurring = Math.floor(count * 0.25);

    if (allRecurring.length <= maxRecurring) {
      rows.push(...allRecurring);
    } else {
      // Evenly subsample across the full multi-year schedule while keeping all 11 categories
      const covered = new Set();
      for (const item of ALL_CATEGORY_GUARANTEES) {
        if (rows.length < maxRecurring) {
          rows.push({ date: startDate, ...item });
          covered.add(`${item.type}:${item.category}`);
        }
      }
      const remainingSlots = Math.max(0, maxRecurring - rows.length);
      for (let i = 0; i < remainingSlots; i += 1) {
        const idx = Math.floor((i * allRecurring.length) / remainingSlots);
        rows.push(allRecurring[idx]);
      }
    }

    while (rows.length < count) {
      const dayNum = startDay + Math.floor(rng() * spanDays);
      rows.push(pickVariableTransaction(dayNum, rng, variableScaleBps));
    }
  }

  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return rows;
}

/**
 * Converts normalized transactions into validated Pocket Ledger v1 put operations
 * with compact deterministic IDs so 200,000 records fit comfortably under 250 MiB JSON.
 */
export function buildOperationsFromTransactions(
  transactions,
  {
    deviceId = DEFAULT_DEVICE_ID,
    startIndex = 1,
    lastClock = '',
    now = Date.now() - 10_000,
    validate = true,
  } = {},
) {
  const ops = new Array(transactions.length);
  let clock = lastClock;
  const checkNow = Date.now();

  for (let i = 0; i < transactions.length; i += 1) {
    const tx = transactions[i];
    const seq = String(startIndex + i).padStart(6, '0');
    clock = nextClock(clock, deviceId, now);
    const op = {
      protocol: PROTOCOL,
      id: `o${seq}`,
      ledgerId: 'main',
      deviceId,
      recordId: `f${seq}`,
      clock,
      kind: 'put',
      fields: {
        amountCents: tx.amountCents,
        date: tx.date,
        description: tx.description,
        classification: { type: tx.type, category: tx.category },
      },
      restores: [],
    };
    if (validate) {
      validateOperation(op, checkNow);
    }
    ops[i] = op;
  }

  return { operations: ops, lastClock: clock };
}

/**
 * Formats entries as a UTF-8 BOM CSV matching Pocket Ledger's formula-safe export format.
 */
export function formatCsv(entries) {
  const escapeCell = (value) =>
    `"${String(value).replace(/^[=+@\-\t\r]/, "'$&").replaceAll('"', '""')}"`;
  const lines = ['ID,Date,Description,Type,Category,Amount USD'];
  for (const entry of entries) {
    const dollars = Math.floor(entry.amountCents / 100);
    const cents = String(entry.amountCents % 100).padStart(2, '0');
    lines.push([
      escapeCell(entry.id),
      escapeCell(entry.date),
      escapeCell(entry.description),
      escapeCell(entry.type),
      escapeCell(entry.category),
      escapeCell(`${dollars}.${cents}`),
    ].join(','));
  }
  return `\ufeff${lines.join('\r\n')}`;
}

/**
 * Computes exact integer-cent totals and category counts for a list of entries.
 */
export function summarizeTransactions(entries) {
  let incomeCents = 0;
  let spendingCents = 0;
  let incomeCount = 0;
  let expenseCount = 0;
  let minDate = null;
  let maxDate = null;
  const byCategory = {};

  for (const entry of entries) {
    if (!minDate || entry.date < minDate) minDate = entry.date;
    if (!maxDate || entry.date > maxDate) maxDate = entry.date;
    if (entry.type === 'income') {
      incomeCents += entry.amountCents;
      incomeCount += 1;
    } else {
      spendingCents += entry.amountCents;
      expenseCount += 1;
    }
    if (!byCategory[entry.category]) {
      byCategory[entry.category] = { type: entry.type, count: 0, amountCents: 0 };
    }
    byCategory[entry.category].count += 1;
    byCategory[entry.category].amountCents += entry.amountCents;
  }

  return {
    totalRecords: entries.length,
    incomeCents,
    spendingCents,
    netSavingsCents: incomeCents - spendingCents,
    incomeCount,
    expenseCount,
    minDate,
    maxDate,
    byCategory,
  };
}

/**
 * Combines optional real SimpleFIN operations, pulled external transactions, and
 * synthetic fill up to `count` records, builds a Pocket Ledger v1 backup, and
 * encrypts/gzips it into a `.pledger` sync pack.
 */
export async function createFinanceDataset({
  count = MAX_RECORDS,
  seed = 20261213,
  startDate = '2000-01-01',
  endDate = '2026-12-12',
  realOperations = [],
  externalTransactions = [],
  passphrase = DEFAULT_PASSPHRASE,
  now = Date.now() - 10_000,
  ledgerName = 'Finance Dataset (200k)',
} = {}) {
  if (!Number.isInteger(count) || count < 1 || count > MAX_RECORDS) {
    throw new Error(`Target count must be an integer between 1 and ${MAX_RECORDS}.`);
  }
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(`Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`);
  }

  const chosenReal = realOperations.slice(0, count);
  let remaining = count - chosenReal.length;

  const chosenExternal = externalTransactions.slice(0, remaining);
  remaining -= chosenExternal.length;

  const generated = remaining > 0
    ? generateSyntheticTransactions({ count: remaining, seed, startDate, endDate })
    : [];

  let lastClock = '';
  let maxWall = now;
  for (const op of chosenReal) {
    if (!lastClock || op.clock > lastClock) lastClock = op.clock;
    const wall = Number(String(op.clock).split(':')[0] || 0);
    if (wall > maxWall) maxWall = wall;
  }

  const syntheticInput = [...chosenExternal, ...generated];
  const { operations: generatedOps } = buildOperationsFromTransactions(syntheticInput, {
    deviceId: DEFAULT_DEVICE_ID,
    startIndex: 1,
    lastClock,
    now: Math.min(Date.now(), maxWall),
  });

  const allOperations = [...chosenReal, ...generatedOps];
  const backup = buildPocketLedgerBackup(allOperations, {
    now: Date.now(),
    ledgerName,
  });

  const entries = backup.records.map(materialize).filter(Boolean);
  const summary = summarizeTransactions(entries);
  const pack = await encryptPack(backup, passphrase);
  if (pack.rawBytes > MAX_PLAINTEXT_BYTES) {
    throw new Error(`Uncompressed payload (${pack.rawBytes} bytes) exceeded ${MAX_PLAINTEXT_BYTES}.`);
  }
  if (pack.packBytes > MAX_PACK_BYTES) {
    throw new Error(`Encrypted pack (${pack.packBytes} bytes) exceeded ${MAX_PACK_BYTES}.`);
  }

  return {
    backup,
    pack,
    entries,
    summary,
    counts: {
      total: entries.length,
      realBank: chosenReal.length,
      pulled: chosenExternal.length,
      generated: generated.length,
    },
  };
}

/**
 * Verifies a `.pledger` pack end-to-end by decrypting it and importing all records
 * into Pocket Ledger's real SQLite LedgerEngine, checking record counts, exact
 * integer-cent totals, and ANTLR chat query execution.
 */
export async function verifyDatasetPack(packBytes, passphrase, expectedSummary, expectedCount) {
  const decrypted = await decryptPack(packBytes, passphrase);
  const sqlite = new DatabaseSync(':memory:');
  const db = {
    exec: (sql) => sqlite.exec(sql),
    run: (sql, params = []) => sqlite.prepare(sql).run(...params),
    all: (sql, params = []) => sqlite.prepare(sql).all(...params),
  };
  const engine = new LedgerEngine(db);
  engine.initialize({ sample: sampleTransactions, personal: [], mode: 'personal' });

  const importedId = engine.importBackup(decrypted);
  const status = engine.status(importedId);
  if (status.records !== expectedCount) {
    throw new Error(`Expected ${expectedCount} imported records, got ${status.records}.`);
  }

  const summary = engine.summary(importedId);
  if (
    summary.income !== expectedSummary.incomeCents ||
    summary.spending !== expectedSummary.spendingCents ||
    summary.savings !== expectedSummary.netSavingsCents
  ) {
    throw new Error(
      `Summary mismatch after import: got (${summary.income}, ${summary.spending}, ${summary.savings}), expected (${expectedSummary.incomeCents}, ${expectedSummary.spendingCents}, ${expectedSummary.netSavingsCents}).`,
    );
  }

  const chatAnswer = engine.answerLight(
    importedId,
    'What did I spend the most on?',
    '',
    new Date(2026, 11, 13),
  );
  if (!chatAnswer || !chatAnswer.text) {
    throw new Error('Chat query returned an empty answer after importing dataset.');
  }

  sqlite.close();
  return {
    verified: true,
    importedRecordCount: status.records,
    summary: {
      incomeCents: summary.income,
      spendingCents: summary.spending,
      netSavingsCents: summary.savings,
    },
    sampleChatAnswer: chatAnswer.text,
  };
}

function parseCliArgs(argv) {
  const args = {
    count: MAX_RECORDS,
    seed: 20261213,
    startDate: '2000-01-01',
    endDate: '2026-12-12',
    pullUrl: '',
    seedFile: '',
    skipSimplefin: false,
    passphrase: process.env.POCKET_LEDGER_PACK_PASSPHRASE || DEFAULT_PASSPHRASE,
    outDir: DEFAULT_OUT_DIR,
    verify: false,
    sync: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--count') args.count = Number.parseInt(argv[++i], 10);
    else if (arg.startsWith('--count=')) args.count = Number.parseInt(arg.slice(8), 10);
    else if (arg === '--seed') args.seed = Number.parseInt(argv[++i], 10);
    else if (arg.startsWith('--seed=')) args.seed = Number.parseInt(arg.slice(7), 10);
    else if (arg === '--start-date') args.startDate = argv[++i] || args.startDate;
    else if (arg.startsWith('--start-date=')) args.startDate = arg.slice(13);
    else if (arg === '--end-date') args.endDate = argv[++i] || args.endDate;
    else if (arg.startsWith('--end-date=')) args.endDate = arg.slice(11);
    else if (arg === '--pull-url') args.pullUrl = argv[++i] || '';
    else if (arg.startsWith('--pull-url=')) args.pullUrl = arg.slice(11);
    else if (arg === '--seed-file') args.seedFile = argv[++i] || '';
    else if (arg.startsWith('--seed-file=')) args.seedFile = arg.slice(12);
    else if (arg === '--skip-simplefin') args.skipSimplefin = true;
    else if (arg === '--passphrase') args.passphrase = argv[++i] || args.passphrase;
    else if (arg.startsWith('--passphrase=')) args.passphrase = arg.slice(13);
    else if (arg === '--out-dir') args.outDir = path.resolve(argv[++i] || args.outDir);
    else if (arg.startsWith('--out-dir=')) args.outDir = path.resolve(arg.slice(10));
    else if (arg === '--verify') args.verify = true;
    else if (arg === '--sync') args.sync = true;
  }
  return args;
}

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

async function main() {
  loadDotEnv(DEFAULT_ENV_PATH, process.env);
  const cli = parseCliArgs(process.argv.slice(2));

  let realOperations = [];
  let simplefinStatus = 'not_configured';
  const accessUrl = process.env.SIMPLEFIN_ACCESS_URL?.trim();
  if (!cli.skipSimplefin && accessUrl) {
    try {
      const nowEpoch = Math.floor(Date.now() / 1000);
      const startEpoch = Math.floor(Date.parse(`${cli.startDate}T00:00:00Z`) / 1000);
      const payload = await fetchSimplefinAccounts(accessUrl, {
        startDate: Number.isFinite(startEpoch) ? startEpoch : nowEpoch - 90 * 86400,
        endDate: nowEpoch,
      });
      const transformed = transformSimplefinPayload(payload, { deviceId: DEFAULT_DEVICE_ID });
      realOperations = transformed.operations;
      simplefinStatus = `fetched_${realOperations.length}_ops`;
    } catch (error) {
      simplefinStatus = `warning: ${error?.message || String(error)}`;
      console.warn(`SimpleFIN fetch warning (continuing with fill): ${error?.message || String(error)}`);
    }
  }

  const externalTransactions = [];
  if (cli.seedFile) {
    const resolved = path.resolve(cli.seedFile);
    externalTransactions.push(...parseExternalTransactions(fs.readFileSync(resolved, 'utf8')));
  }
  if (cli.pullUrl) {
    const resp = await fetch(cli.pullUrl);
    if (!resp.ok) {
      throw new Error(`Failed to pull --pull-url (${resp.status}).`);
    }
    externalTransactions.push(...parseExternalTransactions(await resp.text()));
  }

  const dataset = await createFinanceDataset({
    count: cli.count,
    seed: cli.seed,
    startDate: cli.startDate,
    endDate: cli.endDate,
    realOperations,
    externalTransactions,
    passphrase: cli.passphrase,
  });

  fs.mkdirSync(cli.outDir, { recursive: true });
  const baseName = `pocket-ledger-${dataset.counts.total}`;
  const packPath = path.join(cli.outDir, `${baseName}.pledger`);
  const jsonPath = path.join(cli.outDir, `${baseName}.json`);
  const csvPath = path.join(cli.outDir, `${baseName}.csv`);
  const manifestPath = path.join(cli.outDir, 'manifest.json');

  const jsonBuffer = Buffer.from(JSON.stringify(dataset.backup), 'utf8');
  const csvBuffer = Buffer.from(formatCsv(dataset.entries), 'utf8');
  const packBuffer = Buffer.from(dataset.pack.bytes);

  fs.writeFileSync(packPath, packBuffer);
  fs.writeFileSync(jsonPath, jsonBuffer);
  fs.writeFileSync(csvPath, csvBuffer);

  let verification = null;
  if (cli.verify) {
    verification = await verifyDatasetPack(
      packBuffer,
      cli.passphrase,
      dataset.summary,
      dataset.counts.total,
    );
  }

  let remoteSync = { requested: cli.sync, pushed: 0 };
  if (cli.sync) {
    const syncUrl = process.env.POCKET_LEDGER_SYNC_URL?.trim();
    const idToken = syncUrl ? await resolveFirebaseIdToken(process.env) : null;
    if (!syncUrl || !idToken) {
      remoteSync = {
        requested: true,
        pushed: 0,
        status: 'skipped_missing_sync_env',
      };
    } else {
      const ops = dataset.backup.operations.map((item) => item.operation);
      const res = await pushOperationsToSyncServer(ops, { syncUrl, idToken, cursor: '0' });
      remoteSync = { requested: true, pushed: res.pushed, cursor: res.cursor };
    }
  }

  const manifest = {
    generatedAt: new Date().toISOString(),
    seed: cli.seed,
    simplefinStatus,
    counts: dataset.counts,
    summary: dataset.summary,
    packMetrics: {
      rawBytes: dataset.pack.rawBytes,
      compressedBytes: dataset.pack.compressedBytes,
      packBytes: dataset.pack.packBytes,
    },
    files: {
      pack: { path: packPath, bytes: packBuffer.byteLength, sha256: sha256Hex(packBuffer) },
      json: { path: jsonPath, bytes: jsonBuffer.byteLength, sha256: sha256Hex(jsonBuffer) },
      csv: { path: csvPath, bytes: csvBuffer.byteLength, sha256: sha256Hex(csvBuffer) },
    },
    verification,
    remoteSync,
  };

  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  console.log(JSON.stringify({ manifestPath, ...manifest }, null, 2));
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  main().catch((error) => {
    console.error(`Finance dataset generation failed: ${error?.message || String(error)}`);
    process.exitCode = 1;
  });
}
