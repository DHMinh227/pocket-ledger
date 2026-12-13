import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { LedgerEngine } from '../web/db/engine.js';
import { LedgerClient } from '../web/db/client.js';
import { SyncClient } from '../web/sync/client.js';

test('transport bootstraps a full checkpoint, survives a lost acknowledgement and isolates accounts', async () => {
  const sqlite = new DatabaseSync(':memory:');
  const engine = new LedgerEngine({ exec: (sql) => sqlite.exec(sql), run: (sql, values = []) => sqlite.prepare(sql).run(...values), all: (sql, values = []) => sqlite.prepare(sql).all(...values) });
  engine.initialize({ sample: [], personal: [], mode: 'personal' });
  const row = { id: 'local', amountCents: 1200, description: 'Local', date: '2026-11-27', type: 'expense', category: 'Bills' };
  engine.save('personal', row);
  const accountId = engine.connectAccount('alice', true);
  const remote = [];
  for (let n = 0; n < 3; n++) {
    engine.save('personal', { ...row, id: `remote-${n}` });
    remote.push(engine.pending('personal').at(-1));
  }
  const original = { window: globalThis.window, navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'), fetch: globalThis.fetch };
  globalThis.window = new EventTarget(); Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
  const auth = { user: { uid: 'alice' }, token: async () => 'valid' };
  let loseAcknowledgement = true; const calls = [];
  globalThis.fetch = async (url, options) => {
    const request = JSON.parse(options.body); calls.push({ url, request });
    const initial = url.endsWith('/checkpoint');
    const through = Number(request.through || remote.length);
    for (const op of request.operations) if (!remote.some(({ id }) => id === op.id)) remote.push(op);
    if (!initial && request.operations.length && loseAcknowledgement) { loseAcknowledgement = false; throw new Error('Connection lost after server commit'); }
    const end = initial ? through : remote.length;
    const changes = remote.slice(Number(request.cursor), Math.min(Number(request.cursor) + 2, end));
    const cursor = String(Number(request.cursor) + changes.length);
    return new Response(JSON.stringify({ protocol: 1, cursor, changes, acknowledged: request.operations.map(({ id }) => id), hasMore: Number(cursor) < end, ...(initial ? { through: String(through) } : {}) }));
  };
  const client = new SyncClient({ call: async (method, ...args) => engine[method](...args) }, auth, { syncUrl: 'https://sync.test' });
  client.ledgerId = accountId;
  try {
    await client.sync();
    assert.match(client.message, /Connection lost/);
    assert.equal(engine.status(accountId).ready, 1);
    assert.equal(engine.status(accountId).pending, 1);
    await client.sync();
    assert.equal(engine.status(accountId).pending, 0);
    assert.equal(engine.listTransactions(accountId).length, 4);
    assert.equal(remote.length, 4);
    assert.deepEqual(calls.slice(0, 2).map(({ url }) => url), ['https://sync.test/v1/checkpoint', 'https://sync.test/v1/checkpoint']);
    assert.equal(calls[1].request.through, '3');
    auth.user = { uid: 'bob' };
    const before = calls.length; await client.sync();
    assert.equal(calls.length, before); assert.match(client.message, /this ledger’s Google account/);
  } finally {
    client.close(); sqlite.close(); globalThis.window = original.window; globalThis.fetch = original.fetch;
    Object.defineProperty(globalThis, 'navigator', original.navigator);
  }
});

test('SyncClient reruns for a newly selected ledger after an in-flight sync and cleans up on close', async () => {
  const original = { window: globalThis.window, navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'), fetch: globalThis.fetch };
  globalThis.window = new EventTarget();
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
  let resolveFetch;
  let rejectSecondFetch;
  let fetchCount = 0;
  globalThis.fetch = () => new Promise((resolve, reject) => {
    fetchCount += 1;
    if (fetchCount === 1) resolveFetch = resolve;
    else rejectSecondFetch = reject;
  });
  const db = {
    async call(method, id) {
      if (method === 'status') {
        if (id === 'account:alice') return { id, owner: 'alice', ready: 1, cursor: '0', pending: 0 };
        if (id === 'sample') return { id, owner: null, ready: 1, cursor: '0', pending: 0 };
      }
      if (method === 'pending') return [];
      if (method === 'receive') return { id, owner: 'alice', ready: 1, cursor: '0', pending: 0, last_sync: new Date().toISOString() };
      return null;
    },
  };
  const auth = { user: { uid: 'alice' }, token: async () => 'tok' };
  const client = new SyncClient(db, auth, { syncUrl: 'https://sync.test' });
  try {
    client.select('account:alice');
    await new Promise((r) => setTimeout(r, 10));
    client.select('sample');
    resolveFetch(new Response(JSON.stringify({ protocol: 1, cursor: '0', changes: [], acknowledged: [], hasMore: false })));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(client.message, 'Sample ledger · stays on this device');

    // Start another in-flight sync, close client before it rejects, and ensure no retry timer or offline listener remains.
    client.select('account:alice');
    await new Promise((r) => setTimeout(r, 10));
    client.close();
    const messageAtClose = client.message;
    rejectSecondFetch(new Error('Network aborted'));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(client.timer, undefined);
    globalThis.window.dispatchEvent(new Event('offline'));
    assert.equal(client.message, messageAtClose);
  } finally {
    client.close();
    globalThis.window = original.window;
    globalThis.fetch = original.fetch;
    Object.defineProperty(globalThis, 'navigator', original.navigator);
  }
});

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
    const pending = client.call('status', 'personal');
    lastWorker.onerror({ message: 'boom' });
    await assert.rejects(pending, /could not start/);
    await assert.rejects(client.call('status', 'personal'), /could not start/);
    client.close();
    await assert.rejects(client.call('status', 'personal'), /closed/);
  } finally {
    globalThis.Worker = originalWorker;
  }
});

