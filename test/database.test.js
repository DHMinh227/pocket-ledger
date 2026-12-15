import test from 'node:test';
import assert from 'node:assert/strict';
import { answerQuestion } from '../web/chat.js';
import { LedgerEngine } from '../web/db/engine.js';
import { createWorkerHandlers } from '../web/db/rpc.js';
import { LedgerTransfer } from '../web/db/transfer.js';
import { assembleBackupFromOperations, isDeleted, materialize, mergeOperation, validateBackupPayload } from '../web/data/protocol.js';
import { compressTextGzip, isBackupPack, isGzipBytes, isZipBytes } from '../web/data/crypto.js';
import sample from '../web/sample-transactions.json' with { type: 'json' };
import { createSpyEngine, createSqliteDb, createTestEngine } from './helpers/sqlite.js';

const make = (options = {}) => createTestEngine({ withChat: true, ...options });
const entry = { id: 'entry-1', amountCents: 4250, description: 'Groceries', date: '2026-11-27', type: 'expense', category: 'Food & drink' };
const opsOf = (eng, id = 'personal') => eng.exportBackup(id).operations.map((o) => o.operation);
const exchange = (from, to, id = 'personal') => {
  to.mergeBackup(id, from.exportBackup(id));
};

test('migration preserves personal/sample totals, is transactional and runs once', () => {
  const { engine } = make();
  assert.equal(engine.listTransactions('sample').length, 149);
  assert.equal(engine.summary('sample', '2026-11').spending, 166195);
  engine.save('personal', entry);
  const boot = engine.initialize({ sample: [], personal: [], mode: 'sample' });
  assert.equal(boot.initialized, true);
  assert.equal(boot.personalLedgerName, 'My ledger');
  assert.deepEqual(engine.listTransactions('personal'), [entry]);
  assert.equal(engine.answer('personal', 'How much did I spend today?', '', new Date(2026, 10, 27)).text, 'You spent $42.50 on Nov 27, 2026.');
});

test('saving an entry rolls back if its operation insertion fails', () => {
  const { engine, db } = make();
  db.exec("CREATE TRIGGER reject_queue BEFORE INSERT ON operations WHEN NEW.ledger_id='personal' BEGIN SELECT RAISE(ABORT,'disk full'); END;");
  assert.throws(() => engine.save('personal', entry), /disk full/);
  assert.deepEqual(engine.listTransactions('personal'), []);
  assert.equal(engine.status('personal').records, 0);
  assert.equal(engine.dataPanelSnapshot('personal').history.changes.length, 0);
});

test('LedgerEngine.#atomic recovers cleanly from BEGIN IMMEDIATE failures and preserves root SQLite error when ROLLBACK fails', () => {
  const { db, close } = createSqliteDb();
  const execCalls = [];
  let failBeginOnce = false;
  let failRollback = false;
  const wrappedDb = {
    exec(sql) {
      execCalls.push(sql);
      if (failBeginOnce && sql === 'BEGIN IMMEDIATE') {
        failBeginOnce = false;
        throw new Error('SQLITE_BUSY: database is locked');
      }
      if (failRollback && sql === 'ROLLBACK') {
        try { db.exec('ROLLBACK'); } catch {}
        throw new Error('cannot rollback - no transaction is active');
      }
      return db.exec(sql);
    },
    run: (sql, params) => db.run(sql, params),
    all: (sql, params) => db.all(sql, params),
  };

  try {
    const engine = new LedgerEngine(wrappedDb);
    engine.initialize({ sample: [], personal: [], mode: 'personal' });

    // 1) Transient BEGIN IMMEDIATE failure must not poison subsequent transactions or count/clock flushing
    execCalls.length = 0;
    failBeginOnce = true;
    assert.throws(() => engine.save('personal', entry), /SQLITE_BUSY/);

    execCalls.length = 0;
    engine.save('personal', entry);
    assert.deepEqual(execCalls, ['BEGIN IMMEDIATE', 'COMMIT']);
    assert.equal(engine.status('personal').records, 1);
    assert.equal(engine.status('personal').visible, 1);

    // 2) Secondary ROLLBACK failure (after SQLite auto-rollback) must preserve the root write error
    db.exec("CREATE TRIGGER fail_io BEFORE INSERT ON operations WHEN NEW.ledger_id='personal' BEGIN SELECT RAISE(ABORT,'SQLITE_FULL: database or disk is full'); END;");
    failRollback = true;
    assert.throws(() => engine.save('personal', { ...entry, id: 'entry-2' }), /SQLITE_FULL/);
    failRollback = false;
    db.exec('DROP TRIGGER fail_io;');
    try { db.exec('ROLLBACK'); } catch {}

    // Subsequent transaction still commits atomically
    execCalls.length = 0;
    engine.save('personal', { ...entry, id: 'entry-2' });
    assert.deepEqual(execCalls, ['BEGIN IMMEDIATE', 'COMMIT']);
    assert.equal(engine.status('personal').visible, 2);
  } finally {
    close();
  }
});

test('invalid old data leaves migration unmarked and no partial ledgers', () => {
  const { db } = createSqliteDb();
  const engine = new LedgerEngine(db);
  assert.throws(() => engine.initialize({ sample, personal: [entry, { ...entry, id: 'broken', amountCents: 1.1 }] }), /integer/);
  assert.deepEqual(engine.bootState(), { initialized: false });
  assert.equal(db.all('SELECT * FROM ledgers').length, 0);
});

test('two clients converge on independent fields, including duplicated and reordered operations', () => {
  const a = make().engine; const b = make().engine;
  a.save('personal', entry); exchange(a, b);
  a.save('personal', { ...entry, amountCents: 5000 }, true);
  b.save('personal', { ...entry, description: 'Weekly groceries' }, true);
  const all = [...opsOf(a), ...opsOf(b)];
  const reorderedWithDupes = assembleBackupFromOperations([...all, ...all].reverse(), { now: Date.now() });
  for (const engine of [a, b]) engine.mergeBackup('personal', reorderedWithDupes);
  const byId = (list) => [...list].sort((x, y) => x.id.localeCompare(y.id));
  assert.deepEqual(byId(a.listTransactions('personal')), byId(b.listTransactions('personal')));
  assert.equal(a.listTransactions('personal')[0].amountCents, 5000);
  assert.equal(a.listTransactions('personal')[0].description, 'Weekly groceries');
});

test('same-field conflicts retain both alternatives in history and use higher clock', () => {
  const a = make().engine; const b = make().engine;
  a.save('personal', entry); exchange(a, b);
  a.save('personal', { ...entry, amountCents: 100 }, true);
  b.save('personal', { ...entry, amountCents: 200 }, true);
  const allAsc = [...opsOf(a), ...opsOf(b)].sort((x, y) => x.clock < y.clock ? -1 : 1);
  a.mergeBackup('personal', assembleBackupFromOperations([...allAsc].reverse(), { now: Date.now() }));
  assert.equal(a.listTransactions('personal')[0].amountCents, allAsc.at(-1).fields.amountCents);
  assert.equal(a.dataPanelSnapshot('personal').history.changes.length, 3);
});

