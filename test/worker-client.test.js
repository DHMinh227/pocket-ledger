import test from 'node:test';
import assert from 'node:assert/strict';
import { LedgerClient } from '../web/db/client.js';
import { createCachedSqliteAdapter } from '../web/db/engine.js';
import { bindWorkerRpc, bootstrapLockedWorker, createInProcessDatabase, withExclusiveLock } from '../web/db/rpc.js';
import { createTestEngine } from './helpers/sqlite.js';

test('LedgerClient rejects subsequent calls after worker error or close', async () => {
  const originalWorker = globalThis.Worker;
  let lastWorker;
  globalThis.Worker = class FakeWorker {
    constructor() { lastWorker = this; }
    postMessage() {}
    terminate() {}
  };
  try {
    const client = new LedgerClient();
    const pending = client.call('bootState', []);
    lastWorker.onerror({ message: 'boom' });
    await assert.rejects(pending, /could not start/);
    await assert.rejects(client.call('bootState', []), /could not start/);
    client.close();
    await assert.rejects(client.call('bootState', []), /closed/);
  } finally {
    globalThis.Worker = originalWorker;
  }
});

test('LedgerClient.call routes progress then resolves', async () => {
  const originalWorker = globalThis.Worker;
  let lastWorker;
  let lastMessage = null;
  globalThis.Worker = class FakeWorker {
    constructor() { lastWorker = this; }
    postMessage(msg) { lastMessage = msg; }
    terminate() {}
  };
  try {
    const client = new LedgerClient();
    const events = [];
    const pending = client.call('commitImport', ['stage-1', { mode: 'csv', targetId: 'personal' }], { onProgress: (p) => events.push(p) });
    assert.equal(lastMessage.hasProgress, true);
    lastWorker.onmessage({ data: { id: 1, progress: { phase: 'importing', done: 1, total: 2 } } });
    lastWorker.onmessage({ data: { id: 1, result: { status: 'committed', applied: 2 } } });
    const result = await pending;
    assert.deepEqual(events, [{ phase: 'importing', done: 1, total: 2 }]);
    assert.deepEqual(result, { status: 'committed', applied: 2 });
  } finally {
    globalThis.Worker = originalWorker;
  }
});

test('LedgerClient.call forwards transfer list to worker.postMessage', async () => {
  const originalWorker = globalThis.Worker;
  let lastMessage = null;
  let lastTransfer = null;
  globalThis.Worker = class FakeWorker {
    postMessage(msg, transfer) {
      lastMessage = msg;
      lastTransfer = transfer;
      this.onmessage({ data: { id: msg.id, result: 'ok' } });
    }
    terminate() {}
  };
  try {
    const client = new LedgerClient();
    const buf = new ArrayBuffer(8);
    const res = await client.call('stageImport', [buf, { passphrase: 'secret-passphrase', targetId: 'personal' }], { transfer: [buf] });
    assert.equal(res, 'ok');
    assert.equal(lastMessage.method, 'stageImport');
    assert.equal(lastMessage.hasProgress, false);
    assert.deepEqual(lastTransfer, [buf]);
  } finally {
    globalThis.Worker = originalWorker;
  }
});

test('LedgerClient.call forwards both progress and transfer list to worker.postMessage', async () => {
  const originalWorker = globalThis.Worker;
  let lastMessage = null;
  let lastTransfer = null;
  globalThis.Worker = class FakeWorker {
    postMessage(msg, transfer) {
      lastMessage = msg;
      lastTransfer = transfer;
      this.onmessage({ data: { id: msg.id, result: { status: 'committed', applied: 1 } } });
    }
    terminate() {}
  };
  try {
    const client = new LedgerClient();
    const buf = new ArrayBuffer(16);
    const res = await client.call('commitImport', ['stage-1', { mode: 'csv', targetId: 'personal' }], { onProgress: () => {}, transfer: [buf] });
    assert.deepEqual(res, { status: 'committed', applied: 1 });
    assert.equal(lastMessage.method, 'commitImport');
    assert.equal(lastMessage.hasProgress, true);
    assert.deepEqual(lastTransfer, [buf]);
  } finally {
    globalThis.Worker = originalWorker;
  }
});

