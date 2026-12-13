import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { LedgerEngine } from '../web/db/engine.js';
import sample from '../web/sample-transactions.json' with { type: 'json' };
import { MAX_RECORDS } from '../web/sync/protocol.js';
import {
  buildCsvImportBackup,
  parseBankCsv,
  parseBankDate,
  parseCsvAmount,
  withoutKnownOperations,
} from '../web/sync/csv-import.js';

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

test('parseBankDate and parseCsvAmount handle common bank formats using strict integer cents', () => {
  assert.equal(parseBankDate('2026-12-01'), '2026-12-01');
  assert.equal(parseBankDate('12/01/2026'), '2026-12-01');
  assert.equal(parseBankDate('2026/2/9T14:30:00Z'), '2026-02-09');
  assert.equal(parseBankDate('02/29/2026'), null);

  assert.deepEqual(parseCsvAmount('-$1,234.56'), { type: 'expense', amountCents: 123456 });
  assert.deepEqual(parseCsvAmount('(42.50)'), { type: 'expense', amountCents: 4250 });
  assert.deepEqual(parseCsvAmount('$3,500.00'), { type: 'income', amountCents: 350000 });
  assert.equal(parseCsvAmount('0.00'), null);
});

test('parseBankCsv supports standard bank CSVs, debit/credit columns, and Pocket Ledger exports', () => {
  const bankCsv = [
    'Transaction Date,Description,Debit,Credit',
    '11/01/2026,"Whole Foods, Inc.",84.25,',
    '11/02/2026,ACME Payroll,,3500.00',
    'bad-date,Skipped Row,10.00,',
  ].join('\n');

  const parsedBank = parseBankCsv(bankCsv);
  assert.equal(parsedBank.skipped, 1);
  assert.equal(parsedBank.entries.length, 2);
  assert.deepEqual(parsedBank.entries[0], {
    date: '2026-11-01',
    description: 'Whole Foods, Inc.',
    amountCents: 8425,
    type: 'expense',
    category: 'Food & drink',
  });
  assert.deepEqual(parsedBank.entries[1], {
    date: '2026-11-02',
    description: 'ACME Payroll',
    amountCents: 350000,
    type: 'income',
    category: 'Salary',
  });

  const plExport = [
    '\ufeff"ID","Date","Description","Type","Category","Amount USD"',
    '"entry-1","2026-11-05","\'+Coffee Shop","expense","Food & drink","4.50"',
  ].join('\r\n');
  const parsedExport = parseBankCsv(plExport);
  assert.equal(parsedExport.entries.length, 1);
  assert.deepEqual(parsedExport.entries[0], {
    date: '2026-11-05',
    description: '+Coffee Shop',
    amountCents: 450,
    type: 'expense',
    category: 'Food & drink',
  });
});

test('buildCsvImportBackup deduplicates re-imports cleanly while keeping identical same-day purchases distinct', () => {
  const csv = [
    'Date,Description,Amount',
    '2026-11-10,Starbucks Coffee,-4.50',
    '2026-11-10,Starbucks Coffee,-4.50',
    '2026-11-11,Direct Deposit Payroll,2500.00',
  ].join('\n');

  const { engine, sqlite } = makeEngine();
  const { backup } = buildCsvImportBackup(csv);

  const first = engine.mergeBackup('personal', backup);
  assert.equal(first.applied, 3);
  assert.equal(first.duplicateOps, 0);
  assert.equal(engine.status('personal').records, 3);

  const second = engine.mergeBackup('personal', backup);
  assert.equal(second.applied, 0);
  assert.equal(second.duplicateOps, 3);
  assert.equal(engine.status('personal').records, 3);

  const summary = engine.summary('personal');
  assert.equal(summary.income, 250000);
  assert.equal(summary.spending, 900);
  sqlite.close();
});

