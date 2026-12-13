import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { LedgerEngine } from '../web/db/engine.js';
import { isDeleted, materialize, mergeOperation } from '../web/sync/protocol.js';
import sample from '../web/sample-transactions.json' with { type: 'json' };

const make = (options = {}) => {
  const sqlite = new DatabaseSync(options.path || ':memory:');
  const db = { exec: (sql) => sqlite.exec(sql), run: (sql, params = []) => sqlite.prepare(sql).run(...params), all: (sql, params = []) => sqlite.prepare(sql).all(...params) };
  const engine = new LedgerEngine(db, options);
  engine.initialize({ sample, personal: [], mode: 'personal' });
  return { engine, sqlite, db };
};
const entry = { id: 'entry-1', amountCents: 4250, description: 'Groceries', date: '2026-11-27', type: 'expense', category: 'Food & drink' };
const exchange = (from, to, id = 'personal') => {
  const ops = from.pending(id);
  to.atomic(() => ops.forEach((op) => to.apply(id, op)));
  from.receive(id, { protocol: 1, changes: [], acknowledged: ops.map(({ id }) => id), cursor: '0' }, ops.map(({ id }) => id));
};

test('migration preserves personal/sample totals, is transactional and runs once', () => {
  const { engine } = make();
  assert.equal(engine.listTransactions('sample').length, 149);
  assert.equal(engine.summary('sample', '2026-11').spending, 166195);
  engine.save('personal', entry);
  engine.initialize({ sample: [], personal: [], mode: 'sample' });
  assert.deepEqual(engine.listTransactions('personal'), [entry]);
  assert.equal(engine.answer('personal', 'How much did I spend today?', '', new Date(2026, 10, 27)).text, 'You spent $42.50 on Nov 27, 2026.');
});

test('saving an entry rolls back if its queue insertion fails', () => {
  const { engine, db } = make();
  db.exec("CREATE TRIGGER reject_queue BEFORE INSERT ON operations WHEN NEW.ledger_id='personal' BEGIN SELECT RAISE(ABORT,'disk full'); END;");
  assert.throws(() => engine.save('personal', entry), /disk full/);
  assert.deepEqual(engine.listTransactions('personal'), []);
  assert.equal(engine.status('personal').pending, 0);
});

test('invalid old data leaves migration unmarked and no partial ledgers', () => {
  const sqlite = new DatabaseSync(':memory:');
  const db = { exec: (sql) => sqlite.exec(sql), run: (sql, params = []) => sqlite.prepare(sql).run(...params), all: (sql, params = []) => sqlite.prepare(sql).all(...params) };
  const engine = new LedgerEngine(db);
  assert.throws(() => engine.initialize({ sample, personal: [entry, { ...entry, id: 'broken', amountCents: 1.1 }] }), /integer/);
  assert.equal(engine.meta('legacy-imported'), undefined);
  assert.equal(db.all('SELECT * FROM ledgers').length, 0);
});

test('two clients converge on independent fields, including duplicated and reordered messages', () => {
  const a = make().engine; const b = make().engine;
  a.save('personal', entry); exchange(a, b);
  a.save('personal', { ...entry, amountCents: 5000 }, true);
  b.save('personal', { ...entry, description: 'Weekly groceries' }, true);
  const all = [...a.pending('personal'), ...b.pending('personal')];
  for (const engine of [a, b]) engine.atomic(() => [...all, ...all].reverse().forEach((op) => engine.apply('personal', op)));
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
  const all = [...a.pending('personal'), ...b.pending('personal')].sort((x, y) => x.clock < y.clock ? -1 : 1);
  a.atomic(() => all.reverse().forEach((op) => a.apply('personal', op)));
  assert.equal(a.listTransactions('personal')[0].amountCents, all[0].fields.amountCents);
  assert.equal(a.history('personal').changes.length, 3);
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
  a.save('personal', entry); const creation = a.pending('personal')[0]; exchange(a, b);
  a.remove('personal', entry.id); const deletion = a.pending('personal')[0];
  b.save('personal', { ...entry, amountCents: 999 }, true); const edit = b.pending('personal')[0];
  a.atomic(() => a.apply('personal', edit)); assert.equal(a.listTransactions('personal').length, 0);
  a.restore('personal', entry.id); const restore = a.pending('personal').find((op) => op.kind === 'restore');
  let state;
  for (const op of [restore, edit, deletion, creation, deletion]) state = mergeOperation(state, op);
  assert.equal(isDeleted(state), false); assert.equal(materialize(state).amountCents, 999);
  b.remove('personal', entry.id); const concurrentDelete = b.pending('personal').find((op) => op.kind === 'delete');
  state = mergeOperation(state, concurrentDelete); assert.equal(isDeleted(state), true);
});

