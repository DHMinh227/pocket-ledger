import sqlite3InitModule from '../vendor/sqlite3.mjs';
import { createCachedSqliteAdapter, LedgerEngine } from './engine.js';
import { openIdbBackedSqlite, openIndexedDbStore } from './idb-store.js';
import { bindWorkerRpc, bootstrapLockedWorker, createWorkerHandlers } from './rpc.js';

const ready = bootstrapLockedWorker({
  locks: navigator.locks,
  lockName: 'pocket-ledger-database',
  async openPool() {
    globalThis.sqlite3ApiConfig = { disable: { vfs: { opfs: true, 'opfs-wl': true } } };
    const locateFile = (file) => new URL(`../vendor/${file}`, import.meta.url).href;
    const sqlite3 = await sqlite3InitModule({ locateFile, print: () => {}, printErr: console.error });
    let pool = null;
    try {
      pool = await sqlite3.installOpfsSAHPoolVfs({ name: 'pocket-ledger', directory: '.pocket-ledger', initialCapacity: 6 });
      const sqlite = new pool.OpfsSAHPoolDb('/ledger.sqlite3');
      return {
        kind: 'opfs',
        sqlite,
        pauseVfs: () => pool.pauseVfs?.(),
      };
    } catch (opfsError) {
      try { pool?.pauseVfs?.(); } catch {}
      try {
        const store = await openIndexedDbStore();
        return {
          kind: 'idb',
          sqlite3,
          store,
          pauseVfs: () => store.close?.(),
        };
      } catch {
        const detail = opfsError?.message ? ` (${opfsError.message})` : '';
        throw new Error(`This browser blocked local database storage${detail}. If you are in Private Browsing or an in-app browser, open Pocket Ledger directly in Safari or Chrome and tap Retry.`);
      }
    }
  },
  openDb(backend) {
    if (backend.kind === 'opfs') return backend.sqlite;
    return openIdbBackedSqlite(backend.sqlite3, backend.store);
  },
  async createHandlers(sqlite) {
    const db = createCachedSqliteAdapter(sqlite);
    const engine = new LedgerEngine(db, { checkIntegrityOnOpen: true });
    if (typeof sqlite.persist === 'function') await sqlite.persist();
    return createWorkerHandlers(engine, {
      loadSampleLedger: () => import('../sample-ledger.js'),
      loadChat: () => import('../chat.js'),
      onMutate: typeof sqlite.persist === 'function' ? () => sqlite.persist() : null,
    });
  },
});
ready.catch(() => {});

bindWorkerRpc(self, () => ready);