test('an open edit form changes only dirty fields when remote edits arrive', () => {
  const a = make().engine; const b = make().engine;
  a.save('personal', entry); exchange(a, b);
  const baseline = structuredClone(entry);
  b.save('personal', { ...entry, description: 'Remote description' }, true); exchange(b, a);
  a.save('personal', { ...baseline, amountCents: 5000 }, true, baseline);
  assert.equal(a.listTransactions('personal')[0].description, 'Remote description');
  assert.equal(a.listTransactions('personal')[0].amountCents, 5000);
});

test('delete wins edits; explicit restore clears observed deletions only, in any order', () => {
  const a = make().engine; const b = make().engine;
  a.save('personal', entry); const creation = opsOf(a).at(-1); exchange(a, b);
  a.remove('personal', entry.id); const deletion = opsOf(a).at(-1);
  b.save('personal', { ...entry, amountCents: 999 }, true); const edit = opsOf(b).at(-1);
  a.mergeBackup('personal', b.exportBackup('personal'));
  assert.equal(a.listTransactions('personal').length, 0);
  a.restore('personal', entry.id); const restore = opsOf(a).find((op) => op.kind === 'restore');
  let state;
  for (const op of [restore, edit, deletion, creation, deletion]) state = mergeOperation(state, op);
  assert.equal(isDeleted(state), false); assert.equal(materialize(state).amountCents, 999);
  b.remove('personal', entry.id); const concurrentDelete = opsOf(b).find((op) => op.kind === 'delete');
  state = mergeOperation(state, concurrentDelete); assert.equal(isDeleted(state), true);
});

test('backup and local checkpoints retain tombstones and operation history', () => {
  const { engine } = make(); engine.save('personal', entry); engine.remove('personal', entry.id);
  engine.checkpoint('personal');
  const saved = engine.exportCheckpoint('personal', engine.dataPanelSnapshot('personal').checkpoints[0].id);
  assert.equal(saved.operations.length, 2);
  const recovered = engine.importBackup(saved);
  assert.equal(engine.dataPanelSnapshot(recovered).history.deleted.length, 1);
  engine.restore(recovered, entry.id);
  assert.deepEqual(engine.listTransactions(recovered), [entry]);
  assert.equal(engine.dataPanelSnapshot('personal').history.deleted.length, 1);
  assert.throws(() => engine.importBackup({ ...saved, records: [] }), /history/);
});

test('prepareMerge and mergeBackup converge two offline devices bidirectionally', () => {
  let clockMs = Date.UTC(2026, 10, 27, 10, 0, 0);
  const a = make({ now: () => ++clockMs }).engine;
  const b = make({ now: () => ++clockMs }).engine;
  const shared = { ...entry, id: 'shared-1' };
  a.save('personal', shared);
  const initialPack = a.exportBackup('personal');
  assert.equal(b.mergeBackup('personal', initialPack).applied, 1);

  a.save('personal', { ...shared, amountCents: 5100 }, true);
  a.save('personal', { ...entry, id: 'only-a', description: 'Laptop coffee', amountCents: 550 });
  b.save('personal', { ...shared, description: 'Shared groceries' }, true);
  b.save('personal', { ...entry, id: 'only-b', description: 'Desktop lunch', amountCents: 1425 });

  const packFromA = a.exportBackup('personal');
  const planOnB = b.prepareMerge('personal', packFromA);
  assert.equal(planOnB.preview.newOps, 2);
  assert.equal(planOnB.preview.duplicateOps, 1);
  assert.equal(planOnB.preview.newRecords, 1);
  assert.equal(planOnB.preview.updatedRecords, 1);
  assert.equal(planOnB.preview.sharesHistory, true);

  const mergedOnB = planOnB.commit('personal');
  assert.equal(mergedOnB.applied, 2);
  assert.equal(mergedOnB.checkpointCreated, true);
  assert.equal(b.mergeBackup('personal', packFromA).applied, 0);

  const mergedOnA = a.mergeBackup('personal', b.exportBackup('personal'));
  assert.equal(mergedOnA.applied, 2);
  const byId = (list) => [...list].sort((x, y) => x.id.localeCompare(y.id));
  assert.deepEqual(byId(a.listTransactions('personal')), byId(b.listTransactions('personal')));
  const mergedShared = a.listTransactions('personal').find(({ id }) => id === 'shared-1');
  assert.equal(mergedShared.amountCents, 5100);
  assert.equal(mergedShared.description, 'Shared groceries');
});

test('mergeBackup resolves same-field conflicts by HLC and preserves delete-wins and restore', () => {
  let clockMs = Date.UTC(2026, 10, 27, 11, 0, 0);
  const a = make({ now: () => clockMs }).engine;
  const b = make({ now: () => clockMs }).engine;
  a.save('personal', entry);
  b.mergeBackup('personal', a.exportBackup('personal'));

  clockMs += 1000;
  a.save('personal', { ...entry, amountCents: 111 }, true);
  clockMs += 1000;
  b.save('personal', { ...entry, amountCents: 222 }, true);
  a.mergeBackup('personal', b.exportBackup('personal'));
  assert.equal(a.listTransactions('personal')[0].amountCents, 222);
  assert.equal(a.dataPanelSnapshot('personal').history.changes.length, 3);

  clockMs += 1000;
  b.remove('personal', entry.id);
  a.mergeBackup('personal', b.exportBackup('personal'));
  assert.equal(a.listTransactions('personal').length, 0);

  clockMs += 1000;
  a.restore('personal', entry.id);
  b.mergeBackup('personal', a.exportBackup('personal'));
  assert.equal(b.listTransactions('personal').length, 1);
  assert.equal(b.listTransactions('personal')[0].amountCents, 222);
});

test('mergeBackup rolls back atomically on reused operation ID and mid-merge write failure', () => {
  const { engine, db } = make();
  engine.save('personal', entry);
  const pack = engine.exportBackup('personal');
  const existingOp = pack.operations[0].operation;
  const tamperedPack = structuredClone(pack);
  tamperedPack.operations[0].operation = { ...existingOp, fields: { ...existingOp.fields, amountCents: 9999 } };
  tamperedPack.records[0].values.amountCents = 9999;
  assert.throws(() => engine.mergeBackup('personal', tamperedPack), /operation ID was reused/);
  assert.equal(engine.listTransactions('personal')[0].amountCents, 4250);

  const intraPackConflict = structuredClone(pack);
  intraPackConflict.operations.push({
    pending: 1,
    received_at: pack.operations[0].received_at,
    operation: { ...existingOp, fields: { ...existingOp.fields, amountCents: 7777 } },
  });
  assert.throws(() => engine.mergeBackup('personal', intraPackConflict), /operation ID was reused/);

  // Multi-op merge rolls back pre-merge checkpoint, counts, and operations together if 2nd op fails
  const peer = make().engine;
  peer.save('personal', { ...entry, id: 'peer-a', amountCents: 1100 });
  peer.save('personal', { ...entry, id: 'peer-b', amountCents: 2200 });
  const peerPack = peer.exportBackup('personal');
  const checkpointsBefore = engine.dataPanelSnapshot('personal').checkpoints.length;
  db.exec("CREATE TRIGGER fail_second_merge_op BEFORE INSERT ON operations WHEN (SELECT COUNT(*) FROM operations WHERE ledger_id='personal') >= 2 BEGIN SELECT RAISE(ABORT,'merge disk full'); END;");
  assert.throws(() => engine.mergeBackup('personal', peerPack), /merge disk full/);
  db.exec('DROP TRIGGER fail_second_merge_op;');
  assert.equal(engine.status('personal').records, 1);
  assert.equal(engine.status('personal').visible, 1);
  assert.equal(engine.dataPanelSnapshot('personal').checkpoints.length, checkpointsBefore);
});