test('sync acknowledgement, incoming changes and cursor commit together', () => {
  const { engine } = make(); engine.save('personal', entry); const op = engine.pending('personal')[0];
  assert.throws(() => engine.receive('personal', { protocol: 1, cursor: '23', acknowledged: [op.id], changes: [{ ...op, id: 'bad', protocol: 2 }] }, [op.id]), /protocol/);
  assert.equal(engine.status('personal').cursor, '0'); assert.equal(engine.status('personal').pending, 1);
  engine.receive('personal', { protocol: 1, cursor: '23', acknowledged: [op.id], changes: [op] }, [op.id]);
  assert.equal(engine.status('personal').cursor, '23'); assert.equal(engine.status('personal').pending, 0);
});

test('account linking is explicit and isolates each owner from local and sample entries', () => {
  const { engine } = make(); engine.save('personal', entry);
  const first = engine.connectAccount('alice', true);
  assert.equal(engine.listTransactions(first).length, 1);
  assert.equal(engine.status(first).owner, 'alice');
  const second = engine.connectAccount('bob');
  assert.equal(engine.listTransactions(second).length, 0); assert.equal(engine.pending(second).length, 0);
  assert.equal(engine.listTransactions('personal').length, 1);
});

test('backup and local checkpoints retain tombstones, history and unsent changes', () => {
  const { engine } = make(); engine.save('personal', entry); engine.remove('personal', entry.id);
  engine.checkpoint('personal');
  const saved = engine.exportCheckpoint('personal', engine.checkpoints('personal')[0].id);
  assert.equal(saved.operations.filter(({ pending }) => pending).length, 2);
  const recovered = engine.importBackup(saved);
  assert.equal(engine.history(recovered).deleted.length, 1);
  engine.restore(recovered, entry.id);
  assert.deepEqual(engine.listTransactions(recovered), [entry]);
  assert.equal(engine.history('personal').deleted.length, 1);
  assert.throws(() => engine.importBackup({ ...saved, records: [] }), /history/);
});