test('LedgerClient surfaces plain RPC errors and structured partial-commit results without error smuggling', async () => {
  const originalWorker = globalThis.Worker;
  let lastWorker;
  globalThis.Worker = class FakeWorker {
    constructor() { lastWorker = this; }
    postMessage() {}
    terminate() {}
  };
  try {
    const client = new LedgerClient();
    const partialCall = client.call('commitImport', ['stage-1', { mode: 'csv', targetId: 'personal' }], { onProgress: () => {} });
    lastWorker.onmessage({
      data: {
        id: 1,
        result: { status: 'partial', error: 'Too many rows', partialImport: { applied: 5000, total: 8000 } },
      },
    });
    const partialResult = await partialCall;
    assert.equal(partialResult.status, 'partial');
    assert.deepEqual(partialResult.partialImport, { applied: 5000, total: 8000 });

    const errorCall = client.call('workspaceSnapshot', ['missing']);
    lastWorker.onmessage({ data: { id: 2, error: 'Ledger not found.' } });
    await assert.rejects(errorCall, (err) => err.message === 'Ledger not found.' && err.partialImport === undefined);
    client.close();
  } finally {
    globalThis.Worker = originalWorker;
  }
});

test('C17: LedgerClient forwards custom worker URL and module type to Worker', () => {
  const originalWorker = globalThis.Worker;
  let capturedUrl = null;
  let capturedOptions = null;
  globalThis.Worker = class FakeWorker {
    constructor(url, options) {
      capturedUrl = url;
      capturedOptions = options;
    }
    terminate() {}
  };
  try {
    const customUrl = new URL('https://example.test/assets/abc/db/worker.js');
    const client = new LedgerClient(customUrl);
    assert.equal(capturedUrl.href, customUrl.href);
    assert.deepEqual(capturedOptions, { type: 'module' });
    client.close();
  } finally {
    globalThis.Worker = originalWorker;
  }
});

test('bindWorkerRpc enforces allowlist, sequential ordering, progress, transferables, and unified lazy loading in rpc.js', async () => {
  const originalWorker = globalThis.Worker;
  let lastTransfer = null;
  const callLog = [];

  const fakePort = {
    onmessage: null,
    postMessage(data, transfer = []) {
      lastTransfer = transfer;
      workerInstance.onmessage?.({ data });
    },
  };
  let workerInstance;
  globalThis.Worker = class PairWorker {
    constructor() { workerInstance = this; }
    postMessage(msg) {
      Promise.resolve().then(() => fakePort.onmessage({ data: msg }));
    }
    terminate() {}
  };

  let releaseSlow;
  const slowGate = new Promise((resolve) => { releaseSlow = resolve; });
  const fakeHandlers = {
    async workspaceSnapshot(id) {
      callLog.push(`snapshot:${id}`);
      await slowGate;
      return { id };
    },
    answer(id, input) {
      callLog.push(`answer:${id}:${input}`);
      return { text: 'ok' };
    },
    commitImport(stageId, { onProgress }) {
      onProgress({ phase: 'importing', done: 1, total: 2 });
      return { status: 'partial', error: 'Halfway error', partialImport: { applied: 1, total: 2 } };
    },
    exportFile() {
      const bytes = new Uint8Array([1, 2, 3, 4]);
      return { bytes, rawBytes: 10, packBytes: 4 };
    },
    secretInternalMethod() {
      throw new Error('Should not be reachable');
    },
  };

  bindWorkerRpc(fakePort, () => Promise.resolve(fakeHandlers));
  try {
    const client = new LedgerClient();
    const slow = client.call('workspaceSnapshot', ['personal']);
    const chat = client.call('answer', ['personal', 'hi']);
    const disallowed = client.call('secretInternalMethod', []);

    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(callLog, ['snapshot:personal']);
    releaseSlow();

    assert.deepEqual(await slow, { id: 'personal' });
    assert.deepEqual(await chat, { text: 'ok' });
    assert.deepEqual(callLog, ['snapshot:personal', 'answer:personal:hi']);
    await assert.rejects(disallowed, /Unsupported database command/);

    const progress = [];
    const partial = await client.call('commitImport', ['s1', { mode: 'csv', targetId: 'personal' }], { onProgress: (p) => progress.push(p) });
    assert.equal(partial.status, 'partial');
    assert.equal(partial.error, 'Halfway error');
    assert.deepEqual(partial.partialImport, { applied: 1, total: 2 });
    assert.deepEqual(progress, [{ phase: 'importing', done: 1, total: 2 }]);

    const exported = await client.call('exportFile', ['personal', { kind: 'backup' }]);
    assert.equal(lastTransfer.length, 1);
    assert.equal(lastTransfer[0], exported.bytes.buffer);
    client.close();
  } finally {
    globalThis.Worker = originalWorker;
  }

  // Verify createInProcessDatabase owns both lazy loaders (sample-ledger + chat with failure retry)
  let chatLoads = 0;
  let failChat = true;
  let sampleLoads = 0;
  const { engine, close } = createTestEngine({ initialize: false });
  try {
    const db = createInProcessDatabase(engine, {
      loadSampleLedger: async () => { sampleLoads += 1; return import('../web/sample-ledger.js'); },
      loadChat: async () => {
        chatLoads += 1;
        if (failChat) throw new Error('chat chunk unavailable');
        return import('../web/chat.js');
      },
    });
    await db.call('initialize', [{ mode: 'personal', personal: [] }]);
    assert.equal(sampleLoads, 1);
    assert.equal(chatLoads, 0);

    await assert.rejects(db.call('preloadChat'), /chat chunk unavailable/);
    assert.equal(chatLoads, 1);

    failChat = false;
    assert.equal(await db.call('preloadChat'), true);
    const ans = await db.call('answer', ['personal', 'How much did I spend all time?', '', new Date(2026, 10, 20).toISOString()]);
    assert.equal(chatLoads, 2);
    assert.equal(ans.text, 'You spent $0.00 across all dates.');
  } finally {
    close();
  }
});