test('LedgerClient.callWithProgress routes progress then resolves', async () => {
  const originalWorker = globalThis.Worker;
  let lastWorker;
  globalThis.Worker = class FakeWorker {
    constructor() { lastWorker = this; }
    postMessage() {}
    terminate() {}
  };
  try {
    const client = new LedgerClient();
    const events = [];
    const pending = client.callWithProgress('importCsv', ['personal', 'x'], (p) => events.push(p));
    lastWorker.onmessage({ data: { id: 1, progress: { phase: 'importing', done: 1, total: 2 } } });
    lastWorker.onmessage({ data: { id: 1, result: { applied: 2 } } });
    const result = await pending;
    assert.deepEqual(events, [{ phase: 'importing', done: 1, total: 2 }]);
    assert.deepEqual(result, { applied: 2 });
  } finally {
    globalThis.Worker = originalWorker;
  }
});

test('LedgerClient.callTransfer forwards transfer list to worker.postMessage', async () => {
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
    const res = await client.callTransfer('stageEncryptedPack', [buf, 'secret-passphrase', 'personal'], [buf]);
    assert.equal(res, 'ok');
    assert.equal(lastMessage.method, 'stageEncryptedPack');
    assert.deepEqual(lastTransfer, [buf]);
  } finally {
    globalThis.Worker = originalWorker;
  }
});

async function withBrowserEnv(docTarget, fn) {
  const origWindow = globalThis.window;
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const origFetch = globalThis.fetch;
  globalThis.window = new EventTarget();
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true, writable: true });
  if (docTarget !== undefined) {
    Object.defineProperty(globalThis, 'document', { value: docTarget, configurable: true, writable: true });
  }
  try {
    return await fn();
  } finally {
    globalThis.window = origWindow;
    if (origNavDesc) Object.defineProperty(globalThis, 'navigator', origNavDesc);
    else delete globalThis.navigator;
    if (docTarget !== undefined) {
      if (origDocDesc) Object.defineProperty(globalThis, 'document', origDocDesc);
      else delete globalThis.document;
    }
    globalThis.fetch = origFetch;
  }
}

test('SyncClient stops polling for local ledgers and enables 60s polling for owned remote ledgers', async () => {
  await withBrowserEnv(undefined, async () => {
    let owner = '';
    const db = {
      async call(method) {
        if (method === 'status') return { owner, ready: true, cursor: '0', pending: 0, last_sync: 1000 };
        if (method === 'pending') return [];
        if (method === 'receive') return { owner, ready: true, cursor: '0', pending: 0, last_sync: 1000 };
        return null;
      },
    };
    const auth = { user: { uid: 'u1' }, async token() { return 'tok'; } };
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      async json() { return { protocol: 1, cursor: '0', acknowledged: [], changes: [], hasMore: false }; },
    });
    const client = new SyncClient(db, auth, { syncUrl: 'https://sync.example' });
    try {
      client.select('sample');
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(client.pollingEnabled, false);
      assert.equal(client.interval, null);

      owner = 'u1';
      client.select('owned-1');
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(client.pollingEnabled, true);
      assert.notEqual(client.interval, null);

      owner = '';
      client.select('personal');
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(client.pollingEnabled, false);
      assert.equal(client.interval, null);
    } finally {
      client.close();
      assert.equal(client.interval, null);
    }
  });
});