test('re-importing the same CSV in a separate import skips existing rows', () => {
  const csv = [
    'Date,Description,Amount',
    '2026-11-10,Starbucks Coffee,-4.50',
    '2026-11-10,Starbucks Coffee,-4.50',
    '2026-11-11,Direct Deposit Payroll,2500.00',
  ].join('\n');

  const { engine, sqlite } = makeEngine();
  const firstBackup = buildCsvImportBackup(csv, { now: Date.now() - 10_000 }).backup;
  const first = engine.mergeBackup('personal', firstBackup);
  assert.equal(first.applied, 3);

  // Separate import later produces new operation clocks for the same deterministic IDs
  const secondBackup = buildCsvImportBackup(csv, { now: Date.now() - 5_000 }).backup;
  const known = engine.knownOperationIds('personal', secondBackup.operations.map((i) => i.operation.id));
  assert.equal(known.length, 3);
  const filteredSame = withoutKnownOperations(secondBackup, known);
  assert.equal(filteredSame.backup.operations.length, 0);
  assert.equal(filteredSame.alreadyImported, 3);

  // Overlapping CSV with one new transaction imports only the new row
  const overlappingCsv = `${csv}\n2026-11-12,Netflix,-15.99`;
  const overlapBackup = buildCsvImportBackup(overlappingCsv, { now: Date.now() - 2_000 }).backup;
  const overlapKnown = engine.knownOperationIds('personal', overlapBackup.operations.map((i) => i.operation.id));
  const filteredOverlap = withoutKnownOperations(overlapBackup, overlapKnown);
  assert.equal(filteredOverlap.backup.operations.length, 1);
  assert.equal(filteredOverlap.alreadyImported, 3);

  const overlapMerge = engine.mergeBackup('personal', filteredOverlap.backup);
  assert.equal(overlapMerge.applied, 1);
  assert.equal(engine.status('personal').records, 4);

  // Deleting an imported transaction should not resurrect it on re-import
  const deletedRecordId = firstBackup.records[0].id;
  engine.remove('personal', deletedRecordId);
  const afterDeleteBackup = buildCsvImportBackup(csv, { now: Date.now() - 1_000 }).backup;
  const knownAfterDelete = engine.knownOperationIds('personal', afterDeleteBackup.operations.map((i) => i.operation.id));
  const filteredAfterDelete = withoutKnownOperations(afterDeleteBackup, knownAfterDelete);
  assert.equal(filteredAfterDelete.backup.operations.length, 0);
  assert.equal(filteredAfterDelete.alreadyImported, 3);

  sqlite.close();
});

test('importCsv imports in batches with progress and skips rows on re-import', () => {
  const csv = [
    'Date,Description,Amount',
    '2026-11-01,Coffee,-4.50',
    'bad-date,Skipped Row,-1.00',
    '2026-11-02,Groceries,-50.00',
    '2026-11-03,Gas,-35.00',
    '2026-11-04,Lunch,-12.00',
    '2026-11-05,Payroll,1000.00',
  ].join('\n');

  const { engine, sqlite } = makeEngine();
  const checkpointsBefore = engine.checkpoints('personal').length;
  const events = [];
  const first = engine.importCsv('personal', csv, { batchSize: 2, onProgress: (p) => events.push(p) });

  assert.deepEqual(first, { applied: 5, alreadyImported: 0, skipped: 1, total: 5 });
  assert.equal(events[0].phase, 'reading');
  assert.deepEqual(
    events.filter((e) => e.phase === 'importing'),
    [
      { phase: 'importing', done: 0, total: 5 },
      { phase: 'importing', done: 2, total: 5 },
      { phase: 'importing', done: 4, total: 5 },
      { phase: 'importing', done: 5, total: 5 },
    ],
  );
  assert.equal(engine.status('personal').records, 5);
  assert.equal(engine.checkpoints('personal').length, checkpointsBefore + 1);

  const second = engine.importCsv('personal', csv, { batchSize: 2 });
  assert.deepEqual(second, { applied: 0, alreadyImported: 5, skipped: 1, total: 0 });

  const overlap = engine.importCsv('personal', `${csv}\n2026-11-06,Netflix,-15.99`, { batchSize: 2 });
  assert.deepEqual(overlap, { applied: 1, alreadyImported: 5, skipped: 1, total: 1 });
  assert.equal(engine.status('personal').records, 6);

  sqlite.close();
});

test('importCsv rejects sample ledger', () => {
  const { engine, sqlite } = makeEngine();
  assert.throws(
    () => engine.importCsv('sample', 'Date,Description,Amount\n2026-11-01,Coffee,-4.50'),
    /personal ledger/,
  );
  sqlite.close();
});

test('ledger enforces 200,000 record limit on save and CSV import', () => {
  assert.equal(MAX_RECORDS, 200_000);
  const { engine, sqlite } = makeEngine();
  sqlite.prepare("UPDATE ledgers SET record_count = 199999 WHERE id = 'personal'").run();

  const atLimit = engine.importCsv('personal', 'Date,Description,Amount\n2026-11-01,Coffee,-4.50');
  assert.equal(atLimit.applied, 1);
  assert.equal(engine.status('personal').records, 200_000);

  assert.throws(
    () => engine.importCsv('personal', 'Date,Description,Amount\n2026-11-02,Tea,-3.00'),
    /200,000 record limit/,
  );
  assert.throws(
    () => engine.save('personal', {
      id: '22222222-2222-4222-8222-222222222222',
      date: '2026-11-03',
      description: 'Over limit',
      amountCents: 100,
      type: 'expense',
      category: 'Other',
    }),
    /200,000 records/,
  );
  sqlite.close();
});