test('createCachedSqliteAdapter caches prepared statements for run and all, materializes rows, resets on throw, evicts LRU, and bypasses IN clauses', () => {
  const prepared = [];
  const execLog = [];
  const finalized = [];
  const resetCalls = [];

  const fakeSqlite = {
    prepare(sql) {
      let colNameReads = 0;
      const stmt = {
        sql,
        bound: null,
        rowIdx: 0,
        rowsForCall: [],
        bind(b) {
          this.bound = b;
          this.rowIdx = 0;
          if (b?.[0] === 'boom') {
            this.rowsForCall = 'THROW';
          } else if (b?.[0] === 'multi') {
            this.rowsForCall = [[1, 'Coffee'], [2, 'Tea']];
          } else if (b?.[0] === 'single') {
            this.rowsForCall = [[3, 'Lunch']];
          } else {
            this.rowsForCall = [];
          }
        },
        step() {
          if (this.rowsForCall === 'THROW') throw new Error('step failure');
          if (this.rowIdx < this.rowsForCall.length) {
            this.rowIdx += 1;
            return true;
          }
          return false;
        },
        getColumnNames() {
          colNameReads += 1;
          return ['id', 'label'];
        },
        get() { return this.rowsForCall[this.rowIdx - 1]; },
        resetNoThrow(clearBindings) {
          this.rowIdx = 0;
          resetCalls.push({ sql, clearBindings, colNameReads });
        },
        finalize() { finalized.push(sql); },
      };
      prepared.push(sql);
      return stmt;
    },
    exec(arg) {
      execLog.push(arg);
      return typeof arg === 'object' ? [{ id: 'a' }] : undefined;
    },
  };

  const adapter = createCachedSqliteAdapter(fakeSqlite, { maxStatements: 2 });

  // Cached all(): multi-row materialization with prototype-less row objects and cached column names
  const rows1 = adapter.all('SELECT id, label FROM t WHERE k=?', ['multi']);
  assert.equal(rows1.length, 2);
  assert.equal(Object.getPrototypeOf(rows1[0]), null);
  assert.deepEqual({ ...rows1[0] }, { id: 1, label: 'Coffee' });
  assert.deepEqual({ ...rows1[1] }, { id: 2, label: 'Tea' });

  // Second all() with same SQL reuses prepared statement and cached columnNames
  const rows2 = adapter.all('SELECT id, label FROM t WHERE k=?', ['single']);
  assert.equal(rows2.length, 1);
  assert.deepEqual({ ...rows2[0] }, { id: 3, label: 'Lunch' });
  assert.equal(prepared.filter((s) => s === 'SELECT id, label FROM t WHERE k=?').length, 1);
  assert.equal(resetCalls.at(-1).clearBindings, true);
  assert.equal(resetCalls.at(-1).colNameReads, 1);

  // Error during step() still resets statement cleanly in finally
  const resetsBeforeThrow = resetCalls.length;
  assert.throws(() => adapter.all('SELECT id, label FROM t WHERE k=?', ['boom']), /step failure/);
  assert.equal(resetCalls.length, resetsBeforeThrow + 1);
  assert.equal(resetCalls.at(-1).clearBindings, true);

  // LRU eviction across run() + all(): Q1 promoted above SELECT -> SELECT evicted when Q3 enters
  adapter.run('Q1', [1]);
  adapter.run('Q1', [1]); // Q1 becomes MRU; SELECT is LRU
  adapter.run('Q3', [3]); // Evicts SELECT
  assert.deepEqual(finalized, ['SELECT id, label FROM t WHERE k=?']);

  // BEGIN/COMMIT/ROLLBACK preserve cache; DDL clears and finalizes remaining statements
  adapter.exec('BEGIN IMMEDIATE');
  adapter.exec('COMMIT');
  assert.deepEqual(finalized, ['SELECT id, label FROM t WHERE k=?']);
  adapter.exec('CREATE TABLE t(x INT)');
  assert.deepEqual(finalized, ['SELECT id, label FROM t WHERE k=?', 'Q1', 'Q3']);

  // IN (...) queries bypass prepared cache and forward to sqlite.exec
  const inRows = adapter.all('SELECT id FROM t WHERE id IN (?,?)', ['a', 'b']);
  assert.deepEqual(inRows, [{ id: 'a' }]);
  assert.equal(typeof execLog.at(-1), 'object');
});