test('SyncClient pauses polling when document is hidden, resumes on visible, and removes listener on close', async () => {
  const docTarget = new EventTarget();
  docTarget.visibilityState = 'visible';
  let listenerAdded = 0;
  let listenerRemoved = 0;
  const origAdd = docTarget.addEventListener.bind(docTarget);
  const origRemove = docTarget.removeEventListener.bind(docTarget);
  docTarget.addEventListener = (type, fn) => {
    if (type === 'visibilitychange') listenerAdded++;
    return origAdd(type, fn);
  };
  docTarget.removeEventListener = (type, fn) => {
    if (type === 'visibilitychange') listenerRemoved++;
    return origRemove(type, fn);
  };
  await withBrowserEnv(docTarget, async () => {
    let syncFetches = 0;
    globalThis.fetch = async () => {
      syncFetches++;
      return {
        ok: true,
        status: 200,
        async json() { return { protocol: 1, cursor: '1', acknowledged: [], changes: [], hasMore: false }; },
      };
    };
    const db = {
      async call(method) {
        if (method === 'status') return { owner: 'u1', ready: true, cursor: '1', pending: 0, last_sync: 1000 };
        if (method === 'pending') return [];
        if (method === 'receive') return { owner: 'u1', ready: true, cursor: '1', pending: 0, last_sync: 1000 };
        return null;
      },
    };
    const auth = { user: { uid: 'u1' }, async token() { return 'tok'; } };
    const client = new SyncClient(db, auth, { syncUrl: 'https://sync.example' });
    try {
      assert.equal(listenerAdded, 1);
      client.select('owned-1');
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(syncFetches, 1);
      assert.notEqual(client.interval, null);

      docTarget.visibilityState = 'hidden';
      docTarget.dispatchEvent(new Event('visibilitychange'));
      assert.equal(client.interval, null);

      docTarget.visibilityState = 'visible';
      docTarget.dispatchEvent(new Event('visibilitychange'));
      await new Promise((r) => setTimeout(r, 20));
      assert.notEqual(client.interval, null);
      assert.equal(syncFetches, 2);
    } finally {
      client.close();
      assert.equal(listenerRemoved, 1);
    }
  });
});

test('SyncClient defers onChange across multi-page checkpoint downloads and runs final sync pass', async () => {
  await withBrowserEnv(undefined, async () => {
    const requests = [];
    const changes = [];
    const messages = [];
    let ready = false;
    let cursor = '0';
    globalThis.fetch = async (url, init) => {
      requests.push({ url, body: JSON.parse(init.body) });
      if (url.endsWith('/v1/checkpoint')) {
        if (requests.length === 1) {
          return {
            ok: true,
            status: 200,
            async json() {
              return { protocol: 1, cursor: '500', through: '900', hasMore: true, acknowledged: [], changes: [{ id: 'op1' }] };
            },
          };
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return { protocol: 1, cursor: '900', through: '900', hasMore: false, acknowledged: [], changes: [{ id: 'op2' }] };
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { protocol: 1, cursor: '900', hasMore: false, acknowledged: [], changes: [] };
        },
      };
    };
    const db = {
      async call(method, _id, result, _ack, markReady) {
        if (method === 'status') return { owner: 'u1', ready, cursor, pending: 0, last_sync: 2000 };
        if (method === 'pending') return [];
        if (method === 'receive') {
          cursor = result.cursor;
          if (markReady) ready = true;
          return { owner: 'u1', ready, cursor, pending: 0, last_sync: 2000 };
        }
        return null;
      },
    };
    const auth = { user: { uid: 'u1' }, async token() { return 'tok'; } };
    const client = new SyncClient(db, auth, { syncUrl: 'https://sync.example' }, async (id) => {
      changes.push({ id, requestsAtOnChange: requests.length });
    });
    client.addEventListener('status', () => messages.push(client.message));
    try {
      client.select('owned-1');
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(requests.map((r) => new URL(r.url).pathname), ['/v1/checkpoint', '/v1/checkpoint', '/v1/sync']);
      assert.equal(changes.length, 1);
      assert.equal(changes[0].requestsAtOnChange, 2);
      assert.ok(messages.some((m) => m.includes('(500 / 900)')));
    } finally {
      client.close();
    }
  });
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
