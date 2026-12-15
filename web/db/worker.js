import sqlite3InitModule from '../vendor/sqlite3.mjs';
import { createCachedSqliteAdapter, LedgerEngine } from './engine.js';
import { bindWorkerRpc, bootstrapLockedWorker, createWorkerHandlers } from './rpc.js';

const ready = bootstrapLockedWorker({
  locks: navigator.locks,
  lockName: 'pocket-ledger-database',
  async openPool() {
    globalThis.sqlite3ApiConfig = { disable: { vfs: { opfs: true, 'opfs-wl': true } } };
    const locateFile = (file) => new URL(`../vendor/${file}`, import.meta.url).href;
    const sqlite3 = await sqlite3InitModule({ locateFile, print: () => {}, printErr: console.error });
    return sqlite3.installOpfsSAHPoolVfs({ name: 'pocket-ledger', directory: '.pocket-ledger', initialCapacity: 6 });
  },
  openDb: (pool) => new pool.OpfsSAHPoolDb('/ledger.sqlite3'),
  createHandlers(sqlite) {
    const db = createCachedSqliteAdapter(sqlite);
    const engine = new LedgerEngine(db, { checkIntegrityOnOpen: true });
    return createWorkerHandlers(engine, {
      loadSampleLedger: () => import('../sample-ledger.js'),
      loadChat: () => import('../chat.js'),
    });
  },
});
ready.catch(() => {});

bindWorkerRpc(self, () => ready);