test('withExclusiveLock holds lock for live startup, rejects concurrent tabs, and releases immediately on startup failure', async () => {
  await assert.rejects(() => withExclusiveLock(null, 'db', () => 'ok'), /cannot safely coordinate/);

  const held = new Set();
  const fakeLocks = {
    request(name, { ifAvailable }, cb) {
      if (ifAvailable && held.has(name)) {
        return Promise.resolve().then(() => cb(null));
      }
      held.add(name);
      return Promise.resolve()
        .then(() => cb({ name }))
        .finally(() => held.delete(name));
    },
  };

  // Failed startup releases the lock so a subsequent tab can acquire it cleanly
  await assert.rejects(
    () => withExclusiveLock(fakeLocks, 'pocket-ledger-database', async () => { throw new Error('corrupt database'); }),
    /corrupt database/,
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(held.has('pocket-ledger-database'), false);

  // Successful startup keeps the lock held and blocks a second tab
  const result = await withExclusiveLock(fakeLocks, 'pocket-ledger-database', async () => 'ready');
  assert.equal(result, 'ready');
  assert.equal(held.has('pocket-ledger-database'), true);
  await assert.rejects(
    () => withExclusiveLock(fakeLocks, 'pocket-ledger-database', async () => 'second'),
    /already open in another tab/,
  );
});

test('bootstrapLockedWorker runs sqlite.close then non-destructive pool.pauseVfs before releasing Web Lock on failure', async () => {
  const held = new Set();
  const events = [];
  const fakeLocks = {
    request(name, { ifAvailable }, cb) {
      if (ifAvailable && held.has(name)) {
        return Promise.resolve().then(() => cb(null));
      }
      held.add(name);
      return Promise.resolve()
        .then(() => cb({ name }))
        .finally(() => {
          events.push('releaseLock');
          held.delete(name);
        });
    },
  };

  let removeVfsCalls = 0;
  const makePool = () => ({
    pauseVfs() { events.push('pool.pauseVfs'); },
    removeVfs() { removeVfsCalls += 1; },
  });

  // 1) Failure in openDb pauses the opened pool before releasing the lock
  events.length = 0;
  await assert.rejects(
    () => bootstrapLockedWorker({
      locks: fakeLocks,
      openPool: async () => makePool(),
      openDb: () => { throw new Error('openDb failed'); },
      createHandlers: () => ({}),
    }),
    /openDb failed/,
  );
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(events, ['pool.pauseVfs', 'releaseLock']);
  assert.equal(removeVfsCalls, 0);
  assert.equal(held.has('pocket-ledger-database'), false);

  // 2) Failure in createHandlers closes sqlite FIRST, then pauses pool, then releases lock
  events.length = 0;
  await assert.rejects(
    () => bootstrapLockedWorker({
      locks: fakeLocks,
      openPool: async () => makePool(),
      openDb: () => ({ close() { events.push('sqlite.close'); } }),
      createHandlers: () => { throw new Error('quick_check failed'); },
    }),
    /quick_check failed/,
  );
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(events, ['sqlite.close', 'pool.pauseVfs', 'releaseLock']);
  assert.equal(removeVfsCalls, 0);
  assert.equal(held.has('pocket-ledger-database'), false);

  // 3) Next tab immediately acquires the lock and succeeds
  const handlers = await bootstrapLockedWorker({
    locks: fakeLocks,
    openPool: async () => makePool(),
    openDb: () => ({ close() {} }),
    createHandlers: () => ({ ok: true }),
  });
  assert.deepEqual(handlers, { ok: true });
  assert.equal(held.has('pocket-ledger-database'), true);
});

test('IndexedDB-backed SQLite WASM fallback persists sample and personal ledgers across restarts and only persists on mutations', async () => {
  const { readFileSync } = await import('node:fs');
  const { default: sqlite3InitModule } = await import('../node_modules/@sqlite.org/sqlite-wasm/dist/index.mjs');
  const { openIdbBackedSqlite, openIndexedDbStore } = await import('../web/db/idb-store.js');
  const { LedgerEngine } = await import('../web/db/engine.js');
  const { createWorkerHandlers } = await import('../web/db/rpc.js');

  const backingMap = new Map();
  const fakeIndexedDB = {
    open() {
      const req = {};
      const storeNames = new Set();
      const db = {
        objectStoreNames: { contains: (name) => storeNames.has(name) },
        createObjectStore: (name) => { storeNames.add(name); },
        transaction(storeName) {
          const tx = { oncomplete: null, onerror: null, onabort: null };
          tx.objectStore = () => ({
            get(key) {
              const getReq = {};
              queueMicrotask(() => {
                getReq.result = backingMap.get(`${storeName}:${key}`);
                getReq.onsuccess?.();
              });
              return getReq;
            },
            put(value, key) {
              queueMicrotask(() => {
                backingMap.set(`${storeName}:${key}`, value);
                tx.oncomplete?.();
              });
            },
          });
          return tx;
        },
        close() {},
      };
      queueMicrotask(() => {
        req.result = db;
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };

  const wasmBinary = readFileSync(new URL('../node_modules/@sqlite.org/sqlite-wasm/dist/sqlite3.wasm', import.meta.url));
  const sqlite3 = await sqlite3InitModule({ wasmBinary, print: () => {}, printErr: () => {} });

  // Session 1: boot empty IndexedDB store, initialize sample + add personal entry
  const store1 = await openIndexedDbStore({ indexedDB: fakeIndexedDB });
  const sqlite1 = await openIdbBackedSqlite(sqlite3, store1);
  const mutateCalls = [];
  const engine1 = new LedgerEngine(createCachedSqliteAdapter(sqlite1), { checkIntegrityOnOpen: true });
  await sqlite1.persist();
  const handlers1 = createWorkerHandlers(engine1, {
    onMutate: async (name) => {
      mutateCalls.push(name);
      await sqlite1.persist();
    },
  });

  await handlers1.initialize({ mode: 'sample', personal: [] });
  await handlers1.save('personal', {
    id: 'ios-tx-1',
    date: '2026-12-16',
    description: 'iPad Coffee',
    category: 'Food & drink',
    type: 'expense',
    amountCents: 550,
  }, false, null);

  // Read-only commands must not trigger persist()
  const snapshot1 = await handlers1.workspaceSnapshot('sample', { currentMonth: '2026-12', reselect: true, view: 'overview' });
  assert.equal(snapshot1.status.records, 149);
  assert.deepEqual(mutateCalls, ['initialize', 'save']);
  sqlite1.close();
  store1.close();

  // Session 2: reopen from IndexedDB bytes -> both sample (149) and personal entry survive intact
  const store2 = await openIndexedDbStore({ indexedDB: fakeIndexedDB });
  const sqlite2 = await openIdbBackedSqlite(sqlite3, store2);
  const engine2 = new LedgerEngine(createCachedSqliteAdapter(sqlite2), { checkIntegrityOnOpen: true });
  const handlers2 = createWorkerHandlers(engine2);

  const boot2 = handlers2.bootState();
  assert.equal(boot2.initialized, true);
  const sampleSnap = handlers2.workspaceSnapshot('sample', { currentMonth: '2026-12', reselect: true, view: 'overview' });
  assert.equal(sampleSnap.status.records, 149);
  const personalSnap = handlers2.workspaceSnapshot('personal', { currentMonth: '2026-12', reselect: true, view: 'overview' });
  assert.equal(personalSnap.summary.spending, 550);
  assert.equal(personalSnap.transactionsPage.rows[0].description, 'iPad Coffee');

  sqlite2.close();
  store2.close();
});