test('mergeBackup isolates sample ledgers and flags unrelated histories', () => {
  const { engine } = make();
  engine.save('personal', entry);
  const personalPack = engine.exportBackup('personal');
  const samplePack = engine.exportBackup('sample');

  assert.throws(() => engine.prepareMerge('sample', personalPack), /personal ledger/);
  assert.throws(() => engine.mergeBackup('personal', samplePack), /Sample ledger/);

  const other = make().engine;
  other.save('personal', { ...entry, id: 'other-1', description: 'Unrelated' });
  const unrelatedPlan = engine.prepareMerge('personal', other.exportBackup('personal'));
  assert.equal(unrelatedPlan.preview.sharesHistory, false);
  assert.equal(unrelatedPlan.commit('personal').applied, 1);
  assert.equal(engine.listTransactions('personal').length, 2);

  // prepareBackupImport surfaces mergeError for sample backups while allowing commitSeparate without re-reading payload.records
  const samplePlan = engine.prepareBackupImport('personal', samplePack);
  assert.equal(samplePlan.preview, null);
  assert.match(samplePlan.mergeError, /Sample ledger/);
  assert.throws(() => samplePlan.commitMerge('personal'), /Sample ledger/);
  const recFromSample = samplePlan.commitSeparate();
  assert.equal(engine.listTransactions(recFromSample).length, 149);

  // prepareBackupImport discards raw backup payload after validation and supports opSeq fallback cleanly
  const third = make().engine;
  third.save('personal', { ...entry, id: 'third-1', description: 'Third PC', amountCents: 777 });
  const rawBackup = third.exportBackup('personal');
  const backupPlan = engine.prepareBackupImport('personal', rawBackup);
  rawBackup.records.length = 0; // mutating caller's raw backup after staging has zero effect on commit
  engine.save('personal', { ...entry, id: 'intervening-local', amountCents: 300 });
  assert.equal(backupPlan.commitMerge('personal').applied, 1);
  assert.equal(engine.listTransactions('personal').some((tx) => tx.id === 'third-1'), true);
});

test('mergeBackup creates a pre-merge checkpoint even on the same day and importBackup tolerates key order', () => {
  let nowMs = Date.UTC(2026, 10, 27, 12, 0, 0);
  const { engine } = make({ now: () => nowMs });
  engine.save('personal', entry);
  assert.equal(engine.checkpoint('personal'), true);
  assert.equal(engine.checkpoint('personal'), false);
  assert.equal(engine.dataPanelSnapshot('personal').checkpoints.length, 1);

  for (let i = 0; i < 6; i += 1) {
    nowMs += 1000;
    const other = make({ now: () => nowMs }).engine;
    other.save('personal', { ...entry, id: `extra-${i}`, description: `Extra ${i}` });
    engine.mergeBackup('personal', other.exportBackup('personal'));
  }
  assert.equal(engine.dataPanelSnapshot('personal').checkpoints.length, 5);

  const reordered = engine.exportBackup('personal');
  reordered.records = reordered.records.map((record) => ({
    ...record,
    values: {
      classification: { category: record.values.classification.category, type: record.values.classification.type },
      description: record.values.description,
      date: record.values.date,
      amountCents: record.values.amountCents,
    },
  }));
  const recoveredId = engine.importBackup(reordered);
  assert.equal(engine.listTransactions(recoveredId).length, 7);
});

const makeSpy = (options = {}) => createSpyEngine({ withChat: true, ...options });

test('C1: same-day repeat checkpoint short-circuits without scanning records or operations', () => {
  let clockMs = Date.UTC(2026, 11, 9, 10, 0, 0);
  const { engine, queries } = makeSpy({ now: () => ++clockMs });
  engine.save('personal', entry);
  assert.equal(engine.checkpoint('personal'), true);

  queries.length = 0;
  assert.equal(engine.checkpoint('personal'), false);
  assert.equal(queries.some((sql) => /\bFROM\s+(records|operations)\b/i.test(sql)), false);

  assert.equal(engine.checkpoint('personal', true), true);
  const rows = engine.dataPanelSnapshot('personal').checkpoints;
  assert.equal(rows.length, 2);
  const exported = engine.exportCheckpoint('personal', rows[0].id);
  assert.equal(exported.exportedAt, rows[0].created_at);
  assert.throws(() => engine.checkpoint('missing'), /Ledger not found/);
});

test('C2 & C3: status counts via SQL without parsing state JSON, and mutations return id only', () => {
  const { engine, queries } = makeSpy();
  const saved = engine.save('personal', entry);
  assert.deepEqual(saved, { id: entry.id });
  assert.equal(queries.some((sql) => sql.includes('SELECT state FROM records WHERE ledger_id=? ORDER BY rowid')), false);

  const removed = engine.remove('personal', entry.id);
  assert.deepEqual(removed, { id: entry.id });
  const restored = engine.restore('personal', entry.id);
  assert.deepEqual(restored, { id: entry.id });
  assert.equal(queries.some((sql) => sql.includes('SELECT state FROM records WHERE ledger_id=? ORDER BY rowid')), false);

  engine.remove('personal', entry.id);
  queries.length = 0;
  const status = engine.status('personal');
  assert.equal(status.records, 1);
  assert.equal(queries.some((sql) => sql.includes('SELECT state FROM records')), false);
});

test('C4: invalid chat queries fail fast before reading records', () => {
  const { engine, queries } = makeSpy();
  engine.save('personal', entry);
  queries.length = 0;

  assert.match(engine.answer('personal', 'What is the weather?', '', new Date(2026, 10, 27)).text, /couldn’t read/);
  assert.match(engine.answer('personal', 'Spending on February 29, 2026', '', new Date(2026, 10, 27)).text, /isn’t on the calendar/);
  assert.equal(queries.some((sql) => /\bFROM\s+records\b/i.test(sql)), false);
  assert.throws(() => engine.answer('missing', 'How much did I spend?', '', new Date(2026, 10, 27)), /Ledger not found/);
});

test('C6: dataPanelSnapshot history returns live currentAmounts map and omits deleted records', () => {
  const { engine } = makeSpy();
  engine.save('personal', entry);
  engine.save('personal', { ...entry, amountCents: 6100 }, true);
  let hist = engine.dataPanelSnapshot('personal').history;
  assert.equal(hist.currentAmounts[entry.id], 6100);

  engine.remove('personal', entry.id);
  hist = engine.dataPanelSnapshot('personal').history;
  assert.equal(hist.currentAmounts[entry.id], undefined);
});

