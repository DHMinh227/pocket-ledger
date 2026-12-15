import { expenseCategories, formatCentsDecimal, incomeCategories, validDate } from '../ledger.js';
import { CSV_IMPORT_DEVICE_ID } from './formats.js';
import {
  MAX_AMOUNT, MAX_RECORDS, PROTOCOL, assert, validateOperation,
} from './protocol.js';

const CANONICAL_CSV_CLOCK = `000000000000000:000000:${CSV_IMPORT_DEVICE_ID}`;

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

const HEADER_ALIASES = {
  date: ['date', 'transaction date', 'posted date', 'posting date'],
  desc: ['description', 'merchant', 'payee', 'memo', 'name', 'details'],
  amount: ['amount usd', 'amount', 'value'],
  debit: ['debit', 'withdrawal', 'outflow'],
  credit: ['credit', 'deposit', 'inflow'],
  category: ['category'],
  type: ['type'],
};
const KNOWN_HEADERS = new Set(['id', ...Object.values(HEADER_ALIASES).flat()]);

/** Classifies a transaction description into a valid Pocket Ledger category. */
export function classifyDescription(description, type) {
  const text = String(description || '');
  const rules = type === 'income' ? INCOME_RULES : EXPENSE_RULES;
  return rules.find(([, re]) => re.test(text))?.[0] ?? (type === 'income' ? 'Other income' : 'Other');
}

/** Resolves a category string when valid for `type`, otherwise infers one from description. */
export function normalizeCategory(rawCategory, type, description) {
  const trimmed = String(rawCategory || '').trim();
  const allowed = type === 'income' ? INCOME_SET : EXPENSE_SET;
  return allowed.has(trimmed) ? trimmed : classifyDescription(description, type);
}

/** Parses a decimal or formatted currency string into signed integer cents without floats. */
export function parseCurrencyToSignedCents(raw, { allowCurrencySymbols = true, allowAccountingParens = true } = {}) {
  if (raw == null) return null;
  let text = String(raw).trim();
  if (!text) return null;
  let neg = false;
  if (allowAccountingParens && text.startsWith('(') && text.endsWith(')')) {
    neg = true;
    text = text.slice(1, -1).trim();
  }
  if (allowCurrencySymbols) text = text.replace(/[$,\s]/g, '');
  if (text.startsWith('-')) { neg = !neg; text = text.slice(1); }
  else if (allowCurrencySymbols && text.startsWith('+')) text = text.slice(1);

  const match = text.match(/^(\d+)(?:\.(\d+))?$/);
  if (!match || match[1].length > 10) return null;
  const frac = match[2] || '';
  let cents = Number.parseInt(match[1], 10) * 100 + Number.parseInt(frac.slice(0, 2).padEnd(2, '0'), 10);
  if (frac.length > 2 && Number.parseInt(frac[2], 10) >= 5) cents += 1;
  if (!Number.isInteger(cents) || cents <= 0 || cents > MAX_AMOUNT) return null;
  return { type: neg ? 'expense' : 'income', amountCents: cents };
}

/** Collapses whitespace and truncates a description to at most 80 UTF-16 code units without splitting surrogates. */
export function normalizeDescription(raw, { fallback = 'Bank transaction', stripCsvFormulaQuote = false } = {}) {
  let text = String(raw ?? '');
  if (stripCsvFormulaQuote && text.startsWith("'") && /^[=+@\-\t\r]/.test(text.slice(1))) text = text.slice(1);
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (!collapsed) return fallback;
  if (collapsed.length <= 80) return collapsed;
  const code = collapsed.charCodeAt(79);
  const end = code >= 0xd800 && code <= 0xdbff ? 79 : 80;
  return collapsed.slice(0, end).trimEnd() || fallback;
}

