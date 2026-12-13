import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { LedgerEngine } from '../web/db/engine.js';
import { expenseCategories, incomeCategories } from '../web/ledger.js';
import sample from '../web/sample-transactions.json' with { type: 'json' };
import { decryptPack } from '../web/sync/crypto.js';
import { MAX_AMOUNT, MAX_RECORDS } from '../web/sync/protocol.js';
import { transformSimplefinPayload } from '../scripts/simplefin-sync.js';
import {
  DEFAULT_PASSPHRASE,
  createFinanceDataset,
  formatCsv,
  generateSyntheticTransactions,
  parseExternalTransactions,
  summarizeTransactions,
  verifyDatasetPack,
} from '../scripts/generate-finance-data.js';

function makeEngine() {
  const sqlite = new DatabaseSync(':memory:');
  const db = {
    exec: (sql) => sqlite.exec(sql),
    run: (sql, params = []) => sqlite.prepare(sql).run(...params),
    all: (sql, params = []) => sqlite.prepare(sql).all(...params),
  };
  const engine = new LedgerEngine(db);
  engine.initialize({ sample, personal: [], mode: 'personal' });
  return { engine, sqlite };
}

test('generateSyntheticTransactions is deterministic, integer-cent strict, covers all categories, and enforces bounds', () => {
  assert.throws(() => generateSyntheticTransactions({ count: -1 }), /between 0 and 200000/);
  assert.throws(() => generateSyntheticTransactions({ count: MAX_RECORDS + 1 }), /between 0 and 200000/);

  const first = generateSyntheticTransactions({ count: 300, seed: 424242 });
  const second = generateSyntheticTransactions({ count: 300, seed: 424242 });
  assert.equal(first.length, 300);
  assert.deepEqual(first, second);

  const seenExpense = new Set();
  const seenIncome = new Set();
  for (const row of first) {
    assert.equal(Number.isInteger(row.amountCents), true);
    assert.equal(row.amountCents >= 1 && row.amountCents <= MAX_AMOUNT, true);
    assert.match(row.date, /^\d{4}-\d{2}-\d{2}$/);
    if (row.type === 'expense') seenExpense.add(row.category);
    else seenIncome.add(row.category);
  }

  for (const cat of expenseCategories) {
    assert.equal(seenExpense.has(cat.name), true, `Missing expense category ${cat.name}`);
  }
  for (const cat of incomeCategories) {
    assert.equal(seenIncome.has(cat.name), true, `Missing income category ${cat.name}`);
  }
});

test('parseExternalTransactions handles CSV and JSON inputs and skips invalid rows', () => {
  const csv = [
    'date,description,amount,category,type',
    '2026-11-01,"Whole Foods, Inc.",-84.25,Food & drink,expense',
    '2026-11-02,ACME Payroll,3500.00,Salary,income',
    'invalid-date,Bad Row,-10.00,Other,expense',
    '2026-11-03,Zero Amount,0.00,Other,expense',
  ].join('\n');

  const fromCsv = parseExternalTransactions(csv);
  assert.equal(fromCsv.length, 2);
  assert.deepEqual(fromCsv[0], {
    date: '2026-11-01',
    description: 'Whole Foods, Inc.',
    amountCents: 8425,
    type: 'expense',
    category: 'Food & drink',
  });
  assert.deepEqual(fromCsv[1], {
    date: '2026-11-02',
    description: 'ACME Payroll',
    amountCents: 350000,
    type: 'income',
    category: 'Salary',
  });

  const json = JSON.stringify([
    { date: '2026-11-05', description: 'Shell Fuel', amount: '-45.10' },
    { date: '2026-11-06', description: 'Stripe Payout', amountCents: 99000, type: 'income', category: 'Freelance' },
  ]);
  const fromJson = parseExternalTransactions(json);
  assert.equal(fromJson.length, 2);
  assert.equal(fromJson[0].category, 'Transport');
  assert.equal(fromJson[0].amountCents, 4510);
  assert.equal(fromJson[1].category, 'Freelance');
  assert.equal(fromJson[1].amountCents, 99000);
});