test('C7: mergeOperation does not mutate inputs and sorts out-of-order deletes and restores', () => {
  const base = {
    id: 'rec-1',
    values: { classification: { type: 'expense', category: 'Food & drink' }, amountCents: 1000 },
    versions: {
      classification: '001700000000000:000000:00000000-0000-4000-8000-000000000001',
      amountCents: '001700000000000:000000:00000000-0000-4000-8000-000000000001',
    },
    deletes: ['del-z'],
    restored: ['res-z'],
  };
  const op = {
    protocol: 1,
    id: 'del-a',
    ledgerId: 'main',
    deviceId: '00000000-0000-4000-8000-000000000001',
    recordId: 'rec-1',
    clock: '001700000001000:000000:00000000-0000-4000-8000-000000000001',
    kind: 'restore',
    fields: { classification: { type: 'expense', category: 'Bills' } },
    restores: ['res-a'],
  };
  const next = mergeOperation(base, op);
  next.values.classification.category = 'Shopping';
  next.deletes.push('del-mut');
  next.restored.push('res-mut');

  assert.equal(base.values.classification.category, 'Food & drink');
  assert.equal(op.fields.classification.category, 'Bills');
  assert.deepEqual(base.deletes, ['del-z']);
  assert.deepEqual(base.restored, ['res-z']);

  const delOp = { ...op, kind: 'delete', id: 'del-a', fields: {}, restores: [] };
  const afterDelete = mergeOperation(base, delOp);
  assert.deepEqual(afterDelete.deletes, ['del-a', 'del-z']);
  const afterRestore = mergeOperation(afterDelete, { ...op, fields: {}, restores: ['res-a'] });
  assert.deepEqual(afterRestore.restored, ['res-a', 'res-z']);
});

test('C8: schema v3 migrates v2 records, backfills counts, creates partial indexes, and rolls back counts cleanly', () => {
  const { db } = createSqliteDb();
  db.exec(`
    CREATE TABLE migrations(version INTEGER PRIMARY KEY);
    CREATE TABLE metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE ledgers(id TEXT PRIMARY KEY, name TEXT NOT NULL, owner TEXT, cursor TEXT NOT NULL DEFAULT '0', last_sync TEXT, ready INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE records(ledger_id TEXT NOT NULL REFERENCES ledgers(id), id TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(ledger_id,id));
    CREATE TABLE operations(ledger_id TEXT NOT NULL REFERENCES ledgers(id), id TEXT NOT NULL, body TEXT NOT NULL, pending INTEGER NOT NULL, received_at TEXT NOT NULL, PRIMARY KEY(ledger_id,id));
    CREATE TABLE checkpoints(id TEXT PRIMARY KEY, ledger_id TEXT NOT NULL, created_at TEXT NOT NULL, body TEXT NOT NULL);
    INSERT INTO migrations VALUES(1),(2);
    INSERT INTO ledgers(id,name) VALUES('personal','My ledger');
  `);
  const liveState = {
    id: 'r-live',
    values: { amountCents: 1500, date: '2026-11-10', description: 'Lunch', classification: { type: 'expense', category: 'Food & drink' } },
    versions: { amountCents: 'c1', date: 'c1', description: 'c1', classification: 'c1' },
    deletes: [],
    restored: [],
  };
  const deletedState = {
    id: 'r-del',
    values: { amountCents: 2000, date: '2026-11-11', description: 'Deleted', classification: { type: 'expense', category: 'Bills' } },
    versions: { amountCents: 'c2', date: 'c2', description: 'c2', classification: 'c2' },
    deletes: ['op-del'],
    restored: [],
  };
  const partialState = {
    id: 'r-partial',
    values: { amountCents: 900 },
    versions: { amountCents: 'c3' },
    deletes: [],
    restored: [],
  };
  db.run('INSERT INTO records VALUES(?,?,?)', ['personal', 'r-live', JSON.stringify(liveState)]);
  db.run('INSERT INTO records VALUES(?,?,?)', ['personal', 'r-del', JSON.stringify(deletedState)]);
  db.run('INSERT INTO records VALUES(?,?,?)', ['personal', 'r-partial', JSON.stringify(partialState)]);

  const engine = new LedgerEngine(db);
  assert.deepEqual(db.all('SELECT version FROM migrations ORDER BY version').map((r) => r.version), [1, 2, 3]);
  const status = engine.status('personal');
  assert.equal(status.records, 3);
  assert.equal(status.visible, 1);
  assert.deepEqual(engine.listTransactions('personal').map((e) => e.id), ['r-live']);
  assert.equal(engine.dataPanelSnapshot('personal').history.deleted.length, 1);

  const indexNames = new Set(db.all("SELECT name FROM sqlite_master WHERE type='index'").map((r) => r.name));
  for (const name of ['records_visible_date_order', 'records_visible_type_date', 'records_visible_summary', 'records_deleted', 'operations_ledger_order']) {
    assert.ok(indexNames.has(name), `missing index ${name}`);
  }
  assert.equal(indexNames.has('pending_operations'), false);

  const clockBeforeRollback = db.all("SELECT value FROM metadata WHERE key='clock'")[0]?.value;
  db.exec("CREATE TRIGGER reject_queue_v3 BEFORE INSERT ON operations WHEN NEW.ledger_id='personal' BEGIN SELECT RAISE(ABORT,'disk full'); END;");
  assert.throws(() => engine.save('personal', entry), /disk full/);
  assert.equal(engine.status('personal').records, 3);
  assert.equal(engine.status('personal').visible, 1);
  assert.equal(db.all("SELECT value FROM metadata WHERE key='clock'")[0]?.value, clockBeforeRollback);
});