test('previewMerge and mergeBackup converge two offline devices bidirectionally', () => {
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
  const previewOnB = b.previewMerge('personal', packFromA);
  assert.equal(previewOnB.newOps, 2);
  assert.equal(previewOnB.duplicateOps, 1);
  assert.equal(previewOnB.newRecords, 1);
  assert.equal(previewOnB.updatedRecords, 1);
  assert.equal(previewOnB.sharesHistory, true);
  assert.equal(previewOnB.willQueueForSync, false);

  const mergedOnB = b.mergeBackup('personal', packFromA);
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
  assert.equal(a.history('personal').changes.length, 3);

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

test('mergeBackup rolls back on reused operation ID with different contents', () => {
  const { engine } = make();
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
});

test('mergeBackup isolates sample ledgers, flags unrelated histories, and marks account merges pending', () => {
  const { engine } = make();
  engine.save('personal', entry);
  const personalPack = engine.exportBackup('personal');
  const samplePack = engine.exportBackup('sample');

  assert.throws(() => engine.previewMerge('sample', personalPack), /personal ledger/);
  assert.throws(() => engine.mergeBackup('personal', samplePack), /Sample ledger/);

  const other = make().engine;
  other.save('personal', { ...entry, id: 'other-1', description: 'Unrelated' });
  const unrelatedPreview = engine.previewMerge('personal', other.exportBackup('personal'));
  assert.equal(unrelatedPreview.sharesHistory, false);
  assert.equal(engine.mergeBackup('personal', other.exportBackup('personal')).applied, 1);
  assert.equal(engine.listTransactions('personal').length, 2);

  const accountId = engine.connectAccount('alice');
  assert.throws(() => engine.previewMerge(accountId, personalPack), /initial account download/);
  const existingOp = engine.exportBackup('personal').operations[0].operation;
  engine.receive(accountId, { protocol: 1, cursor: '10', acknowledged: [], changes: [existingOp] }, [], true);
  const accountMerge = engine.mergeBackup(accountId, other.exportBackup('personal'));
  assert.equal(accountMerge.willQueueForSync, true);
  assert.equal(accountMerge.applied, 1);
  assert.equal(engine.status(accountId).cursor, '10');
  assert.equal(engine.pending(accountId).length, 1);
});

test('mergeBackup creates a pre-merge checkpoint even on the same day and importBackup tolerates key order', () => {
  let nowMs = Date.UTC(2026, 10, 27, 12, 0, 0);
  const { engine } = make({ now: () => nowMs });
  engine.save('personal', entry);
  assert.equal(engine.checkpoint('personal'), true);
  assert.equal(engine.checkpoint('personal'), false);
  assert.equal(engine.checkpoints('personal').length, 1);

  for (let i = 0; i < 6; i += 1) {
    nowMs += 1000;
    const other = make({ now: () => nowMs }).engine;
    other.save('personal', { ...entry, id: `extra-${i}`, description: `Extra ${i}` });
    engine.mergeBackup('personal', other.exportBackup('personal'));
  }
  assert.equal(engine.checkpoints('personal').length, 5);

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

const makeSpy = (options = {}) => {
  const queries = [];
  const sqlite = new DatabaseSync(options.path || ':memory:');
  const db = {
    exec: (sql) => sqlite.exec(sql),
    run: (sql, params = []) => sqlite.prepare(sql).run(...params),
    all: (sql, params = []) => {
      queries.push(sql);
      return sqlite.prepare(sql).all(...params);
    },
  };
  const engine = new LedgerEngine(db, options);
  engine.initialize({ sample, personal: [], mode: 'personal' });
  return { engine, sqlite, queries };
};

test('C1: same-day repeat checkpoint short-circuits without scanning records or operations', () => {
  let clockMs = Date.UTC(2026, 11, 9, 10, 0, 0);
  const { engine, queries } = makeSpy({ now: () => ++clockMs });
  engine.save('personal', entry);
  assert.equal(engine.checkpoint('personal'), true);

  queries.length = 0;
  assert.equal(engine.checkpoint('personal'), false);
  assert.equal(queries.some((sql) => /\bFROM\s+(records|operations)\b/i.test(sql)), false);

  assert.equal(engine.checkpoint('personal', true), true);
  const rows = engine.checkpoints('personal');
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

test('C6: history() returns live currentAmounts map and omits deleted records', () => {
  const { engine } = makeSpy();
  engine.save('personal', entry);
  engine.save('personal', { ...entry, amountCents: 6100 }, true);
  let hist = engine.history('personal');
  assert.equal(hist.currentAmounts[entry.id], 6100);

  engine.remove('personal', entry.id);
  hist = engine.history('personal');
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
  const sqlite = new DatabaseSync(':memory:');
  const db = {
    exec: (sql) => sqlite.exec(sql),
    run: (sql, params = []) => sqlite.prepare(sql).run(...params),
    all: (sql, params = []) => sqlite.prepare(sql).all(...params),
  };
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
  assert.equal(engine.history('personal').deleted.length, 1);

  const indexNames = new Set(db.all("SELECT name FROM sqlite_master WHERE type='index'").map((r) => r.name));
  for (const name of ['records_visible_date_order', 'records_visible_type_date', 'records_visible_summary', 'records_deleted', 'operations_ledger_order']) {
    assert.ok(indexNames.has(name), `missing index ${name}`);
  }

  const clockBeforeRollback = engine.meta('clock');
  db.exec("CREATE TRIGGER reject_queue_v3 BEFORE INSERT ON operations WHEN NEW.ledger_id='personal' BEGIN SELECT RAISE(ABORT,'disk full'); END;");
  assert.throws(() => engine.save('personal', entry), /disk full/);
  assert.equal(engine.status('personal').records, 3);
  assert.equal(engine.status('personal').visible, 1);
  assert.equal(engine.meta('clock'), clockBeforeRollback);
});

test('C9: SQL summary, keyset pagination, year 9999 bounds, distinctMonths, latestExpenseDate, and answerLight parity', () => {
  let clockMs = Date.UTC(2026, 10, 1, 12, 0, 0);
  const { engine, sqlite } = makeSpy({ now: () => ++clockMs });

  const seed = [
    { id: 'e-1', date: '2026-11-10', description: 'First same day', type: 'expense', category: 'Food & drink', amountCents: 1100 },
    { id: 'e-2', date: '2026-11-10', description: 'Second same day', type: 'expense', category: 'Bills', amountCents: 1100 },
    { id: 'e-3', date: '2026-11-15', description: 'Salary', type: 'income', category: 'Salary', amountCents: 50000 },
    { id: 'e-4', date: '2026-10-05', description: 'Oct expense', type: 'expense', category: 'Transport', amountCents: 800 },
    { id: 'e-5', date: '9999-12-31', description: 'Far future', type: 'expense', category: 'Other', amountCents: 333 },
    { id: 'e-6', date: '0001-01-01', description: 'Earliest', type: 'expense', category: 'Other', amountCents: 111 },
  ];
  engine.atomic(() => seed.forEach((item) => engine.writeEntry('personal', item)));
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

  // distinctMonths & latestExpenseDate
  assert.deepEqual(engine.distinctMonths('personal'), ['9999-12', '2026-11', '2026-10', '0001-01']);
  assert.equal(engine.latestExpenseDate('personal', '2026-11'), '2026-11-10');

  // Verify EXPLAIN QUERY PLAN avoids temp sort on keyset pagination
  const plan = sqlite.prepare(
    'EXPLAIN QUERY PLAN SELECT rowid, id, date, description, type, category, amount_cents FROM records WHERE ledger_id=? AND deleted=0 AND complete=1 AND date >= ? AND date <= ? ORDER BY date DESC, rowid DESC LIMIT 10',
  ).all('personal', '2026-11-01', '2026-11-31');
  assert.equal(plan.some((p) => /TEMP B-TREE FOR ORDER BY/i.test(p.detail)), false);

  // answerLight parity across all 4 intents + listAnswerMatches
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
    const full = engine.answer('personal', question, '2026-11', today);
    const light = engine.answerLight('personal', question, '2026-11', today);
    assert.equal(light.text, full.text);
    assert.equal(light.detail, full.detail);
  }
  const emptyCmp = engine.answerLight('personal', 'Compare January 2020 to February 2020', '2026-11', today);
  assert.equal(emptyCmp.matchCount, 0);
  assert.deepEqual(emptyCmp.groups, []);

  const cmpLight = engine.answerLight('personal', 'Compare November 2026 to October 2026', '2026-11', today);
  assert.equal(cmpLight.matchCount, 3);
  const novMatches = engine.listAnswerMatches('personal', cmpLight.query, { groupIndex: 0, limit: 10 });
  assert.deepEqual(novMatches.rows.map((r) => r.id), ['e-2', 'e-1']);
  assert.equal(novMatches.opSeq, cmpLight.answeredAtOpRowid);

  engine.save('personal', { ...entry, id: 'e-after', date: '2026-11-12' });
  const afterMatches = engine.listAnswerMatches('personal', cmpLight.query, { groupIndex: 0, limit: 10 });
  assert.ok(afterMatches.opSeq > cmpLight.answeredAtOpRowid);
});

test('C12: watermark checkpoints cover all pendingModes, reconstruct exact point-in-time state, skip unchanged days, and support legacy full backups', () => {
  let clockMs = Date.UTC(2026, 10, 1, 9, 0, 0);
  const { engine, sqlite } = makeSpy({ now: () => ++clockMs });

  // 1. All pending -> pendingMode === 'all'
  engine.save('personal', { ...entry, id: 'w-1', amountCents: 1000 });
  engine.save('personal', { ...entry, id: 'w-2', amountCents: 2000 });
  engine.save('personal', { ...entry, id: 'w-3', amountCents: 3000 });
  assert.equal(engine.checkpoint('personal'), true);
  const cpAllRow = sqlite.prepare('SELECT id, body FROM checkpoints WHERE ledger_id=? ORDER BY rowid DESC LIMIT 1').get('personal');
  assert.ok(cpAllRow.body.length < 500);
  assert.equal(JSON.parse(cpAllRow.body).pendingMode, 'all');

  // Mutate after cpAll: add w-4 and acknowledge w-1 via receive()
  const w1OpId = engine.pending('personal')[0].id;
  engine.receive('personal', { protocol: 1, cursor: '1', acknowledged: [w1OpId], changes: [] }, [w1OpId]);
  engine.save('personal', { ...entry, id: 'w-4', amountCents: 4000 });

  // Point-in-time reconstruction of cpAll must have ONLY w-1..w-3 and all 3 marked pending: 1
  const exportedAll = engine.exportCheckpoint('personal', cpAllRow.id);
  assert.equal(exportedAll.records.length, 3);
  assert.equal(exportedAll.operations.length, 3);
  assert.equal(exportedAll.operations.every(({ pending }) => pending === 1), true);
  const recoveredId = engine.importBackup(exportedAll);
  assert.deepEqual(engine.listTransactions(recoveredId).map((e) => e.id), ['w-1', 'w-2', 'w-3']);

  // 2. Next day with forced checkpoints exercising pendingMode 'except' (3 pending / 4 total) and 'list' (1 pending / 4 total)
  clockMs += 86400_000;
  assert.equal(engine.checkpoint('personal'), true);
  const cpExcept = JSON.parse(sqlite.prepare('SELECT body FROM checkpoints WHERE ledger_id=? ORDER BY rowid DESC LIMIT 1').get('personal').body);
  assert.equal(cpExcept.pendingMode, 'except');
  assert.deepEqual(cpExcept.ackedIds, [w1OpId]);

  // Same watermark on a subsequent day with zero changes must skip
  clockMs += 86400_000;
  assert.equal(engine.checkpoint('personal'), false);
  assert.equal(engine.checkpoint('personal', true), true);

  // Ack 2 more ops -> 1 pending out of 4 -> pendingMode === 'list'
  const remainingOps = engine.pending('personal');
  engine.receive('personal', { protocol: 1, cursor: '2', acknowledged: [remainingOps[0].id, remainingOps[1].id], changes: [] }, [remainingOps[0].id, remainingOps[1].id]);
  clockMs += 86400_000;
  assert.equal(engine.checkpoint('personal'), true);
  const cpListId = engine.checkpoints('personal')[0].id;
  assert.equal(JSON.parse(sqlite.prepare('SELECT body FROM checkpoints WHERE ledger_id=? AND id=?').get('personal', cpListId).body).pendingMode, 'list');
  const exportedList = engine.exportCheckpoint('personal', cpListId);
  assert.equal(exportedList.operations.filter(({ pending }) => pending === 1).length, 1);

  // Ack last op -> pendingMode === 'none'
  const lastOp = engine.pending('personal')[0].id;
  engine.receive('personal', { protocol: 1, cursor: '3', acknowledged: [lastOp], changes: [] }, [lastOp]);
  clockMs += 86400_000;
  assert.equal(engine.checkpoint('personal'), true);
  assert.equal(JSON.parse(sqlite.prepare('SELECT body FROM checkpoints WHERE ledger_id=? ORDER BY rowid DESC LIMIT 1').get('personal').body).pendingMode, 'none');

  // Legacy full-JSON checkpoint compatibility
  const fullLegacy = engine.exportBackup('personal');
  sqlite.prepare('INSERT INTO checkpoints VALUES(?,?,?,?)').run('legacy-cp', 'personal', '2026-12-01T00:00:00.000Z', JSON.stringify(fullLegacy));
  assert.deepEqual(engine.exportCheckpoint('personal', 'legacy-cp'), JSON.parse(JSON.stringify(fullLegacy)));
});

test('C13: analyzeMerge probes only incoming IDs in 500-item chunks without full-table scans', () => {
  let clockMs = Date.UTC(2026, 10, 5, 9, 0, 0);
  const local = makeSpy({ now: () => ++clockMs });
  const remote = make({ now: () => ++clockMs }).engine;

  local.engine.atomic(() => {
    for (let i = 0; i < 200; i += 1) {
      local.engine.writeEntry('personal', { ...entry, id: `loc-${i}`, amountCents: 500 + i });
    }
  });
  remote.atomic(() => {
    for (let i = 0; i < 600; i += 1) {
      remote.writeEntry('personal', { ...entry, id: `rem-${i}`, amountCents: 1000 + i });
    }
  });
  const backup = remote.exportBackup('personal');

  local.queries.length = 0;
  const analyzed = local.engine.analyzeMerge('personal', backup);
  assert.equal(analyzed.preview.newOps, 600);
  assert.equal(analyzed.preview.localOps, 200);
  assert.equal(local.queries.some((sql) => /^SELECT id, body FROM operations WHERE ledger_id=\?$/i.test(sql.trim())), false);
  assert.equal(local.queries.some((sql) => /^SELECT id FROM records WHERE ledger_id=\?$/i.test(sql.trim())), false);
  assert.equal(local.queries.filter((sql) => sql.includes('id IN (')).length >= 4, true);

  const applied = local.engine.applyPreparedMerge('personal', analyzed.preview, analyzed.unseenOps);
  assert.equal(applied.applied, 600);
  assert.equal(local.engine.status('personal').visible, 800);
});

test('C17: LedgerEngine core runs SQL operations without chat and binds chat lazily on demand', async () => {
  const { LedgerEngine: CoreLedgerEngine } = await import('../web/db/core.js');
  const chat = await import('../web/chat.js');
  const sqlite = new DatabaseSync(':memory:');
  const db = {
    exec: (sql) => sqlite.exec(sql),
    run: (sql, params = []) => sqlite.prepare(sql).run(...params),
    all: (sql, params = []) => sqlite.prepare(sql).all(...params),
  };
  const core = new CoreLedgerEngine(db);
  assert.equal(core.hasChat(), false);
  core.initialize({ sample, personal: [], mode: 'personal' });
  core.save('personal', entry);
  assert.equal(core.summary('personal').spending, 4250);
  assert.equal(core.listTransactionsPage('personal', { limit: 10 }).total, 1);

  assert.throws(() => core.answer('personal', 'How much did I spend all time?', '', new Date(2026, 10, 27)), /Chat engine is not loaded/);
  assert.throws(() => core.answerLight('personal', 'How much did I spend all time?', '', new Date(2026, 10, 27)), /Chat engine is not loaded/);

  core.setChat(chat);
  assert.equal(core.hasChat(), true);
  const full = core.answer('personal', 'How much did I spend all time?', '', new Date(2026, 10, 27));
  const light = core.answerLight('personal', 'How much did I spend all time?', '', new Date(2026, 10, 27));
  assert.equal(full.text, 'You spent $42.50 across all dates.');
  assert.equal(light.text, full.text);
  assert.equal(light.matchCount, 1);
});
