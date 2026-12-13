import sqlite3InitModule from '../vendor/sqlite3.mjs';
import { decryptPack, encryptPack } from '../sync/crypto.js';
import { LedgerEngine } from './core.js';

let engine;
let sqlite;
let stagedPack = null;
const STMT_CACHE_MAX = 64;
const INTEGRITY_INTERVAL_MS = 7 * 86400 * 1000;
const SMALL_DB_PAGE_LIMIT = 2048;
const stmtCache = new Map();

function clearStmtCache() {
  for (const { stmt } of stmtCache.values()) stmt.finalize();
  stmtCache.clear();
}

function getCachedStmt(sql) {
  let entry = stmtCache.get(sql);
  if (entry) {
    stmtCache.delete(sql);
    stmtCache.set(sql, entry);
    return entry;
  }
  if (stmtCache.size >= STMT_CACHE_MAX) {
    const oldestKey = stmtCache.keys().next().value;
    stmtCache.get(oldestKey).stmt.finalize();
    stmtCache.delete(oldestKey);
  }
  entry = { stmt: sqlite.prepare(sql), columnNames: null };
  stmtCache.set(sql, entry);
  return entry;
}

function runIntegrityCheck(db) {
  const result = db.all('PRAGMA quick_check(1)');
  if (result[0]?.quick_check !== 'ok') {
    throw new Error('The local database needs recovery. Your files were kept. Export site storage before replacing them.');
  }
  const checkedAt = Date.now();
  const pages = db.all('PRAGMA page_count')[0]?.page_count ?? 0;
  return { ok: true, checkedAt, pages };
}

const ready = (async () => {
  if (!navigator.locks) throw new Error('This browser cannot safely coordinate database tabs. Use a current Chrome, Edge, Firefox, or Safari.');
  let resolveLock;
  const acquired = new Promise((resolve) => { resolveLock = resolve; });
  navigator.locks.request('pocket-ledger-database', { ifAvailable: true }, async (lock) => {
    resolveLock(!!lock);
    if (lock) await new Promise(() => {});
  }).catch(() => resolveLock(false));
  if (!await acquired) throw new Error('Pocket Ledger is already open in another tab. Close that tab, then retry here.');
  globalThis.sqlite3ApiConfig = { disable: { vfs: { opfs: true, 'opfs-wl': true } } };
  const locateFile = (file) => new URL(`../vendor/${file}`, import.meta.url).href;
  const sqlite3 = await sqlite3InitModule({ locateFile, print: () => {}, printErr: console.error });
  const pool = await sqlite3.installOpfsSAHPoolVfs({ name: 'pocket-ledger', directory: '.pocket-ledger', initialCapacity: 6 });
  sqlite = new pool.OpfsSAHPoolDb('/ledger.sqlite3');
  const db = {
    exec: (sql) => {
      if (!/^(?:BEGIN|COMMIT|ROLLBACK)\b/i.test(sql.trim())) clearStmtCache();
      return sqlite.exec(sql);
    },
    run: (sql, bind = []) => {
      const { stmt } = getCachedStmt(sql);
      try {
        if (bind.length) stmt.bind(bind);
        stmt.step();
      } finally {
        stmt.resetNoThrow(true);
      }
    },
    all: (sql, bind = []) => {
      if (sql.includes(' IN (')) {
        return sqlite.exec({ sql, bind, rowMode: 'object', returnValue: 'resultRows' });
      }
      const entry = getCachedStmt(sql);
      const { stmt } = entry;
      try {
        if (bind.length) stmt.bind(bind);
        const rows = [];
        while (stmt.step()) {
          if (!entry.columnNames) entry.columnNames = stmt.getColumnNames([]);
          const values = stmt.get([]);
          const row = Object.create(null);
          for (let i = 0; i < entry.columnNames.length; i++) row[entry.columnNames[i]] = values[i];
          rows.push(row);
        }
        return rows;
      } finally {
        stmt.resetNoThrow(true);
      }
    },
  };
  const pages = db.all('PRAGMA page_count')[0]?.page_count ?? 0;
  const hasMetadata = db.all("SELECT name FROM sqlite_master WHERE type='table' AND name='metadata'").length > 0;
  const lastCheck = hasMetadata ? Number(db.all("SELECT value FROM metadata WHERE key='last-integrity-check'")[0]?.value || 0) : 0;
  const shouldCheck = pages <= SMALL_DB_PAGE_LIMIT || !lastCheck || (Date.now() - lastCheck > INTEGRITY_INTERVAL_MS);
  let checkedAt = lastCheck;
  if (shouldCheck) {
    checkedAt = runIntegrityCheck(db).checkedAt;
  }
  engine = new LedgerEngine(db);
  if (shouldCheck) engine.setMeta('last-integrity-check', String(checkedAt));
})();
ready.catch(() => {});
let chatPromise = null;
function loadChat() {
  if (engine?.hasChat()) return Promise.resolve();
  if (!chatPromise) {
    chatPromise = import('../chat.js').then((mod) => {
      engine.setChat(mod);
    }).catch((error) => {
      chatPromise = null;
      throw error;
    });
  }
  return chatPromise;
}