test('C9: SQL summary, keyset pagination, year 9999 bounds, workspaceSnapshot months/latestDate, and answer parity', () => {
  let clockMs = Date.UTC(2026, 10, 1, 12, 0, 0);
  const seed = [
    { id: 'e-1', date: '2026-11-10', description: 'First same day', type: 'expense', category: 'Food & drink', amountCents: 1100 },
    { id: 'e-2', date: '2026-11-10', description: 'Second same day', type: 'expense', category: 'Bills', amountCents: 1100 },
    { id: 'e-3', date: '2026-11-15', description: 'Salary', type: 'income', category: 'Salary', amountCents: 50000 },
    { id: 'e-4', date: '2026-10-05', description: 'Oct expense', type: 'expense', category: 'Transport', amountCents: 800 },
    { id: 'e-5', date: '9999-12-31', description: 'Far future', type: 'expense', category: 'Other', amountCents: 333 },
    { id: 'e-6', date: '0001-01-01', description: 'Earliest', type: 'expense', category: 'Other', amountCents: 111 },
  ];
  const { engine, sqlite } = makeSpy({
    now: () => ++clockMs,
    initialize: false,
  });
  engine.initialize({ sample: [], personal: seed, mode: 'personal' });
  engine.remove('personal', 'e-4');
  engine.restore('personal', 'e-4');

  // Keyset pagination across all entries (pageSize=2) with zero skips/duplicates across same-date tie
  const pagedIds = [];
  let cursor = null;
  let totalFromFirst;
  while (true) {
    const page = engine.listTransactionsPage('personal', { limit: 2, cursor });
    if (cursor === null) totalFromFirst = page.total;
    pagedIds.push(...page.rows.map((r) => r.id));
    if (!page.hasMore) break;
    cursor = page.nextCursor;
  }
  assert.equal(totalFromFirst, 6);
  assert.deepEqual(pagedIds, ['e-5', 'e-3', 'e-2', 'e-1', 'e-4', 'e-6']);

  // Year 9999 inclusive boundary
  assert.equal(engine.summary('personal', '9999').spending, 333);
  assert.equal(engine.summary('personal', '9999-12').spending, 333);
  assert.equal(engine.summary('personal', '9999-12-31').spending, 333);

  // workspaceSnapshot recordedMonths & latestExpenseDate (chronological order, not insertion rowid order)
  const snapBefore = engine.workspaceSnapshot('personal', { period: '2026-11', currentMonth: '2026-11' });
  assert.deepEqual(snapBefore.recordedMonths, ['9999-12', '2026-11', '2026-10', '0001-01']);
  engine.save('personal', { ...entry, id: 'e-earlier', date: '2026-11-02' });
  const snapWithEarlier = engine.workspaceSnapshot('personal', { period: '2026-11', currentMonth: '2026-11' });
  assert.equal(snapWithEarlier.latestExpenseDate, '2026-11-10');
  const latestPlan = sqlite.prepare(
    "EXPLAIN QUERY PLAN SELECT date FROM records WHERE ledger_id=? AND deleted=0 AND complete=1 AND type='expense' AND date >= ? AND date <= ? ORDER BY date DESC, rowid DESC LIMIT 1",
  ).all('personal', '2026-11-01', '2026-11-31');
  assert.equal(latestPlan.some((p) => /TEMP B-TREE FOR ORDER BY/i.test(p.detail)), false);
  engine.remove('personal', 'e-earlier');

  // Verify EXPLAIN QUERY PLAN avoids temp sort on keyset pagination
  const plan = sqlite.prepare(
    'EXPLAIN QUERY PLAN SELECT rowid, id, date, description, type, category, amount_cents FROM records WHERE ledger_id=? AND deleted=0 AND complete=1 AND date >= ? AND date <= ? ORDER BY date DESC, rowid DESC LIMIT 10',
  ).all('personal', '2026-11-01', '2026-11-31');
  assert.equal(plan.some((p) => /TEMP B-TREE FOR ORDER BY/i.test(p.detail)), false);

  // answer parity across all 4 intents + listAnswerMatches
  const today = new Date(2026, 10, 20, 12);
  for (const question of [
    'How much did I spend on food in November 2026?',
    'How much did I save in November 2026?',
    'What did I spend the most on in November 2026?',
    'Compare November 2026 to October 2026',
    'Compare January 2020 to February 2020',
    'How much did I spend in 2020?',
    'How much did I save in 2020?',
    'What did I spend the most on in 2020?',
    'What is the weather?',
  ]) {
    const mem = answerQuestion(question, seed, '2026-11', today);
    const sqlAns = engine.answer('personal', question, '2026-11', today);
    assert.equal(sqlAns.text, mem.text);
    assert.equal(sqlAns.detail, mem.detail);
  }
  const emptyCmp = engine.answer('personal', 'Compare January 2020 to February 2020', '2026-11', today);
  assert.equal(emptyCmp.matchCount, 0);
  assert.deepEqual(emptyCmp.groups, []);

  const cmp = engine.answer('personal', 'Compare November 2026 to October 2026', '2026-11', today);
  assert.equal(cmp.matchCount, 3);
  const novMatches = engine.listAnswerMatches('personal', cmp.query, { groupIndex: 0, limit: 10 });
  assert.deepEqual(novMatches.rows.map((r) => r.id), ['e-2', 'e-1']);
  assert.equal(novMatches.opSeq, cmp.answeredAtOpRowid);

  engine.save('personal', { ...entry, id: 'e-after', date: '2026-11-12' });
  const afterMatches = engine.listAnswerMatches('personal', cmp.query, { groupIndex: 0, limit: 10 });
  assert.ok(afterMatches.opSeq > cmp.answeredAtOpRowid);
});

test('C12: watermark checkpoints reconstruct exact point-in-time state, skip unchanged days, and support legacy full backups', () => {
  let clockMs = Date.UTC(2026, 10, 1, 9, 0, 0);
  const { engine, sqlite } = makeSpy({ now: () => ++clockMs });

  engine.save('personal', { ...entry, id: 'w-1', amountCents: 1000 });
  engine.save('personal', { ...entry, id: 'w-2', amountCents: 2000 });
  engine.save('personal', { ...entry, id: 'w-3', amountCents: 3000 });
  assert.equal(engine.checkpoint('personal'), true);
  const cpRow = sqlite.prepare('SELECT id, body FROM checkpoints WHERE ledger_id=? ORDER BY rowid DESC LIMIT 1').get('personal');
  assert.ok(cpRow.body.length < 500);
  const cpParsed = JSON.parse(cpRow.body);
  assert.equal('pendingMode' in cpParsed, false);
  assert.deepEqual(cpParsed.ledger, { id: 'personal', name: 'My ledger' });

  // Mutate after cpRow: edit w-1 and add w-4
  engine.save('personal', { ...entry, id: 'w-1', amountCents: 1500 }, true);
  engine.save('personal', { ...entry, id: 'w-4', amountCents: 4000 });

  // Point-in-time reconstruction of cpRow must have ONLY w-1..w-3 with original amounts
  const exported = engine.exportCheckpoint('personal', cpRow.id);
  assert.equal(exported.records.length, 3);
  assert.equal(exported.operations.length, 3);
  const recoveredId = engine.importBackup(exported);
  const recovered = engine.listTransactions(recoveredId);
  assert.deepEqual(recovered.map((e) => [e.id, e.amountCents]), [['w-1', 1000], ['w-2', 2000], ['w-3', 3000]]);

  // Same-day repeat skips, next-day with new ops succeeds, and next-day with zero changes skips
  clockMs += 86400_000;
  assert.equal(engine.checkpoint('personal'), true);
  clockMs += 86400_000;
  assert.equal(engine.checkpoint('personal'), false);
  assert.equal(engine.checkpoint('personal', true), true);

  // Legacy full-JSON checkpoint compatibility
  const fullLegacy = engine.exportBackup('personal');
  sqlite.prepare('INSERT INTO checkpoints VALUES(?,?,?,?)').run('legacy-cp', 'personal', '2026-12-01T00:00:00.000Z', JSON.stringify(fullLegacy));
  assert.deepEqual(engine.exportCheckpoint('personal', 'legacy-cp'), JSON.parse(JSON.stringify(fullLegacy)));

  // Legacy sync-era watermark checkpoint compatibility (with pendingMode / owner / cursor fields)
  const syncEraWatermark = {
    format: 'pocket-ledger-watermark',
    version: 1,
    exportedAt: '2026-10-01T09:00:00.000Z',
    ledger: { id: 'personal', name: 'My ledger', owner: 'old-owner', cursor: '42', last_sync: '2026-10-01', ready: 1 },
    maxOpRowid: cpParsed.maxOpRowid,
    pendingMode: 'list',
    pendingIds: ['ignored-op'],
  };
  sqlite.prepare('INSERT INTO checkpoints VALUES(?,?,?,?)').run('sync-era-cp', 'personal', '2026-10-01T09:00:00.000Z', JSON.stringify(syncEraWatermark));
  const legacyWatermarkExport = engine.exportCheckpoint('personal', 'sync-era-cp');
  assert.equal(legacyWatermarkExport.records.length, 3);
  assert.deepEqual(legacyWatermarkExport.ledger, { id: 'personal', name: 'My ledger' });
  assert.equal('pending' in legacyWatermarkExport.operations[0], false);
});

