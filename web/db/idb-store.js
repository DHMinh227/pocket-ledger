/**
 * Persistent IndexedDB backing store for SQLite WASM on browsers where OPFS
 * SyncAccessHandle is unavailable (e.g., iOS/iPadOS Safari Private Browsing
 * or restricted mobile WebKit contexts).
 */
export function openIndexedDbStore({
  indexedDB: idb = globalThis.indexedDB,
  dbName = 'pocket-ledger-storage',
  storeName = 'sqlite',
  key = 'ledger.sqlite3',
} = {}) {
  if (!idb?.open) {
    return Promise.reject(new Error('IndexedDB storage is unavailable in this browser.'));
  }

  return new Promise((resolve, reject) => {
    const request = idb.open(dbName, 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(storeName)) {
        database.createObjectStore(storeName);
      }
    };
    request.onerror = () => reject(request.error || new Error('Could not open IndexedDB storage.'));
    request.onblocked = () => reject(new Error('Local database storage is blocked by another open tab.'));
    request.onsuccess = () => {
      const database = request.result;
      resolve({
        load() {
          return new Promise((res, rej) => {
            const tx = database.transaction(storeName, 'readonly');
            const req = tx.objectStore(storeName).get(key);
            req.onerror = () => rej(req.error || new Error('Could not read saved ledger from IndexedDB.'));
            req.onsuccess = () => {
              const value = req.result;
              if (!value) { res(null); return; }
              if (value instanceof Uint8Array) { res(value); return; }
              if (value instanceof ArrayBuffer) { res(new Uint8Array(value)); return; }
              if (ArrayBuffer.isView(value)) {
                res(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
                return;
              }
              rej(new Error('Saved ledger in IndexedDB is not a valid binary database.'));
            };
          });
        },
        save(bytes) {
          const copy = new Uint8Array(bytes.byteLength);
          copy.set(bytes);
          return new Promise((res, rej) => {
            const tx = database.transaction(storeName, 'readwrite');
            tx.oncomplete = () => res();
            tx.onerror = () => rej(tx.error || new Error('Could not persist ledger to IndexedDB.'));
            tx.onabort = () => rej(tx.error || new Error('Saving ledger to IndexedDB was aborted.'));
            tx.objectStore(storeName).put(copy, key);
          });
        },
        close() {
          try { database.close(); } catch {}
        },
      });
    };
  });
}

/**
 * Opens an in-worker SQLite WASM database hydrated from IndexedDB and attaches a
 * `persist()` helper that snapshots the database back to IndexedDB atomically.
 */
export async function openIdbBackedSqlite(sqlite3, store) {
  const saved = await store.load();
  const db = new sqlite3.oo1.DB();
  try {
    if (saved && saved.byteLength > 0) {
      const ptr = sqlite3.wasm.allocFromTypedArray(saved);
      const flags = sqlite3.capi.SQLITE_DESERIALIZE_FREEONCLOSE | sqlite3.capi.SQLITE_DESERIALIZE_RESIZEABLE;
      const rc = sqlite3.capi.sqlite3_deserialize(db.pointer, 'main', ptr, saved.byteLength, saved.byteLength, flags);
      if (rc !== 0) {
        sqlite3.wasm.dealloc?.(ptr);
        throw new Error(`Could not restore local ledger from browser storage (SQLite code ${rc}).`);
      }
    }
  } catch (error) {
    try { db.close(); } catch {}
    throw error;
  }

  db.persist = async () => {
    const bytes = sqlite3.capi.sqlite3_js_db_export(db);
    await store.save(bytes);
  };
  return db;
}
