import test from 'node:test';
import assert from 'node:assert/strict';
import { formatCentsDecimal } from '../web/ledger.js';
import { MAX_RECORDS } from '../web/data/protocol.js';
import {
  classifyDescription,
  formatTransactionsCsv,
  parseBankCsv,
  parseBankDate,
  parseCurrencyToSignedCents as parseCsvAmount,
} from '../web/data/transfer.js';
import { createTestEngine } from './helpers/sqlite.js';

const makeEngine = () => createTestEngine();

async function stageAndCommitCsv(transfer, targetId, csvText, commitOptions = {}) {
  const bytes = new TextEncoder().encode(csvText);
  const staged = await transfer.stageImport(bytes.buffer, { targetId });
  return { staged, result: transfer.commitImport(staged.stageId, { mode: 'csv', targetId, ...commitOptions }) };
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

test('staged CSV import deduplicates re-imports cleanly while keeping identical same-day purchases distinct', async () => {
  const csv = [
    'Date,Description,Amount',
    '2026-11-10,Starbucks Coffee,-4.50',
    '2026-11-10,Starbucks Coffee,-4.50',
    '2026-11-11,Direct Deposit Payroll,2500.00',
  ].join('\n');

  const { engine, transfer, sqlite } = makeEngine();
  try {
    const first = (await stageAndCommitCsv(transfer, 'personal', csv)).result;
    assert.equal(first.applied, 3);
    assert.equal(first.alreadyImported, 0);
    assert.equal(engine.status('personal').records, 3);

    const second = (await stageAndCommitCsv(transfer, 'personal', csv)).result;
    assert.equal(second.applied, 0);
    assert.equal(second.alreadyImported, 3);
    assert.equal(engine.status('personal').records, 3);

    const summary = engine.summary('personal');
    assert.equal(summary.income, 250000);
    assert.equal(summary.spending, 900);
  } finally {
    sqlite.close();
  }
});

test('re-importing the same CSV in a separate import skips existing rows and keeps deletes deleted', async () => {
  const csv = [
    'Date,Description,Amount',
    '2026-11-10,Starbucks Coffee,-4.50',
    '2026-11-10,Starbucks Coffee,-4.50',
    '2026-11-11,Direct Deposit Payroll,2500.00',
  ].join('\n');

  const { engine, transfer, sqlite } = makeEngine();
  try {
    const first = (await stageAndCommitCsv(transfer, 'personal', csv)).result;
    assert.equal(first.applied, 3);

    const second = (await stageAndCommitCsv(transfer, 'personal', csv)).result;
    assert.equal(second.applied, 0);
    assert.equal(second.alreadyImported, 3);

    const overlappingCsv = `${csv}\n2026-11-12,Netflix,-15.99`;
    const overlap = (await stageAndCommitCsv(transfer, 'personal', overlappingCsv)).result;
    assert.equal(overlap.applied, 1);
    assert.equal(overlap.alreadyImported, 3);
    assert.equal(engine.status('personal').records, 4);

    // Deleting an imported transaction should not resurrect it on re-import
    const deletedRecordId = engine.listTransactions('personal')[0].id;
    engine.remove('personal', deletedRecordId);
    const afterDelete = (await stageAndCommitCsv(transfer, 'personal', csv)).result;
    assert.equal(afterDelete.applied, 0);
    assert.equal(afterDelete.alreadyImported, 3);
    assert.equal(engine.status('personal').visible, 3);
  } finally {
    sqlite.close();
  }
});

test('staged CSV import commits in batches with progress and skips rows on re-import', async () => {
  const csv = [
    'Date,Description,Amount',
    '2026-11-01,Coffee,-4.50',
    'bad-date,Skipped Row,-1.00',
    '2026-11-02,Groceries,-50.00',
    '2026-11-03,Gas,-35.00',
    '2026-11-04,Lunch,-12.00',
    '2026-11-05,Payroll,1000.00',
  ].join('\n');

  const { engine, transfer, sqlite } = makeEngine();
  try {
    const checkpointsBefore = engine.dataPanelSnapshot('personal').checkpoints.length;
    const events = [];
    const { result: first } = await stageAndCommitCsv(transfer, 'personal', csv, {
      batchSize: 2,
      onProgress: (p) => events.push(p),
    });

    assert.equal(first.status, 'committed');
    assert.equal(first.applied, 5);
    assert.equal(first.alreadyImported, 0);
    assert.equal(first.skipped, 1);
    assert.equal(first.total, 5);
    assert.deepEqual(events, [
      { phase: 'importing', done: 0, total: 5 },
      { phase: 'importing', done: 2, total: 5 },
      { phase: 'importing', done: 4, total: 5 },
      { phase: 'importing', done: 5, total: 5 },
    ]);
    assert.equal(engine.status('personal').records, 5);
    assert.equal(engine.dataPanelSnapshot('personal').checkpoints.length, checkpointsBefore + 1);

    const second = (await stageAndCommitCsv(transfer, 'personal', csv, { batchSize: 2 })).result;
    assert.equal(second.applied, 0);
    assert.equal(second.alreadyImported, 5);
    assert.equal(second.skipped, 1);
    assert.equal(second.total, 0);

    const overlap = (await stageAndCommitCsv(transfer, 'personal', `${csv}\n2026-11-06,Netflix,-15.99`, { batchSize: 2 })).result;
    assert.equal(overlap.applied, 1);
    assert.equal(overlap.alreadyImported, 5);
    assert.equal(overlap.skipped, 1);
    assert.equal(overlap.total, 1);
    assert.equal(engine.status('personal').records, 6);
  } finally {
    sqlite.close();
  }
});

test('CSV import isolates sample ledger on staging and rejects direct sample commit', async () => {
  const { transfer, sqlite } = makeEngine();
  try {
    const csvBytes = new TextEncoder().encode('Date,Description,Amount\n2026-11-01,Coffee,-4.50');
    const staged = await transfer.stageImport(csvBytes.buffer, { targetId: 'sample' });
    assert.equal(staged.switchesFromSample, true);
    assert.equal(staged.preview.targetId, 'personal');
    assert.throws(
      () => transfer.commitImport(staged.stageId, { mode: 'csv', targetId: 'sample' }),
      /personal ledger/,
    );
  } finally {
    sqlite.close();
  }
});

test('ledger enforces 200,000 record limit on save and staged CSV import', async () => {
  assert.equal(MAX_RECORDS, 200_000);
  const { engine, transfer, sqlite } = makeEngine();
  try {
    sqlite.prepare("UPDATE ledgers SET record_count = 199999 WHERE id = 'personal'").run();

    const atLimit = (await stageAndCommitCsv(transfer, 'personal', 'Date,Description,Amount\n2026-11-01,Coffee,-4.50')).result;
    assert.equal(atLimit.applied, 1);
    assert.equal(engine.status('personal').records, 200_000);

    await assert.rejects(
      () => stageAndCommitCsv(transfer, 'personal', 'Date,Description,Amount\n2026-11-02,Tea,-3.00'),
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
  } finally {
    sqlite.close();
  }
});

test('formatTransactionsCsv formats exact integer cents, escapes formula prefixes, and round-trips through parseBankCsv', () => {
  const entries = [
    { id: '1', date: '2026-11-01', description: '=SUM(A1:A2)', type: 'expense', category: 'Other', amountCents: 1999 },
    { id: '2', date: '2026-11-02', description: 'Team "Lunch" & Electricity', type: 'expense', category: 'Food & drink', amountCents: 4205 },
    { id: '3', date: '2026-11-03', description: 'Payroll Deposit', type: 'income', category: 'Salary', amountCents: 350000 },
  ];
  const csv = formatTransactionsCsv(entries);
  assert.equal(csv.startsWith('\ufeffID,Date,Description,Type,Category,Amount USD\r\n'), true);
  assert.equal(csv.includes('"\'=SUM(A1:A2)"'), true);
  assert.equal(csv.includes('"Team ""Lunch"" & Electricity"'), true);
  assert.equal(csv.includes('"19.99"'), true);
  assert.equal(csv.includes('"42.05"'), true);
  assert.equal(csv.includes('"3500.00"'), true);
  assert.equal(formatCentsDecimal(19), '0.19');
  assert.equal(formatCentsDecimal(-4205), '-42.05');

  const reparsed = parseBankCsv(csv);
  assert.equal(reparsed.skipped, 0);
  assert.equal(reparsed.entries[0].description, '=SUM(A1:A2)');
  assert.equal(reparsed.entries[1].description, 'Team "Lunch" & Electricity');
  assert.equal(reparsed.entries[1].amountCents, 4205);
  assert.equal(classifyDescription('Downtown Lunch Cafe', 'expense'), 'Food & drink');
  assert.equal(classifyDescription('City Electricity Co', 'expense'), 'Bills');
});

test('parseBankCsv handles zero/dash Debit cells and unquoted quotes mid-field', () => {
  const bankCsv = [
    'Date,Description,Debit,Credit',
    '2026-11-01,Rent,1500.00,0.00',
    '2026-11-01,Payroll,0.00,3000.00',
    '2026-11-02,Refund,-,45.00',
    '2026-11-03,Apple 14" MacBook,1999.00,',
    '2026-11-04,Coffee,5.50,',
  ].join('\n');

  const parsed = parseBankCsv(bankCsv);
  assert.equal(parsed.skipped, 0);
  assert.equal(parsed.entries.length, 5);
  assert.deepEqual(parsed.entries.map((e) => [e.description, e.type, e.amountCents]), [
    ['Rent', 'expense', 150000],
    ['Payroll', 'income', 300000],
    ['Refund', 'income', 4500],
    ['Apple 14" MacBook', 'expense', 199900],
    ['Coffee', 'expense', 550],
  ]);
});

test('staged CSV import works with custom past clock, refreshes preview on mid-batch partial failure, and retries without re-parsing', async () => {
  const { engine, transfer, db, sqlite } = createTestEngine({ now: () => Date.UTC(2025, 0, 1) });
  try {
    const res = (await stageAndCommitCsv(transfer, 'personal', 'Date,Description,Amount\n2024-12-01,Coffee,-5.00\n')).result;
    assert.equal(res.applied, 1);
    assert.equal(engine.summary('personal').spending, 500);

    // Mid-batch failure after batch 1 commits returns a structured partial result with refreshed preview counts
    const csvBytes = new TextEncoder().encode(
      'Date,Description,Amount\n2024-12-02,Tea,-3.00\n2024-12-03,Lunch,-12.00\n2024-12-04,Dinner,-25.00\nbad-date,Skip,-1.00\n',
    );
    const staged = await transfer.stageImport(csvBytes.buffer, { targetId: 'personal' });
    assert.equal(staged.preview.newRows, 3);
    assert.equal(staged.preview.alreadyImported, 0);
    assert.equal(staged.preview.skipped, 1);

    db.exec("CREATE TRIGGER fail_third_op BEFORE INSERT ON operations WHEN (SELECT COUNT(*) FROM operations WHERE ledger_id='personal') >= 2 BEGIN SELECT RAISE(ABORT,'quota exceeded'); END;");
    const partial = transfer.commitImport(staged.stageId, { mode: 'csv', batchSize: 1 });
    assert.equal(partial.status, 'partial');
    assert.equal(partial.applied, 1);
    assert.equal(partial.total, 3);
    assert.deepEqual(partial.partialImport, { applied: 1, total: 3 });
    assert.match(partial.error, /quota exceeded.*1 of 3/);
    assert.equal(partial.preview.totalRows, 3);
    assert.equal(partial.preview.newRows, 2);
    assert.equal(partial.preview.alreadyImported, 1);
    assert.equal(partial.preview.skipped, 1);

    // Drop trigger and retry using the SAME stageId (reuses retained deterministic ops without re-parsing CSV)
    db.exec('DROP TRIGGER fail_third_op;');
    const retry = transfer.commitImport(staged.stageId, { mode: 'csv', batchSize: 1 });
    assert.equal(retry.status, 'committed');
    assert.equal(retry.applied, 2);
    assert.equal(retry.alreadyImported, 1);
    assert.equal(retry.skipped, 1);
    assert.equal(engine.status('personal').visible, 4);
  } finally {
    sqlite.close();
  }
});

test('two devices importing overlapping bank CSVs merge backups cleanly and preserve manual HLC edits', async () => {
  let nowA = Date.UTC(2026, 10, 10, 9, 0, 0);
  const nowB = Date.UTC(2026, 11, 2, 15, 30, 0);
  const devA = createTestEngine({ now: () => nowA });
  const devB = createTestEngine({ now: () => nowB });
  try {
    const octCsv = [
      'Date,Description,Amount',
      '2026-10-15,Starbucks Coffee,-4.50',
      '2026-10-31,Direct Deposit Payroll,2500.00',
    ].join('\n');
    const overlappingCsv = [
      'Date,Description,Amount',
      '2026-10-01,Apartment Rent,-1200.00',
      '2026-10-15,Starbucks Coffee,-4.50',
      '2026-10-31,Direct Deposit Payroll,2500.00',
      '2026-11-02,Shell Gas,-40.00',
    ].join('\n');

    await stageAndCommitCsv(devA.transfer, 'personal', octCsv);
    await stageAndCommitCsv(devB.transfer, 'personal', overlappingCsv);

    // Device B manually edits the overlapping Starbucks Coffee transaction after CSV import
    const coffeeOnB = devB.engine.listTransactions('personal').find((e) => e.description === 'Starbucks Coffee');
    devB.engine.save('personal', { ...coffeeOnB, amountCents: 525 }, true);

    // Advance Device A's wall clock to merge day (Dec 2) and merge bidirectionally
    nowA = nowB + 1000;
    const mergeAintoB = devB.engine.mergeBackup('personal', devA.engine.exportBackup('personal'));
    assert.equal(mergeAintoB.duplicateOps, 2);
    assert.equal(mergeAintoB.applied, 0);

    const mergeBintoA = devA.engine.mergeBackup('personal', devB.engine.exportBackup('personal'));
    assert.equal(mergeBintoA.duplicateOps, 2);
    assert.equal(mergeBintoA.applied, 3); // Rent + Gas + manual Coffee edit

    const byId = (list) => [...list].sort((x, y) => x.id.localeCompare(y.id));
    assert.deepEqual(byId(devA.engine.listTransactions('personal')), byId(devB.engine.listTransactions('personal')));
    assert.equal(devA.engine.listTransactions('personal').find((e) => e.description === 'Starbucks Coffee').amountCents, 525);
  } finally {
    devA.close();
    devB.close();
  }
});

test('partial CSV commit preserves structured recovery envelope even if post-partial preview refresh fails', async () => {
  const { engine, transfer, db, close } = createTestEngine();
  try {
    const csvBytes = new TextEncoder().encode(
      'Date,Description,Amount\n2026-11-01,Tea,-3.00\n2026-11-02,Lunch,-12.00\n',
    );
    const staged = await transfer.stageImport(csvBytes.buffer, { targetId: 'personal' });
    db.exec("CREATE TRIGGER fail_second_op BEFORE INSERT ON operations WHEN (SELECT COUNT(*) FROM operations WHERE ledger_id='personal') >= 1 BEGIN SELECT RAISE(ABORT,'disk full'); END;");

    const origAll = engine.db.all.bind(engine.db);
    let failRefreshRead = false;
    engine.db.all = (sql, params) => {
      if (failRefreshRead && sql.includes('SELECT id FROM operations WHERE ledger_id=? AND id IN')) {
        throw new Error('storage read fault');
      }
      return origAll(sql, params);
    };

    const origRun = engine.db.run.bind(engine.db);
    let opInserts = 0;
    engine.db.run = (sql, params) => {
      if (sql.startsWith('INSERT INTO operations')) {
        opInserts += 1;
        if (opInserts === 2) failRefreshRead = true;
      }
      return origRun(sql, params);
    };

    const partial = transfer.commitImport(staged.stageId, { mode: 'csv', batchSize: 1 });
    assert.equal(partial.status, 'partial');
    assert.equal(partial.applied, 1);
    assert.equal(partial.total, 2);
    assert.deepEqual(partial.partialImport, { applied: 1, total: 2 });
    assert.match(partial.error, /disk full.*1 of 2/);
  } finally {
    close();
  }
});