test('C13: stageImport probes only incoming IDs in 500-item chunks without full-table scans', async () => {
  let clockMs = Date.UTC(2026, 10, 5, 9, 0, 0);
  const localSeed = Array.from({ length: 200 }, (_, i) => ({ ...entry, id: `loc-${i}`, amountCents: 500 + i }));
  const remoteSeed = Array.from({ length: 600 }, (_, i) => ({ ...entry, id: `rem-${i}`, amountCents: 1000 + i }));

  const local = makeSpy({ now: () => ++clockMs, initialize: false });
  local.engine.initialize({ sample: [], personal: localSeed, mode: 'personal' });
  const remote = make({ now: () => ++clockMs, initialize: false });
  remote.engine.initialize({ sample: [], personal: remoteSeed, mode: 'personal' });

  const packed = await remote.transfer.exportFile('personal', { kind: 'backup', format: 'pledger', password: 'shared-passphrase-12' });

  local.queries.length = 0;
  const staged = await local.transfer.stageImport(packed.bytes.buffer, { passphrase: 'shared-passphrase-12', targetId: 'personal' });
  assert.equal(staged.preview.newOps, 600);
  assert.equal(staged.preview.localOps, 200);
  assert.equal(local.queries.some((sql) => /^SELECT id, body FROM operations WHERE ledger_id=\?$/i.test(sql.trim())), false);
  assert.equal(local.queries.some((sql) => /^SELECT id FROM records WHERE ledger_id=\?$/i.test(sql.trim())), false);
  assert.equal(local.queries.filter((sql) => sql.includes('id IN (')).length >= 4, true);

  const applied = local.transfer.commitImport(staged.stageId, { mode: 'merge', targetId: 'personal' });
  assert.equal(applied.applied, 600);
  assert.equal(local.engine.status('personal').visible, 800);
});

test('C17: synchronous LedgerEngine pairs with worker lazy chat loading, locked staging, and integrity checks', async () => {
  const { db } = createSqliteDb();
  let loads = 0;
  let shouldFail = true;
  const core = new LedgerEngine(db);
  const coreTransfer = new LedgerTransfer(core);
  const handlers = createWorkerHandlers(core, {
    transfer: coreTransfer,
    loadChat: async () => {
      loads += 1;
      if (shouldFail) throw new Error('chat load failed');
      return import('../web/chat.js');
    },
  });

  core.initialize({ sample, personal: [], mode: 'personal' });
  core.save('personal', entry);
  assert.equal(core.summary('personal').spending, 4250);
  assert.equal(core.listTransactionsPage('personal', { limit: 10 }).total, 1);

  assert.throws(() => core.answer('personal', 'How much did I spend all time?', '', new Date(2026, 10, 27)), /Chat engine is not loaded/);

  await assert.rejects(() => handlers.preloadChat(), /chat load failed/);
  shouldFail = false;
  await Promise.all([handlers.preloadChat(), handlers.preloadChat()]);
  assert.equal(loads, 2);

  const ans = await handlers.answer('personal', 'How much did I spend all time?', '', new Date(2026, 10, 27));
  assert.equal(ans.text, 'You spent $42.50 across all dates.');
  assert.equal(ans.matchCount, 1);

  const check = core.integrityCheck();
  assert.equal(check.ok, true);
  assert.ok(Number.isInteger(check.pages) && check.pages > 0);
  assert.equal(db.all("SELECT value FROM metadata WHERE key='last-integrity-check'")[0]?.value, String(check.checkedAt));

  // checkIntegrityOnOpen runs on open and rejects corrupt quick_check responses before migrating
  const fakeBadDb = {
    exec() {},
    run() {},
    all(sql) {
      if (sql === 'PRAGMA page_count') return [{ page_count: 10 }];
      if (sql.includes("name='metadata'")) return [];
      if (sql === 'PRAGMA quick_check(1)') return [{ quick_check: 'row 1 missing from index' }];
      return [];
    },
  };
  assert.throws(() => new LedgerEngine(fakeBadDb, { checkIntegrityOnOpen: true }), /needs recovery/);

  // Staged pack import from sample auto-targets personal, retry wrong passphrase, clear, and opSeq-fallback merge
  const peer = make();
  peer.engine.save('personal', { ...entry, id: 'peer-1', amountCents: 1200 });
  const exported = await peer.transfer.exportFile('personal', { kind: 'backup', format: 'pledger', password: 'test-passphrase-12' });

  const locked = await coreTransfer.stageImport(exported.bytes.buffer.slice(0), { targetId: 'sample' });
  assert.equal(locked.status, 'locked');
  assert.equal(locked.container, 'pledger');
  await assert.rejects(() => coreTransfer.unlockImport(locked.stageId, 'wrong-passphrase'), /Wrong passphrase/);
  const stagedForSample = await coreTransfer.unlockImport(locked.stageId, 'test-passphrase-12');
  assert.equal(stagedForSample.switchesFromSample, true);
  assert.equal(stagedForSample.preview.targetId, 'personal');

  const separateRes = coreTransfer.commitImport(stagedForSample.stageId, { mode: 'separate' });
  assert.equal(core.listTransactions(separateRes.recoveredId).length, 1);
  assert.throws(() => coreTransfer.commitImport(stagedForSample.stageId, { mode: 'separate' }), /Open the file again/);

  const stagedForMerge = await coreTransfer.stageImport(exported.bytes.buffer.slice(0), { passphrase: 'test-passphrase-12', targetId: 'personal' });
  assert.equal(stagedForMerge.preview.newOps, 1);
  core.save('personal', { ...entry, id: 'intervening', amountCents: 900 });
  const merged = coreTransfer.commitImport(stagedForMerge.stageId, { mode: 'merge', targetId: 'personal' });
  assert.equal(merged.applied, 1);
  assert.equal(core.listTransactions('personal').length, 3);

  const stagedToClear = await coreTransfer.stageImport(exported.bytes.buffer.slice(0), { passphrase: 'test-passphrase-12', targetId: 'personal' });
  assert.equal(coreTransfer.clearImport(stagedToClear.stageId), true);
  assert.throws(() => coreTransfer.commitImport(stagedToClear.stageId, { mode: 'merge', targetId: 'personal' }), /Open the file again/);
});