/** Parses YYYY-MM-DD, YYYY/MM/DD, MM/DD/YYYY, or ISO timestamps into YYYY-MM-DD. */
export function parseBankDate(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const iso = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/);
  if (iso) {
    const candidate = `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
    return validDate(candidate) ? candidate : null;
  }
  const us = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:\s.*)?$/);
  if (!us) return null;
  const candidate = `${us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}`;
  return validDate(candidate) ? candidate : null;
}

function parseCsvRows(csvText) {
  const clean = String(csvText ?? '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const pushRow = () => { row.push(field); if (row.some((c) => c.trim())) rows.push(row); row = []; field = ''; };

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"' && clean[i + 1] === '"') { field += '"'; i += 1; }
      else if (ch === '"') inQuotes = false;
      else field += ch;
    } else if (ch === '"' && field.length === 0) inQuotes = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\r' || ch === '\n') { if (ch === '\r' && clean[i + 1] === '\n') i += 1; pushRow(); }
    else field += ch;
  }
  pushRow();
  return rows;
}

/** Parses bank CSV statements or Pocket Ledger CSV exports into normalized entries. */
export function parseBankCsv(csvText) {
  const rows = parseCsvRows(csvText);
  if (!rows.length) return { entries: [], skipped: 0 };

  const headers = rows[0].map((c) => String(c ?? '').trim().toLowerCase().replace(/\s+/g, ' '));
  const hasHeader = headers.some((h) => KNOWN_HEADERS.has(h));
  const idx = hasHeader
    ? Object.fromEntries(Object.entries(HEADER_ALIASES).map(([k, names]) => [k, names.map((n) => headers.indexOf(n)).find((i) => i >= 0) ?? -1]))
    : { date: 0, desc: 1, amount: 2, debit: -1, credit: -1, category: -1, type: -1 };

  const entries = [];
  let skipped = 0;
  for (let i = hasHeader ? 1 : 0; i < rows.length; i += 1) {
    const cells = rows[i];
    const date = idx.date >= 0 ? parseBankDate(cells[idx.date]) : null;
    if (!date) { skipped += 1; continue; }

    let parsed = null;
    const rawAmt = idx.amount >= 0 ? String(cells[idx.amount] ?? '').trim() : '';
    if (rawAmt) {
      parsed = parseCurrencyToSignedCents(rawAmt);
    } else if (idx.debit >= 0 || idx.credit >= 0) {
      const debit = idx.debit >= 0 ? String(cells[idx.debit] ?? '').trim() : '';
      const credit = idx.credit >= 0 ? String(cells[idx.credit] ?? '').trim() : '';
      const parsedDebit = debit ? parseCurrencyToSignedCents(debit) : null;
      const parsedCredit = credit ? parseCurrencyToSignedCents(credit) : null;
      if (parsedDebit) parsed = { type: 'expense', amountCents: parsedDebit.amountCents };
      else if (parsedCredit) parsed = { type: 'income', amountCents: parsedCredit.amountCents };
    }
    if (!parsed) { skipped += 1; continue; }

    const explicitType = idx.type >= 0 ? String(cells[idx.type] ?? '').trim().toLowerCase() : '';
    const type = explicitType === 'income' || explicitType === 'expense' ? explicitType : parsed.type;
    const description = normalizeDescription(idx.desc >= 0 ? cells[idx.desc] : '', { stripCsvFormulaQuote: true });
    const category = normalizeCategory(idx.category >= 0 ? cells[idx.category] : '', type, description);
    entries.push({ date, description, amountCents: parsed.amountCents, type, category });
  }
  return { entries, skipped };
}

/** Formats entries as a UTF-8 BOM RFC-4180 CSV with formula-injection protection and exact integer cents. */
export function formatTransactionsCsv(entries) {
  const cell = (v) => `"${String(v).replace(/^[=+@\-\t\r]/, "'$&").replaceAll('"', '""')}"`;
  const rows = ['ID,Date,Description,Type,Category,Amount USD'];
  for (const e of entries) {
    rows.push([e.id, e.date, e.description, e.type, e.category, formatCentsDecimal(e.amountCents)].map(cell).join(','));
  }
  return `\ufeff${rows.join('\r\n')}`;
}

function hash96Hex(input) {
  let [h1, h2, h3] = [0x811c9dc5, 0x9e3779b1, 0x85ebca6b];
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca77) >>> 0;
    h3 = Math.imul(h3 ^ (code ^ (i * 31)), 0xc2b2ae3d) >>> 0;
  }
  return [h1, h2, h3].map((n) => n.toString(16).padStart(8, '0')).join('');
}

/** Parses CSV text into canonical device-independent Protocol v1 operations. */
export function parseCsvImportOperations(csvText, { validate = true } = {}) {
  const { entries, skipped } = parseBankCsv(csvText);
  assert(entries.length > 0, 'No valid transactions were found in this CSV file.');
  assert(entries.length <= MAX_RECORDS, `CSV contains more than ${MAX_RECORDS} transactions.`);

  const occurrenceCounts = new Map();
  const operations = entries.map((entry) => {
    const baseKey = `${entry.date}\0${entry.description}\0${entry.amountCents}\0${entry.type}\0${entry.category}`;
    const occurrence = (occurrenceCounts.get(baseKey) ?? 0) + 1;
    occurrenceCounts.set(baseKey, occurrence);
    const digest = hash96Hex(`${baseKey}\0${occurrence}`);
    const op = {
      protocol: PROTOCOL,
      id: `csv:op:${digest}`,
      ledgerId: 'main',
      deviceId: CSV_IMPORT_DEVICE_ID,
      recordId: `csv:${digest}`,
      clock: CANONICAL_CSV_CLOCK,
      kind: 'put',
      fields: {
        amountCents: entry.amountCents,
        date: entry.date,
        description: entry.description,
        classification: { type: entry.type, category: entry.category },
      },
      restores: [],
    };
    if (validate) validateOperation(op, 0);
    return op;
  });

  return { operations, skipped };
}
