import { expenseCategories, incomeCategories, validDate } from '../ledger.js';
import {
  MAX_AMOUNT,
  MAX_RECORDS,
  PROTOCOL,
  assert,
  mergeOperation,
  nextClock,
  validateOperation,
} from './protocol.js';

const DEFAULT_DEVICE_ID = '00000000-0000-4000-8000-000000000001';
const EXPENSE_SET = new Set(expenseCategories.map((c) => c.name));
const INCOME_SET = new Set(incomeCategories.map((c) => c.name));

const EXPENSE_RULES = [
  ['Housing', /\b(rent|mortgage|hoa|property tax|apartment|lease|landlord)\b/i],
  ['Food & drink', /\b(grocery|groceries|supermarket|whole foods|trader joe|kroger|aldi|costco|walmart|safeway|cafe|coffee|starbucks|restaurant|dining|bakery|chipotle|mcdonald|uber eats|doordash|grubhub|pizza|bar|pub|lunch|dinner|breakfast)\b/i],
  ['Transport', /\b(uber|lyft|taxi|transit|metro|subway|bus|train|amtrak|airline|flight|gas|fuel|shell|chevron|exxon|bp|parking|toll|ezpass|auto|car wash)\b/i],
  ['Entertainment', /\b(netflix|spotify|hulu|disney|max|prime video|youtube|cinema|theater|movie|concert|ticketmaster|steam|playstation|xbox|nintendo|kindle|audible)\b/i],
  ['Bills', /\b(electric|electricity|power|water|sewer|utility|utilities|internet|comcast|xfinity|verizon|at&t|t-mobile|phone|mobile|insurance|geico|state farm|progressive|subscription|icloud|google one)\b/i],
  ['Health', /\b(pharmacy|cvs|walgreens|rite aid|doctor|dental|dentist|clinic|hospital|medical|vision|optometry|therapy|gym|fitness|planet fitness)\b/i],
  ['Shopping', /\b(amazon|target|best buy|apple store|ikea|home depot|lowe's|lowes|uniqlo|zara|nike|nordstrom|ebay|etsy|sephora|bookstore)\b/i],
];

const INCOME_RULES = [
  ['Salary', /\b(payroll|salary|direct deposit|adp|gusto|paycheck|wage|employer)\b/i],
  ['Freelance', /\b(freelance|consulting|invoice|stripe|upwork|fiverr|contract|client payment)\b/i],
];

/**
 * Classifies a CSV transaction description into a valid Pocket Ledger category.
 */
export function classifyCsvDescription(description, type) {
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
 * Parses a currency amount string into signed integer cents without using floats.
 * Supports $, commas, leading +/-, and accounting parentheses like "(42.50)".
 */
export function parseCsvAmount(raw) {
  if (raw === null || raw === undefined) return null;
  let text = String(raw).trim();
  if (!text) return null;

  let isNegative = false;
  if (text.startsWith('(') && text.endsWith(')')) {
    isNegative = true;
    text = text.slice(1, -1).trim();
  }
  text = text.replace(/[$,\s]/g, '');
  if (text.startsWith('-')) {
    isNegative = !isNegative;
    text = text.slice(1);
  } else if (text.startsWith('+')) {
    text = text.slice(1);
  }

  const match = text.match(/^(\d+)(?:\.(\d+))?$/);
  if (!match) return null;
  const wholeText = match[1];
  const fracText = match[2] || '';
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
 * Parses YYYY-MM-DD, YYYY/MM/DD, MM/DD/YYYY, or ISO timestamps into YYYY-MM-DD.
 */
export function parseBankDate(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;

  const isoPrefix = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/);
  if (isoPrefix) {
    const candidate = `${isoPrefix[1]}-${isoPrefix[2].padStart(2, '0')}-${isoPrefix[3].padStart(2, '0')}`;
    return validDate(candidate) ? candidate : null;
  }

  const usDate = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:\s.*)?$/);
  if (usDate) {
    const candidate = `${usDate[3]}-${usDate[1].padStart(2, '0')}-${usDate[2].padStart(2, '0')}`;
    return validDate(candidate) ? candidate : null;
  }

  return null;
}

/**
 * Normalizes whitespace, removes Pocket Ledger formula-injection guard quote, and
 * truncates to at most 80 UTF-16 code units without splitting surrogate pairs.
 */
export function truncateCsvDescription(raw) {
  let text = String(raw ?? '');
  if (text.startsWith("'") && /^[=+@\-\t\r]/.test(text.slice(1))) {
    text = text.slice(1);
  }
  const collapsed = text.replace(/\s+/g, ' ').trim();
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

function parseCsvRows(csvText) {
  const clean = String(csvText ?? '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && clean[i + 1] === '\n') i += 1;
      row.push(field);
      if (row.some((cell) => cell.trim().length > 0)) {
        rows.push(row);
      }
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  row.push(field);
  if (row.some((cell) => cell.trim().length > 0)) {
    rows.push(row);
  }
  return rows;
}

function normalizeHeader(cell) {
  return String(cell ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function findColumn(headers, candidates) {
  for (const name of candidates) {
    const idx = headers.indexOf(name);
    if (idx >= 0) return idx;
  }
  return -1;
}

/**
 * Parses bank CSV statements or Pocket Ledger CSV exports into normalized entries.
 */
export function parseBankCsv(csvText) {
  const rows = parseCsvRows(csvText);
  if (!rows.length) return { entries: [], skipped: 0 };

  const headers = rows[0].map(normalizeHeader);
  const knownHeaders = new Set([
    'id', 'date', 'transaction date', 'posted date', 'posting date',
    'description', 'merchant', 'payee', 'memo', 'name', 'details',
    'amount', 'amount usd', 'value', 'debit', 'credit', 'category', 'type',
  ]);
  const hasHeader = headers.some((h) => knownHeaders.has(h));

  let idxDate = 0;
  let idxDesc = 1;
  let idxAmount = 2;
  let idxDebit = -1;
  let idxCredit = -1;
  let idxCategory = -1;
  let idxType = -1;

  if (hasHeader) {
    idxDate = findColumn(headers, ['date', 'transaction date', 'posted date', 'posting date']);
    idxDesc = findColumn(headers, ['description', 'merchant', 'payee', 'memo', 'name', 'details']);
    idxAmount = findColumn(headers, ['amount usd', 'amount', 'value']);
    idxDebit = findColumn(headers, ['debit', 'withdrawal', 'outflow']);
    idxCredit = findColumn(headers, ['credit', 'deposit', 'inflow']);
    idxCategory = findColumn(headers, ['category']);
    idxType = findColumn(headers, ['type']);
  }

  const startRow = hasHeader ? 1 : 0;
  const entries = [];
  let skipped = 0;

  for (let i = startRow; i < rows.length; i += 1) {
    const cells = rows[i];
    const date = idxDate >= 0 ? parseBankDate(cells[idxDate]) : null;
    if (!date) {
      skipped += 1;
      continue;
    }

    let parsedAmount = null;
    let inferredType = null;

    if (idxAmount >= 0 && String(cells[idxAmount] ?? '').trim() !== '') {
      parsedAmount = parseCsvAmount(cells[idxAmount]);
      if (parsedAmount) inferredType = parsedAmount.type;
    } else if (idxDebit >= 0 || idxCredit >= 0) {
      const debitRaw = idxDebit >= 0 ? String(cells[idxDebit] ?? '').trim() : '';
      const creditRaw = idxCredit >= 0 ? String(cells[idxCredit] ?? '').trim() : '';
      if (debitRaw) {
        const debitParsed = parseCsvAmount(debitRaw);
        if (debitParsed) {
          parsedAmount = { type: 'expense', amountCents: debitParsed.amountCents };
          inferredType = 'expense';
        }
      } else if (creditRaw) {
        const creditParsed = parseCsvAmount(creditRaw);
        if (creditParsed) {
          parsedAmount = { type: 'income', amountCents: creditParsed.amountCents };
          inferredType = 'income';
        }
      }
    }

    if (!parsedAmount) {
      skipped += 1;
      continue;
    }

    const explicitType = idxType >= 0 ? String(cells[idxType] ?? '').trim().toLowerCase() : '';
    const type = explicitType === 'income' || explicitType === 'expense' ? explicitType : inferredType;
    const description = truncateCsvDescription(idxDesc >= 0 ? cells[idxDesc] : '');
    const rawCat = idxCategory >= 0 ? String(cells[idxCategory] ?? '').trim() : '';
    const category = (type === 'income' ? INCOME_SET.has(rawCat) : EXPENSE_SET.has(rawCat))
      ? rawCat
      : classifyCsvDescription(description, type);

    entries.push({
      date,
      description,
      amountCents: parsedAmount.amountCents,
      type,
      category,
    });
  }

  return { entries, skipped };
}

function hash96Hex(input) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  let h3 = 0x85ebca6b;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca77) >>> 0;
    h3 = Math.imul(h3 ^ (code ^ (i * 31)), 0xc2b2ae3d) >>> 0;
  }
  return [h1, h2, h3].map((n) => n.toString(16).padStart(8, '0')).join('');
}

/**
 * Converts parsed bank CSV transactions into a Pocket Ledger v1 backup object
 * with deterministic IDs that deduplicate cleanly across repeated imports.
 */
export function buildCsvImportBackup(
  csvText,
  {
    deviceId = DEFAULT_DEVICE_ID,
    now = Date.now() - 10_000,
    ledgerName = 'CSV Import',
  } = {},
) {
  const { entries, skipped } = parseBankCsv(csvText);
  assert(entries.length > 0, 'No valid transactions were found in this CSV file.');
  assert(entries.length <= MAX_RECORDS, `CSV contains more than ${MAX_RECORDS} transactions.`);

  const normalizedDevice = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(deviceId)
    ? deviceId
    : DEFAULT_DEVICE_ID;
  const wallNow = Math.min(Date.now(), now);
  const checkNow = Date.now();
  const timestamp = new Date(checkNow).toISOString();

  const occurrenceCounts = new Map();
  const records = new Map();
  const operations = [];
  let clock = '';

  for (const entry of entries) {
    const baseKey = `${entry.date}\0${entry.description}\0${entry.amountCents}\0${entry.type}\0${entry.category}`;
    const occurrence = (occurrenceCounts.get(baseKey) ?? 0) + 1;
    occurrenceCounts.set(baseKey, occurrence);

    const digest = hash96Hex(`${baseKey}\0${occurrence}`);
    const recordId = `csv:${digest}`;
    const opId = `csv:op:${digest}`;
    clock = nextClock(clock, normalizedDevice, wallNow);

    const op = {
      protocol: PROTOCOL,
      id: opId,
      ledgerId: 'main',
      deviceId: normalizedDevice,
      recordId,
      clock,
      kind: 'put',
      fields: {
        amountCents: entry.amountCents,
        date: entry.date,
        description: entry.description,
        classification: { type: entry.type, category: entry.category },
      },
      restores: [],
    };
    validateOperation(op, checkNow);
    records.set(recordId, mergeOperation(records.get(recordId), op));
    operations.push({
      pending: 0,
      received_at: timestamp,
      operation: op,
    });
  }

  return {
    backup: {
      format: 'pocket-ledger',
      version: 1,
      currency: 'USD',
      exportedAt: timestamp,
      ledger: {
        id: 'csv-import',
        name: ledgerName,
        owner: null,
        cursor: '0',
        updatedAt: checkNow,
      },
      records: [...records.values()],
      operations,
    },
    importedCount: entries.length,
    skipped,
  };
}

/**
 * Filters out CSV operations whose IDs already exist in the target ledger.
 */
export function withoutKnownOperations(backup, knownIds) {
  const known = new Set(knownIds);
  const operations = backup.operations.filter((item) => !known.has(item.operation.id));
  const keep = new Set(operations.map((item) => item.operation.recordId));
  return {
    backup: {
      ...backup,
      operations,
      records: backup.records.filter((r) => keep.has(r.id)),
    },
    alreadyImported: backup.operations.length - operations.length,
  };
}