test('unified 3-format backup, checkpoint, and CSV export/staging/import and recovered ledger deletion', async () => {
  const source = make();
  source.engine.save('personal', { ...entry, id: 'u-1', date: '2026-11-12', description: 'Coffee', amountCents: 450 });
  source.engine.save('personal', { ...entry, id: 'u-2', date: '2026-11-13', description: 'Salary', type: 'income', category: 'Salary', amountCents: 200000 });
  source.engine.checkpoint('personal', true);
  const cpId = source.engine.dataPanelSnapshot('personal').checkpoints[0].id;

  // 1) All 3 backup formats (+ legacy json.gz) through single exportFile command
  const zipBackup = await source.transfer.exportFile('personal', { kind: 'backup' });
  assert.equal(zipBackup.format, 'zip');
  assert.equal(zipBackup.encrypted, false);
  assert.equal(isZipBytes(zipBackup.bytes), true);
  assert.match(zipBackup.filename, /\.zip$/);
  assert.match(zipBackup.notice, /Backup \.zip downloaded/);

  const zipEncBackup = await source.transfer.exportFile('personal', { kind: 'backup', format: 'zip-encrypted', password: 'strong-passphrase-12' });
  assert.equal(zipEncBackup.format, 'zip-encrypted');
  assert.equal(zipEncBackup.encrypted, true);
  assert.equal(isZipBytes(zipEncBackup.bytes), true);

  const encBackup = await source.transfer.exportFile('personal', { kind: 'backup', format: 'pledger', password: 'strong-passphrase-12' });
  assert.equal(encBackup.format, 'pledger');
  assert.equal(encBackup.encrypted, true);
  assert.equal(isBackupPack(encBackup.bytes), true);

  const gzBackup = await source.transfer.exportFile('personal', { kind: 'backup', format: 'json.gz' });
  assert.equal(gzBackup.format, 'json.gz');
  assert.equal(isGzipBytes(gzBackup.bytes), true);

  const cpGz = await source.transfer.exportFile('personal', { kind: 'checkpoint', checkpointId: cpId });
  assert.equal(isGzipBytes(cpGz.bytes), true);
  assert.match(cpGz.filename, /checkpoint-.*\.json\.gz$/);

  // 2) CSV formats: plain, zip, zip-encrypted, csv.pledger, csv.gz
  const csvPlain = await source.transfer.exportFile('personal', { kind: 'csv' });
  assert.equal(csvPlain.format, 'csv');
  const csvZip = await source.transfer.exportFile('personal', { kind: 'csv', format: 'zip' });
  assert.equal(csvZip.format, 'zip');
  assert.equal(isZipBytes(csvZip.bytes), true);
  const csvZipEnc = await source.transfer.exportFile('personal', { kind: 'csv', format: 'zip-encrypted', password: 'strong-passphrase-12' });
  assert.equal(csvZipEnc.format, 'zip-encrypted');
  assert.equal(isZipBytes(csvZipEnc.bytes), true);
  const csvEnc = await source.transfer.exportFile('personal', { kind: 'csv', format: 'pledger', password: 'strong-passphrase-12' });
  assert.equal(csvEnc.format, 'csv.pledger');
  assert.equal(isBackupPack(csvEnc.bytes), true);
  const csvGz = await source.transfer.exportFile('personal', { kind: 'csv', format: 'csv.gz' });
  assert.equal(csvGz.format, 'csv.gz');
  assert.equal(isGzipBytes(csvGz.bytes), true);

  // Merge standard .zip and password .zip backups into target ledger
  const target = make();
  const stagedZip = await target.transfer.stageImport(zipBackup.bytes.buffer.slice(0), { targetId: 'personal' });
  assert.equal(stagedZip.kind, 'backup');
  assert.equal(stagedZip.container, 'zip');
  assert.equal(stagedZip.preview.newOps, 2);
  assert.equal(target.transfer.commitImport(stagedZip.stageId, { mode: 'merge', targetId: 'personal' }).applied, 2);
  assert.equal(target.engine.status('personal').visible, 2);

  const lockedZip = await target.transfer.stageImport(zipEncBackup.bytes.buffer.slice(0), { targetId: 'personal' });
  assert.equal(lockedZip.status, 'locked');
  assert.equal(lockedZip.container, 'zip');
  await assert.rejects(() => target.transfer.unlockImport(lockedZip.stageId, 'wrong-passphrase'), /Wrong passphrase or damaged zip archive/);
  const unlockedZip = await target.transfer.unlockImport(lockedZip.stageId, 'strong-passphrase-12');
  assert.equal(unlockedZip.preview.duplicateOps, 2);
  target.transfer.clearImport(unlockedZip.stageId);

  // Raw JSON staging + separate recovered ledger + delete recovered ledger
  const rawJsonBytes = new TextEncoder().encode(JSON.stringify(source.engine.exportBackup('personal')));
  const stagedRaw = await target.transfer.stageImport(rawJsonBytes.buffer, { targetId: 'personal' });
  assert.equal(stagedRaw.preview.duplicateOps, 2);
  const { recoveredId } = target.transfer.commitImport(stagedRaw.stageId, { mode: 'separate' });
  assert.match(recoveredId, /^recovery:/);
  target.engine.selectPersonal(recoveredId);
  assert.equal(target.engine.bootState().personalId, recoveredId);
  assert.equal(target.engine.bootState().personalLedgerName, 'Recovered ledger');

  assert.throws(() => target.engine.deleteLedger('personal'), /Only recovered ledgers/);
  assert.throws(() => target.engine.deleteLedger('sample'), /Only recovered ledgers/);
  const del = target.engine.deleteLedger(recoveredId);
  assert.equal(del.deletedId, recoveredId);
  assert.equal(del.activePersonal, 'personal');
  assert.equal(del.activePersonalName, 'My ledger');
  assert.equal(target.engine.bootState().personalId, 'personal');
  assert.equal(target.engine.dataPanelSnapshot('personal').ledgers.some((l) => l.id === recoveredId), false);

  // Unified CSV staging & import across plain, .zip, password .zip, .csv.pledger, and .csv.gz
  for (const [buf, pass] of [
    [csvPlain.bytes.buffer.slice(0), ''],
    [csvZip.bytes.buffer.slice(0), ''],
    [csvZipEnc.bytes.buffer.slice(0), 'strong-passphrase-12'],
    [csvEnc.bytes.buffer.slice(0), 'strong-passphrase-12'],
    [csvGz.bytes.buffer.slice(0), ''],
  ]) {
    const csvCtx = make();
    let s = await csvCtx.transfer.stageImport(buf, { targetId: 'sample' });
    if (s.status === 'locked') s = await csvCtx.transfer.unlockImport(s.stageId, pass);
    assert.equal(s.kind, 'csv');
    assert.equal(s.switchesFromSample, true);
    assert.equal(s.preview.targetId, 'personal');
    assert.equal(s.preview.totalRows, 2);
    assert.equal(s.preview.newRows, 2);
    const res = csvCtx.transfer.commitImport(s.stageId, { mode: 'csv', targetId: s.preview.targetId });
    assert.equal(res.applied, 2);
    assert.equal(csvCtx.engine.summary('personal').spending, 450);
    // Sample ledger remains completely untouched
    assert.equal(csvCtx.engine.listTransactions('sample').length, 149);
  }

  // Fallback path when ledger changes between stageImport and commitImport
  const csvTarget = make();
  const manualGz = await compressTextGzip('Date,Description,Amount\n2026-11-05,Tea,-3.00\n');
  const sFallback = await csvTarget.transfer.stageImport(manualGz.bytes.buffer, { targetId: 'personal' });
  assert.equal(sFallback.preview.newRows, 1);
  const sideTransfer = new LedgerTransfer(csvTarget.engine);
  const sideStaged = await sideTransfer.stageImport(
    new TextEncoder().encode('Date,Description,Amount\n2026-11-05,Tea,-3.00\n').buffer,
    { targetId: 'personal' },
  );
  assert.equal(sideTransfer.commitImport(sideStaged.stageId, { mode: 'csv', targetId: 'personal' }).applied, 1);
  assert.equal(csvTarget.transfer.commitImport(sFallback.stageId, { mode: 'csv', targetId: 'personal' }).applied, 0);
});