let queue = Promise.resolve();
self.onmessage = ({ data: { id, method, args } }) => {
  queue = queue.then(async () => {
    try {
      await ready;
      if (method === 'preloadChat') {
        await loadChat();
        self.postMessage({ id, result: true });
        return;
      }
      if (method === 'integrityCheck') {
        const result = runIntegrityCheck(engine.db);
        engine.setMeta('last-integrity-check', String(result.checkedAt));
        self.postMessage({ id, result });
        return;
      }
      if (method === 'exportEncryptedPack') {
        const [ledgerId, passphrase] = args;
        const backup = engine.exportBackup(ledgerId);
        const result = await encryptPack(backup, passphrase);
        self.postMessage({ id, result }, [result.bytes.buffer]);
        return;
      }
      if (method === 'stageEncryptedPack') {
        const [buffer, passphrase, targetId] = args;
        stagedPack = null;
        const backup = await decryptPack(buffer, passphrase);
        const sourceName = typeof backup.ledger?.name === 'string' && backup.ledger.name ? backup.ledger.name : 'Ledger';
        const exportedAt = typeof backup.exportedAt === 'string' ? backup.exportedAt : null;
        const totalOps = Array.isArray(backup.operations) ? backup.operations.length : 0;
        let preview = null;
        let unseenOps = null;
        let opSeq = null;
        let mergeError = '';
        if (targetId && targetId !== 'sample') {
          try {
            const analyzed = engine.analyzeMerge(targetId, backup);
            preview = analyzed.preview;
            unseenOps = analyzed.unseenOps;
            opSeq = engine.opSeq(targetId);
          } catch (error) {
            mergeError = error.message;
          }
        }
        const stageId = crypto.randomUUID();
        stagedPack = { stageId, backup, targetId, opSeq, preview, unseenOps };
        self.postMessage({ id, result: { stageId, sourceName, exportedAt, totalOps, preview, mergeError } });
        return;
      }
      if (method === 'mergeStagedPack') {
        const [stageId, targetId] = args;
        if (!stagedPack || stagedPack.stageId !== stageId) throw new Error('Unlock the sync pack again before merging.');
        const pack = stagedPack;
        stagedPack = null;
        const result = pack.targetId === targetId && pack.unseenOps && engine.opSeq(targetId) === pack.opSeq
          ? engine.applyPreparedMerge(targetId, pack.preview, pack.unseenOps)
          : engine.mergeBackup(targetId, pack.backup);
        self.postMessage({ id, result });
        return;
      }
      if (method === 'importStagedPack') {
        const [stageId] = args;
        if (!stagedPack || stagedPack.stageId !== stageId) throw new Error('Unlock the sync pack again before importing.');
        const pack = stagedPack;
        stagedPack = null;
        self.postMessage({ id, result: engine.importBackup(pack.backup) });
        return;
      }
      if (method === 'clearStagedPack') {
        stagedPack = null;
        self.postMessage({ id, result: true });
        return;
      }
      if (method === 'importCsv') {
        const [targetId, csvText] = args;
        const result = engine.importCsv(targetId, csvText, {
          onProgress: (progress) => self.postMessage({ id, progress }),
        });
        self.postMessage({ id, result });
        return;
      }
      const allowed = [
        'initialize', 'listTransactions', 'listTransactionsPage', 'getTransaction', 'distinctMonths', 'latestExpenseDate',
        'summary', 'answer', 'answerLight', 'listAnswerMatches', 'save', 'remove', 'restore', 'status', 'pending',
        'receive', 'connectAccount', 'useLocal', 'history', 'exportBackup', 'checkpoint', 'checkpoints',
        'exportCheckpoint', 'importBackup', 'previewMerge', 'mergeBackup', 'knownOperationIds', 'reapplyAmount', 'forgetLedger',
        'setMode', 'listLedgers', 'selectPersonal',
      ];
      if (!allowed.includes(method)) throw new Error('Unsupported database command.');
      if (method === 'answer' || method === 'answerLight') await loadChat();
      self.postMessage({ id, result: await engine[method](...args) });
    } catch (error) { self.postMessage({ id, error: error.message || 'The local database could not complete this action.' }); }
  });
};