test('createFinanceDataset combines real SimpleFIN ops, external rows, and synthetic fill, and verifies .pledger import and merge', async () => {
  await assert.rejects(() => createFinanceDataset({ count: 0 }), /between 1 and 200000/);
  await assert.rejects(() => createFinanceDataset({ count: MAX_RECORDS + 1 }), /between 1 and 200000/);

  const now = Date.now() - 10_000;
  const simplefinPayload = {
    errors: [],
    accounts: [
      {
        id: 'acct-1',
        name: 'Checking',
        currency: 'USD',
        transactions: [
          { id: 'real-1', posted: 1794528000, amount: '-25.50', description: 'Starbucks Coffee', pending: false },
          { id: 'real-2', posted: 1794528000, amount: '2100.00', description: 'ACME Payroll', pending: false },
        ],
      },
    ],
  };
  const { operations: realOperations } = transformSimplefinPayload(
    simplefinPayload,
    { deviceId: '00000000-0000-4000-8000-000000000001' },
    { now },
  );

  const externalTransactions = parseExternalTransactions(
    'date,description,amount\n2026-11-10,Target,-64.99\n2026-11-11,CVS Pharmacy,-19.25',
  );

  const dataset = await createFinanceDataset({
    count: 250,
    seed: 98765,
    realOperations,
    externalTransactions,
    passphrase: DEFAULT_PASSPHRASE,
    now,
  });

  assert.deepEqual(dataset.counts, {
    total: 250,
    realBank: 2,
    pulled: 2,
    generated: 246,
  });
  assert.equal(dataset.entries.length, 250);
  assert.equal(dataset.backup.records.length, 250);
  assert.equal(dataset.backup.operations.length, 250);

  // Verify CSV escaping and row count (header + 250 rows)
  const csv = formatCsv(dataset.entries);
  assert.equal(csv.startsWith('\ufeffID,Date,Description,Type,Category,Amount USD'), true);
  assert.equal(csv.split('\r\n').length, 251);

  // Verify round-trip via verifyDatasetPack (decrypt -> importBackup -> summary -> chat)
  const verified = await verifyDatasetPack(
    dataset.pack.bytes,
    DEFAULT_PASSPHRASE,
    dataset.summary,
    250,
  );
  assert.equal(verified.verified, true);
  assert.equal(verified.importedRecordCount, 250);

  // Also verify mergeBackup into an existing personal ledger
  const decrypted = await decryptPack(dataset.pack.bytes, DEFAULT_PASSPHRASE);
  const { engine, sqlite } = makeEngine();
  const mergeResult = engine.mergeBackup('personal', decrypted);
  assert.equal(mergeResult.applied, 250);
  assert.equal(engine.status('personal').records, 250);
  sqlite.close();
});

test('generateSyntheticTransactions models realistic multi-year household cash flow and recurring cadence', () => {
  const rows = generateSyntheticTransactions({
    count: 5000,
    seed: 20261213,
    startDate: '2024-01-01',
    endDate: '2026-12-12',
  });
  assert.equal(rows.length, 5000);

  // Chronologically ordered and bounded
  for (let i = 0; i < rows.length; i += 1) {
    assert.equal(rows[i].date >= '2024-01-01' && rows[i].date <= '2026-12-12', true);
    if (i > 0) assert.equal(rows[i].date >= rows[i - 1].date, true);
  }

  const summary = summarizeTransactions(rows);
  assert.equal(summary.netSavingsCents > 0, true);
  assert.equal(Object.keys(summary.byCategory).length, 11);
  // Across 36 months, bi-monthly primary + partner salaries (+ up to 3 bonuses) should be realistic (~140-150)
  assert.equal(summary.byCategory.Salary.count >= 120 && summary.byCategory.Salary.count <= 160, true);
  // Monthly mortgage + HOA across 36 months (~70-72)
  assert.equal(summary.byCategory.Housing.count >= 65 && summary.byCategory.Housing.count <= 75, true);
});

test('generateSyntheticTransactions scales cleanly to 200,000 records with positive net savings', () => {
  const rows = generateSyntheticTransactions({
    count: MAX_RECORDS,
    seed: 20261213,
    startDate: '2000-01-01',
    endDate: '2026-12-12',
  });
  assert.equal(rows.length, 200000);
  const summary = summarizeTransactions(rows);
  assert.equal(summary.totalRecords, 200000);
  assert.equal(summary.netSavingsCents > 0, true);
  assert.equal(Object.keys(summary.byCategory).length, 11);
});