test('staged packs stay available after failed merge/import and clear only on success', async () => {
  const source = make().engine;
  source.save('personal', { ...entry, id: 'retry-1', amountCents: 1200 });
  const backupBytes = new TextEncoder().encode(JSON.stringify(source.exportBackup('personal')));

  const target = make();
  const stagedBackup = await target.transfer.stageImport(backupBytes.buffer.slice(0), { targetId: 'personal' });
  // Trigger failure in commitImport(merge) with an invalid target ledger
  assert.throws(() => target.transfer.commitImport(stagedBackup.stageId, { mode: 'merge', targetId: 'missing-ledger' }), /Ledger not found/);
  // Staged pack must remain usable after failed merge
  const { recoveredId } = target.transfer.commitImport(stagedBackup.stageId, { mode: 'separate' });
  assert.equal(target.engine.listTransactions(recoveredId).length, 1);
  assert.throws(() => target.transfer.commitImport(stagedBackup.stageId, { mode: 'separate' }), /Open the file again/);

  const csvBytes = new TextEncoder().encode('Date,Description,Amount\n2026-11-08,Tea,-4.00\n');
  const stagedCsv = await target.transfer.stageImport(csvBytes.buffer, { targetId: 'personal' });
  assert.throws(() => target.transfer.commitImport(stagedCsv.stageId, { mode: 'csv', targetId: 'sample' }), /Switch to a personal ledger/);
  // Staged CSV remains available for retry against 'personal'
  const csvRes = target.transfer.commitImport(stagedCsv.stageId, { mode: 'csv', targetId: 'personal' });
  assert.equal(csvRes.applied, 1);
  assert.throws(() => target.transfer.commitImport(stagedCsv.stageId, { mode: 'csv', targetId: 'personal' }), /Open the file again/);
});

test('chat.answerQuestion supports custom QuerySource with includeEntries: false and protocol backup round-trip', () => {
  const op = {
    protocol: 1,
    id: 'op-proto-1',
    ledgerId: 'main',
    deviceId: '00000000-0000-4000-8000-000000000001',
    recordId: 'rec-proto-1',
    clock: '001700000000000:000000:00000000-0000-4000-8000-000000000001',
    kind: 'put',
    fields: {
      amountCents: 2500,
      date: '2026-11-10',
      description: 'Groceries',
      classification: { type: 'expense', category: 'Food & drink' },
    },
    restores: [],
  };
  const backup = assembleBackupFromOperations([op], { now: 1700000000000 });
  const validated = validateBackupPayload(backup, 1700000000000);
  assert.equal(validated.operations.length, 1);
  assert.equal(validated.records.size, 1);

  const customSource = {
    summarize() {
      return {
        summary: {
          income: 0,
          spending: 2500,
          savings: -2500,
          incomeCount: 0,
          expenseCount: 1,
          byCategory: new Map([['Food & drink', { amount: 2500, count: 1 }]]),
          ranked: [['Food & drink', { amount: 2500, count: 1 }]],
        },
        entries: [],
      };
    },
    comparisonPeriod(month) {
      return { month, total: month === '2026-11' ? 2500 : 1000, count: 1, entries: [] };
    },
  };
  const ans = answerQuestion('How much did I spend in November 2026?', customSource, '2026-11', new Date(2026, 10, 20), { includeEntries: false });
  assert.equal(ans.text, 'You spent $25.00 in November 2026.');
  assert.equal(ans.matchCount, 1);
  assert.deepEqual(ans.groups, [{ label: 'Expenses in November 2026', count: 1 }]);

  const cmp = answerQuestion('Compare November 2026 to October 2026', customSource, '2026-11', new Date(2026, 10, 20), { includeEntries: false });
  assert.equal(cmp.text, 'You spent $15.00 more in November 2026 than in October 2026.');
  assert.equal(cmp.matchCount, 2);
});

test('LedgerEngine rejects future schemas, exposes isRecovered metadata, and pairs with lazy worker handlers', async () => {
  const fixedNow = Date.UTC(2026, 11, 15);
  const source = make({ now: () => fixedNow }).engine;
  source.save('personal', { ...entry, id: 'single-pass-1', amountCents: 1800 });
  const bytes = new TextEncoder().encode(JSON.stringify(source.exportBackup('personal')));

  const { engine, transfer, sqlite } = createTestEngine({ now: () => fixedNow });
  try {
    const staged = await transfer.stageImport(bytes.buffer, { targetId: 'personal' });
    assert.equal(staged.sourceName, 'My ledger');
    assert.equal(staged.totalOps, 1);
    assert.equal(staged.preview.newOps, 1);

    const { recoveredId } = transfer.commitImport(staged.stageId, { mode: 'separate' });
    assert.equal(engine.status('personal').isRecovered, false);
    assert.equal(engine.status(recoveredId).isRecovered, true);
    const { ledgers } = engine.dataPanelSnapshot(recoveredId);
    assert.equal(ledgers.find((l) => l.id === recoveredId)?.isRecovered, true);
    assert.equal(ledgers.find((l) => l.id === 'personal')?.isRecovered, false);

    // Rejects newer schema version before mutating tables
    const future = createSqliteDb();
    future.db.exec('CREATE TABLE migrations(version INTEGER PRIMARY KEY); INSERT INTO migrations VALUES(4);');
    assert.throws(() => new LedgerEngine(future.db), /newer Pocket Ledger version/);
    assert.equal(future.db.all("SELECT name FROM sqlite_master WHERE type='table' AND name='records'").length, 0);
    future.close();

    // createWorkerHandlers lazy-loads sample seed only on first boot and skips on returning boots or sampleV2
    const fresh = createTestEngine({ initialize: false });
    let seedLoads = 0;
    const handlers = createWorkerHandlers(fresh.engine, {
      loadSampleLedger: async () => {
        seedLoads += 1;
        return import('../web/sample-ledger.js');
      },
    });
    assert.deepEqual(handlers.bootState(), { initialized: false });
    const firstBoot = await handlers.initialize({ mode: 'personal', personal: [entry] });
    assert.equal(firstBoot.initialized, true);
    assert.equal(firstBoot.mode, 'personal');
    assert.equal(firstBoot.personalLedgerName, 'My ledger');
    assert.equal(seedLoads, 1);
    assert.equal(fresh.engine.listTransactions('sample').length, 149);
    assert.equal(fresh.engine.listTransactions('personal').length, 1);

    // Returning boot does not re-load sample seed or alter state
    assert.equal(handlers.bootState().initialized, true);
    await handlers.initialize({ mode: 'sample', personal: [] });
    assert.equal(seedLoads, 1);
    assert.equal(fresh.engine.listTransactions('personal').length, 1);
    fresh.close();

    // sampleV2 path skips lazy sample-ledger import completely
    const v2 = createTestEngine({ initialize: false });
    let v2SeedLoads = 0;
    const v2Handlers = createWorkerHandlers(v2.engine, {
      loadSampleLedger: async () => { v2SeedLoads += 1; return import('../web/sample-ledger.js'); },
    });
    await v2Handlers.initialize({ mode: 'sample', sampleV2: [entry], personal: [] });
    assert.equal(v2SeedLoads, 0);
    assert.equal(v2.engine.listTransactions('sample').length, 1);
    v2.close();
  } finally {
    sqlite.close();
  }
});
